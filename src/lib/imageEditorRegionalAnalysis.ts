import 'server-only';

import type { GoogleGenAI } from '@google/genai';
import sharp from 'sharp';
import { analyzeEditorImage } from '@/lib/imageEditorAnalysis';
import { validateEditorObject, type DetectedEditorObject } from '@/lib/imageEditorServer';

interface Analysis { width: number; height: number; objects: DetectedEditorObject[] }
interface Rectangle { left: number; top: number; right: number; bottom: number }
interface RegionalInput {
  /** The final composited image, with every pixel outside mask preserved. */
  original: Buffer;
  width: number;
  height: number;
  mask: Buffer;
  baseAnalysis: Analysis;
  editedObjectId?: string;
}

const SHARP_OPTIONS = { limitInputPixels: 80_000_000 };
const area = (rect: Rectangle) => (rect.right - rect.left) * (rect.bottom - rect.top);
const intersects = (a: Rectangle, b: Rectangle) => a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
const contains = (outer: Rectangle, inner: Rectangle) => outer.left <= inner.left && outer.top <= inner.top && outer.right >= inner.right && outer.bottom >= inner.bottom;
const union = (a: Rectangle, b: Rectangle): Rectangle => ({
  left: Math.min(a.left, b.left), top: Math.min(a.top, b.top), right: Math.max(a.right, b.right), bottom: Math.max(a.bottom, b.bottom),
});
const objectRect = (object: DetectedEditorObject, width: number, height: number): Rectangle => ({
  left: object.crop.x * width / 100, top: object.crop.y * height / 100,
  right: (object.crop.x + object.crop.width) * width / 100, bottom: (object.crop.y + object.crop.height) * height / 100,
});

function hitsMask(rect: Rectangle, pixels: Buffer, width: number, changed: Rectangle) {
  const left = Math.max(changed.left, Math.floor(rect.left)), right = Math.min(changed.right, Math.ceil(rect.right));
  const top = Math.max(changed.top, Math.floor(rect.top)), bottom = Math.min(changed.bottom, Math.ceil(rect.bottom));
  for (let y = top; y < bottom; y++) for (let x = left; x < right; x++) {
    if (pixels[y * width + x] > 127) return true;
  }
  return false;
}

function substantialOverlap(a: Rectangle, b: Rectangle) {
  if (!intersects(a, b)) return false;
  const overlap = (Math.min(a.right, b.right) - Math.max(a.left, b.left)) * (Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top));
  return overlap / (area(a) + area(b) - overlap) > .5;
}

/**
 * Refresh a local edit without rediscovering unchanged objects. Undefined means
 * the caller should analyze the whole image. Provider failures propagate rather
 * than silently purchasing an additional full-image request.
 */
