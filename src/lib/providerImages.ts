import 'server-only';

import { createHash } from 'node:crypto';
import type { File as GcsFile, FileMetadata } from '@google-cloud/storage';
import { FlowClientError } from '@/lib/flowClients';
import { getImageUploadBucket } from '@/lib/gcs';
import { withImageUploadProcessingSlot } from '@/lib/imageUploadProcessing';
import { prepareProviderImageBytes, ProviderImageError } from '@/lib/providerImageProcessing';
import type { ProviderImagePolicy } from '@/lib/providerImagePolicies';

export const PROVIDER_IMAGE_CACHE_PREFIX = '_temporary/provider-inputs/v1/';
export const PROVIDER_IMAGE_CACHE_RETENTION_DAYS = 7;
const RETENTION_MS = PROVIDER_IMAGE_CACHE_RETENTION_DAYS * 24 * 60 * 60_000;
const READ_LIMIT = 384 * 1024 * 1024;
const READ_TIMEOUT_MS = 60_000;
const CACHE_RECORD_LIMIT = 16 * 1024;
const inflight = new Map<string, Promise<PreparedProviderImage>>();
const cleanups = new Map<string, { at: number; pageToken?: string }>();

export interface PreparedProviderImage {
  url: string;
  ref: string;
  width: number;
  height: number;
  contentType: string;
  sizeBytes: number;
  temporary: boolean;
}
interface StoredResult extends Omit<PreparedProviderImage, 'url'> { generation: string }
interface CacheRecord { schema: 1; owner: string; key: string; policyHash: string; result: StoredResult }
type Source = { path: string; metadata: FileMetadata } | { url: string };
const errorCode = (error: unknown) => typeof error === 'object' && error !== null && 'code' in error ? Number(error.code) : undefined;
const digest = (input: string | Buffer) => createHash('sha256').update(input).digest('hex');
const prefixFor = (userId: string) => `${PROVIDER_IMAGE_CACHE_PREFIX}${userId}/`;
const unavailable = () => new FlowClientError('Could not prepare the model input image. Please try again.', 503);

function fingerprint(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(fingerprint).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${fingerprint((value as Record<string, unknown>)[key])}`).join(',')}}`;
  return JSON.stringify(value) ?? 'null';
}
function validUser(userId: string) {
  if (!/^[\w-]{1,200}$/.test(userId)) throw new FlowClientError('Invalid image owner.', 403);
}
function ownedPath(userId: string, path: string): boolean {
  if (!path || path.includes('\\') || path.split('/').some(part => part === '.' || part === '..' || !part)) return false;
  return path.startsWith(`${userId}/`) || path.startsWith(`refs/${userId}/`) || path.startsWith(prefixFor(userId));
}
function generation(metadata: FileMetadata): string {
  const value = String(metadata.generation ?? '');
  if (!/^\d+$/.test(value)) throw unavailable();
  return value;
}
function checkedSize(metadata: FileMetadata, limit = READ_LIMIT): number {
  const size = Number(metadata.size);
  if (!Number.isSafeInteger(size) || size <= 0 || size > limit) throw new FlowClientError('The source image exceeds the model preparation size limit.', 413);
  return size;
}

