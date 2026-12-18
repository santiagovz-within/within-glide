import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import ts from 'typescript';

const require = createRequire(import.meta.url);
const user = '2461f719-59a6-4ef2-9047-02c5311eea42';
const flow = 'e58385a9-1b03-4fc2-8c51-ff7df79d6e85';
const mcpUrl = 'https://mcp.higgsfield.ai/mcp';
const image = 'gcs:refs/' + user + '/item.jpg';
const video = 'gcs:' + user + '/clip.mp4';
const canvas = {
  sourceType: 'canvas', sourceId: flow, nodeId: 'node-1', previousIdentity: '',
  generationRunId: '411230f9-0a7c-4897-a12a-bbb3a40974d3',
};
const soul = { ...canvas, prompt: ' Fog ', model: 'higgsfield-soul-2', aspectRatio: '9:16', resolution: '1.5K' };
const genjutsu = {
  ...canvas, model: 'higgsfield-genjutsu', generationMode: 'reference-to-video',
  genjutsuMode: 'object-swap', referenceImageUrls: [image], referenceVideoUrls: [video], videoResolution: '720p',
};

// Load the real routes, SDK, media validation and model catalogs. Only replace
// identity, persistence, binary transfers and the network boundary.
const compiled = new Map();
function fixture() {
  const rows = new Map();
  const calls = [];
  const state = {
    jobs: new Map(), holds: [], receipts: [], quotes: [], trainings: [], quote: { cost_credits: 8 },
    rows, calls, user, connected: true, attempts: 0, saved: 0, imports: [], auth: [] };
  const db = { from(table) {
    const where = {};
    let patch;
    return {
      select() { return this; }, limit() { return this; }, order() { return this; },
      eq(key, value) { where[key] = value; return this; },
      is(key, value) { where[key] = value; return this; },
      async insert(row) {
        assert.equal(table, 'generations');
        if (rows.has(row.id)) return { error: { code: '23505' } };
        rows.set(row.id, { created_at: new Date().toISOString(), ...row });
        return {};
      },
      update(value) { patch = value; return this; },
      matching() { return state.trainings.filter(row => Object.entries(where).every(([k, v]) => row[k] === v)); },
      async maybeSingle() {
        if (table === 'higgsfield_characters') return { data: this.matching()[0] };
        if (table === 'flows') {
          assert.equal(where.user_id, user);
          assert.equal(where.is_gcs_only, false);
          assert.equal(patch.gcs_only_eligible, false);
          return { data: state.privateFlow ? null : { id: flow } };
        }
        assert.equal(table, 'generations');
        const row = rows.get(where.id);
        if (!row || Object.entries(where).some(([key, val]) =>
          (key === 'parameters->>jobId' ? row.parameters.jobId ?? null : row[key]) !== val)) return { data: null };
        if (patch && state.writeError) return { error: {} };
        if (patch) Object.assign(row, patch);
        return { data: row };
      },
      then(yes, no) {
        if (table === 'higgsfield_characters') return yes({ data: this.matching() });
        return this.maybeSingle().then(yes, no);
      },
    };
  } };
  class HiggsfieldAuthError extends Error {
    constructor(message, status) { super(message); this.status = status; }
  }
  const auth = {
    HIGGSFIELD_MCP_URL: mcpUrl, HiggsfieldAuthError,
    requireHiggsfieldUser: () => state.user,
    higgsfieldConnection: () => ({ connected: state.connected, isAdmin: false }),
    getHiggsfieldSession: (actor, previous, expectedId) => {
      assert.equal(actor, user);
      if (previous) assert.equal(expectedId, 'shared-connection');
      if (!state.connected) throw new HiggsfieldAuthError('Reconnect Higgsfield.', 401);
      state.auth.push(previous);
      return { accessToken: previous ? 'refreshed' : 'original', connectionId: 'shared-connection' };
    },
  };
  async function fetch(url, init) {
    assert.equal(String(url), mcpUrl);
    assert.equal(init.redirect, 'error');
    assert.ok(/^Bearer (original|refreshed)$/.test(init.headers.get('authorization')));
    if (init.method === 'GET') return new Response(null, { status: 405 });
    const { method, params, id } = JSON.parse(init.body);
    const reply = result => Response.json({ jsonrpc: '2.0', id, result });
    if (method === 'initialize') return reply({
      protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1' },
    });
    if (method === 'notifications/initialized') return new Response(null, { status: 202 });
    if (method === 'tools/list') return reply({ tools: ['generate_image', 'generate_video', 'estimate_image_cost', 'estimate_video_cost'].map(name => ({
      name, inputSchema: { type: 'object', properties: { params: { type: state.encoding ?? 'object' } } },
    })) });
    assert.equal(method, 'tools/call');
    const { name, arguments: args } = params;
    if (name.startsWith('estimate_')) {
      state.quotes.push([name, args]);
      if (state.quoteError) return reply({ isError: true, content: [{ type: 'text', text: 'Quote unavailable.' }] });
      return reply({ content: [], structuredContent: state.quote });
    }
    calls.push([name, args]);
    if (state.rejectToken && init.headers.get('authorization') === 'Bearer original') return new Response(null, { status: 401 });
    if (state.failNetwork) throw new Error('sensitive URL and credentials');
    if (state.toolError) return reply({ isError: true, content: [{ type: 'text', text: state.toolError }] });
    const payload = name === 'job_status' ? state.status
      : name === 'get_presets' ? state.presets
      : name === 'show_characters' ? state.characters
      : state.receipt ?? { job_ids: ['job-1'], cost_credits: 7 };
    return reply({ content: [{ type: 'text', text: JSON.stringify(payload) }] });
  }
  const usage = {
    getHiggsfieldUsage: () => state.usage ?? ({ used: 2, limit: null, remaining: null, unknown: 1, isAdmin: false, users: ['private'] }),
    reserveHiggsfieldCredits: async (...args) => {
      state.holds.push(args);
      if (state.deny) throw new (load('@/lib/higgsfield/mcp').HiggsfieldError)('Credit limit reached', 402);
      return !state.duplicate;
    },
    reconcileHiggsfieldCredits: async (...args) => { state.receipts.push(args); },
    bindHiggsfieldJob: async (owner, id, job) => {
      if (state.bindFailures > 0) { state.bindFailures--; throw new Error('interrupted'); }
      state.jobs.set(owner + id, job);
    },
    getOwnedHiggsfieldJob: async (owner, id) => state.jobs.get(owner + id) ?? null,
  };
  const mocks = {
    './usage': usage, '@/lib/higgsfield/usage': usage,
    'server-only': {}, '@/lib/higgsfield/auth': auth, './auth': auth,
    '@/lib/supabase/server': { createAdminClient: () => db, createClient: () => db },
    '@/lib/dailyBudgetServer': { assertDailyBudget() { if (state.budgetError) throw state.budgetError; },
      budgetErrorResponse: e => e === state.budgetError ? Response.json({ error: 'budget' }, { status: 402 }) : null },
    '@/lib/generationAttempt': { async registerGenerationAttempt() { state.attempts++; } },
    '@/lib/gcs': { signGcsRef: ref => 'signed-' + ref },
    '@/lib/higgsfield/media': {
      importReference(_call, ref, kind) { state.imports.push(ref); return 'confirmed-' + kind; },
      saveResult(owner, id, kind, url) {
        assert.equal(owner, user);
        assert.equal(url, 'https://cdn.higgsfield.ai/output');
        state.saved++;
        return { mediaUrl: 'gcs:' + owner + '/' + id + (kind === 'image' ? '.jpg' : '.mp4') };
      },
    },
  };
  const cache = new Map();
  function load(name, base = process.cwd()) {
    if (mocks[name]) return mocks[name];
    if (!name.startsWith('@/') && !name.startsWith('.')) return require(name);
    const file = name.startsWith('@/') ? join(process.cwd(), 'src', name.slice(2)) : resolve(base, name);
    if (cache.has(file)) return cache.get(file);
    if (!compiled.has(file)) {
      const { outputText } = ts.transpileModule(readFileSync(file + '.ts', 'utf8'), {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
      });
      compiled.set(file, new Function('require', 'exports', 'fetch', outputText));
    }
    const mod = {};
    cache.set(file, mod);
    compiled.get(file)(id => load(id, dirname(file)), mod, fetch);
    return mod;
  }
  const flowClients = load('@/lib/flowClients');
  flowClients.requireGenerationClient = () => {
    if (state.noClient) throw new flowClients.FlowClientError('Choose a client', 409);
  };
  const generate = load('@/app/api/higgsfield/generate/route').POST;
  const status = load('@/app/api/higgsfield/status/[requestId]/route').GET;
  return { state, load,
    post: body => generate(new Request('https://example.com/api/higgsfield/generate', { method: 'POST', body: JSON.stringify(body) })),
    poll: requestId => status(null, { params: Promise.resolve({ requestId }) }),
  };
}