export async function analyzeEditedRegion(ai: Pick<GoogleGenAI, 'models'>, input: RegionalInput): Promise<Analysis | undefined> {
  const { original, mask, width, height, baseAnalysis, editedObjectId } = input;
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1 || width * height > 80_000_000
    || baseAnalysis.width !== width || baseAnalysis.height !== height || !Array.isArray(baseAnalysis.objects)
    || !baseAnalysis.objects.length || baseAnalysis.objects.length > 16) return;

  const objects = baseAnalysis.objects;
  try { objects.forEach(validateEditorObject); } catch { return; }
  if (new Set(objects.map(object => object.id)).size !== objects.length
    || (editedObjectId && !objects.some(object => object.id === editedObjectId))) return;

  let pixels: Buffer;
  try {
    const [imageMetadata, maskMetadata] = await Promise.all([
      sharp(original, SHARP_OPTIONS).metadata(), sharp(mask, SHARP_OPTIONS).metadata(),
    ]);
    if (imageMetadata.width !== width || imageMetadata.height !== height || maskMetadata.width !== width || maskMetadata.height !== height
      || (imageMetadata.pages ?? 1) > 1 || (maskMetadata.pages ?? 1) > 1) return;
    pixels = await sharp(mask, SHARP_OPTIONS).removeAlpha().greyscale().raw().toBuffer();
  } catch { return; }
  let left = width, top = height, right = 0, bottom = 0;
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    if (pixels[y * width + x] > 127) {
      left = Math.min(left, x); top = Math.min(top, y); right = Math.max(right, x + 1); bottom = Math.max(bottom, y + 1);
    }
  }
  if (right <= left || bottom <= top) return;
  const changed: Rectangle = { left, top, right, bottom };
  const boxes = objects.map(object => objectRect(object, width, height));
  const affected = objects.map((object, index) => object.id === editedObjectId || hitsMask(boxes[index], pixels, width, changed));
  if (!affected.some(Boolean)) return;
  let region = changed;
  for (let i = 0; i < boxes.length; i++) if (affected[i]) region = union(region, boxes[i]);
  const padding = Math.max(8, Math.ceil(Math.min(width, height) * .025));
  const padded = (rect: Rectangle): Rectangle => ({
    left: Math.max(0, Math.floor(rect.left) - padding), top: Math.max(0, Math.floor(rect.top) - padding),
    right: Math.min(width, Math.ceil(rect.right) + padding), bottom: Math.min(height, Math.ceil(rect.bottom) + padding),
  });
  region = padded(region);
  // Include complete context objects if the crop would cut through them. They
  // retain their old metadata; this prevents clipped neighbors becoming new items.
  for (let pass = 0; pass < objects.length; pass++) {
    let expanded = false;
    for (const box of boxes) if (intersects(region, box) && !contains(region, box)) {
      region = union(region, padded(box)); expanded = true;
    }
    if (!expanded) break;
  }
  // A broad crop provides little savings and loses useful full-scene context.
  if (area(region) >= width * height * .7) return;

  const cropWidth = region.right - region.left, cropHeight = region.bottom - region.top;
  const jpeg = await sharp(original, SHARP_OPTIONS).extract({ left: region.left, top: region.top, width: cropWidth, height: cropHeight })
    .resize({ width: 1536, height: 1536, fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 85 }).toBuffer();
  const found = await analyzeEditorImage(ai, jpeg, {
    allowEmpty: true,
    instructionSuffix: 'This image is a crop of a locally edited image. Report the visible editable items in this crop using coordinates relative to this crop. An edited item may have been removed: an empty objects array is valid. Do not invent a replacement for a removed item.',
  });
  const unchanged = objects.filter((_, index) => !affected[index]);
  const unchangedBoxes = boxes.filter((_, index) => !affected[index]);
  const affectedBoxes = boxes.filter((_, index) => affected[index]);
  const refreshed: DetectedEditorObject[] = [];
  for (const object of found) {
    try { validateEditorObject(object); } catch { return; }
    const mapped: DetectedEditorObject = { ...object, outline: '',
      crop: { x: (region.left + object.crop.x / 100 * cropWidth) / width * 100,
        y: (region.top + object.crop.y / 100 * cropHeight) / height * 100,
        width: object.crop.width / 100 * cropWidth / width * 100, height: object.crop.height / 100 * cropHeight / height * 100 },
      point: { x: (region.left + object.point.x / 100 * cropWidth) / width * 100,
        y: (region.top + object.point.y / 100 * cropHeight) / height * 100 },
    };
    const box = objectRect(mapped, width, height);
    const changedPixels = hitsMask(box, pixels, width, changed);
    const isUnchanged = unchangedBoxes.some(previous => substantialOverlap(previous, box));
    if (isUnchanged) {
      // A previously unaffected item now straddling edited pixels is ambiguous.
      if (changedPixels) return;
      continue;
    }
    if (!changedPixels && !affectedBoxes.some(previous => intersects(previous, box))) continue;
    // A newly detected object reaching a crop edge may extend outside our view.
    const edge = Math.max(1, Math.min(cropWidth, cropHeight) * .005);
    if ((region.left > 0 && box.left <= region.left + edge)
      || (region.top > 0 && box.top <= region.top + edge)
      || (region.right < width && box.right >= region.right - edge)
      || (region.bottom < height && box.bottom >= region.bottom - edge)) return;
    refreshed.push({ ...mapped, id: crypto.randomUUID() });
  }
  if (unchanged.length + refreshed.length > 16) return;
  return { width, height, objects: [...unchanged, ...refreshed] };
}
