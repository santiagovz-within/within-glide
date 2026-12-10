import { submitBudgetedFal } from '@/lib/budgetedFal';
import { assertDailyBudget, budgetErrorResponse } from '@/lib/dailyBudgetServer';
import { NextRequest, NextResponse } from 'next/server';
import { fal } from '@fal-ai/client';
import { createClient } from '@/lib/supabase/server';
import { FlowClientError } from '@/lib/flowClients';
import { getFalStorageHeaders } from '@/lib/falStorage';
import { describeFalError } from '@/lib/falErrors';
import { getSignedReadUrl, uploadToGCS } from '@/lib/gcs';
import { signFlowMedia } from '@/lib/flowMedia';
import { canonicalizeGcsValue } from '@/lib/utils/mediaUtils';
import { MASK_ENDPOINT, MASK_RESOLUTION, validateMaskDrawing, type MaskJob } from '@/lib/maskGeneration';
import { fetchMaskImage, prepareMaskImages, validateMaskSourceUrl } from '@/lib/maskGenerationServer';

fal.config({ credentials: process.env.FAL_KEY });

export async function POST(request: NextRequest) {
  try {
    const supabase = await createClient();
    const { data: { user } } = await supabase.auth.getUser();
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    await assertDailyBudget(user.id);
    const body = await request.json();
    const { sourceId, nodeId, versionId, imageUrl, originalImageUrl, baseVersionId, prompt } = body;
    let drawing;
    try {
      if (typeof prompt !== 'string' || prompt.trim().length < 3 || prompt.length > 50_000) throw new Error('Describe the change in 3–50,000 characters.');
      if (typeof sourceId !== 'string' || !sourceId || typeof nodeId !== 'string' || !nodeId
        || typeof versionId !== 'string' || !/^[0-9a-f-]{36}$/i.test(versionId)
        || (baseVersionId !== undefined && typeof baseVersionId !== 'string')) throw new Error('Save the flow before generating a mask edit.');
      validateMaskSourceUrl(imageUrl);
      validateMaskSourceUrl(originalImageUrl);
      drawing = validateMaskDrawing(body.drawing);
    } catch (error) {
      return NextResponse.json({ error: (error as Error).message }, { status: 400 });
    }
    const headers = await getFalStorageHeaders({ userId: user.id, sourceType: 'canvas', sourceId });
    const { data: existing, error: lookupError } = await supabase.from('generations').select('fal_request_id, status')
      .eq('id', versionId).eq('user_id', user.id).maybeSingle();
    if (lookupError) throw new Error(lookupError.message);
    if (existing) return NextResponse.json({ requestId: existing.fal_request_id, status: existing.status, versionId });

    let prepared;
    try { prepared = await prepareMaskImages(await fetchMaskImage(imageUrl), drawing); }
    catch (error) { return NextResponse.json({ error: (error as Error).message }, { status: 400 }); }
    // Concurrent retries must not overwrite the first request's source/mask.
    const prefix = `${user.id}/mask-${versionId}-${crypto.randomUUID()}`;
    const [sourceRef, maskRef] = await Promise.all([
      uploadToGCS(prepared.original, `${prefix}-original.png`, 'image/png'),
      uploadToGCS(prepared.mask, `${prefix}-mask.png`, 'image/png'),
      uploadToGCS(prepared.workingSource, `${prefix}-working.png`, 'image/png'),
      uploadToGCS(prepared.workingMask, `${prefix}-working-mask.png`, 'image/png'),
    ]);
    const version = canonicalizeGcsValue({ id: versionId, originalImageUrl, baseImageUrl: imageUrl,
      baseVersionId, prompt: prompt.trim(), drawing, createdAt: new Date().toISOString() });
    const { error: insertError } = await supabase.from('generations').insert({
      id: versionId, user_id: user.id, source_type: 'canvas', source_id: sourceId, node_id: nodeId,
      model: 'nano-banana-3', prompt: prompt.trim(), reference_image_urls: [canonicalizeGcsValue(imageUrl)],
      parameters: { operation: 'mask', endpoint: MASK_ENDPOINT, resolution: MASK_RESOLUTION, maskVersion: version,
        maskComposite: { sourceRef, maskRef, work: prepared.work } },
      width: drawing.width, height: drawing.height, media_type: 'image', media_url: '', status: 'processing',
    });
    // Reserve the ID before paid work; duplicate submissions cannot create two versions.
    if (insertError) throw new Error(`Could not save the mask edit: ${insertError.message}`);
    let requestId: string;
    try {
      const [sourceUrl, maskUrl] = await Promise.all([
        getSignedReadUrl(`${prefix}-working.png`), getSignedReadUrl(`${prefix}-working-mask.png`),
      ]);
      const queued = await submitBudgetedFal(user.id, MASK_ENDPOINT, { input: {
        prompt: prompt.trim(), image_urls: [sourceUrl], mask_url: maskUrl,
        output_format: 'png', resolution: MASK_RESOLUTION, aspect_ratio: 'auto', num_images: 1, limit_generations: true,
      }, headers, usage: { sourceType: 'canvas', sourceId, nodeId, operation: 'mask-edit' } });
      requestId = queued.request_id;
    } catch (error) {
      await supabase.from('generations').update({ status: 'failed', error_message: describeFalError(error) })
        .eq('id', versionId).eq('user_id', user.id);
      throw error;
    }
    let saved = false;
    for (let attempt = 0; attempt < 3 && !saved; attempt++) {
      const { error } = await supabase.from('generations').update({ fal_request_id: requestId })
        .eq('id', versionId).eq('user_id', user.id);
      saved = !error;
    }
    if (!saved) {
      console.error('[fal/mask] Could not save request', requestId, 'for version', versionId);
      throw new Error('The edit was queued, but its request could not be saved. Check status before generating again.');
    }
    return NextResponse.json({ requestId, versionId, status: 'pending', endpoint: MASK_ENDPOINT });
  } catch (error) {
    { const response = budgetErrorResponse(error); if (response) return response; }
    if (error instanceof FlowClientError) return NextResponse.json({ error: error.message }, { status: error.status });
    return NextResponse.json({ error: describeFalError(error) }, { status: 500 });
  }
}

/** Recover versions and queued work even when the tab closed before canvas autosave. */
export async function GET(request: NextRequest) {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  const sourceId = request.nextUrl.searchParams.get('sourceId');
  const nodeId = request.nextUrl.searchParams.get('nodeId');
  if (!sourceId || !nodeId) return NextResponse.json({ error: 'Flow and node are required.' }, { status: 400 });
  const { data: rows, error } = await supabase.from('generations')
    .select('id, status, fal_request_id, media_url, error_message, parameters, created_at')
    .eq('user_id', user.id).eq('source_type', 'canvas').eq('source_id', sourceId).eq('node_id', nodeId)
    .eq('parameters->>operation', 'mask').order('created_at', { ascending: false }).limit(200);
  if (error) return NextResponse.json({ error: 'Could not load Mask Gen versions.' }, { status: 500 });
  const jobs: MaskJob[] = (rows ?? []).flatMap(row => {
    const version = row.parameters?.maskVersion;
    if (!version) return [];
    return [{ ...version, id: row.id, status: row.status, requestId: row.fal_request_id ?? undefined,
      imageUrl: row.media_url || undefined, errorMessage: row.error_message ?? undefined }];
  });
  return NextResponse.json({ jobs: await signFlowMedia(jobs) });
}
