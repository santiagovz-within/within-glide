import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import ts from 'typescript';
const require = createRequire(import.meta.url);
function load(file, deps) {
 const output = ts.transpileModule(readFileSync(file,'utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText;
 const loaded={exports:{}};
 new Function('require','module','exports',output)(name=>name in deps?deps[name]:require(name),loaded,loaded.exports);
 return loaded.exports;
}
class FlowClientError extends Error {constructor(message,status=400){super(message);this.status=status;}}
class ProviderImageError extends Error {constructor(message,status=400){super(message);this.status=status;}}
const policy={id:'fixture',version:'v1',maxBytes:100,formats:['png','webp'],geometry:'preserve',alpha:'preserve',limitSource:'application'};
const fail=code=>Object.assign(new Error(String(code)),{code});
function harness({changed=false, prepareError, initial}={}) {
 let sequence=1,preparations=0;
 const files=new Map(),calls=[];
 const add=(name,bytes,metadata={})=>{
  const value={bytes:Buffer.from(bytes),metadata:{name,size:String(bytes.length),generation:String(sequence++),metageneration:'1',contentType:'image/png',timeCreated:new Date().toISOString(),...metadata}};
  files.set(name,value);return value;
 };
 add('owner/refs/image.png',Buffer.from('original'),initial);
 const bucket={file(name,options={}) {
  const current=()=>{const value=files.get(name);if(!value)throw fail(404);if(options.generation&&String(options.generation)!==String(value.metadata.generation))throw fail(404);return value;};
  const check=(p=options.preconditionOpts)=>{const value=files.get(name);
   if(p?.ifGenerationMatch!==undefined&&String(p.ifGenerationMatch)!==String(value?.metadata.generation??0))throw fail(412);
   if(p?.ifMetagenerationMatch!==undefined&&String(p.ifMetagenerationMatch)!==String(value?.metadata.metageneration??0))throw fail(412);
  };
  return {name,get metadata(){return files.get(name)?.metadata??{};},
   getMetadata:async()=>{calls.push(['metadata',name,options]);return [{...current().metadata}];},
   createReadStream:()=>{calls.push(['read',name,options]);return Readable.from([current().bytes]);},
   getSignedUrl:async()=>{current();calls.push(['sign',name,options]);return [`https://storage.googleapis.com/within-glide/${name}?generation=${options.generation}`];},
   save:async(bytes,saveOptions)=>{calls.push(['save',name,saveOptions.preconditionOpts]);check(saveOptions.preconditionOpts);add(name,bytes,saveOptions.metadata);},
   setMetadata:async metadata=>{check();const value=current();value.metadata={...value.metadata,...metadata,metageneration:String(Number(value.metadata.metageneration)+1)};return [value.metadata];},
   delete:async()=>{check();calls.push(['delete',name]);files.delete(name);},
  };
 },getFiles:async({prefix})=>[[...files.keys()].filter(name=>name.startsWith(prefix)).map(name=>bucket.file(name)),{}]};
 const helper=load('src/lib/providerImages.ts',{
  'server-only':{},'@/lib/flowClients':{FlowClientError},'@/lib/gcs':{getImageUploadBucket:()=>bucket},
  '@/lib/imageUploadProcessing':{withImageUploadProcessingSlot:operation=>operation()},
  '@/lib/providerImageProcessing':{ProviderImageError,prepareProviderImageBytes:async(input)=>{
   preparations++;if(prepareError)throw prepareError;
   return{bytes:changed?Buffer.from('webp'):input,changed,contentType:changed?'image/webp':'image/png',extension:changed?'webp':'png',width:9088,height:7268,sourceWidth:9088,sourceHeight:7268,lossless:true};
  }},
 });
 return {helper,files,calls,add,bucket,get preparations(){return preparations;}};
}

test('private references and URLs are owner/host checked before signing or fetching',async()=>{
 const h=harness();
 for(const source of ['gcs:other/refs/image.png','gcs:_temporary/provider-inputs/v1/other/image.webp','https://storage.googleapis.com/another-bucket/owner/refs/image.png','https://storage.googleapis.com/within-glide/other/image.png','http://fal.media/a.png','https://fal.media.evil.test/a.png','https://127.0.0.1/image.png','https://fal.media:123/image.png','https://user@fal.media/image.png','gcs:owner/../other/image.png']){
  await assert.rejects(h.helper.prepareProviderImage('owner',source,policy),error=>error.status===403);
 }
 assert.equal(h.calls.length,0);
});

test('compatible originals are reused with generation-bound reads and URLs',async()=>{
 const h=harness();
 const result=await h.helper.prepareProviderImage('owner','gcs:owner/refs/image.png',policy);
 assert.equal(result.ref,'gcs:owner/refs/image.png');assert.equal(result.temporary,false);
 assert.match(result.url,/generation=1$/);
 assert.deepEqual(h.calls.find(c=>c[0]==='read'&&c[1]==='owner/refs/image.png')[2],{generation:'1'});
 assert.equal(h.files.get('owner/refs/image.png').bytes.toString(),'original');
 assert.equal(h.calls.filter(c=>c[0]==='save'&&c[1].endsWith('.png')).length,0);
 assert.equal(h.preparations,1);
 await h.helper.prepareProviderImage('owner','gcs:owner/refs/image.png',policy);
 assert.equal(h.preparations,1,'the validated original cache avoids another decode');
});

test('converted copies are deduplicated, cached, refreshed, and never replace originals',async()=>{
 const h=harness({changed:true});
 const [a,b]=await Promise.all(Array.from({length:2},()=>h.helper.prepareProviderImage('owner','gcs:owner/refs/image.png',policy)));
 assert.equal(a.ref,b.ref);assert.equal(a.temporary,true);assert.match(a.ref,/^gcs:_temporary\/provider-inputs\/v1\/owner\/[a-f0-9]+\.webp$/);
 assert.equal(h.preparations,1);assert.equal(h.files.get('owner/refs/image.png').bytes.toString(),'original');
 const object=h.files.get(a.ref.slice(4));const oldMeta=object.metadata.metageneration;
 const next=await h.helper.prepareProviderImage('owner','gcs:owner/refs/image.png',policy);
 assert.equal(next.ref,a.ref);assert.equal(h.preparations,1);assert.notEqual(object.metadata.metageneration,oldMeta);
 assert.ok(Date.parse(object.metadata.customTime)>Date.now()-60_000);
 await h.helper.prepareProviderImage('owner',a.url,policy);
 assert.equal(h.preparations,1,'the central guard reuses a geometry-aware route’s prepared input');
});

test('cache identity includes the entire policy and immutable source generation',async()=>{
 const h=harness({changed:true});
 const first=await h.helper.prepareProviderImage('owner','gcs:owner/refs/image.png',policy);
 const second=await h.helper.prepareProviderImage('owner','gcs:owner/refs/image.png',{...policy,maxBytes:50});
 assert.notEqual(first.ref,second.ref);
 h.add('owner/refs/image.png',Buffer.from('updated'));
 const third=await h.helper.prepareProviderImage('owner','gcs:owner/refs/image.png',policy);
 assert.notEqual(third.ref,first.ref);assert.equal(h.preparations,3);
});

test('oversized sources and native validation errors fail before provider copies are written',async()=>{
 const large=harness({initial:{size:String(384*1024*1024+1)}});
 await assert.rejects(large.helper.prepareProviderImage('owner','gcs:owner/refs/image.png',policy),error=>error.status===413);
 assert.equal(large.preparations,0);assert.equal(large.calls.some(c=>c[0]==='read'),false);
 const invalid=harness({prepareError:new ProviderImageError('Invalid mask.',422)});
 await assert.rejects(invalid.helper.prepareProviderImage('owner','gcs:owner/refs/image.png',policy),error=>error instanceof FlowClientError&&error.status===422&&error.message==='Invalid mask.');
 assert.equal(invalid.calls.some(c=>c[0]==='save'),false);
});

test('external image reads forbid redirects and use a finite body deadline',async t=>{
 const h=harness({changed:true});
 t.mock.method(globalThis,'fetch',async(url,options)=>{
  assert.equal(url,'https://v3.fal.media/files/image.png');assert.equal(options.redirect,'error');assert.ok(options.signal);
  return new Response('external',{headers:{'Content-Type':'image/png'}});
 });
 const result=await h.helper.prepareProviderImage('owner','https://v3.fal.media/files/image.png',policy);
 assert.equal(result.temporary,true);
 await h.helper.prepareProviderImage('owner','https://v3.fal.media/files/image.png',policy);
 assert.equal(h.preparations,1,'content hashes reuse an external source after a bounded read');
});

test('inline preparation returns bounded provider bytes without persistent copies',async()=>{
 const h=harness({changed:true});
 const result=await h.helper.prepareProviderInlineImage('owner','gcs:owner/refs/image.png',policy);
 assert.equal(result.inlineData.data,Buffer.from('webp').toString('base64'));assert.equal(result.inlineData.mimeType,'image/webp');
 assert.equal(result.sizeBytes,4);assert.deepEqual([result.width,result.height],[9088,7268]);
 assert.equal(h.calls.some(c=>c[0]==='save'),false);
});

test('cleanup deletes only expired owned cache entries and respects metadata races',async()=>{
 const h=harness(),prefix='_temporary/provider-inputs/v1/owner/';
 const old=new Date(Date.now()-8*86400_000).toISOString();
 const meta={customTime:old,metadata:{providerCacheSchema:'1',providerOwner:'owner'}};
 h.add(`${prefix}expired.webp`,'old',meta);h.add(`${prefix}active.webp`,'new',{...meta,customTime:new Date().toISOString()});
 h.add(`${prefix}untrusted.webp`,'manual',{customTime:old});h.add('_temporary/provider-inputs/v1/other/private.webp','other',{...meta,metadata:{providerCacheSchema:'1',providerOwner:'other'}});
 assert.equal(await h.helper.cleanupProviderImageCache('owner',true),1);
 assert.equal(h.files.has(`${prefix}expired.webp`),false);assert.equal(h.files.has(`${prefix}active.webp`),true);
 assert.equal(h.files.has(`${prefix}untrusted.webp`),true);assert.equal(h.files.has('owner/refs/image.png'),true);
 // Cache use updates metadata after cleanup’s listing snapshot: a stale delete must fail.
 const raced=h.add(`${prefix}raced.webp`,'old',meta);
 const originalFile=h.bucket.file;
 h.bucket.file=(name,options)=>{
  const file=originalFile(name,options);
  if(name.endsWith('raced.webp')&&options?.preconditionOpts){raced.metadata={...raced.metadata,metageneration:'2',customTime:new Date().toISOString()};}
  return file;
 };
 assert.equal(await h.helper.cleanupProviderImageCache('owner',true),0);
 assert.equal(h.files.has(`${prefix}raced.webp`),true);
});

test('generation-pinned incoming URLs cannot silently switch to a newer source',async()=>{
 const h=harness();
 await assert.rejects(h.helper.prepareProviderImage('owner','https://storage.googleapis.com/within-glide/owner/refs/image.png?generation=999',policy),error=>error.status===503);
 assert.equal(h.preparations,0);
 assert.equal(h.calls[0][2].generation,'999');
});

test('Supabase storage URLs require the configured project and the current owner prefix',async t=>{
 const previous=process.env.NEXT_PUBLIC_SUPABASE_URL;
 process.env.NEXT_PUBLIC_SUPABASE_URL='https://project.supabase.co';
 t.after(()=>{if(previous===undefined)delete process.env.NEXT_PUBLIC_SUPABASE_URL;else process.env.NEXT_PUBLIC_SUPABASE_URL=previous;});
 const h=harness();let fetches=0;
 t.mock.method(globalThis,'fetch',async()=>{fetches++;return new Response('image');});
 await assert.rejects(h.helper.prepareProviderImage('owner','https://project.supabase.co/storage/v1/object/public/images/other/image.png',policy),error=>error.status===403);
 await assert.rejects(h.helper.prepareProviderImage('owner','https://another.supabase.co/storage/v1/object/public/images/owner/image.png',policy),error=>error.status===403);
 assert.equal(fetches,0);
 await h.helper.prepareProviderImage('owner','https://project.supabase.co/storage/v1/object/public/images/owner/image.png',policy);
 assert.equal(fetches,1);
});

test('external declared sizes are rejected before decoding or writing a copy',async t=>{
 const h=harness();
 t.mock.method(globalThis,'fetch',async()=>new Response('small',{headers:{'Content-Length':String(384*1024*1024+1)}}));
 await assert.rejects(h.helper.prepareProviderImage('owner','https://fal.media/image.png',policy),error=>error.status===413);
 assert.equal(h.preparations,0);assert.equal(h.calls.some(c=>c[0]==='save'),false);
});

test('a missing cached image is rebuilt and its surviving stale manifest is conditionally replaced',async()=>{
 const h=harness({changed:true});
 const first=await h.helper.prepareProviderImage('owner','gcs:owner/refs/image.png',policy);
 const path=first.ref.slice(4),manifestPath=path.replace(/\.webp$/,'.json');
 const previousManifest={...h.files.get(manifestPath).metadata};
 const previousImageGeneration=h.files.get(path).metadata.generation;
 h.files.delete(path);
 const rebuilt=await h.helper.prepareProviderImage('owner','gcs:owner/refs/image.png',policy);
 assert.equal(rebuilt.ref,first.ref);assert.equal(h.preparations,2);
 const currentImage=h.files.get(path),record=JSON.parse(h.files.get(manifestPath).bytes.toString());
 assert.notEqual(currentImage.metadata.generation,previousImageGeneration);
 assert.equal(record.result.generation,currentImage.metadata.generation);
 const replacement=h.calls.filter(call=>call[0]==='save'&&call[1]===manifestPath).at(-1);
 assert.equal(replacement[2].ifGenerationMatch,previousManifest.generation);
 assert.equal(replacement[2].ifMetagenerationMatch,previousManifest.metageneration);
 await h.helper.prepareProviderImage('owner','gcs:owner/refs/image.png',policy);
 assert.equal(h.preparations,2,'the repaired manifest must serve the next cache hit without encoding again');
});

test('retention refresh conflicts keep valid cache hits, including already-prepared input URLs',async()=>{
 const h=harness({changed:true});
 const result=await h.helper.prepareProviderImage('owner','gcs:owner/refs/image.png',policy);
 const path=result.ref.slice(4),originalFile=h.bucket.file;
 let conflicts=0,shouldConflict=true;
 h.bucket.file=(name,options)=>{
  const file=originalFile(name,options);
  if(name===path&&options?.preconditionOpts){
   const setMetadata=file.setMetadata;
   file.setMetadata=async metadata=>{
    if(shouldConflict){
     shouldConflict=false;conflicts++;
     const current=h.files.get(path);
     current.metadata={...current.metadata,customTime:new Date().toISOString(),metageneration:String(Number(current.metadata.metageneration)+1)};
    }
    return setMetadata(metadata);
   };
  }
  return file;
 };
 const fromOriginal=await h.helper.prepareProviderImage('owner','gcs:owner/refs/image.png',policy);
 assert.equal(fromOriginal.ref,result.ref);assert.equal(h.preparations,1);assert.equal(conflicts,1);
 shouldConflict=true;
 const fromPrepared=await h.helper.prepareProviderImage('owner',result.url,policy);
 assert.equal(fromPrepared.ref,result.ref);assert.equal(h.preparations,1);assert.equal(conflicts,2);
});

test('a concurrent valid manifest repair wins over our stale replacement attempt',async()=>{
 const h=harness({changed:true});
 const result=await h.helper.prepareProviderImage('owner','gcs:owner/refs/image.png',policy);
 const path=result.ref.slice(4),manifestPath=path.replace(/\.webp$/,'.json');
 h.files.delete(path);
 const originalFile=h.bucket.file;
 let repaired=false,winningGeneration;
 h.bucket.file=(name,options)=>{
  const file=originalFile(name,options);
  if(name===manifestPath){
   const save=file.save;
   file.save=async(bytes,saveOptions)=>{
    if(!repaired&&saveOptions.preconditionOpts?.ifGenerationMatch!==0){
     repaired=true;
     // Another instance publishes the same valid immutable result after our
     // metadata snapshot. The stale conditional write must not overwrite it.
     winningGeneration=h.add(name,bytes,saveOptions.metadata).metadata.generation;
    }
    return save(bytes,saveOptions);
   };
  }
  return file;
 };
 await h.helper.prepareProviderImage('owner','gcs:owner/refs/image.png',policy);
 assert.equal(repaired,true);
 assert.equal(h.files.get(manifestPath).metadata.generation,winningGeneration);
 await h.helper.prepareProviderImage('owner','gcs:owner/refs/image.png',policy);
 assert.equal(h.preparations,2);
});
