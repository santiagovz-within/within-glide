import sharp from 'sharp';
import { maskWorkingSize, validateMaskDrawing, type MaskDrawing } from './maskGeneration';
import { signGcsRef } from './gcs';

// Internal generated/composite images can exceed the 100 MB original-upload
// cap. Bound fetches separately to accommodate an 80 MP RGBA PNG plus overhead.
const MAX_BYTES = 384 * 1024 * 1024;
const sharpOptions = { limitInputPixels: 80_000_000 };

interface MaskCrop { left: number; top: number; width: number; height: number }

function validateMaskCrop(crop: MaskCrop, width: number, height: number) {
  if (![crop.left, crop.top, crop.width, crop.height].every(Number.isSafeInteger)
    || crop.left < 0 || crop.top < 0 || crop.width < 1 || crop.height < 1
    || crop.left + crop.width > width || crop.top + crop.height > height) {
    throw new Error('Stored edit region does not match the source. Select the object again.');
  }
}

/** Keep an object and surrounding context at native detail whenever possible.
 * Broad selections retain the full scene. Round the context size to avoid a
 * different working resolution for every one-pixel change in a cached mask. */
function objectMaskCrop(width: number, height: number, bounds: MaskCrop): MaskCrop | undefined {
  const side = Math.max(512, Math.round(Math.max(bounds.width, bounds.height) * 2 / 128) * 128);
  const cropWidth = Math.min(width, side), cropHeight = Math.min(height, side);
  if (cropWidth * cropHeight >= width * height * .7) return;
  const centerX = Math.floor(bounds.left + (bounds.width - 1) / 2);
  const centerY = Math.floor(bounds.top + (bounds.height - 1) / 2);
  return { left: Math.max(0, Math.min(width - cropWidth, centerX - Math.floor(cropWidth / 2))),
    top: Math.max(0, Math.min(height - cropHeight, centerY - Math.floor(cropHeight / 2))),
    width: cropWidth, height: cropHeight };
}

export function validateMaskSourceUrl(value: unknown): asserts value is string {
  if (typeof value !== 'string') throw new Error('Connect a source image.');
  let url: URL;
  try { url = new URL(value); } catch { throw new Error('Invalid source image URL.'); }
  const bucket = process.env.GCS_BUCKET_NAME ?? 'within-glide';
  const supabaseHost = process.env.NEXT_PUBLIC_SUPABASE_URL ? new URL(process.env.NEXT_PUBLIC_SUPABASE_URL).hostname : '';
  const allowed = (url.hostname === 'storage.googleapis.com' && url.pathname.startsWith(`/${bucket}/`))
    || url.hostname === `${bucket}.storage.googleapis.com`
    || url.hostname === 'fal.media' || url.hostname.endsWith('.fal.media')
    || (url.hostname === supabaseHost && url.pathname.startsWith('/storage/v1/object/'));
  if (url.protocol !== 'https:' || url.username || url.password || url.port || !allowed) {
    throw new Error('Upload the source image to Glide before masking it.');
  }
}

export async function fetchMaskImage(url: string): Promise<Buffer> {
  const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(60_000) });
  if (!response.ok) throw new Error(`Could not load mask source (${response.status}).`);
  if (Number(response.headers.get('content-length')) > MAX_BYTES) throw new Error('Image exceeds the 384 MB processing limit.');
  if (!response.body) throw new Error('Image download was empty.');
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > MAX_BYTES) { await reader.cancel(); throw new Error('Image exceeds the 384 MB processing limit.'); }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

