import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import ts from 'typescript';

function load(file, dependencies) {
  const loaded = { exports: {} };
  const { outputText } = ts.transpileModule(readFileSync(file, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } });
  new Function('require', 'module', 'exports', outputText)(name => {
    if (name === 'server-only') return {};
    assert.ok(name in dependencies, `Missing dependency ${name}`);
    return dependencies[name];
  }, loaded, loaded.exports);
  return loaded.exports;
}
class FlowClientError extends Error { constructor(message, status = 400) { super(message); this.status = status; } }
function harness(options = {}) {
  const calls = [];
  const helper = load('src/lib/providerImageInputs.ts', {
    '@/lib/flowClients': { FlowClientError },
    '@/lib/providerImagePolicies': options.actualPolicies ? load('src/lib/providerImagePolicies.ts', {}) : { getProviderImagePolicy: (endpoint, field, input) => ({ id: `${endpoint}:${field}`, maxImages: options.maxImages ?? 14, geometry: input.mask_url ? 'preserve' : 'resize' }) },
    '@/lib/providerImages': { prepareProviderImage: async (userId, source, policy) => {
      calls.push({ userId, source, policy });
      if (options.fail) throw new FlowClientError('Cannot prepare this image.');
      return { url: `prepared:${source}`, width: 2048, height: source === 'mask' && options.mismatch ? 1024 : 2048 };
    } },
  });
  return { ...helper, calls };
}

test('all frame/reference fields prepare independently while video/audio and output dimensions stay unchanged', async () => {
  const h = harness();
  const input = { prompt: 'image_url is part of this prompt', image_url: 'source', start_image_url: 'start', end_image_url: 'end',
    first_frame_url: 'first', last_frame_url: 'last', start_frame_url: 'start-frame', end_frame_url: 'end-frame',
    image_urls: ['one', 'two'], reference_image_urls: ['ref'], video_url: 'video', video_urls: ['video-two'],
    reference_video_urls: ['reference-video'], audio_url: 'audio', image_size: { width: 9088, height: 7268 } };
  const snapshot = structuredClone(input);
  const result = await h.prepareFalImageInput('owner', 'video-model', input);
  assert.equal(h.calls.length, 10);
  assert.ok(h.calls.every(call => call.userId === 'owner'));
  assert.deepEqual(result.image_urls, ['prepared:one', 'prepared:two']);
  for (const key of ['prompt', 'video_url', 'video_urls', 'reference_video_urls', 'audio_url', 'image_size']) assert.deepEqual(result[key], input[key]);
  assert.deepEqual(input, snapshot, 'saved original references are never mutated');
});

test('Happy Wan allows 50 ordered images, leaving smaller model limits and the default cap intact', async () => {
  const h = harness({ actualPolicies: true });
  const endpoint = 'alibaba/happy-wan/prime/reference-to-video';
  const urls = Array.from({ length: 50 }, (_, i) => 'image-' + i);
  const input = { reference_image_urls: urls, reference_video_urls: ['clip'] };
  await assert.rejects(h.prepareFalImageInput('owner', endpoint, { reference_image_urls: [...urls, 'excess'] }), /50/);
  await assert.rejects(h.prepareFalImageInput('owner', 'alibaba/wan-3.0-prime/reference-to-video', input), /10/);
  await assert.rejects(h.prepareFalImageInput('owner', 'other-model', input), /32/);
  assert.equal(h.calls.length, 0);
  const result = await h.prepareFalImageInput('owner', endpoint, input);
  assert.deepEqual(result.reference_image_urls, urls.map(url => 'prepared:' + url));
  assert.deepEqual(result.reference_video_urls, ['clip']);
});

test('weighted style references preserve order and weights without transforming unrelated URLs', async () => {
  const h = harness();
  const input = { image_style_references: [{ image_url: 'style1', strength: .25 }, { image_url: 'style2', strength: .9 }], output_url: 'leave-this' };
  const result = await h.prepareFalImageInput('owner', 'krea', input);
  assert.deepEqual(result.image_style_references, [{ image_url: 'prepared:style1', strength: .25 }, { image_url: 'prepared:style2', strength: .9 }]);
  assert.equal(input.image_style_references[0].image_url, 'style1');
  assert.equal(result.output_url, 'leave-this');
});

