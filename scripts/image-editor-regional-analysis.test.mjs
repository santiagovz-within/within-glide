import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { test } from 'node:test';
import ts from 'typescript';

const require = createRequire(import.meta.url);
const sharp = require('sharp');
function load(file, dependencies = {}, cache = new Map()) {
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
const gcsDependencies = { '@/lib/gcs': {}, './gcs': {} };
const object = (id, x, y, width, height, label = id) => ({
  id, label, description: label, color: '#ffc9d9', outline: '',
  crop: { x, y, width, height }, point: { x: x + width / 2, y: y + height / 2 },
});
async function mask(width, height, rect) {
  const pixels = Buffer.alloc(width * height);
  if (rect) for (let y = rect[1]; y < rect[1] + rect[3]; y++) pixels.fill(255, y * width + rect[0], y * width + rect[0] + rect[2]);
  return sharp(pixels, { raw: { width, height, channels: 1 } }).png().toBuffer();
}
async function bottles() {
  const width = 400, height = 400;
  return { width, height,
    original: await sharp({ create: { width, height, channels: 3, background: 'blue' } }).png().toBuffer(),
    mask: await mask(width, height, [164, 88, 52, 184]),
    baseAnalysis: { width, height, objects: [object('left', 10, 20, 15, 50), object('middle', 40, 20, 15, 50), object('right', 70, 20, 15, 50)] },
    editedObjectId: 'middle',
  };
}
function analyzer(result = [object('provider-new', 25, 25, 50, 50, 'Edited bottle')]) {
  const calls = [];
  const regional = load('src/lib/imageEditorRegionalAnalysis.ts', { ...gcsDependencies,
    '@/lib/imageEditorAnalysis': { analyzeEditorImage: async (ai, jpeg, options) => {
      calls.push({ ai, metadata: await sharp(jpeg).metadata(), options });
      if (result instanceof Error) throw result;
      return result;
    } },
  });
  return { ...regional, calls };
}

test('changing one of three bottles keeps the other two IDs and analyzes only its crop', async () => {
  const input = await bottles(), { analyzeEditedRegion, calls } = analyzer();
  const result = await analyzeEditedRegion({}, input);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].metadata.width, 80); assert.equal(calls[0].metadata.height, 220);
  assert.equal(calls[0].options.allowEmpty, true);
  assert.match(calls[0].options.instructionSuffix, /coordinates relative to this crop/);
  assert.deepEqual(result.objects.slice(0, 2), [input.baseAnalysis.objects[0], input.baseAnalysis.objects[2]]);
  assert.equal(result.objects.length, 3);
  const edited = result.objects[2];
  assert.equal(edited.label, 'Edited bottle'); assert.ok(!['left', 'middle', 'right', 'provider-new'].includes(edited.id));
  for (const [key, expected] of Object.entries({ x: 42.5, y: 31.25, width: 10, height: 27.5 })) assert.ok(Math.abs(edited.crop[key] - expected) < 1e-8);
  assert.deepEqual(edited.point, { x: 47.5, y: 45 });
  assert.equal(input.baseAnalysis.objects[1].id, 'middle', 'Parent analysis is never mutated');
});

test('removing the edited object accepts an empty crop result and retains untouched bottles', async () => {
  const input = await bottles(), { analyzeEditedRegion, calls } = analyzer([]);
  const result = await analyzeEditedRegion({}, input);
  assert.deepEqual(result.objects.map(item => item.id), ['left', 'right']); assert.equal(calls.length, 1);
});

test('mask holes preserve objects whose boxes lie between disjoint changed areas', async () => {
  const input = await bottles();
  const pixels = Buffer.alloc(400 * 400);
  for (let y = 88; y < 272; y++) {
    pixels.fill(255, y * 400 + 44, y * 400 + 96);
    pixels.fill(255, y * 400 + 284, y * 400 + 336);
  }
  input.mask = await sharp(pixels, { raw: { width: 400, height: 400, channels: 1 } }).png().toBuffer();
  input.editedObjectId = 'left';
  const { analyzeEditedRegion, calls } = analyzer([]);
  const result = await analyzeEditedRegion({}, input);
  assert.equal(calls.length, 1); assert.deepEqual(result.objects, [input.baseAnalysis.objects[1]]);
});

