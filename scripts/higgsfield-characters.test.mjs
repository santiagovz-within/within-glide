import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import ts from 'typescript';

const require = createRequire(import.meta.url);
const owner = randomUUID(), flowId = randomUUID(), clientId = randomUUID(), chatId = randomUUID(), soulId = randomUUID();
const photos = Array.from({ length: 20 }, (_, i) => `gcs:refs/${owner}/${i}.jpg`);
const canvas = { sourceId: flowId, sourceType: 'canvas', nodeId: 'node' };
const chat = { sourceId: chatId, sourceType: 'chat' };
const input = (source = canvas) => ({
  ...source, name: 'Character', confirmed: true, trainingId: randomUUID(), photoUrls: photos.slice(0, 5),
});

function load(path, dependencies = {}, globals = {}) {
  const source = readFileSync(new URL('../' + path, import.meta.url), 'utf8');
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  const mod = { exports: {} };
  new Function('require', 'module', 'exports', ...Object.keys(globals), outputText)(
    name => dependencies[name] ?? require(name), mod, mod.exports, ...Object.values(globals),
  );
  return mod.exports;
}

function fixture() {
  const flow = { id: flowId, client_id: clientId, user_id: owner, is_gcs_only: false, gcs_only_eligible: true,
    flow_data: { nodes: [{ id: 'node', type: 'createCharacterNode' }] } };
  const session = { id: chatId, user_id: owner, kind: 'image-video' };
  const rows = [], calls = [], imported = [];
  const state = { holds: [], receipts: [], owner, flow, session, rows, calls, imported, connected: true,
    train: { soul_id: soulId, status: 'training' },
    poll: { data: { character: { id: soulId, type: 'soul_2', status: 'ready', preview_url: 'https://cdn.higgsfield.ai/result.png' } } },
  };
  const tables = { flows: [flow], chat_sessions: [session], higgsfield_characters: rows };
  const db = { from(table) {
    const filters = [];
    let insert, patch;
    return {
      select() { return this; }, order() { return this; }, limit() { return this; },
      eq(key, value) { filters.push(item => item[key] === value); return this; },
      is(key, value) { filters.push(item => (item[key] ?? null) === value); return this; },
      contains(key, { nodes: [node] }) {
        filters.push(item => item[key].nodes.some(n => n.id === node.id && n.type === node.type));
        return this;
      },
      insert(value) { insert = value; return this; },
      update(value) { patch = value; return this; },
      single() { return this.maybeSingle(); },
      async maybeSingle() {
        if (insert) {
          if (rows.some(row => row.user_id === insert.user_id && (row.training_id === insert.training_id
             || (row.status === 'processing' && row.source_type === insert.source_type
               && row.source_id === insert.source_id && row.node_id === insert.node_id)))) return { error: { code: '23505' } };
          rows.unshift({ ...insert, created_at: new Date().toISOString(), status: 'processing' });
        }
        const item = tables[table].find(row => filters.every(f => f(row)));
        if (patch && item) {
          if (table === 'higgsfield_characters' && state.writeErrors > 0) { state.writeErrors--; return { error: {} }; }
          Object.assign(item, patch);
        }
        return { data: item ? { ...item } : null };
      },
    };
  } };
  class HiggsfieldAuthError extends Error {
    constructor() { super('Reconnect Higgsfield.'); this.status = 401; }
  }
  const auth = { requireHiggsfieldUser: async () => state.owner, HiggsfieldAuthError };
  const mcp = load('src/lib/higgsfield/mcp.ts', { 'server-only': {}, './auth': auth });
  mcp.withHiggsfield = async (_id, operation) => {
    if (!state.connected) throw new HiggsfieldAuthError();
    return operation(async (name, args) => {
      calls.push({ name, args });
      const answer = args.action === 'train' ? state.train : state.poll;
      if (answer instanceof Error) throw answer;
      return answer;
    });
  };
  const flowClients = load('src/lib/flowClients.ts');
  const billing = load('src/lib/higgsfield/billing.ts', {
    'server-only': {}, './auth': auth, './mcp': mcp,
    './usage': {
      reserveHiggsfieldCredits: async (...args) => {
        state.holds.push(args);
        if (state.deny) throw new mcp.HiggsfieldError('Higgsfield cap reached.', 402);
        return true;
      },
      reconcileHiggsfieldCredits: async (...args) => { state.receipts.push(args); },
    },
  });
  const characters = load('src/lib/higgsfield/characters.ts', {
    'server-only': {}, './billing': billing, './mcp': mcp, '@/lib/flowClients': flowClients,
    '@/lib/utils/mediaUtils': load('src/lib/utils/mediaUtils.ts'),
    './media': { importReference: async (_, ref, kind) => {
      if (state.importError) throw new Error('offline');
      const id = randomUUID();
      imported.push({ ref, id, kind, eligible: flow.gcs_only_eligible });
      return id;
    } },
  });
  const route = load('src/app/api/higgsfield/characters/route.ts', {
    '@/lib/supabase/server': { createAdminClient: () => db }, '@/lib/flowClients': flowClients,
    '@/lib/higgsfield/mcp': mcp, '@/lib/higgsfield/auth': auth, '@/lib/higgsfield/characters': characters,
    '@/lib/dailyBudgetServer': { assertDailyBudget: async () => {
      if (state.capped) throw new mcp.HiggsfieldError('Budget exhausted.', 402);
    }, budgetErrorResponse: () => null },
  }, { setTimeout: fn => { state.onAutosave?.(); fn(); } });
  const post = body => route.POST(new Request('https://glide.test/api/higgsfield/characters', { method: 'POST', body: JSON.stringify(body) }));
  const get = args => route.GET(new Request('https://glide.test/api/higgsfield/characters?' + new URLSearchParams(args)));
  return { state, post, get };
}

