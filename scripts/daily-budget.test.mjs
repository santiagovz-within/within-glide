import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import ts from 'typescript';
import { PGlite } from '@electric-sql/pglite';
const require = createRequire(import.meta.url);
function load(file, deps = {}, globals = {}) {
  const { outputText } = ts.transpileModule(readFileSync(new URL('../' + file, import.meta.url), 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } });
  const m = { exports: {} };
  new Function('require','module','exports',...Object.keys(globals),outputText)(name => name === 'server-only' ? {} : name in deps ? deps[name] : require(name),m,m.exports,...Object.values(globals));
  return m.exports;
}
const helpers = load('src/lib/dailyBudget.ts');
const user = '00000000-0000-4000-8000-000000000001';
const admin = '00000000-0000-4000-8000-000000000002';
const other = '00000000-0000-4000-8000-000000000003';
async function database() {
  const db = new PGlite();
  await db.exec(`CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
    CREATE SCHEMA auth; CREATE TABLE auth.users(id uuid PRIMARY KEY);
    CREATE TABLE profiles(id uuid PRIMARY KEY, approved boolean DEFAULT true, is_admin boolean DEFAULT false);
    CREATE TABLE generations(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),user_id uuid,created_at timestamptz,status text, fal_request_id text,fal_cost_usd numeric,parameters jsonb);
    CREATE TABLE realtime_usage(user_id uuid,usage_date date,cost_usd numeric,request_count integer DEFAULT 0, PRIMARY KEY(user_id,usage_date));
    GRANT SELECT, INSERT, UPDATE, DELETE ON realtime_usage TO authenticated;
    INSERT INTO auth.users VALUES ('${user}'),('${admin}'),('${other}');
    INSERT INTO profiles VALUES ('${user}',true,false),('${admin}',true,true),('${other}',true,false);`);
  await db.exec(readFileSync(new URL('../supabase/migrations/020_daily_budgets.sql', import.meta.url),'utf8'));
  return db;
}
const state = async (db, id = user) => (await db.query('SELECT glide_budget_state($1) AS state',[id])).rows[0].state;
async function spend(db, amount, id=user) {
  await db.query(`INSERT INTO generations(user_id,created_at,status,fal_cost_usd) VALUES($1,now(),'completed',$2)`,[id,amount]);
}
async function reserve(db, amount, id=user) {
  return (await db.query('SELECT glide_reserve_budget($1,$2,$3,$4,$5) AS r',[id,randomUUID(),'test/endpoint',amount,0.25])).rows[0].r;
}
async function request(db, reason='Finishing a client presentation', id=user) {
  return (await db.query('SELECT glide_request_budget($1,$2,$3,$4) AS id',[id,reason,'creator@example.com','Creator'])).rows[0].id;
}
const decide = async (db,id,decision,amount=null,by=admin) => (await db.query('SELECT glide_decide_budget($1,$2,$3,$4) AS r',[id,by,decision,amount])).rows[0].r;

