import 'server-only';
import { createHash } from 'node:crypto';
import type { File, FileMetadata } from '@google-cloud/storage';
import sharp from 'sharp';
import { z } from 'zod';
import { getGcsBucket, getImageUploadBucket, getSignedUploadUrl, MEDIA_CACHE_CONTROL } from '@/lib/gcs';
import { IMAGE_UPLOAD_HARD_LIMIT_BYTES, IMAGE_UPLOAD_MAX_DIMENSION, IMAGE_UPLOAD_MAX_PIXELS } from '@/lib/utils/imageUploadLimits';
import { downloadMcpLink, MAX_MEDIA_BYTES, McpUploadError, readUploadStream } from './uploadSource';

const MAX_INLINE_BYTES = 320 * 1024;
const STAGING_PREFIX = '_temporary/mcp-uploads/';
const HOUR_MS = 60 * 60_000;
const types = ['image/jpeg', 'image/png', 'image/webp', 'video/mp4', 'video/quicktime'] as const;
const uuid = z.string().uuid();
type Actor = { userId: string };
type Info = { contentType: typeof types[number]; width?: number; height?: number };

export const UploadMediaInputSchema = z.object({
  action: z.enum(['inline', 'import_url', 'prepare', 'complete']),
  request_id: uuid.describe('New UUID per file. Use the same UUID for prepare, complete and retries.'),
  data_base64: z.string().min(4).max(Math.ceil(MAX_INLINE_BYTES / 3) * 4).optional().describe('inline only. Exact standard base64 file bytes, up to 320 KiB decoded. No data URI.'),
  url: z.string().trim().min(1).max(8192).optional().describe('import_url only. A downloadable HTTPS URL or public Google Drive file link.'),
  content_type: z.enum(types).optional().describe('prepare only. MIME type of the original file.'),
  size_bytes: z.number().int().min(1).max(MAX_MEDIA_BYTES).optional().describe('prepare only. Exact file length. Images up to 100 MiB and 8192 px per side, videos up to 200 MiB.'),
}).strict().superRefine((input, ctx) => {
  const expected = { inline: ['data_base64'], import_url: ['url'], prepare: ['content_type', 'size_bytes'], complete: [] }[input.action] as string[];
  for (const key of ['data_base64', 'url', 'content_type', 'size_bytes'] as const) {
    if (expected.includes(key) !== (input[key] !== undefined)) {
      ctx.addIssue({ code: 'custom', message: `${input.action} ${expected.includes(key) ? 'requires' : 'does not accept'} ${key}.`, path: [key] });
    }
  }
});

function validateSize(size: number, type: string) {
  const image = type.startsWith('image/');
  if (!Number.isSafeInteger(size) || size <= 0 || size > (image ? IMAGE_UPLOAD_HARD_LIMIT_BYTES : MAX_MEDIA_BYTES)) {
    throw new McpUploadError(`Provide a nonempty file up to ${image ? 100 : 200} MiB.`, 413);
  }
}

// Read ISO BMFF box boundaries, including extended sizes. A file extension,
// MIME header or ftyp alone cannot distinguish a video from an audio-only MP4.
function* boxes(file: Buffer) {
  let offset = 0;
  for (let n = 0; offset + 8 <= file.length && n < 10_000; n++) {
    const size = file.readUInt32BE(offset);
    const header = size === 1 ? 16 : 8;
    if (offset + header > file.length) return;
    const length = size === 1 ? Number(file.readBigUInt64BE(offset + 8)) : size || (file.length - offset);
    if (length < header || offset + length > file.length) return;
    yield { type: file.toString('latin1', offset + 4, offset + 8), data: file.subarray(offset + header, offset + length) };
    offset += length;
  }
}

function inspectVideo(bytes: Buffer): Info {
  let videoTrack = false, videoData = false;
  const brand = bytes.toString('latin1', 8, 12);
  if (/^(?:isom|iso[2-9]|mp4[12]|avc1|M4V |dash|qt  )$/.test(brand)) {
    for (const box of boxes(bytes)) {
      if (box.type === 'mdat' && box.data.length) videoData = true;
      if (box.type !== 'moov') continue;
      for (const track of boxes(box.data)) if (track.type === 'trak') {
        for (const stream of boxes(track.data)) if (stream.type === 'mdia') {
          for (const handler of boxes(stream.data)) {
            if (handler.type === 'hdlr' && handler.data.toString('latin1', 8, 12) === 'vide') videoTrack = true;
          }
        }
      }
    }
  }
  if (!videoTrack || !videoData) throw new McpUploadError('Provide an MP4 or MOV with a video track.', 415);
  return { contentType: brand === 'qt  ' ? 'video/quicktime' : 'video/mp4' };
}

