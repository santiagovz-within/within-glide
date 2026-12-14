import { submitBudgetedFal } from '@/lib/budgetedFal';
import { assertDailyBudget, budgetErrorResponse } from '@/lib/dailyBudgetServer';
import { requireEditorScope, requireMediaEditorAsset, mediaEditorJobs } from '@/lib/mediaImageEditorServer';
import { NextRequest, NextResponse } from 'next/server';
import { ApiError, fal } from '@fal-ai/client';
import { createClient } from '@/lib/supabase/server';
import { FlowClientError, isClientId, requireGenerationClient } from '@/lib/flowClients';
import { getFalStorageHeaders } from '@/lib/falStorage';
import { describeFalError } from '@/lib/falErrors';
import { getSignedReadUrl, signGcsRef, uploadToGCS } from '@/lib/gcs';
import { signFlowMediaUrl } from '@/lib/flowMedia';
import { MASK_ENDPOINT, MASK_RESOLUTION, validateMaskDrawing, type MaskDrawing } from '@/lib/maskGeneration';
import { fetchMaskImage, prepareObjectMaskImages, renderBinaryMask } from '@/lib/maskGenerationServer';
import { ensureEditorSigningConfigured, loadEditorImage, requireEditorImages, resolveEditorReference, signEditorQueueReceipt, validateEditorIds, verifyEditorQueueReceipt, verifyEditorSelection } from '@/lib/imageEditorServer';
import { compileEditorPrompt, editorReferenceUrls } from '@/lib/imageEditorReferences';
import { prepareEditorProviderImage } from '@/lib/imageEditorImageProcessing';
import { canonicalizeGcsUrl, canonicalizeGcsValue } from '@/lib/utils/mediaUtils';

fal.config({ credentials: process.env.FAL_KEY });

