import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import ts from 'typescript';
import { PGlite } from '@electric-sql/pglite';
const require=createRequire(import.meta.url);
function load(file,deps={},cache=new Map()) {
 file=path.normalize(file);if(cache.has(file))return cache.get(file).exports;
 const loaded={exports:{}};cache.set(file,loaded);
 const {outputText}=ts.transpileModule(readFileSync(file,'utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022,esModuleInterop:true}});
 new Function('require','module','exports',outputText)(name=>{
  if(name in deps)return deps[name];if(name==='server-only')return {};
  if(name.startsWith('@/'))return load(`src/${name.slice(2)}.ts`,deps,cache);
  if(name.startsWith('.'))return load(path.join(path.dirname(file),`${name}.ts`),deps,cache);
  return require(name);
 },loaded,loaded.exports);return loaded.exports;
}
const user='11111111-1111-4111-8111-111111111111',other='99999999-9999-4999-8999-999999999999',session='22222222-2222-4222-8222-222222222222',generation='33333333-3333-4333-8333-333333333333',edited='44444444-4444-4444-8444-444444444444';
const original=`gcs:refs/${user}/original.png`;
function harness(extra={}) {
 const tables={image_editor_assets:[],chat_sessions:[{id:session,user_id:user}],flows:[],generations:[{id:generation,user_id:user,source_type:'chat',source_id:session,node_id:null,media_type:'image',status:'completed',media_url:original,model:'model'}],...extra};
 const db={auth:{getUser:async()=>({data:{user:{id:user}}})},from(table){
  const filters=[];let changes,selection,range;
  const matches=row=>filters.every(([k,v])=> k.startsWith('parameters->>')?row.parameters?.[k.slice(13)]===v:row[k]===v);
  const q={select(){return q;},eq(k,v){filters.push([k,v]);return q;},order(){return q;},range(a,b){range=[a,b];return q;},update(value){changes=value;return q;},
   insert(value){const row={id:crypto.randomUUID(),...value};tables[table].push(row);selection=row;return q;},
   upsert(value){if(!tables[table].some(row=>row.user_id===value.user_id&&row.asset_key===value.asset_key))tables[table].push({created_at:new Date().toISOString(),updated_at:new Date().toISOString(),favorite_version_id:null,...value});return q;},
   async maybeSingle(){return run(true);},async single(){return run(true);},then(resolve,reject){return Promise.resolve(run()).then(resolve,reject);}};
  function run(single=false){const rows=selection?[selection]:tables[table].filter(matches);if(changes)rows.forEach(row=>Object.assign(row,changes));return {data:single?rows[0]??null:range?rows.slice(range[0],range[1]+1):rows,error:null};}
  return q;
 }};
 const deps={'@/lib/supabase/server':{createClient:async()=>db,createAdminClient:()=>db},'@/lib/gcs':{signGcsRef:async ref=>`signed:${ref}`},'next/server':{NextResponse:{json:Response.json}}};
 return {db,tables,server:load('src/lib/mediaImageEditorServer.ts',deps),route:load('src/app/api/image-editor/assets/route.ts',deps)};
}
const request=body=>({json:async()=>body});
function job(asset,id=edited,extra={}) {return {id,user_id:user,source_type:asset.source_type,source_id:asset.source_id,node_id:asset.node_id,media_url:`gcs:${user}/${id}.png`,status:'completed',created_at:new Date().toISOString(),parameters:{operation:'image-edit',imageEditorAssetId:asset.id,imageEditVersion:{id,originalImageUrl:original,baseImageUrl:original,prompt:'Change cap',createdAt:new Date().toISOString()}},...extra};}
test('gallery editor identity is durable and resolves the generation owner and billing context',async()=>{
 const h=harness();const first=await h.server.resolveMediaEditorAsset(h.db,user,{generationId:generation},true);
 const second=await h.server.resolveMediaEditorAsset(h.db,user,{generationId:generation},true);
 assert.equal(first.id,second.id);assert.equal(h.tables.image_editor_assets.length,1);assert.equal(first.source_type,'chat');assert.equal(first.source_id,session);assert.equal(first.generation_id,generation);
 const scope=await h.server.requireEditorScope(h.db,user,{assetId:first.id,sourceId:'forged',nodeId:'forged'});
 assert.equal(scope.sourceId,session);assert.equal(scope.nodeId,first.node_id);
});
test('canvas gallery editing retains its flow, node and brand-required authorization',async()=>{
 const h=harness({flows:[{id:session,user_id:user,client_id:'brand'}]});Object.assign(h.tables.generations[0],{source_type:'canvas',node_id:'node'});
 const asset=await h.server.resolveMediaEditorAsset(h.db,user,{generationId:generation},true);
 assert.equal(asset.source_type,'canvas');assert.equal(asset.node_id,'node');
 h.tables.flows[0].client_id=null;
 await assert.rejects(h.server.requireMediaEditorAsset(h.db,user,asset.id),/Choose a client/);
});
test('uploads use one stable record across signed URL rotation and chat session changes',async()=>{
 const h=harness();const first=await h.server.resolveMediaEditorAsset(h.db,user,{imageUrl:original},true);
 const signed=`https://storage.googleapis.com/within-glide/refs/${user}/original.png?X-Goog-Signature=rotated`;
 const second=await h.server.resolveMediaEditorAsset(h.db,user,{imageUrl:signed,sessionId:session},true);
 assert.equal(first.id,second.id);assert.equal(first.generation_id,null);assert.equal(h.tables.image_editor_assets.length,1);
});
test('foreign generations, video, arbitrary references and unknown sessions cannot open an editor',async()=>{
 for(const changes of [{user_id:other},{media_type:'video'},{status:'processing'}]){
  const h=harness();Object.assign(h.tables.generations[0],changes);await assert.rejects(h.server.resolveMediaEditorAsset(h.db,user,{generationId:generation},true));assert.equal(h.tables.image_editor_assets.length,0);
 }
 const h=harness();for(const imageUrl of [`gcs:${other}/image.png`,'https://v3.fal.media/files/other/image.png','http://127.0.0.1/secret'])await assert.rejects(h.server.resolveMediaEditorAsset(h.db,user,{imageUrl,sessionId:session},true));
 await assert.rejects(h.server.resolveMediaEditorAsset(h.db,user,{imageUrl:original,sessionId:other},true));
 assert.equal(await h.server.resolveMediaEditorAsset(h.db,user,{imageUrl:'https://v3.fal.media/files/legacy/reference.png'}),null);
});
test('asset history excludes other images and owners; only its completed versions can be signed',async()=>{
 const h=harness();const asset=await h.server.resolveMediaEditorAsset(h.db,user,{generationId:generation},true);
 const valid=job(asset);h.tables.generations.push(valid,job(asset,'foreign',{user_id:other}),job(asset,'pending',{status:'processing'}),{...job(asset,'wrong'),parameters:{operation:'image-edit',imageEditVersion:{originalImageUrl:'gcs:other.png'}}});
 const jobs=await h.server.mediaEditorJobs(h.db,user,asset);assert.deepEqual(jobs.map(j=>j.id),[edited,'pending']);
 const scope=await h.server.requireEditorScope(h.db,user,{assetId:asset.id});
 assert.equal((await h.server.requireAssetImages(h.db,user,scope,[original,valid.media_url])).length,2);
 await assert.rejects(h.server.requireAssetImages(h.db,user,scope,[`gcs:${user}/unrelated.png`]),/does not belong/);
 await assert.rejects(h.server.requireAssetImages(h.db,user,scope,[`gcs:${user}/pending.png`]),/does not belong/);
 await assert.rejects(h.server.requireMediaEditorAsset(h.db,other,asset.id),/not found/);
});
test('favorites persist, can select original or latest, and reject another image’s version',async()=>{
 const h=harness();const opened=await (await h.route.POST(request({action:'open',target:{generationId:generation}}))).json();
 const asset=opened.asset;h.tables.generations.push(job(asset));
 for(const favoriteVersionId of [edited,'original',null]){
  const response=await h.route.PATCH(request({assetId:asset.id,favoriteVersionId}));assert.equal(response.status,200);assert.equal((await response.json()).asset.favorite_version_id,favoriteVersionId);
 }
 const bad=await h.route.PATCH(request({assetId:asset.id,favoriteVersionId:other}));assert.equal(bad.status,403);assert.equal(h.tables.image_editor_assets[0].favorite_version_id,null);
 const lookup=await (await h.route.POST(request({action:'lookup',targets:[{generationId:generation}]}))).json();assert.equal(lookup.entries[0].record.jobs.length,1);
});
test('completed edits reopen the same asset and unauthenticated requests do not read/write it',async()=>{
 const h=harness();const asset=await h.server.resolveMediaEditorAsset(h.db,user,{generationId:generation},true);h.tables.generations.push({...job(asset),media_type:'image'});
 assert.equal((await h.server.resolveMediaEditorAsset(h.db,user,{generationId:edited},true)).id,asset.id);
 h.db.auth.getUser=async()=>({data:{user:null}});
 assert.equal((await h.route.POST(request({action:'open',target:{generationId:generation}}))).status,401);
 assert.equal((await h.route.PATCH(request({assetId:asset.id,favoriteVersionId:'original'}))).status,401);
});
test('database policy prevents cross-user reads and browser writes to trusted editor scope',async t=>{
 const db=new PGlite();t.after(()=>db.close());
 await db.exec(`CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role BYPASSRLS; CREATE SCHEMA auth;
 CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT nullif(current_setting('app.user_id',true),'')::uuid $$;
 GRANT USAGE ON SCHEMA auth TO authenticated;
 CREATE TABLE auth.users(id uuid PRIMARY KEY);CREATE TABLE generations(id uuid PRIMARY KEY,user_id uuid,parameters jsonb);
 INSERT INTO auth.users VALUES ('${user}'),('${other}');`);
 await db.exec(readFileSync('supabase/migrations/022_media_image_editor.sql','utf8'));
 await db.query("INSERT INTO image_editor_assets(user_id,asset_key,source_type,source_id,node_id,original_image_url,model) VALUES ($1,repeat('a',64),'chat',$3,'node','owned','model'),($2,repeat('b',64),'chat',$3,'node','foreign','model')",[user,other,session]);
 await db.exec(`SET ROLE authenticated; SET app.user_id='${user}';`);
 assert.deepEqual((await db.query('SELECT original_image_url FROM image_editor_assets')).rows,[{original_image_url:'owned'}]);
 await assert.rejects(db.query("UPDATE image_editor_assets SET source_id=$1",[other]),/permission denied/);
 await assert.rejects(db.query("INSERT INTO image_editor_assets(user_id,asset_key,source_type,source_id,node_id,original_image_url,model) VALUES ($1,repeat('c',64),'chat',$2,'node','injected','model')",[user,session]),/permission denied/);
});
