import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { randomBytes } from 'node:crypto';
import { test } from 'node:test';
import ts from 'typescript';
import { PGlite } from '@electric-sql/pglite';
import { loadTypeScript } from './helpers/load-typescript.mjs';
const require = createRequire(import.meta.url);
process.env.NEXT_PUBLIC_APP_URL = 'https://glide.example.com';
function modules(admin = {}) {
  const cache = {};
  function load(name) {
    if (cache[name]) return cache[name];
    const source = readFileSync(new URL(`../src/lib/mcp/${name}.ts`, import.meta.url), 'utf8');
    const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } });
    const m = { exports: {} };
    new Function('require', 'module', 'exports', outputText)(dependency => {
      if (dependency === '@/lib/supabase/server') return { createAdminClient: () => admin, createClient: () => admin };
      if (dependency.startsWith('./')) return load(dependency.slice(2));
      return require(dependency);
    }, m, m.exports);
    return cache[name] = m.exports;
  }
  return { load };
}
const m = modules();
const config = m.load('oauthConfig');
const validation = m.load('oauthValidation');
const { hashMcpToken } = m.load('auth');
const user = '00000000-0000-4000-8000-000000000001';
const other = '00000000-0000-4000-8000-000000000002';
const resource = 'https://glide.example.com/api/mcp';
const generationTools = {
  client: 'glide-within-generation-tools',
  redirect: 'https://creative-tools-probe-826731196355.us-central1.run.app/connect/glide/callback',
};
const generationToolsMigration = readFileSync(new URL('../supabase/migrations/031_mcp_generation_tools.sql', import.meta.url), 'utf8');
const verifier = randomBytes(32).toString('base64url');
const challenge = validation.pkceChallenge(verifier);
const randomHash = () => hashMcpToken(randomBytes(32).toString('base64url'));
const authParams = (changes = {}) => new URLSearchParams({
  client_id: 'glide-claude', redirect_uri: config.MCP_REDIRECT_URI,
  response_type: 'code', resource, code_challenge: challenge,
  code_challenge_method: 'S256', state: 'claude-state', scope: config.MCP_SCOPES.join(' '), ...changes,
});
async function database({ legacy = false } = {}) {
  const db = new PGlite();
  await db.exec(`CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
    CREATE SCHEMA auth;
    CREATE TABLE auth.users(id uuid PRIMARY KEY,email text,email_confirmed_at timestamptz,banned_until timestamptz);
    CREATE TABLE public.profiles(id uuid PRIMARY KEY,approved boolean NOT NULL DEFAULT false);
    INSERT INTO auth.users VALUES('${user}','person@within.co',now(),null),('${other}','other@outside.co',now(),null);
    INSERT INTO profiles VALUES('${user}',true),('${other}',true);`);
  await db.exec(readFileSync(new URL('../supabase/migrations/023_mcp_oauth.sql', import.meta.url), 'utf8'));
  if (!legacy) await db.exec(generationToolsMigration);
  return db;
}
async function grant(db, userId = user, scopes = config.MCP_SCOPES, { client = 'glide-claude', redirect = config.MCP_REDIRECT_URI } = {}) {
  const code = randomHash();
  const { rows } = await db.query('SELECT public.glide_mcp_authorize($1,$2,$3,$4,$5,$6,$7) AS id',
    [userId, client, resource, scopes, code, redirect, challenge]);
  return { id: rows[0].id, code };
}
async function exchange(db, g, overrides = {}) {
  const input = { code: g.code, client: 'glide-claude', resource, redirect: config.MCP_REDIRECT_URI,
    challenge, access: randomHash(), refresh: randomHash(), ...overrides };
  const { rows } = await db.query('SELECT public.glide_mcp_exchange_code($1,$2,$3,$4,$5,$6,$7) AS result',
    [input.code,input.client,input.resource,input.redirect,input.challenge,input.access,input.refresh]);
  return { ...rows[0].result, input };
}
async function refresh(db, token, overrides = {}) {
  const input = { refresh: token.input.refresh, client: 'glide-claude', resource, scopes: null,
    access: randomHash(), nextRefresh: randomHash(), ...overrides };
  const { rows } = await db.query('SELECT public.glide_mcp_refresh($1,$2,$3,$4,$5,$6) AS result',
    [input.refresh,input.client,input.resource,input.scopes,input.access,input.nextRefresh]);
  return { ...rows[0].result, input: { ...input, refresh: input.nextRefresh } };
}

