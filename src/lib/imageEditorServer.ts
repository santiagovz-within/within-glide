import 'server-only';

import { createHmac, timingSafeEqual } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import sharp from 'sharp';
import { FlowClientError, isClientId, requireGenerationClient } from '@/lib/flowClients';
import { signGcsRef } from '@/lib/gcs';
import { canonicalizeGcsUrl } from '@/lib/utils/mediaUtils';
import { requireAssetImages, type EditorScope } from '@/lib/mediaImageEditorServer';
import { isImageEditorNode } from '@/lib/imageEdits';
import { fetchMaskImage, validateMaskSourceUrl } from '@/lib/maskGenerationServer';

export const OBJECT_SEGMENT_ENDPOINT = 'fal-ai/sam-3/image';
export const IMAGE_EDITOR_ANALYSIS_MODEL = 'gemini-3.7-flash';
const SHARP_OPTIONS = { limitInputPixels: 80_000_000 };
const COLORS = ['#ffc9d9', '#b7a6ff', '#9fbbef', '#ffd78e', '#b6dfbb', '#e1b4fa'];

export interface DetectedEditorObject {
  id: string;
  label: string;
  description: string;
  color: string;
  outline: string;
  point: { x: number; y: number };
  crop: { x: number; y: number; width: number; height: number };
}

export interface EditorSelection {
  userId: string;
  sourceId: string;
  nodeId: string;
  imageUrl: string;
  maskRef: string;
  width: number;
  height: number;
  objectId: string;
  objectLabel: string;
  expiresAt: number;
}

export interface EditorQueueReceipt {
  userId: string;
  sourceId: string;
  nodeId: string;
  versionId: string;
  requestId: string;
  expiresAt: number;
}

export function validateEditorIds(sourceId: unknown, nodeId?: unknown): asserts sourceId is string {
  if (!isClientId(sourceId) || (nodeId !== undefined && (typeof nodeId !== 'string' || !nodeId || nodeId.length > 200))) {
    throw new FlowClientError('Save the flow before editing an image.');
  }
}

/** Allow only source images already belonging to this user's node/flow. */
export async function requireEditorImages(db: SupabaseClient, userId: string, sourceId: string, nodeId: string, values: unknown[], scope?: EditorScope) {
  if (scope?.assetId) return requireAssetImages(db, userId, scope, values);
  validateEditorIds(sourceId, nodeId);
  if (typeof nodeId !== 'string' || !nodeId) throw new FlowClientError('Choose an image node.');
  await requireGenerationClient(db, userId, { sourceType: 'canvas', sourceId });
  const { data: flow, error: flowError } = await db.from('flows').select('flow_data').eq('id', sourceId).eq('user_id', userId).maybeSingle();
  if (flowError) throw new FlowClientError('Could not verify this image. Please try again.', 503);
  if (!flow) throw new FlowClientError('Flow not found.', 404);
  const nodes = flow.flow_data?.nodes;
  const node = Array.isArray(nodes) ? nodes.find(item => item?.id === nodeId) : undefined;
  if (node && !isImageEditorNode(node)) throw new FlowClientError('Open a generated or uploaded image to edit it.');
  const allowed = new Set<string>();
  function remember(value: unknown) {
    if (typeof value === 'string') allowed.add(canonicalizeGcsUrl(value));
    else if (Array.isArray(value)) value.forEach(remember);
  }
  remember(node?.data?.generatedImages);
  remember(node?.data?.generationSlots);
  remember(node?.data?.generationHistory);
  if (node?.type === 'imageInputNode' || node?.type === 'mediaInputNode') remember(node.data?.imageUrl);
  for (const history of node?.data?.imageEdits ?? []) {
    remember(history?.originalImageUrl);
    for (const version of history?.versions ?? []) remember(version?.imageUrl);
  }
  // Older generated images remain editable even in a long-running flow. Page
  // through node generations instead of silently cutting history at 1000 rows.
  for (let offset = 0; ; offset += 1000) {
    const { data: rows, error } = await db.from('generations').select('media_url').eq('user_id', userId).eq('source_type', 'canvas')
      .eq('source_id', sourceId).eq('node_id', nodeId).eq('status', 'completed').order('id').range(offset, offset + 999);
    if (error) throw new FlowClientError('Could not verify this image. Please try again.', 503);
    for (const row of rows ?? []) remember(row.media_url);
    if (!rows || rows.length < 1000) break;
  }
  const refs = values.map(value => {
    if (typeof value !== 'string' || value.length > 16000) throw new FlowClientError('Choose an image to edit.');
    // Validate the bucket/host before canonicalizing so another bucket cannot
    // be turned into a ref in our bucket.
    if (!value.startsWith('gcs:')) validateMaskSourceUrl(value);
    const ref = canonicalizeGcsUrl(value);
    // Flow JSON is user-writable; listing another account's private object in
    // a node must never grant access to our storage signer.
    if (ref.startsWith('gcs:') && !ref.startsWith(`gcs:${userId}/`) && !ref.startsWith(`gcs:refs/${userId}/`)) {
      throw new FlowClientError('This image does not belong to your account.', 403);
    }
    if (!allowed.has(ref)) throw new FlowClientError('This image does not belong to the selected flow node.', 403);
    return ref;
  });
  return Promise.all(refs.map(async ref => ({ ref, url: ref.startsWith('gcs:') ? await signGcsRef(ref) : ref })));
}

