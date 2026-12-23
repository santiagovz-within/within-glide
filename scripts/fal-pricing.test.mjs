import { withBudgetStubs } from './helpers/budget-stubs.mjs';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import ts from 'typescript';

function load(path, dependencies = {}, globals = {}) {
  dependencies = withBudgetStubs(dependencies, globals);
  const { outputText } = ts.transpileModule(readFileSync(new URL(`../${path}`, import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  const loadedModule = { exports: {} };
  new Function('require', 'module', 'exports', ...Object.keys(globals), outputText)(name => {
    if (name === 'server-only') return {};
    if (!(name in dependencies)) throw new Error(`Unexpected dependency ${name}`);
    return dependencies[name];
  }, loadedModule, loadedModule.exports, ...Object.values(globals));
  return loadedModule.exports;
}

const priceResponse = (endpoint, price = 0.25) => Response.json({ prices: [
  { endpoint_id: endpoint, unit_price: price, unit: 'units', currency: 'USD' },
] });

function pricing(fetch) {
  let now = Date.parse('2026-12-07T00:00:00Z');
  const api = load('src/lib/falPricingServer.ts', {}, {
    fetch, process: { env: { FAL_KEY: 'test-key' } },
    Date: class extends Date { static now() { return now; } },
  });
  return { ...api, advance(ms) { now += ms; } };
}

test('Happy Wan Prime bills input clips separately at the selected output resolution', () => {
  const { estimateFalCost, formatFalCostEstimate } = load('src/lib/falPricing.ts');
  const { HAPPY_WAN_PRIME_PRICING: rule } = load('src/lib/api/referenceVideo.ts', {
    '@/lib/seedanceDraft': load('src/lib/seedanceDraft.ts'),
  });
  const clip = duration => ({ width: 1280, height: 720, duration });
  const input = { endpoint: 'alibaba/happy-wan/prime/reference-to-video', resolution: '4k', duration: 5 };
  const estimate = overrides => estimateFalCost(undefined, rule, { ...input, ...overrides });
  assert.equal(formatFalCostEstimate(estimate({ referenceVideos: [clip(5)] })), '~$4.10');
  assert.equal(formatFalCostEstimate(estimate({ referenceImages: [null] })), '~$2.55');
  assert.equal(formatFalCostEstimate(estimate({ hdr: true })), '~$2.95');
  assert.equal(formatFalCostEstimate(estimate({ hdr: true, referenceVideos: [clip(5)] })), '~$4.50');
  assert.equal(estimate({ hdr: true, resolution: '1080p' }), null);
  for (const [resolution, outputRate, inputRate] of [
    ['480p', 0.068, 0.0408], ['720p', 0.14, 0.084], ['1080p', 0.28, 0.168], ['4k', 0.51, 0.31],
  ]) {
    const options = { resolution, referenceVideos: [clip(2.5), clip(4)], outputCount: 2 };
    const expected = 2 * (5 * outputRate + 6.5 * inputRate);
    assert.equal(estimate(options), expected);
    assert.equal(estimate({ ...options, generateAudio: false }), expected);
  }
  assert.equal(estimate({ referenceVideos: [clip(5), null] }), null);
  assert.equal(estimateFalCost(undefined, { ...rule, inputVideoRatesUsd: {} },
    { ...input, referenceVideos: [clip(5)] }), null);
});

test('a missing Topaz price never prevents billing another model; missing prices are cached', async () => {
  const calls = [];
  const api = pricing(async url => {
    const endpoints = url.searchParams.getAll('endpoint_id');
    calls.push(endpoints);
    assert.equal(endpoints.length, 1);
    return endpoints[0] === 'topaz' ? new Response('', { status: 404 }) : priceResponse(endpoints[0]);
  });
  assert.equal(await api.getFalEndpointPrice('topaz'), undefined);
  assert.equal((await api.getFalEndpointPrice('nano')).unitPrice, 0.25);
  assert.equal(await api.getFalEndpointPrice('topaz'), undefined);
  assert.deepEqual(calls, [['topaz'], ['nano']]);
});

test('concurrent generations share one price request and refresh after the cache expires', async () => {
  let calls = 0;
  const api = pricing(async url => { calls++; return priceResponse(url.searchParams.get('endpoint_id'), calls); });
  const values = await Promise.all(Array.from({ length: 20 }, () => api.getFalEndpointPrice('nano')));
  assert.equal(calls, 1);
  assert.ok(values.every(price => price.unitPrice === 1));
  api.advance(15 * 60_000 + 1);
  assert.equal((await api.getFalEndpointPrice('nano')).unitPrice, 2);
});

for (const header of ['90', 'Mon, 07 Dec 2026 00:01:30 GMT']) {
  test(`rate limits respect Retry-After ${header} without extending the cooldown on each caller`, async () => {
    let calls = 0;
    const api = pricing(async url => {
      calls++;
      return calls === 2 ? new Response('', { status: 429, headers: { 'Retry-After': header } })
        : priceResponse(url.searchParams.get('endpoint_id'));
    });
    await api.getFalEndpointPrice('cached');
    await assert.rejects(api.getFalEndpointPrice('new'), { retryAfterSeconds: 90 });
    api.advance(89_000);
    await assert.rejects(api.getFalEndpointPrice('new'), { retryAfterSeconds: 1 });
    assert.equal((await api.getFalEndpointPrice('cached')).unitPrice, 0.25);
    assert.equal(calls, 2);
    api.advance(1_001);
    assert.equal((await api.getFalEndpointPrice('new')).unitPrice, 0.25);
    assert.equal(calls, 3);
  });
}

test('free prices are valid, but missing or mismatched payloads cannot become zero-dollar charges', async () => {
  assert.equal((await pricing(async () => priceResponse('free', 0)).getFalEndpointPrice('free')).unitPrice, 0);
  for (const response of [Response.json({}), priceResponse('different'), priceResponse('nano', -1)]) {
    await assert.rejects(pricing(async () => response).getFalEndpointPrice('nano'));
  }
});

test('billing uses only the requested model and preserves units when pricing is unavailable', async () => {
  const calls = [];
  const { getFalBillingColumns } = load('src/lib/falResult.ts', {
    '@fal-ai/client': { fal: { config() {} } },
    '@/lib/falPricingServer': { async getFalEndpointPrice(endpoint) {
      calls.push(endpoint);
      if (endpoint === 'offline') throw new Error('offline');
      return endpoint === 'missing' ? undefined : { unitPrice: 0.2, currency: 'USD' };
    } },
  }, { console: { error() {} } });
  assert.deepEqual(await getFalBillingColumns('nano', 4), { fal_billable_units: 4, fal_unit_price_usd: 0.2, fal_cost_usd: 0.8 });
  assert.deepEqual(await getFalBillingColumns('missing', 4), { fal_billable_units: 4 });
  assert.deepEqual(await getFalBillingColumns('offline', 4), { fal_billable_units: 4 });
  assert.deepEqual(await getFalBillingColumns('nano', null), {});
  assert.deepEqual(calls, ['nano', 'missing', 'offline']);
});

test('pricing route authorizes users, validates models, and never loads the full catalog for old clients', async () => {
  let user = null;
  const calls = [];
  const api = load('src/app/api/fal/pricing/route.ts', {
    'next/server': { NextResponse: Response },
    '@/lib/supabase/server': { createClient: async () => ({ auth: { getUser: async () => ({ data: { user } }) } }) },
    '@/lib/api/models': { getFalPricingEndpointIds: () => ['nano'] },
    '@/lib/api/music': { MUSIC_MODELS: [{ endpoint: 'music' }] },
    '@/lib/api/narration': load('src/lib/api/narration.ts'),
    '@/lib/falPricingServer': { FalPricingUnavailable: Error, getFalEndpointPrice: async endpoint => {
      calls.push(endpoint); return { endpointId: endpoint, unitPrice: 1, unit: 'units', currency: 'USD' };
    } },
  }, { process: { env: { FAL_KEY: 'test' } } });
  const req = endpoint => new Request(`https://example.test/api/fal/pricing${endpoint ? `?endpoint_id=${endpoint}` : ''}`);
  assert.equal((await api.GET(req('nano'))).status, 401);
  user = { id: 'user' };
  assert.deepEqual(await (await api.GET(req())).json(), { prices: {} });
  assert.equal((await api.GET(req('unknown'))).status, 400);
  assert.equal((await api.GET(req('music'))).status, 200);
  assert.equal((await api.GET(req('elevenlabs/tts/eleven-v4-turbo'))).status, 200);
  assert.deepEqual(calls, ['music', 'elevenlabs/tts/eleven-v4-turbo']);
});

test('client loads only selected models, deduplicates requests, and retries failures independently', async () => {
  let state;
  let now = 1_000;
  const calls = [];
  load('src/lib/stores/falPricingStore.ts', {
    zustand: { create(init) {
      state = init(update => { state = { ...state, ...update(state) }; });
      return state;
    } },
  }, {
    Date: { now: () => now },
    fetch: async value => {
      const endpoint = new URL(value, 'https://example.test').searchParams.get('endpoint_id');
      calls.push(endpoint);
      if (endpoint === 'offline' && now < 61_000) return new Response('', { status: 503, headers: { 'Retry-After': '60' } });
      return Response.json({ prices: { [endpoint]: { endpointId: endpoint, unitPrice: 1 } } });
    },
  });
  await Promise.all([state.load(['nano']), state.load(['nano', 'offline'])]);
  assert.deepEqual(calls, ['nano', 'offline']);
  assert.equal(state.prices.nano.unitPrice, 1);
  assert.equal(state.prices.offline, undefined);
  await state.load(['offline']);
  assert.equal(calls.length, 2);
  now = 61_001;
  await state.load(['nano', 'offline']);
  assert.deepEqual(calls, ['nano', 'offline', 'offline']);
  assert.equal(state.prices.offline.unitPrice, 1);
});
