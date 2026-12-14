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

// One full-resolution decode/encode per instance bounds memory use. Waiting
// requests retain no image bytes, have a deadline, and can leave the queue.
const MAX_WAITING_UPLOADS = 16;
const QUEUE_WAIT_MS = 120_000;
const PROCESSING_TIMEOUT_SECONDS = 120;
type QueueEntry = { start: () => void; notify: (position: number) => void };
const waiting: QueueEntry[] = [];
let processing = false;

export interface ImageUploadQueueOptions {
  signal?: AbortSignal;
  onQueuePosition?: (position: number) => void;
  /** Shorter deadlines are also useful for callers with a limited lifetime. */
  waitTimeoutMs?: number;
}

function notifyQueue() {
  waiting.forEach((entry, index) => entry.notify(index + 1));
}

export function withImageUploadProcessingSlot<T>(
  operation: () => Promise<T>,
  options: ImageUploadQueueOptions = {},
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    if (options.signal?.aborted) {
      reject(new ImageUploadError('Image upload was cancelled.', 499));
      return;
    }
    if (processing && waiting.length >= MAX_WAITING_UPLOADS) {
      reject(new ImageUploadError('Image processing is busy. Retrying shortly.', 503));
      return;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const cleanup = () => {
      if (timer) clearTimeout(timer);
      options.signal?.removeEventListener('abort', abort);
    };
    const remove = (error: Error) => {
      const index = waiting.indexOf(entry);
      if (index === -1) return;
      waiting.splice(index, 1);
      cleanup();
      reject(error);
      notifyQueue();
    };
    const abort = () => remove(new ImageUploadError('Image upload was cancelled.', 499));
    const entry: QueueEntry = {
      notify(position) {
        // An observer disappearing must not poison the processing queue.
        try { options.onQueuePosition?.(position); } catch { /* detached observer */ }
      },
      start() {
        cleanup();
        processing = true;
        void (async () => {
          try { resolve(await operation()); }
          catch (error) { reject(error); }
          finally {
            const next = waiting.shift();
            if (next) next.start();
            else processing = false;
            notifyQueue();
          }
        })();
      },
    };
    if (!processing) entry.start();
    else {
      waiting.push(entry);
      options.signal?.addEventListener('abort', abort, { once: true });
      timer = setTimeout(() => remove(new ImageUploadError('Image processing is busy. Retrying shortly.', 503)),
        Math.min(options.waitTimeoutMs ?? QUEUE_WAIT_MS, QUEUE_WAIT_MS));
      notifyQueue();
    }
  });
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
  for await (const chunk of sharp(input, DECODE_OPTIONS).timeout({ seconds: PROCESSING_TIMEOUT_SECONDS }).ensureAlpha().raw()) digest.update(chunk);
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
      const candidate = await sharp(input, DECODE_OPTIONS).timeout({ seconds: PROCESSING_TIMEOUT_SECONDS }).keepMetadata()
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
    if (error instanceof Error && /timeout|timed out/i.test(error.message)) {
      throw new ImageUploadError('Image validation took too long. Please retry the upload.', 503);
    }
    if (error instanceof Error && /pixel limit/i.test(error.message)) {
      throw new ImageUploadError('Image exceeds the 8K limit. Use an image no larger than 8192 × 8192 pixels.', 413);
    }
    throw new ImageUploadError('Image could not be decoded. The file may be corrupt or incomplete.');
  }
}