test('training waits for canvas autosave, confirms every photo, then polls only by Soul ID and persists readiness', async () => {
  const { post, get, state } = fixture();
  const body = { ...input(), photoUrls: [...photos] };
  state.flow.flow_data.nodes = [];
  state.onAutosave = () => { state.flow.flow_data.nodes.push({ id: 'node', type: 'createCharacterNode' }); };
  const started = await (await post(body)).json();
  assert.equal(started.status, 'processing');
  assert.equal(started.trainingId, body.trainingId);
  assert.ok(Date.parse(started.createdAt));
  assert.deepEqual(started.photoUrls, photos);
  assert.equal(state.rows[0].client_id, clientId);
  assert.equal(state.imported.length, 20);
  assert.ok(state.imported.every(item => item.kind === 'image' && !item.eligible));
  assert.deepEqual(state.calls, [{ name: 'show_characters', args: {
    action: 'train', type: 'soul_2', name: body.name, images: state.imported.map(item => item.id),
  } }]);
  assert.deepEqual(state.holds, [[owner, body.trainingId, 'character', 25]]);
  assert.deepEqual(state.receipts, [[owner, body.trainingId, 'estimated']]);
  state.poll.credits_used = 22;
  const ready = await (await get(canvas)).json();
  assert.deepEqual(state.receipts[1], [owner, body.trainingId, 22]);
  assert.equal(ready.status, 'completed');
  assert.equal(ready.soulId, soulId);
  assert.equal(ready.previewUrl, 'https://cdn.higgsfield.ai/result.png');
  assert.deepEqual(state.calls[1], { name: 'show_characters', args: { action: 'status', type: 'soul_2', soul_id: soulId } });
  state.connected = false;
  assert.deepEqual(await (await get({ trainingId: body.trainingId })).json(), ready);
  assert.deepEqual(await (await post(body)).json(), ready);
  assert.equal(state.calls.length, 2);
});

test('one paid call survives duplicate UUIDs, competing tabs and interrupted database responses', async () => {
  const { post, state } = fixture();
  state.writeErrors = 2;
  const body = input();
  const replies = await Promise.all([post(body), post(body), post(input())]);
  const values = await Promise.all(replies.map(reply => reply.json()));
  assert.ok(values.every(value => value.status === 'processing' && value.trainingId === body.trainingId));
  assert.equal(state.calls.length, 1);
  assert.equal(state.imported.length, 5);
  assert.equal(state.rows.length, 1);
  assert.equal(state.rows[0].soul_id, soulId);
});