test('calendar days follow Mexico City midnight, including year and leap-day boundaries',()=>{
  for(const [input,expected] of [['2027-01-01T05:59:59Z','2026-12-31'],['2027-01-01T06:00:00Z','2027-01-01'],['2028-03-01T05:59:59Z','2028-02-29'],['2026-07-01T05:59:59Z','2026-06-30']]) assert.equal(helpers.budgetDay(new Date(input)),expected);
  for(const invalid of [null,'50',0,-1,NaN,Infinity,1.001,100000.01]) assert.equal(helpers.approvedBudgetAmount(invalid),null);
  assert.equal(helpers.approvedBudgetAmount(75.25),75.25);
});
test('migration calculates local-day spend, excludes other users and midnight boundaries, and survives delayed billing',async()=>{
 const db=await database();try{
  await db.query(`INSERT INTO generations(user_id,created_at,status,fal_cost_usd) VALUES
    ($1,((now() AT TIME ZONE 'America/Mexico_City')::date)::timestamp AT TIME ZONE 'America/Mexico_City','completed',100),
    ($1,((now() AT TIME ZONE 'America/Mexico_City')::date)::timestamp AT TIME ZONE 'America/Mexico_City' - interval '1 microsecond','completed',999),
    ($1,((now() AT TIME ZONE 'America/Mexico_City')::date+1)::timestamp AT TIME ZONE 'America/Mexico_City','completed',999),
    ($2,now(),'completed',999)`,[user,other]);
  const s=await state(db);assert.equal(s.spentUsd,100);assert.equal(s.limitUsd,200);assert.equal(s.capped,false);assert.equal(s.warningAcknowledged,false);
  assert.equal(new Date(s.resetsAt).getUTCHours(),6);
  await db.query(`INSERT INTO daily_budget_days VALUES($1,$2,now())`,[user,s.day]);assert.equal((await state(db)).warningAcknowledged,true);
  await db.query(`INSERT INTO generations(user_id,created_at,status,parameters) VALUES($1,now(),'completed','{"falBilling":{"costUsd":100}}')`,[user]);
  assert.equal((await state(db)).capped,true);assert.equal((await reserve(db,0.01)).allowed,false);
 }finally{await db.close()}
});
test('concurrent reservations cannot spend the same balance; real costs replace holds and never double-count output rows',async()=>{
 const db=await database();try{
  const results=await Promise.all(Array.from({length:12},()=>reserve(db,50)));
  assert.equal(results.filter(r=>r.allowed).length,4);assert.equal((await state(db)).reservedUsd,200);
  const id=(await db.query('SELECT id FROM daily_budget_ledger LIMIT 1')).rows[0].id;
  await db.query(`UPDATE daily_budget_ledger SET provider_request_id='job-1',status='completed',cost_usd=10 WHERE id=$1`,[id]);
  await db.query(`INSERT INTO generations(user_id,created_at,status,fal_request_id,fal_cost_usd) VALUES($1,now(),'completed','job-1',10),($1,now(),'completed','job-1',10)`,[user]);
  const s=await state(db);assert.equal(s.spentUsd,10);assert.equal(s.reservedUsd,150);assert.equal(s.remainingUsd,40);
  await db.query(`UPDATE daily_budget_ledger SET status='failed' WHERE status='pending'`);
  assert.equal((await state(db)).remainingUsd,190);
 }finally{await db.close()}
});
test('requests require a reason and exhausted budget; retries reuse one request and one admin notification',async()=>{
 const db=await database();try{
  await assert.rejects(request(db),/reaching/);await spend(db,200);
  await assert.rejects(request(db,'   '),/reason/);await assert.rejects(request(db,'x'.repeat(1001)),/reason/);
  const ids=await Promise.all(Array.from({length:8},()=>request(db)));assert.equal(new Set(ids).size,1);
  assert.equal((await db.query('SELECT * FROM budget_email_outbox')).rows.length,1);
  assert.equal((await state(db)).request.status,'pending');
 }finally{await db.close()}
});
test('only approved admins decide; competing/repeated decisions grant exactly one amount and one decision email',async()=>{
 const db=await database();try{
  await spend(db,200);const id=await request(db);
  await assert.rejects(decide(db,id,'approved',50,user),/Admins only/);
  for(const amount of [0,-10,1.001,100001])await assert.rejects(decide(db,id,'approved',amount),/Invalid additional/);
  const results=await Promise.all([decide(db,id,'approved',75),decide(db,id,'approved',100),decide(db,id,'denied')]);
  assert.ok(results.every(r=>r.status==='approved'&&Number(r.additional_usd)===75));
  assert.equal((await state(db)).limitUsd,275);assert.equal((await state(db)).remainingUsd,75);
  assert.equal((await db.query("SELECT * FROM budget_email_outbox WHERE kind='decision'")).rows.length,1);
  assert.equal((await reserve(db,75)).allowed,true);assert.equal((await reserve(db,0.01)).allowed,false);
 }finally{await db.close()}
});
test('denial adds no money and expired requests cannot extend a later day',async()=>{
 const db=await database();try{
  await spend(db,200);const id=await request(db);assert.equal((await decide(db,id,'denied')).status,'denied');assert.equal((await state(db)).limitUsd,200);
  const next=await request(db);await db.query("UPDATE budget_extension_requests SET budget_day=budget_day-1 WHERE id=$1",[next]);
  assert.equal((await decide(db,next,'approved',50)).status,'expired');assert.equal((await state(db)).limitUsd,200);
  await db.query("UPDATE budget_extension_requests SET status='approved', additional_usd=1000 WHERE id=$1",[next]);
  assert.equal((await state(db)).limitUsd,200);
 }finally{await db.close()}
});
test('browser roles cannot modify balances or invoke privileged RPCs; outbox leases avoid simultaneous sends',async()=>{
 const db=await database();try{
  await spend(db,200);await request(db);
  const a=(await db.query('SELECT * FROM glide_claim_budget_mail(NULL)')).rows;const b=(await db.query('SELECT * FROM glide_claim_budget_mail(NULL)')).rows;
  assert.equal(a.length,1);assert.equal(b.length,0);
  await db.exec('SET ROLE authenticated');
  await assert.rejects(db.query('SELECT glide_reserve_budget($1,$2,$3,$4,NULL)',[other,randomUUID(),'test',1]),/permission denied/);
  await assert.rejects(db.query("UPDATE budget_extension_requests SET status='approved',additional_usd=999"),/permission denied/);
  await assert.rejects(db.query('DELETE FROM daily_budget_ledger'),/permission denied/);
  await assert.rejects(db.query('UPDATE realtime_usage SET cost_usd=0'),/permission denied/);
 }finally{await db.close()}
});
test('server budget outages and insufficient balances fail closed before a provider call',async()=>{
 let rpcError=null,allowed=false,calls=0;
 const db={rpc:async()=>({data:{allowed,budget:{remainingUsd:0,capped:true}},error:rpcError}),from:()=>({update:()=>({eq:async()=>({error:null})})})};
 const server=load('src/lib/dailyBudgetServer.ts',{'next/server':{NextResponse:Response},'@/lib/supabase/server':{createAdminClient:()=>db}});
 const pricing=load('src/lib/falPricing.ts'),music=load('src/lib/api/music.ts');
 const { HAPPY_WAN_PRIME_PRICING } = load('src/lib/api/referenceVideo.ts', {
   '@/lib/seedanceDraft': load('src/lib/seedanceDraft.ts'),
 });
 const happyWan = 'alibaba/happy-wan/prime/text-to-video';
 const getFalPricingRule = endpoint => endpoint === happyWan ? HAPPY_WAN_PRIME_PRICING : undefined;
 const api=load('src/lib/budgetedFal.ts',{
    '@/lib/api/narration': load('src/lib/api/narration.ts'),
    '@/lib/providerImageInputs':{prepareFalImageInput:async(_user,_endpoint,input)=>input},'@fal-ai/client':{ApiError:class extends Error{},fal:{queue:{submit:async()=>{calls++;return {request_id:'job'}}}}},'@/lib/supabase/server':{createAdminClient:()=>db},'@/lib/dailyBudgetServer':server,'@/lib/falUsage':{resolveFalUsage:async()=>({}),stampFalUsage:async()=>{},falUsageWebhookUrl:()=>undefined,bindFalRequest:async()=>{}},'@/lib/falPricingServer':{getFalEndpointPrice:async()=>undefined},'@/lib/falPricing':pricing,'@/lib/api/models':{getFalPricingRule},'@/lib/api/music':music});
 await assert.rejects(api.submitBudgetedFal(user,'model',{input:{}}),e=>e.status===402);assert.equal(calls,0);
 rpcError={message:'DB unavailable'};await assert.rejects(api.submitBudgetedFal(user,'model',{input:{}}),e=>e.status===503);assert.equal(calls,0);
 assert.equal(api.falBudgetHold('elevenlabs/music/v2.5',{music_length_ms:120000}),1.2);
 assert.equal(api.falBudgetHold('fal-ai/elevenlabs/tts/multilingual-v2',{text:'a'.repeat(1000)}),0.1);
 assert.equal(api.falBudgetHold('elevenlabs/tts/eleven-v4-turbo',{text:'🎙'.repeat(100)}),0.004);
 assert.equal(api.falBudgetHold(happyWan, { resolution: '4k', duration: 5 }), 3.06);
 assert.equal(api.falBudgetHold(happyWan, { resolution: '4k', duration: 5, hdr: true }), 3.54);
});
test('email content escapes user input and distinguishes additional money from the new limit',()=>{
 const api=load('src/lib/budgetEmails.ts',{'@/lib/supabase/server':{},'@/lib/access-requests':{},'@/lib/email':{escapeHtml:s=>s.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;')},'@/lib/dailyBudget':helpers});
 const r={id:'request-id',display_name:'Alex',email:'alex@example.com',reason:'<script>bad</script>',budget_day:'2026-12-09',status:'approved',additional_usd:75};
 const adminEmail=api.renderBudgetEmail(r,'request','https://glide.example',275);
 assert.ok(adminEmail.html.includes('&lt;script&gt;'));assert.ok(!adminEmail.html.includes('<script>'));
 assert.ok(adminEmail.html.includes('/dashboard/admin/budget-requests/request-id'));
 const approved=api.renderBudgetEmail(r,'decision','https://glide.example',275);assert.ok(approved.text.includes('$75.00'));assert.ok(approved.text.includes('$275.00'));assert.ok(approved.text.includes('midnight CDMX'));
 const denied=api.renderBudgetEmail({...r,status:'denied',additional_usd:null},'decision','https://glide.example',200);assert.ok(denied.text.includes('declined'));assert.ok(!denied.text.includes('null'));
});


test('realtime frames share the atomic daily balance and retain their separate sub-limit', async () => {
  const db = await database();
  try {
    await spend(db, 199.99);
    const charge = async () => (await db.query('SELECT glide_charge_realtime($1) AS r', [user])).rows[0].r;
    const results = await Promise.all(Array.from({ length: 10 }, charge));
    assert.equal(results.filter(r => r.allowed).length, 2);
    assert.equal((await state(db)).spentUsd, 199.99776);
    assert.equal((await db.query('SELECT request_count FROM realtime_usage WHERE user_id=$1', [user])).rows[0].request_count, 2);
    await db.query('DELETE FROM generations');
    await db.query('UPDATE realtime_usage SET cost_usd=3.998 WHERE user_id=$1', [user]);
    const capped = await charge();
    assert.equal(capped.allowed, false); assert.equal(capped.realtimeCapped, true);
    await db.query('UPDATE profiles SET approved=false WHERE id=$1', [user]);
    await assert.rejects(charge(), /not approved/);
  } finally { await db.close(); }
});

test('extension routes reject unauthenticated users and invalid input before mutations or mail', async () => {
  let authenticated = false, isAdmin = false, mutations = 0, scheduled = 0;
  const deps = {
    'next/server': { NextResponse: Response, after: () => { scheduled++; } },
    '@/lib/dailyBudgetServer': {
      requireBudgetUser: async adminOnly => {
        if (!authenticated) throw Object.assign(new Error('Unauthorized'), { status: 401 });
        if (adminOnly && !isAdmin) throw Object.assign(new Error('Admins only'), { status: 403 });
        return { user: { id: user, email: 'creator@example.com' }, profile: { display_name: 'Creator' } };
      },
      budgetErrorResponse: error => error.status ? Response.json({ error: error.message }, { status: error.status }) : null,
      getDailyBudget: async () => ({ day: '2026-12-09', spentUsd: 200, reservedUsd: 0 }),
    },
    '@/lib/supabase/server': { createAdminClient: () => ({ rpc: async () => { mutations++; return { data: { user_id: user } }; } }) },
    '@/lib/dailyBudget': helpers,
    '@/lib/budgetEmails': { deliverBudgetEmails: async () => {} },
  };
  const requests = load('src/app/api/budget/requests/route.ts', deps);
  const review = load('src/app/api/admin/budget-requests/[id]/route.ts', deps);
  const req = body => ({ json: async () => body });
  const context = { params: Promise.resolve({ id: randomUUID() }) };
  assert.equal((await requests.POST(req({ reason: 'Client work' }))).status, 401);
  authenticated = true;
  assert.equal((await requests.POST(req({ reason: '  ', day: '2026-12-09' }))).status, 400);
  assert.equal((await requests.POST(req({ reason: 'Client work', day: '2026-12-08' }))).status, 409);
  assert.equal((await review.PATCH(req({ decision: 'approved', amount: 50 }), context)).status, 403);
  isAdmin = true;
  assert.equal((await review.PATCH(req({ decision: 'approved', amount: -1 }), context)).status, 400);
  assert.equal(mutations, 0); assert.equal(scheduled, 0);
  assert.equal((await requests.POST(req({ reason: 'Client work', day: '2026-12-09' }))).status, 200);
  assert.equal(mutations, 1); assert.equal(scheduled, 1);
});
