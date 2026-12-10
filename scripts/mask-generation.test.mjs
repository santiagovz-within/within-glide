import { withBudgetStubs } from './helpers/budget-stubs.mjs';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { test } from 'node:test';
import ts from 'typescript';
const require = createRequire(import.meta.url);
const sharp = require('sharp');
function load(file, dependencies = {}) {
  dependencies = withBudgetStubs(dependencies);
  const { outputText } = ts.transpileModule(readFileSync(new URL(`../${file}`, import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true },
  });
  const loaded = { exports: {} };
  new Function('require', 'module', 'exports', outputText)(name => {
    if (name in dependencies) return dependencies[name];
    if (name.endsWith('.module.css')) return new Proxy({}, { get: (_, key) => key });
    if (name.startsWith('@/')) return load(`src/${name.slice(2)}.ts`, dependencies);
    if (name.startsWith('.')) return load(path.join(path.dirname(file), `${name}.ts`), dependencies);
    return require(name);
  }, loaded, loaded.exports);
  return loaded.exports;
}
const helper = load('src/lib/maskGeneration.ts');
const processing = load('src/lib/maskGenerationServer.ts', { './gcs': { signGcsRef: async value => value } });
const draw = (width = 32, height = 24) => ({ width, height, strokes: [{ tool: 'brush', size: .4, points: [{ x: .5, y: .5 }] }] });
async function solid(width, height, color) { return sharp({ create: { width, height, channels: 4, background: color } }).png().toBuffer(); }

test('mask validation rejects malformed, unbounded and non-finite coordinates before rendering', () => {
  for (const drawing of [null, { ...draw(), width: 0 }, { ...draw(), width: 100000 }, { ...draw(), strokes: [] },
    { ...draw(), strokes: [{ tool: 'brush', size: NaN, points: [{ x: .5, y: .5 }] }] },
    { ...draw(), strokes: [{ tool: 'brush', size: .1, points: [{ x: 2, y: .5 }] }] },
    { ...draw(), strokes: [{ tool: 'brush', size: .1, points: [{ x: NaN, y: .5 }] }] }]) assert.throws(() => helper.validateMaskDrawing(drawing));
  assert.deepEqual(helper.validateMaskDrawing(draw()), draw());
});

test('binary masks keep brush taps, round stroke joins and eraser holes; empty masks cannot generate', async () => {
  const drawing = draw();
  drawing.strokes.push({ tool: 'eraser', size: .1, points: [{ x: .5, y: .5 }] });
  const png = await processing.renderBinaryMask(drawing);
  const { data, info } = await sharp(png).greyscale().raw().toBuffer({ resolveWithObject: true });
  assert.deepEqual([...new Set(data)].sort((a,b) => a-b), [0, 255]);
  assert.equal(data[12 * info.width + 16], 0);
  assert.equal(data[12 * info.width + 19], 255);
  assert.equal(data[0], 0);
  drawing.strokes.push({ tool: 'eraser', size: 1, points: [{ x: .5, y: .5 }] });
  await assert.rejects(processing.renderBinaryMask(drawing), /Paint at least/);
});

test('working images fit the provider hard-mask bounds without stretching', () => {
  for (const [width, height] of [[8192,8192],[8192,1024],[1024,8192],[320,180],[100,100]]) {
    const work = helper.maskWorkingSize(width, height);
    assert.ok(work.width >= 512 && work.width <= 2048 && work.height >= 512 && work.height <= 2048);
    assert.ok(Math.abs(work.contentWidth / work.contentHeight - width / height) < .03);
    assert.ok(work.left + work.contentWidth <= work.width && work.top + work.contentHeight <= work.height);
  }
});

test('EXIF orientation is applied before validating mask dimensions', async () => {
  const jpeg = await sharp(await solid(32, 24, '#ff0000')).jpeg().withMetadata({ orientation: 6 }).toBuffer();
  const prepared = await processing.prepareMaskImages(jpeg, draw(24,32));
  const meta = await sharp(prepared.original).metadata();
  assert.equal(meta.width,24); assert.equal(meta.height,32);
  await assert.rejects(processing.prepareMaskImages(jpeg, draw(32,24)), /changed size/);
});