test('Soul generation uses only selected fields, reserves each canvas slot once and persists separate credit units', async () => {
  const { state, post } = fixture();
  const input = { ...soul, higgsfieldStyleId: 'style-1', generationSlotCount: 2, malicious: 'ignored' };
  const response = await post(input);
  const result = await response.json();
  assert.equal(response.status, 200, JSON.stringify(result));
  assert.equal(result.generationId, result.requestId);
  assert.equal(result.requests[0].endpoint, 'higgsfield/soul-2');
  const row = state.rows.get(result.requestId);
  assert.equal(row.fal_request_id, undefined);
  assert.equal(row.parameters.jobId, undefined);
  assert.equal(state.jobs.get(user + row.id), 'job-1');
  assert.deepEqual(state.holds, [[user, row.id, 'soul-2', 8]]);
  assert.deepEqual(state.receipts, [[user, row.id, 7]]);
  assert.deepEqual(state.quotes, [['estimate_image_cost', state.calls[0][1]]]);
  assert.equal(row.status, 'processing');
  assert.deepEqual(state.calls, [['generate_image', { params: {
    model: 'soul_2', prompt: 'Fog', quality: '1.5k', aspect_ratio: '9:16', style_id: 'style-1',
  } }]]);
  assert.equal((await (await post(input)).json()).requestId, result.requestId);
  assert.equal(state.calls.length, 1);
  assert.notEqual((await (await post({ ...input, slotIndex: 1 })).json()).requestId, result.requestId);
  assert.equal(state.calls.length, 2);
});