export async function renderBinaryMask(drawing: MaskDrawing): Promise<Buffer> {
  validateMaskDrawing(drawing);
  const { width, height } = drawing;
  const shapes = drawing.strokes.map(stroke => {
    const color = stroke.tool === 'brush' ? 'white' : 'black';
    const size = stroke.size * Math.min(width, height);
    const point = stroke.points[0];
    if (stroke.points.length === 1) return `<circle cx="${point.x * width}" cy="${point.y * height}" r="${size / 2}" fill="${color}"/>`;
    const path = stroke.points.map((p, i) => `${i ? 'L' : 'M'}${p.x * width},${p.y * height}`).join(' ');
    return `<path d="${path}" fill="none" stroke="${color}" stroke-width="${size}" stroke-linecap="round" stroke-linejoin="round"/>`;
  }).join('');
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><rect width="100%" height="100%" fill="black"/>${shapes}</svg>`;
  const pixels = await sharp(Buffer.from(svg), sharpOptions).removeAlpha().greyscale().threshold(128).raw().toBuffer();
  if (!pixels.some(value => value === 255)) throw new Error('Paint at least one area to regenerate.');
  return sharp(pixels, { raw: { width, height, channels: 1 } }).png().toBuffer();
}

export async function prepareMaskImages(source: Buffer, drawing: MaskDrawing) {
  const original = await sharp(source, sharpOptions).rotate().toColourspace('srgb').ensureAlpha().png().toBuffer();
  const metadata = await sharp(original, sharpOptions).metadata();
  if (metadata.width !== drawing.width || metadata.height !== drawing.height) {
    throw new Error('The source image changed size. Open Paint mask and repaint it.');
  }
  const mask = await renderBinaryMask(drawing);
  return prepareBinaryMaskImages(original, mask);
}

/** Shared preparation for painted masks and object segmentation masks. */
export async function prepareBinaryMaskImages(source: Buffer, binaryMask: Buffer, crop?: MaskCrop) {
  const original = await sharp(source, sharpOptions).rotate().toColourspace('srgb').ensureAlpha().png().toBuffer();
  const metadata = await sharp(original, sharpOptions).metadata();
  const maskMetadata = await sharp(binaryMask, sharpOptions).metadata();
  if (maskMetadata.width !== metadata.width || maskMetadata.height !== metadata.height) {
    throw new Error('The selection dimensions do not match the image. Select the object again.');
  }
  const mask = await sharp(binaryMask, sharpOptions).removeAlpha().greyscale().threshold(128).png().toBuffer();
  const region = crop ?? { left: 0, top: 0, width: metadata.width!, height: metadata.height! };
  validateMaskCrop(region, metadata.width!, metadata.height!);
  const work: MaskCompositeSource['work'] = { ...maskWorkingSize(region.width, region.height), ...(crop ? { crop } : {}) };
  const extend = { left: work.left, top: work.top, right: work.width - work.contentWidth - work.left,
    bottom: work.height - work.contentHeight - work.top, background: '#000000' };
  // Hard-mask generation requires an opaque BASE_IMAGE. Preserve source alpha
  // in `original`; the final compositor restores every unmasked RGBA pixel.
  const workingSource = await sharp(original, sharpOptions).extract(region).flatten({ background: '#ffffff' })
    .resize(work.contentWidth, work.contentHeight).extend(extend).removeAlpha().png().toBuffer();
  const workingMask = await sharp(mask, sharpOptions).extract(region).resize(work.contentWidth, work.contentHeight, { kernel: 'nearest' })
    .extend(extend).removeAlpha().greyscale().threshold(128).png().toBuffer();
  const maskPixels = await sharp(workingMask).raw().toBuffer();
  if (!maskPixels.some(value => value === 255)) throw new Error('The painted area is too small. Use a larger brush.');
  return { original, mask, workingSource, workingMask, work };
}

/** Keep the saved SAM mask exact. Object edits use a close-up and safety margin.
 * A bounded chamfer distance transform avoids a blur's infinite tail and keeps
 * every pixel outside the expanded selection completely unchanged. */
export async function prepareObjectMaskImages(source: Buffer, binaryMask: Buffer) {
  const { data, info: { width, height } } = await sharp(binaryMask, sharpOptions)
    .removeAlpha().greyscale().threshold(128).raw().toBuffer({ resolveWithObject: true });
  let left = width, top = height, right = 0, bottom = 0;
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    if (data[y * width + x]) {
      left = Math.min(left, x); top = Math.min(top, y);
      right = Math.max(right, x + 1); bottom = Math.max(bottom, y + 1);
    }
  }
  if (right <= left || bottom <= top) throw new Error('The selection is empty. Select the object again.');
  const bounds = { left, top, width: right - left, height: bottom - top };
  const crop = objectMaskCrop(width, height, bounds);
  // Scale to the selected object, not the full image: a ~660px cap uses the
  // validated 24px expansion / 8px feather. Small objects get smaller margins;
  // the 24px ceiling limits reconstruction of neighboring details.
  const expansion = Math.max(2, Math.min(24, Math.round(Math.max(bounds.width, bounds.height) * .036)));
  const feather = Math.max(2, Math.round(expansion / 3));
  const inner = expansion - feather / 2;
  const outer = expansion + feather / 2;
  const limit = Math.ceil(outer * 3) + 1;
  const distance = new Uint8Array(width * height);
  for (let i = 0; i < distance.length; i++) distance[i] = data[i] ? 0 : limit;
  // Orthogonal steps cost 3, diagonals 4; round corners rather than growing boxes.
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const i = y * width + x;
    let d = distance[i];
    if (x) d = Math.min(d, distance[i - 1] + 3);
    if (y) {
      d = Math.min(d, distance[i - width] + 3);
      if (x) d = Math.min(d, distance[i - width - 1] + 4);
      if (x + 1 < width) d = Math.min(d, distance[i - width + 1] + 4);
    }
    distance[i] = d;
  }
  const blend = Buffer.alloc(data.length);
  for (let y = height - 1; y >= 0; y--) for (let x = width - 1; x >= 0; x--) {
    const i = y * width + x;
    let d = distance[i];
    if (x + 1 < width) d = Math.min(d, distance[i + 1] + 3);
    if (y + 1 < height) {
      d = Math.min(d, distance[i + width] + 3);
      if (x) d = Math.min(d, distance[i + width - 1] + 4);
      if (x + 1 < width) d = Math.min(d, distance[i + width + 1] + 4);
    }
    distance[i] = d;
    const weight = Math.max(0, Math.min(1, (outer - d / 3) / (outer - inner)));
    blend[i] = Math.round(255 * weight * weight * (3 - 2 * weight));
    // The model can regenerate the entire blend support; no original-colored
    // strip is mixed back in merely because the provider saw a smaller mask.
    data[i] = d / 3 <= outer ? 255 : 0;
  }
  const raw = { width, height, channels: 1 as const };
  const generationMask = await sharp(data, { raw }).png().toBuffer();
  const prepared = await prepareBinaryMaskImages(source, generationMask, crop);
  // When downsampling, nearest-neighbor rounding can miss a fraction of the
  // blend support. One working pixel of padding covers that sampling error;
  // the full-resolution blend still strictly limits which pixels can change.
  let workingMask = prepared.workingMask;
  if (prepared.work.contentWidth < (crop?.width ?? width) || prepared.work.contentHeight < (crop?.height ?? height)) {
    const paddedMask = await sharp(workingMask).convolve({ width: 3, height: 3, kernel: Array(9).fill(1) }).png().toBuffer();
    // Sharp runs threshold before convolution within one pipeline, regardless
    // of call order. Binarize the completed padding so no gray pixels reach FAL.
    workingMask = await sharp(paddedMask).threshold(1).png().toBuffer();
  }
  return { ...prepared, workingMask, mask: await sharp(blend, { raw }).png().toBuffer() };
}

export interface MaskCompositeSource {
  sourceRef: string;
  maskRef: string;
  // Optional for compatibility with already queued full-image edits and painted masks.
  work: ReturnType<typeof maskWorkingSize> & { crop?: MaskCrop };
}

/** Binary masks retain the original byte-copy behavior. Object edits additionally
 * support a narrow grayscale blend, with exact RGBA preservation at weight zero. */
export async function compositeMaskPixels(source: Buffer, mask: Buffer, generated: Buffer, work: MaskCompositeSource['work']) {
  // New jobs retain the original encoded JPEG/WebP; older jobs store an
  // already-normalized PNG. Both must use the same orientation and color space
  // as the image used to prepare the mask and its full-resolution coordinates.
  const original = await sharp(source, sharpOptions).rotate().toColourspace('srgb').ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const { width, height } = original.info;
  const region = work.crop ?? { left: 0, top: 0, width, height };
  validateMaskCrop(region, width, height);
  const edit = await sharp(generated, sharpOptions).rotate().resize(work.width, work.height, { fit: 'fill' }).png().toBuffer();
  const edited = await sharp(edit).extract({ left: work.left, top: work.top, width: work.contentWidth, height: work.contentHeight })
    .resize(region.width, region.height, { fit: 'fill' }).toColourspace('srgb').ensureAlpha().raw().toBuffer();
  const maskPixels = await sharp(mask, sharpOptions).removeAlpha().greyscale().raw().toBuffer({ resolveWithObject: true });
  if (maskPixels.info.width !== width || maskPixels.info.height !== height) throw new Error('Stored mask dimensions do not match the source.');
  for (let y = 0; y < region.height; y++) for (let x = 0; x < region.width; x++) {
    const i = (region.top + y) * width + region.left + x;
    const weight = maskPixels.data[i] / 255;
    if (weight === 0) continue;
    const offset = i * 4;
    const editedOffset = (y * region.width + x) * 4;
    if (weight === 1) { edited.copy(original.data, offset, editedOffset, editedOffset + 4); continue; }
    // Interpolate premultiplied colors so transparent pixels do not add dark halos.
    const baseAlpha = original.data[offset + 3] / 255 * (1 - weight);
    const editAlpha = edited[editedOffset + 3] / 255 * weight;
    const alpha = baseAlpha + editAlpha;
    for (let channel = 0; channel < 3; channel++) {
      original.data[offset + channel] = alpha === 0 ? 0 : Math.round(
        (original.data[offset + channel] * baseAlpha + edited[editedOffset + channel] * editAlpha) / alpha);
    }
    original.data[offset + 3] = Math.round(alpha * 255);
  }
  return { buffer: await sharp(original.data, { raw: { width, height, channels: 4 } }).png().toBuffer(), width, height };
}

export async function finishMaskImage(generated: Buffer, source: MaskCompositeSource) {
  const [original, mask] = await Promise.all([source.sourceRef, source.maskRef].map(async ref => fetchMaskImage(await signGcsRef(ref))));
  return compositeMaskPixels(original, mask, generated, source.work);
}
