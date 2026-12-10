import { withBudgetStubs } from './helpers/budget-stubs.mjs';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { test } from 'node:test';
import ts from 'typescript';

const require = createRequire(import.meta.url);
function load(file, dependencies, cache = new Map()) {
  dependencies = withBudgetStubs(dependencies);
  file = path.normalize(file);
  if (cache.has(file)) return cache.get(file).exports;
  const { outputText } = ts.transpileModule(readFileSync(new URL(`../${file}`, import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  });
  const loaded = { exports: {} }; cache.set(file, loaded);
  new Function('require', 'module', 'exports', outputText)(name => {
    if (name in dependencies) return dependencies[name];
    if (name === 'server-only') return {};
    if (name.startsWith('@/')) return load(`src/${name.slice(2)}.ts`, dependencies, cache);
    if (name.startsWith('.')) return load(path.join(path.dirname(file), `${name}.ts`), dependencies, cache);
    return require(name);
  }, loaded, loaded.exports);
  return loaded.exports;
}
const userId = '11111111-1111-4111-8111-111111111111';
const sourceId = '22222222-2222-4222-8222-222222222222';
const versionId = '33333333-3333-4333-8333-333333333333';
const baseRef = `gcs:${userId}/original.png`, editedRef = `gcs:${userId}/edited.png`;
const scope = { userId, sourceId, nodeId: 'image-node', imageRef: editedRef };
const parent = { width: 900, height: 600, objects: [{ id: 'bottle-a' }, { id: 'bottle-b' }, { id: 'bottle-c' }] };
const changed = { ...parent, objects: [parent.objects[0], { id: 'new-bottle-b' }, parent.objects[2]] };
function harness({ row, dbError, maskError, cached, base = parent, regional = changed, fullObjects = [{ id: 'full-scan' }], denied = false, authenticated = true, budgetExceeded = false } = {}) {
  const calls = { full: 0, region: [], image: 0, mask: [], cache: [], reads: [], filters: [], budget: 0 };
  const saved = new Map(cached ? [[editedRef, cached]] : []);
  const lineage = row ?? { id: versionId, media_url: editedRef, parameters: { operation: 'image-edit',
    imageEditVersion: { baseImageUrl: baseRef, objectId: 'bottle-b' },
    maskComposite: { maskRef: `gcs:${userId}/image-editor/mask.png`, sourceRef: `gcs:${userId}/image-editor/source.png` } } };
  const db = { auth: { getUser: async () => ({ data: { user: authenticated ? { id: userId } : null } }) }, from() {
    const filters = []; calls.filters.push(filters);
    const query = { select() { return query; }, eq(k,v) { filters.push([k,v]); return query; },
      order() { return query; }, limit() { return query; }, async maybeSingle() { return { data: lineage, error: dbError }; } };
    return query;
  } };
  const deps = {
    '@/lib/dailyBudgetServer': {
      assertDailyBudget: async () => { calls.budget++; if (budgetExceeded) throw new Error('budget-exceeded'); },
      budgetErrorResponse: error => error.message === 'budget-exceeded' ? Response.json({ error: error.message }, { status: 402 }) : null,
    },
    'next/server': { NextResponse: { json: Response.json } },
    '@google/genai': { GoogleGenAI: class {} },
    sharp: () => ({ resize() { return this; }, jpeg() { return this; }, toBuffer: async () => Buffer.from('preview') }),
    '@/lib/supabase/server': { createClient: async () => db },
    '@/lib/imageEditorServer': {
      loadEditorImage: async () => { calls.image++; return { original: Buffer.from('pixels'), width: 900, height: 600 }; },
      requireEditorImages: async () => { if (denied) throw new Error('Forbidden image'); return [{ ref: editedRef, url: 'https://private/signed' }]; },
    },
    '@/lib/gcs': { getGcsBucket: () => ({ file: key => ({ download: async () => {
      calls.mask.push(key); if (maskError) throw maskError; return [Buffer.from('mask')];
    } }) }) },
    '@/lib/imageEditorAnalysisCache': {
      getOrCreateEditorAnalysis: async (scope, create, options) => {
        calls.cache.push({ scope, options });
        if (!options.refresh && saved.has(scope.imageRef)) return saved.get(scope.imageRef);
        const value = await create(); saved.set(scope.imageRef, value); return value;
      },
      readEditorAnalysis: async scope => { calls.reads.push(scope); return saved.get(scope.imageRef) ?? (scope.imageRef === baseRef ? base : undefined); },
    },
    '@/lib/imageEditorRegionalAnalysis': { analyzeEditedRegion: async (_ai, input) => { calls.region.push(input); return regional; } },
    '@/lib/imageEditorAnalysis': { analyzeEditorImage: async (_ai, _jpeg, options) => { calls.full++; calls.fullOptions = options; return fullObjects; } },
  };
  return { db, calls, saved, service: load('src/lib/imageEditorAnalysisService.ts', deps), route: load('src/app/api/image-editor/analyze/route.ts', deps) };
}
const previousKey = process.env.GOOGLE_AI_API_KEY;
test.after(() => { if (previousKey === undefined) delete process.env.GOOGLE_AI_API_KEY; else process.env.GOOGLE_AI_API_KEY = previousKey; });
process.env.GOOGLE_AI_API_KEY = 'test-only';

test('cached reopen returns saved selections without image download, lineage query, or AI call', async () => {
  const h = harness({ cached: changed });
  assert.deepEqual(await h.service.getImageEditorAnalysis(h.db, scope, 'signed'), changed);
  assert.equal(h.calls.image, 0); assert.equal(h.calls.full, 0); assert.equal(h.calls.region.length, 0); assert.equal(h.calls.filters.length, 0);
});
test('valid empty original analysis is saved and later version refresh does not replace it', async () => {
  const h = harness({ fullObjects: [] });
  const originalScope = { ...scope, imageRef: baseRef };
  const first = await h.service.getImageEditorAnalysis(h.db, originalScope, 'signed', { versionId: 'original' });
  assert.deepEqual(first.objects, []); assert.deepEqual(h.calls.fullOptions, { allowEmpty: true });
  await h.service.getImageEditorAnalysis(h.db, originalScope, 'signed', { versionId: 'original' });
  assert.equal(h.calls.full, 1);
  await h.service.getImageEditorAnalysis(h.db, scope, 'signed', { versionId, refresh: true });
  assert.equal(h.calls.full, 2);
  assert.deepEqual(await h.service.getImageEditorAnalysis(h.db, originalScope, 'signed', { versionId: 'original' }), first);
  assert.equal(h.calls.full, 2);
});
test('new edit uses only trusted saved parent and mask, then reopens without another scan', async () => {
  const h = harness();
  const result = await h.route.POST({ json: async () => ({ sourceId, nodeId: scope.nodeId, imageUrl: editedRef, versionId,
    baseImageUrl: 'https://untrusted/parent', maskRef: 'gcs:another-user/mask' }) });
  assert.equal(result.status, 200, await result.clone().text()); assert.deepEqual(await result.json(), changed);
  assert.equal(h.calls.region.length, 1); assert.equal(h.calls.full, 0);
  assert.equal(h.calls.region[0].baseAnalysis, parent); assert.equal(h.calls.region[0].editedObjectId, 'bottle-b');
  assert.deepEqual(h.calls.mask, [`${userId}/image-editor/mask.png`]);
  assert.ok(h.calls.filters[0].some(([k,v]) => k === 'user_id' && v === userId));
  assert.ok(h.calls.filters[0].some(([k,v]) => k === 'node_id' && v === scope.nodeId));
  await h.route.POST({ json: async () => ({ sourceId, nodeId: scope.nodeId, imageUrl: editedRef, versionId }) });
  assert.equal(h.calls.region.length, 1); assert.equal(h.calls.image, 1);
});
test('legacy missing parent, uncertain region, and expired mask each fall back to one current-version full scan', async () => {
  for (const options of [{ base: undefined }, { regional: undefined }, { maskError: { code: 404 } }]) {
    // Explicit null represents absent optional analysis in this harness.
    if ('base' in options) options.base = null;
    if ('regional' in options) options.regional = null;
    const h = harness(options);
    const response = await h.route.POST({ json: async () => ({ sourceId, nodeId: scope.nodeId, imageUrl: editedRef, versionId }) });
    assert.equal(response.status, 200); assert.equal(h.calls.full, 1); assert.equal(h.calls.image, 1);
    assert.deepEqual(h.calls.fullOptions, { allowEmpty: true });
  }
});
test('explicit refresh scans full image, and the updated result is reused on subsequent opens', async () => {
  const h = harness({ cached: changed });
  const payload = { sourceId, nodeId: scope.nodeId, imageUrl: editedRef, versionId };
  const refreshed = await h.route.POST({ json: async () => ({ ...payload, refresh: true }) });
  assert.equal(refreshed.status, 200); assert.equal(h.calls.full, 1); assert.equal(h.calls.region.length, 0);
  const reopened = await h.route.POST({ json: async () => payload });
  assert.deepEqual(await reopened.json(), await refreshed.json()); assert.equal(h.calls.full, 1);
});
test('parent dimensions/objects are not invented when version hint points at a different image or mask owner', async () => {
  for (const row of [
    { media_url: baseRef, parameters: { operation: 'image-edit' } },
    { media_url: editedRef, parameters: { imageEditVersion: { baseImageUrl: baseRef }, maskComposite: { maskRef: 'gcs:other/image-editor/mask', sourceRef: 'gcs:other/image-editor/source' } } },
  ]) {
    const h = harness({ row });
    const response = await h.route.POST({ json: async () => ({ sourceId, nodeId: scope.nodeId, imageUrl: editedRef, versionId }) });
    assert.equal(response.status, 200); assert.equal(h.calls.full, 1); assert.equal(h.calls.region.length, 0); assert.equal(h.calls.mask.length, 0);
  }
});
test('database/storage outages do not silently trigger a paid fallback scan', async () => {
  for (const options of [{ dbError: { message: 'unavailable' } }, { maskError: { code: 503 } }]) {
    const h = harness(options);
    const response = await h.route.POST({ json: async () => ({ sourceId, nodeId: scope.nodeId, imageUrl: editedRef, versionId }) });
    assert.equal(response.status, 503); assert.equal(h.calls.full, 0); assert.equal(h.calls.region.length, 0); assert.equal(h.saved.size, 0);
  }
});
test('auth and current image access are checked even when analysis is already cached', async () => {
  const originalError = console.error; console.error = () => {};
  try {
    for (const options of [{ authenticated: false }, { denied: true }]) {
      const h = harness({ ...options, cached: changed });
      const response = await h.route.POST({ json: async () => ({ sourceId, nodeId: scope.nodeId, imageUrl: editedRef }) });
      assert.ok(response.status >= 400); assert.equal(h.calls.cache.length, 0); assert.equal(h.calls.full, 0);
    }
  } finally { console.error = originalError; }
});
test('invalid refresh, cache-only and version hints fail before scans or cache replacement', async () => {
  for (const extra of [{ refresh: 'yes' }, { versionId: '../../other' }, { cacheOnly: 'yes' }, { cacheOnly: true, refresh: true }]) {
    const h = harness({ cached: changed });
    const response = await h.route.POST({ json: async () => ({ sourceId, nodeId: scope.nodeId, imageUrl: editedRef, ...extra }) });
    assert.equal(response.status, 400); assert.equal(h.calls.image, 0); assert.equal(h.calls.cache.length, 0);
  }
});

test('opening an unscanned edit checks only its cache, never its parent, image, mask or model', async () => {
  const h = harness();
  const payload = { sourceId, nodeId: scope.nodeId, imageUrl: editedRef, versionId, cacheOnly: true };
  for (let reopen = 0; reopen < 2; reopen++) {
    const response = await h.route.POST({ json: async () => payload });
    assert.equal(response.status, 200); assert.equal(await response.json(), null);
  }
  assert.deepEqual(h.calls.reads, [scope, scope]);
  assert.equal(h.calls.cache.length, 0); assert.equal(h.saved.size, 0);
  assert.equal(h.calls.image, 0); assert.equal(h.calls.mask.length, 0); assert.equal(h.calls.filters.length, 0);
  assert.equal(h.calls.full, 0); assert.equal(h.calls.region.length, 0); assert.equal(h.calls.budget, 0);
  // Only the user's subsequent scan starts regional analysis and persists it.
  assert.deepEqual(await (await h.route.POST({ json: async () => ({ ...payload, cacheOnly: false }) })).json(), changed);
  assert.equal(h.calls.region.length, 1);
  assert.deepEqual(await (await h.route.POST({ json: async () => payload })).json(), changed);
  assert.equal(h.calls.region.length, 1); assert.equal(h.calls.image, 1);
});

test('saved selections, including an empty scene, remain readable at the budget limit', async () => {
  for (const cached of [changed, { ...changed, objects: [] }]) {
    const h = harness({ cached, budgetExceeded: true });
    const payload = { sourceId, nodeId: scope.nodeId, imageUrl: editedRef, versionId, cacheOnly: true };
    const response = await h.route.POST({ json: async () => payload });
    assert.equal(response.status, 200); assert.deepEqual(await response.json(), cached);
    assert.equal(h.calls.budget, 0); assert.equal(h.calls.full, 0); assert.equal(h.calls.region.length, 0);
    assert.equal((await h.route.POST({ json: async () => ({ ...payload, cacheOnly: false, refresh: true }) })).status, 402);
    assert.equal(h.calls.full, 0);
  }
});

test('cache-only lookups still require authentication and current image access', async () => {
  const originalError = console.error; console.error = () => {};
  try {
    for (const options of [{ authenticated: false }, { denied: true }]) {
      const h = harness({ ...options, cached: changed });
      const response = await h.route.POST({ json: async () => ({ sourceId, nodeId: scope.nodeId, imageUrl: editedRef, versionId, cacheOnly: true }) });
      assert.ok(response.status >= 400); assert.equal(h.calls.reads.length, 0);
    }
  } finally { console.error = originalError; }
});
