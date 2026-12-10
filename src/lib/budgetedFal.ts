import 'server-only';
import { ApiError, fal } from '@fal-ai/client';
import { createAdminClient } from '@/lib/supabase/server';
import { reserveDailyBudget, DailyBudgetError } from '@/lib/dailyBudgetServer';
import { getFalEndpointPrice } from '@/lib/falPricingServer';
import { estimateFalCost, type FalEndpointPrice } from '@/lib/falPricing';
import { getFalPricingRule } from '@/lib/api/models';
import { MUSIC_MODELS, estimateMusicCost } from '@/lib/api/music';

interface BudgetedFalOptions { input: Record<string, unknown>; headers?: Record<string, string> }
const positive = (value: unknown, fallback: number) => typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback;

/** A reservation is a hold, never a fabricated provider charge. Actual billing
 * replaces it. Variable/token-priced work without an estimate gets a $1 hold;
 * already-running jobs may settle above their hold, stopping further submits. */
export function falBudgetHold(endpoint: string, input: Record<string, unknown>, price?: FalEndpointPrice): number {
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
    duration: positive(duration, 5), generateAudio: input.generate_audio !== false,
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
  let price: FalEndpointPrice | undefined;
  try { price = await getFalEndpointPrice(endpoint); } catch { /* Retain a hold until provider billing can be priced. */ }
  const id = await reserveDailyBudget(userId, endpoint, falBudgetHold(endpoint, options.input, price), price?.currency === 'USD' ? price.unitPrice : undefined);
  let submitted = false;
  try {
    const result = await fal.queue.submit(endpoint, options);
    submitted = true;
    // Retry association; never resubmit a provider job on a storage failure.
    let saved = false;
    for (let attempt = 0; attempt < 3 && !saved; attempt++) {
      const { error } = await createAdminClient().from('daily_budget_ledger')
        .update({ provider_request_id: result.request_id, updated_at: new Date().toISOString() }).eq('id', id);
      saved = !error;
    }
    if (!saved) console.error('[budget] Unassociated reservation', id, 'provider request', result.request_id);
    return result;
  } catch (error) {
    // Timeouts/network failures are ambiguous and retain their hold.
    if (!submitted && error instanceof ApiError && error.status >= 400 && error.status < 500 && error.status !== 408) {
      await createAdminClient().from('daily_budget_ledger').update({ status: 'failed', updated_at: new Date().toISOString() }).eq('id', id);
    }
    throw error;
  }
}
export async function settleFalBudget(requestId: string, billableUnits: number | null, failed = false) {
  const db = createAdminClient();
  const { data: row, error } = await db.from('daily_budget_ledger').select('id, endpoint, unit_price_usd, status')
    .eq('provider_request_id', requestId).maybeSingle();
  if (error) throw new DailyBudgetError('Could not update daily usage. Please retry checking this generation.', 503);
  if (!row || row.status === 'completed' || row.status === 'failed') return;
  if (billableUnits !== null && (!Number.isFinite(billableUnits) || billableUnits < 0)) throw new Error('Invalid FAL billable units.');
  let price = row.unit_price_usd === null ? undefined : Number(row.unit_price_usd);
  if (!failed && price === undefined && billableUnits !== null) {
    try { const live = await getFalEndpointPrice(row.endpoint); if (live?.currency === 'USD') price = live.unitPrice; } catch { /* Keep the hold for reconciliation. */ }
  }
  const known = billableUnits !== null && price !== undefined;
  const { error: updateError } = await db.from('daily_budget_ledger').update({
    status: known && billableUnits! > 0 ? 'completed' : failed ? 'failed' : known ? 'completed' : 'unpriced',
    cost_usd: known ? billableUnits! * price! : null,
    ...(price !== undefined ? { unit_price_usd: price } : {}), updated_at: new Date().toISOString(),
  }).eq('id', row.id).in('status', ['pending', 'unpriced']);
  if (updateError) throw new DailyBudgetError('Could not save daily usage. Please retry checking this generation.', 503);
}
/** Finish accounting even if the browser closed before the media was saved. */
export async function reconcileBudget(userId: string) {
  const db = createAdminClient();
  const { data: rows } = await db.from('daily_budget_ledger').select('provider_request_id, endpoint')
    .eq('user_id', userId).in('status', ['pending', 'unpriced']).not('provider_request_id', 'is', null)
    .lt('updated_at', new Date(Date.now() - 15_000).toISOString()).order('updated_at').limit(8);
  await Promise.allSettled((rows ?? []).map(async row => {
    await db.from('daily_budget_ledger').update({ updated_at: new Date().toISOString() })
      .eq('provider_request_id', row.provider_request_id).in('status', ['pending', 'unpriced']);
    const status = await fal.queue.status(row.endpoint, { requestId: row.provider_request_id, logs: false });
    if (status.status === 'COMPLETED') {
      const { fetchFalQueueResult } = await import('@/lib/falResult');
      await fetchFalQueueResult(status.response_url, row.provider_request_id);
    } else if (['FAILED','ERROR','CANCELLED','CANCELED'].includes(status.status)) {
      await settleFalBudget(row.provider_request_id, null, true);
    }
  }));
}