test('OAuth discovery identifies one dedicated resource and PKCE public client flow', () => {
  assert.equal(config.protectedResourceMetadata().resource, resource);
  assert.deepEqual(config.protectedResourceMetadata().authorization_servers, ['https://glide.example.com']);
  const metadata = config.authorizationMetadata();
  assert.deepEqual(metadata.code_challenge_methods_supported, ['S256']);
  assert.deepEqual(metadata.token_endpoint_auth_methods_supported, ['none']);
  assert.equal(metadata.registration_endpoint, undefined);
  assert.equal(metadata.authorization_endpoint, 'https://glide.example.com/oauth/authorize');
});
test('authorization rejects callback substitution, invalid resource/client, weak PKCE and unknown scopes', () => {
  assert.equal(validation.parseAuthorizationRequest(authParams()).clientId, 'glide-claude');
  for (const changes of [
    { redirect_uri: 'https://attacker.example/callback' }, { redirect_uri: `${config.MCP_REDIRECT_URI}?next=evil` },
    { client_id: 'another-client' }, { resource: 'https://other.example/api/mcp' },
    { response_type: 'token' }, { code_challenge_method: 'plain' }, { code_challenge: 'short' },
    { scope: 'glide:read admin' }, { state: 'x'.repeat(2049) },
  ]) assert.throws(() => validation.parseAuthorizationRequest(authParams(changes)));
  const duplicates = authParams(); duplicates.append('redirect_uri', config.MCP_REDIRECT_URI);
  assert.throws(() => validation.parseAuthorizationRequest(duplicates));
});
test('Generation Tools has its own exact callback and requires the MCP resource and S256', () => {
  const client = { client_id: generationTools.client, redirect_uri: generationTools.redirect };
  const request = validation.parseAuthorizationRequest(authParams(client));
  assert.equal(request.clientId, client.client_id);
  assert.equal(request.clientName, 'WITHIN Generation Tools');
  assert.equal(request.redirectUri, client.redirect_uri);
  assert.deepEqual(request.scopes, ['glide:read', 'glide:write', 'glide:generate']);
  for (const change of [
    { client_id: 'glide-claude' }, { redirect_uri: config.MCP_REDIRECT_URI },
    { redirect_uri: generationTools.redirect + '/' }, { redirect_uri: generationTools.redirect + '?extra=1' },
    { resource: '' }, { resource: resource + '/' }, { code_challenge_method: 'plain' },
    { code_challenge: '' }, { scope: 'glide:read admin' },
  ]) assert.throws(() => validation.parseAuthorizationRequest(authParams({ ...client, ...change })));
});
test('public Generation Tools token requests bind both grants to the resource and exchange to the callback and verifier', async () => {
  const calls = [];
  const { exchangeOAuthToken, revokeOAuthToken } = modules({
    async rpc(name, params) {
      calls.push({ name, client: params.p_client_id, resource: params.p_resource, redirect: params.p_redirect_uri, challenge: params.p_code_challenge });
      return { data: { expires_in: 3600, scope: config.MCP_SCOPES.join(' ') } };
    },
  }).load('oauth');
  const exchangeForm = {
    client_id: generationTools.client, resource, grant_type: 'authorization_code',
    code: 'glide_code_' + 'x'.repeat(43), redirect_uri: generationTools.redirect, code_verifier: verifier,
  };
  const refreshForm = { client_id: generationTools.client, resource, grant_type: 'refresh_token', refresh_token: 'glide_rt_' + 'x'.repeat(43) };
  for (const form of [exchangeForm, refreshForm]) {
    for (const wrong of ['', resource + '/']) {
      await assert.rejects(exchangeOAuthToken(new URLSearchParams({ ...form, resource: wrong })));
    }
  }
  for (const change of [{ redirect_uri: config.MCP_REDIRECT_URI }, { client_id: 'glide-claude' }, { code_verifier: 'short' }]) {
    await assert.rejects(exchangeOAuthToken(new URLSearchParams({ ...exchangeForm, ...change })));
  }
  assert.equal(calls.length, 0);
  await exchangeOAuthToken(new URLSearchParams(exchangeForm));
  await exchangeOAuthToken(new URLSearchParams(refreshForm));
  await revokeOAuthToken(new URLSearchParams({ client_id: generationTools.client, token: refreshForm.refresh_token }));
  assert.deepEqual(calls, [
    { name: 'glide_mcp_exchange_code', client: generationTools.client, resource, redirect: generationTools.redirect, challenge },
    { name: 'glide_mcp_refresh', client: generationTools.client, resource, redirect: undefined, challenge: undefined },
    { name: 'glide_mcp_revoke', client: generationTools.client, resource: undefined, redirect: undefined, challenge: undefined },
  ]);
});
test('PKCE follows RFC 7636 S256 example and rejects invalid verifiers', () => {
  assert.equal(validation.pkceChallenge('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk'), 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM');
  for (const value of ['', 'short', 'x'.repeat(129), ' '.repeat(43)]) assert.throws(() => validation.pkceChallenge(value));
});
test('OAuth form input enforces content type, size and unique security parameters', async () => {
  await assert.rejects(validation.readOAuthForm(new Request(resource, { method: 'POST', body: '{}' })), /urlencoded/);
  await assert.rejects(validation.readOAuthForm(new Request(resource, { method: 'POST', body: 'x'.repeat(16385), headers: { 'content-type': 'application/x-www-form-urlencoded' } })), /large/);
  assert.throws(() => validation.readUnique(new URLSearchParams('client_id=a&client_id=b'), 'client_id'));
});
test('browser consent requires same-origin POST and the matching HttpOnly CSRF cookie', () => {
  const browser = m.load('oauthBrowser');
  const csrf = 'a'.repeat(43);
  const request = { headers: new Headers({ origin: 'https://glide.example.com' }), cookies: { get: () => ({ value: csrf }) } };
  browser.assertOAuthCsrf(request, new URLSearchParams({ csrf }));
  for (const invalid of [
    { ...request, headers: new Headers({ origin: 'https://evil.example' }) },
    { ...request, headers: new Headers({ origin: 'null' }) },
    { ...request, headers: new Headers() },
    { ...request, cookies: { get: () => undefined } },
    { ...request, cookies: { get: () => ({ value: 'b'.repeat(43) }) } },
  ]) assert.throws(() => browser.assertOAuthCsrf(invalid, new URLSearchParams({ csrf })));
  assert.equal(browser.escapeOAuthHtml('<script>"&\''), '&lt;script&gt;&quot;&amp;&#39;');
});
test('consent CSP allows the exact Claude callback after form submission without broadening script access', () => {
  const response = m.load('oauthBrowser').oauthPage('Connect', '<form method="post" action="/oauth/authorize"></form>');
  assert.equal(response.headers.get('referrer-policy'), 'same-origin');
  const csp = response.headers.get('content-security-policy');
  const directives = Object.fromEntries(csp.split(';').map(value => {
    const [name, ...sources] = value.trim().split(/\s+/);
    return [name, sources];
  }));
  assert.deepEqual(directives['form-action'], ["'self'", config.MCP_REDIRECT_URI]);
  assert.deepEqual(directives['default-src'], ["'none'"]);
  assert.deepEqual(directives['frame-ancestors'], ["'none'"]);
});

function loginProxy(userValue = { id: user }) {
  return loadTypeScript('src/proxy.ts', {
    '@/lib/email': {},
    '@/lib/supabase/server': {},
    '@supabase/ssr': {
      createServerClient(_url, _key, options) {
        return { auth: { async getUser() {
          options.cookies.setAll([{ name: 'sb-test-auth-token', value: 'refreshed-session', options: { path: '/', httpOnly: true, secure: true, sameSite: 'lax' } }]);
          return { data: { user: userValue } };
        } } };
      },
    },
  }).proxy;
}
test('signed-in login returns to the complete connector request and preserves refreshed session cookies', async () => {
  const { NextRequest } = require('next/server');
  const next = `/oauth/authorize?${authParams()}`;
  const request = new NextRequest(`https://glide.example.com/login?next=${encodeURIComponent(next)}`);
  const response = await loginProxy()(request);
  assert.equal(response.headers.get('location'), `https://glide.example.com${next}`);
  assert.equal(response.cookies.get('sb-test-auth-token').value, 'refreshed-session');
  assert.match(response.headers.get('set-cookie'), /HttpOnly/);
  assert.match(response.headers.get('set-cookie'), /Secure/);
});
test('login return rejects external destinations, normalization bypasses and login loops', async () => {
  const { NextRequest } = require('next/server');
  for (const next of ['https://evil.example', '//evil.example', '/\\evil.example', '/\n/evil.example', '/login', '/foo/../login?next=/login']) {
    const response = await loginProxy()(new NextRequest(`https://glide.example.com/login?next=${encodeURIComponent(next)}`));
    assert.equal(response.headers.get('location'), 'https://glide.example.com/dashboard');
  }
});
test('unauthenticated dashboard redirects retain session clearing or refresh cookies', async () => {
  const { NextRequest } = require('next/server');
  const response = await loginProxy(null)(new NextRequest('https://glide.example.com/dashboard'));
  assert.equal(response.headers.get('location'), 'https://glide.example.com/login');
  assert.equal(response.cookies.get('sb-test-auth-token').value, 'refreshed-session');
});
test('registration preserves existing Claude grants and isolates issuance, exchange, refresh and revocation by client', async () => {
  const db = await database({ legacy: true });
  try {
    const existing = await exchange(db, await grant(db));
    const pending = await grant(db);
    await db.exec(generationToolsMigration);
    assert.equal((await exchange(db, pending, generationTools)).error, 'invalid_grant');
    assert.equal((await exchange(db, pending)).user_id, user);
    for (const mismatch of [
      { client: generationTools.client }, { redirect: generationTools.redirect },
      { ...generationTools, redirect: generationTools.redirect + '/' }, { ...generationTools, client: 'unknown' },
    ]) await assert.rejects(grant(db, user, config.MCP_SCOPES, mismatch));
    const g = await grant(db, user, config.MCP_SCOPES, generationTools);
    for (const mismatch of [
      {}, { client: generationTools.client }, { redirect: generationTools.redirect },
      { ...generationTools, challenge: 'x'.repeat(43) }, { ...generationTools, resource: resource + '/' },
    ]) assert.equal((await exchange(db, g, mismatch)).error, 'invalid_grant');
    const issued = await exchange(db, g, generationTools);
    assert.equal(issued.user_id, user);
    assert.equal(issued.expires_in, 3600);
    assert.equal(issued.scope, config.MCP_SCOPES.join(' '));
    const client = { client: generationTools.client };
    assert.equal((await refresh(db, existing, client)).error, 'invalid_grant');
    assert.equal((await refresh(db, issued)).error, 'invalid_grant');
    await db.query('SELECT glide_mcp_revoke($1,$2)', [issued.input.access, 'glide-claude']);
    await db.query('SELECT glide_mcp_revoke($1,$2)', [existing.input.access, generationTools.client]);
    const rotated = await refresh(db, issued, client);
    assert.equal(rotated.user_id, user);
    const expiry = await db.query(`SELECT bool_and(t.refresh_expires_at = g.expires_at AND g.expires_at = g.created_at + interval '30 days') AS fixed
      FROM mcp_oauth_tokens t JOIN mcp_oauth_grants g ON g.id = t.grant_id WHERE g.id = $1`, [g.id]);
    assert.equal(expiry.rows[0].fixed, true);
    assert.equal((await refresh(db, issued, client)).error, 'invalid_grant');
    assert.equal((await refresh(db, rotated, client)).error, 'invalid_grant');
    assert.equal((await refresh(db, existing)).user_id, user);
  } finally { await db.close(); }
});
test('code exchange binds verifier, callback, client and audience before consumption', async () => {
  const db = await database();
  try {
    const g = await grant(db);
    for (const overrides of [{ challenge: 'z'.repeat(43) }, { resource: 'https://other.example/api/mcp' }, { client: 'other' }, { redirect: 'https://evil.example' }]) {
      assert.equal((await exchange(db, g, overrides)).error, 'invalid_grant');
    }
    assert.equal((await db.query('SELECT consumed_at FROM mcp_oauth_codes')).rows[0].consumed_at, null);
    const token = await exchange(db, g);
    assert.equal(token.user_id, user);
    assert.equal(token.expires_in, 3600);
    const stored = (await db.query('SELECT * FROM mcp_oauth_tokens')).rows[0];
    assert.equal(stored.access_token_hash, token.input.access);
    assert.equal(stored.refresh_token_hash, token.input.refresh);
    assert.equal(stored.scopes.length, 3);
    assert.equal((await exchange(db, g)).error, 'invalid_grant');
    assert.ok((await db.query('SELECT revoked_at FROM mcp_oauth_grants')).rows[0].revoked_at);
  } finally { await db.close(); }
});
test('competing code redemptions issue one pair and detect reuse', async () => {
  const db = await database();
  try {
    const g = await grant(db);
    const results = await Promise.all([exchange(db, g), exchange(db, g)]);
    assert.equal(results.filter(result => !result.error).length, 1);
    assert.equal((await db.query('SELECT * FROM mcp_oauth_tokens')).rows.length, 1);
  } finally { await db.close(); }
});
test('expired codes and revoked grants cannot issue tokens', async () => {
  const db = await database();
  try {
    const g = await grant(db);
    await db.query("UPDATE mcp_oauth_codes SET expires_at=now()-interval '1 second' WHERE code_hash=$1", [g.code]);
    assert.equal((await exchange(db, g)).error, 'invalid_grant');
    const revoked = await grant(db);
    await db.query('UPDATE mcp_oauth_grants SET revoked_at=now() WHERE id=$1', [revoked.id]);
    assert.equal((await exchange(db, revoked)).error, 'invalid_grant');
  } finally { await db.close(); }
});
test('refresh rotation permits scope reduction, rejects escalation, and revokes family on replay', async () => {
  const db = await database();
  try {
    const token = await exchange(db, await grant(db, user, ['glide:read', 'glide:write']));
    assert.equal((await refresh(db, token, { scopes: ['glide:generate'] })).error, 'invalid_scope');
    assert.equal((await refresh(db, token, { resource: 'https://wrong.example/api/mcp' })).error, 'invalid_grant');
    const next = await refresh(db, token, { scopes: ['glide:read'] });
    assert.equal(next.scope, 'glide:read');
    assert.ok((await db.query('SELECT rotated_at FROM mcp_oauth_tokens WHERE access_token_hash=$1', [token.input.access])).rows[0].rotated_at);
    assert.equal((await refresh(db, token)).error, 'invalid_grant');
    assert.equal((await refresh(db, next)).error, 'invalid_grant');
  } finally { await db.close(); }
});
test('account domain, confirmation, approval and suspension are checked in issuance and refresh', async () => {
  const db = await database();
  try {
    await assert.rejects(grant(db, other), /WITHIN/);
    for (const [update, reset] of [
      ["UPDATE profiles SET approved=false WHERE id=$1", "UPDATE profiles SET approved=true WHERE id=$1"],
      ["UPDATE auth.users SET email_confirmed_at=null WHERE id=$1", "UPDATE auth.users SET email_confirmed_at=now() WHERE id=$1"],
      ["UPDATE auth.users SET banned_until=now()+interval '1 day' WHERE id=$1", "UPDATE auth.users SET banned_until=null WHERE id=$1"],
    ]) {
      const token = await exchange(db, await grant(db));
      await db.query(update, [user]);
      await assert.rejects(grant(db), /WITHIN/);
      assert.equal((await refresh(db, token)).error, 'invalid_grant');
      await db.query(reset, [user]);
    }
  } finally { await db.close(); }
});
test('token revocation affects only the matching connection; browser roles cannot read credentials or call RPCs', async () => {
  const db = await database();
  try {
    const a = await exchange(db, await grant(db));
    const b = await exchange(db, await grant(db));
    await db.query('SELECT glide_mcp_revoke($1,$2)', [a.input.access, 'glide-claude']);
    assert.equal((await refresh(db, a)).error, 'invalid_grant');
    assert.equal((await refresh(db, b)).error, undefined);
    await db.exec('SET ROLE authenticated;');
    await assert.rejects(db.query('SELECT * FROM mcp_oauth_tokens'), /permission denied/);
    await assert.rejects(db.query('SELECT glide_mcp_user_allowed($1)', [user]), /permission denied/);
    await assert.rejects(grant(db, user, config.MCP_SCOPES, generationTools), /permission denied/);
  } finally { await db.close(); }
});
function authHarness({ token = {}, grant: grantPatch = {}, profile = {}, account = {}, tokenError = null } = {}) {
  const future = new Date(Date.now() + 3600000).toISOString();
  const values = {
    mcp_oauth_tokens: { grant_id: 'grant', scopes: ['glide:read'], expires_at: future, rotated_at: null, ...token },
    mcp_oauth_grants: { id: 'grant', user_id: user, client_id: 'glide-claude', resource, expires_at: future, revoked_at: null, ...grantPatch },
    profiles: { approved: true, ...profile },
  };
  const reads = [];
  const admin = { auth: { admin: { getUserById: async () => ({ data: { user: { id: user, email: 'person@within.co', email_confirmed_at: new Date().toISOString(), ...account } } }) } },
    from(table) { const filters = []; const q = { select: () => q, eq: (key, value) => { filters.push([key, value]); return q; },
      maybeSingle: async () => { reads.push({ table, filters }); return { data: values[table], error: table === 'mcp_oauth_tokens' ? tokenError : null }; } }; return q; } };
  return { ...modules(admin).load('auth'), reads };
}
test('Generation Tools bearer resolves to the approved user and registered OAuth client', async () => {
  const h = authHarness({ grant: { client_id: generationTools.client }, token: { scopes: config.MCP_SCOPES } });
  const actor = await h.authenticateMcpRequest(new Request(resource, { headers: { authorization: 'Bearer glide_at_' + 'a'.repeat(43) } }));
  assert.equal(actor.userId, user);
  assert.equal(actor.clientId, generationTools.client);
  h.requireMcpScope(actor, 'glide:generate');
});
test('MCP bearer validation hashes tokens and resolves current user approval', async () => {
  const h = authHarness();
  const raw = `glide_at_${'a'.repeat(43)}`;
  const actor = await h.authenticateMcpRequest(new Request(resource, { headers: { authorization: `Bearer ${raw}` } }));
  assert.equal(actor.userId, user);
  assert.deepEqual(h.reads[0].filters, [['access_token_hash', hashMcpToken(raw)]]);
  assert.ok(!JSON.stringify(h.reads).includes(raw));
  h.requireMcpScope(actor, 'glide:read');
  assert.throws(() => h.requireMcpScope(actor, 'glide:write'), /Reconnect/);
});
test('MCP bearer cannot use cookies, refresh tokens, expired/revoked grants or disabled users', async () => {
  for (const header of [undefined, 'Bearer browser-jwt', `Bearer glide_rt_${'a'.repeat(43)}`]) {
    const headers = header ? { authorization: header } : {};
    await assert.rejects(authHarness().authenticateMcpRequest(new Request(resource, { headers })), error => error.status === 401);
  }
  for (const options of [
    { token: { expires_at: '2000-01-01T00:00:00Z' } }, { token: { rotated_at: new Date().toISOString() } },
    { grant: { resource: 'https://other.example/api/mcp' } }, { grant: { client_id: 'other' } },
    { grant: { revoked_at: new Date().toISOString() } }, { profile: { approved: false } },
    { account: { email: 'person@notwithin.co' } }, { account: { email_confirmed_at: null } },
    { account: { banned_until: new Date(Date.now() + 3600000).toISOString() } },
  ]) await assert.rejects(authHarness(options).authenticateMcpRequest(new Request(resource, { headers: { authorization: `Bearer glide_at_${'a'.repeat(43)}` } })), error => [401,403].includes(error.status));
});