test('missing consent, malformed inputs, duplicate photos and other owners never trigger uploads', async () => {
  const { post, state } = fixture();
  for (const overrides of [
    { confirmed: false }, { confirmed: 'true' }, { trainingId: 'bad' }, { sourceId: 'bad' }, { nodeId: '' },
    { name: '  ' }, { name: 'a'.repeat(81) }, { photoUrls: photos.slice(0, 4) },
    { photoUrls: [...photos, 'gcs:' + owner + '/one-too-many.jpg'] },
    { photoUrls: Array(5).fill(photos[0]) }, { sourceType: 'other' },
  ]) assert.equal((await post({ ...input(), ...overrides })).status, 400);
  for (const bad of ['https://untrusted.example/image.jpg', 'gcs:refs/other/a.jpg', 'gcs:' + owner + '/../private.jpg']) {
    assert.equal((await post({ ...input(), photoUrls: [bad, ...photos.slice(1)] })).status, 403);
  }
  assert.equal(state.imported.length, 0);
  assert.equal(state.rows.length, 0);
  assert.equal(state.calls.length, 0);
});

test('budget, assigned client, owned source, node type, storage and non-audio chat are checked before upload', async () => {
  const { post, state } = fixture();
  state.capped = true;
  assert.equal((await post(input())).status, 402);
  state.capped = false;
  state.flow.client_id = null;
  assert.equal((await post(input())).status, 409);
  state.flow.client_id = clientId;
  state.flow.is_gcs_only = true;
  assert.equal((await post(input())).status, 409);
  state.flow.is_gcs_only = false;
  state.flow.flow_data.nodes[0].type = 'imageGenNode';
  assert.equal((await post(input())).status, 409);
  state.flow.user_id = randomUUID();
  assert.equal((await post(input())).status, 404);
  state.session.kind = 'audio';
  assert.equal((await post(input(chat))).status, 404);
  state.session.user_id = randomUUID();
  assert.equal((await post(input(chat))).status, 404);
  assert.equal(state.rows.length, 0);
  assert.equal(state.imported.length, 0);
});

test('chat resumes after reconnect, scopes reads to the owner, and ignores invalid status responses', async () => {
  const { post, get, state } = fixture();
  const body = input(chat);
  const key = { trainingId: body.trainingId };
  assert.equal((await (await post(body)).json()).status, 'processing');
  assert.equal(state.rows[0].client_id, null);
  assert.equal(state.rows[0].node_id, null);
  assert.equal(state.flow.gcs_only_eligible, true);
  state.owner = randomUUID();
  assert.equal((await get(chat)).status, 204);
  assert.equal((await get(key)).status, 404);
  state.owner = owner;
  state.connected = false;
  assert.equal((await get(key)).status, 401);
  assert.equal(state.rows[0].status, 'processing');
  state.connected = true;
  state.poll = new Error('private details');
  assert.equal((await get(chat)).status, 502);
  state.poll = { status: 'error', error: 'expired session' };
  assert.equal((await get(key)).status, 502);
  assert.equal(state.rows[0].status, 'processing');
  state.poll = { soul_id: randomUUID(), status: 'ready' };
  assert.equal((await get(key)).status, 502);
  state.poll = { status: 'training', soul_id: soulId };
  assert.equal((await (await get(chat)).json()).status, 'processing');
  state.poll = { status: 'failed', error: 'private details' };
  const failed = await (await get(chat)).json();
  assert.equal(failed.status, 'error');
  assert.doesNotMatch(failed.error, /private details/);
  assert.equal(state.rows[0].status, 'error');
  assert.equal(state.calls.filter(c => c.args.action === 'train').length, 1);
});

test('a chat returns newly ready characters once and leaves a fresh dialog empty', async () => {
  const { get, post } = fixture();
  assert.equal((await get(chat)).status, 204);
  const body = input(chat);
  await post(body);
  assert.equal((await (await get(chat)).json()).soulId, soulId);
  assert.equal((await get(chat)).status, 204);
  assert.equal((await (await get({ trainingId: body.trainingId })).json()).soulId, soulId);
});