async function inspectMedia(bytes: Buffer): Promise<Info> {
  if (bytes.toString('latin1', 4, 8) === 'ftyp') return inspectVideo(bytes);
  validateSize(bytes.length, 'image');
  const format = bytes[0] === 0xff && bytes[1] === 0xd8 ? 'jpeg'
    : bytes.toString('hex', 0, 8) === '89504e470d0a1a0a' ? 'png'
    : bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WEBP' ? 'webp' : null;
  if (!format) throw new McpUploadError('Use a JPEG, PNG, WebP, MP4 or MOV file.', 415);
  try {
    const image = sharp(bytes, { failOn: 'warning', limitInputPixels: IMAGE_UPLOAD_MAX_PIXELS }).timeout({ seconds: 60 });
    const { width, height, pages, orientation, format: decoded } = await image.metadata();
    if (!width || !height || format !== decoded || (pages ?? 1) !== 1) throw new McpUploadError('Choose a single still image.', 415);
    if (width > IMAGE_UPLOAD_MAX_DIMENSION || height > IMAGE_UPLOAD_MAX_DIMENSION) throw new McpUploadError('Image exceeds 8192 px per side.', 413);
    // Force pixel decoding to catch truncated inputs. Keep the original bytes for QA.
    await image.resize(1, 1).raw().toBuffer();
    const swap = (orientation ?? 1) >= 5;
    return { contentType: `image/${format}`, width: swap ? height : width, height: swap ? width : height };
  } catch (error) {
    if (error instanceof McpUploadError) throw error;
    throw new McpUploadError('Could not decode this image. Supply a complete still image up to 8192 px per side.', 415);
  }
}

function finalPath(actor: Actor, id: string) {
  if (!/^[\w-]{1,128}$/.test(actor.userId) || !uuid.safeParse(id).success) throw new McpUploadError('Invalid upload identifier.');
  return `${actor.userId}/mcp-uploads/${id}`;
}

async function metadata(file: File) {
  try { return (await file.getMetadata())[0]; }
  catch (error) { if ((error as { code?: number }).code === 404) return null; throw error; }
}

function ready(id: string, stored: FileMetadata, requestHash?: string) {
  const tags = stored.metadata;
  if (tags?.mcpUpload !== '1' || !types.some(type => type === stored.contentType)) throw new McpUploadError('Upload is unavailable.', 404);
  if (requestHash && requestHash !== tags.requestHash) throw new McpUploadError('This request_id belongs to a different upload. Use a new UUID for each file.', 409, 'idempotency_conflict');
  const image = stored.contentType!.startsWith('image/');
  return {
    status: 'ready' as const, upload_id: id, media_type: image ? 'image' as const : 'video' as const,
    content_type: stored.contentType, size_bytes: Number(stored.size),
    ...(image ? { width: Number(tags.width), height: Number(tags.height) } : {}),
  };
}

export async function resolveMcpUpload(actor: Actor, uploadId: string) {
  const path = finalPath(actor, uploadId);
  const stored = await metadata(getGcsBucket().file(path));
  if (!stored) throw new McpUploadError('Upload not found in your account. Complete the file transfer first.', 404, 'upload_not_found');
  return { ref: `gcs:${path}`, mediaType: ready(uploadId, stored).media_type };
}

let nextSweep = 0;
let pageToken: string | undefined;

/** The scheduler also covers uploads abandoned before complete. Scope the sweep
 * to expired staging objects and never remove a generation replaced since listing. */
export async function cleanupMcpUploadStaging() {
  const now = Date.now();
  if (now < nextSweep) return;
  nextSweep = now + HOUR_MS;
  try {
    const bucket = getImageUploadBucket();
    const [files, next] = await bucket.getFiles({ prefix: STAGING_PREFIX, autoPaginate: false, maxResults: 20, pageToken });
    pageToken = next?.pageToken;
    const results = await Promise.allSettled(files.map(async file => {
      if (!file.name.startsWith(STAGING_PREFIX)) return;
      const parts = file.name.slice(STAGING_PREFIX.length).split('/');
      if (parts.length !== 2 || !parts.every(part => uuid.safeParse(part).success)) return;
      const created = Date.parse(file.metadata.timeCreated ?? '');
      const generation = file.metadata.generation;
      if (!generation || !Number.isFinite(created) || created > now - 24 * HOUR_MS) return;
      try {
        await bucket.file(file.name, { preconditionOpts: { ifGenerationMatch: generation } }).delete({ ignoreNotFound: true });
      } catch (error) {
        if ((error as { code?: number }).code !== 412) throw error;
      }
    }));
    if (results.some(result => result.status === 'rejected')) console.error('[mcp] Some staging files could not be removed.');
  } catch {
    // Cleanup is best effort. A transient listing failure must not fail media jobs.
    pageToken = undefined;
    console.error('[mcp] Upload staging cleanup unavailable.');
  }
}