/** Validate the host before mapping URLs to private storage. Never follow redirects. */
async function resolveSource(userId: string, source: string): Promise<Source> {
  validUser(userId);
  if (typeof source !== 'string' || !source || source.length > 16_000) throw new FlowClientError('Choose an uploaded image.');
  let path: string | undefined;
  let pinnedGeneration: string | undefined;
  if (source.startsWith('gcs:')) path = source.slice(4);
  else {
    let url: URL;
    try { url = new URL(source); } catch { throw new FlowClientError('Choose an uploaded image.'); }
    if (url.protocol !== 'https:' || url.username || url.password || url.port) throw new FlowClientError('Upload the image to Glide before using it.', 403);
    if (url.searchParams.has('generation')) {
      const value = url.searchParams.get('generation')!;
      if (!/^\d+$/.test(value)) throw new FlowClientError('Invalid image version.');
      pinnedGeneration = value;
    }
    const bucket = process.env.GCS_BUCKET_NAME ?? 'within-glide';
    if (url.hostname === 'storage.googleapis.com') {
      const parts = url.pathname.slice(1).split('/');
      if (parts.shift() !== bucket) throw new FlowClientError('This image is not in Glide storage.', 403);
      try { path = decodeURIComponent(parts.join('/')); } catch { throw new FlowClientError('Invalid image path.'); }
    } else if (url.hostname === `${bucket}.storage.googleapis.com`) {
      try { path = decodeURIComponent(url.pathname.slice(1)); } catch { throw new FlowClientError('Invalid image path.'); }
    } else if (url.hostname === 'fal.media' || url.hostname.endsWith('.fal.media')) {
      return { url: url.toString() };
    } else {
      const host = process.env.NEXT_PUBLIC_SUPABASE_URL ? new URL(process.env.NEXT_PUBLIC_SUPABASE_URL).hostname : undefined;
      let parts: string[];
      try { parts = decodeURIComponent(url.pathname).split('/').filter(Boolean); } catch { throw new FlowClientError('Invalid image path.'); }
      if (url.hostname !== host || parts.slice(0, 3).join('/') !== 'storage/v1/object'
        || !['public', 'sign', 'authenticated'].includes(parts[3]) || !parts[4]
        || !ownedPath(userId, parts.slice(5).join('/'))) throw new FlowClientError('Upload the image to your account before using it.', 403);
      return { url: url.toString() };
    }
  }
  if (!path || !ownedPath(userId, path)) throw new FlowClientError('This image does not belong to your account.', 403);
  const [metadata] = await getImageUploadBucket().file(path, pinnedGeneration ? { generation: pinnedGeneration } : undefined).getMetadata();
  checkedSize(metadata);
  generation(metadata);
  return { path, metadata };
}

async function readGcs(file: GcsFile, limit = READ_LIMIT): Promise<Buffer> {
  const stream = file.createReadStream();
  const timer = setTimeout(() => stream.destroy(new Error('Image read timed out.')), READ_TIMEOUT_MS);
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    for await (const chunk of stream) {
      size += chunk.length;
      if (size > limit) throw new FlowClientError('The source image exceeds the model preparation size limit.', 413);
      chunks.push(chunk);
    }
    if (!size) throw new FlowClientError('The source image is empty.');
    return Buffer.concat(chunks, size);
  } finally { clearTimeout(timer); }
}
async function readExternal(url: string): Promise<Buffer> {
  const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(READ_TIMEOUT_MS) });
  if (!response.ok || !response.body) throw new FlowClientError('Could not read the source image. Please upload it again.', 503);
  const length = Number(response.headers.get('content-length'));
  if (length > READ_LIMIT) { await response.body.cancel(); throw new FlowClientError('The source image exceeds the model preparation size limit.', 413); }
  const reader = response.body.getReader(), chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const result = await reader.read();
      if (result.done) break;
      size += result.value.length;
      if (size > READ_LIMIT) throw new FlowClientError('The source image exceeds the model preparation size limit.', 413);
      chunks.push(result.value);
    }
    if (!size) throw new FlowClientError('The source image is empty.');
    return Buffer.concat(chunks, size);
  } finally { void reader.cancel().catch(() => {}); }
}
async function readSource(source: Source) {
  return 'path' in source
    ? readGcs(getImageUploadBucket().file(source.path, { generation: generation(source.metadata) }))
    : readExternal(source.url);
}