test('finished edits keep every unmasked RGBA pixel and the original dimensions across repeated versions', async () => {
  const original = await solid(32,24,{ r: 70, g: 90, b: 130, alpha: .6 });
  const prepared = await processing.prepareMaskImages(original, draw());
  const generated = await solid(1024,1024,'#ff0000'); // Provider output may have a different resolution.
  const output = await processing.compositeMaskPixels(prepared.original, prepared.mask, generated, prepared.work);
  assert.deepEqual([output.width,output.height],[32,24]);
  const pixels = await sharp(output.buffer).ensureAlpha().raw().toBuffer();
  const base = await sharp(prepared.original).ensureAlpha().raw().toBuffer();
  const mask = await sharp(prepared.mask).greyscale().raw().toBuffer();
  for (let i=0;i<mask.length;i++) assert.deepEqual([...pixels.subarray(i*4,i*4+4)], mask[i] > 127 ? [255,0,0,255] : [...base.subarray(i*4,i*4+4)]);
  const secondDrawing = { ...draw(), strokes: [{ tool: 'brush', size: .2, points: [{ x: .25, y: .5 }] }] };
  const next = await processing.prepareMaskImages(output.buffer, secondDrawing);
  const second = await processing.compositeMaskPixels(next.original,next.mask,await solid(512,512,'#00ff00'),next.work);
  const secondPixels = await sharp(second.buffer).ensureAlpha().raw().toBuffer();
  assert.deepEqual([...secondPixels.subarray((12*32+16)*4,(12*32+16)*4+4)],[255,0,0,255]);
  assert.deepEqual([...secondPixels.subarray(0,4)],[...base.subarray(0,4)]);
});

test('version recovery deduplicates requests, preserves branches and keeps each original fixed', () => {
  const original='https://storage.googleapis.com/within-glide/user/original.png?X-Goog-Signature=a';
  const v1={id:'1',originalImageUrl:original,baseImageUrl:original,imageUrl:'first',createdAt:'2026-01-01',prompt:'first'};
  const v2={...v1,id:'2',baseImageUrl:'first',baseVersionId:'1',imageUrl:'second',createdAt:'2026-01-02'};
  const v3={...v1,id:'3',imageUrl:'branch',createdAt:'2026-01-03'};
  const merged=helper.mergeMaskVersions([v1,v2],[v2,v3]);
  assert.equal(merged.length,3); assert.equal(merged[1].originalImageUrl,original);
  assert.equal(merged[2].baseImageUrl,original); assert.equal(merged[1].baseVersionId,'1');
  assert.ok(helper.sameMaskImage(original,'gcs:user/original.png'));
  assert.ok(helper.sameMaskImage(original,original.replace('Signature=a','Signature=b')));
  assert.equal(helper.sameMaskImage(original,'gcs:user/new.png'),false);
});

test('mask source fetching accepts stored media and rejects arbitrary or private-network targets', () => {
  for (const value of ['http://127.0.0.1/a','https://example.com/a','https://storage.googleapis.com/other/a',
    'https://storage.googleapis.com.evil.test/within-glide/a','https://u:p@storage.googleapis.com/within-glide/a','data:image/png;base64,a']) {
    assert.throws(() => processing.validateMaskSourceUrl(value));
  }
  assert.doesNotThrow(() => processing.validateMaskSourceUrl('https://storage.googleapis.com/within-glide/user/a.png'));
});

