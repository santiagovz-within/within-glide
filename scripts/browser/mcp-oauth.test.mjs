import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:https';
import { spawn, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { loadTypeScript } from '../helpers/load-typescript.mjs';

const require = createRequire(import.meta.url);
const { NextRequest } = require('next/server');
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const userId = '00000000-0000-4000-8000-000000000001';
const grantId = '00000000-0000-4000-8000-000000000002';
const callback = 'https://claude.ai/api/mcp/auth_callback';

function chromeExecutable() {
  const candidates = process.env.CHROME_EXECUTABLE ? [process.env.CHROME_EXECUTABLE] : [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium', '/usr/bin/chromium-browser',
  ];
  const executable = candidates.find(existsSync);
  assert.ok(executable, 'Install Chrome/Chromium or set CHROME_EXECUTABLE for the browser regression.');
  return executable;
}

async function startChrome(directory) {
  const child = spawn(chromeExecutable(), [
    '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    '--disable-background-networking', '--disable-component-update', '--disable-default-apps',
    '--disable-sync', '--disable-extensions', '--metrics-recording-only', '--password-store=basic',
    '--use-mock-keychain', '--ignore-certificate-errors', '--remote-debugging-address=127.0.0.1',
    '--remote-debugging-port=0', `--user-data-dir=${join(directory, 'chrome')}`, 'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe'] });
  let socket;
  const pending = new Map();
  const errors = [];
  try {
    const debuggerUrl = await new Promise((resolve, reject) => {
      let output = '';
      const timer = setTimeout(() => reject(new Error(`Chrome did not start: ${output.slice(-2000)}`)), 15_000);
      child.once('error', error => { clearTimeout(timer); reject(error); });
      child.once('exit', code => { clearTimeout(timer); reject(new Error(`Chrome exited with code ${code}`)); });
      child.stderr.on('data', chunk => {
        output = (output + chunk).slice(-16_000);
        const found = output.match(/DevTools listening on (ws:\/\/\S+)/);
        if (found) { clearTimeout(timer); resolve(found[1]); }
      });
    });
    const pages = await (await fetch(`http://127.0.0.1:${new URL(debuggerUrl).port}/json/list`)).json();
    socket = new WebSocket(pages.find(page => page.type === 'page').webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      socket.onopen = resolve;
      socket.onerror = reject;
    });
    let sequence = 0;
    const listeners = new Map();
    const send = (method, params = {}) => new Promise((resolve, reject) => {
      const id = ++sequence;
      const timer = setTimeout(() => { pending.delete(id); reject(new Error(`CDP timed out: ${method}`)); }, 10_000);
      pending.set(id, { resolve, reject, timer });
      socket.send(JSON.stringify({ id, method, params }));
    });
    socket.onmessage = event => {
      const message = JSON.parse(event.data);
      if (message.id) {
        const call = pending.get(message.id);
        if (!call) return;
        pending.delete(message.id);
        clearTimeout(call.timer);
        if (message.error) call.reject(new Error(message.error.message));
        else call.resolve(message.result);
      } else {
        for (const listener of listeners.get(message.method) ?? []) {
          Promise.resolve().then(() => listener(message.params)).catch(error => errors.push(error));
        }
      }
    };
    const close = async () => {
      socket.close();
      for (const call of pending.values()) {
        clearTimeout(call.timer);
        call.reject(new Error('Browser closed'));
      }
      pending.clear();
      if (child.exitCode === null) {
        const exited = once(child, 'exit');
        child.kill('SIGTERM');
        await Promise.race([exited, pause(2000)]);
        if (child.exitCode === null) { child.kill('SIGKILL'); await exited; }
      }
    };
    return {
      send, close, errors,
      on(method, listener) { listeners.set(method, [...(listeners.get(method) ?? []), listener]); },
      async evaluate(expression) {
        const result = await send('Runtime.evaluate', { expression, returnByValue: true });
        if (result.exceptionDetails) throw new Error(result.exceptionDetails.text);
        return result.result.value;
      },
    };
  } catch (error) {
    socket?.close();
    child.kill('SIGKILL');
    throw error;
  }
}

async function waitFor(predicate, description) {
  const deadline = Date.now() + 10_000;
  let lastError;
  while (Date.now() < deadline) {
    try { if (await predicate()) return; } catch (error) { lastError = error; }
    await pause(40);
  }
  throw new Error(`Timed out waiting for ${description}${lastError ? `: ${lastError.message}` : ''}`);
}