function cacheMetadata(userId: string, key: string, policyHash: string, extra: Record<string, string> = {}) {
  return { providerCacheSchema: '1', providerOwner: userId, providerCacheKey: key, providerPolicyHash: policyHash, ...extra };
}
function trustedCache(metadata: FileMetadata, userId: string, key: string, policyHash: string) {
  return metadata.metadata?.providerCacheSchema === '1' && metadata.metadata.providerOwner === userId
    && metadata.metadata.providerCacheKey === key && metadata.metadata.providerPolicyHash === policyHash;
}
async function touch(path: string, metadata: FileMetadata) {
  let expected = metadata;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await getImageUploadBucket().file(path, { preconditionOpts: {
        ifGenerationMatch: expected.generation, ifMetagenerationMatch: expected.metageneration,
      } }).setMetadata({ customTime: new Date().toISOString() });
      return;
    } catch (error) {
      if (errorCode(error) !== 412) throw error;
      // Another instance can refresh retention between our metadata read and
      // update. That is a cache hit, provided the validated bytes and provenance
      // are unchanged. Never accept a replacement content generation here.
      const [latest] = await getImageUploadBucket().file(path, { generation: generation(metadata) }).getMetadata();
      if (generation(latest) !== generation(metadata) || latest.size !== metadata.size || latest.contentType !== metadata.contentType
        || fingerprint(latest.metadata) !== fingerprint(metadata.metadata)) throw error;
      if (Date.parse(latest.customTime ?? '') >= Date.now() - 60_000) return;
      expected = latest;
      if (attempt === 2) throw error;
    }
  }
}
async function signedResult(result: StoredResult): Promise<PreparedProviderImage> {
  const path = result.ref.slice(4);
  // A generation-bound URL makes the exact validated bytes immutable to the provider.
  const [url] = await getImageUploadBucket().file(path, { generation: result.generation }).getSignedUrl({
    action: 'read', version: 'v4', expires: Date.now() + 12 * 60 * 60_000,
  });
  return { ref: result.ref, width: result.width, height: result.height, contentType: result.contentType,
    sizeBytes: result.sizeBytes, temporary: result.temporary, url };
}

async function cached(userId: string, key: string, policyHash: string, policy: ProviderImagePolicy): Promise<StoredResult | undefined> {
  const path = `${prefixFor(userId)}${key}.json`;
  try {
    const file = getImageUploadBucket().file(path);
    const [metadata] = await file.getMetadata();
    if (!trustedCache(metadata, userId, key, policyHash)) return;
    checkedSize(metadata, CACHE_RECORD_LIMIT);
    const record = JSON.parse((await readGcs(getImageUploadBucket().file(path, { generation: generation(metadata) }), CACHE_RECORD_LIMIT)).toString()) as CacheRecord;
    const result = record.result;
    if (record.schema !== 1 || record.owner !== userId || record.key !== key || record.policyHash !== policyHash
      || !result || typeof result.ref !== 'string' || !result.ref.startsWith('gcs:') || !ownedPath(userId, result.ref.slice(4))
      || !Number.isSafeInteger(result.width) || !Number.isSafeInteger(result.height) || result.width < 1 || result.height < 1
      || !Number.isSafeInteger(result.sizeBytes) || result.sizeBytes < 1 || result.sizeBytes > policy.maxBytes
      || !/^\d+$/.test(result.generation)) return;
    const resultPath = result.ref.slice(4);
    const [asset] = await getImageUploadBucket().file(resultPath, { generation: result.generation }).getMetadata();
    if (Number(asset.size) !== result.sizeBytes) return;
    if (result.temporary) {
      if (!resultPath.startsWith(prefixFor(userId)) || !trustedCache(asset, userId, key, policyHash)) return;
      await touch(resultPath, asset);
    }
    await touch(path, metadata);
    return result;
  } catch (error) {
    if ([404, 412].includes(errorCode(error) ?? 0) || error instanceof SyntaxError) return;
    throw error;
  }
}

