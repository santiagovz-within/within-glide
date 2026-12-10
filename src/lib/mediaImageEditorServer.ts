import 'server-only';
import { createHash } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import { createAdminClient } from '@/lib/supabase/server';
import { FlowClientError, isClientId, requireGenerationClient } from '@/lib/flowClients';
import { canonicalizeGcsUrl } from '@/lib/utils/mediaUtils';
import { validateMaskSourceUrl } from '@/lib/maskGenerationServer';
import { signGcsRef } from '@/lib/gcs';
import { IMAGE_EDIT_ENDPOINT } from '@/lib/imageEdits';
import type { ImageEditJob } from '@/lib/imageEdits';
import type { MediaEditorAsset, MediaEditorTarget } from '@/lib/mediaImageEdits';

export interface EditorScope { sourceId: string; nodeId: string; sourceType: 'canvas' | 'chat'; assetId?: string; originalImageUrl?: string }
export function ownedEditorRef(value: unknown, userId: string) {
  if (typeof value !== 'string' || !value || value.length > 16000) throw new FlowClientError('Choose an image to edit.');
  if (!value.startsWith('gcs:')) validateMaskSourceUrl(value);
  const ref = canonicalizeGcsUrl(value);
  if (ref.startsWith('gcs:') && !ref.startsWith(`gcs:${userId}/`) && !ref.startsWith(`gcs:refs/${userId}/`)) {
    throw new FlowClientError('This image does not belong to your account.', 403);
  }
  return ref;
}
export async function requireMediaEditorAsset(db: SupabaseClient, userId: string, id: unknown): Promise<MediaEditorAsset> {
  if (!isClientId(id)) throw new FlowClientError('Choose a saved image.');
  const { data, error } = await db.from('image_editor_assets').select('*').eq('id', id).eq('user_id', userId).maybeSingle();
  if (error) throw new FlowClientError('Could not load saved image editing. Please try again.', 503);
  if (!data) throw new FlowClientError('Image not found.', 404);
  await requireGenerationClient(db, userId, { sourceType: data.source_type, sourceId: data.source_id });
  return data as MediaEditorAsset;
}
export async function requireEditorScope(db: SupabaseClient, userId: string, input: { assetId?: unknown; sourceId?: unknown; nodeId?: unknown }): Promise<EditorScope> {
  if (input.assetId !== undefined) {
    const asset = await requireMediaEditorAsset(db, userId, input.assetId);
    return { sourceId: asset.source_id, nodeId: asset.node_id, sourceType: asset.source_type, assetId: asset.id, originalImageUrl: asset.original_image_url };
  }
  if (!isClientId(input.sourceId) || typeof input.nodeId !== 'string' || !input.nodeId || input.nodeId.length > 200) throw new FlowClientError('Save the flow before editing an image.');
  // Canvas image authorization runs in requireEditorImages (including its client guard).
  return { sourceId: input.sourceId, nodeId: input.nodeId, sourceType: 'canvas' };
}

