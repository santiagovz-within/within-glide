import 'server-only';

import { createHash } from 'node:crypto';
import sharp from 'sharp';
import type { ProviderImageFormat, ProviderImagePolicy } from '@/lib/providerImagePolicies';

export const PROVIDER_IMAGE_MAX_SOURCE_BYTES = 384 * 1024 * 1024;
export const PROVIDER_IMAGE_MAX_SOURCE_PIXELS = 80_000_000;
const PROCESSING_DEADLINE_MS = 120_000;
const TYPES = {
  jpeg: { contentType: 'image/jpeg', extension: 'jpg' },
  png: { contentType: 'image/png', extension: 'png' },
  webp: { contentType: 'image/webp', extension: 'webp' },
} as const;

export class ProviderImageError extends Error {
  constructor(message: string, readonly status = 400) { super(message); this.name = 'ProviderImageError'; }
}
export interface PreparedProviderImage {
  bytes: Buffer;
  contentType: string;
  extension: string;
  width: number;
  height: number;
  sourceWidth: number;
  sourceHeight: number;
  changed: boolean;
  /** True only when preparation preserved the oriented decoded pixels. */
  lossless: boolean;
}
/** Check container completeness before decoding. libvips can reuse a prior
 * partial PNG decode from its cache, so decoding alone is not a reliable
 * truncation check for repeated requests containing the same broken bytes. */
function validateContainer(input: Buffer, format: ProviderImageFormat) {
  const invalid = () => { throw new ProviderImageError('The image could not be decoded. Its file is incomplete or invalid.'); };
  if (format === 'jpeg') {
    if (input[0] !== 0xff || input[1] !== 0xd8 || input.lastIndexOf(Buffer.from([0xff, 0xd9])) < 2) invalid();
    return;
  }
  if (format === 'webp') {
    if (input.toString('ascii', 0, 4) !== 'RIFF' || input.toString('ascii', 8, 12) !== 'WEBP' || input.length < 20) invalid();
    const end = input.readUInt32LE(4) + 8;
    if (end > input.length) invalid();
    let offset = 12;
    while (offset + 8 <= end) {
      const length = input.readUInt32LE(offset + 4);
      offset += 8 + length + (length % 2);
      if (offset > end) invalid();
    }
    if (offset !== end) invalid();
    return;
  }
  if (!input.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) invalid();
  let imageData = false;
  for (let offset = 8; offset + 12 <= input.length;) {
    const length = input.readUInt32BE(offset);
    if (length > input.length - offset - 12) invalid();
    const type = input.toString('ascii', offset + 4, offset + 8);
    if (offset === 8 && (type !== 'IHDR' || length !== 13)) invalid();
    if (type === 'acTL') throw new ProviderImageError('Animated images cannot be used as a still-image reference.');
    if (type === 'IDAT') imageData = true;
    if (type === 'IEND') { if (length !== 0 || !imageData) invalid(); return; }
    offset += length + 12;
  }
  invalid();
}
function targetSize(width: number, height: number, policy: ProviderImagePolicy) {
  const aspect = width / height;
  if ((policy.minAspectRatio && aspect < policy.minAspectRatio) || (policy.maxAspectRatio && aspect > policy.maxAspectRatio)) {
    throw new ProviderImageError(`This model requires an image aspect ratio between ${policy.minAspectRatio ?? 0} and ${policy.maxAspectRatio ?? 'its maximum'}. Crop the image before submitting it.`);
  }
  const minimum = Math.max(policy.minDimension ? policy.minDimension / Math.min(width, height) : 0,
    policy.minPixels ? Math.sqrt(policy.minPixels / (width * height)) : 0);
  const maximum = Math.min(policy.maxDimension ? policy.maxDimension / Math.max(width, height) : Infinity,
    policy.maxPixels ? Math.sqrt(policy.maxPixels / (width * height)) : Infinity);
  if (minimum > maximum || (policy.geometry === 'preserve' && (minimum > 1 || maximum < 1))) {
    throw new ProviderImageError('This image does not meet the model’s dimension limits. Its dimensions cannot be changed safely for this operation.');
  }
  const scale = Math.min(maximum, Math.max(minimum, 1));
  const outWidth = scale > 1 ? Math.ceil(width * scale) : Math.floor(width * scale);
  const outHeight = scale > 1 ? Math.ceil(height * scale) : Math.floor(height * scale);
  if (!outWidth || !outHeight || (policy.minDimension && Math.min(outWidth, outHeight) < policy.minDimension)
    || (policy.maxDimension && Math.max(outWidth, outHeight) > policy.maxDimension)
    || (policy.maxPixels && outWidth * outHeight > policy.maxPixels)) {
    throw new ProviderImageError('This image cannot fit the model’s dimension limits without changing its aspect ratio.');
  }
  return { width: outWidth, height: outHeight };
}