test('an ambiguous paid outcome or stale upload reservation never retrains automatically', async () => {
  const { post, get, state } = fixture();
  state.train = new Error('URL with secret');
  const body = input();
  const reserved = await post(body);
  assert.equal(reserved.status, 200);
  const result = await reserved.json();
  assert.equal(result.status, 'error');
  assert.match(result.error, /admin to check the shared Higgsfield/);
  assert.deepEqual(state.receipts, [[owner, body.trainingId, 'estimated']]);
  assert.doesNotMatch(result.error, /secret/);
  assert.deepEqual(await (await post(body)).json(), result);
  const row = state.rows[0];
  Object.assign(row, { status: 'processing', error_message: null, created_at: new Date(Date.now() - 16 * 60000).toISOString() });
  assert.equal((await (await get(canvas)).json()).status, 'error');
  assert.equal(state.calls.length, 1);
});

test('migration enforces private ownership and one active training per canvas node or chat', async () => {
  const db = new PGlite();
  try {
    await db.exec(`CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
      CREATE SCHEMA auth; CREATE TABLE auth.users(id uuid PRIMARY KEY); CREATE TABLE clients(id uuid PRIMARY KEY);
      INSERT INTO auth.users VALUES ('${owner}'); INSERT INTO clients VALUES ('${clientId}');`);
    await db.exec(readFileSync(new URL('../supabase/migrations/024_higgsfield_characters.sql', import.meta.url), 'utf8'));
    const insert = source => db.query(`INSERT INTO higgsfield_characters
      (user_id,training_id,source_type,source_id,node_id,client_id,name,photo_urls)
      VALUES($1, gen_random_uuid(), $2, $3, $4, $5, 'Test', $6)`,
    [owner, source.sourceType, source.sourceId, source.nodeId ?? null, source.nodeId ? clientId : null, photos]);
    await insert(canvas);
    await assert.rejects(insert(canvas), /duplicate key/);
    await insert(chat);
    await assert.rejects(insert(chat), /duplicate key/);
    await db.exec("UPDATE higgsfield_characters SET status='error'");
    await insert(canvas);
    await insert(chat);
    for (const role of ['anon', 'authenticated']) {
      await db.exec('SET ROLE ' + role);
      await assert.rejects(db.query('SELECT * FROM higgsfield_characters'), /permission denied/);
      await assert.rejects(db.query('DELETE FROM higgsfield_characters'), /permission denied/);
      await db.exec('RESET ROLE');
    }
    await db.exec('DELETE FROM auth.users');
    assert.equal((await db.query('SELECT * FROM higgsfield_characters')).rows.length, 0);
  } finally {
    await db.close();
  }
});

test('training reserves before photo import and releases only a pre-submission failure', async () => {
  for (const option of ['deny', 'importError']) {
    const { post, state } = fixture();
    state[option] = true;
    const body = input();
    const result = await (await post(body)).json();
    assert.equal(result.status, 'error');
    assert.equal(state.calls.length, 0);
    assert.equal(state.imported.length, 0);
    assert.deepEqual(state.holds, [[owner, body.trainingId, 'character', 25]]);
    assert.deepEqual(state.receipts, option === 'deny' ? [] : [[owner, body.trainingId, 'release']]);
  }
});

test('MCP training_id and status items bind only the owner’s character in a shared workspace', async () => {
  const { state, post, get } = fixture();
  const other = { id: randomUUID(), type: 'soul_2', status: 'ready', thumbnail_url: 'https://cdn.higgsfield.ai/other' };
  state.train = { trained: true, training_id: soulId, items: [other, { id: soulId, soul_id: soulId, status: 'training' }] };
  const body = input();
  const submission = await (await post(body)).json();
  assert.equal(submission.status, 'processing');
  assert.equal(state.rows[0].soul_id, soulId);
  assert.equal(submission.previewUrl, undefined);
  const preview_url = 'https://d2ol7oe51mr4n9.cloudfront.net/ready.png';
  state.poll = { character_id: soulId, items: [other, { id: soulId, soul_id: soulId, status: 'ready', type: 'soul_2', preview_url }] };
  const done = await (await get({ trainingId: body.trainingId })).json();
  assert.equal(done.soulId, soulId);
  assert.equal(done.previewUrl, preview_url);
  assert.equal(done.status, 'completed');
  assert.equal(state.calls.filter(c => c.args.action === 'train').length, 1);
});