export async function POST(request: NextRequest) {
  let submissionAttempted = false;
  try {
    const db = await createClient();
    const { data: { user } } = await db.auth.getUser();
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    await assertDailyBudget(user.id);
    ensureEditorSigningConfigured();
    const body = await request.json();
    const { assetId, sourceId: requestedSourceId, nodeId: requestedNodeId, versionId, imageUrl, originalImageUrl, baseVersionId, prompt, selectionToken, referenceImageUrl, referenceImageUrls, promptTags } = body;
    let drawing: MaskDrawing | undefined;
    if (body.drawing !== undefined) {
      if (selectionToken !== undefined) throw new FlowClientError('Choose either a painted mask or an object selection.');
      try { drawing = validateMaskDrawing(body.drawing); }
      catch (error) { throw new FlowClientError(error instanceof Error ? error.message : 'Invalid painted mask.'); }
    }
    const scope = await requireEditorScope(db, user.id, { assetId, sourceId: requestedSourceId, nodeId: requestedNodeId });
    const { sourceId, nodeId, sourceType } = scope;
    await requireGenerationClient(db, user.id, { sourceType, sourceId });
    if (!isClientId(versionId) || typeof nodeId !== 'string' || !nodeId
      || typeof prompt !== 'string' || prompt.trim().length < 3 || prompt.length > 49_000
      || (baseVersionId !== undefined && typeof baseVersionId !== 'string')) throw new FlowClientError('Describe the change in at least 3 characters and select an object.');

    const { data: existing, error: lookupError } = await db.from('generations').select('fal_request_id,status,source_type,source_id,node_id,parameters')
      .eq('id', versionId).eq('user_id', user.id).maybeSingle();
    if (lookupError) throw new Error(lookupError.message);
    if (existing) {
      if (existing.source_type !== sourceType || existing.source_id !== sourceId || existing.node_id !== nodeId || existing.parameters?.operation !== 'image-edit' || (existing.parameters?.imageEditorAssetId ?? undefined) !== scope.assetId) {
        throw new FlowClientError('This edit identifier is already in use.', 409);
      }
      return NextResponse.json({ requestId: existing.fal_request_id, status: existing.status, versionId, endpoint: MASK_ENDPOINT });
    }
    const [source, original] = await requireEditorImages(db, user.id, sourceId, nodeId, [imageUrl, originalImageUrl], scope);
    if (scope.originalImageUrl && original.ref !== scope.originalImageUrl) throw new FlowClientError('Choose the original image for this editor.', 403);
    const selection = drawing ? undefined : verifyEditorSelection(selectionToken, { userId: user.id, sourceId, nodeId, imageUrl: source.ref });
    const objectLabel = selection?.objectLabel ?? 'painted area';
    if (baseVersionId && baseVersionId !== 'original') {
      const { data: base, error } = await db.from('generations').select('media_url,parameters')
        .eq('id', baseVersionId).eq('user_id', user.id).eq('source_type', sourceType).eq('source_id', sourceId).eq('node_id', nodeId).eq('status', 'completed').maybeSingle();
      if (error) throw new Error(error.message);
      if (!base || canonicalizeGcsUrl(base.media_url) !== source.ref || canonicalizeGcsUrl(base.parameters?.imageEditVersion?.originalImageUrl ?? '') !== original.ref) {
        throw new FlowClientError('The selected version does not belong to this original image. Reopen the image editor.');
      }
    } else if (source.ref !== original.ref) {
      throw new FlowClientError('Choose a saved version before editing this image.');
    }
    let referenceUrls: string[], compiledPrompt: string;
    try {
      referenceUrls = editorReferenceUrls(referenceImageUrls, referenceImageUrl);
      compiledPrompt = compileEditorPrompt(prompt.trim(), promptTags, referenceUrls);
    } catch (error) {
      throw new FlowClientError(error instanceof Error ? error.message : 'Check your reference images and tags.');
    }
    const references = [];
    for (const value of referenceUrls) {
      const reference = await resolveEditorReference(value, user.id);
      if (reference) references.push(reference);
    }
    const loaded = await loadEditorImage(source.url);
    const dimensions = drawing ?? selection!;
    if (loaded.width !== dimensions.width || loaded.height !== dimensions.height) throw new FlowClientError('The image size changed. Repaint the mask or select the object again.');
    let mask: Buffer;
    if (drawing) {
      try { mask = await renderBinaryMask(drawing); }
      catch (error) { throw new FlowClientError(error instanceof Error ? error.message : 'Paint an area to edit.'); }
    } else mask = await fetchMaskImage(await signGcsRef(selection!.maskRef));
    // Both mask sources share the same context crop, safety margin and feathered compositor.
    const prepared = await prepareObjectMaskImages(loaded.original, mask);
    const workingImage = await prepareEditorProviderImage(prepared.workingSource, true);
    const prefix = `${user.id}/image-editor/edit-${versionId}-${crypto.randomUUID()}`;
    const workingKey = `${prefix}-working.${workingImage.extension}`;
    const [sourceRef, maskRef] = await Promise.all([
      uploadToGCS(loaded.encoded.bytes, `${prefix}-original.${loaded.encoded.extension}`, loaded.encoded.contentType),
      uploadToGCS(prepared.mask, `${prefix}-mask.png`, 'image/png'),
      uploadToGCS(workingImage.bytes, workingKey, workingImage.mime),
      uploadToGCS(prepared.workingMask, `${prefix}-working-mask.png`, 'image/png'),
    ]);
    // Validate and normalize any newly uploaded reference before reserving paid work.
    const referenceRefs: string[] = [];
    // Decode/upload sequentially: thirteen large references must not all occupy
    // decoded image memory at once. Keep the user's attachment order unchanged.
    for (const [index, reference] of references.entries()) {
      const image = await prepareEditorProviderImage(await fetchMaskImage(reference.url));
      referenceRefs.push(await uploadToGCS(image.bytes, `${prefix}-reference-${index + 1}.${image.extension}`, image.mime));
    }
    const version = canonicalizeGcsValue({ id: versionId, originalImageUrl: original.ref, baseImageUrl: source.ref,
      baseVersionId: baseVersionId === 'original' ? undefined : baseVersionId, prompt: prompt.trim(),
      createdAt: new Date().toISOString(), objectId: selection?.objectId, objectLabel });
    const mediaAsset = scope.assetId ? await requireMediaEditorAsset(db, user.id, scope.assetId) : undefined;
    const hideVersion = mediaAsset ? !!mediaAsset.generation_id || (await mediaEditorJobs(db, user.id, mediaAsset)).some(job => job.status === 'completed') : false;
    const parameters = { operation: 'image-edit', ...(hideVersion ? { imageEditorHidden: true } : {}), ...(scope.assetId ? { imageEditorAssetId: scope.assetId } : {}), endpoint: MASK_ENDPOINT, resolution: MASK_RESOLUTION,
      imageEditVersion: version, maskComposite: { sourceRef, maskRef, work: prepared.work } };
    const { error: insertError } = await db.from('generations').insert({ id: versionId, user_id: user.id,
      source_type: sourceType, source_id: sourceId, node_id: nodeId, model: 'nano-banana-3', prompt: prompt.trim(),
      reference_image_urls: [source.ref, ...references.map(reference => reference.ref)], parameters,
      width: loaded.width, height: loaded.height, media_type: 'image', media_url: '', status: 'processing' });
    if (insertError) {
      if (insertError.code === '23505') return NextResponse.json({ error: 'This edit is already being submitted. Check its status.', versionId }, { status: 409 });
      throw new Error(`Could not save the edit: ${insertError.message}`);
    }
    let requestId: string;
    try {
      const headers = await getFalStorageHeaders({ userId: user.id, sourceType, sourceId });
      const [baseUrl, maskUrl] = await Promise.all([getSignedReadUrl(workingKey), getSignedReadUrl(`${prefix}-working-mask.png`)]);
      const images = [baseUrl, ...await Promise.all(referenceRefs.map(ref => signGcsRef(ref)))];
      submissionAttempted = true;
      const queued = await submitBudgetedFal(user.id, MASK_ENDPOINT, { input: {
        prompt: `Edit only the selected ${objectLabel} inside the white mask in the first image. ${compiledPrompt}\nPreserve all other objects, composition, lighting, and pixels outside the mask.${referenceRefs.length ? ' Use the remaining images only as visual references for the selected object.' : ''}`,
        image_urls: images, mask_url: maskUrl, output_format: 'png', resolution: MASK_RESOLUTION,
        aspect_ratio: 'auto', num_images: 1, limit_generations: true,
      }, headers, usage: { sourceType, sourceId, nodeId, operation: drawing ? 'mask-edit' : 'object-edit' } });
      requestId = queued.request_id;
    } catch (error) {
      // A lost response can hide an accepted, billable request. Keep that edit
      // reserved rather than unlocking a new paid retry with another UUID.
      const rejected = (error instanceof ApiError && error.status >= 400 && error.status < 500 && error.status !== 408)
        || (error instanceof Error && 'submitted' in error && error.submitted === false);
      if (submissionAttempted && !rejected) {
        const message = 'The provider connection was interrupted while submitting this edit. It may already be queued; keep checking this version before starting another edit.';
        await db.from('generations').update({ error_message: message }).eq('id', versionId).eq('user_id', user.id);
        return NextResponse.json({ error: message, versionId, submitted: 'unknown' }, { status: 503 });
      }
      await db.from('generations').update({ status: 'failed', error_message: describeFalError(error) }).eq('id', versionId).eq('user_id', user.id);
      submissionAttempted = false;
      throw error;
    }
    let saved = false;
    for (let attempt = 0; attempt < 3 && !saved; attempt++) {
      try {
        const { error } = await db.from('generations').update({ fal_request_id: requestId }).eq('id', versionId).eq('user_id', user.id);
        saved = !error;
      } catch {
        // A transport failure must still return the attested request receipt.
        // Recovery can attach it once the database connection returns.
      }
    }
    // A signed receipt lets the client repair a lost database update without
    // being allowed to attach an arbitrary provider request to its own row.
    const recoveryReceipt = signEditorQueueReceipt({ userId: user.id, sourceId, nodeId, versionId, requestId,
      expiresAt: Date.now() + 7 * 24 * 60 * 60 * 1000 });
    return NextResponse.json({ requestId, versionId, status: 'processing', endpoint: MASK_ENDPOINT,
      recoveryReceipt, needsRecovery: !saved });
  } catch (error) {
    { const response = budgetErrorResponse(error); if (response) return response; }
    if (error instanceof FlowClientError) return NextResponse.json({ error: error.message, ...(!submissionAttempted ? { submitted: false } : {}) }, { status: error.status });
    return NextResponse.json({ error: describeFalError(error), ...(!submissionAttempted ? { submitted: false } : {}) }, { status: 500 });
  }
}

