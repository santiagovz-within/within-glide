import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import ts from 'typescript';

function load(path, mocks = {}, globals = {}) {
  const source = readFileSync(new URL('../src/lib/' + path, import.meta.url), 'utf8');
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  const output = {};
  new Function('exports', 'require', ...Object.keys(globals), outputText)(
    output, key => mocks[key], ...Object.values(globals));
  return output;
}

const photos = Array.from({ length: 5 }, (_, i) => 'gcs:owner/' + i + '.jpg');
const job = { name: 'Alex', trainingId: 'saved', photoUrls: photos, createdAt: '2026-01-01T00:00:00Z',
  status: 'processing', pollAfter: 8 };
const ready = { ...job, status: 'completed', soulId: 'actor' };
const settle = () => new Promise(resolve => setImmediate(resolve));

// Only hook lifetimes, network and the browser clock are simulated. The
// production hook decides when to POST, recover by source, or poll by ID.
async function fixture({ data, sourceType = 'canvas', replies = [], enabled = true } = {}) {
  const calls = [], events = [], states = [], timers = new Map();
  const target = { id: 'image', type: 'imageGenNode', data: { model: 'higgsfield-soul-2' } };
  const flow = {
    currentFlow: { id: 'flow', gcs_only_eligible: true }, edges: [], nodes: [target],
    updateNodeData(id, patch) { assert.equal(id, target.id); Object.assign(target.data, patch); },
    consumeGcsOnlyEligibility() { flow.currentFlow.gcs_only_eligible = false; },
  };
  const props = {
    sourceType, sourceId: sourceType === 'canvas' ? 'flow' : 'session', enabled,
    nodeId: sourceType === 'canvas' ? 'trainer' : undefined,
    data: { name: ' Alex ', photoUrls: photos, status: 'idle', targetNodeId: 'image', ...data },
    updateData(patch) { props.data = { ...props.data, ...patch }; },
  };
  let cursor;
  function effect(start, deps) {
    const i = cursor++, last = states[i];
    if (last && deps.every((value, j) => value === last.deps[j])) return;
    last?.cleanup?.();
    states[i] = { cleanup: start(), deps };
  }
  const react = {
    useEffect: effect, useLayoutEffect: effect,
    useEffectEvent(fn) {
      const entry = states[cursor++] ??= {};
      entry.fn = fn;
      return (...args) => entry.fn(...args);
    },
    useState(initial) {
      const i = cursor++;
      if (!(i in states)) states[i] = initial;
      return [states[i], value => { states[i] = value; }];
    },
    useRef: current => states[cursor++] ??= { current },
  };
  async function fetch(url, options) {
    const body = options.body && JSON.parse(options.body);
    calls.push({ url, body });
    const response = replies.shift();
    if (response instanceof Error) throw response;
    if (response instanceof Response) return response;
    if (typeof response === 'function') return response(body);
    return response ? Response.json(response) : new Response(null, { status: 204 });
  }
  const { useCharacterTraining: runTrainingHook } = load('higgsfield/useCharacterTraining.ts', {
    react, '@/lib/budgetClient': { budgetFetch: fetch }, '@/lib/promptTags': load('promptTags.ts'),
    '@/lib/stores/flowStore': { useFlowStore: { getState: () => flow } },
  }, {
    window: { dispatchEvent: event => events.push([event.type, event.detail]) },
    setTimeout: (callback, ms) => { timers.set(callback, ms); return callback; },
    clearTimeout: key => timers.delete(key),
  });
  function render() { cursor = 0; return runTrainingHook(props); }
  function unmount() { states.forEach(state => state?.cleanup?.()); }
  async function tick(ms) {
    assert.equal(timers.size, 1);
    const [[fn, delay]] = timers;
    assert.equal(delay, ms);
    timers.delete(fn);
    await fn();
    return render();
  }
  render();
  await settle();
  return { render, tick, unmount, calls, target, flow, events, timers, props, replies };
}

