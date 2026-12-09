import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { test } from 'node:test';
import ts from 'typescript';

const require = createRequire(import.meta.url);
function load(file, dependencies, globals = {}, cache = new Map()) {
  file = path.normalize(file);
  if (cache.has(file)) return cache.get(file).exports;
  const { outputText } = ts.transpileModule(readFileSync(new URL(`../${file}`, import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  });
  const loaded = { exports: {} }; cache.set(file, loaded);
  new Function('require', 'module', 'exports', ...Object.keys(globals), outputText)(name => {
    if (name in dependencies) return dependencies[name];
    if (name === 'server-only') return {};
    if (name.startsWith('@/')) return load(`src/${name.slice(2)}.ts`, dependencies, globals, cache);
    if (name.startsWith('.')) return load(path.join(path.dirname(file), `${name}.ts`), dependencies, globals, cache);
    return require(name);
  }, loaded, loaded.exports, ...Object.values(globals));
  return loaded.exports;
}
const storageError = code => Object.assign(new Error('Storage unavailable'), { code });
const scope = { userId: 'user', sourceId: 'flow', nodeId: 'node', imageRef: 'gcs:user/image.png' };
const analysis = label => ({ width: 100, height: 100, objects: [{ id: label, label, description: label, color: '#ffc9d9', outline: '',
  crop: { x: 20, y: 20, width: 30, height: 30 }, point: { x: 35, y: 35 } }] });
function deferred() { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; }

function harness() {
  const files = new Map(), writes = [], warnings = [];
  let serial = 0;
  const state = { now: 1_800_000_000_000, readError: undefined, completeWriteErrors: 0, loseNextLeaseResponse: false, loseNextCompleteResponse: false };
  const bucket = { file(name, options = {}) { return {
    async getMetadata() {
      if (state.readError) throw storageError(state.readError);
      const item = files.get(name); if (!item) throw storageError(404);
      return [{ generation: item.generation, size: String(item.bytes.length) }];
    },
    async download() {
      if (state.readError) throw storageError(state.readError);
      const item = files.get(name);
      if (!item || (options.generation !== undefined && String(options.generation) !== item.generation)) throw storageError(404);
      return [Buffer.from(item.bytes)];
    },
    async save(bytes, settings) {
      const item = files.get(name), record = JSON.parse(bytes.toString());
      const expected = String(settings.preconditionOpts.ifGenerationMatch);
      if (expected !== (item?.generation ?? '0')) throw storageError(412);
      if (record.status === 'complete' && state.completeWriteErrors > 0) { state.completeWriteErrors--; throw storageError(503); }
      files.set(name, { generation: String(++serial), bytes: Buffer.from(bytes) });
      writes.push({ name, record, settings });
      if (record.status === 'pending' && state.loseNextLeaseResponse) { state.loseNextLeaseResponse = false; throw storageError(503); }
      if (record.status === 'complete' && state.loseNextCompleteResponse) { state.loseNextCompleteResponse = false; throw storageError(503); }
    },
    async delete() {
      const item = files.get(name);
      if (!item) throw storageError(404);
      if (String(options.preconditionOpts.ifGenerationMatch) !== item.generation) throw storageError(412);
      files.delete(name);
    },
  }; } };
  function instance() {
    class Clock extends Date { static now() { return state.now; } }
    return load('src/lib/imageEditorAnalysisCache.ts', { '@/lib/gcs': { getGcsBucket: () => bucket }, './gcs': {} }, {
      Date: Clock,
      setTimeout: (callback, delay) => { state.now += delay; return setImmediate(callback); },
      console: { ...console, warn: (...args) => warnings.push(args) },
    });
  }
  return { state, files, writes, warnings, instance };
}

test('persists per-version analysis across instances and signed URL refreshes without another provider call', async () => {
  const h = harness(); let calls = 0;
  const create = async () => { calls++; return analysis('Bottle'); };
  const first = await h.instance().getOrCreateEditorAnalysis(scope, create);
  first.objects[0].label = 'Client mutation';
  const reopened = await h.instance().getOrCreateEditorAnalysis({ ...scope, imageRef: 'https://storage.googleapis.com/within-glide/user/image.png?X-Goog-Signature=fresh' }, create);
  assert.equal(calls, 1); assert.equal(reopened.objects[0].label, 'Bottle');
  assert.ok(h.writes.every(write => write.name.startsWith('_internal/image-editor-analysis/v1/')));
  assert.ok(h.writes.every(write => write.settings.metadata.cacheControl === 'private, no-store'));
  assert.ok(h.writes.every(write => !JSON.stringify(write.record).includes('image.png')));
  await h.instance().getOrCreateEditorAnalysis({ ...scope, imageRef: 'gcs:user/edit.png' }, create);
  await h.instance().getOrCreateEditorAnalysis({ ...scope, userId: 'different-user' }, create);
  await h.instance().getOrCreateEditorAnalysis({ ...scope, sourceId: 'different-flow' }, create);
  await h.instance().getOrCreateEditorAnalysis({ ...scope, nodeId: 'different-node' }, create);
  assert.equal(calls, 5);
});

test('coalesces local requests and independent Cloud Run workers into one paid scan', async () => {
  const h = harness(), a = h.instance(), b = h.instance(), started = deferred(), finish = deferred(); let calls = 0;
  const create = async () => { calls++; started.resolve(); await finish.promise; return analysis('Bottle'); };
  const first = a.getOrCreateEditorAnalysis(scope, create);
  await started.promise;
  const local = a.getOrCreateEditorAnalysis(scope, create);
  const remote = b.getOrCreateEditorAnalysis(scope, create);
  finish.resolve();
  const result = await Promise.all([first, local, remote]);
  assert.equal(calls, 1); assert.deepEqual(result[0], result[2]);
});

test('storage read failure never silently buys another scan', async () => {
  const h = harness(); h.state.readError = 503; let calls = 0;
  await assert.rejects(h.instance().getOrCreateEditorAnalysis(scope, async () => { calls++; return analysis('Bottle'); }), error => error.status === 503);
  assert.equal(calls, 0);
});

test('retains completed provider work through write failure and retries persistence on the next access', async () => {
  const h = harness(), a = h.instance(); h.state.completeWriteErrors = 3; let calls = 0;
  const create = async () => { calls++; return analysis('Bottle'); };
  assert.deepEqual(await a.getOrCreateEditorAnalysis(scope, create), analysis('Bottle'));
  assert.equal(h.warnings.length, 1);
  assert.deepEqual(await a.getOrCreateEditorAnalysis(scope, create), analysis('Bottle'));
  assert.deepEqual(await h.instance().getOrCreateEditorAnalysis(scope, create), analysis('Bottle'));
  assert.equal(calls, 1);
});

test('lost storage responses do not create extra paid work or lose completed data', async () => {
  const h = harness(); h.state.loseNextLeaseResponse = true; h.state.loseNextCompleteResponse = true; let calls = 0;
  const create = async () => { calls++; return analysis('Bottle'); };
  await h.instance().getOrCreateEditorAnalysis(scope, create);
  await h.instance().getOrCreateEditorAnalysis(scope, create);
  assert.equal(calls, 1);
});

test('valid empty analysis is reusable and malformed/incompatible cached data is not trusted', async () => {
  const h = harness(); let calls = 0;
  const create = async () => { calls++; return { width: 100, height: 100, objects: [] }; };
  await h.instance().getOrCreateEditorAnalysis(scope, create);
  await h.instance().getOrCreateEditorAnalysis(scope, create);
  assert.equal(calls, 1);
  for (const corruption of [record => { record.schema = 999; }, record => { record.result.width = 0; }, record => { record.result.objects = [analysis('Bottle').objects[0], analysis('Bottle').objects[0]]; }]) {
    const stored = [...h.files.values()][0], record = JSON.parse(stored.bytes.toString()); corruption(record); stored.bytes = Buffer.from(JSON.stringify(record));
    await h.instance().getOrCreateEditorAnalysis(scope, create);
  }
  assert.equal(calls, 4);
});

test('active leases time out without a second scan; expired leases recover safely', async () => {
  const h = harness(), started = deferred(), finish = deferred(); let calls = 0;
  const original = h.instance().getOrCreateEditorAnalysis(scope, async () => { calls++; started.resolve(); return finish.promise; });
  await started.promise;
  await assert.rejects(h.instance().getOrCreateEditorAnalysis(scope, async () => { calls++; return analysis('Wrong'); }), error => error.status === 409);
  assert.equal(calls, 1);
  h.state.now += 11 * 60_000;
  const recovered = await h.instance().getOrCreateEditorAnalysis(scope, async () => { calls++; return analysis('Recovered'); });
  finish.resolve(analysis('Late'));
  const late = await original;
  assert.deepEqual(late, recovered); assert.equal(calls, 2);
  assert.deepEqual(await h.instance().readEditorAnalysis(scope), recovered);
});

test('provider failure releases its own lease but cannot delete a newer result', async () => {
  const h = harness(), a = h.instance();
  await assert.rejects(a.getOrCreateEditorAnalysis(scope, async () => { throw new Error('Provider failed'); }), /Provider failed/);
  assert.equal(h.files.size, 0);
  const started = deferred(), finish = deferred();
  const failing = a.getOrCreateEditorAnalysis(scope, async () => { started.resolve(); await finish.promise; throw new Error('Late failure'); });
  await started.promise; h.state.now += 11 * 60_000;
  await h.instance().getOrCreateEditorAnalysis(scope, async () => analysis('Recovered'));
  finish.resolve(); await assert.rejects(failing, /Late failure/);
  assert.deepEqual(await h.instance().readEditorAnalysis(scope), analysis('Recovered'));
});

test('explicit refresh replaces saved analysis, coalesces concurrent refreshes and preserves old data during work', async () => {
  const h = harness(), a = h.instance(), b = h.instance(); let calls = 0;
  await a.getOrCreateEditorAnalysis(scope, async () => analysis('Old'));
  const started = deferred(), finish = deferred();
  const create = async () => { calls++; started.resolve(); await finish.promise; return analysis('New'); };
  const first = a.getOrCreateEditorAnalysis(scope, create, { refresh: true }); await started.promise;
  assert.deepEqual(await b.readEditorAnalysis(scope), analysis('Old'));
  const second = b.getOrCreateEditorAnalysis(scope, create, { refresh: true });
  finish.resolve();
  await Promise.all([first, second]);
  assert.equal(calls, 1);
  assert.deepEqual(await b.readEditorAnalysis(scope), analysis('New'));
  assert.deepEqual(await h.instance().readEditorAnalysis(scope), analysis('New'));
});

test('failed explicit refresh restores the previous successful analysis', async () => {
  const h = harness(), a = h.instance();
  await a.getOrCreateEditorAnalysis(scope, async () => analysis('Old'));
  await assert.rejects(a.getOrCreateEditorAnalysis(scope, async () => { throw new Error('Refresh failed'); }, { refresh: true }), /Refresh failed/);
  assert.deepEqual(await h.instance().readEditorAnalysis(scope), analysis('Old'));
});