test('chat uses an owned image and the advertised string-encoded params schema', async () => {
  const { state, post } = fixture();
  state.encoding = 'string';
  const signed = 'https://storage.googleapis.com/within-glide/refs/' + user + '/item.jpg?X-Goog-Signature=secret';
  assert.equal((await post({ ...soul, sourceType: 'chat', referenceImageUrls: [signed] })).status, 200);
  assert.deepEqual(state.imports, [image]);
  assert.deepEqual(JSON.parse(state.calls[0][1].params).medias, [{ role: 'image', value: 'confirmed-image' }]);
  assert.doesNotMatch(JSON.stringify([...state.rows.values()]), /secret/);
});

test('invalid settings, unowned media and unsupported sources are rejected before upload or generation', async () => {
  const { state, post } = fixture();
  for (const body of [
    { ...soul, prompt: '' }, { ...soul, model: 'fal-ai/other' }, { ...soul, resolution: '4K' },
    { ...soul, aspectRatio: '4:5' }, { ...soul, referenceImageUrls: [image, image] },
    { ...soul, referenceImageUrls: [image], higgsfieldStyleId: 'abc' },
    { ...soul, referenceImageUrls: ['gcs:other/file'] }, { ...soul, referenceImageUrls: ['gcs:' + user + '/../secret'] },
    { ...soul, referenceImageUrls: ['https://example.com/img'] }, { ...soul, slotIndex: 4 },
    { ...genjutsu, sourceType: 'chat' }, { ...genjutsu, genjutsuMode: 'text-to-video' },
    { ...genjutsu, referenceVideoUrls: [] }, { ...genjutsu, referenceImageUrls: [] },
    { ...genjutsu, genjutsuMode: 'restyle', genjutsuPreset: 'viral:a' },
  ]) assert.ok([400, 403].includes((await post(body)).status), JSON.stringify(body));
  assert.deepEqual(state.calls, []);
  assert.deepEqual(state.imports, []);
  assert.equal(state.rows.size, 0);
});

test('budget, flow client, disconnected account and GCS-only storage guard precede reference transfer', async () => {
  for (const [option, status] of [['budgetError', 402], ['noClient', 409], ['connected', 401], ['privateFlow', 409]]) {
    const { state, post } = fixture();
    state[option] = option === 'budgetError' ? new Error() : option !== 'connected';
    assert.equal((await post(genjutsu)).status, status);
    assert.equal(state.rows.size, 0);
    assert.deepEqual(state.imports, []);
    assert.deepEqual(state.calls, []);
  }
});

