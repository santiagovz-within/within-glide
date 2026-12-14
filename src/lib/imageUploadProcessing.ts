import 'server-only';

import { createHash } from 'node:crypto';
import sharp from 'sharp';
import {
  IMAGE_UPLOAD_HARD_LIMIT_BYTES,
  IMAGE_UPLOAD_MAX_DIMENSION,
  IMAGE_UPLOAD_MAX_PIXELS,
} from '@/lib/utils/imageUploadLimits';

export class ImageUploadError extends Error {
  constructor(message: string, public readonly status = 400) {
    super(message);
    this.name = 'ImageUploadError';
  }
}

const FORMATS = {
  'image/png': { format: 'png', extension: 'png', magic: [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] },
  'image/jpeg': { format: 'jpeg', extension: 'jpg', magic: [0xff, 0xd8, 0xff] },
  'image/webp': { format: 'webp', extension: 'webp', magic: [0x52, 0x49, 0x46, 0x46] },
} as const;
const DECODE_OPTIONS = { limitInputPixels: IMAGE_UPLOAD_MAX_PIXELS, failOn: 'warning' as const };

// Serialise the complete download/convert/save operation, not only the encoder.
// Each 8K decoded image may use hundreds of MB even when its file is compact.
let processingTail: Promise<void> = Promise.resolve();
export async function withImageUploadProcessingSlot<T>(operation: () => Promise<T>): Promise<T> {
  const previous = processingTail;
  let release!: () => void;
  processingTail = new Promise<void>(resolve => { release = resolve; });
  await previous;
  try { return await operation(); }
  finally { release(); }
}

function animatedPng(input: Buffer): boolean {
  // libpng can read only the first APNG frame without reporting metadata.pages.
  for (let offset = 8; offset + 12 <= input.length;) {
    const length = input.readUInt32BE(offset);
    if (length > input.length - offset - 12) break;
    if (input.toString('ascii', offset + 4, offset + 8) === 'acTL') return true;
    offset += length + 12;
  }
  return false;
}

async function decodedPixelDigest(input: Buffer): Promise<string> {
  const digest = createHash('sha256');
  // Decode sequentially and retain only the hash, never two raw 8K buffers.
  for await (const chunk of sharp(input, DECODE_OPTIONS).ensureAlpha().raw()) digest.update(chunk);
  return digest.digest('hex');
}

export async function prepareLosslessImageUpload(input: Buffer, contentType: string): Promise<{
  bytes: Buffer; contentType: string; extension: string; width: number; height: number;
}> {
  if (input.length > IMAGE_UPLOAD_HARD_LIMIT_BYTES) {
    throw new ImageUploadError('Image is too large. The maximum upload size is 100 MB.', 413);
  }
  const format = FORMATS[contentType as keyof typeof FORMATS];
  if (!format) throw new ImageUploadError('Choose a PNG, JPEG, or WebP image.', 415);
  if (!format.magic.every((byte, index) => input[index] === byte)
    || (format.format === 'webp' && input.toString('ascii', 8, 12) !== 'WEBP')) {
    throw new ImageUploadError('The file contents do not match its image type.');
  }

  try {
    const metadata = await sharp(input, DECODE_OPTIONS).metadata();
    if (metadata.format !== format.format) throw new ImageUploadError('The file contents do not match its image type.');
    const { width, height } = metadata;
    if (!width || !height) throw new ImageUploadError('Image has no valid dimensions.');
    if (width > IMAGE_UPLOAD_MAX_DIMENSION || height > IMAGE_UPLOAD_MAX_DIMENSION
      || width * height > IMAGE_UPLOAD_MAX_PIXELS) {
      throw new ImageUploadError('Image exceeds the 8K limit. Use an image no larger than 8192 × 8192 pixels.', 413);
    }
    if ((metadata.pages ?? 1) > 1 || (format.format === 'png' && animatedPng(input))) {
      throw new ImageUploadError('Choose a still image. Animated images are not supported here.');
    }

    const original = { bytes: input, contentType, extension: format.extension, width, height };
    // Full decoding catches truncated files that still have readable metadata.
    const originalDigest = await decodedPixelDigest(input);
    // WebP only stores 8-bit channels. Preserve higher bit depth originals.
    if (metadata.depth !== 'uchar') return original;

    try {
      const candidate = await sharp(input, DECODE_OPTIONS).keepMetadata()
        .webp({ lossless: true, effort: 4 }).toBuffer();
      if (candidate.length >= input.length) return original;
      const output = await sharp(candidate, DECODE_OPTIONS).metadata();
      if (output.width !== width || output.height !== height || (output.orientation ?? 1) !== (metadata.orientation ?? 1)
        || (!!metadata.icc !== !!output.icc) || (metadata.icc && !metadata.icc.equals(output.icc!))) return original;
      // Sharp/libwebp can modify hidden RGB under transparent pixels, even in
      // lossless mode. Verify the decoded result before replacing the original.
      if (await decodedPixelDigest(candidate) !== originalDigest) return original;
      return { bytes: candidate, contentType: 'image/webp', extension: 'webp', width, height };
    } catch {
      // An optional optimisation must never discard a valid original upload.
      return original;
    }
  } catch (error) {
    if (error instanceof ImageUploadError) throw error;
    if (error instanceof Error && /pixel limit/i.test(error.message)) {
      throw new ImageUploadError('Image exceeds the 8K limit. Use an image no larger than 8192 × 8192 pixels.', 413);
    }
    throw new ImageUploadError('Image could not be decoded. The file may be corrupt or incomplete.');
  }
}
