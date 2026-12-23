import { withBudgetStubs } from './helpers/budget-stubs.mjs';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { createRequire } from 'node:module';
import ts from 'typescript';

const require = createRequire(import.meta.url);
function load(path, dependencies = {}) {
  dependencies = withBudgetStubs(dependencies);
  const { outputText } = ts.transpileModule(readFileSync(new URL(`../${path}`, import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
  });
  const loadedModule = { exports: {} };
  new Function('require', 'module', 'exports', outputText)(
    name => name in dependencies ? dependencies[name]
    : name === '@/lib/generationPromptHistory' ? load('src/lib/generationPromptHistory.ts')
      : name === '@/lib/api/music' ? load('src/lib/api/music.ts')
      : name === '@/lib/imageOutputFormats' ? load('src/lib/imageOutputFormats.ts')
      : name === '@/lib/layerize' ? load('src/lib/layerize.ts')
      : name === '@/lib/seedanceDraft' ? load('src/lib/seedanceDraft.ts') : require(name), loadedModule, loadedModule.exports,
  );
  return loadedModule.exports;
}
const json = (body, status = 200) => Response.json(body, { status });
const daysAgo = Date.now() - 4 * 24 * 60 * 60 * 1000;
function job(overrides = {}) {
  return { id: 'flow:node', flowId: 'flow', nodeId: 'node', flowTitle: 'Flow',
    nodeType: 'videoGenNode', kind: 'video-generation', phase: 'processing', startedAt: daysAgo,
    slotCount: 1, slots: [null], failedSlots: [], submissionsComplete: true,
    imageHistory: [], videoHistory: [], requests: [{ requestId: 'request', endpoint: 'fal-ai/video',
      slotIndex: 0, mediaType: 'video', status: 'pending' }], ...overrides };
}
function harness(initial = job()) {
  const storage = new Map();
  globalThis.localStorage = { getItem: k => storage.get(k) ?? null, setItem: (k, v) => storage.set(k, v), removeItem: k => storage.delete(k) };
  const generation = load('src/lib/stores/generationStore.ts');
  const flow = load('src/lib/stores/flowStore.ts', { '@/lib/stores/generationStore': generation });
  const tracker = load('src/lib/generationTracker.ts', {
    '@/lib/stores/generationStore': generation, '@/lib/stores/flowStore': flow,
    '@/lib/utils/sound': { playSuccessSound() {} },
    '@/lib/flowMedia': { signFlowMedia: async value => value },
    '@/lib/generationReconciliation': load('src/lib/generationReconciliation.ts'),
    '@/lib/imageGenerationResults': load('src/lib/imageGenerationResults.ts'),
  });
  if (initial) generation.useGenerationStore.getState().startJob(initial);
  const state = () => generation.useGenerationStore.getState();
  const flowState = () => flow.useFlowStore.getState();
  globalThis.document = { dispatchEvent() {} };
  return { ...tracker, state, flowState, storage, hydrate: () => generation.useGenerationStore.persist.rehydrate(), subscribe: generation.useGenerationStore.subscribe };
}
function recovered(overrides = {}) {
  return { flowId: 'flow', nodeId: 'node', flowTitle: 'Flow', nodeType: 'videoGenNode',
    nodeData: { status: 'processing', pendingRequestId: 'request', pendingEndpoint: 'fal-ai/video' },
    requestId: 'request', endpoint: 'fal-ai/video', mediaType: 'video', createdAt: new Date(daysAgo).toISOString(), ...overrides };
}

for (const response of [{ status: 'pending' }, { status: 'error', error: 'Temporary outage' }]) {
  test(`multi-day job remains active for ${response.status}, regardless of polling error count`, async () => {
    const h = harness();
    h.state().patchRequest('flow:node', 'request', { pollErrorCount: 999 });
    globalThis.fetch = async () => json(response, response.status === 'error' ? 503 : 200);
    await h.progressBackgroundGenerations();
    assert.equal(h.state().jobs['flow:node'].requests[0].status, 'pending');
    assert.deepEqual(h.state().jobs['flow:node'].failedSlots, []);
  });
}
for (const result of [{ status: 'completed', mediaUrls: ['https://example.com/video.mp4'] }, { status: 'failed', error: 'Rejected' }]) {
  test(`persisted ${result.status} clears the banner and saves final node data`, async () => {
    const h = harness(); const saves = [];
    globalThis.fetch = async (url, options) => {
      if (options?.method === 'PATCH') { saves.push(JSON.parse(options.body)); return json({ ok: true }); }
      return json(result);
    };
    await h.progressBackgroundGenerations();
    assert.equal(h.state().jobs['flow:node'], undefined);
    assert.equal(saves[0].data.status, result.status === 'failed' ? 'error' : 'completed');
    assert.ok(saves[0].unset.includes('pendingRequestId'));
  });
}
test('partial submission recovered after reload finalizes missing slots without killing known long-running requests', async () => {
  const h = harness(job({ submissionsComplete: false, slotCount: 2, slots: [null, null] }));
  globalThis.fetch = async () => json({ status: 'pending' });
  await h.progressBackgroundGenerations();
  assert.equal(h.state().jobs['flow:node'].submissionsComplete, true);
  assert.equal(h.state().jobs['flow:node'].requests[0].status, 'pending');
  h.state().patchRequest('flow:node', 'request', { nextPollAt: 0 });
  const saves = [];
  globalThis.fetch = async (url, options) => {
    if (options?.method === 'PATCH') { saves.push(JSON.parse(options.body)); return json({}); }
    return json({ status: 'completed', mediaUrls: ['https://example.com/video.mp4'] });
  };
  await h.progressBackgroundGenerations();
  assert.equal(h.state().jobs['flow:node'], undefined);
  assert.equal(saves[0].data.status, 'error');
});
test('server-confirmed deleted node removes a persisted job, but empty pending list alone does not', async () => {
  const h = harness();
  globalThis.fetch = async () => json({ generations: [] });
  await h.recoverBackgroundGenerations();
  assert.ok(h.state().jobs['flow:node']);
  globalThis.fetch = async () => json({ generations: [], removedJobIds: ['flow:node'] });
  await h.recoverBackgroundGenerations();
  assert.equal(h.state().jobs['flow:node'], undefined);
});
test('recovery failure leaves jobs intact and newly unsaved open nodes are protected', async () => {
  const h = harness(null);
  h.flowState().setCurrentFlow({ id: 'flow', flow_data: { nodes: [], edges: [] } });
  h.flowState().setNodes([{ id: 'node', data: {} }]);
  h.state().startJob(job());
  globalThis.fetch = async () => json({ generations: [], removedJobIds: ['flow:node'] });
  await h.recoverBackgroundGenerations();
  assert.ok(h.state().jobs['flow:node']);
  globalThis.fetch = async () => json({ error: 'DB unavailable' }, 500);
  await h.recoverBackgroundGenerations();
  assert.ok(h.state().jobs['flow:node']);
});
for (const mode of ['removeNode', 'onNodesChange', 'setNodes']) {
  test(`${mode} immediately clears a deleted node's banner, including the last node`, () => {
    const h = harness();
    h.flowState().setCurrentFlow({ id: 'flow', flow_data: { nodes: [{ id: 'node', data: {} }], edges: [] } });
    if (mode === 'removeNode') h.flowState().removeNode('node');
    if (mode === 'onNodesChange') h.flowState().onNodesChange([{ id: 'node', type: 'remove' }]);
    if (mode === 'setNodes') h.flowState().setNodes([]);
    assert.equal(h.state().jobs['flow:node'], undefined);
  });
}
test('navigation away does not delete active jobs', () => {
  const h = harness(); h.flowState().setCurrentFlow(null);
  assert.ok(h.state().jobs['flow:node']);
});
test('recovery cannot resurrect a node deleted locally before autosave', async () => {
  const h = harness(null);
  h.flowState().setCurrentFlow({ id: 'flow', flow_data: { nodes: [], edges: [] } });
  globalThis.fetch = async () => json({ generations: [recovered()] });
  await h.recoverBackgroundGenerations();
  assert.deepEqual(h.state().jobs, {});
});
test('recovery preserves terminal requests and saving jobs', async () => {
  const h = harness(job({ requests: [{ ...job().requests[0], status: 'completed' }], slots: ['url'] }));
  globalThis.fetch = async (url, options) => options?.method === 'PATCH'
    ? json({ error: 'Temporary save failure' }, 500) : json({ generations: [recovered()] });
  await h.recoverBackgroundGenerations();
  assert.equal(h.state().jobs['flow:node'].requests[0].status, 'completed');
  h.state().patchJob('flow:node', { phase: 'saving' });
  await h.recoverBackgroundGenerations();
  assert.equal(h.state().jobs['flow:node'].phase, 'saving');
});
test('recovery restores completed slots in a partial image batch', async () => {
  const h = harness(null);
  globalThis.fetch = async () => json({ generations: [recovered({ nodeType: 'imageGenNode', slotIndex: 1, mediaType: 'image',
    nodeData: { numImages: 2, generationSlots: ['https://example.com/first.png', null], pendingRequests: [{ requestId: 'request' }] } })] });
  await h.recoverBackgroundGenerations();
  assert.deepEqual(h.state().jobs['flow:node'].slots, ['https://example.com/first.png', null]);
  globalThis.fetch = async (url, options) => options?.method === 'PATCH' ? json({}) : json({ status: 'completed', mediaUrls: ['https://example.com/second.png'] });
  await h.progressBackgroundGenerations();
  assert.equal(h.state().jobs['flow:node'], undefined);
});
test('late poll for deleted/replaced job cannot mutate the replacement', async () => {
  const h = harness(); let resolve;
  globalThis.fetch = () => new Promise(r => { resolve = r; });
  const polling = h.progressBackgroundGenerations();
  h.state().startJob(job({ startedAt: Date.now(), requests: [{ ...job().requests[0], requestId: 'new' }] }));
  resolve(json({ status: 'completed', mediaUrls: ['old-result'] }));
  await polling;
  assert.deepEqual(h.state().jobs['flow:node'].slots, [null]);
});
test('live slow submission is not orphaned by recovery or progress', async () => {
  const h = harness(null); let resolveSubmission;
  globalThis.fetch = (url) => {
    if (url === '/api/fal/generate') return new Promise(resolve => { resolveSubmission = resolve; });
    if (url === '/api/generations/pending') return Promise.resolve(json({ generations: [recovered()] }));
    return Promise.resolve(json({ status: 'pending' }));
  };
  const submitting = h.startTrackedVideoGeneration({ flowId: 'flow', flowTitle: 'Flow', nodeId: 'node', data: {}, endpoint: 'fal-ai/video', payload: {} });
  const realNow = Date.now;
  Date.now = () => realNow() + 20 * 60 * 1000;
  try {
    await h.recoverBackgroundGenerations();
    await h.progressBackgroundGenerations();
    assert.equal(h.state().jobs['flow:node'].submissionsComplete, false);
  } finally { Date.now = realNow; }
  resolveSubmission(json({ requestId: 'request', endpoint: 'fal-ai/video' }));
  await submitting;
  assert.equal(h.state().jobs['flow:node'].submissionsComplete, true);
});

// Exercise the actual route handlers with a small query adapter. No credentials
// or paid model invocations are needed to cover provider and database failures.
function database(tables, { failTable, failUpdates = false, beforeUpdate } = {}) {
  return { auth: { getUser: async () => ({ data: { user: { id: 'user' } } }) }, from(table) {
    let filters = [], update, range, single = false; const orders = [];
    const q = {
      select() { return q; },
      eq(key, value) { filters.push(row => key === 'parameters' ? JSON.stringify(row[key]) === value
        : key === 'parameters->>provider' ? row.parameters?.provider === value : row[key] === value); return q; },
      is(key, value) { filters.push(row => row[key] === value); return q; },
      not(key, op, value) { filters.push(row => row[key] !== value && row[key] !== undefined); return q; },
      in(key, values) { filters.push(row => values.includes(key === 'parameters->>generationRunId' ? row.parameters?.generationRunId : row[key])); return q; },
      contains(key) {
        filters.push(row => row[key]?.nodes?.some(node => node.data?.status === 'processing'));
        return q;
      },
      order(key) { orders.push(key); return q; },
      range(a, b) { range = [a, b]; return q; },
      maybeSingle() { single = true; return q; },
      single() { single = true; return q; },
      update(values) { update = values; return q; },
      then(resolve, reject) { return Promise.resolve().then(() => {
        if (update) beforeUpdate?.(table, update);
        if (table === failTable || (update && failUpdates)) return { data: null, error: { message: 'Database unavailable' } };
        let rows = (tables[table] ?? []).filter(row => filters.every(f => f(row)));
        if (update) rows.forEach(row => Object.assign(row, update));
        rows.sort((a, b) => { for (const key of orders) { const cmp = String(a[key]).localeCompare(String(b[key])); if (cmp) return cmp; } return 0; });
        rows = range ? rows.slice(range[0], range[1] + 1) : rows.slice(0, 1000);
        return { data: single ? rows[0] ?? null : rows, error: null };
      }).then(resolve, reject); },
    };
    return q;
  } };
}
const next = { NextResponse: { json: (body, options) => json(body, options?.status ?? 200) } };
const falErrors = load('src/lib/falErrors.ts');
const recoveryPolicy = load('src/lib/generationRecoveryPolicy.ts');
const falRecovery = load('src/lib/falRecovery.ts', {
  '@/lib/flowClients': load('src/lib/flowClients.ts'), '@/lib/generationRecoveryPolicy': recoveryPolicy,
});
const { ApiError } = require('@fal-ai/client');
function statusRoute(db, providerStatus, providerResult) {
  const failures = load('src/lib/generationFailures.ts', { 'next/server': next });
  return load('src/app/api/fal/status/[requestId]/route.ts', {
    'next/server': next, '@/lib/supabase/server': { createClient: async () => db },
    '@fal-ai/client': { ApiError, fal: { config() {}, queue: { status: async () => {
      if (providerStatus instanceof Error) throw providerStatus;
      return providerStatus;
    } } } },
    '@/lib/gcs': { isGcsRef: () => false }, '@/lib/mediaDerivatives': {},
    '@/lib/falErrors': falErrors, '@/lib/generationFailures': failures,
    '@/lib/falRecovery': falRecovery,
    '@/lib/falResult': { fetchFalQueueResult: async () => {
      if (providerResult instanceof Error) throw providerResult;
      return providerResult;
    } },
  });
}
const request = { nextUrl: new URL('https://example.com/api/fal/status/request?endpoint=fal-ai/video') };
const params = { params: Promise.resolve({ requestId: 'request' }) };
function row(overrides = {}) {
  return { id: 'gen', user_id: 'user', fal_request_id: 'request', status: 'processing',
    created_at: new Date(daysAgo).toISOString(), parameters: { endpoint: 'fal-ai/video' }, ...overrides };
}
test('status never guesses a provider endpoint and can still return completed videos without one', async () => {
  const withoutEndpoint = { nextUrl: new URL('https://example.com/api/fal/status/request') };
  const generation = row({ parameters: {} });
  const route = statusRoute(database({ generations: [generation] }), new Error('Unexpected provider poll'));
  const missing = await route.GET(withoutEndpoint, params);
  assert.equal(missing.status, 400);
  assert.match((await missing.json()).error, /endpoint/);
  assert.equal(generation.status, 'processing');
  Object.assign(generation, { status: 'completed', media_url: 'https://example.com/result.mp4' });
  const completed = await route.GET(withoutEndpoint, params);
  assert.deepEqual((await completed.json()).mediaUrls, [generation.media_url]);
});
for (const status of ['IN_QUEUE', 'IN_PROGRESS']) {
  test(`status endpoint keeps ${status} pending after days`, async () => {
    const db = database({ generations: [row()] });
    const response = await statusRoute(db, { status }).GET(request, params);
    assert.equal((await response.json()).status, 'pending');
  });
}
for (const status of [401, 403, 408, 429, 500, 502, 503, 504]) {
  test(`status-service HTTP ${status} remains retryable`, async () => {
    const generation = row();
    const response = await statusRoute(database({ generations: [generation] }), new ApiError({ status, message: 'Unavailable', body: { detail: 'Unavailable' } })).GET(request, params);
    assert.equal(response.status, 500);
    assert.equal((await response.json()).status, 'error');
    assert.equal(generation.status, 'processing');
  });
}
for (const status of [404, 410]) {
  test(`confirmed missing/expired request HTTP ${status} persists failure without an age cutoff on active jobs`, async () => {
    const generation = row();
    const response = await statusRoute(database({ generations: [generation] }), new ApiError({ status, message: 'Missing' })).GET(request, params);
    assert.equal((await response.json()).status, 'failed');
    assert.equal(generation.status, 'failed');
  });
}
test('new request missing from fal has a visibility grace period', async () => {
  const generation = row({ created_at: new Date().toISOString() });
  const response = await statusRoute(database({ generations: [generation] }), new ApiError({ status: 404, message: 'Missing' })).GET(request, params);
  assert.equal(response.status, 500);
  assert.equal(generation.status, 'processing');
});
for (const providerStatus of [{ status: 'COMPLETED', error: 'Inference timeout', error_type: 'timeout' }, { status: 'CANCELLED' }, { status: 'FAILED' }]) {
  test(`provider ${JSON.stringify(providerStatus)} persists terminal failure`, async () => {
    const generation = row();
    const response = await statusRoute(database({ generations: [generation] }), providerStatus).GET(request, params);
    assert.equal((await response.json()).status, 'failed');
    assert.equal(generation.status, 'failed');
  });
}
for (const status of ['completed', 'failed']) {
  test(`saved ${status} is authoritative even if fal is unavailable`, async () => {
    const response = await statusRoute(database({ generations: [row({ status, media_url: 'https://example.com/result.mp4' })] }), new Error('Must not call fal')).GET(request, params);
    assert.equal((await response.json()).status, status);
  });
}
test('failure persistence errors do not report success', async () => {
  const { failGeneration } = load('src/lib/generationFailures.ts', { 'next/server': next });
  await assert.rejects(() => failGeneration(database({ generations: [row()] }, { failUpdates: true }), 'user', 'request', 'Failed'), /Could not persist/);
});
test('explicit fal timeout is terminal; auth errors and generic gateway timeouts are retryable', () => {
  assert.equal(falErrors.isTerminalFalError(new ApiError({ status: 504, timeoutType: 'user', message: 'Timed out' })), true);
  for (const status of [401, 403, 429, 503, 504]) {
    assert.equal(falErrors.isTerminalFalError(new ApiError({ status, message: 'Unavailable', body: { detail: 'Unavailable' } })), false);
  }
});
function pendingRoute(db) {
  return load('src/app/api/generations/pending/route.ts', {
    '@/lib/flowClients': load('src/lib/flowClients.ts'),
    'next/server': next, '@/lib/supabase/server': { createClient: async () => db, createAdminClient: () => db }, '@/lib/api/models': { FAL_MODELS: {} },
    '@/lib/flowMedia': { signFlowMedia: async value => value },
    '@/lib/generationReconciliation': load('src/lib/generationReconciliation.ts'),
  });
}
test('object edit requests never enter ordinary image-batch recovery', async () => {
  const flow = { id: 'flow', title: 'Flow', user_id: 'user', flow_data: { nodes: [{
    id: 'node', type: 'imageGenNode', data: { status: 'processing',
      pendingRequests: [{ requestId: 'image-edit-request', endpoint: 'google/nano-banana-3/edit' }],
    },
  }] } };
  const generation = row({ source_type: 'canvas', source_id: 'flow', node_id: 'node',
    fal_request_id: 'image-edit-request', model: 'nano-banana-3', media_type: 'image',
    parameters: { operation: 'image-edit', endpoint: 'google/nano-banana-3/edit' },
  });
  const response = await pendingRoute(database({ flows: [flow], generations: [generation] })).GET();
  assert.equal(response.status, 200);
  assert.deepEqual((await response.json()).generations, []);
});
test('recovery API includes multi-day jobs, saved terminal results and pages beyond 500; excludes deleted/finished/other-user nodes', async () => {
  const flows = [], generations = [];
  for (let i = 0; i < 501; i++) {
    flows.push({ id: `flow-${i}`, title: 'Flow', user_id: 'user', flow_data: { nodes: [{ id: 'node', type: 'videoGenNode', data: { status: 'processing', pendingRequestId: `req-${i}`, pendingEndpoint: 'fal-ai/video' } }] } });
    generations.push(row({ id: `gen-${i}`, source_type: 'canvas', source_id: `flow-${i}`, node_id: 'node', media_type: 'video', fal_request_id: `req-${i}`, model: 'model' }));
  }
  generations[0].status = 'completed';
  generations[1].status = 'failed';
  flows[2].flow_data.nodes = [];
  flows[3].flow_data.nodes[0].data = { status: 'completed' };
  flows[4].user_id = 'another-user'; generations[4].user_id = 'another-user';
  const response = await pendingRoute(database({ flows, generations })).POST({ json: async () => ({ jobs: [{ id: 'deleted', flowId: 'flow-2', nodeId: 'node' }, { id: 'active', flowId: 'flow-500', nodeId: 'node' }, { id: 'deleted-flow', flowId: 'gone', nodeId: 'node' }] }) });
  const result = await response.json();
  assert.equal(result.generations.length, 498);
  for (const id of ['req-0', 'req-1', 'req-500']) assert.ok(result.generations.some(g => g.requestId === id));
  assert.deepEqual(result.removedJobIds, ['deleted', 'deleted-flow']);
});
test('database lookup failure cannot claim nodes were removed', async () => {
  const response = await pendingRoute(database({}, { failTable: 'flows' })).POST({ json: async () => ({ jobs: [{ id: 'job', flowId: 'flow', nodeId: 'node' }] }) });
  assert.equal(response.status, 500);
  assert.equal((await response.json()).removedJobIds, undefined);
});

test('missing local generation record does not stop a provider-confirmed running job', async () => {
  const response = await statusRoute(database({ generations: [] }), { status: 'IN_PROGRESS' }).GET(request, params);
  assert.equal((await response.json()).status, 'pending');
});

test('recovered partial batch keeps successful images in history and propagates them after another slot fails', async () => {
  const h = harness(null);
  const nodeData = { status: 'processing', numImages: 2,
    generationHistory: [['https://example.com/older.png']],
    generationSlots: ['https://example.com/success.png', null],
    pendingRequests: [{ requestId: 'request', slotIndex: 1, endpoint: 'fal-ai/image' }] };
  h.flowState().setCurrentFlow({ id: 'flow', flow_data: {
    nodes: [{ id: 'node', type: 'imageGenNode', data: nodeData }], edges: [],
  } });
  const events = [], saves = [];
  globalThis.document = { dispatchEvent: event => events.push(event) };
  globalThis.fetch = async () => json({ generations: [recovered({
    nodeType: 'imageGenNode', slotIndex: 1, mediaType: 'image', nodeData,
  })] });
  await h.recoverBackgroundGenerations();
  globalThis.fetch = async (url, options) => {
    if (options?.method === 'PATCH') { saves.push(JSON.parse(options.body)); return json({ ok: true }); }
    return json({ status: 'failed', error: 'Rejected' });
  };
  await h.progressBackgroundGenerations();
  assert.equal(h.state().jobs['flow:node'], undefined);
  assert.equal(saves[0].data.status, 'error');
  assert.deepEqual(saves[0].data.generatedImages, ['https://example.com/success.png']);
  assert.deepEqual(saves[0].data.generationHistory, [
    ['https://example.com/older.png'], ['https://example.com/success.png'],
  ]);
  assert.equal(events[0].type, 'node:image-propagate');
  assert.equal(events[0].detail.imageUrl, 'https://example.com/success.png');
});

const reconciliation = load('src/lib/generationReconciliation.ts');
const oldPending = { status: 'processing', pendingRequestId: 'request', pendingEndpoint: 'fal-ai/video' };
const finished = { status: 'completed', videoUrl: 'gcs:result.mp4', resolvedRequestIds: ['request'] };
function flowRecord(data = oldPending) {
  return { id: 'flow', user_id: 'user', title: 'Vans', lifecycle_state: 'active', updated_at: '2026-01-01T00:00:00Z',
    flow_data: { nodes: [{ id: 'node', type: 'videoGenNode', position: { x: 0, y: 0 }, data }], edges: [] } };
}
function saveRoutes(db) {
  const dependencies = { 'next/server': next,
    '@/lib/supabase/server': { createClient: async () => db, createAdminClient: () => db },
    '@/lib/flowMedia': { signFlowMedia: async value => value },
    '@/lib/generationReconciliation': reconciliation,
    '@/lib/utils/flowPersistence': load('src/lib/utils/flowPersistence.ts'),
  };
  return {
    node: load('src/app/api/flows/[flowId]/nodes/[nodeId]/route.ts', dependencies).PATCH,
    canvas: load('src/app/api/flows/[flowId]/autosave/route.ts', dependencies).PATCH,
  };
}
const nodeParams = { params: Promise.resolve({ flowId: 'flow', nodeId: 'node' }) };
const bodyRequest = body => ({ json: async () => body });

test('historical terminal nodes with stale pending IDs never create generating cards', async () => {
  for (const status of ['completed', 'error']) {
    const flow = flowRecord({ ...oldPending, status });
    const generation = row({ source_type: 'canvas', source_id: 'flow', node_id: 'node', media_type: 'video', model: 'model' });
    const db = database({ flows: [flow], generations: [generation] });
    const response = await pendingRoute(db).POST(bodyRequest({ jobs: [{ id: 'flow:node', flowId: 'flow', nodeId: 'node', requestIds: ['request'] }] }));
    const result = await response.json();
    assert.deepEqual(result.generations, []);
    assert.deepEqual(result.removedJobIds, ['flow:node']);
    const h = harness();
    globalThis.fetch = async () => json(result);
    await h.recoverBackgroundGenerations();
    assert.deepEqual(h.state().jobs, {});
  }
});
test('recovery never guesses an attempt from old processing rows without matching IDs', async () => {
  const flow = flowRecord({ status: 'processing' });
  const generation = row({ source_type: 'canvas', source_id: 'flow', node_id: 'node', media_type: 'video', model: 'model' });
  const result = await (await pendingRoute(database({ flows: [flow], generations: [generation] })).GET()).json();
  assert.deepEqual(result.generations, []);
});
for (const status of ['completed', 'failed']) {
  test(`saved ${status} recovers directly without polling fal or briefly showing Generating`, async () => {
    const h = harness(null), phases = [], saves = [];
    h.subscribe(state => { phases.push(...Object.values(state.jobs).map(j => j.phase)); });
    globalThis.fetch = async (url, options) => {
      if (options?.method === 'PATCH') { saves.push(JSON.parse(options.body)); return json({ ok: true }); }
      assert.equal(url, '/api/generations/pending');
      return json({ generations: [recovered({ status, mediaUrl: status === 'completed' ? 'gcs:result.mp4' : undefined, errorMessage: 'Rejected' })] });
    };
    await h.recoverBackgroundGenerations();
    assert.deepEqual(h.state().jobs, {});
    assert.equal(saves[0].data.status, status === 'completed' ? 'completed' : 'error');
    assert.ok(!phases.includes('processing'));
    assert.ok(!phases.includes('submitting'));
  });
}
test('unverified recovery stays Checking with backoff until fal confirms the request is pending', async () => {
  const h = harness(null);
  h.flowState().setCurrentFlow(flowRecord(oldPending));
  globalThis.fetch = async () => json({ generations: [recovered()] });
  await h.recoverBackgroundGenerations();
  assert.equal(h.state().jobs['flow:node'].phase, 'checking');
  assert.equal(h.flowState().nodes[0].data.status, 'processing');
  let polls = 0;
  globalThis.fetch = async () => { polls++; return json({ error: 'Unavailable' }, 503); };
  await h.progressBackgroundGenerations();
  await h.progressBackgroundGenerations();
  assert.equal(polls, 1);
  assert.equal(h.state().jobs['flow:node'].phase, 'checking');
  assert.equal(h.flowState().nodes[0].data.status, 'processing');
  h.state().patchRequest('flow:node', 'request', { nextPollAt: 0 });
  globalThis.fetch = async () => json({ status: 'pending' });
  await h.progressBackgroundGenerations();
  assert.equal(h.state().jobs['flow:node'].phase, 'processing');
  assert.equal(h.flowState().nodes[0].data.status, 'processing');
});
test('rehydration requires fresh verification even for previously confirmed running jobs', async () => {
  const h = harness(job({ requests: [{ ...job().requests[0], lastVerifiedAt: Date.now() }] }));
  const persisted = h.storage.get('canvas-flow-background-generations');
  const reopened = harness(null);
  reopened.storage.set('canvas-flow-background-generations', persisted);
  await reopened.hydrate();
  assert.equal(reopened.state().jobs['flow:node'].phase, 'checking');
  assert.equal(reopened.state().jobs['flow:node'].requests[0].lastVerifiedAt, undefined);
});
test('completion followed by stale autosave and repeated recovery cannot resurrect the generation', async () => {
  const flow = flowRecord();
  const base = structuredClone(flow.flow_data.nodes);
  const generation = row({ source_type: 'canvas', source_id: 'flow', node_id: 'node', media_type: 'video', model: 'model', status: 'completed', media_url: 'gcs:result.mp4' });
  const db = database({ flows: [flow], generations: [generation] });
  const routes = saveRoutes(db);
  const response = await routes.node(bodyRequest({ requestIds: ['request'], data: finished, unset: ['pendingRequestId', 'pendingEndpoint'] }), nodeParams);
  assert.equal(response.status, 200);
  const lateSave = await routes.canvas(bodyRequest({ baseNodes: base, flowData: { nodes: base, edges: [] } }), nodeParams);
  assert.equal(lateSave.status, 200);
  assert.equal(flow.flow_data.nodes[0].data.status, 'completed');
  assert.equal(flow.flow_data.nodes[0].data.pendingRequestId, undefined);
  for (let i = 0; i < 3; i++) {
    const result = await (await pendingRoute(db).GET()).json();
    assert.deepEqual(result.generations, []);
  }
});
test('a newer run wins over delayed completion and older-tab autosave, preserving editable fields', async () => {
  const base = flowRecord({ ...oldPending, generationRunId: 'old-run' }).flow_data.nodes;
  const flow = flowRecord({ status: 'processing', generationRunId: 'new-run', pendingRequestId: 'new-request' });
  const routes = saveRoutes(database({ flows: [flow] }));
  const completion = await routes.node(bodyRequest({ generationRunId: 'old-run', requestIds: ['request'], data: finished }), nodeParams);
  assert.equal((await completion.json()).superseded, true);
  const incoming = structuredClone(base); incoming[0].data.prompt = 'Keep this edit';
  const saved = await routes.canvas(bodyRequest({ baseNodes: base, flowData: { nodes: incoming, edges: [] } }), nodeParams);
  assert.equal(saved.status, 200);
  assert.equal(flow.flow_data.nodes[0].data.generationRunId, 'new-run');
  assert.equal(flow.flow_data.nodes[0].data.pendingRequestId, 'new-request');
  assert.equal(flow.flow_data.nodes[0].data.prompt, 'Keep this edit');
});
test('new attempt finishing before autosave waits for its identity, then saves without losing output', async () => {
  const prior = { ...finished, generationRunId: 'old-run' };
  const flow = flowRecord(prior), db = database({ flows: [flow] }), routes = saveRoutes(db);
  const finalBody = { generationRunId: 'new-run', previousIdentity: 'old-run', requestIds: ['new-request'],
    data: { ...finished, generationRunId: 'new-run', videoUrl: 'gcs:new.mp4', resolvedRequestIds: ['new-request'] }, unset: ['pendingRequestId'] };
  const waiting = await routes.node(bodyRequest(finalBody), nodeParams);
  assert.equal(waiting.status, 409);
  const incoming = flowRecord({ status: 'processing', generationRunId: 'new-run', pendingRequestId: 'new-request' }).flow_data;
  const saved = await routes.canvas(bodyRequest({ baseNodes: flow.flow_data.nodes, flowData: incoming }), nodeParams);
  assert.equal(saved.status, 200);
  assert.equal((await routes.node(bodyRequest(finalBody), nodeParams)).status, 200);
  assert.equal(flow.flow_data.nodes[0].data.videoUrl, 'gcs:new.mp4');
});
test('stale autosave does not recreate a node deleted in another tab', async () => {
  const base = flowRecord().flow_data.nodes;
  const flow = flowRecord(); flow.flow_data.nodes = [];
  const routes = saveRoutes(database({ flows: [flow] }));
  assert.equal((await routes.canvas(bodyRequest({ baseNodes: base, flowData: { nodes: base, edges: [] } }), nodeParams)).status, 200);
  assert.deepEqual(flow.flow_data.nodes, []);
});
test('canvas autosave and node completion enforce ownership', async () => {
  const flow = flowRecord(); flow.user_id = 'someone-else';
  const routes = saveRoutes(database({ flows: [flow] }));
  assert.equal((await routes.canvas(bodyRequest({ baseNodes: [], flowData: { nodes: [], edges: [] } }), nodeParams)).status, 403);
  assert.equal((await routes.node(bodyRequest({ data: finished }), nodeParams)).status, 403);
});

test('an outdated recovery response cannot reopen a terminal node in the current canvas', async () => {
  const h = harness(null);
  h.flowState().setCurrentFlow(flowRecord(finished));
  globalThis.fetch = async () => json({ generations: [recovered()] });
  await h.recoverBackgroundGenerations();
  assert.deepEqual(h.state().jobs, {});
  assert.equal(h.flowState().nodes[0].data.status, 'completed');
});

test('autosave retries a concurrent completion and keeps its terminal state', async () => {
  const flow = flowRecord(), base = structuredClone(flow.flow_data.nodes);
  let writes = 0;
  const db = database({ flows: [flow] }, { beforeUpdate(table) {
    if (table !== 'flows' || ++writes !== 1) return;
    flow.flow_data = flowRecord(finished).flow_data;
    flow.updated_at = '2026-01-02T00:00:00Z';
  } });
  const response = await saveRoutes(db).canvas(bodyRequest({ baseNodes: base, flowData: { nodes: base, edges: [] } }), nodeParams);
  assert.equal(response.status, 200);
  assert.equal(writes, 2);
  assert.equal(flow.flow_data.nodes[0].data.status, 'completed');
  assert.equal(flow.flow_data.nodes[0].data.pendingRequestId, undefined);
});
test('a deletion during completion wins the optimistic retry without recreating the node', async () => {
  const flow = flowRecord(); let writes = 0;
  const db = database({ flows: [flow] }, { beforeUpdate(table) {
    if (table !== 'flows' || ++writes !== 1) return;
    flow.flow_data.nodes = []; flow.updated_at = '2026-01-02T00:00:00Z';
  } });
  const response = await saveRoutes(db).node(bodyRequest({ requestIds: ['request'], data: finished }), nodeParams);
  assert.equal(response.status, 404);
  assert.deepEqual(flow.flow_data.nodes, []);
});
test('background polling is bounded and does not starve later requests', async () => {
  const h = harness(null), seen = [], pending = [];
  for (let i = 0; i < 8; i++) h.state().startJob(job({ id: `flow:node-${i}`, nodeId: `node-${i}`,
    requests: [{ ...job().requests[0], requestId: `req-${i}` }] }));
  globalThis.fetch = url => { seen.push(url); return new Promise(resolve => pending.push(resolve)); };
  const first = h.progressBackgroundGenerations();
  assert.equal(seen.length, 4);
  await h.progressBackgroundGenerations();
  assert.equal(seen.length, 4);
  pending.splice(0).forEach(resolve => resolve(json({ status: 'pending' })));
  await first;
  const second = h.progressBackgroundGenerations();
  assert.equal(seen.length, 8);
  assert.equal(new Set(seen).size, 8);
  pending.splice(0).forEach(resolve => resolve(json({ status: 'pending' })));
  await second;
});
test('sidebar groups uncertain historical jobs separately from confirmed generating jobs', () => {
  const React = require('react');
  const state = { jobs: {} };
  for (let i = 0; i < 4; i++) state.jobs[`flow:${i}`] = job({ id: `flow:${i}`, phase: 'checking', flowTitle: 'Vans' });
  const { Sidebar } = load('src/components/layout/Sidebar.tsx', {
    'next/navigation': { usePathname: () => '/dashboard/canvas-flow' },
    'next/link': { __esModule: true, default: ({ children, href, ...props }) => React.createElement('a', { ...props, href: typeof href === 'string' ? href : href.pathname }, children) },
    'next/image': { __esModule: true, default: () => null },
    '@/lib/utils/cn': { cn: (...values) => values.filter(v => typeof v === 'string').join(' ') },
    '@/lib/supabase/client': {},
    '@/lib/stores/generationStore': { useGenerationStore: selector => selector(state) },
    '@/lib/generationRecoveryPolicy': recoveryPolicy,
    '@/components/canvas/nodes/TypedHandle': { PORT_COLORS: { video: 'purple' } },
  });
  const { renderToStaticMarkup } = require('react-dom/server');
  const render = () => renderToStaticMarkup(React.createElement(Sidebar));
  assert.equal((render().match(/Generating asset/g) ?? []).length, 0);
  assert.equal((render().match(/Checking status \(/g) ?? []).length, 1);
  state.jobs.active = job({ id: 'active', phase: 'processing' });
  assert.equal((render().match(/Generating asset/g) ?? []).length, 1);
  for (const entry of Object.values(state.jobs)) entry.startedAt = Date.now() - 40 * 24 * 60 * 60 * 1000;
  assert.equal((render().match(/Checking status \(/g) ?? []).length, 0);
  assert.equal((render().match(/Generating asset/g) ?? []).length, 1, 'confirmed live jobs remain visible even after a month');
});
test('unknown provider statuses remain unverified rather than being reported as pending', async () => {
  const response = await statusRoute(database({ generations: [row()] }), { status: 'UNKNOWN' }).GET(request, params);
  assert.equal(response.status, 503);
  assert.equal((await response.json()).status, 'error');
});

test('unrelated media input uploads are not blocked by generation reconciliation', () => {
  const base = [{ id: 'media', type: 'mediaInputNode', data: { status: 'completed', videoUrl: 'old.mp4' } }];
  const incoming = [{ ...base[0], data: { status: 'processing', videoUrl: 'new.mp4' } }];
  assert.deepEqual(reconciliation.mergeGenerationNodes(incoming, base, base), incoming);
});
test('a persisted new attempt can resume over its old completed node after verification', async () => {
  const h = harness(job({ runId: 'new-run', previousIdentity: 'old-run', phase: 'checking' }));
  h.flowState().setCurrentFlow(flowRecord({ ...finished, generationRunId: 'old-run' }));
  globalThis.fetch = async () => json({ status: 'pending' });
  await h.progressBackgroundGenerations();
  assert.equal(h.flowState().nodes[0].data.generationRunId, 'new-run');
  assert.equal(h.flowState().nodes[0].data.status, 'processing');
  assert.equal(h.state().jobs['flow:node'].phase, 'processing');
});
test('an exact unsaved attempt is recovered even when its callback and node autosave were lost', async () => {
  const flow = flowRecord({ ...finished, generationRunId: 'old-run' });
  const generation = row({ status: 'completed', media_url: 'gcs:new.mp4', source_type: 'canvas', source_id: 'flow',
    node_id: 'node', model: 'model', media_type: 'video', parameters: { endpoint: 'fal-ai/video', generationRunId: 'new-run' } });
  const result = await (await pendingRoute(database({ flows: [flow], generations: [generation] })).POST(bodyRequest({ jobs: [
    { id: 'flow:node', flowId: 'flow', nodeId: 'node', runId: 'new-run', previousIdentity: 'old-run', requestIds: [] },
  ] }))).json();
  assert.deepEqual(result.removedJobIds, []);
  assert.equal(result.generations.length, 1);
  assert.equal(result.generations[0].status, 'completed');
  assert.equal(result.generations[0].runId, 'new-run');
});

const { registerGenerationAttempt } = load('src/lib/generationAttempt.ts', {
  '@/lib/flowMedia': { signFlowMedia: async value => value },
    '@/lib/generationReconciliation': reconciliation,
});
test('registration reserves a run durably and is idempotent across image batch slots', async () => {
  const flow = flowRecord({ ...finished, generationRunId: 'old-run' });
  const db = database({ flows: [flow] });
  const input = { sourceType: 'canvas', sourceId: 'flow', nodeId: 'node', generationRunId: 'new-run', previousIdentity: 'old-run' };
  await registerGenerationAttempt(db, 'user', input);
  const version = flow.updated_at;
  assert.equal(flow.flow_data.nodes[0].data.generationRunId, 'new-run');
  assert.equal(flow.flow_data.nodes[0].data.status, 'processing');
  assert.equal(flow.flow_data.nodes[0].data.resolvedRequestIds, undefined);
  await registerGenerationAttempt(db, 'user', input);
  assert.equal(flow.updated_at, version);
});
test('registration rejects a stale competing attempt and an inaccessible flow before paid submission', async () => {
  const flow = flowRecord({ status: 'processing', generationRunId: 'first-run' });
  const input = { sourceType: 'canvas', sourceId: 'flow', nodeId: 'node', generationRunId: 'second-run', previousIdentity: 'old-run' };
  await assert.rejects(() => registerGenerationAttempt(database({ flows: [flow] }), 'user', input), /another tab/);
  await assert.rejects(() => registerGenerationAttempt(database({ flows: [flow] }), 'another-user', input), /Could not load/);
  assert.equal(flow.flow_data.nodes[0].data.generationRunId, 'first-run');
});
test('registration never recreates a deleted node', async () => {
  const flow = flowRecord(); flow.flow_data.nodes = [];
  await assert.rejects(() => registerGenerationAttempt(database({ flows: [flow] }), 'user', {
    sourceType: 'canvas', sourceId: 'flow', nodeId: 'node', generationRunId: 'new-run', previousIdentity: '',
  }), /removed or has not been saved/);
  assert.deepEqual(flow.flow_data.nodes, []);
});

test('registration resets old failed image slots and preserves the exact submitted batch size', async () => {
  const flow = flowRecord({ status: 'error', generationRunId: 'old', numImages: 4,
    generationSlots: ['old.png', null], generatedImages: ['old.png'], generationErrors: [null, { message: 'Old failure' }] });
  flow.flow_data.nodes[0].type = 'imageGenNode';
  await registerGenerationAttempt(database({ flows: [flow] }), 'user', {
    sourceType: 'canvas', sourceId: 'flow', nodeId: 'node', generationRunId: 'new', previousIdentity: 'old', generationSlotCount: 2,
  });
  assert.deepEqual(flow.flow_data.nodes[0].data.generationSlots, [null, null]);
  assert.deepEqual(flow.flow_data.nodes[0].data.generatedImages, []);
  assert.equal(flow.flow_data.nodes[0].data.generationErrors, undefined);
});
test('the complete exact batch is recovered even when no callbacks reached the browser', async () => {
  const flow = flowRecord({ status: 'processing', generationRunId: 'run', numImages: 2, generationSlots: [null, null] });
  flow.flow_data.nodes[0].type = 'imageGenNode';
  const generations = ['completed', 'failed'].map((status, slotIndex) => row({
    source_type: 'canvas', source_id: 'flow', node_id: 'node', model: 'model', media_type: 'image',
    fal_request_id: `request-${slotIndex}`, status, media_url: status === 'completed' ? 'gcs:good.png' : '',
    parameters: { endpoint: 'fal-ai/image', generationRunId: 'run', slotIndex },
  }));
  const result = await (await pendingRoute(database({ flows: [flow], generations })).GET()).json();
  assert.deepEqual(result.generations.map(g => g.status), ['completed', 'failed']);
  const h = harness(null); h.flowState().setCurrentFlow(flow);
  const saves = [];
  globalThis.fetch = async (url, options) => options?.method === 'PATCH'
    ? (saves.push(JSON.parse(options.body)), json({ ok: true })) : json(result);
  await h.recoverBackgroundGenerations();
  assert.deepEqual(h.state().jobs, {});
  assert.equal(saves[0].data.status, 'error');
  assert.deepEqual(saves[0].data.generatedImages, ['gcs:good.png']);
});
test('recovered media, partial slots, and upstream references receive usable signed URLs', async () => {
  const { signFlowMedia } = load('src/lib/flowMedia.ts', {
    '@/lib/gcs': { isGcsRef: value => value.startsWith('gcs:'), signGcsRef: async ref => `https://media.example/${ref.slice(4)}`,
      getSignedReadUrl: async path => `https://media.example/${path}` },
  });
  const signed = await signFlowMedia({ mediaUrl: 'gcs:result.mp4', nodeData: {
    generationSlots: ['gcs:first.png', null], inputImageUrls: ['gcs:input.png'], generationHistory: [['gcs:old.png']],
  } });
  assert.equal(signed.mediaUrl, 'https://media.example/result.mp4');
  assert.deepEqual(signed.nodeData.generationSlots, ['https://media.example/first.png', null]);
  assert.deepEqual(signed.nodeData.inputImageUrls, ['https://media.example/input.png']);
  assert.deepEqual(signed.nodeData.generationHistory, [['https://media.example/old.png']]);
});

test('a newer durable attempt clears the older tracker before its request IDs autosave', async () => {
  const flow = flowRecord({ status: 'processing', generationRunId: 'new-run' });
  const response = await pendingRoute(database({ flows: [flow], generations: [] })).POST({ json: async () => ({ jobs: [
    { id: 'flow:node', flowId: 'flow', nodeId: 'node', runId: 'old-run', previousIdentity: '', requestIds: ['old-request'] },
  ] }) });
  assert.deepEqual((await response.json()).removedJobIds, ['flow:node']);
});
test('recovery adds delayed database rows only to the same exact batch', async () => {
  const h = harness(job({ runId: 'run', nodeType: 'imageGenNode', kind: 'image-generation',
    slotCount: 2, slots: [null, null], requests: [{ ...job().requests[0], mediaType: 'image' }] }));
  const nodeData = { status: 'processing', generationRunId: 'run', numImages: 2, generationSlots: [null, null] };
  globalThis.fetch = async () => json({ generations: [0, 1].map(slotIndex => recovered({
    runId: 'run', nodeType: 'imageGenNode', mediaType: 'image', nodeData, slotIndex,
    requestId: slotIndex ? 'delayed-request' : 'request', status: 'processing',
  })) });
  await h.recoverBackgroundGenerations();
  assert.deepEqual(h.state().jobs['flow:node'].requests.map(r => r.requestId), ['request', 'delayed-request']);
  assert.deepEqual(h.state().jobs['flow:node'].failedSlots, []);
});

const monthOld = () => new Date(Date.now() - 40 * 24 * 60 * 60 * 1000).toISOString();
for (const status of [401, 403, 429, 500, 503, 504, 'UNKNOWN', 'NETWORK']) {
  test(`month-old unverified request persists a recovery error for ${status}`, async () => {
    const generation = row({ created_at: monthOld() });
    const response = await statusRoute(database({ generations: [generation] }),
      typeof status === 'number' ? new ApiError({ status, message: 'Unavailable' })
        : status === 'NETWORK' ? new Error('Network unavailable') : { status }).GET(request, params);
    assert.equal(response.status, 200);
    assert.equal((await response.json()).status, 'failed');
    assert.equal(generation.status, 'failed');
    assert.match(generation.error_message, /Recovery expired/);
    assert.ok(generation.parameters.recoveryExpiredAt);
    assert.equal(generation.parameters.endpoint, 'fal-ai/video');
  });
}
for (const status of ['IN_QUEUE', 'IN_PROGRESS']) {
  test(`month-old ${status} remains active and survives an outage after a reload`, async () => {
    const generation = row({ created_at: monthOld() });
    const db = database({ generations: [generation] });
    let response = await statusRoute(db, { status }).GET(request, params);
    assert.equal((await response.json()).status, 'pending');
    assert.equal(generation.status, 'processing');
    assert.ok(generation.parameters.falLastConfirmedActiveAt);
    response = await statusRoute(db, new Error('Temporary outage')).GET(request, params);
    assert.equal(response.status, 500);
    assert.equal(generation.status, 'processing');
    generation.parameters.falLastConfirmedActiveAt = new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString();
    response = await statusRoute(db, new Error('Still unavailable')).GET(request, params);
    assert.equal((await response.json()).status, 'failed');
  });
}
test('the 30-day limit does not expire newer requests or invalid creation dates', async () => {
  for (const created_at of [new Date(Date.now() - recoveryPolicy.GENERATION_RECOVERY_AGE_MS + 60_000).toISOString(), 'invalid']) {
    const generation = row({ created_at });
    const response = await statusRoute(database({ generations: [generation] }), new Error('Unavailable')).GET(request, params);
    assert.equal(response.status, 500);
    assert.equal(generation.status, 'processing');
  }
});
test('saved month-old results remain authoritative', async () => {
  const generation = row({ created_at: monthOld(), status: 'completed', media_url: 'https://example.com/saved.mp4' });
  const response = await statusRoute(database({ generations: [generation] }), new Error('Must not poll')).GET(request, params);
  assert.equal((await response.json()).status, 'completed');
  assert.equal(generation.status, 'completed');
});
test('requests missing from both the database and fal stop checking', async () => {
  const response = await statusRoute(database({ generations: [] }), new ApiError({ status: 404, message: 'Missing' })).GET(request, params);
  assert.equal((await response.json()).status, 'failed');
});
for (const concurrent of ['completed', 'active']) {
  test(`a concurrent ${concurrent} response wins over stale recovery expiry`, async () => {
    const generation = row({ created_at: monthOld() });
    const db = database({ generations: [generation] }, { beforeUpdate: (_table, update) => {
      if (update.status !== 'failed') return;
      if (concurrent === 'completed') {
        generation.status = 'completed'; generation.media_url = 'https://example.com/recovered.mp4';
      } else {
        generation.parameters = { ...generation.parameters, falLastConfirmedActiveAt: new Date().toISOString() };
      }
    } });
    const response = await statusRoute(db, new Error('Unavailable')).GET(request, params);
    assert.notEqual((await response.json()).status, 'failed');
    assert.equal(generation.status, concurrent === 'completed' ? 'completed' : 'processing');
  });
}
test('recovery failure is not reported as terminal unless its database update succeeds', async () => {
  const generation = row({ created_at: monthOld() });
  const response = await statusRoute(database({ generations: [generation] }, { failUpdates: true }), new Error('Unavailable')).GET(request, params);
  assert.equal(response.status, 500);
  assert.equal(generation.status, 'processing');
});
test('a month-old completed request with an unavailable result exits recovery', async () => {
  const generation = row({ created_at: monthOld() });
  const response = await statusRoute(database({ generations: [generation] }), { status: 'COMPLETED' }, new Error('Result unavailable')).GET(request, params);
  assert.equal((await response.json()).status, 'failed');
  assert.equal(generation.status, 'failed');
});
for (const mediaType of ['image', 'video']) {
  test(`month-old ${mediaType} with expired media exits recovery`, async () => {
    const generation = row({ created_at: monthOld() });
    globalThis.fetch = async () => json({}, 410);
    const response = await statusRoute(database({ generations: [generation] }), { status: 'COMPLETED' },
      { data: { image: { url: 'https://example.com/image.png' }, video: { url: 'https://example.com/video.mp4' } } })
      .GET({ nextUrl: new URL(`https://example.com/api/fal/status/request?mediaType=${mediaType}`) }, params);
    assert.equal((await response.json()).status, 'failed');
    assert.equal(generation.status, 'failed');
  });
}
test('expired recovery clears the tracker and node and stays cleared after recovery and reload', async () => {
  const generation = row({ created_at: monthOld(), source_id: 'flow', source_type: 'canvas', node_id: 'node', media_type: 'video', model: 'model' });
  const flow = flowRecord({ status: 'processing', pendingRequestId: 'request', pendingEndpoint: 'fal-ai/video' });
  const db = database({ generations: [generation], flows: [flow] });
  const h = harness(job({ startedAt: Date.parse(generation.created_at) }));
  h.flowState().setCurrentFlow(flow);
  globalThis.fetch = async (url, options) => {
    if (options?.method === 'PATCH') return saveRoutes(db).node(bodyRequest(JSON.parse(options.body)), nodeParams);
    if (url === '/api/generations/pending') return pendingRoute(db).POST(bodyRequest(JSON.parse(options.body)));
    return statusRoute(db, new Error('Unavailable')).GET(request, params);
  };
  await h.progressBackgroundGenerations();
  assert.deepEqual(h.state().jobs, {});
  assert.equal(flow.flow_data.nodes[0].data.status, 'error');
  assert.equal(flow.flow_data.nodes[0].data.pendingRequestId, undefined);
  await h.hydrate();
  await h.recoverBackgroundGenerations();
  assert.deepEqual(h.state().jobs, {});
});

for (const nodeType of ['videoGenNode', 'referenceVideoNode']) {
  for (const path of ['poll', 'recover']) {
    test(`${nodeType}: ${path} persists draft metadata alongside legacy video history`, async () => {
      const oldDraft = { generationId: 'old-draft', isDraft: true, draftId: 'old-provider-draft' };
      const videoMetadata = { generationId: 'new-draft', isDraft: true, draftId: 'provider-draft',
        draftExpiresAt: new Date(Date.now() + 86400_000).toISOString(), seed: 9,
        resolution: '480p', duration: 10, referenceVideoUrls: ['original-reference.mp4'] };
      const h = harness(job({ nodeType, videoHistory: ['legacy.mp4', 'old-draft.mp4'], videoHistoryMetadata: [null, oldDraft] }));
      const saves = [];
      globalThis.fetch = async (url, options) => {
        if (options?.method === 'PATCH') { saves.push(JSON.parse(options.body)); return json({ ok: true }); }
        if (url === '/api/generations/pending') return json({ generations: [recovered({ nodeType,
          status: 'completed', mediaUrl: 'draft.mp4', videoMetadata })] });
        return json({ status: 'completed', mediaUrls: ['draft.mp4'], videoMetadata });
      };
      if (path === 'poll') await h.progressBackgroundGenerations();
      else await h.recoverBackgroundGenerations();
      assert.deepEqual(saves[0].data.videoHistory, ['legacy.mp4', 'old-draft.mp4', 'draft.mp4']);
      assert.deepEqual(saves[0].data.videoHistoryMetadata, [null, oldDraft, videoMetadata]);
      assert.equal(saves[0].data.videoUrl, 'draft.mp4');
    });
  }
}

test('failed HD completion preserves the draft and history, and successful completion appends a linked final', async () => {
  const draftMetadata = { generationId: 'draft-gen', isDraft: true, draftId: 'provider-draft' };
  for (const failed of [true, false]) {
    const h = harness(job({ videoHistory: ['draft.mp4'], videoHistoryMetadata: [draftMetadata] }));
    const saves = [];
    globalThis.fetch = async (_url, options) => {
      if (options?.method === 'PATCH') { saves.push(JSON.parse(options.body)); return json({}); }
      return json(failed ? { status: 'failed', error: 'Completion rejected' }
        : { status: 'completed', mediaUrls: ['final.mp4'], videoMetadata: {
          generationId: 'final-gen', sourceDraftGenerationId: 'draft-gen', resolution: '1080p',
        } });
    };
    await h.progressBackgroundGenerations();
    if (failed) {
      assert.equal('videoUrl' in saves[0].data, false);
      assert.equal('videoHistory' in saves[0].data, false);
      assert.equal('videoHistoryMetadata' in saves[0].data, false);
      assert.equal(saves[0].unset.includes('videoHistoryMetadata'), false);
    } else {
      assert.deepEqual(saves[0].data.videoHistory, ['draft.mp4', 'final.mp4']);
      assert.deepEqual(saves[0].data.videoHistoryMetadata[0], draftMetadata);
      assert.equal(saves[0].data.videoHistoryMetadata[1].sourceDraftGenerationId, 'draft-gen');
    }
  }
});

test('stale autosave preserves draft metadata together with the winning video result', () => {
  const current = { generationRunId: 'new', status: 'completed', videoUrl: 'draft.mp4',
    videoHistory: ['draft.mp4'], videoHistoryMetadata: [{ generationId: 'draft-gen', draftId: 'provider-draft' }] };
  const merged = reconciliation.mergeGenerationData({ generationRunId: 'old', status: 'processing', prompt: 'Edited prompt' }, current, {});
  assert.deepEqual(merged.videoHistoryMetadata, current.videoHistoryMetadata);
  assert.deepEqual(merged.videoHistory, current.videoHistory);
  assert.equal(merged.prompt, 'Edited prompt');
});

test('Music batch preserves successful audio and per-slot failures after background completion', async () => {
  const h = harness(job({ kind: 'music-generation', nodeType: 'musicGenNode', slotCount: 2, slots: [null, null],
    requests: [{ requestId: 'good', endpoint: 'sonilo/v1.1/text-to-music', slotIndex: 0, mediaType: 'audio', status: 'pending' },
      { requestId: 'bad', endpoint: 'sonilo/v1.1/text-to-music', slotIndex: 1, mediaType: 'audio', status: 'pending' }] }));
  const saves = [];
  globalThis.fetch = async (url, options) => {
    if (options?.method === 'PATCH') { saves.push(JSON.parse(options.body)); return json({}); }
    assert.ok(url.includes('mediaType=audio'));
    return url.includes('good') ? json({ status: 'completed', mediaUrls: ['https://example.com/music.m4a'] })
      : json({ status: 'failed', error: 'Prompt rejected' });
  };
  await h.progressBackgroundGenerations();
  assert.deepEqual(saves[0].data.generatedAudios, ['https://example.com/music.m4a']);
  assert.deepEqual(saves[0].data.generationSlots, ['https://example.com/music.m4a', null]);
  assert.equal(saves[0].data.generationErrors[1].message, 'Prompt rejected');
  assert.equal(saves[0].data.videoUrl, undefined);
  assert.equal(saves[0].data.generatedImages, undefined);
  assert.equal(h.state().jobs['flow:node'], undefined);
});
test('Music recovery restores the entire batch, then saves audio history on completion', async () => {
  const h = harness(null);
  const saves = [];
  globalThis.fetch = async () => json({ generations: [recovered({ nodeType: 'musicGenNode', mediaType: 'audio', slotIndex: 1,
    nodeData: { numSounds: 2, generationSlots: ['first.mp3', null], pendingRequests: [{ requestId: 'request' }] } })] });
  await h.recoverBackgroundGenerations();
  assert.equal(h.state().jobs['flow:node'].kind, 'music-generation');
  assert.deepEqual(h.state().jobs['flow:node'].slots, ['first.mp3', null]);
  globalThis.fetch = async (url, options) => {
    if (options?.method === 'PATCH') { saves.push(JSON.parse(options.body)); return json({}); }
    return json({ status: 'completed', mediaUrls: ['second.mp3'] });
  };
  await h.progressBackgroundGenerations();
  assert.equal(h.state().jobs['flow:node'], undefined);
  assert.deepEqual(saves[0].data.generatedAudios, ['first.mp3', 'second.mp3']);
  assert.deepEqual(saves[0].data.generationHistory, [['first.mp3', 'second.mp3']]);
});

const promptTools = load('src/lib/generationPromptHistory.ts');
const promptSnapshot = text => ({ prompt: text, promptTags: [] });
function versionSelector(h, lookup = async () => assert.fail('Saved versions should not query the database')) {
  return load('src/lib/selectGenerationVersion.ts', {
    '@/lib/stores/flowStore': { useFlowStore: { getState: h.flowState } },
    '@/lib/supabase/client': { createClient: () => ({}) },
    '@/lib/canvasGeneration': { findCanvasGeneration: lookup },
  }).selectGenerationVersion;
}
function versionFlow(nodeType, extra = {}) {
  const image = nodeType === 'imageGenNode';
  return { id: 'flow', title: 'Flow', flow_data: { nodes: [{ id: 'node', type: nodeType, data: {
    status: 'completed', prompt: 'second prompt', promptTags: [],
    generationPromptHistory: [promptSnapshot('first prompt'), promptSnapshot('second prompt')],
    ...(image ? { generationHistory: [['first.png'], ['second.png']], generatedImages: ['second.png'] }
      : { videoHistory: ['first.mp4', 'second.mp4'], videoUrl: 'second.mp4' }),
    ...extra,
  } }], edges: [] } };
}

for (const nodeType of ['imageGenNode', 'videoGenNode', 'referenceVideoNode']) {
  test(`${nodeType}: selecting, editing and generating an old prompt appends a version without changing earlier prompts or assets`, async () => {
    const h = harness(null);
    h.flowState().setCurrentFlow(versionFlow(nodeType));
    const select = versionSelector(h);
    const data = () => h.flowState().nodes[0].data;
    let editor;
    await select('node', 0, signal(), value => { editor = value; });
    assert.equal(editor, 'first prompt');
    assert.equal(data().prompt, 'first prompt');
    const tags = [{ label: 'image1', portIndex: 0, edgeId: 'original-edge' }];
    h.flowState().updateNodeData('node', { prompt: 'edited @image1', promptTags: tags });
    let resolveSubmission;
    const submissions = [], saves = [];
    globalThis.fetch = async (_url, options) => {
      if (options.method === 'PATCH') { saves.push(JSON.parse(options.body)); return json({ ok: true }); }
      submissions.push(JSON.parse(options.body));
      return new Promise(resolve => { resolveSubmission = resolve; });
    };
    const image = nodeType === 'imageGenNode';
    const input = { flowId: 'flow', flowTitle: 'Flow', nodeId: 'node', nodeType,
      data: data(), endpoint: '/generate', payload: { prompt: 'compiled reference' }, slotCount: 1 };
    const running = image ? h.startTrackedImageGeneration(input) : h.startTrackedVideoGeneration(input);
    assert.deepEqual(submissions[0].promptSnapshot, { prompt: 'edited @image1', promptTags: tags });
    // Keep typing while the provider is working: it must not change the saved snapshot.
    h.flowState().updateNodeData('node', { prompt: 'unsent draft', promptTags: [] });
    tags[0].edgeId = 'changed-after-submit';
    resolveSubmission(json({ mediaUrls: [image ? 'third.png' : 'third.mp4'] }));
    await running;
    const expectedSnapshot = { prompt: 'edited @image1', promptTags: [{ label: 'image1', portIndex: 0, edgeId: 'original-edge' }] };
    assert.deepEqual(data().generationPromptHistory, [promptSnapshot('first prompt'), promptSnapshot('second prompt'), expectedSnapshot]);
    assert.deepEqual(image ? data().generationHistory : data().videoHistory,
      image ? [['first.png'], ['second.png'], ['third.png']] : ['first.mp4', 'second.mp4', 'third.mp4']);
    assert.equal(data().prompt, 'unsent draft');
    assert.deepEqual(saves[0].data.generationPromptHistory, data().generationPromptHistory);
    // Simulate a saved-flow reload, then navigate in both directions.
    h.flowState().setCurrentFlow(JSON.parse(JSON.stringify({ ...h.flowState().currentFlow, flow_data: {
      nodes: h.flowState().nodes, edges: [],
    } })));
    for (const index of [0, 2, 1]) {
      await select('node', index, signal(), value => { editor = value; });
      assert.equal(editor, data().generationPromptHistory[index].prompt);
      assert.deepEqual(data().promptTags, data().generationPromptHistory[index].promptTags);
    }
  });
}
function signal() { return new AbortController().signal; }

for (const nodeType of ['imageGenNode', 'videoGenNode', 'referenceVideoNode']) {
  test(`${nodeType}: server recovery restores the submitted prompt independently of newer node text`, async () => {
    const h = harness(null);
    const image = nodeType === 'imageGenNode';
    const nodeData = versionFlow(nodeType).flow_data.nodes[0].data;
    Object.assign(nodeData, { status: 'processing', prompt: 'changed while away',
      ...(image ? { pendingRequests: [{ requestId: 'request' }] } : { pendingRequestId: 'request' }) });
    const saves = [];
    globalThis.fetch = async (_url, options) => {
      if (options?.method === 'PATCH') { saves.push(JSON.parse(options.body)); return json({ ok: true }); }
      return json({ generations: [recovered({ nodeType, nodeData, mediaType: image ? 'image' : 'video',
        status: 'completed', mediaUrl: 'recovered-output', promptSnapshot: promptSnapshot('submitted prompt') })] });
    };
    await h.recoverBackgroundGenerations();
    assert.deepEqual(saves[0].data.generationPromptHistory.map(entry => entry.prompt),
      ['first prompt', 'second prompt', 'submitted prompt']);
  });
}

test('legacy history retrieves the exact asset prompt, caches it and preserves its connected source', async () => {
  const h = harness(null);
  h.flowState().setCurrentFlow(versionFlow('videoGenNode', { generationPromptHistory: undefined, promptConnected: true }));
  let calls = 0;
  const select = versionSelector(h, async (_db, url) => {
    calls++;
    assert.equal(url, 'first.mp4');
    return { prompt: 'original submitted text' };
  });
  await select('node', 0, signal(), () => {});
  const data = h.flowState().nodes[0].data;
  assert.equal(data.prompt, 'original submitted text');
  assert.deepEqual(data.promptHistorySource, promptSnapshot('second prompt'));
  assert.equal(data.promptConnected, true);
  assert.deepEqual(data.generationPromptHistory, [promptSnapshot('original submitted text'), null]);
  await select('node', 0, signal(), () => {});
  assert.equal(calls, 1);
});

for (const change of ['edit', 'switch', 'abort', 'new-generation']) {
  test(`a delayed legacy lookup cannot replace a newer ${change}`, async () => {
    const h = harness(null);
    h.flowState().setCurrentFlow(versionFlow('imageGenNode', { generationPromptHistory: [null, promptSnapshot('second prompt')] }));
    let resolveLookup;
    const select = versionSelector(h, () => new Promise(resolve => { resolveLookup = resolve; }));
    const controller = new AbortController();
    const loading = select('node', 0, controller.signal, () => {});
    if (change === 'edit') h.flowState().updateNodeData('node', { prompt: 'typing now' });
    if (change === 'switch') await select('node', 1, signal(), () => {});
    if (change === 'abort') controller.abort();
    if (change === 'new-generation') h.flowState().updateNodeData('node', { generationRunId: 'new-run', prompt: 'new submission' });
    const promptBefore = h.flowState().nodes[0].data.prompt;
    resolveLookup({ prompt: 'slow old prompt' });
    await loading;
    assert.equal(h.flowState().nodes[0].data.prompt, promptBefore);
  });
}

test('partial image batches retain their submitted prompt through failure acknowledgement', async () => {
  const h = harness(job({ kind: 'image-generation', nodeType: 'imageGenNode', slotCount: 2,
    slots: ['success.png', null], failedSlots: [1], requests: [], imageHistory: [['old.png']],
    generationPromptHistory: [promptSnapshot('old prompt')], promptSnapshot: promptSnapshot('partial batch prompt') }));
  let saved;
  globalThis.fetch = async (_url, options) => { saved = JSON.parse(options.body).data; return json({ ok: true }); };
  await h.progressBackgroundGenerations();
  assert.deepEqual(saved.generationHistory, [['old.png'], ['success.png']]);
  const acknowledged = { ...saved, ...load('src/lib/imageGenerationResults.ts').acknowledgeImageFailure(saved) };
  assert.deepEqual(acknowledged.generationPromptHistory, [promptSnapshot('old prompt'), promptSnapshot('partial batch prompt')]);
  assert.equal(acknowledged.generationHistory.length, 2);
});

test('stale autosave preserves prompt snapshots alongside their winning assets', () => {
  const saved = { generationRunId: 'new', status: 'completed', generationHistory: [['new.png']],
    generationPromptHistory: [promptSnapshot('submitted prompt')] };
  const merged = reconciliation.mergeGenerationData({ generationRunId: 'old', status: 'processing',
    generationPromptHistory: [promptSnapshot('stale prompt')], prompt: 'current edit' }, saved, {});
  assert.deepEqual(merged.generationPromptHistory, saved.generationPromptHistory);
  assert.equal(merged.prompt, 'current edit');
});

test('generation records prefer editable snapshots over compiled text and preserve empty prompts', () => {
  assert.deepEqual(promptTools.savedGenerationPrompt({ prompt: 'compiled text', parameters: {
    promptSnapshot: { prompt: '@image1', promptTags: [{ label: 'image1', portIndex: 0 }] },
  } }), { prompt: '@image1', promptTags: [{ label: 'image1', portIndex: 0 }] });
  assert.deepEqual(promptTools.savedGenerationPrompt({ prompt: '' }), promptSnapshot(''));
  assert.equal(promptTools.savedGenerationPrompt({ prompt: null }), null);
});

function metadataRestorer(h, lookup) {
  return load('src/lib/restoreVideoHistoryMetadata.ts', {
    '@/lib/stores/flowStore': { useFlowStore: { getState: h.flowState } },
    '@/lib/supabase/client': { createClient: () => ({}) },
    '@/lib/canvasGeneration': { findCanvasGeneration: lookup },
  }).restoreVideoHistoryMetadata;
}
for (const nodeType of ['videoGenNode', 'referenceVideoNode']) {
  test(`${nodeType}: an older draft with a cached prompt but missing metadata can complete after newer drafts and reload`, async () => {
    const h = harness(null);
    const { videoGenerationMetadata } = load('src/lib/seedanceDraft.ts');
    const created_at = new Date().toISOString();
    const generation = { id: 'first-draft', created_at, prompt: 'first prompt', parameters: {
      endpoint: 'bytedance/seedance-2.5/reference-to-video', draft: true, draftId: 'first-provider-draft',
      resolution: '480p', duration: 10, aspectRatio: '16:9', referenceVideoUrls: ['original-motion.mp4'],
    } };
    const second = videoGenerationMetadata({ ...generation, id: 'second-draft', parameters: {
      ...generation.parameters, draftId: 'second-provider-draft', endpoint: 'bytedance/seedance-2.5/us/reference-to-video',
    } });
    h.flowState().setCurrentFlow(versionFlow(nodeType, { generationRunId: 'latest-draft-run',
      videoHistoryMetadata: [null, second], model: 'seedance-2-5' }));
    await versionSelector(h)('node', 0, signal(), () => {}); // Already-cached prompts do not query generation details.
    let lookups = 0;
    const restore = metadataRestorer(h, async (_db, url) => {
      lookups++;
      assert.equal(url, 'first.mp4');
      return generation;
    });
    await restore('node', 0, signal());
    await restore('node', 0, signal());
    assert.equal(lookups, 1);
    const data = () => h.flowState().nodes[0].data;
    assert.equal(data().videoHistoryMetadata[0].draftId, 'first-provider-draft');
    assert.deepEqual(data().videoHistoryMetadata[1], second);
    assert.equal(data().generationRunId, 'latest-draft-run');
    const submitted = [], saves = [];
    const completed = { generationId: 'final', sourceDraftGenerationId: generation.id, resolution: '4k' };
    globalThis.fetch = async (_url, options) => {
      const body = JSON.parse(options.body);
      if (options.method === 'PATCH') { saves.push(body); return json({ ok: true }); }
      submitted.push(body);
      return json({ mediaUrls: ['first-final.mp4'], videoMetadata: completed });
    };
    await h.startTrackedVideoGeneration({ flowId: 'flow', flowTitle: 'Flow', nodeId: 'node', nodeType, data: data(),
      endpoint: 'bytedance/seedance-2.5/draft/complete', submissionUrl: '/api/fal/draft/complete',
      promptSnapshot: data().generationPromptHistory[0],
      payload: { draftGenerationId: data().videoHistoryMetadata[0].generationId, resolution: '4k' },
    });
    assert.equal(submitted[0].previousIdentity, 'latest-draft-run');
    assert.equal(submitted[0].draftGenerationId, 'first-draft');
    assert.equal(submitted[0].resolution, '4k');
    assert.deepEqual(data().videoHistory, ['first.mp4', 'second.mp4', 'first-final.mp4']);
    assert.equal(data().videoHistoryMetadata[0].draftId, 'first-provider-draft');
    assert.equal(data().videoHistoryMetadata[1].draftId, 'second-provider-draft');
    assert.deepEqual(data().videoHistoryMetadata[2], completed);
    assert.deepEqual(data().generationPromptHistory.map(entry => entry.prompt), ['first prompt', 'second prompt', 'first prompt']);
    assert.deepEqual(saves[0].data.videoHistoryMetadata, JSON.parse(JSON.stringify(data().videoHistoryMetadata)));
    h.flowState().setCurrentFlow(JSON.parse(JSON.stringify({ ...h.flowState().currentFlow,
      flow_data: { nodes: h.flowState().nodes, edges: [] } })));
    await versionSelector(h)('node', 1, signal(), () => {});
    assert.equal(data().videoHistoryMetadata[1].draftId, 'second-provider-draft');
    assert.equal(data().videoUrl, 'second.mp4');
  });
}

for (const change of ['abort', 'switch-flow', 'remove-node', 'replace-asset', 'newer-metadata']) {
  test(`a delayed draft metadata lookup cannot overwrite a ${change}`, async () => {
    const h = harness(null);
    h.flowState().setCurrentFlow(versionFlow('videoGenNode'));
    let resolve;
    const restore = metadataRestorer(h, () => new Promise(done => { resolve = done; }));
    const controller = new AbortController();
    const pending = restore('node', 0, controller.signal);
    if (change === 'abort') controller.abort();
    if (change === 'switch-flow') h.flowState().setCurrentFlow({ ...versionFlow('videoGenNode'), id: 'other' });
    if (change === 'remove-node') h.flowState().removeNode('node');
    if (change === 'replace-asset') h.flowState().updateNodeData('node', { videoHistory: ['replacement.mp4'] });
    if (change === 'newer-metadata') h.flowState().updateNodeData('node', { videoHistoryMetadata: [{ generationId: 'newer' }, null] });
    const before = JSON.stringify(h.flowState().nodes);
    resolve({ id: 'old', prompt: 'old prompt' });
    await pending;
    assert.equal(JSON.stringify(h.flowState().nodes), before);
  });
}

const soulId = '00000000-0000-8000-a000-000000000001';
const genjutsuId = '00000000-0000-8000-a000-000000000002';
const soulEndpoint = 'higgsfield/soul-2';
const genjutsuEndpoint = 'higgsfield/genjutsu';
function mcpRow(id, overrides = {}) {
  const image = id === soulId;
  const endpoint = image ? soulEndpoint : genjutsuEndpoint;
  return row({ id, source_type: 'canvas', source_id: 'flow', node_id: 'node', media_type: image ? 'image' : 'video',
    model: image ? 'higgsfield-soul-2' : 'higgsfield-genjutsu', fal_request_id: null,
    parameters: { provider: 'higgsfield', endpoint, slotIndex: 0 }, ...overrides });
}

for (const [id, endpoint, mediaType] of [
  [soulId, soulEndpoint, 'image'], [genjutsuId, genjutsuEndpoint, 'video'],
]) {
  test(`older tabs polling ${endpoint} through Fal follow the authenticated Higgsfield route instead of failing the node`, async () => {
    const generation = mcpRow(id);
    const db = database({ generations: [generation] });
    const route = statusRoute(db, new ApiError({ status: 404, message: 'Missing' }));
    for (const hint of [endpoint, null, 'fal-ai/old-model']) {
      const nextUrl = new URL('https://example.com/api/fal/status/' + id);
      if (hint) nextUrl.searchParams.set('endpoint', hint);
      nextUrl.searchParams.set('mediaType', mediaType);
      const response = await route.GET({ nextUrl }, { params: Promise.resolve({ requestId: id }) });
      assert.equal(response.status, 307);
      assert.equal(response.headers.get('location'), '/api/higgsfield/status/' + id);
      assert.match(response.headers.get('cache-control'), /no-store/);
      assert.equal(generation.status, 'processing');
    }
  });
}

test('provider recovery respects Fal rows, scopes UUID lookups to the owner, and retries database failures', async () => {
  const ctx = { params: Promise.resolve({ requestId: soulId }) };
  const disguised = { nextUrl: new URL('https://example.com/api/fal/status/' + soulId + '?endpoint=higgsfield%2Fsoul-2') };
  const actualFal = row({ fal_request_id: soulId, status: 'completed', media_url: 'https://example.com/ok.mp4' });
  const saved = await statusRoute(database({ generations: [actualFal] }), new Error('Do not poll')).GET(disguised, ctx);
  assert.equal((await saved.json()).status, 'completed');
  for (const generation of [mcpRow(soulId, { user_id: 'other' }), row({ id: soulId })]) {
    const response = await statusRoute(database({ generations: [generation] }), { status: 'IN_PROGRESS' }).GET(request, ctx);
    assert.equal((await response.json()).status, 'pending');
  }
  const db = database({ generations: [] });
  const failed = database({}, { failTable: 'generations' });
  let queries = 0;
  const broken = { ...db, from: table => (++queries === 1 ? db : failed).from(table) };
  const retry = await statusRoute(broken, new ApiError({ status: 404, message: 'Missing' })).GET(request, ctx);
  assert.equal(retry.status, 500);
  assert.equal((await retry.json()).status, 'error');
});

test('recovery repairs a stale provider in local storage without bypassing poll backoff', async () => {
  const h = harness(job({ requests: [{ ...job().requests[0], requestId: genjutsuId, nextPollAt: 123, pollErrorCount: 2 }] }));
  globalThis.fetch = async () => json({ generations: [recovered({
    nodeData: { status: 'processing', pendingRequestId: genjutsuId, pendingEndpoint: genjutsuEndpoint },
    requestId: genjutsuId, endpoint: genjutsuEndpoint,
  })] });
  await h.recoverBackgroundGenerations();
  const [pending] = h.state().jobs['flow:node'].requests;
  assert.equal(pending.endpoint, genjutsuEndpoint);
  assert.equal(pending.nextPollAt, 123);
  assert.equal(pending.pollErrorCount, 2);
  const polls = [];
  globalThis.fetch = async url => { polls.push(url); return json({ status: 'pending' }); };
  await h.progressBackgroundGenerations();
  assert.deepEqual(polls, ['/api/higgsfield/status/' + genjutsuId]);
});

for (const [id, endpoint, type, status] of [
  [soulId, soulEndpoint, 'imageGenNode', 'completed'],
  [genjutsuId, genjutsuEndpoint, 'referenceVideoNode', 'failed'],
]) {
  test(`${endpoint} terminal results recover by generation UUID without a saved run or Fal ID`, async () => {
    const image = type === 'imageGenNode';
    const flow = flowRecord({ status: 'processing', ...(image
      ? { pendingRequests: [{ requestId: id, endpoint, slotIndex: 0 }], numImages: 1 }
      : { pendingRequestId: id, pendingEndpoint: endpoint }) });
    flow.flow_data.nodes[0].type = type;
    const generation = mcpRow(id, { status, media_url: image ? 'gcs:portrait.jpg' : '', error_message: image ? null : 'Rejected' });
    const route = pendingRoute(database({ flows: [flow], generations: [
      generation, { ...generation, user_id: 'other' }, { ...generation, source_type: 'chat' },
    ] }));
    const result = await (await route.GET()).json();
    assert.equal(result.generations.length, 1);
    assert.equal(result.generations[0].requestId, id);
    assert.equal(result.generations[0].endpoint, endpoint);
    const h = harness(null), saves = [], requests = [];
    globalThis.fetch = async (url, options) => {
      if (options.method === 'PATCH') { saves.push(JSON.parse(options.body)); return json({}); }
      requests.push(url);
      return json(result);
    };
    await h.recoverBackgroundGenerations();
    assert.deepEqual(requests, ['/api/generations/pending']);
    assert.deepEqual(saves[0].requestIds, [id]);
    assert.deepEqual(saves[0].data.resolvedRequestIds, [id]);
    assert.equal(saves[0].data.status, image ? 'completed' : 'error');
    if (image) assert.deepEqual(saves[0].data.generatedImages, ['gcs:portrait.jpg']);
    else assert.equal(saves[0].data.errorMessage, 'Rejected');
    assert.deepEqual(h.state().jobs, {});
  });
}

for (const [id, endpoint, type] of [
  [soulId, soulEndpoint, 'imageGenNode'],
  [genjutsuId, genjutsuEndpoint, 'referenceVideoNode'],
]) {
  test(`${endpoint} resumes the exact attempt, retries auth loss and respects the provider's poll interval`, async () => {
    const flow = flowRecord({ status: 'processing', generationRunId: 'run', numImages: 1 });
    flow.flow_data.nodes[0].type = type;
    const generation = mcpRow(id);
    generation.parameters.generationRunId = 'run';
    const result = await (await pendingRoute(database({ flows: [flow], generations: [generation] })).GET()).json();
    const h = harness(null), saves = [], polls = [];
    const node = () => h.state().jobs['flow:node'];
    const answers = [
      json({ status: 'failed', error: 'Reconnect your account.' }, 401),
      json({ error: 'Temporarily unavailable' }, 503),
      json({ status: 'pending', pollAfter: 17 }),
      json({ status: 'completed', mediaUrls: ['gcs:output'], videoMetadata: { generationId: id, endpoint } }),
    ];
    globalThis.fetch = async (url, options) => {
      if (url === '/api/generations/pending') return json(result);
      if (options.method === 'PATCH') { saves.push(JSON.parse(options.body)); return json({}); }
      polls.push(url);
      return answers.shift();
    };
    await h.recoverBackgroundGenerations();
    assert.equal(node().requests.length, 1);
    for (let i = 0; i < 2; i++) {
      await h.progressBackgroundGenerations();
      assert.equal(node().phase, 'checking');
      assert.equal(node().requests[0].status, 'pending');
      assert.deepEqual(node().failedSlots, []);
      assert.deepEqual(saves, []);
      h.state().patchRequest('flow:node', id, { nextPollAt: 0 });
    }
    const now = Date.now();
    await h.progressBackgroundGenerations();
    assert.equal(node().phase, 'processing');
    assert.ok(node().requests[0].nextPollAt >= now + 17_000);
    await h.recoverBackgroundGenerations();
    await h.progressBackgroundGenerations();
    assert.equal(polls.length, 3);
    h.state().patchRequest('flow:node', id, { nextPollAt: 0 });
    await h.progressBackgroundGenerations();
    assert.deepEqual(polls, Array(4).fill('/api/higgsfield/status/' + id));
    assert.equal(node(), undefined);
    assert.equal(saves[0].data.status, 'completed');
    if (type === 'imageGenNode') assert.deepEqual(saves[0].data.generatedImages, ['gcs:output']);
    else assert.equal(saves[0].data.videoHistoryMetadata[0].generationId, id);
  });
}

test('Higgsfield batch submissions delay their first poll and preserve all slots without Fal IDs', async () => {
  const h = harness(null), calls = [];
  const ids = [soulId, '00000000-0000-8000-a000-000000000003'];
  globalThis.fetch = async (url, options) => {
    calls.push(url);
    const { slotIndex } = JSON.parse(options.body);
    return json({ requests: [{ requestId: ids[slotIndex], endpoint: soulEndpoint, pollAfter: 9 }] });
  };
  const before = Date.now();
  await h.startTrackedImageGeneration({ flowId: 'flow', flowTitle: 'Flow', nodeId: 'node', data: {},
    endpoint: '/api/higgsfield/generate', slotCount: 2, payload: {} });
  const active = h.state().jobs['flow:node'];
  assert.deepEqual(calls, ['/api/higgsfield/generate', '/api/higgsfield/generate']);
  assert.deepEqual(active.requests.map(r => r.requestId), ids);
  assert.ok(active.requests.every(r => r.nextPollAt >= before + 9000));
});

test('chat uses the Higgsfield generation UUID and retains pending deadlines across unrelated store updates', async () => {
  const original = { fetch: globalThis.fetch, setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout };
  const generation = { ...mcpRow(soulId), source_type: 'chat' };
  const updates = [], gallery = [], urls = [], timers = new Map();
  const store = { generations: { [soulId]: generation }, addGeneration: item => updates.push(item) };
  const useChatStore = Object.assign(selector => selector(store), { getState: () => store });
  const deadlines = { current: new Map() };
  let cleanup, timerId = 0;
  const query = { select() { return this; }, eq() { return this; }, abortSignal() { return this; },
    single: async () => ({ data: { ...generation, status: 'completed', media_url: 'gcs:output' } }) };
  const answers = [json({ status: 'failed' }, 403), json({ status: 'pending', pollAfter: 18 }), json({ status: 'completed' })];
  try {
    globalThis.fetch = async url => { urls.push(url); return answers.shift(); };
    globalThis.setTimeout = (callback, delay) => { timers.set(++timerId, { callback, delay }); return timerId; };
    globalThis.clearTimeout = id => timers.delete(id);
    const tick = async () => {
      assert.equal(timers.size, 1);
      const [id, timer] = [...timers][0];
      timers.delete(id);
      timer.callback();
      await new Promise(resolve => setImmediate(resolve));
    };
    const { useChatGenerationPolling } = load('src/lib/useChatGenerationPolling.ts', {
      react: { useEffect: effect => { cleanup = effect(); }, useRef: () => deadlines },
      '@/lib/stores/chatStore': { useChatStore },
      '@/lib/stores/galleryStore': { useGalleryStore: { getState: () => ({ addGeneration: item => gallery.push(item) }) } },
      '@/lib/supabase/client': { createClient: () => ({ from: () => query }) },
    });
    useChatGenerationPolling();
    assert.equal([...timers.values()][0].delay, 5000);
    await tick();
    assert.equal([...timers.values()][0].delay, 30_000);
    assert.deepEqual(updates, []);
    await tick();
    assert.equal([...timers.values()][0].delay, 18_000);
    cleanup();
    useChatGenerationPolling();
    assert.ok([...timers.values()][0].delay > 16_000);
    await tick();
    assert.deepEqual(urls, Array(3).fill('/api/higgsfield/status/' + soulId));
    assert.deepEqual(gallery, updates);
    assert.equal(updates[0].status, 'completed');
    assert.equal(timers.size, 0);
  } finally {
    cleanup?.();
    Object.assign(globalThis, original);
  }
});

for (const [id, type] of [[soulId, 'imageGenNode'], [genjutsuId, 'referenceVideoNode']]) {
  test(`${type} restores an accepted Higgsfield request after losing the submission response without resubmitting`, async () => {
    const h = harness(null), calls = [];
    const generation = mcpRow(id);
    const flow = flowRecord({ status: 'processing', numImages: 1 });
    flow.flow_data.nodes[0].type = type;
    const pending = pendingRoute(database({ flows: [flow], generations: [generation] }));
    globalThis.fetch = async (url, options) => {
      calls.push(url);
      if (url === '/api/higgsfield/generate') {
        const { generationRunId } = JSON.parse(options.body);
        flow.flow_data.nodes[0].data.generationRunId = generationRunId;
        generation.parameters.generationRunId = generationRunId;
        throw new Error('Lost response');
      }
      if (url === '/api/generations/pending') return pending.POST(bodyRequest(JSON.parse(options.body)));
      return json({ status: 'pending', pollAfter: 5 });
    };
    const input = { flowId: 'flow', flowTitle: 'Flow', nodeId: 'node', data: {}, payload: {} };
    if (type === 'imageGenNode') await h.startTrackedImageGeneration({ ...input, slotCount: 1, endpoint: '/api/higgsfield/generate' });
    else await h.startTrackedVideoGeneration({ ...input, nodeType: type, endpoint: genjutsuEndpoint, submissionUrl: '/api/higgsfield/generate' });
    assert.deepEqual(calls, ['/api/higgsfield/generate', '/api/generations/pending', '/api/higgsfield/status/' + id]);
    const active = h.state().jobs['flow:node'];
    assert.deepEqual(active.failedSlots, []);
    assert.equal(active.requests[0].requestId, id);
    assert.equal(active.phase, 'processing');
  });
}