/** Attach only a server-attested queued request after a transient DB outage. */
export async function PATCH(request: NextRequest) {
  try {
    const db = await createClient();
    const { data: { user } } = await db.auth.getUser();
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    const { recoveryReceipt } = await request.json();
    const receipt = verifyEditorQueueReceipt(recoveryReceipt, user.id);
    const { data: row, error } = await db.from('generations').select('source_id,node_id,parameters,fal_request_id,status')
      .eq('id', receipt.versionId).eq('user_id', user.id).maybeSingle();
    if (error) throw new Error(error.message);
    if (!row || row.source_id !== receipt.sourceId || row.node_id !== receipt.nodeId || row.parameters?.operation !== 'image-edit'
      || (row.fal_request_id && row.fal_request_id !== receipt.requestId)) throw new FlowClientError('The edit recovery receipt does not match this generation.', 409);
    if (!row.fal_request_id) {
      const { error: updateError } = await db.from('generations').update({ fal_request_id: receipt.requestId })
        .eq('id', receipt.versionId).eq('user_id', user.id).is('fal_request_id', null);
      if (updateError) throw new Error(updateError.message);
    }
    return NextResponse.json({ versionId: receipt.versionId, requestId: receipt.requestId, status: row.status, endpoint: MASK_ENDPOINT });
  } catch (error) {
    { const response = budgetErrorResponse(error); if (response) return response; }
    if (error instanceof FlowClientError) return NextResponse.json({ error: error.message }, { status: error.status });
    return NextResponse.json({ error: 'The edit is queued, but its status could not be saved yet. Try checking again.' }, { status: 503 });
  }
}