test('a double click and lost POST reply recover by ID without resubmitting or dropping the selection', async () => {
  const f = await fixture({ replies: [null, new Error('connection lost'), Response.json({ error: 'Reconnect' }, { status: 401 }), ready] });
  const ui = f.render();
  const submit = ui.train(photos);
  await ui.train(photos);
  await submit;
  assert.equal(f.calls.length, 2);
  const id = f.props.data.trainingId;
  assert.deepEqual(f.calls[1].body, { trainingId: id, name: 'Alex', photoUrls: photos, confirmed: true,
    sourceType: 'canvas', sourceId: 'flow', nodeId: 'trainer' });
  assert.equal(f.flow.currentFlow.gcs_only_eligible, false);
  assert.match(f.render().message, /Checking/);
  const disconnected = await f.tick(5_000);
  assert.equal(disconnected.message, 'Reconnect');
  assert.equal(f.props.data.status, 'processing');
  await f.tick(20_000);
  assert.ok(f.calls.slice(2).every(call => !call.body && call.url.endsWith('?trainingId=' + id)));
  assert.equal(f.props.data.status, 'completed');
  assert.equal(f.target.data.higgsfieldSoulId, 'actor');
  assert.deepEqual(f.events, [['higgsfield:character-ready', { id: 'actor', name: 'Alex' }]]);
  assert.equal(f.timers.size, 0);
});

test('a restored canvas adopts the saved ID and leaves changed selections and new references alone', async () => {
  for (const change of ['character', 'reference', 'model', 'flow']) {
    const f = await fixture({ replies: [job, ready] });
    assert.match(f.calls[0].url, /sourceType=canvas&sourceId=flow&nodeId=trainer/);
    assert.equal(f.render().busy, true);
    if (change === 'character') f.target.data.higgsfieldSoulId = 'other';
    if (change === 'reference') f.flow.edges.push({ target: 'image', targetHandle: 'ref_0' });
    if (change === 'model') f.target.data.model = 'seedream-5';
    if (change === 'flow') f.flow.currentFlow.id = 'other';
    await f.tick(8_000);
    assert.ok(f.calls[1].url.endsWith('?trainingId=saved'));
    assert.equal(f.target.data.higgsfieldSoulId, change === 'character' ? 'other' : undefined);
    assert.equal(f.props.data.soulId, 'actor');
    assert.equal(f.events.length, 1);
  }
});

test('chat recovers a concurrent reservation, keeps failed photos editable, and does not revive a dismissed job', async () => {
  const failed = { ...job, status: 'error', error: 'Check the photos' };
  const f = await fixture({ sourceType: 'chat', replies: [null, job, failed, failed] });
  await f.render().train(photos);
  assert.equal(f.calls[1].body.nodeId, undefined);
  assert.equal(f.calls[1].body.sourceId, 'session');
  assert.equal(f.props.data.trainingId, 'saved');
  f.render();
  const ui = await f.tick(8_000);
  assert.equal(f.props.data.errorMessage, failed.error);
  ui.reset();
  f.render();
  await settle();
  assert.equal(f.props.data.status, 'idle');
  assert.deepEqual(f.props.data.photoUrls, photos);
  assert.equal(f.props.data.trainingId, undefined);
  assert.equal(f.calls.filter(call => call.body).length, 1);
});

test('disabled cards do no work and late submissions cannot affect another canvas', async () => {
  const disabled = await fixture({ enabled: false });
  await disabled.render().train(photos);
  assert.equal(disabled.calls.length, 0);
  let resolve;
  const pending = new Promise(done => { resolve = done; });
  const f = await fixture({ replies: [null, () => pending] });
  const submit = f.render().train(photos);
  f.render();
  f.unmount();
  resolve(Response.json(ready));
  await submit;
  assert.equal(f.events.length, 0);
  assert.equal(f.target.data.higgsfieldSoulId, undefined);
  assert.equal(f.timers.size, 0);
});
