import { withBudgetStubs } from './helpers/budget-stubs.mjs';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { test } from 'node:test';
import ts from 'typescript';

const require = createRequire(import.meta.url);
function load(file, dependencies = {}) {
  dependencies = withBudgetStubs(dependencies);
  const { outputText } = ts.transpileModule(readFileSync(new URL(`../${file}`, import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  });
  const loaded = { exports: {} };
  new Function('require', 'module', 'exports', outputText)(name => {
    if (name in dependencies) return dependencies[name];
    if (name.startsWith('@/')) return load(`src/${name.slice(2)}.ts`, dependencies);
    if (name.startsWith('.')) return load(path.join(path.dirname(file), `${name}.ts`), dependencies);
    return require(name);
  }, loaded, loaded.exports);
  return loaded.exports;
}

const edits = load('src/lib/imageEdits.ts');
const media = load('src/components/canvas/mediaOutputs.ts', { './nodes/TypedHandle': { PORT_TYPE_MAP: {} } });
const version = (id, original = 'gcs:user/a.png', extra = {}) => ({ id, originalImageUrl: original, baseImageUrl: original,
  imageUrl: `gcs:user/${id}.png`, prompt: `Edit ${id}`, createdAt: `2026-12-08T12:00:0${id}Z`, ...extra });
const node = (data) => ({ id: 'node', type: 'imageGenNode', data });

test('favorite wins over latest; unfavoriting and pinning original never overwrite the original', () => {
  let histories = edits.mergeImageEditVersions(undefined, [version('1')]);
  const originalHistory = structuredClone(histories);
  histories = edits.setImageEditFavorite(histories, 'gcs:user/a.png', '1');
  histories = edits.mergeImageEditVersions(histories, [version('2', undefined, { baseVersionId: '1', baseImageUrl: 'gcs:user/1.png' })]);
  assert.equal(edits.resolveEditedImageUrl(histories, 'gcs:user/a.png'), 'gcs:user/1.png');
  assert.deepEqual(originalHistory[0].versions.map(v => v.id), ['1']);
  histories = edits.setImageEditFavorite(histories, 'gcs:user/a.png');
  assert.equal(edits.resolveEditedImageUrl(histories, 'gcs:user/a.png'), 'gcs:user/2.png');
  histories = edits.setImageEditFavorite(histories, 'gcs:user/a.png', edits.ORIGINAL_IMAGE_VERSION_ID);
  assert.equal(edits.resolveEditedImageUrl(histories, 'gcs:user/a.png'), 'gcs:user/a.png');
  assert.equal(edits.hasImageEdits(histories, 'gcs:user/a.png'), true);
  assert.equal(histories[0].versions[1].originalImageUrl, 'gcs:user/a.png');
  assert.throws(() => edits.setImageEditFavorite(histories, 'gcs:user/a.png', 'missing'), /no longer available/);
});

test('signed URL rotation merges one stable history and repeated recovery is a no-op', () => {
  const signed = 'https://storage.googleapis.com/within-glide/user/a.png?X-Goog-Signature=old';
  const first = version('1', signed);
  const histories = edits.mergeImageEditVersions(undefined, [first]);
  assert.equal(histories[0].originalImageUrl, 'gcs:user/a.png');
  assert.equal(edits.getImageEditHistory(histories, signed.replace('old', 'new')), histories[0]);
  assert.equal(edits.mergeImageEditVersions(histories, [{ ...first, originalImageUrl: signed.replace('old', 'new') }]), histories);
  assert.equal(edits.getImageEditHistory(histories, 'gcs:user/other.png'), undefined);
});

test('late completion order and edits branched from original keep deterministic latest and separate histories', () => {
  const histories = edits.mergeImageEditVersions(undefined, [version('3'), version('1'), version('2'), version('4', 'gcs:user/b.png')]);
  assert.deepEqual(histories[0].versions.map(v => v.id), ['1', '2', '3']);
  assert.equal(edits.resolveEditedImageUrl(histories, 'gcs:user/a.png'), 'gcs:user/3.png');
  assert.equal(edits.resolveEditedImageUrl(histories, 'gcs:user/b.png'), 'gcs:user/4.png');
  assert.equal(edits.resolveEditedImageUrl(histories, 'gcs:user/untouched.png'), 'gcs:user/untouched.png');
});

test('legacy batches and indexed ports use effective edits without moving pending slots or changing generation history', () => {
  let histories = edits.mergeImageEditVersions(undefined, [version('1'), version('2'), version('3', 'gcs:user/b.png')]);
  histories = edits.setImageEditFavorite(histories, 'gcs:user/a.png', '1');
  const data = { generatedImages: ['gcs:user/a.png', 'gcs:user/b.png'], generationHistory: [['gcs:user/a.png', 'gcs:user/b.png']], imageEdits: histories, status: 'completed' };
  assert.deepEqual(media.getNodeMediaUrls(node(data), 'image', 'image'), ['gcs:user/1.png', 'gcs:user/3.png']);
  assert.deepEqual(media.getNodeMediaUrls(node(data), 'image', 'image_1'), ['gcs:user/3.png']);
  const pending = { ...data, status: 'processing', generationSlots: [null, 'gcs:user/b.png'], pendingRequests: [{ requestId: 'request' }] };
  assert.deepEqual(media.getNodeMediaUrls(node(pending), 'image', 'image_0'), []);
  assert.deepEqual(media.getNodeMediaUrls(node(pending), 'image', 'image_1'), ['gcs:user/3.png']);
  assert.deepEqual(data.generatedImages, ['gcs:user/a.png', 'gcs:user/b.png']);
  assert.deepEqual(data.generationHistory, [['gcs:user/a.png', 'gcs:user/b.png']]);
  assert.deepEqual(media.getNodeMediaUrls(node({ ...data, generatedImages: ['gcs:user/new-generation.png'] }), 'image', 'image_0'), ['gcs:user/new-generation.png']);
});

function trackerHarness(flowId, nodeType = 'imageGenNode') {
  let state = { currentFlow: { id: flowId }, nodes: [{ ...node({ generatedImages: ['gcs:user/a.png'], generationHistory: [['gcs:user/a.png']],
    ...(nodeType !== 'imageGenNode' ? { imageUrl: 'gcs:user/a.png', mediaType: 'image' } : {}) }), type: nodeType }] };
  const store = { getState: () => ({ ...state, updateNodeData: (id, updates) => { state = { ...state, nodes: state.nodes.map(n => n.id === id ? { ...n, data: { ...n.data, ...updates } } : n) }; } }) };
  const tracker = load('src/lib/imageEditTracker.ts', { '@/lib/stores/flowStore': { useFlowStore: store } });
  return { tracker, get: () => state.nodes[0].data, navigate: id => { state = { ...state, currentFlow: { id } }; } };
}
const response = body => ({ ok: true, status: 200, json: async () => body });

test('uploaded image edits recover with favorites and downstream outputs while preserving the uploaded original', async () => {
  const before = globalThis.fetch;
  globalThis.fetch = async () => response({ jobs: [{ ...version('1'), nodeId: 'node', status: 'completed' }, { ...version('2'), nodeId: 'node', status: 'completed' }] });
  try {
    for (const type of ['imageInputNode', 'mediaInputNode']) {
      const flow = `uploaded-${type}`, h = trackerHarness(flow, type);
      await h.tracker.recoverImageEdits(flow);
      assert.equal(h.get().imageUrl, 'gcs:user/a.png');
      assert.deepEqual(media.getNodeMediaUrls({ ...node(h.get()), type }, 'image', 'image'), ['gcs:user/2.png']);
      h.tracker.setNodeImageEditFavorite(flow, 'node', 'gcs:user/a.png', '1');
      assert.deepEqual(media.getNodeMediaUrls({ ...node(h.get()), type }, 'image', 'image'), ['gcs:user/1.png']);
      h.tracker.setNodeImageEditFavorite(flow, 'node', 'gcs:user/a.png', 'original');
      assert.deepEqual(media.getNodeMediaUrls({ ...node(h.get()), type }, 'image', 'image'), ['gcs:user/a.png']);
      h.get().imageUrl = 'gcs:user/new-upload.png';
      await h.tracker.recoverImageEdits(flow);
      assert.deepEqual(media.getNodeMediaUrls({ ...node(h.get()), type }, 'image', 'image'), ['gcs:user/new-upload.png']);
      if (type === 'mediaInputNode') {
        h.get().mediaType = 'video';
        assert.deepEqual(media.getNodeMediaUrls({ ...node(h.get()), type }, 'image', 'image'), []);
      }
    }
  } finally { globalThis.fetch = before; }
});

test('queued edits recover independently of the editor and preserve favorite plus generation batches', async () => {
  const h = trackerHarness('recovery-flow');
  const previousFetch = globalThis.fetch;
  let phase = 'first';
  globalThis.fetch = async url => String(url).includes('/api/fal/status/')
    ? response({ status: 'completed', mediaUrls: ['gcs:user/2.png'] })
    : response({ jobs: phase === 'first'
      ? [{ ...version('1'), nodeId: 'node', status: 'completed' }]
      : [{ ...version('1'), nodeId: 'node', status: 'completed' }, { ...version('2'), imageUrl: undefined, nodeId: 'node', status: 'processing', requestId: 'fal-request' }] });
  try {
    await h.tracker.recoverImageEdits('recovery-flow');
    h.tracker.setNodeImageEditFavorite('recovery-flow', 'node', 'gcs:user/a.png', '1');
    phase = 'second';
    await h.tracker.recoverImageEdits('recovery-flow');
    assert.equal(h.get().imageEdits[0].versions.length, 2);
    assert.equal(edits.resolveEditedImageUrl(h.get().imageEdits, 'gcs:user/a.png'), 'gcs:user/1.png');
    assert.deepEqual(h.get().generatedImages, ['gcs:user/a.png']);
    assert.deepEqual(h.get().generationHistory, [['gcs:user/a.png']]);
    const before = h.get().imageEdits;
    await h.tracker.recoverImageEdits('recovery-flow');
    assert.equal(h.get().imageEdits, before);
  } finally { globalThis.fetch = previousFetch; }
});

test('late recovery never writes to a different currently open flow', async () => {
  const h = trackerHarness('previous-flow');
  h.navigate('new-flow');
  const previousFetch = globalThis.fetch;
  globalThis.fetch = async () => response({ jobs: [{ ...version('1'), nodeId: 'node', status: 'completed' }] });
  try {
    await h.tracker.recoverImageEdits('previous-flow');
    assert.equal(h.get().imageEdits, undefined);
    h.tracker.setNodeImageEditFavorite('previous-flow', 'node', 'gcs:user/a.png', 'original');
    assert.equal(h.get().imageEdits, undefined);
    h.navigate('previous-flow');
    await h.tracker.recoverImageEdits('previous-flow');
    assert.equal(h.get().imageEdits[0].versions[0].id, '1');
  } finally { globalThis.fetch = previousFetch; }
});

test('one server lookup is shared by concurrent recoveries and failed jobs do not change outputs', async () => {
  const h = trackerHarness('dedup-flow');
  const previousFetch = globalThis.fetch;
  let lookups = 0;
  globalThis.fetch = async () => { lookups++; return response({ jobs: [{ ...version('1'), nodeId: 'node', status: 'failed', errorMessage: 'Provider rejected edit', imageUrl: undefined }] }); };
  try {
    await Promise.all([h.tracker.recoverImageEdits('dedup-flow'), h.tracker.recoverImageEdits('dedup-flow')]);
    assert.equal(lookups, 1);
    assert.equal(h.get().imageEdits, undefined);
    assert.deepEqual(h.get().generatedImages, ['gcs:user/a.png']);
  } finally { globalThis.fetch = previousFetch; }
});

test('submissions preserve ordered references and tag bindings with one durable UUID, then settle after history updates', async () => {
  const h = trackerHarness('submit-flow');
  const previousFetch = globalThis.fetch;
  let submitted;
  let posts = 0;
  globalThis.fetch = async (url, options) => {
    if (options?.method === 'POST') {
      posts++; submitted = JSON.parse(options.body);
      return response({ versionId: submitted.versionId, requestId: 'request-edit', status: 'pending', endpoint: edits.IMAGE_EDIT_ENDPOINT });
    }
    if (String(url).includes('/api/fal/status/')) return response({ status: 'completed', mediaUrls: ['gcs:user/result.png'] });
    return { ok: true, status: 200, json: async () => ({ jobs: submitted ? [{
      ...version(submitted.versionId), nodeId: 'node', status: 'processing', requestId: 'request-edit',
      createdAt: '2026-12-08T13:00:00Z', imageUrl: undefined,
    }] : [] }) };
  };
  try {
    const result = await h.tracker.submitImageEdit({ sourceId: 'submit-flow', nodeId: 'node',
      originalImageUrl: 'gcs:user/a.png', imageUrl: 'gcs:user/a.png', prompt: 'Use the cap from @image3 and label from @image1',
      promptTags: [{ label: 'image3', portIndex: 1 }, { label: 'image1', portIndex: 0 }],
      selectionToken: 'signed-mask-token', referenceImageUrls: ['gcs:user/label.png', 'gcs:user/cap.png'] });
    assert.equal(posts, 1);
    assert.match(submitted.versionId, /^[0-9a-f-]{36}$/);
    assert.equal(submitted.selectionToken, 'signed-mask-token');
    assert.deepEqual(submitted.referenceImageUrls, ['gcs:user/label.png', 'gcs:user/cap.png']);
    assert.deepEqual(submitted.promptTags, [{ label: 'image3', portIndex: 1 }, { label: 'image1', portIndex: 0 }]);
    assert.equal(submitted.prompt, 'Use the cap from @image3 and label from @image1');
    assert.equal(result.id, submitted.versionId);
    assert.equal(result.imageUrl, 'gcs:user/result.png');
    assert.equal(h.get().imageEdits[0].versions[0].id, result.id);
    assert.deepEqual(h.get().generatedImages, ['gcs:user/a.png']);
  } finally { globalThis.fetch = previousFetch; }
});

test('recovery repairs a persisted receipt before polling and retains known request IDs through a stale DB response', async () => {
  const h = trackerHarness('receipt-flow');
  const previousFetch = globalThis.fetch;
  const previousStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const saved = new Map();
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: key => saved.get(key) ?? null, setItem: (key, value) => saved.set(key, value), removeItem: key => saved.delete(key),
  } });
  let submitted;
  let repaired = false;
  let sawPersistedReceipt = false;
  const requests = [];
  globalThis.fetch = async (url, options) => {
    if (options?.method === 'POST') {
      submitted = JSON.parse(options.body);
      return response({ versionId: submitted.versionId, requestId: 'known-request', status: 'pending', recoveryReceipt: 'signed-receipt', needsRecovery: true });
    }
    if (options?.method === 'PATCH') {
      sawPersistedReceipt = [...saved.values()].some(value => value.includes('signed-receipt'));
      assert.deepEqual(JSON.parse(options.body), { recoveryReceipt: 'signed-receipt' });
      repaired = true;
      return response({ requestId: 'known-request', status: 'processing' });
    }
    if (String(url).includes('/api/fal/status/')) {
      requests.push(String(url));
      return repaired ? response({ status: 'completed', mediaUrls: ['gcs:user/repaired-result.png'] }) : response({ status: 'pending' });
    }
    return { ok: true, status: 200, json: async () => ({ jobs: submitted ? [{
      ...version(submitted.versionId), createdAt: '2026-12-08T13:00:00Z', nodeId: 'node', status: 'processing', imageUrl: undefined,
      requestId: repaired ? 'known-request' : undefined,
    }] : [] }) };
  };
  try {
    const completed = h.tracker.submitImageEdit({ sourceId: 'receipt-flow', nodeId: 'node', originalImageUrl: 'gcs:user/a.png',
      imageUrl: 'gcs:user/a.png', prompt: 'Change this object', selectionToken: 'mask-token' });
    await new Promise(resolve => setImmediate(resolve));
    await h.tracker.recoverImageEdits('receipt-flow');
    const result = await completed;
    assert.equal(sawPersistedReceipt, true);
    assert.ok(requests.length > 0);
    assert.ok(requests.every(url => url.includes('/known-request?')));
    assert.equal(result.imageUrl, 'gcs:user/repaired-result.png');
    assert.equal(saved.size, 0);
    assert.equal(h.get().imageEdits[0].versions[0].imageUrl, 'gcs:user/repaired-result.png');
  } finally {
    globalThis.fetch = previousFetch;
    if (previousStorage) Object.defineProperty(globalThis, 'localStorage', previousStorage);
    else delete globalThis.localStorage;
  }
});

