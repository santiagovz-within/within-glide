import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import ts from 'typescript';

const require = createRequire(import.meta.url);
function load(file, dependencies) {
  const { outputText } = ts.transpileModule(readFileSync(file, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  const loaded = { exports: {} };
  new Function('require', 'module', 'exports', outputText)(name => name in dependencies ? dependencies[name] : require(name), loaded, loaded.exports);
  return loaded.exports;
}
class FlowClientError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}

function harness(options = {}) {
  const prepared = [], requests = [], events = [], saved = [];
  const db = {
    auth: { getUser: async () => ({ data: { user: options.authenticated === false ? null : { id: 'owner' } } }) },
    from: () => ({ insert: async row => { saved.push(row); return { error: null }; } }),
  };
  let active = 0, maxActive = 0;
  const dependencies = {
    'next/server': { NextResponse: { json: Response.json } },
    '@/lib/supabase/server': { createClient: async () => db },
    '@/lib/dailyBudgetServer': { assertDailyBudget: async () => {}, budgetErrorResponse: () => null },
    '@/lib/flowClients': { FlowClientError, requireGenerationClient: async () => {
      events.push('authorized');
      if (options.authorized === false) throw new FlowClientError('Not allowed.', 403);
    } },
    '@/lib/providerImagePolicies': {
      GOOGLE_ANALYSIS_IMAGE_POLICY: { id: 'analysis-v1', maxBytes: 2 * 1024 * 1024, maxDimension: 1536, geometry: 'resize' },
      GOOGLE_INLINE_IMAGE_POLICY: { id: 'inline-v1', maxBytes: 2 * 1024 * 1024, geometry: 'preserve' },
    },
    '@/lib/providerImages': { prepareProviderInlineImage: async (userId, source, policy) => {
      active++; maxActive = Math.max(maxActive, active);
      try {
        prepared.push({ userId, source, policy }); events.push('prepare');
        if (options.prepareError) throw options.prepareError;
        await Promise.resolve();
        return { inlineData: { data: options.inlineData ?? Buffer.from('prepared image').toString('base64'), mimeType: 'image/webp' }, sizeBytes: 14, width: 9088, height: 7268 };
      } finally { active--; }
    } },
    '@google/genai': { GoogleGenAI: class { models = { generateContent: async input => {
      requests.push(input); events.push('generate');
      return { text: 'A prepared image description.', candidates: [{ content: { parts: [{ inlineData: { data: Buffer.from('output').toString('base64'), mimeType: 'image/png' } }] } }] };
    } }; } },
    '@/lib/api/models': { GOOGLE_IMAGE_MODELS: { test: 'gemini-test-image' } },
    '@/lib/generationAttempt': { registerGenerationAttempt: async () => { events.push('register'); } },
    '@/lib/gcs': { getSignedReadUrl: async key => `https://storage.example/${key}` },
    '@/lib/mediaDerivatives': { uploadMediaToGCS: async (_bytes, key) => `gcs:${key}` },
    '@/lib/generationPromptHistory': { readPromptSnapshot: () => undefined },
  };
  const route = load(`src/app/api/google/${options.analysis ? 'image-to-prompt' : 'generate'}/route.ts`, dependencies);
  return { prepared, requests, events, saved, maxActive: () => maxActive,
    post: body => route.POST({ json: async () => ({ model: 'test', prompt: 'Edit the scene', sourceType: 'canvas', sourceId: 'flow', ...body }) }) };
}

test('image-to-prompt prepares a bounded image after authorization and before Google receives inline data', async () => {
  const h = harness({ analysis: true });
  const response = await h.post({ imageUrl: 'gcs:owner/large-image.png' });
  assert.equal(response.status, 200, await response.clone().text());
  assert.deepEqual(h.events, ['authorized', 'prepare', 'generate']);
  assert.equal(h.prepared[0].userId, 'owner');
  assert.equal(h.prepared[0].source, 'gcs:owner/large-image.png');
  assert.equal(h.prepared[0].policy.maxDimension, 1536);
  assert.equal(h.requests[0].contents[0].parts[0].inlineData.mimeType, 'image/webp');
});

test('Google preparation never starts for unauthenticated or unauthorized requests', async () => {
  for (const analysis of [false, true]) for (const allowed of ['authenticated', 'authorized']) {
    const h = harness({ analysis, [allowed]: false });
    const response = await h.post({ imageUrl: 'gcs:owner/input.png', referenceImageUrls: ['gcs:owner/input.png'] });
    assert.equal(response.status, allowed === 'authenticated' ? 401 : 403);
    assert.equal(h.prepared.length, 0); assert.equal(h.requests.length, 0);
  }
});

test('preparation failures prevent model calls and generation registration', async () => {
  for (const analysis of [false, true]) {
    const h = harness({ analysis, prepareError: new FlowClientError('Image belongs to another account.', 403) });
    const response = await h.post({ imageUrl: 'gcs:other/input.png', referenceImageUrls: ['gcs:other/input.png'] });
    assert.equal(response.status, 403);
    assert.equal(h.requests.length, 0); assert.equal(h.events.includes('register'), false);
  }
});

test('direct Google generation prepares references sequentially with a divided aggregate byte budget', async () => {
  const h = harness();
  const refs = Array.from({ length: 14 }, (_, index) => `gcs:owner/ref-${index}.png`);
  const response = await h.post({ referenceImageUrls: refs });
  assert.equal(response.status, 200, await response.clone().text());
  assert.equal(h.maxActive(), 1);
  assert.deepEqual(h.prepared.map(item => item.source), refs);
  assert.ok(h.prepared.every(item => item.policy.maxBytes > 1_000_000 && item.policy.maxBytes < 2 * 1024 * 1024));
  assert.ok(h.prepared.every(item => item.policy.geometry === 'preserve'));
  assert.equal(h.requests[0].contents[0].parts.length, 15);
  assert.ok(h.events.indexOf('register') > h.events.lastIndexOf('prepare'));
  assert.ok(h.events.indexOf('generate') > h.events.indexOf('register'));
  assert.equal(h.saved.length, 1);
});

test('too many or invalid references are rejected before image preparation', async () => {
  for (const referenceImageUrls of [Array(15).fill('gcs:owner/input.png'), [null], 'gcs:owner/input.png']) {
    const h = harness();
    assert.equal((await h.post({ referenceImageUrls })).status, 400);
    assert.equal(h.prepared.length, 0); assert.equal(h.requests.length, 0);
  }
});

test('aggregate request check includes encoded data and blocks oversized payloads before Google or registration', async () => {
  for (const analysis of [false, true]) {
    const h = harness({ analysis, inlineData: 'A'.repeat(20_000_000) });
    const response = await h.post({ imageUrl: 'gcs:owner/input.png', referenceImageUrls: ['gcs:owner/input.png'] });
    assert.equal(response.status, 413);
    assert.equal(h.requests.length, 0); assert.equal(h.events.includes('register'), false);
  }
});
