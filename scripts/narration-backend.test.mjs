import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import ts from 'typescript';

const require = createRequire(import.meta.url);
const { ApiError, ValidationError } = require('@fal-ai/client');
function load(path, imports = {}, globals = {}) {
  const { outputText } = ts.transpileModule(readFileSync(new URL('../' + path, import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  const exports = {};
  new Function('require', 'exports', ...Object.keys(globals), outputText)(
    name => name === 'server-only' ? {} : imports[name] ?? require(name), exports, ...Object.values(globals));
  return exports;
}
const api = load('src/lib/api/narration.ts');
const clients = load('src/lib/flowClients.ts');
const defaults = api.DEFAULT_NARRATION_SETTINGS;
const authId = randomUUID();
const flowId = randomUUID();
const sessionId = randomUUID();
const nodeId = 'narrationNode-' + randomUUID();
const body = (overrides = {}) => ({
  sourceType: 'chat', sourceId: sessionId, paragraphId: randomUUID(), takeId: randomUUID(),
  text: 'This is the first line.', settings: { ...defaults }, ...overrides,
});

for (const [endpoint, rate] of [
  ['fal-ai/elevenlabs/tts/multilingual-v2', 0.1],
  ['fal-ai/elevenlabs/tts/turbo-v2.5', 0.05],
  ['fal-ai/elevenlabs/tts/eleven-v3', 0.1],
  ['elevenlabs/tts/eleven-v4', 0.08],
  ['elevenlabs/tts/eleven-v4-turbo', 0.04],
]) {
  test(endpoint + ' uses only the controls in the Fal schema and prices the submitted paragraph', () => {
    const model = api.NARRATION_MODELS.find(m => m.endpoint === endpoint);
    assert.ok(model);
    const settings = api.normalizeNarrationSettings({ ...defaults, model: model.id, voice: 'Daniel',
      speed: 0.85, stability: 0.9, similarityBoost: 0.7, style: 0.35, languageCode: 'es', normalization: 'off' });
    const { input } = api.buildNarrationInput(body({ settings, text: '  Hola  ', previousText: 'p'.repeat(600),
      nextText: 'n'.repeat(600), enable_safety_checker: false, output_format: 'pcm_8000', endpoint: 'another-model' }));
    const v3 = endpoint.endsWith('/eleven-v3');
    const classic = !endpoint.includes('/eleven-v');
    assert.deepEqual(input, {
      text: 'Hola', voice: 'Daniel', stability: v3 ? 1 : 0.9, apply_text_normalization: 'off', language_code: 'es',
      ...(!v3 ? { similarity_boost: 0.7 } : {}),
      ...(classic ? { speed: 0.85, style: 0.35, previous_text: 'p'.repeat(500), next_text: 'n'.repeat(500) }
        : { output_format: 'mp3_44100_128' }),
    });
    assert.equal(api.estimateNarrationCost(model.id, 1000), rate);
    assert.throws(() => api.buildNarrationInput(body({ settings, text: 'a'.repeat(model.maxLength + 1) })), /paragraph/);
    assert.doesNotThrow(() => api.buildNarrationInput(body({ settings, text: '🎙'.repeat(model.maxLength) })));
  });
}

test('invalid settings do not silently bill a different voice, model or delivery', () => {
  assert.equal(api.NARRATION_VOICES.length, 21);
  for (const voice of api.NARRATION_VOICES) {
    const { input } = api.buildNarrationInput(body({ settings: { ...defaults, voice } }));
    assert.equal(input.voice, voice);
    assert.equal(input.language_code, undefined);
  }
  for (const patch of [
    { model: 'elevenlabs-music' }, { voice: 'unsupported' }, { speed: '1.2' }, { speed: 0.69 }, { speed: 1.21 },
    { style: -0.1 }, { similarityBoost: 1.1 }, { normalization: 'never' }, { languageCode: 'xx' },
    { stability: null }, { stability: NaN }, { model: 'elevenlabs-eleven-v3', stability: 0.4 },
  ]) assert.throws(() => api.buildNarrationInput(body({ settings: { ...defaults, ...patch } })));
  assert.throws(() => api.buildNarrationInput(body({ text: '   ' })));
  assert.deepEqual(api.normalizeNarrationSettings(null), defaults);
});

function harness(options = {}) {
  const submissions = [], uploaded = [], settlements = [];
  const tables = {
    chat_sessions: [{ id: sessionId, user_id: authId, kind: 'audio' }],
    flows: [{ id: flowId, user_id: authId, client_id: randomUUID(), is_gcs_only: true, gcs_only_eligible: false }],
    generations: [], daily_budget_ledger: [],
  };
  const db = {
    auth: { getUser: async () => ({ data: { user: options.anonymous ? null : { id: authId } } }) },
    from(table) {
      const fields = [];
      let update, one = false;
      return {
        select() { return this; },
        eq(key, value) { fields.push([key, [value]]); return this; },
        is(key, value) { return this.eq(key, value); },
        in(key, values) { fields.push([key, values]); return this; },
        single() { one = true; return this; },
        maybeSingle() { one = true; return this; },
        update(value) { update = value; return this; },
        async insert(value) {
          if (options.noStorage) return { error: { code: 'no-storage' } };
          if (tables[table].some(row => row.id === value.id)) return { error: { code: '23505' } };
          tables[table].push({ ...value, created_at: new Date().toISOString(), fal_request_id: null });
          return { error: null };
        },
        then(success, failure) {
          return Promise.resolve().then(() => {
            if (options.unavailable === table) return { error: { message: 'Unavailable' } };
            const rows = tables[table].filter(row => fields.every(([key, values]) =>
              values.includes(key.split('->>').reduce((current, part) => current?.[part], row))));
            if (update?.fal_request_id && options.storageFailures > 0) {
              options.storageFailures--;
              return { error: { message: 'Intermittent connection' } };
            }
            if (update) rows.forEach(row => Object.assign(row, update));
            return { data: structuredClone(one ? rows[0] ?? null : rows), error: null };
          }).then(success, failure);
        },
      };
    },
  };
  const dbImports = { '@/lib/supabase/server': { createClient: async () => db, createAdminClient: () => db }, '@/lib/flowClients': clients };
  const fakes = {
    ...dbImports,
    'next/server': { NextResponse: Response },
    '@fal-ai/client': { ApiError, ValidationError, fal: { config() {}, queue: { status: async endpoint => {
      assert.equal(endpoint, submissions[0].endpoint);
      return { status: 'COMPLETED', response_url: 'https://queue.fal.run/result' };
    } } } },
    '@/lib/api/narration': api,
    '@/lib/falStorage': load('src/lib/falStorage.ts', dbImports),
    '@/lib/api/music': load('src/lib/api/music.ts'),
    '@/lib/falErrors': load('src/lib/falErrors.ts'),
    '@/lib/falPricingServer': { getFalEndpointPrice: async () => ({ currency: 'USD', unitPrice: 0.0001 }) },
    '@/lib/dailyBudgetServer': {
      assertDailyBudget: async () => { if (options.blocked) throw new Error('budget'); },
      budgetErrorResponse: e => e.message === 'budget' ? Response.json({ error: 'Unavailable' }, { status: options.budgetStatus ?? 402 }) : null,
    },
    '@/lib/budgetedFal': { submitBudgetedFal: async (user, endpoint, params) => {
      assert.equal(user, authId);
      assert.equal(tables.generations.at(-1).status, 'pending');
      submissions.push({ endpoint, ...params });
      const { operation, mediaRef, sourceType, sourceId, nodeId } = params.usage;
      tables.daily_budget_ledger.push({ id: randomUUID(), user_id: user, endpoint, operation,
        media_ref: mediaRef, source_type: sourceType, source_id: sourceId, node_id: nodeId, status: 'pending' });
      if (options.rejected) throw new ApiError({ message: 'Speech rejected', status: 422 });
      if (options.timeout) throw new Error('Connection timed out');
      return { request_id: randomUUID() };
    }, settleFalBudget: async (...args) => settlements.push(args) },
  };
  const route = load('src/app/api/fal/narration/route.ts', fakes);
  const webhook = load('src/app/api/fal/usage-webhook/route.ts', {
    ...fakes, '@/lib/falUsage': { verifyFalUsageCallback: () => true, bindFalRequest: async (id, user, job) => {
      const row = tables.daily_budget_ledger.find(r => r.id === id && r.user_id === user);
      row.provider_request_id = job;
    } },
    '@/lib/falWebhookVerification': { verifyFalWebhook: async () => true },
    '@/lib/falResult': { fetchFalQueueResult: async () => {} },
  });
  const status = load('src/app/api/fal/status/[requestId]/route.ts', {
    ...fakes, '@/lib/generationFailures': load('src/lib/generationFailures.ts', fakes),
    '@/lib/falRecovery': {}, '@/lib/seedanceDraft': {}, '@/lib/mediaDerivatives': {},
    '@/lib/imageOutputFormats': {}, '@/lib/layerize': {},
    '@/lib/gcs': { isGcsRef: ref => ref.startsWith('gcs:'), signGcsRef: async ref => 'https://example.com/' + ref.slice(4),
      getSignedReadUrl: async path => 'https://example.com/' + path,
      uploadToGCS: async (data, path, type) => { uploaded.push({ data, path, type }); return 'gcs:' + path; } },
    '@/lib/falResult': load('src/lib/falResult.ts', fakes, {
      process: { env: { FAL_KEY: 'mock' } },
      fetch: async (url, config) => {
        assert.equal(String(url), 'https://queue.fal.run/result');
        assert.equal(config.headers.Authorization, 'Key mock');
        return Response.json(options.emptyResult ? {} : { audio: { url: 'https://v3.fal.media/file.mp3' }, timestamps: null },
          { headers: { 'x-fal-billable-units': '23', 'x-fal-request-id': 'gateway-id' } });
      },
    }),
  }, { fetch: async () => new Response(new Uint8Array([1, 2, 3])) });
  const audio = load('src/lib/stores/audioStore.ts', fakes);
  const gallery = load('src/lib/stores/galleryStore.ts');
  const client = load('src/lib/audioGeneration.ts', {
    ...fakes, '@/lib/stores/audioStore': audio, '@/lib/stores/galleryStore': gallery,
    '@/lib/supabase/client': { createClient: () => db },
    '@/lib/budgetClient': { budgetFetch: path => {
      const nextUrl = new URL(path, 'https://example.com');
      assert.equal(nextUrl.searchParams.get('mediaType'), 'audio');
      return status.GET({ nextUrl }, { params: Promise.resolve({ requestId: nextUrl.pathname.split('/').at(-1) }) });
    } },
  });
  return {
    tables, submissions, uploaded, settlements, client,
    audio: audio.useAudioStore.getState, gallery: gallery.useGalleryStore.getState,
    webhook: (requestId, ledger = tables.daily_budget_ledger[0]) => webhook.POST({
      nextUrl: new URL('https://example.com/usage-webhook?usage=' + ledger.id + '&token=valid'),
      headers: new Headers({ 'x-fal-webhook-request-id': requestId }),
      body: Response.json({ request_id: requestId, status: 'OK' }).body,
    }),
    post: value => route.POST({ json: async () => value }),
    poll: requestId => status.GET({ nextUrl: new URL('https://example.com/api/fal/status/' + requestId + '?mediaType=audio&endpoint=untrusted') },
      { params: Promise.resolve({ requestId }) }),
  };
}

test('concurrent submissions for a take share one paid job and can resume after transient storage loss', async () => {
  const options = { storageFailures: 2 };
  const h = harness(options);
  const request = body();
  const [a, b] = await Promise.all([h.post(request), h.post(request)]);
  assert.equal(a.status, 200);
  assert.equal(b.status, 200);
  assert.equal(h.submissions.length, 1);
  const saved = h.tables.generations[0];
  assert.equal(saved.id, request.takeId);
  assert.equal(saved.model, defaults.model);
  assert.equal(saved.parameters.paragraphId, request.paragraphId);
  assert.deepEqual(saved.parameters.settings, defaults);
  assert.equal(saved.parameters.operation, 'narration-take');
  assert.equal(saved.status, 'processing');
  assert.ok(saved.fal_request_id);
  options.blocked = true;
  const replay = await (await h.post(request)).json();
  assert.equal(replay.requestId, saved.fal_request_id);
  assert.equal(replay.generationId, saved.id);
  assert.equal(h.submissions.length, 1);
  for (const reuse of [{ text: 'Different' }, { paragraphId: randomUUID() }, { settings: { ...defaults, voice: 'Daniel' } }]) {
    assert.equal((await h.post({ ...request, ...reuse })).status, 409);
  }
  assert.equal(h.submissions.length, 1);
});

test('owned canvas takes respect storage and usage attribution, preserve metadata and save playable MP3 once', async () => {
  const h = harness();
  const request = body({ sourceType: 'canvas', sourceId: flowId, nodeId });
  const receipt = await (await h.post(request)).json();
  const { usage, headers } = h.submissions[0];
  assert.deepEqual(usage, { sourceType: 'canvas', sourceId: flowId, nodeId, operation: 'narration-take',
    mediaRef: 'gcs:' + authId + '/' + request.takeId + '.mp3' });
  assert.equal(headers['X-Fal-Store-IO'], '0');
  assert.equal(h.tables.flows[0].flow_data, undefined);
  for (let i = 0; i < 2; i++) {
    const playback = await (await h.poll(receipt.requestId)).json();
    assert.equal(playback.status, 'completed');
    assert.equal(playback.mediaUrls[0], 'https://example.com/' + authId + '/' + request.takeId + '.mp3');
  }
  assert.equal(h.uploaded.length, 1);
  assert.equal(h.uploaded[0].type, 'audio/mpeg');
  const saved = h.tables.generations[0];
  assert.equal(saved.parameters.operation, 'narration-take');
  assert.equal(saved.parameters.paragraphId, request.paragraphId);
  assert.equal(saved.fal_billable_units, 23);
  assert.equal(saved.media_url, 'gcs:' + authId + '/' + request.takeId + '.mp3');
  assert.equal((await (await h.post(request)).json()).status, 'completed');
  assert.equal(h.submissions.length, 1);
});

test('ownership, client, budget, bad IDs, invalid text and storage failures block any paid work', async () => {
  const canvas = body({ sourceType: 'canvas', sourceId: flowId, nodeId });
  for (const [opts, input, expected] of [
    [{ anonymous: true }, body(), 401], [{ blocked: true }, body(), 402], [{ noStorage: true }, body(), 503],
    [{ blocked: true, budgetStatus: 503 }, body(), 503], [{ unavailable: 'chat_sessions' }, body(), 503],
    [{ unavailable: 'generations' }, body(), 503], [{ unavailable: 'flows' }, canvas, 503],
    [{}, body({ sourceId: randomUUID() }), 404], [{}, body({ takeId: 'take' }), 400],
    [{}, body({ paragraphId: null }), 400], [{}, body({ text: '' }), 400],
    [{}, { ...canvas, sourceId: randomUUID() }, 404], [{}, { ...canvas, nodeId: '' }, 400],
  ]) {
    const h = harness(opts);
    const response = await h.post(input);
    assert.equal(response.status, expected);
    if (expected === 503) assert.equal((await response.json()).status, 'failed');
    assert.equal(h.submissions.length, 0);
  }
  const h = harness();
  h.tables.flows[0].client_id = null;
  h.tables.chat_sessions[0].kind = 'image-video';
  assert.equal((await h.post(canvas)).status, 409);
  assert.equal((await h.post(body())).status, 404);
  assert.equal(h.submissions.length, 0);
});

test('rejected and unconfirmed jobs do not resubmit on replay', async () => {
  for (const opts of [{ rejected: true }, { storageFailures: 3 }, { timeout: true }]) {
    const h = harness(opts);
    const request = body();
    const response = await h.post(request);
    assert.ok(!response.ok);
    if (!opts.rejected) {
      assert.equal((await response.json()).status, undefined);
      assert.equal((await (await h.post(request)).json()).status, 'pending');
      h.tables.generations[0].created_at = new Date(Date.now() - 20 * 60_000).toISOString();
    }
    assert.equal((await (await h.post(request)).json()).status, 'failed');
    assert.equal(h.submissions.length, 1);
  }
});

test('the client recovers paid chat and canvas takes via authenticated status without publishing them in Gallery', async () => {
  for (const model of api.NARRATION_MODELS) {
    const h = harness();
    const canvas = model.supportsTags;
    const request = body({ settings: { ...defaults, model: model.id },
      ...(canvas ? { sourceType: 'canvas', sourceId: flowId, nodeId } : {}) });
    await h.post(request); // The browser lost the receipt and restarts from the database.
    assert.equal((await h.poll(randomUUID())).status, 404);
    await (canvas ? h.client.recoverCanvasNarrations() : h.client.recoverAudioGenerations());
    const pending = h.audio().generations[request.takeId];
    assert.equal(pending.status, 'processing');
    await Promise.all([h.client.pollAudioGeneration(pending), h.client.pollAudioGeneration(pending)]);
    const saved = h.audio().generations[request.takeId];
    assert.equal(saved.status, 'completed');
    assert.equal(saved.parameters.operation, 'narration-take');
    assert.equal(saved.parameters.endpoint, model.endpoint);
    assert.equal(saved.parameters.falBilling.billableUnits, 23);
    assert.equal(saved.fal_cost_usd, 23 * 0.0001);
    assert.deepEqual(h.settlements, [[pending.fal_request_id, 23, false, 'gateway-id']]);
    assert.equal(h.uploaded.length, 1);
    assert.deepEqual(h.gallery().generations, []);
  }
});

test('a terminal result with missing audio stops recovery and shows a useful take error', async () => {
  const h = harness({ emptyResult: true });
  const request = body();
  await h.post(request);
  await h.client.recoverAudioGenerations();
  await h.client.pollAudioGeneration(h.audio().generations[request.takeId]);
  const saved = h.audio().generations[request.takeId];
  assert.equal(saved.status, 'failed');
  assert.match(saved.error_message, /no audio URL/);
  assert.equal(h.uploaded.length, 0);
  assert.deepEqual(h.gallery().generations, []);
});

test('a trusted usage callback restores a missing chat or canvas receipt, without resubmitting or overwriting completion', async () => {
  for (const canvas of [false, true]) {
    const h = harness(canvas ? { storageFailures: 3 } : { timeout: true });
    const request = body(canvas ? { sourceType: 'canvas', sourceId: flowId, nodeId } : {});
    const lost = await (await h.post(request)).json();
    const requestId = lost.requestId ?? randomUUID();
    const row = h.tables.generations[0];
    assert.equal(row.fal_request_id, null);
    assert.equal(row.status, 'pending');
    assert.equal((await h.webhook(requestId)).status, 200);
    assert.equal(row.fal_request_id, requestId);
    assert.equal(row.status, 'processing');
    assert.equal((await (await h.post(request)).json()).requestId, requestId);
    assert.equal(h.submissions.length, 1);
    await h.client.pollAudioGeneration(row);
    assert.equal(row.status, 'completed');
    assert.equal((await h.webhook(requestId)).status, 200);
    assert.equal(row.status, 'completed');
    assert.equal(row.media_url, h.tables.daily_budget_ledger[0].media_ref);
    assert.equal(h.uploaded.length, 1);
  }
});

test('receipt repair requires the target, owner, scope, model and operation recorded before submission', async () => {
  const h = harness({ timeout: true });
  const request = body({ sourceType: 'canvas', sourceId: flowId, nodeId });
  await h.post(request);
  const row = h.tables.generations[0];
  const ledger = h.tables.daily_budget_ledger[0];
  ledger.status = 'completed'; // Already settled by another worker.
  const requestId = randomUUID();
  for (const patch of [
    { operation: 'music' }, { source_type: 'chat', node_id: null }, { source_id: randomUUID() },
    { node_id: nodeId + '-other' }, { user_id: randomUUID() }, { endpoint: api.NARRATION_MODELS[1].endpoint },
    { media_ref: 'gcs:' + authId + '/' + randomUUID() + '.mp3' }, { media_ref: ledger.media_ref + '.bak' },
  ]) {
    const original = { ...ledger };
    Object.assign(ledger, patch);
    assert.equal((await h.webhook(requestId)).status, 200);
    assert.equal(row.fal_request_id, null);
    Object.assign(ledger, original);
  }
  row.fal_request_id = randomUUID();
  const previousId = row.fal_request_id;
  await h.webhook(requestId);
  assert.equal(row.fal_request_id, previousId);
  row.fal_request_id = null;
  assert.equal((await h.webhook(requestId)).status, 200);
  assert.equal(row.fal_request_id, requestId);
});
