import 'server-only';

import { Readable } from 'node:stream';
import sharp from 'sharp';
import { getGcsBucket, MEDIA_CACHE_CONTROL, uploadToGCS } from '@/lib/gcs';
import { uploadMediaToGCS } from '@/lib/mediaDerivatives';
import { type CallTool, type Fields, HiggsfieldError, object } from './mcp';

type Kind = 'image' | 'video';
const MAX_BYTES = { image: 64 * 1024 * 1024, video: 200 * 1024 * 1024 };
const IMPORT_URL_LIMIT = 50_000_000;
const EXTENSIONS = new Map([
  ['image/jpeg', 'jpg'], ['image/png', 'png'], ['image/webp', 'webp'],
  ['video/mp4', 'mp4'], ['video/webm', 'webm'], ['video/quicktime', 'mov'],
]);

// CloudFront is shared infrastructure. Trust only Higgsfield's known distributions.
const RESULT_HOSTS = new Set([
  'cdn.higgsfield.ai', 'cloud-cdn.higgsfield.ai', 'media.higgsfield.ai', 'static-public-media.higgsfield.ai',
  'assets.higgsfield.ai', 'images.higgs.ai', 'd8j0ntlcm91z4.cloudfront.net', 'd2ol7oe51mr4n9.cloudfront.net',
  'd1xarpci4ikg0w.cloudfront.net', 'd20rwh69pn04qo.cloudfront.net',
]);
const importError = () => new HiggsfieldError('Higgsfield could not confirm the reference upload.', 502);
const resultError = () => new HiggsfieldError('Glide could not verify the Higgsfield result. Ask a Glide admin to check Higgsfield Assets.', 502);

function mediaUrl(value: unknown, upload: boolean): string {
  const error = upload ? importError : resultError;
  if (typeof value !== 'string' || value.length > 16_000 || !URL.canParse(value)) throw error();
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password || url.port || url.hash) throw error();
  if (upload) {
    const signedS3 = /^(?:[a-z0-9.-]+\.)?s3(?:[.-][a-z0-9-]+)?\.amazonaws\.com$/.test(url.hostname)
      && url.searchParams.has('X-Amz-Signature') && url.searchParams.has('X-Amz-Credential');
    if (!signedS3 && url.hostname !== 'upload.higgsfield.ai' && url.hostname !== 'cdn.higgsfield.ai') throw error();
  } else if (!RESULT_HOSTS.has(url.hostname)) throw error();
  return url.href;
}

function mediaReceipt(result: Fields, stage: 'upload' | 'confirmed' = 'confirmed') {
  const data = object(result.data ?? result);
  const files = data.files ?? data.uploads ?? data.items;
  const item = object(Array.isArray(files) ? files[0] : data.media ?? data);
  if ([result, data, item].some(entry => entry.error || entry.success === false || (stage === 'confirmed' && entry.confirmed === false)
    || ['failed', 'error', 'rejected'].includes(String(entry.status).toLowerCase()))) throw importError();
  const id = item.media_id ?? item.id ?? data.media_id;
  if (stage === 'confirmed' && id === undefined && ![result, data, item].some(entry =>
    entry.success === true || entry.confirmed === true || ['confirmed', 'completed', 'success'].includes(String(entry.status).toLowerCase()))) {
    throw importError();
  }
  return { id, uploadUrl: item.upload_url ?? data.upload_url };
}

function checkedId(id: unknown): string {
  if (typeof id !== 'string' || !/^[\w-]{1,160}$/.test(id)) throw importError();
  return id;
}

/** The caller has already restricted the object path to this Glide user. */
export async function importReference(call: CallTool, ref: string, kind: Kind): Promise<string> {
  const path = ref.slice(4);
  if (!ref.startsWith('gcs:') || path.includes('\\') || path.split('/').some(part => !part || part === '.' || part === '..')) {
    throw new HiggsfieldError('Use media uploaded to Glide.');
  }
  const bucket = getGcsBucket();
  const [metadata] = await bucket.file(path).getMetadata();
  const size = Number(metadata.size);
  const contentType = metadata.contentType?.toLowerCase() ?? '';
  const ext = EXTENSIONS.get(contentType);
  if (!ext || !contentType.startsWith(kind + '/') || (metadata.contentEncoding && metadata.contentEncoding !== 'identity')) {
    throw new HiggsfieldError(kind === 'image' ? 'Choose a JPEG, PNG or WebP image.' : 'Choose an MP4, MOV or WebM video.', 415);
  }
  if (!Number.isSafeInteger(size) || size <= 0 || size > MAX_BYTES[kind]) {
    throw new HiggsfieldError('Choose a nonempty reference up to ' + MAX_BYTES[kind] / 1024 / 1024 + ' MB.', 413);
  }
  const generation = String(metadata.generation ?? '');
  if (!/^\d+$/.test(generation) || !Number.isSafeInteger(Number(generation)) || Number(generation) < 1) throw importError();
  // Both the signed read and streamed PUT must use the version whose metadata we checked.
  const file = bucket.file(path, { generation });
  if (size <= IMPORT_URL_LIMIT) {
    const [url] = await file.getSignedUrl({ action: 'read', version: 'v4', expires: Date.now() + 10 * 60_000 });
    return checkedId(mediaReceipt(await call('media_import_url', { url, type: kind })).id);
  }

  const upload = mediaReceipt(await call('media_upload', { filename: 'reference.' + ext, content_type: contentType }), 'upload');
  const id = checkedId(upload.id);
  const url = mediaUrl(upload.uploadUrl, true);
  const stream = file.createReadStream({ decompress: false });
  try {
    const init: RequestInit & { duplex: 'half' } = {
      method: 'PUT', redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(120_000),
      headers: { 'Content-Type': contentType, 'Content-Length': String(size) },
      body: Readable.toWeb(stream, { strategy: { highWaterMark: 1 } }) as ReadableStream<Uint8Array>, duplex: 'half',
    };
    const response = await fetch(url, init);
    await response.body?.cancel();
    if (response.status !== 200 || response.redirected) throw importError();
  } catch {
    throw importError();
  } finally {
    stream.destroy();
  }
  const confirmation = mediaReceipt(await call('media_confirm', { media_id: id, type: kind }));
  if (confirmation.id !== undefined && confirmation.id !== id) throw importError();
  return id;
}

