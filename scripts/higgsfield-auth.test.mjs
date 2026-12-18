import assert from 'node:assert/strict';
import { createCipheriv, createHash, randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import ts from 'typescript';

const require = createRequire(import.meta.url);
const { NextRequest } = require('next/server');
const origin = 'https://glide.example.com';
const issuer = 'https://higgsfield.ai/_clerk';
const user = '00000000-0000-4000-8000-000000000001';
const viewer = '00000000-0000-4000-8000-000000000002';
const secondAdmin = '00000000-0000-4000-8000-000000000003';
const linked = { configured: true, connected: true, isAdmin: true };

function load(path, dependencies, globals = {}) {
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
  const env = { NEXT_PUBLIC_APP_URL: origin, HIGGSFIELD_TOKEN_ENCRYPTION_KEY: randomBytes(32).toString('base64') };
  const profiles = new Map([
    [user, { approved: true, is_admin: true }], [viewer, { approved: true, is_admin: false }],
    [secondAdmin, { approved: true, is_admin: true }],
  ]);
  const calls = [];
  const state = { user: { id: user }, profiles, row: null, env, calls, now: Date.now() };
  const db = { from(table) {
    assert.ok(['higgsfield_shared_connection', 'profiles'].includes(table), 'never read personal OAuth rows');
    const where = {};
    let patch, inserting;
    return {
      select() { return this; },
      eq(key, value) { where[key] = value; return this; },
      insert(row) { inserting = row; return this; },
      update(row) { patch = row; return this; },
      delete() { patch = null; return this; },
      async maybeSingle() {
        if (table === 'profiles') return { data: profiles.get(where.id) };
        if (inserting) {
          if (state.row) return { error: { code: '23505' } };
          state.row = inserting;
        }
        const row = state.row;
        if (!row || Object.keys(where).some(k => row[k] !== where[k])) return { data: null };
        if (patch === null) state.row = null;
        else if (patch) state.row = { ...row, ...patch };
        return { data: { ...(state.row ?? row) } };
      },
      then(resolve, reject) { return this.maybeSingle().then(resolve, reject); },
    };
  } };
  async function fetch(url, options) {
    if (url.includes('.well-known')) return Response.json({
      issuer, client_id_metadata_document_supported: true, code_challenge_methods_supported: ['S256'],
      token_endpoint: issuer + '/oauth/token', authorization_endpoint: issuer + '/oauth/authorize',
    });
    const fields = Object.fromEntries(options.body);
    calls.push({ url, fields });
    if (url.endsWith('/revoke')) return new Response();
    if (fields.grant_type === 'authorization_code' && state.initial) return state.initial();
    if (fields.grant_type === 'refresh_token' && state.refresh) return state.refresh();
    return Response.json({
      token_type: 'Bearer', expires_in: 3600,
      access_token: 'private-access-' + calls.length, refresh_token: 'private-refresh-' + calls.length,
    });
  }
  const auth = load('src/lib/higgsfield/auth.ts', {
    'server-only': {},
    '@/lib/supabase/server': {
      createAdminClient: () => db,
      createClient: () => ({
        auth: { getUser: () => ({ data: { user: state.user } }) },
      }),
    },
  }, { fetch, process: { env }, Date: class extends Date { static now() { return state.now; } } });
  const route = name => load('src/app/api/higgsfield/' + name + '/route.ts', { '@/lib/higgsfield/auth': auth });
  const post = (name, source = origin) => route(name).POST(new NextRequest(origin + '/api/higgsfield/' + name, {
    method: 'POST', headers: { origin: source },
  }));
  async function start() {
    const response = await post('connect');
    const { url } = await response.json();
    const params = new URL(url).searchParams;
    const cookie = response.cookies.get(auth.higgsfieldCookie.name);
    const callback = (extra = {}) => {
      const query = new URLSearchParams({ code: 'single-use-code', state: params.get('state'), iss: issuer, ...extra });
      return route('callback').GET(new NextRequest(params.get('redirect_uri') + '?' + query, {
        headers: { cookie: cookie.name + '=' + cookie.value },
      }));
    };
    return { callback, params, cookie };
  }
  return { state, auth, route, post, start };
}

test('public client metadata, PKCE challenge, bound tokens and connection status', async () => {
  const { state, route, start, auth } = fixture();
  const metadata = await route('client-metadata.json').GET().json();
  assert.equal(metadata.client_id, origin + '/api/higgsfield/client-metadata.json');
  assert.equal(metadata.token_endpoint_auth_method, 'none');
  const { params, cookie, callback } = await start();
  assert.equal(params.get('client_id'), metadata.client_id);
  assert.equal(params.get('redirect_uri'), metadata.redirect_uris[0]);
  assert.equal(params.get('code_challenge_method'), 'S256');
  assert.equal(params.get('resource'), 'https://mcp.higgsfield.ai/mcp');
  assert.ok(cookie.secure && cookie.httpOnly && cookie.sameSite === 'lax');
  const result = await callback({ next: 'https://attacker.invalid/' });
  assert.equal(result.headers.get('location'), '/dashboard/settings?higgsfield=connected#higgsfield');
  assert.equal(result.cookies.get(cookie.name).maxAge, 0);
  const { fields } = state.calls[0];
  assert.equal(createHash('sha256').update(fields.code_verifier).digest('base64url'), params.get('code_challenge'));
  assert.equal(fields.resource, params.get('resource'));
  assert.equal(fields.client_id, params.get('client_id'));
  assert.doesNotMatch(JSON.stringify(state.row), /private-|single-use-code/);
  assert.equal(state.row.admin_user_id, user);
  assert.equal(state.row.singleton, true);
  assert.deepEqual(await (await route('connection').GET()).json(), linked);
  assert.equal(await auth.getHiggsfieldAccessToken(user), 'private-access-1');
  state.user = { id: viewer };
  assert.equal(await auth.requireHiggsfieldUser(), viewer);
  assert.deepEqual(await (await route('connection').GET()).json(), { ...linked, isAdmin: false });
  assert.deepEqual(await auth.getHiggsfieldSession(viewer), {
    accessToken: 'private-access-1', connectionId: state.row.connection_id,
  });
  state.row.admin_user_id = secondAdmin;
  await assert.rejects(auth.getHiggsfieldSession(viewer), { status: 401 });
});

test('invalid origin, session, state, issuer, cookie owner, or expired callback never exchanges a code', async () => {
  const { state, start, post, route } = fixture();
  assert.equal((await post('connect', 'https://other.example.com')).status, 403);
  assert.equal((await post('disconnect', 'null')).status, 403);
  const { callback } = await start();
  const result = async extra => new URL((await callback(extra)).headers.get('location'), origin).searchParams.get('higgsfield');
  assert.equal(await result({ state: 'wrong' }), 'error');
  assert.equal(await result({ iss: 'https://attacker.example.com' }), 'error');
  assert.equal(await result({ error: 'access_denied' }), 'denied');
  state.user = { id: secondAdmin };
  assert.equal(await result(), 'error');
  state.user = { id: user };
  state.profiles.get(user).approved = false;
  assert.equal((await post('connect')).status, 403);
  assert.equal(await result(), 'error');
  assert.equal((await post('disconnect')).status, 403);
  assert.equal((await route('connection').GET()).status, 403);
  state.profiles.get(user).approved = true;
  state.profiles.get(user).is_admin = false;
  assert.equal(await result(), 'error');
  state.profiles.get(user).is_admin = true;
  state.now += 11 * 60_000;
  assert.equal(await result(), 'error');
  state.user = null;
  assert.equal((await route('connection').GET()).status, 401);
  assert.equal((await post('connect')).status, 401);
  assert.equal(state.calls.length, 0);
});

test('a missing key disables connect and does not expose a secret', async () => {
  const { state, route, post } = fixture();
  state.env.HIGGSFIELD_TOKEN_ENCRYPTION_KEY = 'broken';
  assert.deepEqual(await (await route('connection').GET()).json(), { configured: false, connected: false, isAdmin: true });
  assert.equal((await post('connect')).status, 503);
  state.env.NEXT_PUBLIC_APP_URL = 'http://insecure.example.com';
  assert.equal(route('client-metadata.json').GET().status, 503);
});

test('concurrent expiry and a late 401 use one rotating token exchange, then disconnect revokes the new grant', async () => {
  const { state, start, auth, post } = fixture();
  await (await start()).callback();
  state.now += 3601_000;
  const connectionId = state.row.connection_id;
  const sessions = await Promise.all([auth.getHiggsfieldSession(user), auth.getHiggsfieldSession(viewer)]);
  const updated = { accessToken: 'private-access-2', connectionId };
  assert.deepEqual(sessions, [updated, updated]);
  assert.deepEqual(await auth.getHiggsfieldSession(user, 'private-access-1', connectionId), updated);
  assert.equal(state.calls.length, 2);
  assert.equal(state.calls[1].fields.refresh_token, 'private-refresh-1');
  state.user = { id: secondAdmin };
  assert.equal((await post('disconnect')).status, 200);
  assert.equal(state.calls[2].url, issuer + '/oauth/token/revoke');
  assert.equal(state.calls[2].fields.token, 'private-refresh-2');
  await assert.rejects(auth.getHiggsfieldAccessToken(user), { status: 401 });
});

test('temporary upstream failures allow retry, revoked credentials require reconnection', async () => {
  const { state, start, auth } = fixture();
  await (await start()).callback();
  state.refresh = () => new Response('Sensitive gateway error', { status: 503 });
  await assert.rejects(auth.getHiggsfieldAccessToken(user, 'private-access-1'), { status: 503 });
  assert.ok(state.row);
  state.refresh = () => Response.json({ error: 'invalid_grant' }, { status: 400 });
  await assert.rejects(auth.getHiggsfieldAccessToken(user, 'private-access-1'), { status: 401 });
  assert.equal(state.row, null);
});

test('a rejected bearer without a refresh token clears the connection instead of looping', async () => {
  const { state, start, auth } = fixture();
  state.initial = () => Response.json({ token_type: 'Bearer', access_token: 'once', expires_in: 3600 });
  await (await start()).callback();
  assert.equal(await auth.getHiggsfieldAccessToken(user), 'once');
  await assert.rejects(auth.getHiggsfieldAccessToken(user, 'once'), { status: 401 });
  assert.deepEqual(await auth.higgsfieldConnection(user), { configured: true, connected: false, isAdmin: true });
});

test('a refresh in flight cannot restore a disconnected account', async () => {
  const { state, start, auth } = fixture();
  await (await start()).callback();
  state.refresh = async () => {
    await auth.disconnectHiggsfield(user);
    return Response.json({ token_type: 'bearer', access_token: 'stale', expires_in: 3600 });
  };
  await assert.rejects(auth.getHiggsfieldAccessToken(user, 'private-access-1'), { status: 401 });
  assert.equal(state.row, null);
});

test('only approved Glide admins can initiate, finish or revoke a shared grant', async () => {
  const { state, route, post, start, auth } = fixture();
  await (await start()).callback();
  const pending = await start();
  state.user = { id: viewer };
  const connected = state.row;
  assert.equal((await post('connect')).status, 403);
  assert.equal((await post('disconnect')).status, 403);
  assert.match((await pending.callback()).headers.get('location'), /higgsfield=error/);
  await assert.rejects(auth.requireHiggsfieldAdmin(), { status: 403 });
  await assert.rejects(auth.beginHiggsfieldAuthorization(viewer), { status: 403 });
  await assert.rejects(auth.disconnectHiggsfield(viewer), { status: 403 });
  assert.equal(state.row, connected);
  state.profiles.get(viewer).approved = false;
  await assert.rejects(auth.getHiggsfieldSession(viewer), { status: 403 });
  assert.equal((await route('connection').GET()).status, 403);
  assert.equal(state.calls.length, 1);
});

test('a personal grant cannot be copied to the shared table, even with the same key and admin', async () => {
  const { auth, state } = fixture();
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', Buffer.from(state.env.HIGGSFIELD_TOKEN_ENCRYPTION_KEY, 'base64'), iv);
  cipher.setAAD(Buffer.from(JSON.stringify([auth.higgsfieldClientMetadata().client_id, user, 'tokens'])));
  const data = JSON.stringify({ accessToken: 'personal', expiresAt: state.now + 3600_000 });
  state.row = {
    singleton: true, admin_user_id: user, connection_id: randomUUID(),
    encrypted_tokens: Buffer.concat([iv, cipher.update(data), cipher.final(), cipher.getAuthTag()]).toString('base64url'),
  };
  await assert.rejects(auth.getHiggsfieldSession(viewer), { status: 401 });
  assert.equal((await auth.higgsfieldConnection(user)).connected, false);
  assert.equal(state.calls.length, 0);
});

test('concurrent pending callbacks cannot overwrite another admin’s grant or resurrect a disconnect', async () => {
  const { state, post, start } = fixture();
  const pending = await start();
  state.user = { id: secondAdmin };
  await (await start()).callback();
  const connected = state.row;
  state.user = { id: user };
  assert.match((await pending.callback()).headers.get('location'), /higgsfield=error/);
  assert.equal(state.row, connected);
  const replacing = await start();
  await post('disconnect');
  assert.match((await replacing.callback()).headers.get('location'), /higgsfield=error/);
  assert.equal(state.row, null);
  assert.equal(state.calls.filter(call => call.fields.grant_type === 'authorization_code').length, 1);
});

test('an account switch during refresh cannot supply another account’s token or erase its grant', async () => {
  for (const invalid of [false, true]) {
    const { state, start, auth } = fixture();
    await (await start()).callback();
    const first = await auth.getHiggsfieldSession(viewer);
    state.refresh = async () => {
      state.user = { id: secondAdmin };
      await (await start()).callback();
      return invalid ? Response.json({ error: 'invalid_grant' }, { status: 400 })
        : Response.json({ token_type: 'bearer', access_token: 'stale', expires_in: 3600 });
    };
    await assert.rejects(auth.getHiggsfieldSession(viewer, first.accessToken, first.connectionId), { status: invalid ? 401 : 409 });
    const current = await auth.getHiggsfieldSession(viewer);
    assert.equal(current.accessToken, 'private-access-3');
    assert.notEqual(current.connectionId, first.connectionId);
    assert.equal(state.row.admin_user_id, secondAdmin);
    await assert.rejects(auth.getHiggsfieldSession(viewer, first.accessToken, first.connectionId), { status: 409 });
    await assert.rejects(auth.getHiggsfieldSession(viewer, undefined, first.connectionId), { status: 409 });
    assert.equal(state.calls.length, 3);
  }
});

test('shared migration starts empty, denies browser access, and clears grants on loss of admin rights', async () => {
  const db = new PGlite();
  try {
    await db.exec(`CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role BYPASSRLS;
      CREATE SCHEMA auth; CREATE TABLE auth.users(id uuid PRIMARY KEY);
      CREATE TABLE profiles(id uuid PRIMARY KEY, approved boolean, is_admin boolean);
      GRANT SELECT, UPDATE ON profiles TO service_role;
      INSERT INTO auth.users VALUES ('${user}'), ('${viewer}');
      INSERT INTO profiles VALUES ('${user}', true, true), ('${viewer}', true, false);`);
    const apply = name => db.exec(readFileSync(new URL('../supabase/migrations/' + name + '.sql', import.meta.url), 'utf8'));
    await apply('023_higgsfield_connections');
    await db.query('INSERT INTO higgsfield_connections(user_id,encrypted_tokens) VALUES ($1,$2)', [user, 'personal']);
    await apply('025_higgsfield_shared_connection');
    const read = async () => (await db.query('SELECT * FROM higgsfield_shared_connection')).rows;
    assert.deepEqual(await read(), []);
    assert.equal((await db.query('SELECT * FROM higgsfield_connections')).rows.length, 1);
    const connect = (id = user, singleton = true) => db.query(
      'INSERT INTO higgsfield_shared_connection(admin_user_id,encrypted_tokens,singleton) VALUES ($1,$2,$3)', [id, 'shared', singleton],
    );
    await db.exec('SET ROLE service_role');
    await assert.rejects(connect(viewer), /approved Glide admin/);
    await assert.rejects(connect(user, false), /check constraint/);
    await connect();
    await assert.rejects(connect(), /duplicate key/);
    assert.equal((await read()).length, 1);
    await db.exec('RESET ROLE');
    for (const role of ['anon', 'authenticated']) {
      await db.exec('SET ROLE ' + role);
      await assert.rejects(db.query('SELECT * FROM higgsfield_connections'), /permission denied/);
      await assert.rejects(read(), /permission denied/);
      await assert.rejects(db.query('DELETE FROM higgsfield_shared_connection'), /permission denied/);
      await assert.rejects(connect(), /permission denied/);
      await db.exec('RESET ROLE');
    }
    await db.query('UPDATE profiles SET is_admin=false WHERE id=$1', [user]);
    assert.deepEqual(await read(), []);
    await assert.rejects(connect(), /approved Glide admin/);
    await db.query('UPDATE profiles SET is_admin=true WHERE id=$1', [user]);
    assert.deepEqual(await read(), []);
    await connect();
    await db.query('UPDATE profiles SET approved=false WHERE id=$1', [user]);
    assert.deepEqual(await read(), []);
    await assert.rejects(connect(), /approved Glide admin/);
    await db.query('UPDATE profiles SET approved=true WHERE id=$1', [user]);
    await connect();
    await db.query('DELETE FROM profiles WHERE id=$1', [user]);
    assert.deepEqual(await read(), []);
    await db.query('INSERT INTO profiles VALUES ($1,true,true)', [user]);
    await connect();
    await db.query('DELETE FROM auth.users WHERE id=$1', [user]);
    assert.deepEqual(await read(), []);
    assert.deepEqual((await db.query('SELECT * FROM higgsfield_connections')).rows, []);
  } finally {
    await db.close();
  }
});