test('native OAuth forms retain their Origin without leaking a referrer to Claude', { timeout: 60_000 }, async t => {
  const directory = mkdtempSync(join(tmpdir(), 'glide-mcp-browser-'));
  let browser;
  let server;
  const previousOrigin = process.env.NEXT_PUBLIC_APP_URL;
  t.after(async () => {
    await browser?.close();
    server?.closeAllConnections();
    if (server?.listening) await new Promise(resolve => server.close(resolve));
    if (previousOrigin === undefined) delete process.env.NEXT_PUBLIC_APP_URL;
    else process.env.NEXT_PUBLIC_APP_URL = previousOrigin;
    rmSync(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  });
  const key = join(directory, 'key.pem');
  const certificate = join(directory, 'certificate.pem');
  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
    '-keyout', key, '-out', certificate, '-subj', '/CN=localhost',
    '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1',
  ], { stdio: 'ignore' });
  chmodSync(key, 0o600);

  const account = { id: userId, email: 'browser-test@within.co', email_confirmed_at: new Date().toISOString() };
  const grants = [];
  const grantCalls = [];
  const revokeCalls = [];
  const posts = [];
  const serverErrors = [];
  const callbacks = [];
  let overridePolicy;
  let origin;
  let authorize;
  let connections;
  const admin = {
    auth: { admin: { getUserById: async id => {
      assert.equal(id, userId);
      return { data: { user: account }, error: null };
    } } },
    from(table) {
      if (table === 'profiles') return { select: () => ({ eq: (_field, id) => {
        assert.equal(id, userId);
        return { maybeSingle: async () => ({ data: { approved: true }, error: null }) };
      } }) };
      assert.equal(table, 'mcp_oauth_grants');
      return {
        select: () => ({ eq: (_field, id) => {
          assert.equal(id, userId);
          return { is: () => ({ gt: () => ({ order: () => ({ limit: async () => ({ data: grants.filter(grant => !grant.revoked_at), error: null }) }) }) }) };
        } }),
        update: changes => ({ eq: (_field, id) => ({ eq: async (_ownerField, owner) => {
          assert.equal(owner, userId);
          assert.equal(id, grantId);
          revokeCalls.push({ id, owner });
          Object.assign(grants.find(grant => grant.id === id), changes);
          return { error: null };
        } }) }),
      };
    },
    async rpc(name, params) {
      assert.equal(name, 'glide_mcp_authorize');
      assert.equal(params.p_user_id, userId);
      assert.equal(params.p_redirect_uri, callback);
      grantCalls.push(params);
      grants.push({ id: grantId, created_at: new Date().toISOString(), expires_at: new Date(Date.now() + 86_400_000).toISOString(), revoked_at: null });
      return { data: grantId, error: null };
    },
  };
  const dependencies = {
    '@/lib/supabase/server': {
      createClient: async () => ({ auth: { getUser: async () => ({ data: { user: account }, error: null }) } }),
      createAdminClient: () => admin,
    },
  };
  server = createServer({ key: readFileSync(key), cert: readFileSync(certificate) }, async (incoming, outgoing) => {
    try {
      const url = new URL(incoming.url, origin);
      const route = url.pathname === '/oauth/authorize' ? authorize : url.pathname === '/oauth/connections' ? connections : null;
      if (!route?.[incoming.method]) { outgoing.writeHead(404); outgoing.end(); return; }
      const chunks = [];
      for await (const chunk of incoming) chunks.push(chunk);
      const body = Buffer.concat(chunks).toString();
      const request = new NextRequest(url, { method: incoming.method, headers: incoming.headers, ...(body ? { body } : {}) });
      const response = await route[incoming.method](request);
      if (incoming.method === 'GET' && overridePolicy) response.headers.set('Referrer-Policy', overridePolicy);
      if (incoming.method === 'POST') posts.push({
        path: url.pathname, origin: incoming.headers.origin, referer: incoming.headers.referer,
        cookie: request.cookies.get('__Host-glide_mcp_csrf')?.value,
        csrf: new URLSearchParams(body).get('csrf'), status: response.status,
        location: response.headers.get('location'), referrerPolicy: response.headers.get('referrer-policy'),
      });
      outgoing.statusCode = response.status;
      for (const [name, value] of response.headers) if (name !== 'set-cookie') outgoing.setHeader(name, value);
      const cookies = response.headers.getSetCookie();
      if (cookies.length) outgoing.setHeader('Set-Cookie', cookies);
      outgoing.end(await response.text());
    } catch (error) {
      serverErrors.push(error);
      outgoing.writeHead(500);
      outgoing.end('Fixture error');
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  origin = `https://127.0.0.1:${server.address().port}`;
  process.env.NEXT_PUBLIC_APP_URL = origin;
  const cache = new Map();
  authorize = loadTypeScript('src/app/oauth/authorize/route.ts', dependencies, cache);
  connections = loadTypeScript('src/app/oauth/connections/route.ts', dependencies, cache);
  browser = await startChrome(directory);
  browser.on('Fetch.requestPaused', async ({ requestId, request }) => {
    if (new URL(request.url).origin === origin) return browser.send('Fetch.continueRequest', { requestId });
    if (request.url.startsWith(`${callback}?`)) {
      callbacks.push(request);
      return browser.send('Fetch.fulfillRequest', {
        requestId, responseCode: 200, responseHeaders: [{ name: 'Content-Type', value: 'text/html' }],
        body: Buffer.from('<!doctype html><title>Local callback stand-in</title><p>Callback received</p>').toString('base64'),
      });
    }
    // The test's fake callback never reaches Claude or any other external service.
    return browser.send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' });
  });
  await browser.send('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] });
  await browser.send('Network.enable');
  const query = new URLSearchParams({
    client_id: 'glide-claude', response_type: 'code', redirect_uri: callback,
    resource: `${origin}/api/mcp`, code_challenge: 'a'.repeat(43), code_challenge_method: 'S256',
    state: 'browser-test-state', scope: 'glide:read glide:write glide:generate',
  });
  const consentUrl = `${origin}/oauth/authorize?${query}`;
  async function visit(url, selector) {
    await browser.send('Page.navigate', { url });
    await waitFor(() => browser.evaluate(`location.href === ${JSON.stringify(url)} && document.readyState === 'complete' && !!document.querySelector(${JSON.stringify(selector)})`), 'OAuth form');
    const { cookies } = await browser.send('Network.getCookies', { urls: [origin] });
    const cookie = cookies.find(item => item.name === '__Host-glide_mcp_csrf');
    assert.ok(cookie, 'HTTPS form should set its __Host CSRF cookie');
    assert.equal(cookie.secure, true);
    assert.equal(cookie.httpOnly, true);
    assert.equal(cookie.sameSite, 'Lax');
    assert.equal(cookie.path, '/');
    assert.equal(cookie.value, await browser.evaluate('document.querySelector("input[name=csrf]").value'));
  }
  async function click(selector) {
    const count = posts.length;
    // Native form navigation is essential: fetch() defaults to CORS mode and
    // would conceal the no-referrer/Origin:null failure seen by the pilot.
    await browser.evaluate(`document.querySelector(${JSON.stringify(selector)}).click(); true`);
    await waitFor(() => posts.length === count + 1, 'native form POST');
    return posts.at(-1);
  }

  await t.test('legacy no-referrer breaks fresh consent despite the matching secure cookie', async () => {
    overridePolicy = 'no-referrer';
    await visit(consentUrl, 'button[value=allow]');
    const posted = await click('button[value=allow]');
    assert.equal(posted.origin, 'null');
    assert.equal(posted.cookie, posted.csrf);
    assert.equal(posted.status, 403);
    assert.equal(grantCalls.length, 0);
    assert.equal(callbacks.length, 0);
  });
  await t.test('production consent preserves Origin and reaches Claude without a referrer', async () => {
    overridePolicy = undefined;
    await visit(consentUrl, 'button[value=allow]');
    const posted = await click('button[value=allow]');
    assert.equal(posted.origin, origin);
    assert.equal(posted.cookie, posted.csrf);
    assert.equal(posted.status, 303);
    assert.equal(posted.referrerPolicy, 'no-referrer');
    assert.equal(grantCalls.length, 1);
    await waitFor(() => callbacks.length === 1, 'intercepted Claude callback');
    const redirected = callbacks[0];
    assert.equal(redirected.method, 'GET');
    assert.equal(Object.keys(redirected.headers).some(name => name.toLowerCase() === 'referer'), false);
    const destination = new URL(redirected.url);
    assert.equal(destination.searchParams.get('state'), 'browser-test-state');
    assert.equal(destination.searchParams.get('iss'), origin);
    assert.match(destination.searchParams.get('code'), /^glide_code_[A-Za-z0-9_-]{43}$/);
  });
  await t.test('legacy no-referrer also blocks disconnect without revoking access', async () => {
    overridePolicy = 'no-referrer';
    await visit(`${origin}/oauth/connections`, 'button[type=submit]');
    const posted = await click('button[type=submit]');
    assert.equal(posted.origin, 'null');
    assert.equal(posted.cookie, posted.csrf);
    assert.equal(posted.status, 403);
    assert.equal(revokeCalls.length, 0);
  });
  await t.test('production disconnect validates the same-origin form and revokes its grant', async () => {
    overridePolicy = undefined;
    await visit(`${origin}/oauth/connections`, 'button[type=submit]');
    const posted = await click('button[type=submit]');
    assert.equal(posted.origin, origin);
    assert.equal(posted.cookie, posted.csrf);
    assert.equal(posted.status, 303);
    assert.equal(posted.location, `${origin}/oauth/connections`);
    assert.deepEqual(revokeCalls, [{ id: grantId, owner: userId }]);
    await waitFor(() => browser.evaluate('document.body.textContent.includes("You have no active Claude connections.")'), 'updated connections page');
  });
  assert.deepEqual(serverErrors, []);
  assert.deepEqual(browser.errors, []);
});