test('person and clothing overlapping the mask refresh together while untouched shoes retain identity', async () => {
  const input = await bottles();
  input.baseAnalysis.objects = [object('person', 40, 10, 30, 80), object('shirt', 45, 30, 20, 20), object('shoes', 55, 75, 10, 15)];
  input.mask = await mask(400, 400, [184, 128, 72, 64]); input.editedObjectId = 'shirt';
  const { analyzeEditedRegion, calls } = analyzer([object('new-person', 10, 5, 80, 90), object('new-shirt', 25, 25, 50, 25)]);
  const result = await analyzeEditedRegion({}, input);
  assert.equal(calls[0].metadata.width, 140); assert.equal(calls[0].metadata.height, 340);
  assert.equal(result.objects.length, 3);
  assert.equal(result.objects[0].id, 'shoes');
  assert.ok(result.objects.every(item => !['person', 'shirt'].includes(item.id)));
});

test('crop expands around a nearby context object without duplicating or replacing its saved metadata', async () => {
  const input = await bottles();
  input.baseAnalysis.objects[2] = object('neighbor', 56, 20, 9, 50);
  const context = object('provider-neighbor', (56 - 37.5) / 30 * 100, (20 - 17.5) / 55 * 100, 9 / 30 * 100, 50 / 55 * 100);
  const { analyzeEditedRegion, calls } = analyzer([object('new-bottle', 25, 25, 25, 50), context]);
  const result = await analyzeEditedRegion({}, input);
  assert.equal(calls[0].metadata.width, 120); assert.equal(calls[0].metadata.height, 220);
  assert.equal(result.objects.length, 3); assert.deepEqual(result.objects[1], input.baseAnalysis.objects[2]);
});

test('a relevant detection touching the crop edge requests a full-image fallback', async () => {
  const input = await bottles(), { analyzeEditedRegion, calls } = analyzer([object('clipped', 0, 10, 80, 70)]);
  assert.equal(await analyzeEditedRegion({}, input), undefined); assert.equal(calls.length, 1);
});

test('broad edits, invalid geometry, missing lineage, invalid mask bytes and empty masks skip regional provider calls', async () => {
  const input = await bottles();
  const cases = [
    { ...input, mask: await mask(400, 400, [0, 0, 400, 400]) },
    { ...input, width: 399 },
    { ...input, mask: await mask(20, 20, [1, 1, 3, 3]) },
    { ...input, mask: Buffer.from('not an image') },
    { ...input, mask: await mask(400, 400) },
    { ...input, editedObjectId: 'unknown' },
    { ...input, baseAnalysis: { ...input.baseAnalysis, objects: [object('invalid', -5, 10, 10, 10)] } },
  ];
  const { analyzeEditedRegion, calls } = analyzer();
  for (const candidate of cases) assert.equal(await analyzeEditedRegion({}, candidate), undefined);
  assert.equal(calls.length, 0);
});

test('regional provider errors propagate instead of triggering a second paid full scan', async () => {
  const input = await bottles(), { analyzeEditedRegion, calls } = analyzer(new Error('Provider unavailable'));
  await assert.rejects(analyzeEditedRegion({}, input), /Provider unavailable/); assert.equal(calls.length, 1);
});

test('analysis explicitly permits valid empty results for removed objects', async () => {
  const { analyzeEditorImage } = load('src/lib/imageEditorAnalysis.ts', gcsDependencies);
  const calls = [];
  const result = await analyzeEditorImage({ models: { generateContent: async input => {
    calls.push(input); return { text: '{"objects":[]}', candidates: [{ finishReason: 'STOP' }] };
  } } }, Buffer.alloc(0), { allowEmpty: true, instructionSuffix: 'Region only.' });
  assert.deepEqual(result, []); assert.equal(calls.length, 1);
  assert.match(calls[0].contents[0].parts[1].text, /Region only\.$/);
});
