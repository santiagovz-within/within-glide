import 'server-only';
import { ApiError, fal } from '@fal-ai/client';
import { createAdminClient } from '@/lib/supabase/server';
import { reserveDailyBudget, DailyBudgetError } from '@/lib/dailyBudgetServer';
import { getFalEndpointPrice } from '@/lib/falPricingServer';
import { estimateFalCost, type FalEndpointPrice } from '@/lib/falPricing';
import { getFalPricingRule } from '@/lib/api/models';
import { MUSIC_MODELS, estimateMusicCost } from '@/lib/api/music';
import { NARRATION_MODELS, estimateNarrationCost } from '@/lib/api/narration';
import { bindFalRequest, falUsageWebhookUrl, resolveFalUsage, stampFalUsage, type FalUsageContext } from '@/lib/falUsage';
import { prepareFalImageInput } from '@/lib/providerImageInputs';

export interface BudgetedFalOptions { input: Record<string, unknown>; headers?: Record<string, string>; usage: FalUsageContext }
const positive = (value: unknown, fallback: number) => typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback;

/** A reservation is a hold, never a fabricated provider charge. Actual billing
 * replaces it. Variable/token-priced work without an estimate gets a $1 hold;
 * already-running jobs may settle above their hold, stopping further submits. */
export function falBudgetHold(endpoint: string, input: Record<string, unknown>, price?: FalEndpointPrice): number {
  const narration = NARRATION_MODELS.find(model => model.endpoint === endpoint);
  if (narration && typeof input.text === 'string' && input.text.length) {
    return estimateNarrationCost(narration.id, Array.from(input.text).length);
  }
  const music = MUSIC_MODELS.find(model => model.endpoint === endpoint);
  if (music) {
    const duration = positive(input.music_length_ms, 0) / 1000 || positive(input.duration ?? input.duration_seconds ?? input.max_duration, music.maxDuration);
    return Math.max(0.01, estimateMusicCost(music.id, duration, positive(input.num_samples, 1)));
  }
  const size = typeof input.image_size === 'object' && input.image_size ? input.image_size as { width?: number; height?: number } : undefined;
  const rule = getFalPricingRule(endpoint);
  const duration = typeof input.duration === 'string' ? Number.parseFloat(input.duration) : input.duration;
  const estimate = estimateFalCost(price, rule, {
    endpoint, prompt: typeof input.prompt === 'string' ? input.prompt : undefined,
    resolution: typeof input.resolution === 'string' ? input.resolution : '1K',
    aspectRatio: typeof input.aspect_ratio === 'string' && input.aspect_ratio !== 'auto' ? input.aspect_ratio : '16:9',
    duration: positive(duration, 5), generateAudio: input.generate_audio !== false, hdr: input.hdr === true,
    outputCount: positive(input.num_images ?? input.num_samples, 1),
    referenceImageCount: Array.isArray(input.image_urls) ? input.image_urls.length : input.image_url ? 1 : 0,
    outputWidth: size?.width, outputHeight: size?.height,
    frameCount: typeof input.num_frames === 'number' ? input.num_frames : undefined,
    fps: positive(input.frames_per_second, 24),
  });
  // Leave a small buffer for variable tokens. It is released on settlement.
  return Math.ceil(Math.max(0.01, estimate === null ? 1 : estimate * 1.2) * 10_000) / 10_000;
}
export async function submitBudgetedFal(userId: string, endpoint: string, options: BudgetedFalOptions) {
  let id: string | undefined;
  let attempted = false;
  let submitted = false;
  try {
    const attribution = await resolveFalUsage(userId, options.usage);
    // Validate and prepare model-specific copies before reserving paid work.
    // The caller retains original references for history and full-resolution edits.
    const input = await prepareFalImageInput(userId, endpoint, options.input);
    let price: FalEndpointPrice | undefined;
    try { price = await getFalEndpointPrice(endpoint); } catch { /* Retain a hold until provider billing can be priced. */ }
    id = await reserveDailyBudget(userId, endpoint, falBudgetHold(endpoint, input, price), price?.currency === 'USD' ? price.unitPrice : undefined);
    await stampFalUsage(id, userId, attribution);
    const webhookUrl = falUsageWebhookUrl(id);
    attempted = true;
    const result = await fal.queue.submit(endpoint, { input, headers: {
      ...options.headers,
      'X-Fal-Tags': `usage=${id},user=${userId},brand=${attribution.client_id ?? 'unassigned'},operation=${attribution.operation}`,
    }, ...(webhookUrl ? { webhookUrl } : {}) });
    submitted = true;
    // Retry association; never resubmit a provider job on a storage failure.
    let saved = false;
    for (let attempt = 0; attempt < 3 && !saved; attempt++) {
      try { await bindFalRequest(id, userId, result.request_id); saved = true; }
      catch { /* The signed completion callback independently repairs this association. */ }
    }
    if (!saved) console.error('[budget] Unassociated reservation', id, 'provider request', result.request_id);
    return result;
  } catch (error) {
    // Timeouts/network failures are ambiguous and retain their hold.
    if (!attempted && error instanceof Error) Object.assign(error, { submitted: false });
    if (id && (!attempted || (!submitted && error instanceof ApiError && error.status >= 400 && error.status < 500 && error.status !== 408))) {
      try {
        await createAdminClient().from('daily_budget_ledger').update({ status: 'failed', updated_at: new Date().toISOString() }).eq('id', id);
      } catch { /* Preserve the original failure and its known submission state. */ }
    }
    throw error;
  }
}
export async function settleFalBudget(requestId: string, billableUnits: number | null, failed = false, gatewayRequestId?: string) {
  const db = createAdminClient();
  const { data: row, error } = await db.from('daily_budget_ledger').select('id, endpoint, unit_price_usd, billable_units, status, provider_failed')
    .eq('provider_request_id', requestId).maybeSingle();
  if (error) throw new DailyBudgetError('Could not update daily usage. Please retry checking this generation.', 503);
  if (!row || row.status === 'completed' || row.status === 'failed') return;
  failed ||= row.provider_failed === true;
  // A retry without billing headers must never erase previously measured units.
  billableUnits = billableUnits ?? (row.billable_units === null || row.billable_units === undefined ? null : Number(row.billable_units));
  if (billableUnits !== null && (!Number.isFinite(billableUnits) || billableUnits < 0)) throw new Error('Invalid FAL billable units.');
  let price = row.unit_price_usd === null || row.unit_price_usd === undefined ? undefined : Number(row.unit_price_usd);
  if (price !== undefined && (!Number.isFinite(price) || price < 0)) price = undefined;
  if (price === undefined && billableUnits !== null) {
    try { const live = await getFalEndpointPrice(row.endpoint); if (live?.currency === 'USD') price = live.unitPrice; } catch { /* Keep the hold for reconciliation. */ }
  }
  const known = billableUnits === 0 || (billableUnits !== null && price !== undefined);
  const { error: updateError } = await db.from('daily_budget_ledger').update({
    status: billableUnits !== null && billableUnits > 0 ? (known ? 'completed' : 'unpriced') : failed ? 'failed' : known ? 'completed' : 'unpriced',
    cost_usd: billableUnits === 0 ? 0 : known ? billableUnits! * price! : null,
    ...(billableUnits !== null ? { billable_units: billableUnits } : {}), provider_failed: failed,
    ...(gatewayRequestId ? { gateway_request_id: gatewayRequestId } : {}),
    ...(price !== undefined ? { unit_price_usd: price } : {}), updated_at: new Date().toISOString(),
  }).eq('id', row.id).in('status', ['pending', 'unpriced']);
  if (updateError) throw new DailyBudgetError('Could not save daily usage. Please retry checking this generation.', 503);
}
/** Finish accounting even if the browser closed before the media was saved. */
export async function reconcileBudget(userId: string) {
  const db = createAdminClient();
  const { data: rows } = await db.from('daily_budget_ledger').select('provider_request_id, endpoint, status, billable_units')
    .eq('user_id', userId).in('status', ['pending', 'unpriced']).not('provider_request_id', 'is', null)
    .lt('updated_at', new Date(Date.now() - 15_000).toISOString()).order('updated_at').limit(8);
  await Promise.allSettled((rows ?? []).map(async row => {
    await db.from('daily_budget_ledger').update({ updated_at: new Date().toISOString() })
      .eq('provider_request_id', row.provider_request_id).in('status', ['pending', 'unpriced']);
    if (row.status === 'unpriced' && row.billable_units !== null) {
      // Units outlive the provider's temporary output. A pricing outage can be
      // repaired later without needing to fetch that output or run inference.
      await settleFalBudget(row.provider_request_id, null);
      return;
    }
    const status = await fal.queue.status(row.endpoint, { requestId: row.provider_request_id, logs: false });
    if (status.status === 'COMPLETED') {
      const { fetchFalQueueResult } = await import('@/lib/falResult');
      await fetchFalQueueResult(status.response_url, row.provider_request_id);
    } else if (['FAILED','ERROR','CANCELLED','CANCELED'].includes(status.status)) {
      await settleFalBudget(row.provider_request_id, null, true);
    }
  }));
}
