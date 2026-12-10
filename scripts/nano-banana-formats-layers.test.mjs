import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { test } from 'node:test';
import ts from 'typescript';
import sharp from 'sharp';
import { withBudgetStubs } from './helpers/budget-stubs.mjs';
const require = createRequire(import.meta.url);
function load(file, deps = {}) {
  deps = withBudgetStubs(deps);
  const { outputText } = ts.transpileModule(readFileSync(file, 'utf8'), { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true,
  } });
  const module = { exports: {} };
  new Function('require', 'module', 'exports', outputText)(name => {
    if (name in deps) return deps[name];
    if (name === 'server-only') return {};
    if (name.startsWith('@/')) return load(`src/${name.slice(2)}.ts`, deps);
    if (name.startsWith('.')) return load(path.join(path.dirname(file), `${name}.ts`), deps);
    return require(name);
  }, module, module.exports);
  return module.exports;
}
const formats = load('src/lib/imageOutputFormats.ts');
const layerize = load('src/lib/layerize.ts');
const request = body => ({ json: async () => body });
const json = { 'next/server': { NextResponse: { json: Response.json } } };

function database(rows = []) {
  const updates = [];
  const db = { auth: { getUser: async () => ({ data: { user: { id: 'owner' } } }) }, from() {
    const filters = []; let change, inserted, limit;
    const value = (row, key) => key.startsWith('parameters->>') ? String(row.parameters?.[key.slice(13)]) : row[key];
    const q = {
      select() { return q; }, eq(key, expected) { filters.push(row => value(row, key) === expected); return q; },
      in(key, expected) { filters.push(row => expected.includes(value(row, key))); return q; },
      order() { return q; }, limit(n) { limit = n; return q; },
      insert(row) { inserted = { id: `gen-${rows.length}`, ...row }; rows.push(inserted); return q; },
      update(row) { change = row; updates.push(row); return q; },
      maybeSingle: async () => run(true), single: async () => run(true),
      then(resolve, reject) { return Promise.resolve(run()).then(resolve, reject); },
    };
    function run(single = false) {
      let selected = inserted ? [inserted] : rows.filter(row => filters.every(fn => fn(row)));
      if (limit) selected = selected.slice(0, limit);
      if (change) selected.forEach(row => Object.assign(row, change));
      return { data: single ? selected[0] ?? null : selected, error: null };
    }
    return q;
  } };
  return { db, rows, updates };
}

test('transparent output keeps PNG alpha settings and model switches discard unsupported formats', () => {
  assert.deepEqual(formats.nanoBananaOutput('transparent-png'), { output_format: 'png', background: 'transparent' });
  assert.equal(formats.normalizeImageFormat('gpt-image-2-6', 'svg'), 'png');
  assert.equal(formats.normalizeImageFormat('nano-banana-3', 'gif'), 'png');
  assert.equal(formats.normalizeImageFormat('nano-banana-3', 'transparent-png'), 'transparent-png');
  for (const value of [null, 'gif', 'pdf', {}, 'PNG']) assert.throws(() => formats.nanoBananaOutput(value));
});

for (const sourceType of ['canvas', 'chat']) for (const references of [[], ['https://example.com/ref.png']]) {
  test(`${sourceType} with ${references.length} references routes SVG and transparent PNG to the documented schemas`, async () => {
    const h = database(), submitted = [];
    const route = load('src/app/api/fal/generate/route.ts', {
      ...json, '@/lib/supabase/server': { createClient: async () => h.db },
      '@/lib/generationAttempt': { registerGenerationAttempt: async () => {} },
      '@/lib/falStorage': { getFalStorageHeaders: async () => ({}) },
      '@/lib/falErrors': { describeFalError: String },
      '@fal-ai/client': { fal: { config() {}, queue: { submit: async (endpoint, payload) => { submitted.push({ endpoint, ...payload }); return { request_id: `request-${submitted.length}` }; } } } },
    });
    const chat = load('src/lib/chatGeneration.ts');
    for (const outputFormat of ['transparent-png', 'svg', 'png', 'jpeg', 'webp']) {
      const settings = { model: 'nano-banana-3', outputFormat, resolution: '2K', aspectRatio: '4:5' };
      const input = sourceType === 'chat' ? chat.buildChatGenerationRequest('image', settings, 'A poster for a festival', references, 'session')
        : { ...settings, prompt: 'A poster for a festival', referenceImageUrls: references, sourceType, sourceId: 'flow' };
      assert.equal((await route.POST(request(input))).status, 200);
      const queued = submitted.at(-1);
      assert.equal(queued.endpoint, outputFormat === 'svg' ? formats.NANO_BANANA_SVG_ENDPOINT : `google/nano-banana-3${references.length ? '/edit' : ''}`);
      assert.deepEqual(queued.input.image_urls, references.length ? references : undefined);
      assert.equal(queued.input.resolution, '2K');
      assert.equal(queued.input.output_format, outputFormat === 'svg' ? undefined : outputFormat === 'transparent-png' ? 'png' : outputFormat);
      assert.equal(queued.input.background, outputFormat === 'transparent-png' ? 'transparent' : undefined);
      assert.equal(h.rows.at(-1).parameters.outputFormat, outputFormat);
    }
    assert.equal((await route.POST(request({ model: 'nano-banana-3', prompt: 'A poster', outputFormat: 'gif' }))).status, 400);
    assert.equal(submitted.length, 5);
  });
}

