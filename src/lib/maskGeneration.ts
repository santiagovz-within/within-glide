import { canonicalizeGcsUrl } from '@/lib/utils/mediaUtils';

export const MASK_ENDPOINT = 'google/nano-banana-3/edit';
export const MASK_RESOLUTION = '2K';
export interface MaskPoint { x: number; y: number }
export interface MaskStroke { tool: 'brush' | 'eraser'; size: number; points: MaskPoint[] }
export interface MaskDrawing { width: number; height: number; strokes: MaskStroke[] }
export interface MaskVersion {
  id: string;
  originalImageUrl: string;
  baseImageUrl: string;
  baseVersionId?: string;
  imageUrl: string;
  prompt: string;
  createdAt: string;
  drawing?: MaskDrawing;
}
export interface MaskJob extends Omit<MaskVersion, 'imageUrl'> {
  imageUrl?: string;
  requestId?: string;
  status: string;
  errorMessage?: string;
}

export function sameMaskImage(a?: string, b?: string): boolean {
  return !!a && !!b && canonicalizeGcsUrl(a) === canonicalizeGcsUrl(b);
}

/** Keep every branch and deduplicate resumed results by the generation ID. */
export function mergeMaskVersions(existing: MaskVersion[], incoming: MaskVersion[]): MaskVersion[] {
  const versions = new Map(existing.map(version => [version.id, version]));
  for (const version of incoming) versions.set(version.id, { ...versions.get(version.id), ...version });
  return [...versions.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
}

export function validateMaskDrawing(value: unknown): MaskDrawing {
  const drawing = value as MaskDrawing | undefined;
  if (!drawing || !Number.isSafeInteger(drawing.width) || !Number.isSafeInteger(drawing.height)
    || drawing.width < 1 || drawing.height < 1 || drawing.width > 32768 || drawing.height > 32768
    || drawing.width * drawing.height > 80_000_000
    || !Array.isArray(drawing.strokes) || !drawing.strokes.length || drawing.strokes.length > 1000) {
    throw new Error('Paint a mask on an image of up to 80 megapixels.');
  }
  let points = 0;
  for (const stroke of drawing.strokes) {
    if (!stroke || !['brush', 'eraser'].includes(stroke.tool) || !Number.isFinite(stroke.size)
      || stroke.size <= 0 || stroke.size > 1 || !Array.isArray(stroke.points) || !stroke.points.length) {
      throw new Error('Invalid mask stroke. Repaint the mask and try again.');
    }
    points += stroke.points.length;
    if (points > 50_000 || stroke.points.some(point => !point || !Number.isFinite(point.x)
      || !Number.isFinite(point.y) || point.x < 0 || point.x > 1 || point.y < 0 || point.y > 1)) {
      throw new Error('The mask is too complex or has invalid coordinates. Clear it and repaint.');
    }
  }
  return drawing;
}

/** Conservative hard-mask working canvas: 512–2048px per side, no stretching.
 * Small/narrow inputs are padded; the result is cropped back before compositing.
 */
export function maskWorkingSize(width: number, height: number) {
  const scale = Math.min(1, 2048 / Math.max(width, height));
  const contentWidth = Math.max(1, Math.round(width * scale));
  const contentHeight = Math.max(1, Math.round(height * scale));
  const workingWidth = Math.max(512, contentWidth);
  const workingHeight = Math.max(512, contentHeight);
  return { width: workingWidth, height: workingHeight, contentWidth, contentHeight,
    left: Math.floor((workingWidth - contentWidth) / 2), top: Math.floor((workingHeight - contentHeight) / 2) };
}