test('invalid reference arrays and model reference counts fail before image downloads', async () => {
  for (const input of [{ image_urls: 'bad' }, { reference_image_urls: ['', 'good'] }, { image_urls: ['a', 'b', 'c'] },
    { image_style_references: ['not-weighted'] }, { image_url: 42 }]) {
    const h = harness({ maxImages: 2 });
    await assert.rejects(h.prepareFalImageInput('owner', 'qwen', input), error => error.status === 400);
    assert.equal(h.calls.length, 0);
  }
});

test('mask and base are prepared with geometry-preserving policies and mismatches stop submission', async () => {
  const h = harness();
  const result = await h.prepareFalImageInput('owner', 'nano-banana', { image_urls: ['base', 'reference'], mask_url: 'mask' });
  assert.equal(result.mask_url, 'prepared:mask');
  assert.ok(h.calls.every(call => call.policy.geometry === 'preserve'));
  await assert.rejects(harness({ mismatch: true }).prepareFalImageInput('owner', 'nano-banana', { image_urls: ['base'], mask_url: 'mask' }), /identical oriented dimensions/);
  await assert.rejects(harness().prepareFalImageInput('owner', 'nano-banana', { mask_url: 'mask' }), /identical oriented dimensions/);
});

test('requests without images bypass preparation entirely', async () => {
  const h = harness(); const input = { prompt: 'music', audio_url: 'audio', video_url: 'video' };
  assert.equal(await h.prepareFalImageInput('owner', 'music', input), input);
  assert.equal(h.calls.length, 0);
});

test('masked image requests distinguish the strict base image from ordinary transparent references', async () => {
  const h = harness({ actualPolicies: true });
  await h.prepareFalImageInput('owner', 'google/nano-banana-3/edit', { image_urls: ['base', 'transparent-reference'], mask_url: 'mask' });
  assert.equal(h.calls.find(call => call.source === 'mask').policy.binaryMask, true);
  assert.equal(h.calls.find(call => call.source === 'base').policy.alpha, 'opaque');
  assert.equal(h.calls.find(call => call.source === 'transparent-reference').policy.alpha, 'preserve');
});

test('model image validation runs before any budget reservation or paid submission and failures are safely marked', async () => {
  const events = []; let rejectImage = true;
  const api = load('src/lib/budgetedFal.ts', {
    '@/lib/api/narration': load('src/lib/api/narration.ts'),
    '@fal-ai/client': { ApiError: class extends Error {}, fal: { queue: { submit: async (_endpoint, options) => {
      events.push('submit'); assert.equal(options.input.image_url, 'prepared'); return { request_id: 'request' };
    } } } },
    '@/lib/supabase/server': { createAdminClient: () => { throw new Error('No budget cleanup should be necessary'); } },
    '@/lib/dailyBudgetServer': { reserveDailyBudget: async () => { events.push('reserve'); return 'reservation'; }, DailyBudgetError: Error },
    '@/lib/falPricingServer': { getFalEndpointPrice: async () => undefined },
    '@/lib/falPricing': { estimateFalCost: () => .1 },
    '@/lib/api/models': { getFalPricingRule: () => undefined },
    '@/lib/api/music': { MUSIC_MODELS: [], estimateMusicCost: () => 0 },
    '@/lib/falUsage': { resolveFalUsage: async () => { events.push('authorize'); return {}; },
      stampFalUsage: async () => events.push('stamp'), bindFalRequest: async () => events.push('bind'), falUsageWebhookUrl: () => undefined },
    '@/lib/providerImageInputs': { prepareFalImageInput: async () => {
      events.push('prepare'); if (rejectImage) throw new FlowClientError('Image exceeds model constraints.'); return { image_url: 'prepared' };
    } },
  });
  await assert.rejects(api.submitBudgetedFal('owner', 'sam', { input: { image_url: 'original' }, usage: {} }), error => error.status === 400 && error.submitted === false);
  assert.deepEqual(events, ['authorize', 'prepare']);
  events.length = 0; rejectImage = false;
  await api.submitBudgetedFal('owner', 'sam', { input: { image_url: 'original' }, usage: {} });
  assert.deepEqual(events, ['authorize', 'prepare', 'reserve', 'stamp', 'submit', 'bind']);
});