/** Recover queued edits even if the editor closed before canvas autosave. */
export async function GET(request: NextRequest) {
  try {
    const db = await createClient();
    const { data: { user } } = await db.auth.getUser();
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    const assetId = request.nextUrl.searchParams.get('assetId');
    if (assetId) {
      const asset = await requireMediaEditorAsset(db, user.id, assetId);
      return NextResponse.json({ jobs: await mediaEditorJobs(db, user.id, asset) });
    }
    const sourceId = request.nextUrl.searchParams.get('sourceId');
    const nodeId = request.nextUrl.searchParams.get('nodeId') ?? undefined;
    validateEditorIds(sourceId, nodeId);
    await requireGenerationClient(db, user.id, { sourceType: 'canvas', sourceId });
    const rows = [];
    for (let offset = 0; ; offset += 1000) {
      let query = db.from('generations').select('id,node_id,status,fal_request_id,media_url,error_message,parameters,created_at')
        .eq('user_id', user.id).eq('source_type', 'canvas').eq('source_id', sourceId)
        .eq('parameters->>operation', 'image-edit').order('created_at', { ascending: false }).order('id').range(offset, offset + 999);
      if (nodeId) query = query.eq('node_id', nodeId);
      const { data: page, error } = await query;
      if (error) throw new Error(error.message);
      rows.push(...(page ?? []));
      if (!page || page.length < 1000) break;
    }
    const jobs = (rows ?? []).flatMap(row => row.parameters?.imageEditVersion ? [{
      ...row.parameters.imageEditVersion, id: row.id, nodeId: row.node_id, status: row.status,
      requestId: row.fal_request_id ?? undefined, endpoint: MASK_ENDPOINT,
      imageUrl: row.media_url || undefined, errorMessage: row.error_message ?? undefined,
    }] : []);
    // Sign media fields only. User prompts/object labels are ordinary text,
    // even if they happen to start with "gcs:".
    return NextResponse.json({ jobs: await Promise.all(jobs.map(async job => ({ ...job,
      originalImageUrl: await signFlowMediaUrl(job.originalImageUrl),
      baseImageUrl: await signFlowMediaUrl(job.baseImageUrl),
      imageUrl: job.imageUrl ? await signFlowMediaUrl(job.imageUrl) : undefined,
    }))) });
  } catch (error) {
    { const response = budgetErrorResponse(error); if (response) return response; }
    if (error instanceof FlowClientError) return NextResponse.json({ error: error.message }, { status: error.status });
    return NextResponse.json({ error: 'Could not load image edits. Please try again.' }, { status: 500 });
  }
}