test('both Genjutsu direct modes send confirmed, correctly ordered media IDs and no Fal settings', async () => {
  for (const [mode, model] of [['motion-transfer', 'hf_mult_motion_control'], ['object-swap', 'hf_mult_replace_object']]) {
    const { state, post } = fixture();
    assert.equal((await post({ ...genjutsu, genjutsuMode: mode, draft: true })).status, 200);
    assert.deepEqual(state.calls, [['generate_video', { params: {
      model, resolution: '720p', medias: [{ role: 'image', value: 'confirmed-image' }, { role: 'video', value: 'confirmed-video' }],
    } }]]);
  }
});

test('Restyle checks the selected preset and executes exactly the validated inputs only when ready', async () => {
  for (const ready of [true, false]) {
    const { state, post } = fixture();
    state.presets = { execution: { available: true, readiness: { ready } } };
    const response = await post({ ...genjutsu, genjutsuMode: 'restyle', genjutsuPreset: 'genjutsu-style:abc', prompt: 'ignored' });
    assert.equal(response.status, ready ? 200 : 400);
    assert.equal(state.calls[0][0], 'get_presets');
    assert.equal(state.calls.length, ready ? 2 : 1);
    if (ready) {
      const { initial_inputs, preset_id, source } = state.calls[0][1];
      assert.deepEqual(initial_inputs, { video: ['confirmed-video'], references: ['confirmed-image'], resolution: '720p' });
      assert.deepEqual(state.calls[1], ['execute_preset', { source, preset_id, inputs: initial_inputs }]);
    }
  }
});

test('SDK retries a rejected bearer exactly once and never replays an ambiguous submission', async () => {
  const { state, post } = fixture();
  state.rejectToken = true;
  assert.equal((await post(soul)).status, 200);
  assert.deepEqual(state.auth, [undefined, 'original']);
  assert.equal(state.calls.length, 2);
  const second = fixture();
  second.state.failNetwork = true;
  const result = await second.post(soul);
  assert.equal(result.status, 502);
  assert.doesNotMatch(await result.text(), /sensitive|credentials/);
  assert.equal(second.state.calls.length, 1);
  assert.equal(second.state.receipts[0][2], 'estimated');
  assert.equal([...second.state.rows.values()][0].status, 'failed');
  await second.post(soul);
  assert.equal(second.state.calls.length, 1);
});

test('status is owner-scoped, keeps transient failures recoverable and saves each successful job in Glide', async () => {
  for (const input of [soul, genjutsu]) {
    const { state, post, poll } = fixture();
    const { requestId } = await (await post(input)).json();
    const row = state.rows.get(requestId);
    state.user = 'someone-else';
    assert.equal((await poll(requestId)).status, 404);
    state.user = user;
    state.connected = false;
    assert.equal((await poll(requestId)).status, 401);
    state.connected = true;
    row.parameters.jobId = 'forged-neighbor-id';
    state.status = { status: 'in_progress', poll_after_seconds: 13 };
    assert.deepEqual(await (await poll(requestId)).json(), { status: 'pending', pollAfter: 13 });
    assert.deepEqual(state.calls.at(-1), ['job_status', { jobId: 'job-1' }]);
    assert.equal(row.status, 'processing');
    state.status = { status: 'completed', result_url: 'https://cdn.higgsfield.ai/output' };
    const done = await (await poll(requestId)).json();
    assert.equal(done.status, 'completed');
    assert.equal(done.mediaUrls[0], 'signed-' + row.media_url);
    assert.equal(row.status, 'completed');
    assert.equal(done.videoMetadata?.generationId, input === genjutsu ? requestId : undefined);
    state.connected = false;
    assert.deepEqual(await (await poll(requestId)).json(), done);
    assert.equal(state.saved, 1);
  }
});

test('terminal outcomes require a successful write, never expose raw provider errors or sign another user’s object', async () => {
  const { state, post, poll } = fixture();
  const { requestId } = await (await post(soul)).json();
  const row = state.rows.get(requestId);
  state.status = { status: 'failed', error: 'sensitive' };
  state.writeError = true;
  assert.equal((await poll(requestId)).status, 503);
  assert.equal(row.status, 'processing');
  state.writeError = false;
  assert.equal((await (await poll(requestId)).json()).status, 'failed');
  assert.doesNotMatch(row.error_message, /sensitive/);
  row.status = 'completed';
  row.media_url = 'gcs:other/output.jpg';
  assert.equal((await poll(requestId)).status, 503);
});

