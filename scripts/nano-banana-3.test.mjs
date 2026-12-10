import { withBudgetStubs } from './helpers/budget-stubs.mjs';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { test } from 'node:test';
import ts from 'typescript';

const require = createRequire(import.meta.url);
function load(file, dependencies = {}) {
  dependencies = withBudgetStubs(dependencies);
  const { outputText } = ts.transpileModule(readFileSync(new URL(`../${file}`, import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  const loaded = { exports: {} };
  new Function('require', 'module', 'exports', outputText)(name => {
    if (name in dependencies) return dependencies[name];
    if (name.startsWith('@/')) return load(`src/${name.slice(2)}.ts`, dependencies);
    if (name.startsWith('.')) return load(path.join(path.dirname(file), `${name}.ts`), dependencies);
    return require(name);
  }, loaded, loaded.exports);
  return loaded.exports;
}

const models = load('src/lib/api/models.ts');
const pricing = load('src/lib/falPricing.ts');
const chat = load('src/lib/chatGeneration.ts');
const model = models.MODELS['nano-banana-3'];

function routeHarness() {
  const submitted = [], rows = [];
  const db = {
    auth: { getUser: async () => ({ data: { user: { id: 'user' } } }) },
    from(table) {
      assert.equal(table, 'generations');
      const query = {
        insert(row) { rows.push(row); return query; },
        select() { return query; },
        single: async () => ({ data: { id: `generation-${rows.length}` }, error: null }),
      };
      return query;
    },
  };
  const { POST } = load('src/app/api/fal/generate/route.ts', {
    'next/server': { NextResponse: { json: (value, init) => Response.json(value, init) } },
    '@/lib/supabase/server': { createClient: async () => db },
    '@fal-ai/client': { fal: { config() {}, queue: { submit: async (endpoint, request) => {
      submitted.push({ endpoint, ...request }); return { request_id: `request-${submitted.length}` };
    } } } },
    '@/lib/generationAttempt': { registerGenerationAttempt: async () => {} },
    '@/lib/falStorage': { getFalStorageHeaders: async () => ({ 'test-storage': 'preserved' }) },
    '@/lib/falErrors': { describeFalError: String },
  });
  return { submitted, rows, post: body => POST({ json: async () => body }) };
}

test('Nano Banana 3 is the default immediately below GPT Image 2.6; existing models remain available', () => {
  assert.equal(models.getDefaultImageModel().id, 'nano-banana-3');
  assert.deepEqual(models.IMAGE_MODELS.slice(0, 3).map(m => m.id), ['gpt-image-2-6', 'nano-banana-3', 'nano-banana-2-1']);
  assert.equal(models.getImageReferenceLimit(model.id), 14);
  assert.equal(models.supportsMultipleImageReferences(model.id), true);
  assert.equal(models.usesStyleReferences(model.id), false);
  assert.equal(models.MODELS['nano-banana-2-1'].name, 'Nano Banana 2.1');
  for (const endpoint of ['google/nano-banana-3', 'google/nano-banana-3/edit']) {
    assert.ok(models.getFalPricingEndpointIds().includes(endpoint));
  }
});

test('Nano Banana 3 estimates each resolution, references and batches using token rates, not $1 per image', () => {
  for (const endpoint of ['google/nano-banana-3', 'google/nano-banana-3/edit']) {
    const rule = models.getFalPricingRule(endpoint);
    const unitPrice = { endpointId: endpoint, unitPrice: 1, unit: 'units', currency: 'USD' };
    for (const [resolution, expected] of [['1K', 0.03970568], ['2K', 0.05947032], ['4K', 0.13358772], ['8K', 0.40041036]]) {
      const input = { endpoint, resolution, prompt: 'a'.repeat(400) };
      const cost = pricing.estimateFalCost(unitPrice, rule, input);
      assert.ok(Math.abs(cost - expected) < 1e-9);
      assert.equal(pricing.estimateFalCost(undefined, rule, input), cost);
      const batch = pricing.estimateFalCost(unitPrice, rule, { ...input, referenceImageCount: 2, outputCount: 4 });
      assert.ok(Math.abs(batch - (expected + 0.00395136) * 4) < 1e-9);
      const longerPrompt = pricing.estimateFalCost(unitPrice, rule, { ...input, prompt: 'a'.repeat(4400) });
      assert.ok(Math.abs(longerPrompt - cost - 0.001764) < 1e-9);
    }
    assert.equal(pricing.estimateFalCost(unitPrice, rule, { endpoint, resolution: '16K' }), null);
  }
});

// Verified against fal's text-to-image and edit OpenAPI schemas, 2026-12-08:
// https://fal.ai/api/openapi/queue/openapi.json?endpoint_id=google/nano-banana-3
// https://fal.ai/api/openapi/queue/openapi.json?endpoint_id=google/nano-banana-3/edit
for (const sourceType of ['canvas', 'chat']) {
  for (const edit of [false, true]) {
    test(`${sourceType} ${edit ? 'image-to-image' : 'text-to-image'} submits every offered ratio and resolution`, async () => {
      const route = routeHarness();
      assert.deepEqual(model.supportedResolutions, ['1K', '2K', '4K', '8K']);
      const allowedRatios = new Set(['1:1', '16:9', '9:16', '4:3', '3:4', '4:5', '5:4', '3:2', '2:3', '21:9', '4:1', '1:4', '8:1', '1:8']);
      for (const aspectRatio of model.supportedAspectRatios) {
        assert.ok(allowedRatios.has(aspectRatio));
        for (const resolution of model.supportedResolutions) {
          const refs = edit ? ['https://example.com/one.png', 'https://example.com/two.png'] : [];
          const settings = { model: model.id, aspectRatio, resolution, quality: 'medium', numGenerations: 1, duration: 5 };
          const body = sourceType === 'chat'
            ? chat.buildChatGenerationRequest('image', settings, 'A product photo', refs, 'session')
            : { ...settings, prompt: 'A product photo', sourceType, referenceImageUrls: refs };
          const response = await route.post(body);
          assert.equal(response.status, 200);
          const queued = route.submitted.at(-1);
          const endpoint = `google/nano-banana-3${edit ? '/edit' : ''}`;
          assert.equal(queued.endpoint, endpoint);
          assert.deepEqual(queued.input, { prompt: 'A product photo', output_format: 'png', aspect_ratio: aspectRatio, resolution,
            ...(edit ? { image_urls: refs } : {}) });
          assert.deepEqual(queued.headers, { 'test-storage': 'preserved' });
          const result = await response.json();
          assert.equal(result.status, 'pending');
          assert.equal(result.requests[0].endpoint, endpoint);
          assert.equal(route.rows.at(-1).model, model.id);
          assert.equal(route.rows.at(-1).source_type, sourceType);
          assert.equal(route.rows.at(-1).parameters.resolution, resolution);
          // The provider determines actual pixel dimensions from the tier.
          assert.equal(route.rows.at(-1).width, null);
          assert.equal(route.rows.at(-1).height, null);
        }
      }
    });
  }
}

test('ordered references respect the application limit and batches remain independently recoverable', async () => {
  const route = routeHarness();
  const refs = Array.from({ length: 15 }, (_, i) => `https://example.com/${i}.png`);
  const response = await route.post({ model: model.id, prompt: 'Combine these references',
    numImages: 3, referenceImageUrls: refs, sourceType: 'canvas' });
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.equal(new Set(result.requests.map(r => r.requestId)).size, 3);
  assert.equal(new Set(result.requests.map(r => r.generationId)).size, 3);
  for (const queued of route.submitted) assert.deepEqual(queued.input.image_urls, refs.slice(0, 14));
});

test('invalid Nano Banana 3 inputs stop before a paid queue submission', async () => {
  const route = routeHarness();
  for (const invalid of [{ prompt: 'a' }, { prompt: '   ' }, { prompt: 'x'.repeat(50_001) },
    { aspectRatio: '2:1' }, { resolution: '16K' }]) {
    const response = await route.post({ model: model.id, prompt: 'A product photo', sourceType: 'canvas', ...invalid });
    assert.equal(response.status, 400);
  }
  assert.equal(route.submitted.length, 0);
  assert.equal(route.rows.length, 0);
});

test('completed Nano Banana 3 images save provider dimensions and retain billing', async () => {
  const updates = [], uploaded = [];
  const endpoint = 'google/nano-banana-3/edit';
  const db = {
    auth: { getUser: async () => ({ data: { user: { id: 'user' } } }) },
    from() {
      const query = {
        select() { return query; }, eq() { return query; },
        update(value) { updates.push(value); return query; },
        maybeSingle: async () => ({ data: { id: 'gen', status: 'processing', parameters: { endpoint, resolution: '8K' } } }),
        then(resolve) { return Promise.resolve({ error: null }).then(resolve); },
      };
      return query;
    },
  };
  const route = load('src/app/api/fal/status/[requestId]/route.ts', {
    'next/server': { NextResponse: { json: Response.json } },
    '@/lib/supabase/server': { createClient: async () => db },
    '@fal-ai/client': { fal: { config() {}, queue: { status: async selected => {
      assert.equal(selected, endpoint); return { status: 'COMPLETED' };
    } } } },
    '@/lib/gcs': { getSignedReadUrl: async file => `https://example.com/${file}` },
    '@/lib/mediaDerivatives': { uploadMediaToGCS: async (bytes, file, mime) => {
      uploaded.push({ file, mime }); return `gcs:${file}`;
    } },
    '@/lib/falResult': {
      fetchFalQueueResult: async () => ({ billableUnits: 0.2,
        data: { images: [{ url: 'https://example.com/result.png', content_type: 'image/png', width: 10880, height: 6120 }] } }),
      getFalBillingColumns: async (selected, units) => {
        assert.equal(selected, endpoint); assert.equal(units, 0.2); return { fal_cost_usd: 0.2 };
      },
      mergeFalBillingParameters: (parameters, billing) => ({ ...parameters, falBilling: billing }),
      persistFalBillingBestEffort: async (billing, persist) => persist(billing),
    },
    '@/lib/generationFailures': {}, '@/lib/falRecovery': {},
  });
  const savedFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () => new Response(Buffer.from('png output'));
    const response = await route.GET({ nextUrl: new URL('https://example.com/status/request?mediaType=image') },
      { params: Promise.resolve({ requestId: 'request' }) });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).status, 'completed');
    assert.deepEqual(uploaded, [{ file: 'user/gen.png', mime: 'image/png' }]);
    assert.equal(updates[0].width, 10880);
    assert.equal(updates[0].height, 6120);
    assert.equal(updates[0].parameters.endpoint, endpoint);
    assert.deepEqual(updates[1], { fal_cost_usd: 0.2 });
  } finally {
    globalThis.fetch = savedFetch;
  }
});
