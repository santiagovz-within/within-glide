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
const object = { id: 'cap', label: 'Bottle cap', description: 'White bottle cap', color: '#ffc9d9', outline: '',
  point: { x: 35, y: 35 }, crop: { x: 20, y: 20, width: 30, height: 30 } };
const mask = (label = 'cap', userId = 'user') => ({ maskRef: `gcs:${userId}/image-editor/${label}-mask.png`, width: 100, height: 100 });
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
    return load('src/lib/imageEditorMaskCache.ts', { '@/lib/gcs': { getGcsBucket: () => bucket }, './gcs': {} }, {
      Date: Clock,
      setTimeout: (callback, delay) => { state.now += delay; return setImmediate(callback); },
      console: { ...console, warn: (...args) => warnings.push(args) },
    });
  }
  return { state, files, writes, warnings, instance, saveMask(result) { files.set(result.maskRef.slice(4), { generation: String(++serial), bytes: Buffer.from('mask pixels') }); return result; } };
}

test('reopening in a new worker reuses the mask indefinitely and ignores signed URL rotation', async () => {
  const h = harness(); let calls = 0;
  const create = async () => { calls++; return h.saveMask(mask()); };
  const first = await h.instance().getOrCreateEditorMask(scope, object, create);
  first.width = 9;
  h.state.now += 30 * 24 * 60 * 60_000;
  const next = await h.instance().getOrCreateEditorMask({ ...scope, imageRef: 'https://storage.googleapis.com/within-glide/user/image.png?X-Goog-Signature=new' }, object, create);
  assert.deepEqual(next, mask()); assert.equal(calls, 1);
  assert.ok(h.writes.every(write => write.name.startsWith('_internal/image-editor-masks/v1/')));
  assert.ok(h.writes.every(write => write.settings.metadata.cacheControl === 'private, no-store'));
  assert.ok(h.writes.every(write => !JSON.stringify(write.record).includes('selectionToken')));
});

test('version, ownership, object identity, prompt and geometry changes get independent masks', async () => {
  const h = harness(); let calls = 0;
  const get = (s = scope, o = object) => h.instance().getOrCreateEditorMask(s, o, async () => { calls++; return h.saveMask(mask(String(calls), s.userId)); });
  await get();
  for (const key of ['userId', 'sourceId', 'nodeId', 'imageRef']) await get({ ...scope, [key]: key === 'imageRef' ? 'gcs:user/edited.png' : 'different' });
  await get(scope, { ...object, id: 'other' });
  await get(scope, { ...object, description: 'Changed description' });
  await get(scope, { ...object, point: { x: 36, y: 35 } });
  await get(scope, { ...object, crop: { ...object.crop, width: 31 } });
  assert.equal(calls, 9);
  await get(); assert.equal(calls, 9);
});

test('local and cross-worker concurrent requests buy only one segmentation', async () => {
  const h = harness(), a = h.instance(), b = h.instance(), started = deferred(), finish = deferred(); let calls = 0;
  const create = async () => { calls++; started.resolve(); await finish.promise; return h.saveMask(mask()); };
  const first = a.getOrCreateEditorMask(scope, object, create); await started.promise;
  const local = a.getOrCreateEditorMask(scope, object, create), remote = b.getOrCreateEditorMask(scope, object, create);
  finish.resolve();
  const results = await Promise.all([first, local, remote]);
  assert.equal(calls, 1); assert.deepEqual(results, [mask(), mask(), mask()]);
});

test('deleted mask is regenerated once, while storage outages never start paid work', async () => {
  const h = harness(); let calls = 0;
  const create = async () => { calls++; return h.saveMask(mask()); };
  await h.instance().getOrCreateEditorMask(scope, object, create);
  h.files.delete(mask().maskRef.slice(4));
  await h.instance().getOrCreateEditorMask(scope, object, create); assert.equal(calls, 2);
  h.state.readError = 503;
  await assert.rejects(h.instance().getOrCreateEditorMask(scope, object, create), error => error.status === 503);
  assert.equal(calls, 2);
});

test('completed paid masks survive index write failures and are persisted on retry', async () => {
  const h = harness(), a = h.instance(); h.state.completeWriteErrors = 3; let calls = 0;
  const create = async () => { calls++; return h.saveMask(mask()); };
  assert.deepEqual(await a.getOrCreateEditorMask(scope, object, create), mask());
  assert.equal(h.warnings.length, 1);
  await a.getOrCreateEditorMask(scope, object, create);
  await h.instance().getOrCreateEditorMask(scope, object, create);
  assert.equal(calls, 1);
});

test('ambiguous successful lease and completion writes do not repeat segmentation', async () => {
  const h = harness(); h.state.loseNextLeaseResponse = true; h.state.loseNextCompleteResponse = true; let calls = 0;
  const create = async () => { calls++; return h.saveMask(mask()); };
  await h.instance().getOrCreateEditorMask(scope, object, create);
  await h.instance().getOrCreateEditorMask(scope, object, create); assert.equal(calls, 1);
});

test('malformed records and foreign mask references cannot become selections', async () => {
  const h = harness(); let calls = 0;
  const create = async () => { calls++; return h.saveMask(mask()); };
  await h.instance().getOrCreateEditorMask(scope, object, create);
  for (const corrupt of [r => { r.schema = 999; }, r => { r.result.maskRef = 'gcs:someone-else/image-editor/cap-mask.png'; }, r => { r.result.width = 0; }]) {
    const stored = [...h.files].find(([key]) => key.startsWith('_internal/'))[1];
    const record = JSON.parse(stored.bytes); corrupt(record); stored.bytes = Buffer.from(JSON.stringify(record));
    await h.instance().getOrCreateEditorMask(scope, object, create);
  }
  assert.equal(calls, 4);
  await assert.rejects(h.instance().getOrCreateEditorMask(scope, { ...object, point: { x: NaN, y: 0 } }, create), /invalid/);
  assert.equal(calls, 4);
});

test('active leases wait without duplicate payment and expired leases recover', async () => {
  const h = harness(), started = deferred(), finish = deferred(); let calls = 0;
  const original = h.instance().getOrCreateEditorMask(scope, object, async () => { calls++; started.resolve(); return finish.promise; });
  await started.promise;
  await assert.rejects(h.instance().getOrCreateEditorMask(scope, object, async () => { calls++; return h.saveMask(mask('wrong')); }), error => error.status === 409);
  assert.equal(calls, 1); h.state.now += 11 * 60_000;
  const recovered = await h.instance().getOrCreateEditorMask(scope, object, async () => { calls++; return h.saveMask(mask('recovered')); });
  finish.resolve(h.saveMask(mask('late')));
  assert.deepEqual(await original, recovered); assert.equal(calls, 2);
});

test('provider failure releases only its own lease and preserves newer results', async () => {
  const h = harness(), started = deferred(), finish = deferred();
  await assert.rejects(h.instance().getOrCreateEditorMask(scope, object, async () => { throw new Error('Provider failed'); }), /Provider failed/);
  assert.equal(h.files.size, 0);
  const failing = h.instance().getOrCreateEditorMask(scope, object, async () => { started.resolve(); await finish.promise; throw new Error('Late failure'); });
  await started.promise; h.state.now += 11 * 60_000;
  await h.instance().getOrCreateEditorMask(scope, object, async () => h.saveMask(mask('recovered')));
  finish.resolve(); await assert.rejects(failing, /Late failure/);
  assert.deepEqual(await h.instance().getOrCreateEditorMask(scope, object, async () => { throw new Error('Unexpected provider call'); }), mask('recovered'));
});
