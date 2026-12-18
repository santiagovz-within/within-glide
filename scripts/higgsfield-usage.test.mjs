import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { after, before, beforeEach, test } from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import ts from 'typescript';

const require = createRequire(import.meta.url);
const origin = 'https://glide.example.com';
const admin = randomUUID(), alice = randomUUID(), bob = randomUUID(), pending = randomUUID();
const db = new PGlite();
const member = { id: alice, unavailable: false };
let initialLimit;
const fields = {
  glide_bind_higgsfield_job: ['p_user', 'p_id', 'p_job_id'],
  glide_owned_higgsfield_job: ['p_user', 'p_id'],
  glide_higgsfield_usage: ['p_user', 'p_include_users'],
  glide_set_higgsfield_limit: ['p_admin', 'p_limit'],
  glide_reserve_higgsfield_credits: ['p_user', 'p_id', 'p_operation', 'p_estimate'],
  glide_reconcile_higgsfield_credits: ['p_user', 'p_id', 'p_status', 'p_actual'],
};

before(async () => {
  await db.exec(`
    CREATE ROLE anon;
    CREATE ROLE authenticated;
    CREATE ROLE service_role BYPASSRLS;
    CREATE SCHEMA auth;
    CREATE TABLE auth.users(id uuid PRIMARY KEY);
    CREATE TABLE public.profiles(id uuid PRIMARY KEY, approved boolean, is_admin boolean, display_name text, username text);
    INSERT INTO public.profiles VALUES
      ('${admin}', true, true, 'Admin', 'admin'), ('${alice}', true, false, 'Alice', 'ali'),
      ('${bob}', true, false, '   ', 'bob'), ('${pending}', false, true, 'Pending', null);
    INSERT INTO auth.users SELECT id FROM public.profiles;
    GRANT SELECT ON public.profiles TO service_role;
    SET TIME ZONE 'Asia/Tokyo';
  `);
  await db.exec(readFileSync(new URL('../supabase/migrations/026_higgsfield_usage.sql', import.meta.url), 'utf8'));
  initialLimit = (await db.query('SELECT daily_limit FROM public.higgsfield_credit_settings')).rows[0]?.daily_limit;
});
beforeEach(async () => {
  member.id = alice;
  member.unavailable = false;
  await db.exec('RESET ROLE; TRUNCATE public.higgsfield_credit_ledger; SET ROLE service_role;');
  await db.query('SELECT public.glide_set_higgsfield_limit($1, null)', [admin]);
});
after(() => db.close());