test('NB3 layers retain full-canvas registration; malformed sets fail and legacy bounds survive', () => {
  const raw = [0,1,2,3].map(i => ({ url: `https://example.com/${i}.png` }));
  const layers = layerize.createEditableLayers(layerize.normalizeFalLayers(raw, layerize.LAYERIZE_ENDPOINT), 2048, 1024);
  assert.deepEqual(layers.map(l => l.bounds), raw.map(() => ({ x: 0, y: 0, width: 2048, height: 1024 })));
  assert.equal(layers[0].name, 'Background');
  for (const invalid of [null, [], raw.slice(0,2), [...raw,...raw], [{ url: 'file:///secret' },...raw]]) {
    assert.throws(() => layerize.normalizeFalLayers(invalid, layerize.LAYERIZE_ENDPOINT));
  }
  const legacy = [{ image: { url: 'https://example.com/front' }, z_index: 1, bounding_box: { absolute: [5,6,30,40] } },
    { image: { url: 'https://example.com/base' }, z_index: 0 }];
  assert.deepEqual(layerize.createEditableLayers(layerize.normalizeFalLayers(legacy, layerize.LEGACY_LAYERIZE_ENDPOINT),100,100)[1].bounds, { x:5,y:6,width:25,height:34 });
});

test('editor Layerize recovers per-version jobs without spending again and attributes usage to the trusted scope', async () => {
  const h = database(), paid = [], verified = [];
  const scope = { sourceId: 'session', nodeId: 'image', sourceType: 'chat', assetId: 'asset' };
  const route = load('src/app/api/fal/layerize/route.ts', {
    ...json, '@/lib/supabase/server': { createClient: async () => h.db },
    '@/lib/mediaImageEditorServer': { requireEditorScope: async () => scope },
    '@/lib/imageEditorServer': { requireEditorImages: async (_db,_user,_source,_node, values) => {
      verified.push(values[0]); if (values[0] === 'foreign') throw new Error('Forbidden source');
      return [{ ref: values[0], url: `signed:${values[0]}` }];
    } },
    '@/lib/gcs': {}, '@/lib/falStorage': { getFalStorageHeaders: async () => ({}) },
    '@/lib/falErrors': { describeFalError: String },
    '@/lib/budgetedFal': { submitBudgetedFal: async (user, endpoint, payload) => { paid.push({ user, endpoint, ...payload }); return { request_id: `req-${paid.length}` }; } },
    '@fal-ai/client': { fal: { config() {} } },
  });
  const base = { editor: true, assetId: 'asset', imageUrl: 'gcs:owner/original.png', numLayers: 4, sourceId: 'forged', nodeId: 'forged' };
  const first = await (await route.POST(request(base))).json();
  const second = await (await route.POST(request(base))).json();
  assert.equal(first.requestId, second.requestId); assert.equal(paid.length, 1);
  assert.deepEqual(paid[0].usage, { sourceType: 'chat', sourceId: 'session', nodeId: 'image', operation: 'layerize' });
  assert.deepEqual(paid[0].input, { image_url: 'signed:gcs:owner/original.png', num_layers: 4, aspect_ratio: 'auto', resolution: '2K', thinking_level: 'high' });
  assert.equal(h.rows[0].parameters.imageEditorHidden, true);
  const get = imageUrl => route.GET({ nextUrl: new URL(`https://local/api/fal/layerize?assetId=asset&numLayers=4&imageUrl=${encodeURIComponent(imageUrl)}`) });
  h.rows[0].status = 'completed';
  assert.equal((await (await get(base.imageUrl)).json()).requestId, first.requestId);
  assert.equal(await (await get('gcs:owner/edit.png')).json(), null);
  await route.POST(request({ ...base, imageUrl: 'gcs:owner/edit.png' })); assert.equal(paid.length, 2);
  assert.equal((await route.POST(request({ ...base, numLayers: 7 }))).status, 400); assert.equal(paid.length, 2);
  await route.POST(request({ ...base, imageUrl: 'foreign' })); assert.equal(paid.length, 2);
  assert.ok(verified.includes(base.imageUrl));
  h.db.auth.getUser = async () => ({ data: { user: null } });
  assert.equal((await get(base.imageUrl)).status, 401); assert.equal((await route.POST(request(base))).status, 401);
});