async function download(url: string, kind: Kind) {
  const response = await fetch(mediaUrl(url, false), {
    cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(120_000), headers: { 'Accept-Encoding': 'identity' },
  }).catch(() => { throw resultError(); });
  const mime = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
  const length = response.headers.get('content-length');
  const size = length === null ? undefined : Number(length);
  const limit = MAX_BYTES[kind];
  if (response.status !== 200 || !response.body || response.redirected
      || (response.headers.get('content-encoding') ?? 'identity') !== 'identity'
      || (size !== undefined && (!Number.isSafeInteger(size) || size <= 0 || size > limit))
      || (mime && mime !== 'application/octet-stream' && (!mime.startsWith(kind + '/') || !EXTENSIONS.has(mime)))) {
    await response.body?.cancel();
    throw resultError();
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  // Avoid holding two full copies of large video downloads with a known length.
  const buffer = size === undefined ? undefined : Buffer.allocUnsafe(size);
  let received = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (received + value.byteLength > (size ?? limit)) throw resultError();
      if (buffer) buffer.set(value, received);
      else chunks.push(value);
      received += value.byteLength;
    }
    if (!received || (size !== undefined && received !== size)) throw resultError();
    return { bytes: buffer ?? Buffer.concat(chunks, received), mime: mime === 'application/octet-stream' ? undefined : mime };
  } catch {
    throw resultError();
  } finally {
    void reader.cancel().catch(() => {});
  }
}

// Check MP4 box boundaries and the video track, not just a filename or MIME header.
function validMp4(bytes: Buffer): boolean {
  function box(parent: Buffer, name: string): Buffer | undefined {
    for (let offset = 0; offset + 8 <= parent.length;) {
      let size = parent.readUInt32BE(offset);
      const header = size === 1 ? 16 : 8;
      if (offset + header > parent.length) return;
      if (size === 1) size = Number(parent.readBigUInt64BE(offset + 8));
      else if (!size) size = parent.length - offset;
      if (size < header || size > parent.length - offset) return;
      const type = parent.toString('latin1', offset + 4, offset + 8);
      if (type === name) return parent.subarray(offset + header, offset + size);
      offset += size;
    }
  }
  const moov = box(bytes, 'moov');
  if (bytes.toString('latin1', 4, 8) !== 'ftyp' || (box(bytes, 'ftyp')?.length ?? 0) < 8 || !moov || !box(bytes, 'mdat')?.length) return false;
  // Audio may precede video. Look for a video handler inside a track's media box.
  let rest = moov;
  while (rest.length) {
    const track = box(rest, 'trak');
    if (!track) break;
    const media = box(track, 'mdia');
    if (media && box(media, 'hdlr')?.toString('latin1', 8, 12) === 'vide') return true;
    rest = rest.subarray(track.byteOffset - rest.byteOffset + track.length);
  }
  return false;
}

export async function saveResult(
  userId: string, id: string, kind: Kind, url: string,
): Promise<{ mediaUrl: string; width?: number; height?: number }> {
  if (![userId, id].every(part => /^[\w-]{1,200}$/.test(part))) throw resultError();
  const { bytes, mime } = await download(url, kind);
  const path = userId + '/' + id;
  if (kind === 'video') {
    if ((mime && mime !== 'video/mp4') || !validMp4(bytes)) throw resultError();
    // Glide's normal video preview extraction invokes Fal. Keep this path entirely on Higgsfield.
    return { mediaUrl: await uploadToGCS(bytes, path + '.mp4', 'video/mp4', { cacheControl: MEDIA_CACHE_CONTROL }) };
  }
  const type = bytes[0] === 0xff ? 'image/jpeg' : bytes[0] === 0x89 ? 'image/png'
    : bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WEBP' ? 'image/webp' : '';
  if (!type || (mime && mime !== type)) throw resultError();
  const image = sharp(bytes, { limitInputPixels: 80_000_000, failOn: 'warning' });
  const { format, width, height, pages } = await image.metadata().catch(() => { throw resultError(); });
  if (!width || !height || 'image/' + format !== type || (pages ?? 1) > 1) throw resultError();
  // Read through the pixels too. Truncated files can still contain valid dimensions.
  await image.resize(1, 1).raw().toBuffer().catch(() => { throw resultError(); });
  return { mediaUrl: await uploadMediaToGCS(bytes, path + '.' + EXTENSIONS.get(type), type), width, height };
}
