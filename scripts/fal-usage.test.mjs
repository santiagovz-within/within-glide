import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { randomUUID, generateKeyPairSync, sign, createHash } from 'node:crypto';
import ts from 'typescript';
import { PGlite } from '@electric-sql/pglite';
const require=createRequire(import.meta.url);
function load(file,deps={},globals={}) {
 const m={exports:{}};const {outputText}=ts.transpileModule(readFileSync(new URL('../'+file,import.meta.url),'utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022,esModuleInterop:true}});
 new Function('require','module','exports',...Object.keys(globals),outputText)(n=>n==='server-only'?{}:n in deps?deps[n]:require(n),m,m.exports,...Object.values(globals));return m.exports;
}
const user=randomUUID(),other=randomUUID(),brand=randomUUID(),flow=randomUUID();
async function database(beforeUsageMigration){
 const db=new PGlite();
 await db.exec(`CREATE ROLE anon;CREATE ROLE authenticated;CREATE ROLE service_role;CREATE SCHEMA auth;
 CREATE TABLE auth.users(id uuid PRIMARY KEY); CREATE TABLE profiles(id uuid PRIMARY KEY,approved boolean DEFAULT true,is_admin boolean DEFAULT false);
 CREATE TABLE clients(id uuid PRIMARY KEY,name text);
 CREATE TABLE generations(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),user_id uuid,client_id uuid,source_type text,source_id text,node_id text,created_at timestamptz DEFAULT now(),status text,fal_request_id text,fal_cost_usd numeric,parameters jsonb);
 CREATE TABLE realtime_usage(user_id uuid,usage_date date,cost_usd numeric,request_count integer,PRIMARY KEY(user_id,usage_date));
 INSERT INTO auth.users VALUES('${user}'),('${other}');INSERT INTO profiles(id) VALUES('${user}'),('${other}');INSERT INTO clients VALUES('${brand}','Brand');`);
 await db.exec(readFileSync(new URL('../supabase/migrations/020_daily_budgets.sql',import.meta.url),'utf8'));
 if(beforeUsageMigration)await beforeUsageMigration(db);
 await db.exec(readFileSync(new URL('../supabase/migrations/021_fal_usage_attribution.sql',import.meta.url),'utf8'));
 return db;
}
test('usage migration backfills existing generations with text source IDs without losing attribution',async()=>{
 const id=randomUUID(),source='legacy-gallery-source';
 const db=await database(async db=>{
  await db.query('INSERT INTO generations(user_id,client_id,source_type,source_id,node_id,fal_request_id) VALUES($1,$2,$3,$4,$5,$6)',[user,brand,'gallery',source,'node','legacy-job']);
  await db.query('SELECT glide_reserve_budget($1,$2,$3,$4,$5)',[user,id,'fal-ai/nano-banana-2/edit',.1,.1]);
  await db.query('UPDATE daily_budget_ledger SET provider_request_id=$1 WHERE id=$2',['legacy-job',id]);
 });try{
  const row=(await db.query('SELECT client_id,source_type,source_id,node_id,operation FROM daily_budget_ledger WHERE id=$1',[id])).rows[0];
  assert.deepEqual(row,{client_id:brand,source_type:'gallery',source_id:source,node_id:'node',operation:'generation'});
 }finally{await db.close()}
});
test('usage migration preserves per-user reservations, binds requests idempotently and rejects reassignment',async()=>{
 const db=await database();try{
  const id=randomUUID();await db.query('SELECT glide_reserve_budget($1,$2,$3,$4,$5)',[user,id,'fal-ai/sam-3/image',.01,.01]);
  await db.query('UPDATE daily_budget_ledger SET client_id=$1,source_type=$2,source_id=$3,operation=$4 WHERE id=$5',[brand,'canvas',flow,'object-segmentation',id]);
  for(let i=0;i<2;i++)await db.query('SELECT glide_bind_fal_request($1,$2,$3)',[id,user,'sam-job']);
  await assert.rejects(db.query('SELECT glide_bind_fal_request($1,$2,$3)',[id,other,'sam-job']));
  await assert.rejects(db.query('SELECT glide_bind_fal_request($1,$2,$3)',[id,user,'foreign-job']));
  const row=(await db.query('SELECT * FROM daily_budget_ledger')).rows[0];assert.equal(row.client_id,brand);assert.equal(row.provider_request_id,'sam-job');
  await db.exec('SET ROLE authenticated');await assert.rejects(db.query('SELECT * FROM daily_budget_ledger'),/permission denied/);
  await assert.rejects(db.query('SELECT glide_bind_fal_request($1,$2,$3)',[id,user,'tampered']),/permission denied/);
 }finally{await db.close()}
});
test('realtime records each admission once, keeps the brand, atomically updates totals, and separates legacy estimates',async()=>{
 const db=await database();try{
  const id=randomUUID();const charge=()=>db.query('SELECT glide_charge_realtime_tracked($1,$2,$3) AS result',[user,id,brand]);
  const results=await Promise.all([charge(),charge(),charge()]);assert.ok(results.every(r=>r.rows[0].result.allowed));
  assert.equal((await db.query('SELECT * FROM realtime_usage_events')).rows.length,1);
  assert.equal((await db.query('SELECT * FROM realtime_usage')).rows[0].request_count,1);
  assert.equal(Number((await db.query('SELECT * FROM realtime_usage_legacy')).rows[0].cost_usd),0);
  await assert.rejects(db.query('SELECT glide_charge_realtime_tracked($1,$2,$3)',[other,id,brand]));
  await assert.rejects(db.query('SELECT glide_charge_realtime_tracked($1,$2,$3)',[user,id,null]));
  await db.query('SELECT glide_charge_realtime($1)',[user]);
  assert.equal(Number((await db.query('SELECT * FROM realtime_usage_legacy')).rows[0].cost_usd),.00388);
  const state=(await db.query('SELECT glide_budget_state($1) AS state',[user])).rows[0].state;assert.equal(state.spentUsd,.00776);
  await db.query('UPDATE realtime_usage SET cost_usd=4 WHERE user_id=$1',[user]);
  const denied=(await db.query('SELECT glide_charge_realtime_tracked($1,$2,$3) AS r',[user,randomUUID(),brand])).rows[0].r;
  assert.equal(denied.allowed,false);assert.equal((await db.query('SELECT * FROM realtime_usage_events')).rows.length,1);
  await db.exec('SET ROLE authenticated');await assert.rejects(db.query('SELECT * FROM realtime_usage_events'),/permission denied/);
 }finally{await db.close()}
});
function billingHarness(){
 const calls=[],events=[];let stampError=false,bindError=false,providerError,price={currency:'USD',unitPrice:.01};
 const rows=new Map();const db={from(){let id,request,statuses,patch;const q={select(){return q},eq(k,v){if(k==='id')id=v;if(k==='provider_request_id')request=v;return q},in(k,v){statuses=v;return q},update(v){patch=v;return q},maybeSingle:async()=>({data:[...rows.values()].find(r=>r.provider_request_id===request),error:null}),then(resolve){const r=rows.get(id);if(r&&(!statuses||statuses.includes(r.status)))Object.assign(r,patch);return Promise.resolve({error:null}).then(resolve)}};return q}};
 const api=load('src/lib/budgetedFal.ts',{
    '@/lib/api/narration': load('src/lib/api/narration.ts'),
  '@/lib/providerImageInputs':{prepareFalImageInput:async(_user,_endpoint,input)=>input},
  '@fal-ai/client':{ApiError:require('@fal-ai/client').ApiError,fal:{queue:{submit:async(endpoint,options)=>{events.push('submit');calls.push({endpoint,options});if(providerError)throw providerError;return{request_id:'job'}}}}},
  '@/lib/supabase/server':{createAdminClient:()=>db},'@/lib/dailyBudgetServer':{reserveDailyBudget:async()=>{const id=randomUUID();rows.set(id,{id,endpoint:'sam',unit_price_usd:price?.unitPrice??null,status:'pending',billable_units:null});events.push('reserve');return id},DailyBudgetError:class extends Error{}},
  '@/lib/falUsage':{resolveFalUsage:async()=>({client_id:brand,operation:'object-segmentation'}),stampFalUsage:async()=>{events.push('stamp');if(stampError)throw new Error('storage')},falUsageWebhookUrl:id=>'https://test.example/callback?usage='+id,bindFalRequest:async(id,_user,request)=>{events.push('bind');if(bindError)throw new Error('storage');rows.get(id).provider_request_id=request}},
  '@/lib/falPricingServer':{getFalEndpointPrice:async()=>price},'@/lib/falPricing':{estimateFalCost:()=>.01},'@/lib/api/models':{getFalPricingRule:()=>undefined},'@/lib/api/music':{MUSIC_MODELS:[],estimateMusicCost:()=>0},
 });
 return{api,calls,events,rows,options:{input:{image_url:'image'},headers:{'X-Fal-Store-IO':'0'},usage:{sourceType:'canvas',sourceId:flow,operation:'object-segmentation'}},setStampError:v=>stampError=v,setBindError:v=>bindError=v,setPrice:v=>price=v,setProviderError:v=>providerError=v};
}
test('every provider submission is durably attributed first, tagged, and linked to a recovery callback',async()=>{
 const h=billingHarness();await h.api.submitBudgetedFal(user,'sam',h.options);
 assert.deepEqual(h.events,['reserve','stamp','submit','bind']);
 assert.equal(h.calls[0].options.usage,undefined);assert.equal(h.calls[0].options.headers['X-Fal-Store-IO'],'0');
 assert.match(h.calls[0].options.headers['X-Fal-Tags'],new RegExp('brand='+brand));assert.ok(h.calls[0].options.webhookUrl);
 h.setStampError(true);await assert.rejects(h.api.submitBudgetedFal(user,'sam',h.options));assert.equal(h.calls.length,1);
 assert.equal([...h.rows.values()].at(-1).status,'failed');
});
test('a storage outage after queue acceptance never submits twice; missing prices keep measured units for reconciliation',async()=>{
 const h=billingHarness();h.setBindError(true);const result=await h.api.submitBudgetedFal(user,'sam',h.options);assert.equal(result.request_id,'job');assert.equal(h.calls.length,1);
 const row=[...h.rows.values()][0];row.provider_request_id='job';row.unit_price_usd=null;h.setPrice(undefined);
 await h.api.settleFalBudget('job',3);assert.equal(row.status,'unpriced');assert.equal(row.billable_units,3);assert.equal(row.cost_usd,null);
 h.setPrice({currency:'USD',unitPrice:.02});await h.api.settleFalBudget('job',null);assert.equal(row.status,'completed');assert.equal(row.cost_usd,.06);
 await h.api.settleFalBudget('job',99);assert.equal(row.cost_usd,.06);
});
test('webhook signatures reject forged bodies, expired timestamps and missing headers',async()=>{
 const {publicKey,privateKey}=generateKeyPairSync('ed25519');let fetches=0;
 const {verifyFalWebhook}=load('src/lib/falWebhookVerification.ts',{}, {fetch:async()=>{fetches++;return Response.json({keys:[publicKey.export({format:'jwk'})]})}});
 const bytes=Buffer.from('{"request_id":"job"}'),timestamp=String(Math.floor(Date.now()/1000));
 const message=Buffer.from(['job','fal-owner',timestamp,createHash('sha256').update(bytes).digest('hex')].join('\n'));
 const headers=new Headers({'x-fal-webhook-request-id':'job','x-fal-webhook-user-id':'fal-owner','x-fal-webhook-timestamp':timestamp,'x-fal-webhook-signature':sign(null,message,privateKey).toString('hex')});
 assert.equal(await verifyFalWebhook(headers,bytes),true);assert.equal(await verifyFalWebhook(headers,bytes),true);assert.equal(fetches,1);
 assert.equal(await verifyFalWebhook(headers,Buffer.from('{}')),false);
 headers.set('x-fal-webhook-timestamp','0');assert.equal(await verifyFalWebhook(headers,bytes),false);assert.equal(await verifyFalWebhook(new Headers(),bytes),false);
});
test('reservation callback tokens cannot be replayed for a different reservation',()=>{
 const {falUsageWebhookUrl,verifyFalUsageCallback}=load('src/lib/falUsage.ts',{'@/lib/supabase/server':{},'@/lib/flowClients':load('src/lib/flowClients.ts')}, {process:{env:{FAL_USAGE_SIGNING_SECRET:'test-only-secret',FAL_USAGE_WEBHOOK_ORIGIN:'https://test.example'}}});
 const id=randomUUID(),url=new URL(falUsageWebhookUrl(id));assert.equal(verifyFalUsageCallback(id,url.searchParams.get('token')),true);
 assert.equal(verifyFalUsageCallback(randomUUID(),url.searchParams.get('token')),false);assert.equal(verifyFalUsageCallback(id,'forged'),false);
});

test('attribution uses the authorized flow brand and stored media ownership, never a supplied brand',async()=>{
 const checks=[];let stored={client_id:brand,source_type:'canvas',source_id:flow,node_id:'node'};
 const db={from(){const q={select(){return q},eq(k,v){checks.push([k,v]);return q},order(){return q},limit(){return q},maybeSingle:async()=>({data:stored,error:null})};return q}};
 const {resolveFalUsage}=load('src/lib/falUsage.ts',{'@/lib/supabase/server':{createAdminClient:()=>db},'@/lib/flowClients':{
  ...load('src/lib/flowClients.ts'),requireGenerationClient:async(_db,owner,input)=>{checks.push(['owner',owner],['flow',input.sourceId]);if(owner!==user||input.sourceId!==flow)throw new Error('forbidden');return brand},
 }});
 const result=await resolveFalUsage(user,{sourceType:'canvas',sourceId:flow,nodeId:'node',operation:'object-segmentation',clientId:randomUUID()});
 assert.equal(result.client_id,brand);assert.ok(checks.some(([k,v])=>k==='owner'&&v===user));
 await assert.rejects(resolveFalUsage(other,{sourceType:'canvas',sourceId:flow,operation:'object-segmentation'}));
 await assert.rejects(resolveFalUsage(user,{sourceType:'media',mediaRef:`gcs:${other}/clip.mp4`,operation:'video-preview'}));
 const generation=randomUUID();const media=await resolveFalUsage(user,{sourceType:'media',mediaRef:`gcs:${user}/${generation}.mp4`,operation:'video-preview'});
 assert.equal(media.client_id,brand);assert.ok(checks.some(([k,v])=>k==='id'&&v===generation));
 assert.ok(checks.some(([k,v])=>k==='user_id'&&v===user));
 stored=null;const upload=await resolveFalUsage(user,{sourceType:'media',mediaRef:`gcs:refs/${user}/upload.mp4`,operation:'video-preview'});
 assert.equal(upload.client_id,null);
});
test('signed completion callbacks repair lost IDs and settle without a browser, while failures are retried',async()=>{
 const {NextRequest}=require('next/server');const {ApiError}=require('@fal-ai/client');
 let signature=true,token=true,settlementError=false,binds=0,polls=0,settles=0;
 const row={user_id:user,endpoint:'fal-ai/sam-3/image',provider_request_id:null,status:'pending'};
 const db={from:()=>({select:()=>({eq:()=>({single:async()=>({data:row,error:null})})})})};
 const {POST}=load('src/app/api/fal/usage-webhook/route.ts',{
  '@/lib/api/narration':load('src/lib/api/narration.ts'),
  '@/lib/flowClients':load('src/lib/flowClients.ts'),
  '@/lib/supabase/server':{createAdminClient:()=>db},
  '@/lib/falUsage':{verifyFalUsageCallback:()=>token,bindFalRequest:async(_id,owner,id)=>{assert.equal(owner,user);binds++;row.provider_request_id=id}},
  '@/lib/falWebhookVerification':{verifyFalWebhook:async()=>signature},
  '@fal-ai/client':{ApiError,fal:{config(){},queue:{status:async(endpoint,{requestId})=>{polls++;assert.equal(endpoint,row.endpoint);assert.equal(requestId,'job');return{status:'COMPLETED',response_url:'https://queue.fal.run/trusted-result'}}}}},
  '@/lib/falResult':{fetchFalQueueResult:async(url,id,failed)=>{assert.equal(url,'https://queue.fal.run/trusted-result');assert.equal(id,'job');if(settlementError)throw new Error('database unavailable');settles++;row.status=failed?'failed':'completed';if(failed)throw new ApiError({message:'invalid request',status:422,body:{}})}},
 });
 const request=(body={request_id:'job',status:'OK',response_url:'https://evil.invalid/stolen'})=>new NextRequest('https://test.example/api/fal/usage-webhook?usage='+randomUUID()+'&token=token',{method:'POST',headers:{'x-fal-webhook-request-id':'job'},body:JSON.stringify(body)});
 signature=false;assert.equal((await POST(request())).status,401);assert.equal(binds,0);
 signature=true;token=false;assert.equal((await POST(request())).status,401);assert.equal(polls,0);
 token=true;settlementError=true;assert.equal((await POST(request())).status,503);assert.equal(row.provider_request_id,'job');assert.equal(row.status,'pending');
 settlementError=false;assert.equal((await POST(request())).status,200);assert.equal(settles,1);assert.equal(row.status,'completed');
 assert.equal((await POST(request())).status,200);assert.equal(settles,1,'repeat delivery does not settle twice');
 row.provider_request_id='other-job';assert.equal((await POST(request())).status,409);
 row.provider_request_id=null;row.status='pending';assert.equal((await POST(request({request_id:'job',status:'ERROR'}))).status,200);assert.equal(row.status,'failed');
});

test('provider retries retain the canonical queue ID, and malformed output still records its billing headers',async()=>{
 const settlements=[];let malformed=false;
 const api=load('src/lib/falResult.ts',{'@/lib/budgetedFal':{settleFalBudget:async(...args)=>settlements.push(args)},'@/lib/falPricingServer':{},
  '@fal-ai/client':{...require('@fal-ai/client'),fal:{config(){}}}},
  {process:{env:{FAL_KEY:'test-key'}},fetch:async()=>new Response(malformed?'{broken':'{"images":[]}',{headers:{'content-type':'application/json','x-fal-request-id':'gateway-retry','x-fal-billable-units':'3'}})});
 const result=await api.fetchFalQueueResult('https://queue.fal.run/result','original-queue');
 assert.equal(result.requestId,'original-queue');assert.equal(result.gatewayRequestId,'gateway-retry');assert.equal(result.billableUnits,3);
 assert.deepEqual(settlements[0],['original-queue',3,false,'gateway-retry']);
 malformed=true;await assert.rejects(api.fetchFalQueueResult('https://queue.fal.run/result','malformed-output'));
 assert.equal(settlements[1][0],'malformed-output');assert.equal(settlements[1][1],3);
});