test('gallery browsing filters unrelated presets, deduplicates styles and follows cursors with the same filters', async () => {
  const { load } = fixture();
  const { loadStyles } = load('@/lib/higgsfield/catalog');
  const result = await loadStyles(async (tool, args) => {
    assert.equal(tool, 'get_presets');
    assert.equal(args.category, 'genjutsu-styles');
    if (args.cursor !== undefined) assert.equal(args.cursor, 2);
    return { items: [{ preset_id: 'genjutsu-style:1', name: 'Ink', preview_url: 'https://other.com/a' },
      { id: 'viral:x', name: 'Wrong' }, ...(args.cursor ? [{ id: 'genjutsu-style:2', name: 'Clay' }] : [])], next_cursor: 2 };
  }, 'genjutsu');
  assert.deepEqual(result.map(item => item.name), ['Ink', 'Clay']);
  assert.equal(result[0].previewUrl, undefined);
});

test('structured and textual MCP responses are supported and billing errors are sanitized', async () => {
  const { load, state, post } = fixture();
  const { toolData } = load('@/lib/higgsfield/mcp');
  assert.deepEqual(toolData({ content: [], structuredContent: { job_id: 'job-1' } }), { job_id: 'job-1' });
  state.toolError = 'insufficient credits token=secret';
  const res = await post(soul);
  assert.equal(res.status, 402);
  assert.equal(state.receipts[0][2], 'release');
  assert.doesNotMatch(await res.text(), /secret/);
  assert.doesNotMatch(JSON.stringify([...state.rows.values()]), /secret/);
});

test('a disconnected account never requests galleries and catalog errors do not disable plain generations', async () => {
  const { state, load } = fixture();
  const options = () => load('@/app/api/higgsfield/options/route').GET(new Request('https://example.com/?model=soul'));
  state.connected = false;
  assert.deepEqual(await (await options()).json(), { connected: false, isAdmin: false, presets: [], soulStyles: [], soulCharacters: [] });
  assert.equal(state.calls.length, 0);
  state.connected = true;
  state.toolError = 'Styles unavailable';
  assert.deepEqual(await (await options()).json(), {
    connected: true, isAdmin: false, presets: [], soulStyles: [], soulCharacters: [],
    usage: { used: 2, remaining: null, limit: null, unknown: 1 },
  });
  assert.deepEqual(state.calls.map(([name]) => name), ['get_presets']);
});

test('a reservation still awaiting a provider ID can be recovered without submitting again', async () => {
  const { post, poll, state } = fixture();
  const { generationId } = await (await post(soul)).json();
  const row = state.rows.get(generationId);
  state.jobs.clear();
  row.parameters.jobId = 'forged-neighbor-id';
  assert.equal((await (await poll(generationId)).json()).status, 'pending');
  row.created_at = new Date(Date.now() - 16 * 60_000).toISOString();
  assert.equal((await (await poll(generationId)).json()).status, 'failed');
  assert.equal(state.calls.length, 1);
  assert.match(row.error_message, /Higgsfield Assets/);
});

test('MCP wrappers, terminal media and provider polling hints are normalized', () => {
  const { load } = fixture();
  const { toolData } = load('@/lib/higgsfield/mcp');
  const { readJob, acceptedJob } = load('@/lib/higgsfield/generation');
  const reply = toolData({ content: [], structuredContent: { result: { jobs: [{ id: 'job-4' }] } } });
  assert.equal(acceptedJob(reply).jobId, 'job-4');
  assert.deepEqual(readJob({ data: { job: { status: 'running', poll_after_seconds: 22 } } }), { status: 'pending', pollAfter: 22 });
  assert.deepEqual(readJob({ status: 'completed', result: { images: [{ url: 'image-url' }] } }), { status: 'completed', url: 'image-url' });
  assert.throws(() => readJob({ status: 'completed' }), /media file/);
  assert.throws(() => acceptedJob({ status: 'unknown' }), /job ID/);
});