test('a stale pending row cannot regress a completed edit or repoll it', async () => {
  const h = trackerHarness('completed-race-flow');
  const previousFetch = globalThis.fetch;
  let stale = false;
  let polls = 0;
  globalThis.fetch = async url => {
    if (String(url).includes('/api/fal/status/')) { polls++; return response({ status: 'pending' }); }
    return response({ jobs: [{ ...version('1'), nodeId: 'node', status: stale ? 'processing' : 'completed',
      imageUrl: stale ? undefined : 'gcs:user/1.png', requestId: 'request-id' }] });
  };
  try {
    await h.tracker.recoverImageEdits('completed-race-flow');
    stale = true;
    await h.tracker.recoverImageEdits('completed-race-flow');
    assert.equal(polls, 0);
    assert.equal(h.get().imageEdits[0].versions[0].imageUrl, 'gcs:user/1.png');
  } finally { globalThis.fetch = previousFetch; }
});

test('a reload restores an outstanding receipt and recovers the completed version without resubmitting', async () => {
  const previousFetch = globalThis.fetch;
  const previousStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const key = 'canvas-flow-image-edit-receipts:reload-flow';
  const cache = new Map([[key, JSON.stringify([{ ...version('1'), flowId: 'reload-flow', nodeId: 'node',
    status: 'processing', requestId: 'persisted-request', recoveryReceipt: 'persisted-receipt', imageUrl: undefined }])]]);
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: name => cache.get(name) ?? null, setItem: (name, value) => cache.set(name, value), removeItem: name => cache.delete(name),
  } });
  const h = trackerHarness('reload-flow');
  const methods = [];
  globalThis.fetch = async (url, options) => {
    methods.push(options?.method ?? 'GET');
    if (options?.method === 'PATCH') {
      assert.equal(JSON.parse(options.body).recoveryReceipt, 'persisted-receipt');
      return response({ status: 'completed', requestId: 'persisted-request' });
    }
    return response({ jobs: [{ ...version('1'), nodeId: 'node', status: 'completed', requestId: 'persisted-request' }] });
  };
  try {
    await h.tracker.recoverImageEdits('reload-flow');
    assert.deepEqual(methods, ['PATCH', 'GET']);
    assert.equal(h.get().imageEdits[0].versions[0].id, '1');
    assert.equal(cache.has(key), false);
  } finally {
    globalThis.fetch = previousFetch;
    if (previousStorage) Object.defineProperty(globalThis, 'localStorage', previousStorage);
    else delete globalThis.localStorage;
  }
});

