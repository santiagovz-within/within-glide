import 'server-only';

import { createHash, randomUUID } from 'node:crypto';
import { getGcsBucket } from '@/lib/gcs';
import { FlowClientError } from '@/lib/flowClients';
import { validateEditorObject, type DetectedEditorObject } from '@/lib/imageEditorServer';
import { canonicalizeGcsUrl } from '@/lib/utils/mediaUtils';

export interface ImageAnalysisScope { userId: string; sourceId: string; nodeId: string; imageRef: string; sourceType?: 'canvas' | 'chat' }
export interface SavedEditorAnalysis { width: number; height: number; objects: DetectedEditorObject[] }

// Change this version when detection/coordinate contracts become incompatible.
const SCHEMA_VERSION = 1;
const PREFIX = `_internal/image-editor-analysis/v${SCHEMA_VERSION}`;
const MAX_RECORD_BYTES = 256 * 1024;
const LEASE_MS = 10 * 60_000;
const WAIT_MS = 150_000;
const MAX_LOCAL_RESULTS = 128;
interface CompleteRecord { schema: number; scopeKey: string; status: 'complete'; result: SavedEditorAnalysis }
interface LeaseRecord { schema: number; scopeKey: string; status: 'pending'; owner: string; expiresAt: number; previous?: SavedEditorAnalysis }
interface Snapshot { generation: string | number; record?: CompleteRecord | LeaseRecord }
interface LocalResult { result: SavedEditorAnalysis; dirtyGeneration?: string | number }
const localResults = new Map<string, LocalResult>();
const inFlight = new Map<string, { refresh: boolean; task: Promise<SavedEditorAnalysis> }>();

function cacheKey(scope: ImageAnalysisScope) {
  const values = [scope.userId, scope.sourceId, scope.nodeId, canonicalizeGcsUrl(scope.imageRef)];
  if (values.some(value => typeof value !== 'string' || !value || value.length > 16_000)) throw new FlowClientError('Invalid image analysis scope.');
  return createHash('sha256').update(JSON.stringify(values)).digest('hex');
}
const pathFor = (key: string) => `${PREFIX}/${key}.json`;
const code = (error: unknown) => typeof error === 'object' && error !== null && 'code' in error ? Number(error.code) : undefined;
const storageUnavailable = () => new FlowClientError('Saved image analysis is temporarily unavailable. Please try again; no new scan was started.', 503);
const wait = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

/** Validate persisted coordinates rather than trusting arbitrary JSON as selections. */
function cleanAnalysis(value: unknown): SavedEditorAnalysis {
  const analysis = value as SavedEditorAnalysis;
  if (!analysis || !Number.isSafeInteger(analysis.width) || !Number.isSafeInteger(analysis.height)
    || analysis.width <= 0 || analysis.height <= 0 || analysis.width * analysis.height > 80_000_000
    || !Array.isArray(analysis.objects) || analysis.objects.length > 64) throw new Error('Invalid saved image analysis.');
  const ids = new Set<string>();
  const objects = analysis.objects.map(candidate => {
    const item = validateEditorObject(candidate);
    if (ids.has(item.id) || !/^#[0-9a-f]{6}$/i.test(item.color) || item.outline !== ''
      || item.point.x < item.crop.x || item.point.x > item.crop.x + item.crop.width + .01
      || item.point.y < item.crop.y || item.point.y > item.crop.y + item.crop.height + .01) throw new Error('Invalid saved image selection.');
    ids.add(item.id);
    return { id: item.id, label: item.label, description: item.description, color: item.color, outline: '',
      point: { x: item.point.x, y: item.point.y },
      crop: { x: item.crop.x, y: item.crop.y, width: item.crop.width, height: item.crop.height } };
  });
  return { width: analysis.width, height: analysis.height, objects };
}

function remember(key: string, entry: LocalResult) {
  localResults.delete(key);
  localResults.set(key, entry);
  if (localResults.size > MAX_LOCAL_RESULTS) {
    // Prefer evicting a durable result over one awaiting a storage retry.
    const discard = [...localResults].find(([, value]) => value.dirtyGeneration === undefined)?.[0]
      ?? localResults.keys().next().value!;
    localResults.delete(discard);
  }
}

async function readSnapshot(key: string): Promise<Snapshot> {
  try {
    const bucket = getGcsBucket();
    const [metadata] = await bucket.file(pathFor(key)).getMetadata();
    if (!metadata.generation) throw new Error('Missing storage generation.');
    const generation = metadata.generation;
    if (!Number.isFinite(Number(metadata.size)) || Number(metadata.size) > MAX_RECORD_BYTES) return { generation };
    // Read the exact generation whose metadata was inspected, avoiding races
    // between a lease renewal/completion and its JSON download.
    const [bytes] = await bucket.file(pathFor(key), { generation }).download();
    if (bytes.length > MAX_RECORD_BYTES) return { generation };
    let record: CompleteRecord | LeaseRecord;
    try {
      record = JSON.parse(bytes.toString('utf8'));
      if (record?.schema !== SCHEMA_VERSION || record.scopeKey !== key) return { generation };
      if (record.status === 'complete') return { generation, record: { ...record, result: cleanAnalysis(record.result) } };
      if (record.status === 'pending' && typeof record.owner === 'string' && record.owner.length <= 100
        && Number.isFinite(record.expiresAt)) return { generation, record: { ...record,
          previous: record.previous === undefined ? undefined : cleanAnalysis(record.previous) } };
    } catch { /* An incompatible or malformed record is a miss, never a selection. */ }
    return { generation };
  } catch (error) {
    if (code(error) === 404) return { generation: 0 };
    throw storageUnavailable();
  }
}

