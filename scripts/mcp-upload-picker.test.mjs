import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { loadTypeScript } from './helpers/load-typescript.mjs';

const origin = 'https://glide.example';
const signedUrl = 'https://storage.googleapis.com/test/staging?signature=private';
const owner = { userId: randomUUID() };

function harness(t) {
  for (const [key, value] of Object.entries({ NEXT_PUBLIC_APP_URL: origin, MCP_JOB_RUNNER_SECRET: 'x'.repeat(48) })) {
    const original = process.env[key];
    t.after(() => { if (original === undefined) delete process.env[key]; else process.env[key] = original; });
    process.env[key] = value;
  }
  const state = { userId: owner.userId, approved: true, ready: false, calls: [] };
  const mocks = {
    'server-only': {},
    '@/lib/supabase/server': {
      createClient: async () => ({
        auth: { getUser: async () => ({ data: { user: state.userId ? { id: state.userId } : null } }) },
      }),
      createAdminClient: () => ({
        auth: { admin: { getUserById: async id => ({ data: { user: { id, email: 'photo@within.co', email_confirmed_at: '2026-01-01' } } }) } },
        from: () => ({ select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: { approved: state.approved } }) }) }) }),
      }),
    },
    '@/lib/mcp/uploads': {
      uploadMcpMedia: async (actor, input) => {
        state.calls.push({ userId: actor.userId, ...input });
        if (state.failure) throw state.failure;
        if (input.action === 'complete') state.ready = true;
        return state.ready ? { status: 'ready', upload_id: input.request_id }
          : { status: 'awaiting_upload', upload_id: input.request_id, upload_url: signedUrl };
      },
    },
  };
  const cache = new Map();
  const { requestMcpUploadLink } = loadTypeScript('src/lib/mcp/uploadPicker.ts', mocks, cache);
  const { GET, POST } = loadTypeScript('src/app/api/mcp/upload/route.ts', mocks, cache);
  const link = requestMcpUploadLink(owner, { request_id: randomUUID() });
  const get = (url = link.picker_url) => GET(new Request(url));
  const post = (body, from = origin, url = link.picker_url) => POST(new Request(url, {
    method: 'POST', headers: from ? { origin: from } : {}, body: new URLSearchParams(body),
  }));
  return { state, requestMcpUploadLink, link, get, post };
}

test('picker has a short-lived signed URL, fresh script nonces, and a restricted connect policy', async t => {
  const now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const { link, requestMcpUploadLink, get } = harness(t);
  const url = new URL(link.picker_url);
  assert.equal(url.origin + url.pathname, origin + '/api/mcp/upload');
  assert.equal(url.searchParams.get('request_id'), link.upload_id);
  assert.equal(Date.parse(link.expires_at) - now, 15 * 60_000);
  for (const secret of [owner.userId, process.env.MCP_JOB_RUNNER_SECRET, 'photo@within.co']) assert.ok(!link.picker_url.includes(secret));
  assert.throws(() => requestMcpUploadLink(owner, { request_id: 'x' }));
  assert.throws(() => requestMcpUploadLink(owner, { request_id: randomUUID(), userId: randomUUID() }));
  const page = await get();
  assert.equal(page.status, 200);
  assert.equal(page.headers.get('cache-control'), 'no-store');
  assert.equal(page.headers.get('referrer-policy'), 'same-origin');
  const policy = page.headers.get('content-security-policy');
  assert.match(policy, /default-src 'none'; script-src 'nonce-[^']+';/);
  assert.ok(policy.includes("connect-src 'self' https://storage.googleapis.com;"));
  assert.ok(policy.includes("frame-ancestors 'none'"));
  const html = await page.text();
  const nonce = html.match(/<script nonce="([^"]+)">/)[1];
  assert.ok(policy.includes("script-src 'nonce-" + nonce + "'"));
  assert.ok(!(await get()).headers.get('content-security-policy').includes(nonce));
  assert.match(html, /photo@within\.co/);
  assert.ok(!html.includes(signedUrl));
  process.env.MCP_JOB_RUNNER_SECRET = 'weak';
  assert.throws(() => requestMcpUploadLink(owner, { request_id: randomUUID() }), { status: 503 });
  delete process.env.MCP_JOB_RUNNER_SECRET;
  assert.throws(() => requestMcpUploadLink(owner, { request_id: randomUUID() }), { status: 503 });
  assert.equal((await get()).status, 503);
});

