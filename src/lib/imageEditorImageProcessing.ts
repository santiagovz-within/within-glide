import 'server-only';

import sharp from 'sharp';
import { FlowClientError } from '@/lib/flowClients';
// Provider working copies have a separate budget from full-resolution stored originals.
const IMAGE_UPLOAD_MAX_DIMENSION = 2048;
const IMAGE_UPLOAD_TARGET_BYTES = 2 * 1024 * 1024;

const SHARP_OPTIONS = { limitInputPixels: 80_000_000 };
const FORMATS = {
  png: { mime: 'image/png', extension: 'png' },
  jpeg: { mime: 'image/jpeg', extension: 'jpg' },
  webp: { mime: 'image/webp', extension: 'webp' },
} as const;

/**
 * Prepare disposable provider working copies; stored originals stay full resolution.
 * Binary-mask model requests are limited to 2K independently of upload limits.
 * Working sources retain their exact dimensions so the mask stays aligned.
 */
export async function prepareEditorProviderImage(bytes: Buffer, preserveDimensions = false) {
  const metadata = await sharp(bytes, SHARP_OPTIONS).metadata();
  const format = metadata.format && FORMATS[metadata.format as keyof typeof FORMATS];
  if (!format || !metadata.width || !metadata.height || (metadata.pages ?? 1) > 1) {
    throw new FlowClientError('Choose a still PNG, JPG, or WebP reference image.');
  }
  const maxDimension = Math.max(metadata.width, metadata.height);
  if (bytes.length <= IMAGE_UPLOAD_TARGET_BYTES && (preserveDimensions || maxDimension <= IMAGE_UPLOAD_MAX_DIMENSION)
    && (!metadata.orientation || metadata.orientation === 1)) {
    // Metadata can succeed for truncated files. Preserve the old server-side
    // full-decode check even when returning already-compressed bytes unchanged.
    await sharp(bytes, SHARP_OPTIONS).raw().toBuffer();
    return { bytes, ...format };
  }
  const sizes = preserveDimensions ? [undefined] : [IMAGE_UPLOAD_MAX_DIMENSION, 1536, 1024, 768, 512];
  for (const size of sizes) {
    for (const quality of [90, 75, 55, 35, 20]) {
      let image = sharp(bytes, SHARP_OPTIONS).rotate().toColourspace('srgb');
      if (size) image = image.resize({ width: size, height: size, fit: 'inside', withoutEnlargement: true });
      const compressed = await image.webp({ quality }).toBuffer();
      if (compressed.length <= IMAGE_UPLOAD_TARGET_BYTES) return { bytes: compressed, ...FORMATS.webp };
    }
  }
  throw new FlowClientError('This image is still too large after compression. Choose a smaller image.');
}