// Use the real SQL, credit helpers, membership checks and HTTP handlers. Only
// replace Supabase transport and the signed-in identity.
const service = {
  from(table) {
    assert.equal(table, 'profiles');
    return { select: () => ({ eq: (_, id) => ({ maybeSingle: async () => ({
      data: (await db.query('SELECT approved, is_admin FROM public.profiles WHERE id = $1', [id])).rows[0],
    }) }) }) };
  },
  async rpc(name, args) {
    if (member.unavailable) return { error: { message: 'private database detail' } };
    const keys = fields[name];
    assert.deepEqual(Object.keys(args).sort(), [...keys].sort());
    const placeholders = keys.map((key, i) => key + ' => $' + (i + 1)).join(', ');
    const result = await db.query('SELECT public.' + name + '(' + placeholders + ') AS value', keys.map(key => args[key]));
    return { data: result.rows[0].value };
  },
};
const server = {
  createAdminClient: () => service,
  createClient: async () => ({ auth: { getUser: async () => ({ data: { user: member.id ? { id: member.id } : null } }) } }),
};
function load(path, dependencies = {}) {
  const { outputText } = ts.transpileModule(readFileSync(new URL('../src/' + path, import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  const mod = { exports: {} };
  const modules = { 'server-only': {}, '@/lib/supabase/server': server, ...dependencies };
  new Function('require', 'module', 'exports', 'process', outputText)(
    name => modules[name] ?? require(name), mod, mod.exports, { env: { NEXT_PUBLIC_APP_URL: origin } });
  return mod.exports;
}
const auth = load('lib/higgsfield/auth.ts');
const mcp = load('lib/higgsfield/mcp.ts', { './auth': auth });
const usage = load('lib/higgsfield/usage.ts', { './mcp': mcp });
const route = load('app/api/higgsfield/usage/route.ts', {
  '@/lib/higgsfield/auth': auth, '@/lib/higgsfield/mcp': mcp, '@/lib/higgsfield/usage': usage,
});
const { reserveHiggsfieldCredits: reserve, reconcileHiggsfieldCredits: reconcile,
  getHiggsfieldUsage: state, setHiggsfieldLimit: limit } = usage;
const get = (query = '') => route.GET(new Request(origin + '/api/higgsfield/usage' + query));
const post = (body, site = origin) => route.POST(new Request(origin + '/api/higgsfield/usage', {
  method: 'POST', headers: { origin: site, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
}));

test('the initial policy is uncapped, both tables use RLS, and only server RPCs can change credits', async () => {
  await db.exec('RESET ROLE');
  const settings = (await db.query('SELECT * FROM public.higgsfield_credit_settings')).rows;
  assert.equal(initialLimit, null);
  assert.equal(settings.length, 1);
  assert.equal(settings[0].daily_limit, null);
  const tables = (await db.query("SELECT relrowsecurity FROM pg_class WHERE relname IN ('higgsfield_credit_settings','higgsfield_credit_ledger')")).rows;
  assert.equal(tables.length, 2);
  assert.ok(tables.every(row => row.relrowsecurity));
  for (const role of ['anon', 'authenticated', 'service_role']) {
    await db.exec('SET ROLE ' + role);
    await assert.rejects(db.query('SELECT * FROM public.higgsfield_credit_ledger'), /permission denied/);
    await assert.rejects(db.query('UPDATE public.higgsfield_credit_settings SET daily_limit = NULL'), /permission denied/);
    if (role === 'service_role') break;
    for (const [name, args] of Object.entries(fields)) {
      await assert.rejects(db.query('SELECT public.' + name + '(' + args.map(() => 'NULL').join(',') + ')'), /permission denied/);
    }
  }
  await assert.rejects(db.query('SELECT public.glide_set_higgsfield_limit($1, 25)', [alice]), /Admins only/);
  await assert.rejects(db.query('SELECT public.glide_set_higgsfield_limit($1, 25)', [pending]), /Admins only/);
  await assert.rejects(db.query('SELECT public.glide_reserve_higgsfield_credits($1, $2, $3, 2)', [pending, randomUUID(), 'soul-2']), /Account approval/);
  await assert.rejects(db.query('SELECT public.glide_higgsfield_usage($1, true)', [pending]), /Account approval/);
});

test('holds are scoped per user and ID, count towards the shared cap, and never allow duplicate submissions', async () => {
  assert.equal((await limit(admin, 25)).limit, 25);
  const id = randomUUID();
  const results = await Promise.all([reserve(alice, id, 'character', 25), reserve(alice, id, 'character', 25)]);
  assert.deepEqual(results.sort(), [false, true]);
  await assert.rejects(reserve(alice, id, 'genjutsu', 25), { status: 409 });
  await assert.rejects(reserve(alice, id, 'character', 24), { status: 409 });
  await assert.rejects(reserve(alice, randomUUID(), 'soul-2', 1), { status: 402 });
  assert.equal(await reserve(bob, id, 'genjutsu', 4.25), true);
  assert.equal((await state(alice)).reserved, 25);
  assert.equal((await state(bob)).remaining, 20.75);
  const competing = await Promise.allSettled([reserve(bob, randomUUID(), 'soul-2', 14), reserve(bob, randomUUID(), 'soul-2', 14)]);
  assert.equal(competing.filter(r => r.value === true).length, 1);
  assert.equal(competing.filter(r => r.reason?.status === 402).length, 1);
  assert.equal((await state(bob)).used, 18.25);
  await limit(admin, 0);
  await assert.rejects(reserve(bob, randomUUID(), 'genjutsu', 1), /paused/);
  assert.equal((await state(bob)).remaining, 0);
  await limit(admin, null);
  assert.equal((await state(alice)).remaining, null);
  assert.equal((await state(alice)).used, 25);
});

test('unknown charges remain visible without a cap and fail closed when a cap is later enabled', async () => {
  const id = randomUUID();
  assert.equal(await reserve(alice, id, 'genjutsu', null), true);
  assert.equal((await state(alice)).unknown, 1);
  await reconcile(alice, id, 'estimated');
  const summary = await state(alice);
  assert.equal(summary.unknown, 1);
  assert.equal(summary.remaining, null);
  await limit(admin, 20);
  assert.equal((await state(alice)).remaining, 0);
  await assert.rejects(reserve(alice, randomUUID(), 'genjutsu', null), /estimate is required/);
  await assert.rejects(reserve(alice, randomUUID(), 'soul-2', 3), /unpriced/);
  await reconcile(bob, id, 'release');
  assert.equal((await state(alice)).unknown, 1);
  await reconcile(alice, id, 6.25);
  assert.equal((await state(alice)).remaining, 13.75);
  assert.equal((await state(alice)).unknown, 0);
  await limit(admin, null);
  const free = randomUUID();
  await reserve(alice, free, 'soul-2', null);
  await reconcile(alice, free, 0);
  assert.equal((await state(alice)).unknown, 0);
  assert.equal((await state(alice)).used, 6.25);
});

test('estimates survive uncertainty, releases are idempotent and a late confirmed charge wins over stale callbacks', async () => {
  await limit(admin, 12);
  const paid = randomUUID(), rejected = randomUUID();
  await reserve(alice, paid, 'genjutsu', 7.5);
  await reserve(alice, rejected, 'soul-2', 4.5);
  await reconcile(alice, paid, 'estimated');
  await reconcile(alice, paid, 'estimated');
  assert.equal((await state(alice)).reserved, 4.5);
  assert.equal((await state(alice)).estimated, 7.5);
  assert.equal((await state(alice)).used, 12);
  await reconcile(alice, rejected, 'release');
  await reconcile(alice, rejected, 'release');
  await reconcile(alice, rejected, 'estimated');
  assert.equal(await reserve(alice, rejected, 'soul-2', 4.5), false);
  assert.equal((await state(alice)).remaining, 4.5);
  await reconcile(alice, paid, 8.125);
  await reconcile(alice, paid, 'release');
  await reconcile(alice, paid, 'estimated');
  await reconcile(alice, paid, 0);
  assert.equal((await state(alice)).used, 8.125);
  assert.equal((await state(alice)).estimated, 0);
  await reconcile(alice, rejected, 5);
  assert.equal((await state(alice)).used, 13.125);
  assert.equal((await state(alice)).remaining, 0);
});

test('CDMX submission day drives the reset and late receipts stay with the original day', async () => {
  const [{ day, reset }] = (await db.query(`
    SELECT (now() AT TIME ZONE 'America/Mexico_City')::date::text AS day,
      ((now() AT TIME ZONE 'America/Mexico_City')::date + 1)::timestamp AT TIME ZONE 'America/Mexico_City' AS reset`)).rows;
  const id = randomUUID();
  await reserve(alice, id, 'soul-2', 4);
  const summary = await state(alice);
  assert.equal(summary.day, day);
  assert.equal(Date.parse(summary.resetAt), reset.getTime());
  await db.exec("RESET ROLE; UPDATE public.higgsfield_credit_ledger SET usage_day = usage_day - 1; SET ROLE service_role");
  await reconcile(alice, id, 4.5);
  assert.equal((await state(alice)).used, 0);
  assert.equal(await reserve(alice, id, 'soul-2', 4), false);
});

test('admin-only aggregate reads use profile names, viewer summaries and POST enforce membership and origin', async () => {
  await reserve(alice, randomUUID(), 'character', 25);
  await reserve(bob, randomUUID(), 'genjutsu', null);
  const personal = await get('?userId=' + bob + '&isAdmin=true');
  assert.match(personal.headers.get('Cache-Control'), /no-store/);
  const data = await personal.json();
  assert.equal(data.used, 25);
  assert.equal(data.isAdmin, false);
  assert.equal('users' in data, false);
  assert.equal((await post({ limit: 1 })).status, 403);
  member.id = pending;
  assert.equal((await get()).status, 403);
  assert.equal((await post({ limit: 1 })).status, 403);
  member.id = null;
  assert.equal((await get()).status, 401);
  member.id = admin;
  assert.equal((await post({ limit: 1 }, 'https://foreign.example')).status, 403);
  const saved = await (await post({ limit: 50.125, userId: alice })).json();
  assert.equal(saved.isAdmin, true);
  assert.equal(saved.limit, 50.125);
  assert.equal(saved.users.length, 3);
  assert.deepEqual(saved.users.find(u => u.userId === alice), { userId: alice, name: 'Alice', used: 25, estimated: 0, reserved: 25, unknown: 0 });
  assert.equal(saved.users.find(u => u.userId === bob).name, 'bob');
  assert.equal(saved.users.find(u => u.userId === bob).unknown, 1);
  assert.equal((await state(bob)).limit, 50.125);
  assert.equal((await (await get()).json()).users.length, 3);
  assert.equal('users' in await (await get('?summary=1')).json(), false);
  assert.equal((await (await post({ limit: null })).json()).limit, null);
});

test('malformed limits, invalid charges and storage failures cannot grant credit or leak service details', async () => {
  member.id = admin;
  for (const value of [undefined, false, '50', -1, 1.00001, 1_000_000_001]) {
    assert.equal((await post({ limit: value })).status, 400);
  }
  for (const value of [0, -1, NaN, Infinity]) await assert.rejects(reserve(alice, randomUUID(), 'soul-2', value), { status: 503 });
  for (const value of [-1, NaN, Infinity]) await assert.rejects(reconcile(alice, randomUUID(), value), { status: 503 });
  assert.equal((await state(alice)).limit, null);
  member.unavailable = true;
  await assert.rejects(reserve(alice, randomUUID(), 'soul-2', 2), { status: 503 });
  const response = await get();
  assert.equal(response.status, 503);
  assert.doesNotMatch(await response.text(), /private database detail/);
});

test('provider job bindings are private, unique and immutable, including across users and training IDs', async () => {
  const { bindHiggsfieldJob: bind, getOwnedHiggsfieldJob: lookup } = usage;
  const generation = randomUUID(), training = randomUUID(), other = randomUUID();
  await reserve(alice, generation, 'soul-2', 1.2);
  await reserve(bob, other, 'genjutsu', null);
  await reserve(alice, training, 'character', 25);
  assert.equal(await lookup(alice, generation), null);
  await assert.rejects(bind(bob, generation, 'job-1'), { status: 503 });
  await assert.rejects(bind(alice, training, 'job-1'), { status: 503 });
  await assert.rejects(bind(alice, generation, 'https://unsafe'), { status: 503 });
  assert.equal(await lookup(alice, training), null);
  await bind(alice, generation, 'job-1');
  await bind(alice, generation, 'job-1');
  await assert.rejects(bind(alice, generation, 'replacement'), { status: 503 });
  await assert.rejects(bind(bob, other, 'job-1'), { status: 503 });
  assert.equal(await lookup(bob, generation), null);
  assert.equal(await lookup(bob, other), null);
  await bind(bob, other, 'job-2');
  await reconcile(alice, generation, 1);
  assert.equal(await lookup(alice, generation), 'job-1');
  assert.equal(await lookup(bob, other), 'job-2');
  assert.equal(JSON.stringify(await state(admin, true)).includes('job-1'), false);
  member.unavailable = true;
  await assert.rejects(lookup(alice, generation), { status: 503 });
  await assert.rejects(bind(alice, generation, 'job-1'), { status: 503 });
});


test('fractional estimates respect exact cap boundaries and round subunits up conservatively', async () => {
  await limit(admin, 0.07);
  assert.equal(await reserve(alice, randomUUID(), 'soul-2', 0.07), true);
  assert.equal((await state(alice)).remaining, 0);
  await assert.rejects(reserve(bob, randomUUID(), 'soul-2', 0.07001), { status: 402 });
  await limit(admin, 0.0701);
  await reserve(bob, randomUUID(), 'soul-2', 0.07001);
  assert.equal((await state(bob)).used, 0.0701);
});