/** Reference uploads are user-owned; they need not already be in node history. */
export async function resolveEditorReference(value: unknown, userId: string) {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') throw new FlowClientError('Invalid reference image.');
  if (!value.startsWith('gcs:')) validateMaskSourceUrl(value);
  const ref = canonicalizeGcsUrl(value);
  if (!ref.startsWith(`gcs:${userId}/`) && !ref.startsWith(`gcs:refs/${userId}/`)) throw new FlowClientError('Upload a reference image to your account first.', 403);
  return { ref, url: await signGcsRef(ref) };
}

export async function loadEditorImage(url: string) {
  const bytes = await fetchMaskImage(url);
  const metadata = await sharp(bytes, SHARP_OPTIONS).metadata();
  if ((metadata.pages ?? 1) > 1) throw new FlowClientError('Object editing supports still images. Choose a PNG, JPG, or WebP image.');
  const original = await sharp(bytes, SHARP_OPTIONS).rotate().toColourspace('srgb').ensureAlpha().png().toBuffer();
  const size = await sharp(original).metadata();
  const formats = {
    jpeg: { contentType: 'image/jpeg', extension: 'jpg' },
    png: { contentType: 'image/png', extension: 'png' },
    webp: { contentType: 'image/webp', extension: 'webp' },
  } as const;
  const encodedFormat = formats[metadata.format as keyof typeof formats];
  // Keep the compact source for queued compositing. Expanding an 8K JPEG to
  // PNG can add hundreds of MB to storage before any edit has been generated.
  // Older uncommon static formats retain their existing normalized PNG path.
  const encoded = encodedFormat ? { bytes, ...encodedFormat }
    : { bytes: original, contentType: 'image/png', extension: 'png' };
  return { original, encoded, width: size.width!, height: size.height! };
}

function selectionSecret() {
  const secret = process.env.IMAGE_EDITOR_SIGNING_SECRET || process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!secret) throw new Error('Image editor signing is not configured.');
  return secret;
}

/** Fail before any paid work if this server cannot attest selections/receipts. */
export function ensureEditorSigningConfigured() {
  selectionSecret();
}

export function signEditorQueueReceipt(receipt: EditorQueueReceipt) {
  const payload = Buffer.from(JSON.stringify(receipt)).toString('base64url');
  const signature = createHmac('sha256', selectionSecret()).update(`image-editor:queue:v1:${payload}`).digest('base64url');
  return `${payload}.${signature}`;
}

