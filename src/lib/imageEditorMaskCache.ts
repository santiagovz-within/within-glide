import 'server-only';

import { createHash, randomUUID } from 'node:crypto';
import { getGcsBucket } from '@/lib/gcs';
import { FlowClientError } from '@/lib/flowClients';
import { OBJECT_SEGMENT_ENDPOINT, validateEditorObject, type DetectedEditorObject } from '@/lib/imageEditorServer';
import { canonicalizeGcsUrl } from '@/lib/utils/mediaUtils';

export interface ImageMaskScope { userId: string; sourceId: string; nodeId: string; imageRef: string }
export interface SavedEditorMask { maskRef: string; width: number; height: number }

// Bump when SAM inputs or mask normalization change. Signed URLs/tokens are never stored.
const SCHEMA = 1;
const PREFIX = `_internal/image-editor-masks/v${SCHEMA}`;
const LEASE_MS = 10 * 60_000;
const WAIT_MS = 150_000;
const MAX_RECORD_BYTES = 16 * 1024;
interface Context { key: string; userId: string }
interface Complete { schema: number; scopeKey: string; status: 'complete'; result: SavedEditorMask }
interface Pending { schema: number; scopeKey: string; status: 'pending'; owner: string; expiresAt: number }
interface Snapshot { generation: string | number; record?: Complete | Pending }
interface LocalResult { result: SavedEditorMask; generation: string | number }
const unsaved = new Map<string, LocalResult>();
const inFlight = new Map<string, Promise<SavedEditorMask>>();
const code = (error: unknown) => typeof error === 'object' && error !== null && 'code' in error ? Number(error.code) : undefined;
const wait = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
const unavailable = () => new FlowClientError('Saved selections are temporarily unavailable. Please try again; no new refinement was started.', 503);
const pathFor = ({ key }: Context) => `${PREFIX}/${key}.json`;

function contextFor(scope: ImageMaskScope, candidate: DetectedEditorObject): Context {
  const object = validateEditorObject(candidate);
  const values = [scope.userId, scope.sourceId, scope.nodeId, canonicalizeGcsUrl(scope.imageRef)];
  if (values.some(value => typeof value !== 'string' || !value || value.length > 16_000)) throw new FlowClientError('Invalid selection scope.');
  // Include geometry and prompt as well as the object ID, so refreshed analysis
  // cannot reuse a mask that was prepared for a different selection.
  const fingerprint = [OBJECT_SEGMENT_ENDPOINT, object.id, object.label, object.description,
    object.point.x, object.point.y, object.crop.x, object.crop.y, object.crop.width, object.crop.height];
  return { key: createHash('sha256').update(JSON.stringify([...values, fingerprint])).digest('hex'), userId: scope.userId };
}

function cleanMask(value: unknown, context: Context): SavedEditorMask {
  const mask = value as SavedEditorMask;
  if (!mask || typeof mask.maskRef !== 'string' || mask.maskRef.length > 2000
    || !mask.maskRef.startsWith(`gcs:${context.userId}/image-editor/`) || !mask.maskRef.endsWith('-mask.png')
    || !Number.isSafeInteger(mask.width) || !Number.isSafeInteger(mask.height)
    || mask.width <= 0 || mask.height <= 0 || mask.width * mask.height > 80_000_000) throw new Error('Invalid saved selection.');
  return { maskRef: mask.maskRef, width: mask.width, height: mask.height };
}

async function readSnapshot(context: Context): Promise<Snapshot> {
  try {
    const bucket = getGcsBucket();
    const [metadata] = await bucket.file(pathFor(context)).getMetadata();
    if (!metadata.generation) throw new Error('Missing storage generation.');
    const generation = metadata.generation;
    if (!Number.isFinite(Number(metadata.size)) || Number(metadata.size) > MAX_RECORD_BYTES) return { generation };
    const [bytes] = await bucket.file(pathFor(context), { generation }).download();
    if (bytes.length > MAX_RECORD_BYTES) return { generation };
    let record: Complete | Pending;
    try {
      record = JSON.parse(bytes.toString('utf8'));
      if (record?.schema !== SCHEMA || record.scopeKey !== context.key) return { generation };
      if (record.status === 'complete') record = { ...record, result: cleanMask(record.result, context) };
      else if (record.status !== 'pending' || typeof record.owner !== 'string' || !record.owner
        || record.owner.length > 100 || !Number.isFinite(record.expiresAt)) return { generation };
    } catch { return { generation }; }
    if (record.status === 'complete') {
      // A deleted mask is a miss; a storage outage must never buy another SAM request.
      try { await bucket.file(record.result.maskRef.slice(4)).getMetadata(); }
      catch (error) { if (code(error) === 404) return { generation }; throw error; }
    }
    return { generation, record };
  } catch (error) {
    if (code(error) === 404) return { generation: 0 };
    throw unavailable();
  }
}