function database(signedIn=true) {
  const rows=[]; const filtersRead=[];
  return { rows, filtersRead, auth: { getUser: async () => ({ data: { user: signedIn ? { id:'user' } : null } }) },
    from() {
      const filters=[]; let values,inserted,single=false;
      const query={select(){return query;},eq(k,v){filters.push([k,v]);filtersRead.push([k,v]);return query;},
        maybeSingle(){single=true;return query;},order(){return query;},limit(){return query;},
        insert(value){inserted=value;return query;},update(value){values=value;return query;},
        then(resolve){
          if(inserted) rows.push(structuredClone(inserted));
          const selected=rows.filter(row=>filters.every(([k,v])=> (k==='parameters->>operation'?row.parameters?.operation:row[k])===v));
          for(const row of selected)if(values)Object.assign(row,values);
          return Promise.resolve({data:single?selected[0]??null:selected,error:null}).then(resolve);
        }};
      return query;
    }};
}
function routeHarness(signedIn=true) {
  const db=database(signedIn),submitted=[],uploads=[];
  const {POST,GET}=load('src/app/api/fal/mask/route.ts',{
    'next/server':{NextResponse:{json:Response.json}},
    '@/lib/supabase/server':{createClient:async()=>db},
    '@fal-ai/client':{fal:{config(){},queue:{submit:async(endpoint,options)=>{submitted.push({endpoint,...options});return{request_id:'request'};}}}},
    '@/lib/falStorage':{getFalStorageHeaders:async({sourceType,sourceId})=>{assert.equal(sourceType,'canvas');assert.equal(sourceId,'flow');return{'test-storage':'preserved'};}},
    '@/lib/falErrors':{describeFalError:error=>error.message},
    '@/lib/gcs':{uploadToGCS:async(buffer,key)=>{uploads.push({buffer,key});return`gcs:${key}`;},getSignedReadUrl:async key=>`https://storage.googleapis.com/within-glide/${key}`},
    '@/lib/flowMedia':{signFlowMedia:async value=>value},
    '@/lib/maskGenerationServer':{...processing,fetchMaskImage:async()=>solid(32,24,'#ffffff')},
  });
  return{db,submitted,uploads,post:body=>POST({json:async()=>body}),get:()=>GET({nextUrl:new URL('https://glide.test/api/fal/mask?sourceId=flow&nodeId=node')})};
}
const body=()=>({sourceId:'flow',nodeId:'node',versionId:'11111111-1111-4111-8111-111111111111',
  imageUrl:'https://storage.googleapis.com/within-glide/user/base.png',originalImageUrl:'https://storage.googleapis.com/within-glide/user/original.png',
  baseVersionId:'previous-version',prompt:'Turn the painted object red',drawing:draw()});

test('mask API queues the Nano Banana 3 edit with matching binary PNGs, persistent lineage and storage headers', async()=>{
  const route=routeHarness(); const response=await route.post(body()); assert.equal(response.status,200);
  const request=route.submitted[0];assert.equal(request.endpoint,helper.MASK_ENDPOINT);
  assert.equal(request.input.resolution,'2K');assert.equal(request.input.output_format,'png');
  assert.equal(request.input.limit_generations,true);assert.equal(request.input.num_images,1);
  assert.ok(request.input.mask_url.endsWith('-working-mask.png'));
  assert.ok(request.input.image_urls[0].endsWith('-working.png'));
  assert.deepEqual(request.headers,{'test-storage':'preserved'});
  const row=route.db.rows[0];assert.equal(row.fal_request_id,'request');assert.equal(row.parameters.maskVersion.baseVersionId,'previous-version');
  assert.equal(row.parameters.maskVersion.originalImageUrl,body().originalImageUrl);
  assert.ok(row.parameters.maskComposite.sourceRef.startsWith(`gcs:user/mask-${body().versionId}-`));
  assert.ok(row.parameters.maskComposite.sourceRef.endsWith("-original.png"));
  assert.equal(row.width,32);assert.equal(row.height,24);
  await route.post(body());assert.equal(route.submitted.length,1,'Retrying a reserved version must not create another paid job.');
  const jobs=(await (await route.get()).json()).jobs;assert.equal(jobs[0].requestId,'request');
  assert.equal(jobs[0].originalImageUrl,body().originalImageUrl);
  assert.ok(route.db.filtersRead.some(([k,v])=>k==='user_id'&&v==='user'));
});

test('invalid and unauthenticated mask requests never queue paid work',async()=>{
  const anonymous=routeHarness(false);assert.equal((await anonymous.post(body())).status,401);assert.equal((await anonymous.get()).status,401);
  const route=routeHarness();
  for(const patch of [{prompt:'a'},{imageUrl:'http://localhost/internal'},{drawing:{...draw(),width:31}},{drawing:{...draw(),strokes:[]}}]){
    assert.equal((await route.post({...body(),...patch})).status,400);
  }
  assert.equal(route.submitted.length,0);assert.equal(route.db.rows.length,0);
});