test('SVG storage preserves editable bytes, persists attachment type, and supplies a PNG preview', async () => {
  const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="16" height="8"><g id="title"><text x="1" y="6">Live</text></g></svg>');
  const png = await sharp({ create: { width: 16, height: 8, channels: 4, background: '#ff000080' } }).png().toBuffer();
  const uploads = [];
  const { saveNanoBananaSvg } = load('src/lib/nanoBananaSvgServer.ts', {
    '@/lib/gcs': { uploadToGCS: async (bytes, file, mime, options) => { uploads.push({ bytes, file, mime, options }); return `gcs:${file}`; } },
  });
  const previous = globalThis.fetch;
  try {
    globalThis.fetch = async url => new Response(url.endsWith('.svg') ? svg : png);
    for (const preview_image of [{ url: 'https://fal/preview.png' }, undefined]) {
      const saved = await saveNanoBananaSvg({ svg: { url: 'https://fal/editable.svg' }, preview_image }, 'owner', 'generation');
      assert.deepEqual(uploads.at(-1).bytes, svg);
      assert.equal(uploads.at(-1).mime, 'image/svg+xml');
      assert.match(uploads.at(-1).options.contentDisposition, /^attachment/);
      assert.equal(saved.svgRef, 'gcs:owner/generation.svg');
      assert.equal((await sharp(saved.preview).metadata()).format, 'png');
      assert.equal(saved.width, 16); assert.equal(saved.height, 8);
    }
  } finally { globalThis.fetch = previous; }
});

test('download resolution returns the original SVG, preserves edited PNGs, and cannot sign another owner’s SVG', async () => {
  const h = database([
    { user_id:'owner', media_type:'image', status:'completed', media_url:'gcs:owner/preview.png', parameters:{svgUrl:'gcs:owner/design.svg'} },
    { user_id:'other', media_type:'image', status:'completed', media_url:'gcs:other/preview.png', parameters:{svgUrl:'gcs:other/design.svg'} },
  ]);
  const signed = [];
  const route = load('src/app/api/media/image-downloads/route.ts', {
    ...json, '@/lib/supabase/server': { createClient: async () => h.db },
    '@/lib/gcs': { signGcsRef: async ref => { signed.push(ref); return `signed:${ref}`; } },
  });
  const urls = ['https://storage.googleapis.com/within-glide/owner/preview.png?X-Goog-Signature=fresh', 'gcs:owner/edit.png', 'gcs:other/preview.png'];
  assert.deepEqual((await (await route.POST(request({ urls }))).json()).urls, ['signed:gcs:owner/design.svg', urls[1], urls[2]]);
  assert.deepEqual(signed, ['gcs:owner/design.svg']);
  h.db.auth.getUser = async () => ({ data: { user: null } });
  assert.equal((await route.POST(request({ urls }))).status, 401);
});