test('only Soul browses characters and sends a single ready identity alongside the chosen style', async () => {
  const { state, load, post } = fixture();
  const options = load('@/app/api/higgsfield/options/route').GET;
  const soulId = 'db9e6973-9948-403a-8593-cf5f68e50fd4';
  state.presets = { items: [{ id: 'style-1', name: 'Ink' }] };
  state.trainings = [
    { user_id: user, soul_id: soulId, name: 'Actor', status: 'completed' },
    { user_id: user, soul_id: flow, name: 'Busy', status: 'processing' },
    { user_id: flow, soul_id: user, name: 'Other', status: 'completed' },
  ];
  const res = await options(new Request('https://example.com/?model=soul'));
  const data = await res.json();
  assert.deepEqual(data.soulCharacters, [{ id: soulId, name: 'Actor' }]);
  assert.equal(data.soulStyles[0].id, 'style-1');
  assert.equal(state.calls.length, 1);
  assert.equal((await post({ ...soul, higgsfieldSoulId: user })).status, 403);
  assert.equal((await post({ ...soul, higgsfieldSoulId: flow })).status, 403);
  assert.equal(state.quotes.length, 0);
  assert.equal(state.rows.size, 0);
  state.calls.length = 0;
  await options(new Request('https://example.com/?model=genjutsu'));
  assert.equal(state.calls.length, 1);
  assert.equal(state.calls[0][0], 'get_presets');
  assert.equal(state.calls[0][1].category, 'genjutsu-styles');
  assert.equal((await post({ ...soul, higgsfieldSoulId: 'garbage' })).status, 400);
  assert.equal((await post({ ...soul, higgsfieldSoulId: soulId, referenceImageUrls: [image] })).status, 400);
  assert.equal((await post({ ...soul, higgsfieldStyleId: 'style-1', higgsfieldSoulId: soulId })).status, 200);
  assert.equal(state.calls.at(-1)[1].params.soul_id, soulId);
  assert.equal(state.calls.at(-1)[1].params.style_id, 'style-1');
});

test('Genjutsu direct modes accept 30 ordered references while Restyle is limited to five', async () => {
  const { state, post } = fixture();
  const refs = Array.from({ length: 30 }, (_, index) => 'gcs:' + user + '/' + index + '.png');
  assert.equal((await post({ ...genjutsu, referenceImageUrls: [...refs, image] })).status, 400);
  assert.equal((await post({ ...genjutsu, genjutsuMode: 'restyle', genjutsuPreset: 'genjutsu-style:abc',
    referenceImageUrls: refs.slice(0, 6) })).status, 400);
  assert.equal((await post({ ...genjutsu, referenceImageUrls: refs })).status, 200);
  assert.deepEqual(state.imports, [...refs, video]);
  assert.equal(state.calls[0][1].params.medias.length, 31);
});

test('only provider quotes are reserved and only their opaque references are used for paid calls', async () => {
  const { post, state, poll } = fixture();
  state.quote = { data: { quote_ref: 'quote:server-id', estimated_cost: { credits: '4.5' } } };
  state.receipt = { job_id: 'job-2', balance: 800 };
  state.bindFailures = 2;
  const { requestId } = await (await post({ ...genjutsu, quote_ref: 'attacker', credits: 0 })).json();
  assert.equal(state.quotes[0][0], 'estimate_video_cost');
  assert.equal(state.quotes[0][1].params.model, 'hf_mult_replace_object');
  assert.deepEqual(state.calls, [['generate_video', { params: { ref: 'quote:server-id' } }]]);
  assert.deepEqual(state.holds, [[user, requestId, 'genjutsu', 4.5]]);
  assert.deepEqual(state.receipts, [[user, requestId, 'estimated']]);
  state.status = { data: { job: { status: 'failed', credits_used: 0 } } };
  assert.equal((await (await poll(requestId)).json()).status, 'failed');
  assert.deepEqual(state.receipts[1], [user, requestId, 0]);
});

test('an unavailable quote remains unpriced and a duplicate or declined reservation never submits', async () => {
  for (const mode of ['uncapped', 'duplicate', 'deny']) {
    const { state, post } = fixture();
    state[mode] = true;
    state.quoteError = true;
    const res = await post(soul);
    assert.equal(res.status, mode === 'uncapped' ? 200 : mode === 'deny' ? 402 : 409);
    assert.equal(state.holds[0][3], null);
    assert.equal(state.calls.length, mode === 'uncapped' ? 1 : 0);
    assert.equal(state.receipts.length, state.calls.length);
  }
});

test('a known pause is checked before importing references into the shared account', async () => {
  const { post, state } = fixture();
  state.usage = { limit: 0, remaining: 0 };
  assert.equal((await post(genjutsu)).status, 402);
  assert.deepEqual(state.imports, []);
  assert.deepEqual(state.quotes, []);
  assert.deepEqual(state.calls, []);
});

