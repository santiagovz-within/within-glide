import { withBudgetStubs } from './helpers/budget-stubs.mjs';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { test } from 'node:test';
import ts from 'typescript';
const require = createRequire(import.meta.url);
const sharp = require('sharp');
function load(file, dependencies = {}, cache = new Map()) {
  dependencies = withBudgetStubs(dependencies);
  file = path.normalize(file);
  if (cache.has(file)) return cache.get(file).exports;
  const { outputText } = ts.transpileModule(readFileSync(new URL(`../${file}`, import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  });
  const loaded = { exports: {} };
  cache.set(file, loaded);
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
const nodeId = 'image-node';
const original = `gcs:${userId}/original.png`;
const maskRef = `gcs:${userId}/image-editor/selection-mask.png`;
const signed = ref => `https://storage.googleapis.com/within-glide/${ref.replace(/^gcs:/, '')}?X-Goog-Signature=test`;
const gcs = { signGcsRef: async ref => signed(ref), getSignedReadUrl: async ref => signed(ref), uploadToGCS: async (_, key) => `gcs:${key}` };
const helper = load('src/lib/imageEditorServer.ts', { '@/lib/gcs': gcs, './gcs': gcs });
const processing = load('src/lib/maskGenerationServer.ts', { './gcs': gcs });
const object = { id: 'object', label: 'Shirt', description: 'The blue shirt', point: { x: 50, y: 50 }, crop: { x: 25, y: 25, width: 50, height: 50 }, color: '#ffc9d9', outline: '' };
process.env.IMAGE_EDITOR_SIGNING_SECRET = 'test-only-image-editor-signing-secret';
const selection = () => helper.signEditorSelection({ userId, sourceId, nodeId, imageUrl: original, maskRef, width: 32, height: 24,
  objectId: object.id, objectLabel: object.label, expiresAt: Date.now() + 3600000 });
const solid = (width, height, background) => sharp({ create: { width, height, channels: 4, background } }).png().toBuffer();

function dbHarness({ authenticated = true, owned = true, saved = [original], generations = [], failRequestSave = false, nodeType = 'imageGenNode', nodeData, assets = [], chatSessions = [] } = {}) {
  const rows = generations.map(row => ({ user_id: userId, source_type: 'canvas', source_id: sourceId, node_id: nodeId, ...row }));
  const inserts = [], updates = [], selects = [];
  const db = { auth: { getUser: async () => ({ data: { user: authenticated ? { id: userId } : null } }) }, from(table) {
    const filters = []; let selection = '', update, range;
    const tableRows = table === 'image_editor_assets' ? assets : table === 'chat_sessions' ? chatSessions : rows;
    const matches = row => filters.every(([k, v]) => k === 'parameters->>operation' ? row.parameters?.operation === v : row[k] === v);
    const query = {
      select(value) { selection = value; selects.push([table, value]); return query; },
      eq(k, v) { filters.push([k, v]); return query; }, is(k,v) { filters.push([k,v]); return query; },
      order() { return query; }, limit() { return query; }, range(a,b) { range = [a,b]; return query; },
      update(value) { update = value; updates.push(value); return query; },
      insert(value) { inserts.push(value); rows.push({ fal_request_id: null, ...value }); return Promise.resolve({ error: null }); },
      async maybeSingle() {
        if (table === 'flows') {
          assert.ok(['client_id','flow_data'].includes(selection), `Unexpected flows column ${selection}`);
          return { data: owned ? { client_id: 'client', flow_data: { nodes: [{ id: nodeId, type: nodeType, data: nodeData ?? { generatedImages: saved } }] } } : null };
        }
        return { data: tableRows.find(matches) ?? null };
      },
      then(resolve, reject) {
        if (update) {
          if (failRequestSave && update.fal_request_id) return Promise.resolve({ error: { message: 'temporarily unavailable' } }).then(resolve,reject);
          rows.filter(matches).forEach(row => Object.assign(row,update));
          return Promise.resolve({ error: null }).then(resolve,reject);
        }
        const found = tableRows.filter(matches);
        return Promise.resolve({ data: range ? found.slice(range[0],range[1]+1) : found, error: null }).then(resolve,reject);
      },
    };
    return query;
  } };
  return { db, rows, inserts, updates, selects, restoreRequestSaves() { failRequestSave = false; } };
}

function routes(harness, overrides = {}) {
  const submitted = [], uploads = [], signedFields = [], preparedInputs = [];
  const dependencies = {
    'next/server': { NextResponse: { json: Response.json } },
    '@/lib/supabase/server': { createClient: async () => harness.db },
    '@/lib/gcs': { ...gcs, uploadToGCS: async (bytes,key,mime) => { uploads.push({ bytes,key,mime }); return `gcs:${key}`; } },
    './gcs': gcs,
    '@/lib/imageEditorAnalysisCache': {
      getOrCreateEditorAnalysis: async (_scope, create) => create(),
      readEditorAnalysis: async () => undefined,
    },
    '@/lib/imageEditorMaskCache': { getOrCreateEditorMask: async (_scope, _object, create) => create() },
    '@/lib/providerImagePolicies': { getProviderImagePolicy: () => ({ id: 'sam-input-v1', maxBytes: 90 * 1024 * 1024, geometry: 'preserve' }) },
    '@/lib/providerImages': { prepareProviderImage: async (owner, ref, policy) => {
      preparedInputs.push({ owner, ref, policy });
      const bytes = Buffer.from(await (await fetch(signed(ref))).arrayBuffer());
      const { width, height } = await sharp(bytes).metadata();
      return { url: signed(`gcs:${owner}/provider-inputs/prepared.webp`), width, height };
    } },
    '@/lib/dailyBudgetServer': { assertDailyBudget: async () => {}, budgetErrorResponse: () => null },
    '@/lib/budgetedFal': { submitBudgetedFal: async (_user, endpoint, options) => dependencies['@fal-ai/client'].fal.queue.submit(endpoint, options) },
    '@/lib/falResult': { subscribeToFalWithBilling: async (endpoint, options) => dependencies['@fal-ai/client'].fal.subscribe(endpoint, options) },
    '@/lib/falStorage': { getFalStorageHeaders: async () => ({ 'X-Test': 'private' }) },
    '@/lib/flowMedia': { signFlowMediaUrl: async value => { signedFields.push(value); return signed(value); } },
    '@fal-ai/client': { fal: { config() {}, queue: { submit: async (endpoint, options) => { submitted.push({ endpoint,...options }); return { request_id: 'request-1' }; } } }, ApiError: class extends Error {}, ValidationError: class extends Error {} },
    ...overrides,
  };
  return { route: load('src/app/api/image-editor/edit/route.ts',dependencies), dependencies, submitted, uploads, signedFields, preparedInputs };
}

test('analysis validates boxes and returns safe percent coordinates with an interior point', () => {
  const objects = helper.parseDetectedObjects(JSON.stringify({ objects: [
    { label: 'Shirt', description: 'Blue shirt', box: [200,100,700,800], point: [400,600] },
    { label: 'Invalid', box: [200,100,100,800] },
  ] }));
  assert.equal(objects.length,1);
  assert.deepEqual(objects[0].crop,{ x:10,y:20,width:70,height:50 });
  assert.deepEqual(objects[0].point,{ x:60,y:40 });
  assert.throws(() => helper.validateEditorObject({ ...object, point:{x:NaN,y:0} }), /invalid/);
  const input = helper.samObjectInput('image',object,200,100);
  assert.deepEqual(input.point_prompts,[{x:100,y:50,label:1}]);
  assert.deepEqual(input.box_prompts,[{x_min:50,y_min:25,x_max:150,y_max:75}]);
  assert.equal(input.apply_mask,false);
});

test('analysis accepts whitespace-wrapped JSON fences without repairing incomplete JSON', () => {
  const json=JSON.stringify({objects:[{label:'Shirt',description:'Blue shirt',box:[200,100,700,800],point:[400,600]}]});
  assert.equal(helper.parseDetectedObjects(`\n  \uFEFF\n\`\`\`JSON\n${json}\n\`\`\`\n `)[0].label,'Shirt');
  for (const invalid of ['',json.slice(0,-1),`Here are the objects: ${json}`]) {
    assert.throws(()=>helper.parseDetectedObjects(invalid),/could not be read/);
  }
});

test('analysis enforces its schema and retries empty, truncated and malformed responses only once',async()=>{
  const {analyzeEditorImage}=load('src/lib/imageEditorAnalysis.ts',{'@/lib/gcs':gcs,'./gcs':gcs});
  const {GenerateContentResponse}=require('@google/genai');
  const json=JSON.stringify({objects:[{label:'Shirt',description:'Blue shirt',box:[200,100,700,800],point:[400,600]}]});
  const complete={text:json,candidates:[{finishReason:'STOP'}]};
  const thoughtOnly=Object.assign(new GenerateContentResponse(),{candidates:[{finishReason:'STOP',content:{parts:[{text:'private reasoning',thought:true}]}}]});
  const oldWarn=console.warn,warnings=[];console.warn=(...args)=>warnings.push(args);
  try {
    for(const first of [thoughtOnly,{text:json},{text:'{"objects":',candidates:[{finishReason:'MAX_TOKENS'}]},{text:json,candidates:[{finishReason:'MAX_TOKENS'}]},{text:'not JSON',candidates:[{finishReason:'STOP'}]},{text:'{"objects":[{"label":"Invalid","box":[0,0,0,0]}]}',candidates:[{finishReason:'STOP'}]}]) {
      const calls=[];
      const result=await analyzeEditorImage({models:{generateContent:async input=>{calls.push(input);return calls.length===1?first:complete;}}},Buffer.from('private image'));
      assert.equal(result[0].label,'Shirt');assert.equal(calls.length,2);
      const config=calls[0].config;
      assert.equal(config.responseMimeType,'application/json');
      assert.deepEqual(config.responseJsonSchema.required,['objects']);
      const objects=config.responseJsonSchema.properties.objects;
      assert.equal(objects.maxItems,16);
      assert.deepEqual(objects.items.required,['label','description','box','point']);
      assert.equal(objects.items.properties.box.minItems,4);assert.equal(objects.items.properties.box.maxItems,4);
      assert.equal(objects.items.properties.point.minItems,2);assert.equal(objects.items.properties.point.maxItems,2);
      assert.equal(config.thinkingConfig.thinkingLevel,'LOW');assert.equal(config.temperature,undefined);
      assert.ok(calls[1].config.maxOutputTokens>config.maxOutputTokens);
    }
    let calls=0;
    await assert.rejects(analyzeEditorImage({models:{generateContent:async()=>{calls++;return {text:''};}}},Buffer.alloc(0)),error=>error.status===502&&/incomplete response/.test(error.message));
    assert.equal(calls,2);
    const diagnostic=JSON.stringify(warnings);
    assert.ok(!diagnostic.includes('private reasoning'));assert.ok(!diagnostic.includes('private image'));assert.ok(!diagnostic.includes('Blue shirt'));
  } finally { console.warn=oldWarn; }
});

test('analysis never retries blocked responses, complete empty results, or provider errors',async()=>{
  const {analyzeEditorImage}=load('src/lib/imageEditorAnalysis.ts',{'@/lib/gcs':gcs,'./gcs':gcs});
  const oldWarn=console.warn;console.warn=()=>{};
  try {
    for(const response of [{promptFeedback:{blockReason:'SAFETY'}},{candidates:[{finishReason:'SAFETY'}]},{text:'{"objects":[]}',candidates:[{finishReason:'STOP'}]}]) {
      let calls=0;
      await assert.rejects(analyzeEditorImage({models:{generateContent:async()=>{calls++;return response;}}},Buffer.alloc(0)),error=>error.status===422);
      assert.equal(calls,1);
    }
    let calls=0;
    await assert.rejects(analyzeEditorImage({models:{generateContent:async()=>{calls++;throw new Error('Provider unavailable');}}},Buffer.alloc(0)),/Provider unavailable/);
    assert.equal(calls,1);
  } finally { console.warn=oldWarn; }
});

test('SAM uses prepared full-resolution dimensions for prompts and saves the matching mask dimensions', async () => {
  const dimensions = [], inputs = [];
  const preparedUrl = signed(`gcs:${userId}/provider-inputs/compact.webp`);
  const setup = routes(dbHarness(), {
    '@/lib/providerImages': { prepareProviderImage: async () => ({ url: preparedUrl, width: 9088, height: 7268 }) },
    '@/lib/imageEditorServer': { ...helper,
      normalizeObjectMask: async (_bytes, width, height) => { dimensions.push([width, height]); return { pixels: Buffer.from([255]), mask: Buffer.from('binary mask') }; },
      scoreObjectMask: () => 1,
    },
    '@/lib/falResult': { subscribeToFalWithBilling: async (_endpoint, { input }) => {
      inputs.push(input); return { data: { masks: [{ url: 'https://fal.media/selected.png' }] } };
    } },
    '@/lib/maskGenerationServer': { validateMaskSourceUrl() {}, fetchMaskImage: async () => Buffer.from('returned mask') },
  });
  const response = await load('src/app/api/image-editor/segment/route.ts', setup.dependencies)
    .POST({ json: async () => ({ sourceId, nodeId, imageUrl: original, object }) });
  assert.equal(response.status, 200, await response.clone().text());
  assert.equal(inputs[0].image_url, preparedUrl);
  assert.deepEqual(inputs[0].point_prompts, [{ x: 4544, y: 3634, label: 1 }]);
  assert.deepEqual(dimensions, [[9088, 7268]]);
  const result = await response.json();
  const token = helper.verifyEditorSelection(result.selectionToken, { userId, sourceId, nodeId, imageUrl: original });
  assert.deepEqual([token.width, token.height], [9088, 7268]);
  assert.equal(setup.uploads.length, 1);
  assert.ok(setup.uploads[0].key.endsWith('-mask.png'));
});

test('failed provider-image preparation prevents segmentation submission and mask storage', async () => {
  let submitted = 0;
  const flowClients = load('src/lib/flowClients.ts');
  const setup = routes(dbHarness(), {
    '@/lib/flowClients': flowClients,
    '@/lib/providerImages': { prepareProviderImage: async () => { throw new flowClients.FlowClientError('The source is not available.', 413); } },
    '@/lib/falResult': { subscribeToFalWithBilling: async () => { submitted++; } },
  });
  const response = await load('src/app/api/image-editor/segment/route.ts', setup.dependencies)
    .POST({ json: async () => ({ sourceId, nodeId, imageUrl: original, object }) });
  assert.equal(response.status, 413);
  assert.equal(submitted, 0); assert.equal(setup.uploads.length, 0);
});

test('authenticated analysis route sends an image and structured schema to Gemini and returns selectable objects',async()=>{
  const calls=[],harness=dbHarness();
  const setup=routes(harness,{'@google/genai':{ThinkingLevel:{LOW:'LOW'},GoogleGenAI:class {models={generateContent:async input=>{
    calls.push(input);return {text:JSON.stringify({objects:[{label:'Shirt',description:'Blue shirt',box:[200,100,700,800],point:[400,600]}]}),candidates:[{finishReason:'STOP'}]};
  }};}}});
  const route=load('src/app/api/image-editor/analyze/route.ts',setup.dependencies);
  const previousFetch=globalThis.fetch,previousKey=process.env.GOOGLE_AI_API_KEY;
  const source=await solid(32,24,'blue');
  globalThis.fetch=async()=>new Response(source);process.env.GOOGLE_AI_API_KEY='test-only';
  try {
    const response=await route.POST({json:async()=>({sourceId,nodeId,imageUrl:original})});
    assert.equal(response.status,200,await response.clone().text());
    const result=await response.json();assert.equal(result.width,32);assert.equal(result.height,24);
    assert.equal(result.objects[0].label,'Shirt');assert.deepEqual(result.objects[0].point,{x:60,y:40});
    assert.equal(calls.length,1);assert.equal(calls[0].config.responseJsonSchema.properties.objects.type,'array');
    assert.equal(calls[0].contents[0].parts[0].inlineData.mimeType,'image/jpeg');
  } finally { globalThis.fetch=previousFetch;if(previousKey===undefined)delete process.env.GOOGLE_AI_API_KEY;else process.env.GOOGLE_AI_API_KEY=previousKey; }
});

test('selection tokens cannot be tampered, replayed for another source/user, or used after expiry', () => {
  const scope = { userId,sourceId,nodeId,imageUrl:original };
  const token = selection();
  assert.equal(helper.verifyEditorSelection(token,scope).maskRef,maskRef);
  assert.throws(() => helper.verifyEditorSelection(`${token.slice(0,-5)}wrong`,scope), /invalid/);
  assert.throws(() => helper.verifyEditorSelection(token,{...scope,imageUrl:`gcs:${userId}/other.png`}), /changed/);
  assert.throws(() => helper.verifyEditorSelection(token,{...scope,userId:'another-user'}), /changed/);
  const expired = helper.signEditorSelection({...helper.verifyEditorSelection(token,scope),expiresAt:Date.now()-1});
  assert.throws(() => helper.verifyEditorSelection(expired,scope), /changed/);
});

test('ownership checks use flow_data.nodes and reject unrelated bucket images before signing/fetching', async () => {
  const harness = dbHarness();
  const refs = await helper.requireEditorImages(harness.db,userId,sourceId,nodeId,[original]);
  assert.equal(refs[0].ref,original);
  assert.ok(harness.selects.some(([table,column]) => table==='flows'&&column==='flow_data'));
  await assert.rejects(helper.requireEditorImages(harness.db,userId,sourceId,nodeId,[`gcs:${userId}/unrelated.png`]), /does not belong/);
  await assert.rejects(helper.requireEditorImages(dbHarness({owned:false}).db,userId,sourceId,nodeId,[original]), /Flow not found/);
  const foreign = 'gcs:other-user/private.png';
  await assert.rejects(helper.requireEditorImages(dbHarness({saved:[foreign]}).db,userId,sourceId,nodeId,[foreign]), /your account/);
  await assert.rejects(helper.resolveEditorReference('gcs:other-user/private.png',userId), /Upload/);
});

test('alpha segmentation masks become binary masks and unselected RGBA bytes remain exact', async () => {
  const maskPixels = Buffer.alloc(32*24*4);
  for (let y=6;y<18;y++) for(let x=8;x<24;x++) maskPixels[(y*32+x)*4+3]=255;
  const alphaMask = await sharp(maskPixels,{raw:{width:32,height:24,channels:4}}).png().toBuffer();
  const normalized = await helper.normalizeObjectMask(alphaMask,32,24);
  assert.equal(normalized.pixels[0],0);assert.equal(normalized.pixels[12*32+16],255);
  const source = await solid(32,24,{r:60,g:100,b:140,alpha:.4});
  const prepared = await processing.prepareBinaryMaskImages(source,normalized.mask);
  assert.equal((await sharp(prepared.workingSource).metadata()).hasAlpha,false);
  const result = await processing.compositeMaskPixels(prepared.original,prepared.mask,await solid(512,512,'red'),prepared.work);
  const before = await sharp(prepared.original).ensureAlpha().raw().toBuffer();
  const after = await sharp(result.buffer).ensureAlpha().raw().toBuffer();
  for(let i=0;i<normalized.pixels.length;i++) if(normalized.pixels[i]===0) assert.deepEqual(after.subarray(i*4,i*4+4),before.subarray(i*4,i*4+4));
  await assert.rejects(processing.prepareBinaryMaskImages(source,await solid(16,16,'white')), /dimensions/);
  await assert.rejects(helper.normalizeObjectMask(await solid(32,24,'black'),32,24), /No object pixels/);
});

test('unauthenticated edit/analyze/segment requests never reach paid providers', async () => {
  const harness = dbHarness({authenticated:false});
  const setup = routes(harness);
  for(const file of ['edit','analyze','segment']) {
    const route = load(`src/app/api/image-editor/${file}/route.ts`,setup.dependencies);
    const response = await route.POST({json:async()=>({})});
    assert.equal(response.status,401);
  }
  assert.equal(setup.submitted.length,0);
});

test('segmentation keeps a valid candidate when another returned mask is empty or unsafe',async()=>{
  const harness=dbHarness();let calls=0;
  const setup=routes(harness,{'@fal-ai/client':{fal:{config(){},subscribe:async(endpoint,{input})=>{
    calls++;assert.equal(endpoint,'fal-ai/sam-3/image');assert.equal(input.point_prompts[0].label,1);
    assert.equal(input.apply_mask,false);
    return {data:{masks:[{url:'https://fal.media/empty.png'},{url:'https://fal.media/selected.png'},{url:'http://localhost/private'}]}};
  }},ApiError:class extends Error {},ValidationError:class extends Error {}}});
  const route=load('src/app/api/image-editor/segment/route.ts',setup.dependencies);
  const source=await solid(32,24,'blue'),empty=await solid(32,24,'black'),selected=await solid(32,24,'white');
  const oldFetch=globalThis.fetch;
  globalThis.fetch=async url=>new Response(String(url).includes('empty.png')?empty:String(url).includes('selected.png')?selected:source);
  try {
    const response=await route.POST({json:async()=>({sourceId,nodeId,imageUrl:original,object})});
    assert.equal(response.status,200,await response.clone().text());
    const result=await response.json();assert.equal(result.width,32);assert.equal(result.height,24);
    const selection=helper.verifyEditorSelection(result.selectionToken,{userId,sourceId,nodeId,imageUrl:original});
    assert.equal(selection.objectLabel,'Shirt');assert.ok(selection.maskRef.endsWith('-mask.png'));
    assert.equal(calls,1);
    assert.equal(setup.preparedInputs.length, 1);
    assert.equal(setup.preparedInputs[0].owner, userId);
    assert.equal(setup.preparedInputs[0].ref, original);
    assert.equal(setup.preparedInputs[0].policy.geometry, 'preserve');
    assert.equal(setup.uploads.length, 1, 'only the returned mask is uploaded, never an expanded source PNG');
    const maskUpload=setup.uploads.find(item=>item.key.endsWith('-mask.png'));
    assert.deepEqual((await sharp(maskUpload.bytes).metadata()).width,32);
  } finally {globalThis.fetch=oldFetch;}
});

test('cached segmentation signs a reusable mask without downloading images, uploading, or calling SAM', async () => {
  const harness = dbHarness(); let lookups = 0, signatures = 0;
  const setup = routes(harness, {
    '@/lib/imageEditorMaskCache': { getOrCreateEditorMask: async (scope, selected) => {
      lookups++;
      assert.deepEqual(scope, { userId, sourceId, nodeId, imageRef: original });
      assert.equal(selected.id, object.id);
      return { maskRef, width: 32, height: 24 };
    } },
    '@/lib/gcs': { ...gcs, getSignedReadUrl: async key => { signatures++; return signed(key); } },
  });
  const route = load('src/app/api/image-editor/segment/route.ts', setup.dependencies);
  const oldFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error('Cached selections must not download or infer'); };
  try {
    for (let i = 0; i < 2; i++) {
      const response = await route.POST({ json: async () => ({ sourceId, nodeId, imageUrl: original, object }) });
      assert.equal(response.status, 200, await response.clone().text());
      const result = await response.json();
      const verified = helper.verifyEditorSelection(result.selectionToken, { userId, sourceId, nodeId, imageUrl: original });
      assert.equal(verified.maskRef, maskRef); assert.ok(verified.expiresAt > Date.now() + 11 * 60 * 60_000);
      assert.equal(result.maskUrl, signed(maskRef));
    }
    assert.equal(lookups, 2); assert.equal(signatures, 2); assert.equal(setup.uploads.length, 0);
  } finally { globalThis.fetch = oldFetch; }
});

test('unauthorized image access is rejected before any persistent mask lookup', async () => {
  let lookups = 0;
  const setup = routes(dbHarness({ owned: false }), {
    '@/lib/imageEditorMaskCache': { getOrCreateEditorMask: async () => { lookups++; throw new Error('Cache must not be reached'); } },
  });
  const response = await load('src/app/api/image-editor/segment/route.ts', setup.dependencies)
    .POST({ json: async () => ({ sourceId, nodeId, imageUrl: original, object }) });
  assert.equal(response.status, 404); assert.equal(lookups, 0);
});

test('object edits reserve a record and use mask_url with an opaque matched source; retries never queue twice', async () => {
  const harness = dbHarness();
  const setup = routes(harness);
  const source = await solid(32,24,'blue');
  const mask = await solid(32,24,'white');
  const oldFetch = globalThis.fetch;
  globalThis.fetch = async url => new Response(String(url).includes('selection-mask')?mask:source);
  const payload = {sourceId,nodeId,versionId,imageUrl:original,originalImageUrl:original,prompt:'Make the shirt red',selectionToken:selection()};
  try {
    const response = await setup.route.POST({json:async()=>payload});
    assert.equal(response.status,200,await response.clone().text());
    const result=await response.json();
    assert.equal(result.requestId,'request-1');assert.ok(result.recoveryReceipt);
    assert.equal(setup.submitted.length,1);
    const input=setup.submitted[0].input;
    assert.equal(setup.submitted[0].endpoint,'google/nano-banana-3/edit');
    assert.ok(input.mask_url.includes('-working-mask.png'));
    assert.equal(input.mask_image_url,undefined);
    assert.equal(input.image_urls.length,1);
    const saved=harness.inserts[0];
    assert.equal(saved.parameters.operation,'image-edit');
    assert.equal(saved.parameters.imageEditVersion.originalImageUrl,original);
    assert.equal(saved.parameters.imageEditVersion.objectLabel,'Shirt');
    assert.ok(saved.parameters.maskComposite.maskRef);
    const duplicate=await setup.route.POST({json:async()=>payload});
    assert.equal(duplicate.status,200);assert.equal(setup.submitted.length,1);
    const repaired=await setup.route.PATCH({json:async()=>({recoveryReceipt:result.recoveryReceipt})});
    assert.equal(repaired.status,200);
  } finally {globalThis.fetch=oldFetch;}
});

test('uploaded image nodes authorize only their own images and still reject videos, foreign images and other node URLs', async () => {
  for (const nodeType of ['imageInputNode', 'mediaInputNode']) {
    const h = dbHarness({ nodeType, nodeData: { imageUrl: original, mediaType: 'image' } });
    assert.equal((await helper.requireEditorImages(h.db, userId, sourceId, nodeId, [original]))[0].ref, original);
    await assert.rejects(helper.requireEditorImages(h.db, userId, sourceId, nodeId, [`gcs:${userId}/other.png`]), /selected flow node/);
    const foreign = 'gcs:someone-else/image.png';
    const denied = dbHarness({ nodeType, nodeData: { imageUrl: foreign, mediaType: 'image' } });
    await assert.rejects(helper.requireEditorImages(denied.db, userId, sourceId, nodeId, [foreign]), /your account/);
  }
  const video = dbHarness({ nodeType: 'mediaInputNode', nodeData: { mediaType: 'video', imageUrl: original } });
  await assert.rejects(helper.requireEditorImages(video.db, userId, sourceId, nodeId, [original]), /uploaded image/);
});

const paintedDrawing = { width: 32, height: 24, strokes: [{ tool: 'brush', size: .25, points: [{ x: .5, y: .5 }] }] };
test('painted edits on uploaded images use the same cropped, expanded and feathered mask path without SAM', async () => {
  const harness = dbHarness({ nodeType: 'mediaInputNode', nodeData: { imageUrl: original, mediaType: 'image' } });
  const setup = routes(harness);
  const source = await solid(32, 24, 'blue');
  const expected = await processing.prepareObjectMaskImages(source, await processing.renderBinaryMask(paintedDrawing));
  const before = globalThis.fetch; const downloads = [];
  globalThis.fetch = async url => { downloads.push(String(url)); return new Response(source); };
  const payload = { sourceId, nodeId, versionId, imageUrl: original, originalImageUrl: original, prompt: 'Paint this area red', drawing: paintedDrawing };
  try {
    const result = await setup.route.POST({ json: async () => payload });
    assert.equal(result.status, 200, await result.clone().text());
    assert.equal(setup.submitted.length, 1); assert.equal(setup.submitted[0].endpoint, 'google/nano-banana-3/edit');
    assert.equal(setup.submitted[0].usage.operation, 'mask-edit');
    assert.equal(setup.submitted[0].usage.sourceId, sourceId); assert.equal(setup.submitted[0].usage.nodeId, nodeId);
    assert.match(setup.submitted[0].input.prompt, /painted area/);
    assert.equal(harness.inserts[0].parameters.imageEditVersion.originalImageUrl, original);
    assert.equal(harness.inserts[0].parameters.imageEditVersion.objectId, undefined);
    assert.equal(downloads.length, 1, 'Painted masks never download a SAM mask');
    assert.deepEqual(setup.uploads.find(item => item.key.endsWith('-working-mask.png')).bytes, expected.workingMask);
    assert.deepEqual(setup.uploads.find(item => item.key.endsWith('-mask.png') && !item.key.endsWith('-working-mask.png')).bytes, expected.mask);
    assert.equal((await setup.route.POST({ json: async () => payload })).status, 200);
    assert.equal(setup.submitted.length, 1, 'Retry must not queue a second generation');
  } finally { globalThis.fetch = before; }
});

test('empty, erased, mismatched and ambiguous painted masks cannot queue a generation', async () => {
  const source = await solid(32, 24, 'blue'), before = globalThis.fetch;
  globalThis.fetch = async () => new Response(source);
  try {
    for (const change of [
      { drawing: { ...paintedDrawing, strokes: [] } },
      { drawing: { ...paintedDrawing, width: 31 } },
      { drawing: { ...paintedDrawing, strokes: [...paintedDrawing.strokes, { ...paintedDrawing.strokes[0], tool: 'eraser', size: 1 }] } },
      { selectionToken: selection() },
    ]) {
      const h = dbHarness(), setup = routes(h);
      const result = await setup.route.POST({ json: async () => ({ sourceId, nodeId, versionId, imageUrl: original,
        originalImageUrl: original, prompt: 'Make it red', drawing: paintedDrawing, ...change }) });
      assert.equal(result.status, 400, await result.clone().text());
      assert.equal(setup.submitted.length, 0); assert.equal(h.inserts.length, 0);
    }
  } finally { globalThis.fetch = before; }
});

test('reference tags use uploaded-image order after the masked base and reject missing references', () => {
  const { compileEditorPrompt, editorReferenceUrls, MAX_IMAGE_EDITOR_REFERENCES } = load('src/lib/imageEditorReferences.ts');
  const refs = ['first-upload', 'second-upload'];
  assert.equal(compileEditorPrompt('Use @image1 and @image2.', undefined, refs), 'Use the second image attached and the third image attached.');
  assert.equal(compileEditorPrompt('Use @image5 twice: @image5.', [{label:'image5',portIndex:0}], refs), 'Use the second image attached twice: the second image attached.');
  assert.equal(compileEditorPrompt('email@image1 and @image12abc', [], refs), 'email@image1 and @image12abc');
  for (const [prompt, tags] of [['Use @image3', undefined], ['Use @image1', []], ['Use @image1', [{label:'image1',portIndex:2}]], ['Use @image1', [{label:'image1',portIndex:0},{label:'image1',portIndex:1}]]]) {
    assert.throws(() => compileEditorPrompt(prompt,tags,refs), /missing|ambiguous/);
  }
  assert.deepEqual(editorReferenceUrls(undefined,'legacy-ref'),['legacy-ref']);
  assert.deepEqual(editorReferenceUrls(['new-ref'],'legacy-ref'),['new-ref']);
  assert.equal(MAX_IMAGE_EDITOR_REFERENCES,13);
  for (const values of ['not-an-array', Array(14).fill('ref'), [null], ['']]) assert.throws(() => editorReferenceUrls(values), /valid reference/);
});

test('removed editor references keep missing tags pinned and surviving tags compile to their new provider position', () => {
  const { tagFromInput, labelInputsForTags, missingPromptTags, reconcileMediaPromptTags } = load('src/lib/promptTags.ts');
  const { compileEditorPrompt } = load('src/lib/imageEditorReferences.ts');
  const input = (id,portIndex) => ({label:`image${portIndex+1}`,portIndex,edgeId:id,sourceNodeId:id,url:`blob:${id}`});
  const [a,b]=[input('reference-a',0),input('reference-b',1)];
  const tags=[tagFromInput(a),tagFromInput(b)];
  const remaining=labelInputsForTags([input('reference-b',0)],tags);
  assert.equal(remaining[0].label,'image2');
  assert.deepEqual(missingPromptTags(tags,remaining).map(tag=>tag.label),['image1']);
  const withNewReference=labelInputsForTags([input('reference-b',0),input('reference-c',1)],tags);
  assert.deepEqual(withNewReference.map(item=>item.label),['image2','image3']);
  assert.deepEqual(missingPromptTags(tags,withNewReference).map(tag=>tag.label),['image1'],'A new upload cannot inherit the deleted image tag');
  const repaired=reconcileMediaPromptTags('Use @image2',tags,remaining);
  assert.equal(repaired.tags.length,1);assert.equal(repaired.tags[0].sourceNodeId,'reference-b');assert.equal(repaired.tags[0].portIndex,0);
  assert.equal(compileEditorPrompt(repaired.prompt,repaired.tags,['uploaded-b']),'Use the second image attached');
});

test('oversized PNG references stay compressed and tagged uploads reach the correct provider attachment', async () => {
  const harness=dbHarness(),setup=routes(harness);
  const source=await solid(32,24,'blue'),mask=await solid(32,24,'white');
  const reference=await sharp(randomBytes(2200*2000*3),{raw:{width:2200,height:2000,channels:3}}).png().toBuffer();
  assert.ok(reference.length>12_028_063,'Regression fixture must exceed the provider limit from the incident');
  const firstRef=`gcs:${userId}/large-reference.png`,secondRef=`gcs:${userId}/small-reference.png`;
  const oldFetch=globalThis.fetch;
  globalThis.fetch=async url=>new Response(String(url).includes('selection-mask')?mask:String(url).includes('large-reference')?reference:source);
  try {
    const payload={sourceId,nodeId,versionId,imageUrl:original,originalImageUrl:original,prompt:'Use @image2 for the label and @image1 for the cap',
      promptTags:[{label:'image1',portIndex:0},{label:'image2',portIndex:1}],referenceImageUrls:[firstRef,secondRef],selectionToken:selection()};
    const response=await setup.route.POST({json:async()=>payload});
    assert.equal(response.status,200,await response.clone().text());
    const input=setup.submitted[0].input;
    assert.equal(input.image_urls.length,3);
    assert.match(input.prompt,/Use the third image attached for the label and the second image attached for the cap/);
    assert.match(input.image_urls[1],/-reference-1\.webp/);
    assert.match(input.image_urls[2],/-reference-2\.png/);
    const uploaded=setup.uploads.find(item=>item.key.endsWith('-reference-1.webp'));
    assert.equal(uploaded.mime,'image/webp');assert.ok(uploaded.bytes.length<=2*1024*1024);
    const size=await sharp(uploaded.bytes).metadata();assert.ok(size.width<=2048&&size.height<=2048);
    assert.deepEqual(harness.inserts[0].reference_image_urls,[original,firstRef,secondRef]);
    assert.equal(harness.inserts[0].prompt,payload.prompt,'History retains readable UI tags');
  } finally {globalThis.fetch=oldFetch;}
});

test('provider compression keeps the working base at exactly the mask dimensions', async () => {
  const { prepareEditorProviderImage }=load('src/lib/imageEditorImageProcessing.ts');
  const source=await sharp(randomBytes(2048*2048*3),{raw:{width:2048,height:2048,channels:3}}).png().toBuffer();
  assert.ok(source.length>12_028_063);
  const result=await prepareEditorProviderImage(source,true);
  assert.ok(result.bytes.length<=2*1024*1024);assert.equal(result.mime,'image/webp');
  const size=await sharp(result.bytes).metadata();assert.equal(size.width,2048);assert.equal(size.height,2048);
  const compact=await solid(32,24,'blue');
  assert.equal((await prepareEditorProviderImage(compact)).bytes,compact,'Already-safe uploads are not re-encoded');
  const truncated=compact.subarray(0,Math.floor(compact.length*.7));
  assert.equal((await sharp(truncated).metadata()).width,32,'Metadata alone must not validate a corrupt upload');
  await assert.rejects(prepareEditorProviderImage(truncated));
});

test('invalid or foreign reference lists and missing tags cannot reserve or submit an edit',async()=>{
  for (const patch of [
    {referenceImageUrls:Array(14).fill(`gcs:${userId}/ref.png`)},
    {referenceImageUrls:['gcs:another-user/private.png']},
    {prompt:'Use @image2',referenceImageUrls:[`gcs:${userId}/ref.png`]},
  ]) {
    const harness=dbHarness(),setup=routes(harness);
    const response=await setup.route.POST({json:async()=>({sourceId,nodeId,versionId,imageUrl:original,originalImageUrl:original,prompt:'Make it red',selectionToken:selection(),...patch})});
    assert.ok([400,403].includes(response.status));assert.equal((await response.json()).submitted,false);
    assert.equal(harness.inserts.length,0);assert.equal(setup.submitted.length,0);assert.equal(setup.uploads.length,0);
  }
});

test('invalid selection and wrong-flow images cannot create an edit record or submit inference',async()=>{
  const harness=dbHarness(),setup=routes(harness);
  for(const patch of [{selectionToken:'tampered'},{imageUrl:`gcs:${userId}/not-in-flow.png`}]){
    const response=await setup.route.POST({json:async()=>({sourceId,nodeId,versionId,imageUrl:original,originalImageUrl:original,prompt:'Make it red',selectionToken:selection(),...patch})});
    assert.ok([400,403].includes(response.status));
    assert.equal((await response.json()).submitted,false);
  }
  assert.equal(setup.submitted.length,0);assert.equal(harness.inserts.length,0);
});

test('queue recovery receipts repair accepted IDs but reject forged requests',async()=>{
  const harness=dbHarness({generations:[{id:versionId,status:'processing',fal_request_id:null,parameters:{operation:'image-edit'}}]}),setup=routes(harness);
  const recoveryReceipt=helper.signEditorQueueReceipt({userId,sourceId,nodeId,versionId,requestId:'accepted-request',expiresAt:Date.now()+10000});
  const response=await setup.route.PATCH({json:async()=>({recoveryReceipt})});
  assert.equal(response.status,200);assert.equal(harness.rows[0].fal_request_id,'accepted-request');
  const bad=await setup.route.PATCH({json:async()=>({recoveryReceipt:`${recoveryReceipt}tamper`})});
  assert.equal(bad.status,400);
  assert.equal(setup.submitted.length,0);
});

test('accepted requests survive a request-ID persistence outage without a second paid submission',async()=>{
  const harness=dbHarness({failRequestSave:true}),setup=routes(harness);
  const source=await solid(32,24,'blue'),mask=await solid(32,24,'white');
  const oldFetch=globalThis.fetch;
  globalThis.fetch=async url=>new Response(String(url).includes('selection-mask')?mask:source);
  const payload={sourceId,nodeId,versionId,imageUrl:original,originalImageUrl:original,prompt:'Make the shirt red',selectionToken:selection()};
  try {
    const response=await setup.route.POST({json:async()=>payload});
    assert.equal(response.status,200);
    const result=await response.json();assert.equal(result.needsRecovery,true);assert.ok(result.recoveryReceipt);
    assert.equal(harness.rows[0].fal_request_id,null);
    await setup.route.POST({json:async()=>payload});
    assert.equal(setup.submitted.length,1);
    harness.restoreRequestSaves();
    const repaired=await setup.route.PATCH({json:async()=>({recoveryReceipt:result.recoveryReceipt})});
    assert.equal(repaired.status,200);assert.equal(harness.rows[0].fal_request_id,'request-1');
  } finally {globalThis.fetch=oldFetch;}
});

test('an interrupted queue response remains reserved while explicit provider rejections unlock retry',async()=>{
  const source=await solid(32,24,'blue'),mask=await solid(32,24,'white');
  const oldFetch=globalThis.fetch;
  globalThis.fetch=async url=>new Response(String(url).includes('selection-mask')?mask:source);
  try {
    for(const definite of [false,true]) {
      const harness=dbHarness();let submissions=0;
      class ApiError extends Error { constructor(status) { super('Queue failed');this.status=status; } }
      const setup=routes(harness,{'@fal-ai/client':{ApiError,ValidationError:class extends Error {},fal:{config(){},queue:{submit:async()=>{
        submissions++;assert.equal(harness.rows.length,1,'Reserve UUID before paid submission');
        if(definite)throw new ApiError(422);throw new TypeError('Connection interrupted');
      }}}}});
      const payload={sourceId,nodeId,versionId,imageUrl:original,originalImageUrl:original,prompt:'Make the shirt red',selectionToken:selection()};
      const response=await setup.route.POST({json:async()=>payload});
      const body=await response.json();
      assert.equal(harness.rows[0].status,definite?'failed':'processing');
      assert.equal(body.submitted,definite?false:'unknown');
      await setup.route.POST({json:async()=>payload});
      assert.equal(submissions,1);
    }
  } finally {globalThis.fetch=oldFetch;}
});

test('history and source authorization retain generations beyond the first database page',async()=>{
  const generations=Array.from({length:1001},(_,index)=>({id:`edit-${index}`,status:'completed',media_url:`gcs:${userId}/edit-${index}.png`,parameters:{operation:'image-edit',imageEditVersion:{id:`edit-${index}`,originalImageUrl:original,baseImageUrl:original,prompt:'Red shirt'}}}));
  const harness=dbHarness({saved:[],generations});
  assert.equal((await helper.requireEditorImages(harness.db,userId,sourceId,nodeId,[generations[1000].media_url]))[0].ref,generations[1000].media_url);
  const response=await routes(harness).route.GET({nextUrl:new URL(`https://test/edit?sourceId=${sourceId}`)});
  assert.equal(response.status,200);assert.equal((await response.json()).jobs.length,1001);
});

test('history includes nodeId and signs only media fields, never user text',async()=>{
  const harness=dbHarness({generations:[{id:versionId,status:'completed',fal_request_id:'request',media_url:`gcs:${userId}/result.png`,parameters:{operation:'image-edit',imageEditVersion:{id:versionId,originalImageUrl:original,baseImageUrl:original,prompt:'gcs:another-user/private.png',createdAt:'2026-12-08'}}}]}),setup=routes(harness);
  const response=await setup.route.GET({nextUrl:new URL(`https://test/edit?sourceId=${sourceId}`)});
  assert.equal(response.status,200);
  const {jobs}=await response.json();assert.equal(jobs.length,1);assert.equal(jobs[0].nodeId,nodeId);
  assert.equal(jobs[0].prompt,'gcs:another-user/private.png');
  assert.ok(!setup.signedFields.includes(jobs[0].prompt));
});


test('media asset edits use the saved chat scope, track costs, preserve masks and recover without a canvas', async () => {
  const assetId='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const asset={id:assetId,user_id:userId,source_type:'chat',source_id:sourceId,node_id:nodeId,original_image_url:original,model:'Uploaded image',generation_id:null};
  const harness=dbHarness({assets:[asset],chatSessions:[{id:sourceId,user_id:userId}]});
  const setup=routes(harness);const source=await solid(32,24,'blue');const before=globalThis.fetch;
  globalThis.fetch=async()=>new Response(source);
  const payload={assetId,sourceId:'ignored-client-scope',nodeId:'ignored-node',versionId,imageUrl:original,originalImageUrl:original,prompt:'Paint red',drawing:paintedDrawing};
  try {
    const response=await setup.route.POST({json:async()=>payload});assert.equal(response.status,200,await response.clone().text());
    assert.equal(harness.inserts[0].source_type,'chat');assert.equal(harness.inserts[0].source_id,sourceId);
    assert.equal(harness.inserts[0].parameters.imageEditorAssetId,assetId);
    assert.equal(setup.submitted[0].usage.sourceType,'chat');assert.equal(setup.submitted[0].usage.sourceId,sourceId);
    const history=await setup.route.GET({nextUrl:new URL(`http://localhost/api/image-editor/edit?assetId=${assetId}`)});
    assert.equal(history.status,200);assert.equal((await history.json()).jobs[0].id,versionId);
    assert.equal((await setup.route.POST({json:async()=>payload})).status,200);assert.equal(setup.submitted.length,1);
    const otherAsset={...asset,id:'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',user_id:'other'};
    harness.rows.length=0;const foreign=routes(dbHarness({assets:[otherAsset]}));
    assert.equal((await foreign.route.POST({json:async()=>({...payload,assetId:otherAsset.id})})).status,404);
    assert.equal(foreign.submitted.length,0);
  }finally{globalThis.fetch=before;}
});

test('queued edits retain the encoded source instead of storing an expanded PNG copy', async () => {
  const source = await sharp(await solid(32, 24, 'blue')).jpeg({ quality: 90 }).toBuffer();
  const before = globalThis.fetch;
  globalThis.fetch = async () => new Response(source);
  try {
    const loaded = await helper.loadEditorImage(signed(original));
    assert.deepEqual(loaded.encoded.bytes, source);
    assert.equal(loaded.encoded.contentType, 'image/jpeg');
    assert.equal(loaded.encoded.extension, 'jpg');
    assert.equal((await sharp(loaded.original).metadata()).format, 'png');
    const h = dbHarness(), setup = routes(h);
    const response = await setup.route.POST({ json: async () => ({ sourceId, nodeId, versionId,
      imageUrl: original, originalImageUrl: original, prompt: 'Make it red', drawing: paintedDrawing }) });
    assert.equal(response.status, 200, await response.clone().text());
    const snapshot = setup.uploads.find(item => item.key.includes('-original.'));
    assert.equal(snapshot.mime, 'image/jpeg');
    assert.ok(snapshot.key.endsWith('-original.jpg'));
    assert.deepEqual(snapshot.bytes, source);
    assert.equal(h.inserts[0].parameters.maskComposite.sourceRef, `gcs:${snapshot.key}`);
  } finally { globalThis.fetch = before; }
});

test('internal editor image reads admit expanded 8K results while enforcing their separate processing cap', async () => {
  const before = globalThis.fetch;
  const limit = 384 * 1024 * 1024;
  try {
    globalThis.fetch = async () => new Response('image bytes', { headers: { 'content-length': String(222_542_346) } });
    assert.equal((await processing.fetchMaskImage('https://images/generated')).toString(), 'image bytes');
    globalThis.fetch = async () => new Response(null, { headers: { 'content-length': String(limit + 1) } });
    await assert.rejects(processing.fetchMaskImage('https://images/too-large'), /384 MB processing limit/);
    let cancelled = false;
    globalThis.fetch = async () => ({ ok: true, headers: new Headers(), body: { getReader: () => ({
      read: async () => ({ done: false, value: { length: limit + 1 } }),
      cancel: async () => { cancelled = true; },
    }) } });
    await assert.rejects(processing.fetchMaskImage('https://images/too-large'), /384 MB processing limit/);
    assert.equal(cancelled, true, 'Chunked responses must stop reading beyond the internal cap');
  } finally { globalThis.fetch = before; }
});