test('completed layers persist with alpha and billing, then reopen without calling the provider', async () => {
  const endpoint = layerize.LAYERIZE_ENDPOINT;
  const h = database([{ id:'generation',user_id:'owner',model:endpoint,fal_request_id:'request',status:'processing',
    parameters:{endpoint,layerizeSourceUrl:'gcs:owner/original.png',numLayers:3} }]);
  const outputs = await Promise.all(['#0044ff','#ff000080','#00000000'].map(background => sharp({create:{width:8,height:4,channels:4,background}}).png().toBuffer()));
  let polls = 0, results = 0; const stored = new Map();
  const route = load('src/app/api/fal/layerize/status/[requestId]/route.ts', {
    ...json, '@/lib/supabase/server':{createClient:async()=>h.db},
    '@fal-ai/client':{fal:{config(){},queue:{status:async used=>{assert.equal(used,endpoint);polls++;return {status:'COMPLETED'};}}}},
    '@/lib/falErrors':{describeFalError:String,isTerminalFalError:()=>false},
    '@/lib/generationFailures':{failGeneration:()=>{throw new Error('Unexpected failure');}},
    '@/lib/gcs':{signGcsRef:async ref=>`signed:${ref}`},
    '@/lib/mediaDerivatives':{uploadMediaToGCS:async(bytes,file,mime)=>{assert.equal(mime,'image/png');stored.set(file,bytes);return `gcs:${file}`;}},
    '@/lib/falResult':{
      fetchFalQueueResult:async()=>{results++;return {billableUnits:.17,data:{layers:outputs.map((_,i)=>({url:`https://fal/${i}`}))}};},
      getFalBillingColumns:async(used,units)=>{assert.equal(used,endpoint);return {fal_cost_usd:units};},
      mergeFalBillingParameters:(p,b)=>({...p,falBilling:b}),
      persistFalBillingBestEffort:async(b,save)=>save(b),
    },
  });
  const previous = globalThis.fetch;
  try {
    globalThis.fetch = async url => new Response(outputs[Number(url.split('/').at(-1))]);
    const get = () => route.GET({}, {params:Promise.resolve({requestId:'request'})});
    const response = await get(); assert.equal(response.status,200);
    const result = await response.json(); assert.equal(result.status,'completed'); assert.equal(result.layers.length,3);
    assert.equal(h.rows[0].parameters.layerizeSourceUrl,'gcs:owner/original.png');
    assert.equal(h.rows[0].fal_cost_usd,.17);
    assert.deepEqual(stored.get('owner/generation/layer-1.png'),outputs[1]);
    assert.equal((await sharp(stored.get('owner/generation/layer-1.png')).metadata()).hasAlpha,true);
    assert.equal((await sharp(stored.get('owner/generation.png')).metadata()).width,8);
    assert.deepEqual(await (await get()).json(),result); assert.equal(polls,1); assert.equal(results,1);
  } finally { globalThis.fetch = previous; }
});

test('ordinary session polling delegates Layerize jobs instead of failing on a missing image array', async () => {
  const h=database([{id:'gen',user_id:'owner',fal_request_id:'request',status:'processing',parameters:{endpoint:layerize.LAYERIZE_ENDPOINT}}]);
  const route=load('src/app/api/fal/status/[requestId]/route.ts',{
    'next/server':{NextResponse:{json:Response.json,redirect:url=>Response.redirect(url,307)}},
    '@/lib/supabase/server':{createClient:async()=>h.db}, '@fal-ai/client':{fal:{config(){}}},
    '@/lib/gcs':{},'@/lib/mediaDerivatives':{},'@/lib/falErrors':{},'@/lib/generationFailures':{},'@/lib/falRecovery':{},'@/lib/falResult':{},
  });
  const result=await route.GET({nextUrl:new URL('https://app/api/fal/status/request?mediaType=image')},{params:Promise.resolve({requestId:'request'})});
  assert.equal(result.status,307); assert.equal(result.headers.get('location'),'/api/fal/layerize/status/request');
  assert.equal(h.updates.length,0);
});

test('SVG completion records both files and billing; later polls reuse its PNG preview', async () => {
  const h=database([{id:'gen',user_id:'owner',fal_request_id:'request',status:'processing',parameters:{endpoint:formats.NANO_BANANA_SVG_ENDPOINT,outputFormat:'svg'}}]);
  let saves=0;
  const route=load('src/app/api/fal/status/[requestId]/route.ts',{
    ...json, '@/lib/supabase/server':{createClient:async()=>h.db},
    '@fal-ai/client':{fal:{config(){},queue:{status:async()=>({status:'COMPLETED'})}}},
    '@/lib/gcs':{isGcsRef:()=>true,signGcsRef:async ref=>`signed:${ref}`},
    '@/lib/mediaDerivatives':{uploadMediaToGCS:async()=> 'gcs:owner/gen.png'},
    '@/lib/nanoBananaSvgServer':{saveNanoBananaSvg:async()=>{saves++;return {svgRef:'gcs:owner/gen.svg',preview:Buffer.from('png'),width:100,height:200};}},
    '@/lib/falErrors':{},'@/lib/generationFailures':{},'@/lib/falRecovery':{},
    '@/lib/falResult':{fetchFalQueueResult:async()=>({billableUnits:.05,data:{svg:{url:'https://fal/result.svg'}}}),
      getFalBillingColumns:async()=>({fal_cost_usd:.05}),mergeFalBillingParameters:(p,b)=>({...p,falBilling:b}),persistFalBillingBestEffort:async(b,save)=>save(b)},
  });
  const get=()=>route.GET({nextUrl:new URL('https://app/api/fal/status/request?mediaType=image')},{params:Promise.resolve({requestId:'request'})});
  assert.equal((await(await get()).json()).mediaUrls[0],'signed:gcs:owner/gen.png');
  assert.equal(h.rows[0].parameters.svgUrl,'gcs:owner/gen.svg'); assert.equal(h.rows[0].fal_cost_usd,.05);
  assert.equal((await(await get()).json()).status,'completed'); assert.equal(saves,1);
});