const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const preparedHash = (type: string, size: number) => hash(`prepare:${type}:${size}`);
let activeTransfers = 0;

export async function uploadMcpMedia(actor: Actor, raw: unknown) {
  const parsed = UploadMediaInputSchema.safeParse(raw);
  if (!parsed.success) throw new McpUploadError('Check the upload action and required fields. For files above 320 KiB, use prepare and complete.');
  const input = parsed.data;
  const id = input.request_id;
  const bucket = getGcsBucket();
  const file = bucket.file(finalPath(actor, id));
  // The unvalidated object must never be addressable as a user-owned flow asset.
  const temporary = `${STAGING_PREFIX}${actor.userId}/${id}`;
  let requestHash = input.action === 'prepare' ? preparedHash(input.content_type!, input.size_bytes!)
    : input.action === 'complete' ? undefined : hash(`${input.action}:${input.url ?? input.data_base64}`);
  const previous = await metadata(file);
  if (previous) return ready(id, previous, requestHash);
  if (input.action === 'prepare') {
    const size = input.size_bytes!, type = input.content_type!;
    validateSize(size, type);
    const headers = { 'content-length': String(size), 'content-type': type };
    const expires = Date.now() + 15 * 60_000;
    const uploadUrl = await getSignedUploadUrl(temporary, type, undefined, size);
    return {
      status: 'awaiting_upload' as const, upload_id: id, upload_url: uploadUrl, expires_at: new Date(expires).toISOString(),
      method: 'PUT', headers,
      instruction: 'Use code execution to PUT the exact binary file with the returned headers, then call upload_media with action complete and the same request_id. Keep the signed URL private.',
    };
  }

  // Bound the total memory required to inspect several 8K images or large clips.
  if (activeTransfers >= 2) throw new McpUploadError('Uploads are busy. Retry with the same request_id shortly.', 429, 'uploads_busy');
  activeTransfers++;
  let staged: File | undefined;
  try {
    let bytes: Buffer;
    let expectedType: string | undefined;
    if (input.action === 'complete') {
      const pending = await metadata(bucket.file(temporary));
      if (!pending?.generation) {
        const raced = await metadata(file);
        if (raced) return ready(id, raced);
        throw new McpUploadError('No file is staged. Use prepare, then PUT the file before calling complete.', 409);
      }
      staged = bucket.file(temporary, { generation: pending.generation });
      const size = Number(pending.size);
      expectedType = pending.contentType;
      if (!expectedType || !types.some(type => type === expectedType) || pending.contentEncoding) throw new McpUploadError('Unsupported staged file type or encoding.', 415);
      validateSize(size, expectedType);
      requestHash = preparedHash(expectedType, size);
      const stream = staged.createReadStream({ decompress: false });
      const timer = setTimeout(() => stream.destroy(new Error('Staged transfer timed out.')), 90_000);
      try { bytes = await readUploadStream(stream, size); }
      finally { clearTimeout(timer); }
      if (bytes.length !== size) throw new McpUploadError('The staged file is incomplete.', 422);
    } else if (input.action === 'import_url') {
      bytes = await downloadMcpLink(input.url!);
    } else {
      bytes = Buffer.from(input.data_base64!, 'base64');
      if (bytes.length > MAX_INLINE_BYTES || bytes.toString('base64') !== input.data_base64) {
        throw new McpUploadError('Supply exact base64 bytes up to 320 KiB or use prepare and complete.');
      }
    }
    const info = await inspectMedia(bytes);
    if (expectedType && info.contentType !== expectedType) throw new McpUploadError('File bytes do not match the declared content type.', 415);
    const tags = { mcpUpload: '1', requestHash: requestHash!,
      ...(info.width ? { width: String(info.width), height: String(info.height) } : {}) };
    try {
      await file.save(bytes, {
        resumable: false, preconditionOpts: { ifGenerationMatch: 0 },
        metadata: { contentType: info.contentType, cacheControl: MEDIA_CACHE_CONTROL, metadata: tags },
      });
    } catch (error) {
      if ((error as { code?: number }).code !== 412) throw error;
      const raced = await metadata(file);
      if (!raced) throw error;
      return ready(id, raced, requestHash);
    }
    if (staged) await staged.delete({ ignoreNotFound: true }).catch(() => {});
    return ready(id, { contentType: info.contentType, size: bytes.length, metadata: tags }, requestHash);
  } catch (error) {
    if (staged && error instanceof McpUploadError) await staged.delete({ ignoreNotFound: true }).catch(() => {});
    throw error;
  } finally { activeTransfers--; }
}