export function verifyEditorQueueReceipt(token: unknown, userId: string): EditorQueueReceipt {
  if (typeof token !== 'string' || token.length > 8000) throw new FlowClientError('Invalid edit recovery receipt.');
  const [payload, supplied, extra] = token.split('.');
  const expected = createHmac('sha256', selectionSecret()).update(`image-editor:queue:v1:${payload}`).digest();
  const signature = Buffer.from(supplied ?? '', 'base64url');
  if (extra || signature.length !== expected.length || !timingSafeEqual(signature, expected)) throw new FlowClientError('Invalid edit recovery receipt.');
  let receipt: EditorQueueReceipt;
  try { receipt = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')); }
  catch { throw new FlowClientError('Invalid edit recovery receipt.'); }
  if (receipt.userId !== userId || !isClientId(receipt.sourceId) || !isClientId(receipt.versionId)
    || typeof receipt.nodeId !== 'string' || typeof receipt.requestId !== 'string' || !receipt.requestId
    || !Number.isFinite(receipt.expiresAt) || receipt.expiresAt < Date.now()) throw new FlowClientError('This edit recovery receipt has expired or belongs to another user.', 403);
  return receipt;
}

export function signEditorSelection(selection: EditorSelection): string {
  const payload = Buffer.from(JSON.stringify(selection)).toString('base64url');
  const signature = createHmac('sha256', selectionSecret()).update(`image-editor:v1:${payload}`).digest('base64url');
  return `${payload}.${signature}`;
}

export function verifyEditorSelection(token: unknown, scope: Pick<EditorSelection, 'userId' | 'sourceId' | 'nodeId' | 'imageUrl'>): EditorSelection {
  if (typeof token !== 'string' || token.length > 24000) throw new FlowClientError('Select the object again before generating.');
  const [payload, supplied, extra] = token.split('.');
  const expected = createHmac('sha256', selectionSecret()).update(`image-editor:v1:${payload}`).digest();
  const signature = Buffer.from(supplied ?? '', 'base64url');
  if (extra || signature.length !== expected.length || !timingSafeEqual(signature, expected)) throw new FlowClientError('The object selection is invalid. Select it again.');
  let selection: EditorSelection;
  try { selection = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')); }
  catch { throw new FlowClientError('The object selection is invalid. Select it again.'); }
  if (selection.userId !== scope.userId || selection.sourceId !== scope.sourceId || selection.nodeId !== scope.nodeId
    || selection.imageUrl !== canonicalizeGcsUrl(scope.imageUrl) || !Number.isFinite(selection.expiresAt) || selection.expiresAt < Date.now()
    || !selection.maskRef?.startsWith(`gcs:${scope.userId}/image-editor/`)) {
    throw new FlowClientError('The image or selection changed. Select the object again.');
  }
  return selection;
}

export function validateEditorObject(value: unknown): DetectedEditorObject {
  const object = value as DetectedEditorObject;
  const values = [object?.point?.x, object?.point?.y, object?.crop?.x, object?.crop?.y, object?.crop?.width, object?.crop?.height];
  if (!object || typeof object.id !== 'string' || !object.id || object.id.length > 100
    || typeof object.label !== 'string' || !object.label.trim() || object.label.length > 100
    || typeof object.description !== 'string' || object.description.length > 500
    || values.some(n => !Number.isFinite(n) || n < 0 || n > 100)
    || object.crop.width <= 0 || object.crop.height <= 0
    || object.crop.x + object.crop.width > 100.01 || object.crop.y + object.crop.height > 100.01) {
    throw new FlowClientError('The selected object is invalid. Analyze the image again.');
  }
  return object;
}

/** Gemini boxes use [ymin,xmin,ymax,xmax], normalized to 0–1000. */
export function parseDetectedObjects(text: string): DetectedEditorObject[] {
  let parsed;
  const trimmed = text.trim();
  const fenced = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  try { parsed = JSON.parse(fenced?.[1] ?? trimmed); }
  catch { throw new FlowClientError('The image analysis could not be read. Try again.', 502); }
  if (!Array.isArray(parsed?.objects)) throw new FlowClientError('No objects were found. Try analyzing again.', 502);
  const objects = parsed.objects.slice(0, 16).flatMap((item: { label?: unknown; description?: unknown; box?: unknown; point?: unknown }, index: number) => {
    const box = item?.box as number[];
    if (!Array.isArray(box) || box.length !== 4 || box.some(n => !Number.isFinite(n))) return [];
    const [top, left, bottom, right] = box.map(n => Math.max(0, Math.min(1000, n)) / 10);
    if (bottom <= top || right <= left || typeof item.label !== 'string' || !item.label.trim()) return [];
    const point = item.point as number[] | undefined;
    const x = point?.length === 2 && Number.isFinite(point[1]) ? Math.max(left, Math.min(right, point[1] / 10)) : (left + right) / 2;
    const y = point?.length === 2 && Number.isFinite(point[0]) ? Math.max(top, Math.min(bottom, point[0] / 10)) : (top + bottom) / 2;
    return [{ id: crypto.randomUUID(), label: item.label.trim().slice(0, 100), description: typeof item.description === 'string' ? item.description.slice(0, 500) : item.label.trim().slice(0, 100),
      color: COLORS[index % COLORS.length], outline: '', point: { x, y }, crop: { x: left, y: top, width: right - left, height: bottom - top } }];
  });
  if (parsed.objects.length && !objects.length) throw new FlowClientError('The analysis did not contain usable object selections. Try again.', 502);
  return objects;
}

export function samObjectInput(imageUrl: string, object: DetectedEditorObject, width: number, height: number) {
  validateEditorObject(object);
  const x = (value: number) => Math.max(0, Math.min(width - 1, Math.round(value / 100 * width)));
  const y = (value: number) => Math.max(0, Math.min(height - 1, Math.round(value / 100 * height)));
  return { image_url: imageUrl, prompt: object.description || object.label,
    point_prompts: [{ x: x(object.point.x), y: y(object.point.y), label: 1 as const }],
    box_prompts: [{ x_min: x(object.crop.x), y_min: y(object.crop.y), x_max: x(object.crop.x + object.crop.width), y_max: y(object.crop.y + object.crop.height) }],
    apply_mask: false, output_format: 'png' as const, return_multiple_masks: true, max_masks: 3, include_scores: true };
}

/** SAM can emit alpha masks or grayscale masks. Normalize to lossless binary PNG. */
export async function normalizeObjectMask(bytes: Buffer, width: number, height: number) {
  const source = sharp(bytes, SHARP_OPTIONS);
  const metadata = await source.metadata();
  const stats = metadata.hasAlpha ? await source.stats() : undefined;
  const useAlpha = metadata.hasAlpha && stats!.channels.at(-1)!.min < 255;
  const pipeline = useAlpha ? source.extractChannel('alpha') : source.removeAlpha().greyscale();
  const pixels = await pipeline.resize(width, height, { fit: 'fill', kernel: 'nearest' }).threshold(128).raw().toBuffer();
  if (!pixels.some(n => n === 255)) throw new FlowClientError('No object pixels were selected. Choose another item or analyze again.', 422);
  return { pixels, mask: await sharp(pixels, { raw: { width, height, channels: 1 } }).png().toBuffer() };
}

export function scoreObjectMask(pixels: Buffer, width: number, height: number, object: DetectedEditorObject) {
  const px = Math.min(width - 1, Math.floor(object.point.x / 100 * width));
  const py = Math.min(height - 1, Math.floor(object.point.y / 100 * height));
  const left = object.crop.x / 100 * width, top = object.crop.y / 100 * height;
  const right = left + object.crop.width / 100 * width, bottom = top + object.crop.height / 100 * height;
  let selected = 0, inside = 0;
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    if (pixels[y * width + x] > 127) { selected++; if (x >= left && x <= right && y >= top && y <= bottom) inside++; }
  }
  return (pixels[py * width + px] > 127 ? 2 : 0) + inside / Math.max(1, selected);
}