/** Identity comes from an owned generation or an owned reference, never an arbitrary URL. */
export async function resolveMediaEditorAsset(db: SupabaseClient, userId: string, target: MediaEditorTarget, create = false): Promise<MediaEditorAsset | null> {
  let sourceType: 'canvas' | 'chat' = 'chat', sourceId: string | undefined, nodeId: string | null = null, model = 'Uploaded image', original: string;
  if ('generationId' in target) {
    if (!isClientId(target.generationId)) throw new FlowClientError('Invalid image.');
    const { data: row, error } = await db.from('generations').select('id,source_type,source_id,node_id,media_type,status,media_url,model,parameters')
      .eq('id', target.generationId).eq('user_id', userId).maybeSingle();
    if (error) throw new FlowClientError('Could not verify this image.', 503);
    if (!row || row.media_type !== 'image' || row.status !== 'completed') throw new FlowClientError('Choose a completed image from your gallery.', 404);
    if (row.parameters?.imageEditorAssetId) return requireMediaEditorAsset(db, userId, row.parameters.imageEditorAssetId);
    sourceType = row.source_type === 'canvas' ? 'canvas' : 'chat'; sourceId = row.source_id ?? undefined; nodeId = row.node_id;
    model = row.model;
    original = ownedEditorRef(row.parameters?.operation === 'image-edit' ? row.parameters.imageEditVersion?.originalImageUrl : row.media_url, userId);
  } else {
    original = ownedEditorRef(target.imageUrl, userId);
    // Unlike an owned generation, arbitrary provider URLs do not prove ownership.
    if (!original.startsWith(`gcs:${userId}/`) && !original.startsWith(`gcs:refs/${userId}/`)) {
      // Legacy provider references can still be used for generation, but cannot
      // create an editor identity without an owned upload or generation record.
      if (!create) return null;
      throw new FlowClientError('Upload this reference to your account first.', 403);
    }
    sourceId = target.sessionId;
  }
  if (sourceId) await requireGenerationClient(db, userId, { sourceType, sourceId });
  else if (sourceType === 'canvas') throw new FlowClientError('This image’s flow is unavailable.', 404);
  const assetKey = createHash('sha256').update(JSON.stringify('generationId' in target ? [userId, sourceType, sourceId ?? null, nodeId, original] : [userId, 'reference', original])).digest('hex');
  const { data: found, error } = await db.from('image_editor_assets').select('*').eq('user_id', userId).eq('asset_key', assetKey).maybeSingle();
  if (error) throw new FlowClientError('Could not load saved image editing. Please try again.', 503);
  if (found || !create) return found as MediaEditorAsset | null;
  const admin = createAdminClient();
  if (!sourceId) {
    // An upload can be edited before the first prompt creates a chat session.
    const { data: session, error } = await db.from('chat_sessions').insert({ user_id: userId, title: 'Image edits' }).select('id').single();
    if (error || !session) throw new FlowClientError('Could not save the image editing session.', 503);
    sourceId = session.id;
  }
  const id = crypto.randomUUID();
  const { error: insertError } = await admin.from('image_editor_assets').upsert({ id, user_id: userId, asset_key: assetKey,
    source_type: sourceType, source_id: sourceId, node_id: nodeId ?? `image:${id}`, original_image_url: original, model, generation_id: 'generationId' in target ? target.generationId : null },
    { onConflict: 'user_id,asset_key', ignoreDuplicates: true });
  if (insertError) throw new FlowClientError('Could not save this image for editing.', 503);
  const { data: saved, error: readError } = await db.from('image_editor_assets').select('*').eq('user_id', userId).eq('asset_key', assetKey).single();
  if (readError || !saved) throw new FlowClientError('Could not load the saved image.', 503);
  return saved as MediaEditorAsset;
}

export async function mediaEditorJobs(db: SupabaseClient, userId: string, asset: MediaEditorAsset): Promise<ImageEditJob[]> {
  const rows = [];
  for (let offset = 0; ; offset += 1000) {
    const { data, error } = await db.from('generations').select('id,node_id,status,fal_request_id,media_url,error_message,parameters,created_at')
      .eq('user_id', userId).eq('source_type', asset.source_type).eq('source_id', asset.source_id).eq('node_id', asset.node_id)
      .eq('parameters->>operation', 'image-edit').order('created_at').order('id').range(offset, offset + 999);
    if (error) throw new FlowClientError('Could not load saved image versions.', 503);
    rows.push(...(data ?? [])); if (!data || data.length < 1000) break;
  }
  return rows.flatMap(row => {
    const version = row.parameters?.imageEditVersion;
    if (!version || typeof version.originalImageUrl !== 'string' || canonicalizeGcsUrl(version.originalImageUrl) !== asset.original_image_url) return [];
    return [{ ...version, id: row.id, nodeId: asset.node_id, status: row.status, requestId: row.fal_request_id ?? undefined,
      endpoint: IMAGE_EDIT_ENDPOINT, imageUrl: row.media_url || undefined, errorMessage: row.error_message ?? undefined }];
  });
}
export async function requireAssetImages(db: SupabaseClient, userId: string, scope: EditorScope, values: unknown[]) {
  const asset = await requireMediaEditorAsset(db, userId, scope.assetId);
  const jobs = await mediaEditorJobs(db, userId, asset);
  const allowed = new Set([asset.original_image_url, ...jobs.filter(job => job.status === 'completed' && job.imageUrl).map(job => canonicalizeGcsUrl(job.imageUrl!))]);
  return Promise.all(values.map(async value => {
    const ref = ownedEditorRef(value, userId);
    if (!allowed.has(ref)) throw new FlowClientError('This version does not belong to the selected image.', 403);
    return { ref, url: ref.startsWith('gcs:') ? await signGcsRef(ref) : ref };
  }));
}
