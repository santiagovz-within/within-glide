import { subscribeToFalWithBilling } from '@/lib/falResult';
import { assertDailyBudget, budgetErrorResponse } from '@/lib/dailyBudgetServer';
import { requireEditorScope } from '@/lib/mediaImageEditorServer';
import { NextRequest, NextResponse } from 'next/server';
import { fal } from '@fal-ai/client';
import { createClient } from '@/lib/supabase/server';
import { FlowClientError } from '@/lib/flowClients';
import { getOrCreateEditorMask } from '@/lib/imageEditorMaskCache';
import { getFalStorageHeaders } from '@/lib/falStorage';
import { describeFalError } from '@/lib/falErrors';
import { getSignedReadUrl, uploadToGCS } from '@/lib/gcs';
import { fetchMaskImage, validateMaskSourceUrl } from '@/lib/maskGenerationServer';
import { ensureEditorSigningConfigured, normalizeObjectMask, OBJECT_SEGMENT_ENDPOINT, requireEditorImages, samObjectInput, scoreObjectMask, signEditorSelection, validateEditorObject } from '@/lib/imageEditorServer';
import { getProviderImagePolicy } from '@/lib/providerImagePolicies';
import { prepareProviderImage } from '@/lib/providerImages';

fal.config({ credentials: process.env.FAL_KEY });
export const maxDuration = 480;

export async function POST(request: NextRequest) {
  try {
    const db = await createClient();
    const { data: { user } } = await db.auth.getUser();
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    await assertDailyBudget(user.id);
    ensureEditorSigningConfigured();
    const { assetId, sourceId: requestedSourceId, nodeId: requestedNodeId, imageUrl, object: candidate } = await request.json();
    const object = validateEditorObject(candidate);
    const scope = await requireEditorScope(db, user.id, { assetId, sourceId: requestedSourceId, nodeId: requestedNodeId });
    const { sourceId, nodeId, sourceType } = scope;
    const [source] = await requireEditorImages(db, user.id, sourceId, nodeId, [imageUrl], scope);
    const { maskRef, width, height } = await getOrCreateEditorMask(
      { userId: user.id, sourceId, nodeId, imageRef: source.ref }, object, async () => {
        // SAM receives a bounded, orientation-normalized working copy. Its
        // preserve-geometry policy keeps prompts and the saved full-size mask
        // aligned, including when a previous 8K composite exceeds 100 MiB.
        const policy = getProviderImagePolicy(OBJECT_SEGMENT_ENDPOINT, 'image_url');
        if (!policy) throw new Error('Object selection input preparation is not configured.');
        const prepared = await prepareProviderImage(user.id, source.ref, policy);
        const { width, height } = prepared;
        const headers = await getFalStorageHeaders({ userId: user.id, sourceType, sourceId });
        const prefix = `${user.id}/image-editor/${crypto.randomUUID()}`;
        // Live SAM 3 schema uses numeric 0/1 labels; the bundled SDK still declares
        // strings. Keep the verified wire schema rather than coercing the request.
        const result = await subscribeToFalWithBilling<{ masks?: Array<{ url: string }> }>(OBJECT_SEGMENT_ENDPOINT, {
          input: samObjectInput(prepared.url, object, width, height), headers, usage: { sourceType, sourceId, nodeId, operation: 'object-segmentation' },
        }, user.id);
        const data = result.data as { masks?: Array<{ url: string }> };
        const masks = data.masks?.slice(0, 3) ?? [];
        if (!masks.length) throw new FlowClientError('No mask was found for this item. Choose another object or analyze again.', 422);
        const candidates = await Promise.allSettled(masks.map(async item => {
          validateMaskSourceUrl(item.url);
          const mask = await normalizeObjectMask(await fetchMaskImage(item.url), width, height);
          return { ...mask, score: scoreObjectMask(mask.pixels, width, height, object) };
        }));
        const normalized = candidates.flatMap(result => result.status === 'fulfilled' ? [result.value] : []);
        if (!normalized.length) throw new FlowClientError('No usable mask was found for this item. Choose another object or analyze again.', 422);
        const selected = normalized.sort((a, b) => b.score - a.score)[0];
        const maskRef = await uploadToGCS(selected.mask, `${prefix}-mask.png`, 'image/png');
        return { maskRef, width, height };
      });
    const selectionToken = signEditorSelection({ userId: user.id, sourceId, nodeId, imageUrl: source.ref, maskRef,
      width, height, objectId: object.id, objectLabel: object.label, expiresAt: Date.now() + 12 * 60 * 60 * 1000 });
    return NextResponse.json({ selectionToken, maskUrl: await getSignedReadUrl(maskRef.slice(4)), width, height });
  } catch (error) {
    { const response = budgetErrorResponse(error); if (response) return response; }
    if (error instanceof FlowClientError) return NextResponse.json({ error: error.message }, { status: error.status });
    return NextResponse.json({ error: describeFalError(error) }, { status: 500 });
  }
}