test('every step requires an approved browser session for the same account and original link', async t => {
  const { state, link, get, post } = harness(t);
  const url = new URL(link.picker_url);
  state.userId = null;
  const login = await get();
  assert.equal(login.status, 303);
  const destination = new URL(login.headers.get('location'));
  assert.equal(destination.origin + destination.pathname, origin + '/login');
  assert.equal(destination.searchParams.get('next'), url.pathname + url.search);
  assert.equal((await post({ action: 'complete' })).status, 401);
  state.userId = randomUUID();
  assert.equal((await get()).status, 403);
  assert.equal((await post({ action: 'complete' })).status, 403);
  state.userId = owner.userId;
  state.approved = false;
  assert.equal((await get()).status, 403);
  assert.equal((await post({ action: 'complete' })).status, 403);
  state.approved = true;
  const modified = new URL(url);
  modified.searchParams.set('request_id', randomUUID());
  assert.equal((await get(modified)).status, 403);
  assert.equal((await post({ action: 'complete' }, origin, modified)).status, 403);
  const extended = new URL(url);
  extended.searchParams.set('expires', String(Date.parse(link.expires_at) + 60_000));
  assert.equal((await get(extended)).status, 403);
  assert.equal((await get(url.href + '&request_id=' + link.upload_id)).status, 400);
  t.mock.method(Date, 'now', () => Date.parse(link.expires_at));
  assert.equal((await get()).status, 400);
  assert.equal((await post({ action: 'complete' })).status, 400);
  assert.equal(state.calls.length, 0);
});

test('same-origin POST accepts only the two picker steps and never displays internal errors', async t => {
  const { state, post } = harness(t);
  for (const from of ['https://example.net', 'null', null]) assert.equal((await post({ action: 'complete' }, from)).status, 403);
  for (const body of ['action=prepare', 'action=inline&data_base64=AAAA', 'action=import_url&url=https://example.com',
    'action=complete&action=complete', 'action=complete&request_id=' + randomUUID(), 'action=prepare&size_bytes=1&size_bytes=2']) {
    assert.equal((await post(body)).status, 400);
  }
  assert.equal((await post({ action: 'complete', extra: 'x'.repeat(16_385) })).status, 413);
  assert.equal(state.calls.length, 0);
  state.failure = new Error('sensitive storage credentials');
  const error = await post({ action: 'complete' });
  assert.equal(error.status, 503);
  assert.equal(error.headers.get('cache-control'), 'no-store');
  assert.doesNotMatch(await error.text(), /sensitive/);
});

// Execute the actual nonce-bound script with a file input and a synthetic GCS endpoint.
async function openPicker({ state, link, get, post }, file) {
  const html = await (await get()).text();
  const listeners = {};
  const addEventListener = (name, handler) => { listeners[name] = handler; };
  const input = { accept: html.match(/accept="([^"]+)"/)[1], files: [file], addEventListener };
  const button = { disabled: true, addEventListener };
  const feedback = {};
  const nodes = { '#file': input, '#upload': button, '#status': feedback };
  const requests = [];
  runInNewContext(html.match(/<script nonce="[^"]+">([\s\S]*?)<\/script>/)[1], {
    document: { querySelector: selector => nodes[selector] },
    location: { href: link.picker_url }, URLSearchParams,
    fetch: async (url, options) => {
      requests.push({ url, ...options });
      if (options.method === 'PUT') return { ok: !state.putFailure };
      return post(options.body, origin, url);
    },
  });
  listeners.change();
  await listeners.click();
  return { input, button, feedback, requests, retry: listeners.click };
}

test('picker sends metadata only to Glide and original bytes only to signed storage, then confirms completion', async t => {
  const h = harness(t);
  const file = new File(['photo bytes'], 'product.png', { type: 'image/png' });
  const { button, feedback, requests } = await openPicker(h, file);
  assert.equal(button.disabled, true);
  assert.match(feedback.textContent, /Return to Claude and say “done”/);
  assert.deepEqual(requests.map(r => [r.url, r.method]), [
    [h.link.picker_url, 'POST'], [signedUrl, 'PUT'], [h.link.picker_url, 'POST'],
  ]);
  const put = requests[1];
  assert.equal(put.body, file);
  assert.equal(put.credentials, 'omit');
  assert.equal(put.referrerPolicy, 'no-referrer');
  assert.deepEqual({ ...put.headers }, { 'Content-Type': 'image/png' });
  assert.deepEqual(h.state.calls, [
    { userId: owner.userId, request_id: h.link.upload_id, action: 'prepare', content_type: file.type, size_bytes: file.size },
    { userId: owner.userId, request_id: h.link.upload_id, action: 'complete' },
  ]);
  const replay = await openPicker(h, file);
  assert.equal(replay.requests.length, 1);
  assert.match(replay.feedback.textContent, /already has a file/);
});

test('picker rejects unsupported files and retries a failed storage PUT without prematurely completing', async t => {
  const h = harness(t);
  for (const file of [{ type: 'application/pdf', size: 1024 }, { type: 'image/jpeg', size: 101 * 1024 * 1024 }]) {
    const rejected = await openPicker(h, file);
    assert.equal(rejected.requests.length, 0);
    assert.equal(rejected.button.disabled, false);
  }
  h.state.putFailure = true;
  const attempt = await openPicker(h, new File(['movie bytes'], 'clip.MOV'));
  assert.equal(attempt.button.disabled, false);
  assert.match(attempt.feedback.textContent, /interrupted/);
  assert.equal(h.state.calls[0].content_type, 'video/quicktime');
  assert.equal(h.state.calls.length, 1);
  h.state.putFailure = false;
  await attempt.retry();
  assert.equal(attempt.button.disabled, true);
  assert.deepEqual(h.state.calls.map(call => call.action), ['prepare', 'prepare', 'complete']);
  assert.ok(h.state.calls.every(call => call.request_id === h.link.upload_id));
});