test('Restyle keeps still thumbnails and earlier pages during a recoverable gallery error', async () => {
  const { load } = fixture();
  const { loadStyles } = load('@/lib/higgsfield/catalog');
  const { HiggsfieldAuthError } = load('@/lib/higgsfield/auth');
  const first = { items: [{ id: 'genjutsu-style:123', name: 'Knitted', preview_type: 'video',
    preview_url: 'https://static-public-media.higgsfield.ai/clip.mp4',
    thumbnail_url: 'https://static-public-media.higgsfield.ai/clip.webp',
  }], next_cursor: 2 };
  const call = reason => async (_, args) => {
    if (!args.cursor) return first;
    assert.equal(typeof args.cursor, 'number');
    throw reason;
  };
  assert.deepEqual(await loadStyles(call(new Error('offline')), 'genjutsu'),
    [{ id: 'genjutsu-style:123', name: 'Knitted', previewUrl: first.items[0].thumbnail_url }]);
  await assert.rejects(loadStyles(call(new HiggsfieldAuthError('expired', 401)), 'genjutsu'), { status: 401 });
});

test('live MCP receipts bind results[0].id and status saves generation.results.rawUrl for Soul and Genjutsu', async () => {
  for (const input of [soul, genjutsu]) {
    const { post, state, poll } = fixture();
    const type = input === soul ? 'image' : 'video';
    const generation = { id: 'provider-job', type, status: 'queued', model: 'model', params: {} };
    state.quote = { cost: { credits: 1, credits_exact: 0.12 }, quote_ref: 'quoted' };
    state.receipt = { results: [generation], request_id: 'trace-only' };
    const queued = await post(input);
    assert.equal(queued.status, 200);
    const { requestId } = await queued.json();
    assert.equal(state.jobs.get(user + requestId), generation.id);
    assert.equal(state.holds[0][3], 0.12);
    assert.deepEqual(state.receipts, [[user, requestId, 'estimated']]);
    state.status = { generation: { ...generation, status: 'in_progress' }, poll_after_seconds: 8 };
    assert.deepEqual(await (await poll(requestId)).json(), { status: 'pending', pollAfter: 8 });
    assert.deepEqual(state.calls.at(-1), ['job_status', { jobId: generation.id }]);
    state.status = { generation: { ...generation, status: 'completed',
      results: { rawUrl: 'https://cdn.higgsfield.ai/output', minUrl: 'do-not-save', thumbnailUrl: 'do-not-save' },
      payment: { source: 'credits', credits: 0.12 },
    } };
    assert.equal((await (await poll(requestId)).json()).status, 'completed');
    assert.equal(state.saved, 1);
    assert.deepEqual(state.receipts.at(-1), [user, requestId, 0.12]);
    assert.equal(state.calls.filter(([name]) => name.startsWith('generate_')).length, 1);
  }
});

test('job polling rejects mismatched IDs, unresolved input previews and trace IDs without resubmission', async () => {
  const { state, post, poll, load } = fixture();
  const { acceptedJob } = load('@/lib/higgsfield/generation');
  assert.throws(() => acceptedJob({ request_id: 'trace', results: [] }), /No job ID/);
  state.receipt = { results: [{ id: 'ours', status: 'queued', payment: { credits: 0.32 } }] };
  const { requestId } = await (await post(soul)).json();
  assert.deepEqual(state.receipts, [[user, requestId, 0.32]]);
  for (const [id, previewSource] of [['different', 'result'], ['ours', 'input']]) {
    state.status = { generation: { id, status: 'completed', payment: { credits: 4 },
      results: { rawUrl: 'https://cdn.higgsfield.ai/output', previewSource } } };
    assert.equal((await poll(requestId)).status, 503);
  }
  assert.equal(state.saved, 0);
  assert.equal(state.receipts.length, 1);
  state.status = { generation: { id: 'ours', status: 'ip_detected' } };
  assert.equal((await (await poll(requestId)).json()).status, 'failed');
});

test('an explicit allowance choice submits no job, releases the estimate and never retries', async () => {
  const { post, state } = fixture();
  state.receipt = { unlim_choice: { message: 'provider text' }, request_id: 'trace' };
  const res = await post(soul);
  assert.equal(res.status, 409);
  assert.match((await res.json()).error, /billing choice/);
  assert.equal(state.calls.length, 1);
  assert.equal(state.jobs.size, 0);
  assert.equal(state.receipts[0][2], 'release');
});