function elements(node){if(Array.isArray(node))return node.flatMap(elements);if(!node||typeof node!=='object')return[];return[node,...elements(node.props?.children)];}
function panelHarness(){
  const original='https://storage.googleapis.com/within-glide/user/original.png';
  const first={id:'v1',originalImageUrl:original,baseImageUrl:original,imageUrl:'https://storage.googleapis.com/within-glide/user/v1.png',createdAt:'2026-01-01',prompt:'First',drawing:draw()};
  const second={...first,id:'v2',baseImageUrl:first.imageUrl,baseVersionId:'v1',imageUrl:'https://storage.googleapis.com/within-glide/user/v2.png',createdAt:'2026-01-02'};
  const store={currentFlow:{id:'flow'},nodes:[{id:'node',data:{model:'nano-banana-3',mode:'mask',status:'idle',maskOriginalUrl:original,maskVersions:[first,second],maskSelectedVersionId:'v2',maskDraft:{baseImageUrl:second.imageUrl,drawing:draw()},prompt:'Another edit'}}],consumeGcsOnlyEligibility(){},updateNodeData(id,updates){Object.assign(store.nodes[0].data,updates);}};
  const state=[],refs=[];let stateIndex=0,refIndex=0;
  const hook=selector=>selector(store);hook.getState=()=>store;
  const deps={react:{...require('react'),useEffect(){},useCallback:fn=>fn,useState(initial){const index=stateIndex++;if(!(index in state))state[index]=index===3?false:initial;return[state[index],value=>{state[index]=typeof value==='function'?value(state[index]):value;}];},useRef(initial){const index=refIndex++;return refs[index]??={current:initial};}},
    '@/lib/stores/flowStore':{useFlowStore:hook},'./MaskEditor':{MaskEditor:'MaskEditor'},'./ModelSelect':{ModelSelect:'ModelSelect'},'./SendToFigmaButton':{SendToFigmaButton:'SendToFigmaButton'},'./FalCostEstimate':{__esModule:true,default:'Cost'},
    '@/lib/utils/download':{downloadFromUrl(){}},'@/lib/utils/sound':{playSuccessSound(){}}};
  const loadedApi = load('src/components/canvas/nodes/MaskGenPanel.tsx',deps);
  return{store,first,second,original,render(connectedImage=original){stateIndex=0;refIndex=0;return elements(loadedApi.MaskGenPanel({id:'node',data:store.nodes[0].data,connectedImage,sourceSlotRef:{current:null},promptSlotRef:{current:null}}));}};
}

test('version picker compares against the original, restores the selected downstream output, and branches from that version',async()=>{
  const documentBefore=globalThis.document,fetchBefore=globalThis.fetch;
  const propagated=[],requests=[];globalThis.document={dispatchEvent:event=>propagated.push(event.detail)};
  globalThis.fetch=async(url,options)=>{requests.push(JSON.parse(options.body));return Response.json({status:'pending',requestId:'request'});};
  try{
    const harness=panelHarness();let tree=harness.render();
    const compare=tree.find(node=>typeof node.type==='function'&&node.type.name==='MaskCompare');
    assert.equal(compare.props.original,harness.original);assert.equal(compare.props.result,harness.second.imageUrl);
    tree.find(node=>node.type==='select').props.onChange({target:{value:'v1'}});
    assert.equal(harness.store.nodes[0].data.outputImageUrl,harness.first.imageUrl);
    assert.equal(harness.store.nodes[0].data.maskOriginalUrl,harness.original);
    assert.equal(propagated.at(-1).imageUrl,harness.first.imageUrl);
    tree=harness.render();const generate=tree.find(node=>node.type==='button'&&elements(node).some(child=>child.type==='Cost'));
    assert.equal(generate.props.disabled,false);await generate.props.onClick();
    assert.equal(requests[0].baseVersionId,'v1');assert.equal(requests[0].imageUrl,harness.first.imageUrl);
    assert.equal(requests[0].originalImageUrl,harness.original);assert.equal(harness.store.nodes[0].data.maskVersions.length,2);
  }finally{globalThis.document=documentBefore;globalThis.fetch=fetchBefore;}
});

