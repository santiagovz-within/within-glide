import sharp from 'sharp';
import { maskWorkingSize, validateMaskDrawing, type MaskDrawing } from './maskGeneration';
import { signGcsRef } from './gcs';

const MAX_BYTES = 128 * 1024 * 1024;
const sharpOptions = { limitInputPixels: 80_000_000 };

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
  if (Number(response.headers.get('content-length')) > MAX_BYTES) throw new Error('Image exceeds the 128 MB limit.');
  if (!response.body) throw new Error('Image download was empty.');
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > MAX_BYTES) { await reader.cancel(); throw new Error('Image exceeds the 128 MB limit.'); }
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
export async function prepareBinaryMaskImages(source: Buffer, binaryMask: Buffer) {
  const original = await sharp(source, sharpOptions).rotate().toColourspace('srgb').ensureAlpha().png().toBuffer();
  const metadata = await sharp(original, sharpOptions).metadata();
  const maskMetadata = await sharp(binaryMask, sharpOptions).metadata();
  if (maskMetadata.width !== metadata.width || maskMetadata.height !== metadata.height) {
    throw new Error('The selection dimensions do not match the image. Select the object again.');
  }
  const mask = await sharp(binaryMask, sharpOptions).removeAlpha().greyscale().threshold(128).png().toBuffer();
  const work = maskWorkingSize(metadata.width!, metadata.height!);
  const extend = { left: work.left, top: work.top, right: work.width - work.contentWidth - work.left,
    bottom: work.height - work.contentHeight - work.top, background: '#000000' };
  // Hard-mask generation requires an opaque BASE_IMAGE. Preserve source alpha
  // in `original`; the final compositor restores every unmasked RGBA pixel.
  const workingSource = await sharp(original, sharpOptions).flatten({ background: '#ffffff' })
    .resize(work.contentWidth, work.contentHeight).extend(extend).removeAlpha().png().toBuffer();
  const workingMask = await sharp(mask, sharpOptions).resize(work.contentWidth, work.contentHeight, { kernel: 'nearest' })
    .extend(extend).removeAlpha().greyscale().threshold(128).png().toBuffer();
  const maskPixels = await sharp(workingMask).raw().toBuffer();
  if (!maskPixels.some(value => value === 255)) throw new Error('The painted area is too small. Use a larger brush.');
  return { original, mask, workingSource, workingMask, work };
}

export interface MaskCompositeSource {
  sourceRef: string;
  maskRef: string;
  work: ReturnType<typeof maskWorkingSize>;
}

/** Copy RGBA bytes rather than alpha-blending, preserving every unmasked pixel. */
export async function compositeMaskPixels(source: Buffer, mask: Buffer, generated: Buffer, work: MaskCompositeSource['work']) {
  const original = await sharp(source, sharpOptions).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const { width, height } = original.info;
  const edit = await sharp(generated, sharpOptions).rotate().resize(work.width, work.height, { fit: 'fill' }).png().toBuffer();
  const edited = await sharp(edit).extract({ left: work.left, top: work.top, width: work.contentWidth, height: work.contentHeight })
    .resize(width, height, { fit: 'fill' }).toColourspace('srgb').ensureAlpha().raw().toBuffer();
  const maskPixels = await sharp(mask, sharpOptions).removeAlpha().greyscale().raw().toBuffer({ resolveWithObject: true });
  if (maskPixels.info.width !== width || maskPixels.info.height !== height) throw new Error('Stored mask dimensions do not match the source.');
  for (let i = 0; i < width * height; i++) {
    if (maskPixels.data[i] > 127) edited.copy(original.data, i * 4, i * 4, i * 4 + 4);
  }
  return { buffer: await sharp(original.data, { raw: { width, height, channels: 4 } }).png().toBuffer(), width, height };
}

export async function finishMaskImage(generated: Buffer, source: MaskCompositeSource) {
  const [original, mask] = await Promise.all([source.sourceRef, source.maskRef].map(async ref => fetchMaskImage(await signGcsRef(ref))));
  return compositeMaskPixels(original, mask, generated, source.work);
}