test('a failed receipt repair never polls an unconfirmed request or loses recovery information', async () => {
  const previousFetch = globalThis.fetch;
  const previousStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const key = 'canvas-flow-image-edit-receipts:unconfirmed-flow';
  const cache = new Map([[key, JSON.stringify([{ ...version('1'), flowId: 'unconfirmed-flow', nodeId: 'node',
    status: 'processing', requestId: 'unconfirmed-request', recoveryReceipt: 'unconfirmed-receipt', imageUrl: undefined }])]]);
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: name => cache.get(name) ?? null, setItem: (name, value) => cache.set(name, value), removeItem: name => cache.delete(name),
  } });
  const h = trackerHarness('unconfirmed-flow');
  let repairSucceeds = false;
  let polls = 0;
  globalThis.fetch = async (url, options) => {
    if (options?.method === 'PATCH') return repairSucceeds
      ? response({ status: 'processing', requestId: 'unconfirmed-request' })
      : { ok: false, status: 503, json: async () => ({ error: 'Temporary database outage' }) };
    if (String(url).includes('/api/fal/status/')) {
      polls++;
      return response({ status: 'completed', mediaUrls: ['gcs:user/recovered.png'] });
    }
    return response({ jobs: [{ ...version('1'), nodeId: 'node', status: 'processing', imageUrl: undefined,
      requestId: repairSucceeds ? 'unconfirmed-request' : undefined }] });
  };
  try {
    await h.tracker.recoverImageEdits('unconfirmed-flow');
    assert.equal(polls, 0);
    assert.equal(h.get().imageEdits, undefined);
    const retained = JSON.parse(cache.get(key))[0];
    assert.equal(retained.status, 'processing');
    assert.equal(retained.requestId, 'unconfirmed-request');
    assert.equal(retained.recoveryReceipt, 'unconfirmed-receipt');
    repairSucceeds = true;
    await h.tracker.recoverImageEdits('unconfirmed-flow');
    assert.equal(polls, 1);
    assert.equal(h.get().imageEdits[0].versions[0].imageUrl, 'gcs:user/recovered.png');
    assert.equal(cache.has(key), false);
  } finally {
    globalThis.fetch = previousFetch;
    if (previousStorage) Object.defineProperty(globalThis, 'localStorage', previousStorage);
    else delete globalThis.localStorage;
  }
});


test('media asset recovery uses the asset route and cannot mutate the active canvas', async () => {
  const h=trackerHarness('active-canvas'), before=globalThis.fetch, calls=[];
  globalThis.fetch=async url=>{calls.push(String(url));return response({jobs:[{...version('1'),nodeId:'node',status:'completed'}]});};
  try {
    await h.tracker.recoverImageEdits('asset:media-asset');
    assert.equal(calls[0],'/api/image-editor/edit?assetId=media-asset');
    assert.equal(h.get().imageEdits,undefined);
    h.tracker.seedMediaImageEditJobs('media-asset',[{...version('2'),nodeId:'node',status:'completed'}]);
    assert.equal(h.get().imageEdits,undefined);
  }finally{globalThis.fetch=before;}
});