async function persistRecord(record: CacheRecord, policy: ProviderImagePolicy): Promise<StoredResult> {
  const { owner: userId, key, policyHash } = record;
  const path = `${prefixFor(userId)}${key}.json`;
  for (let attempt = 0; attempt < 3; attempt++) {
    let snapshot: FileMetadata | undefined;
    try { [snapshot] = await getImageUploadBucket().file(path).getMetadata(); }
    catch (error) { if (errorCode(error) !== 404) throw error; }
    if (snapshot) {
      // A concurrent writer may already have repaired this record. Preserve its
      // valid immutable reference instead of overwriting it with our result.
      const current = await cached(userId, key, policyHash, policy);
      if (current) return current;
    }
    try {
      await getImageUploadBucket().file(path).save(Buffer.from(JSON.stringify(record)), {
        resumable: false, timeout: 15_000,
        preconditionOpts: snapshot
          ? { ifGenerationMatch: snapshot.generation, ifMetagenerationMatch: snapshot.metageneration }
          : { ifGenerationMatch: 0 },
        metadata: { contentType: 'application/json', customTime: new Date().toISOString(), metadata: cacheMetadata(userId, key, policyHash) },
      });
      return record.result;
    } catch (error) { if (errorCode(error) !== 412 || attempt === 2) throw error; }
  }
  throw unavailable();
}

/** Opportunistic bounded cleanup; a scoped GCS custom-time lifecycle also covers
 * inactive accounts. Metadata preconditions protect concurrent cache refreshes. */
export async function cleanupProviderImageCache(userId: string, force = false) {
  validUser(userId);
  const previous = cleanups.get(userId);
  if (!force && previous && Date.now() - previous.at < 60 * 60_000) return 0;
  if (cleanups.size >= 1_000) cleanups.delete(cleanups.keys().next().value!);
  cleanups.set(userId, { at: Date.now(), pageToken: previous?.pageToken });
  const [files, next] = await getImageUploadBucket().getFiles({ prefix: prefixFor(userId), autoPaginate: false, maxResults: 20, pageToken: previous?.pageToken });
  cleanups.set(userId, { at: Date.now(), pageToken: next?.pageToken });
  let deleted = 0;
  for (const file of files) {
    if (!file.name.startsWith(prefixFor(userId))) continue;
    // Listing already returns metadata. Avoid another round trip for each object.
    const metadata = file.metadata;
    if (metadata.metadata?.providerCacheSchema !== '1' || metadata.metadata.providerOwner !== userId) continue;
    const usedAt = Date.parse(metadata.customTime ?? metadata.timeCreated ?? '');
    if (!Number.isFinite(usedAt) || usedAt > Date.now() - RETENTION_MS) continue;
    try {
      await getImageUploadBucket().file(file.name, { preconditionOpts: {
        ifGenerationMatch: metadata.generation, ifMetagenerationMatch: metadata.metageneration,
      } }).delete({ ignoreNotFound: true });
      deleted++;
    } catch (error) { if (![404, 412].includes(errorCode(error) ?? 0)) throw error; }
  }
  return deleted;
}