test('status finalizes masked pixels before storage and keeps actual provider billing',async()=>{
  const updates=[],uploaded=[];
  const db={auth:{getUser:async()=>({data:{user:{id:'user'}}})},from(){const q={select(){return q;},eq(){return q;},update(v){updates.push(v);return q;},
    maybeSingle:async()=>({data:{id:'gen',status:'processing',parameters:{endpoint:helper.MASK_ENDPOINT,operation:'mask',maskComposite:{sourceRef:'gcs:base',maskRef:'gcs:mask',work:helper.maskWorkingSize(32,24)}}}}),
    then(resolve){return Promise.resolve({error:null}).then(resolve);}};return q;}};
  let finalized=false;
  const {GET}=load('src/app/api/fal/status/[requestId]/route.ts',{
    'next/server':{NextResponse:{json:Response.json}},'@/lib/supabase/server':{createClient:async()=>db},
    '@fal-ai/client':{fal:{config(){},queue:{status:async()=>({status:'COMPLETED'})}}},
    '@/lib/gcs':{getSignedReadUrl:async()=> 'https://stored.test/masked.png'},
    '@/lib/mediaDerivatives':{uploadMediaToGCS:async(bytes,key,mime)=>{uploaded.push({bytes,key,mime});return 'gcs:masked.png';}},
    '@/lib/maskGenerationServer':{finishMaskImage:async(generated,source)=>{assert.equal(generated.toString(),'provider');assert.equal(source.sourceRef,'gcs:base');finalized=true;return{buffer:Buffer.from('preserved'),width:32,height:24};}},
    '@/lib/falResult':{fetchFalQueueResult:async()=>({billableUnits:.071,data:{images:[{url:'https://fal.test/result.webp',content_type:'image/webp',width:2048,height:2048}]}}),
      getFalBillingColumns:async(endpoint,units)=>{assert.equal(endpoint,helper.MASK_ENDPOINT);assert.equal(units,.071);return{fal_cost_usd:units};},
      mergeFalBillingParameters:(parameters,billing)=>({...parameters,falBilling:billing}),persistFalBillingBestEffort:async(billing,persist)=>persist(billing)},
    '@/lib/generationFailures':{},'@/lib/falRecovery':{},
  });
  const oldFetch=globalThis.fetch;globalThis.fetch=async()=>new Response('provider');
  try{
    const response=await GET({nextUrl:new URL('https://glide.test/status/request?mediaType=image')},{params:Promise.resolve({requestId:'request'})});
    assert.equal(response.status,200);assert.ok(finalized);assert.equal(uploaded[0].bytes.toString(),'preserved');
    assert.equal(uploaded[0].mime,'image/png');assert.equal(updates[0].width,32);assert.equal(updates[0].height,24);
    assert.equal(updates[0].parameters.operation,'mask');assert.deepEqual(updates[1],{fal_cost_usd:.071});
  }finally{globalThis.fetch=oldFetch;}
});

test('painted area and a meaningful prompt are required; changing the connected source does not overwrite the original',()=>{
  const savedDocument=globalThis.document;globalThis.document={dispatchEvent(){}};
  try{
    const harness=panelHarness();harness.store.nodes[0].data.maskDraft=undefined;
    let tree=harness.render();assert.equal(tree.find(node=>node.type==='button'&&elements(node).some(child=>child.type==='Cost')).props.disabled,true);
    harness.store.nodes[0].data.maskDraft={baseImageUrl:harness.second.imageUrl,drawing:draw()};
    harness.store.nodes[0].data.prompt='a';tree=harness.render();
    assert.equal(tree.find(node=>node.type==='button'&&elements(node).some(child=>child.type==='Cost')).props.disabled,true);
    tree.find(node=>node.type==='select').props.onChange({target:{value:''}});
    assert.equal(harness.store.nodes[0].data.outputImageUrl,harness.original);
    assert.equal(harness.store.nodes[0].data.maskOriginalUrl,harness.original);
    assert.equal(harness.store.nodes[0].data.maskVersions.length,2);
    const newSource='https://storage.googleapis.com/within-glide/user/new-source.png';
    tree=harness.render(newSource);
    assert.equal(harness.store.nodes[0].data.maskOriginalUrl,harness.original);
    tree.find(node=>node.type==='button'&&node.props.children==='Use connected image as original').props.onClick();
    assert.equal(harness.store.nodes[0].data.maskOriginalUrl,newSource);
    assert.equal(harness.store.nodes[0].data.maskVersions.length,2);
    tree=harness.render(newSource);
    tree.find(node=>node.type==='select').props.onChange({target:{value:'v1'}});
    assert.equal(harness.store.nodes[0].data.maskOriginalUrl,harness.original);
  }finally{globalThis.document=savedDocument;}
});