/** Makes a disposable provider copy. The caller retains the original bytes.
 * This function never crops and never changes geometry for preserve policies. */
export async function prepareProviderImageBytes(input: Buffer, policy: ProviderImagePolicy): Promise<PreparedProviderImage> {
  if (!input.length || input.length > PROVIDER_IMAGE_MAX_SOURCE_BYTES) {
    throw new ProviderImageError('The source image is empty or exceeds the 384 MB processing limit.', 413);
  }
  if (!Number.isSafeInteger(policy.maxBytes) || policy.maxBytes < 1) throw new ProviderImageError('Invalid provider image budget.');
  const deadline = Date.now() + PROCESSING_DEADLINE_MS;
  const decode = (bytes: Buffer) => {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new ProviderImageError('Image preparation took too long. Please try again.', 503);
    return sharp(bytes, { limitInputPixels: PROVIDER_IMAGE_MAX_SOURCE_PIXELS, failOn: 'warning' })
      .timeout({ seconds: Math.max(1, Math.ceil(remaining / 1000)) });
  };
  try {
    const metadata = await decode(input).metadata();
    if (!metadata.format || !(metadata.format in TYPES) || !metadata.width || !metadata.height) {
      throw new ProviderImageError('Choose a still PNG, JPEG, or WebP image.');
    }
    const sourceFormat = metadata.format as ProviderImageFormat;
    validateContainer(input, sourceFormat);
    if ((metadata.pages ?? 1) > 1) throw new ProviderImageError('Animated images cannot be used as a still-image reference.');
    const rotated = (metadata.orientation ?? 1) >= 5 && (metadata.orientation ?? 1) <= 8;
    const sourceWidth = rotated ? metadata.height : metadata.width;
    const sourceHeight = rotated ? metadata.width : metadata.height;
    const { width, height } = targetSize(sourceWidth, sourceHeight, policy);
    const resized = width !== sourceWidth || height !== sourceHeight;
    const oriented = !metadata.orientation || metadata.orientation === 1;
    const opaque = !metadata.hasAlpha || (await decode(input).stats()).isOpaque;
    if (policy.alpha === 'opaque' && !opaque) throw new ProviderImageError('This model requires an opaque image. Remove transparency before submitting it.');
    const digest = async (bytes: Buffer) => {
      const hash = createHash('sha256');
      for await (const chunk of decode(bytes).rotate().toColourspace('srgb').ensureAlpha().raw()) hash.update(chunk);
      return hash.digest('hex');
    };
    let originalDigest: string | undefined;
    if (policy.binaryMask) {
      const { data, info } = await decode(input).rotate().toColourspace('srgb').ensureAlpha().raw().toBuffer({ resolveWithObject: true });
      let white = false;
      for (let offset = 0; offset < data.length; offset += info.channels) {
        const value = data[offset];
        if ((value !== 0 && value !== 255) || data[offset + 1] !== value || data[offset + 2] !== value || data[offset + 3] !== 255) {
          throw new ProviderImageError('The edit mask must be an opaque, black-and-white binary PNG.');
        }
        white ||= value === 255;
      }
      if (!white) throw new ProviderImageError('The edit mask must contain at least one editable white pixel.');
    } else originalDigest = await digest(input); // Full decode rejects truncated files even on passthrough.
    const result = (bytes: Buffer, format: ProviderImageFormat, lossless: boolean): PreparedProviderImage => ({
      bytes, ...TYPES[format], width, height, sourceWidth, sourceHeight, changed: bytes !== input, lossless,
    });
    const formatAllowed = policy.formats.includes(sourceFormat)
      && !(policy.alpha === 'png-opaque' && sourceFormat === 'png' && metadata.hasAlpha);
    if (input.length <= policy.maxBytes && oriented && !resized && formatAllowed) return result(input, sourceFormat, true);
    const pipeline = (keepMetadata = false) => {
      let image = decode(input).rotate();
      if (resized) image = image.resize(width, height, { fit: 'fill' });
      if (keepMetadata) image = image.keepMetadata();
      if (policy.alpha === 'opaque' || (policy.alpha === 'png-opaque' && opaque)) image = image.removeAlpha();
      return image;
    };
    const accept = async (bytes: Buffer, format: ProviderImageFormat, lossless: boolean) => {
      if (bytes.length > policy.maxBytes) return;
      const output = await decode(bytes).metadata();
      if (output.width !== width || output.height !== height || (output.orientation && output.orientation !== 1)) return;
      if (format === 'png' && policy.alpha === 'png-opaque' && output.hasAlpha) return;
      if (lossless && !resized) {
        // Preserve color interpretation as well as the decoded samples.
        if (!!metadata.icc !== !!output.icc || (metadata.icc && !metadata.icc.equals(output.icc!))) return;
        originalDigest ??= await digest(input);
        if (await digest(bytes) !== originalDigest) return;
      }
      return result(bytes, format, lossless && !resized);
    };
    if (policy.binaryMask) {
      const candidate = await pipeline().png({ compressionLevel: 9 }).toBuffer();
      if (candidate.length <= policy.maxBytes) return result(candidate, 'png', true);
      throw new ProviderImageError('The edit mask exceeds the model’s size limit. Its dimensions cannot be changed independently of the image.', 413);
    }
    // WebP is only lossless for 8-bit input. Higher precision originals can pass
    // through unchanged; any necessary 8-bit provider conversion is marked lossy.
    if (metadata.depth === 'uchar' && policy.formats.includes('webp')) {
      try {
        const candidate = await pipeline(true).webp({ lossless: true, effort: 0 }).toBuffer();
        const accepted = await accept(candidate, 'webp', true);
        if (accepted) return accepted;
      } catch (error) {
        if (error instanceof ProviderImageError) throw error;
        // Continue with another supported encoding; the source remains intact.
      }
    }
    if (metadata.depth === 'uchar' && policy.formats.includes('png')
      && (sourceFormat !== 'png' || !oriented || resized || !formatAllowed)) {
      try {
        const candidate = await pipeline(true).png({ compressionLevel: 9 }).toBuffer();
        const accepted = await accept(candidate, 'png', true);
        if (accepted) return accepted;
      } catch (error) { if (error instanceof ProviderImageError) throw error; }
    }
    for (const quality of [95, 90, 85, 75, 65]) {
      for (const format of policy.formats) {
        if (format === 'png' || (format === 'jpeg' && !opaque)) continue;
        try {
          const image = pipeline().toColourspace('srgb');
          const candidate = await (format === 'webp' ? image.webp({ quality }) : image.removeAlpha().jpeg({ quality })).toBuffer();
          const accepted = await accept(candidate, format, false);
          if (accepted) return accepted;
        } catch (error) {
          if (error instanceof ProviderImageError) throw error;
          // An encoder may have a narrower dimension limit than another format.
          // Try the remaining supported encodings without altering geometry.
        }
      }
    }
    throw new ProviderImageError('This image cannot fit the model’s file-size limit at its required resolution. Use a smaller image or another model.', 413);
  } catch (error) {
    if (error instanceof ProviderImageError) throw error;
    if (error instanceof Error && /timeout|timed out/i.test(error.message)) throw new ProviderImageError('Image preparation took too long. Please try again.', 503);
    if (error instanceof Error && /pixel limit/i.test(error.message)) throw new ProviderImageError('The source image exceeds the 80-megapixel processing limit.', 413);
    throw new ProviderImageError('The image could not be decoded. Choose a valid PNG, JPEG, or WebP image.');
  }
}