async function prepare(userId: string, source: Source, policy: ProviderImagePolicy): Promise<PreparedProviderImage> {
  const policyHash = digest(fingerprint(policy));
  // A prepared asset may pass through both a geometry-aware route and the final
  // shared submission guard. Its trusted metadata avoids decoding it twice.
  if ('path' in source && source.path.startsWith(prefixFor(userId))) {
    const data = source.metadata.metadata;
    if (data?.providerCacheSchema === '1' && data.providerOwner === userId && data.providerPolicyHash === policyHash) {
      const width = Number(data.providerWidth), height = Number(data.providerHeight);
      if (Number.isSafeInteger(width) && Number.isSafeInteger(height) && width > 0 && height > 0 && Number(source.metadata.size) <= policy.maxBytes) {
        await touch(source.path, source.metadata);
        return signedResult({ ref: `gcs:${source.path}`, width, height, contentType: source.metadata.contentType!,
          sizeBytes: Number(source.metadata.size), temporary: true, generation: generation(source.metadata) });
      }
    }
  }
  const identity = 'path' in source ? `${source.path}:${generation(source.metadata)}` : undefined;
  let key = identity ? digest(`${userId}:${identity}:${policyHash}`) : undefined;
  if (key) {
    const hit = await cached(userId, key, policyHash, policy);
    if (hit) return signedResult(hit);
  }
  return withImageUploadProcessingSlot(async () => {
    // Another local operation may have filled the cache while this waited.
    if (key) { const hit = await cached(userId, key, policyHash, policy); if (hit) return signedResult(hit); }
    const input = await readSource(source);
    key ??= digest(`${userId}:${digest(input)}:${policyHash}`);
    const hit = await cached(userId, key, policyHash, policy);
    if (hit) return signedResult(hit);
    const prepared = await prepareProviderImageBytes(input, policy);
    let result: StoredResult;
    if (!prepared.changed && 'path' in source && !source.path.startsWith(prefixFor(userId))) {
      result = { ref: `gcs:${source.path}`, generation: generation(source.metadata), width: prepared.width, height: prepared.height,
        contentType: prepared.contentType, sizeBytes: prepared.bytes.length, temporary: false };
    } else {
      const path = `${prefixFor(userId)}${key}.${prepared.extension}`;
      const file = getImageUploadBucket().file(path);
      try {
        await file.save(prepared.bytes, { resumable: false, timeout: 30_000, preconditionOpts: { ifGenerationMatch: 0 }, metadata: {
          contentType: prepared.contentType, cacheControl: 'private, max-age=604800, immutable', customTime: new Date().toISOString(),
          metadata: cacheMetadata(userId, key, policyHash, { providerWidth: String(prepared.width), providerHeight: String(prepared.height) }),
        } });
      } catch (error) { if (errorCode(error) !== 412) throw error; }
      const [metadata] = await file.getMetadata();
      if (!trustedCache(metadata, userId, key, policyHash) || Number(metadata.size) !== prepared.bytes.length) throw unavailable();
      result = { ref: `gcs:${path}`, generation: generation(metadata), width: prepared.width, height: prepared.height,
        contentType: prepared.contentType, sizeBytes: prepared.bytes.length, temporary: true };
    }
    const record: CacheRecord = { schema: 1, owner: userId, key, policyHash, result };
    result = await persistRecord(record, policy);
    console.info('[provider-image] Prepared input', { profile: policy.id, sourceBytes: input.length,
      preparedBytes: prepared.bytes.length, width: prepared.width, height: prepared.height, lossless: prepared.lossless });
    return signedResult(result);
  });
}

function preparationError(error: unknown): never {
  if (error instanceof FlowClientError) throw error;
  if (error instanceof ProviderImageError) throw new FlowClientError(error.message, error.status);
  if (typeof error === 'object' && error && 'status' in error && Number(error.status) >= 500) throw new FlowClientError('Image preparation is busy. Please try again.', 503);
  throw unavailable();
}

export async function prepareProviderImage(userId: string, source: string, policy: ProviderImagePolicy): Promise<PreparedProviderImage> {
  try {
    const resolved = await resolveSource(userId, source);
    const id = digest(`${userId}:${'path' in resolved ? `${resolved.path}:${generation(resolved.metadata)}` : resolved.url}:${fingerprint(policy)}`);
    const existing = inflight.get(id);
    if (existing) return await existing;
    const operation = (async () => {
      // Cleanup is awaited because request-scoped Cloud Run CPU may stop after return.
      // Cleanup failure is recoverable by the bucket lifecycle and must not block editing.
      await cleanupProviderImageCache(userId).catch(() => {});
      return prepare(userId, resolved, policy);
    })().finally(() => inflight.delete(id));
    inflight.set(id, operation);
    return await operation;
  } catch (error) { return preparationError(error); }
}

export async function prepareProviderInlineImage(userId: string, source: string, policy: ProviderImagePolicy) {
  try {
    const resolved = await resolveSource(userId, source);
    return await withImageUploadProcessingSlot(async () => {
      const prepared = await prepareProviderImageBytes(await readSource(resolved), policy);
      return { inlineData: { data: prepared.bytes.toString('base64'), mimeType: prepared.contentType },
        width: prepared.width, height: prepared.height, sizeBytes: prepared.bytes.length };
    });
  } catch (error) { return preparationError(error); }
}