async function writeRecord(context: Context, record: Complete | Pending, generation: string | number) {
  await getGcsBucket().file(pathFor(context)).save(Buffer.from(JSON.stringify(record)), {
    resumable: false, timeout: 15_000, preconditionOpts: { ifGenerationMatch: generation },
    metadata: { contentType: 'application/json', cacheControl: 'private, no-store' },
  });
}

async function persist(context: Context, entry: LocalResult) {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await writeRecord(context, { schema: SCHEMA, scopeKey: context.key, status: 'complete', result: entry.result }, entry.generation);
      unsaved.delete(context.key);
      return;
    } catch (error) {
      if (code(error) === 412) {
        const current = await readSnapshot(context);
        if (current.record?.status === 'complete') {
          entry.result = current.record.result;
          unsaved.delete(context.key);
          return;
        }
        break;
      }
      if (attempt < 2) await wait(100 * (attempt + 1));
    }
  }
  // Retain the completed paid result for repair on the next request in this worker.
  unsaved.set(context.key, entry);
  if (unsaved.size > 128) unsaved.delete(unsaved.keys().next().value!);
  console.warn('[image-editor/segment] Completed mask is awaiting a storage retry');
}

async function createOnce(context: Context, create: () => Promise<SavedEditorMask>) {
  const pendingSave = unsaved.get(context.key);
  if (pendingSave) {
    await persist(context, pendingSave).catch(() => {});
    return cleanMask(pendingSave.result, context);
  }
  const owner = randomUUID();
  const deadline = Date.now() + WAIT_MS;
  while (Date.now() <= deadline) {
    const snapshot = await readSnapshot(context);
    if (snapshot.record?.status === 'complete') return cleanMask(snapshot.record.result, context);
    if (snapshot.record?.status === 'pending' && snapshot.record.expiresAt > Date.now()) {
      await wait(1500);
      continue;
    }
    const lease: Pending = { schema: SCHEMA, scopeKey: context.key, status: 'pending', owner, expiresAt: Date.now() + LEASE_MS };
    try { await writeRecord(context, lease, snapshot.generation); }
    catch (error) {
      if (code(error) === 412) continue;
      // A response may be lost after a successful write; verify ownership first.
      const current = await readSnapshot(context);
      if (current.record?.status !== 'pending' || current.record.owner !== owner) throw unavailable();
    }
    const acquired = await readSnapshot(context);
    if (acquired.record?.status !== 'pending' || acquired.record.owner !== owner) continue;
    let result: SavedEditorMask;
    try { result = cleanMask(await create(), context); }
    catch (error) {
      await getGcsBucket().file(pathFor(context), { preconditionOpts: { ifGenerationMatch: acquired.generation } })
        .delete({ ignoreNotFound: true }).catch(() => {});
      throw error;
    }
    const entry = { result, generation: acquired.generation };
    unsaved.set(context.key, entry);
    await persist(context, entry).catch(() => {});
    return cleanMask(entry.result, context);
  }
  throw new FlowClientError('This selection is already being refined. Please try again shortly.', 409);
}

/** Authorize image access before calling. Immutable image + object masks have no TTL. */
export async function getOrCreateEditorMask(scope: ImageMaskScope, object: DetectedEditorObject, create: () => Promise<SavedEditorMask>) {
  const context = contextFor(scope, object);
  const existing = inFlight.get(context.key);
  if (existing) return cleanMask(await existing, context);
  const task = createOnce(context, create);
  inFlight.set(context.key, task);
  try { return cleanMask(await task, context); }
  finally { if (inFlight.get(context.key) === task) inFlight.delete(context.key); }
}