async function writeRecord(key: string, record: CompleteRecord | LeaseRecord, generation: string | number) {
  await getGcsBucket().file(pathFor(key)).save(Buffer.from(JSON.stringify(record)), {
    resumable: false, timeout: 15_000,
    preconditionOpts: { ifGenerationMatch: generation },
    metadata: { contentType: 'application/json', cacheControl: 'private, no-store' },
  });
}

async function persistResult(key: string, entry: LocalResult): Promise<void> {
  const generation = entry.dirtyGeneration;
  if (generation === undefined) return;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await writeRecord(key, { schema: SCHEMA_VERSION, scopeKey: key, status: 'complete', result: entry.result }, generation);
      entry.dirtyGeneration = undefined;
      return;
    } catch (error) {
      if (code(error) === 412) {
        // A successful write whose response was lost also produces a 412 on
        // retry. Never overwrite a newer owner's lease or completed result.
        const current = await readSnapshot(key);
        if (current.record?.status === 'complete') {
          entry.result = current.record.result;
          entry.dirtyGeneration = undefined;
          return;
        }
        break;
      }
      if (attempt < 2) await wait(100 * (attempt + 1));
    }
  }
  console.warn('[image-editor/analyze] Completed analysis is awaiting a storage retry');
}

/** Caller must authenticate and authorize this image before every cache access. */
export async function readEditorAnalysis(scope: ImageAnalysisScope): Promise<SavedEditorAnalysis | undefined> {
  const key = cacheKey(scope);
  const local = localResults.get(key);
  if (local?.dirtyGeneration !== undefined) {
    // Retain a paid result during a storage outage instead of buying it again.
    await persistResult(key, local).catch(() => {});
    remember(key, local);
    return cleanAnalysis(local.result);
  }
  const snapshot = await readSnapshot(key);
  const result = snapshot.record?.status === 'complete' ? snapshot.record.result : snapshot.record?.previous;
  if (!result) return undefined;
  remember(key, { result });
  return cleanAnalysis(result);
}

async function createOnce(key: string, create: () => Promise<SavedEditorAnalysis>, refresh: boolean) {
  const owner = randomUUID();
  const deadline = Date.now() + WAIT_MS;
  let needsRefresh = refresh;
  while (Date.now() <= deadline) {
    const snapshot = await readSnapshot(key);
    if (snapshot.record?.status === 'complete' && !needsRefresh) {
      remember(key, { result: snapshot.record.result });
      return cleanAnalysis(snapshot.record.result);
    }
    if (snapshot.record?.status === 'pending' && snapshot.record.expiresAt > Date.now()) {
      needsRefresh = false;
      await wait(1500);
      continue;
    }
    const previous = snapshot.record?.status === 'complete' ? snapshot.record.result : snapshot.record?.previous;
    const lease: LeaseRecord = { schema: SCHEMA_VERSION, scopeKey: key, status: 'pending', owner, expiresAt: Date.now() + LEASE_MS, previous };
    try { await writeRecord(key, lease, snapshot.generation); }
    catch (error) {
      if (code(error) === 412) { needsRefresh = false; continue; }
      // Resolve an ambiguous successful lease write before any provider work.
      const current = await readSnapshot(key);
      if (current.record?.status !== 'pending' || current.record.owner !== owner) throw storageUnavailable();
    }
    const acquired = await readSnapshot(key);
    if (acquired.record?.status !== 'pending' || acquired.record.owner !== owner) continue;
    let result: SavedEditorAnalysis;
    try { result = cleanAnalysis(await create()); }
    catch (error) {
      // Generation preconditions ensure a late failure cannot remove a newer
      // worker's lease. A crash is recovered by expiry instead.
      if (previous) {
        const restored = { result: previous, dirtyGeneration: acquired.generation };
        remember(key, restored);
        await persistResult(key, restored).catch(() => {});
      } else {
        await getGcsBucket().file(pathFor(key), { preconditionOpts: { ifGenerationMatch: acquired.generation } })
          .delete({ ignoreNotFound: true }).catch(() => {});
      }
      throw error;
    }
    const entry = { result, dirtyGeneration: acquired.generation };
    remember(key, entry);
    await persistResult(key, entry).catch(() => {
      console.warn('[image-editor/analyze] Completed analysis is awaiting a storage retry');
    });
    return cleanAnalysis(entry.result);
  }
  throw new FlowClientError('This image is already being analyzed. Please try again shortly.', 409);
}

/** Coalesce same-version work locally and lease it across Cloud Run instances. */
export async function getOrCreateEditorAnalysis(scope: ImageAnalysisScope, create: () => Promise<SavedEditorAnalysis>, options: { refresh?: boolean } = {}): Promise<SavedEditorAnalysis> {
  const key = cacheKey(scope);
  const existing = inFlight.get(key);
  if (existing) {
    if (!options.refresh || existing.refresh) return cleanAnalysis(await existing.task);
    await existing.task;
    return getOrCreateEditorAnalysis(scope, create, options);
  }
  const task = (async () => {
    if (options.refresh) {
      const local = localResults.get(key);
      if (local?.dirtyGeneration !== undefined) await persistResult(key, local).catch(() => {});
      return createOnce(key, create, true);
    }
    const cached = await readEditorAnalysis(scope);
    return cached ?? createOnce(key, create, false);
  })();
  const entry = { task, refresh: !!options.refresh };
  inFlight.set(key, entry);
  try { return cleanAnalysis(await task); }
  finally { if (inFlight.get(key) === entry) inFlight.delete(key); }
}
