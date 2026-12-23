import { withBudgetStubs } from './helpers/budget-stubs.mjs';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { test } from 'node:test';
import ts from 'typescript';

const require = createRequire(import.meta.url);
function load(file, dependencies = {}, cache = new Map()) {
  dependencies = withBudgetStubs(dependencies);
  if (cache.has(file)) return cache.get(file);
  const { outputText } = ts.transpileModule(readFileSync(new URL(`../${file}`, import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
  });
  const loaded = { exports: {} };
  cache.set(file, loaded.exports);
  new Function('require', 'module', 'exports', outputText)(name => {
    if (name in dependencies) return dependencies[name];
    if (name.startsWith('@/')) return load(`src/${name.slice(2)}.ts`, dependencies, cache);
    if (name.startsWith('.')) return load(path.join(path.dirname(file), `${name}.ts`), dependencies, cache);
    return require(name);
  }, loaded, loaded.exports);
  return loaded.exports;
}

const models = load('src/lib/api/models.ts');
const reference = load('src/lib/api/referenceVideo.ts');
const { getVideoGenerationSettings: settings } = load('src/lib/videoGenerationSettings.ts');
const { estimateFalCost } = load('src/lib/falPricing.ts');
const { videoGenerationMetadata } = load('src/lib/seedanceDraft.ts');
const endpoints = ['fal-ai/veo3.1', 'fal-ai/veo3.1/image-to-video', 'fal-ai/veo3.1/reference-to-video'];
const images = ['https://example.com/a.png', 'https://example.com/b.png', 'https://example.com/c.png'];
const base = { model: 'veo-3-1', prompt: 'A cinematic scene', sourceType: 'canvas', sourceId: 'flow', nodeId: 'node' };

function routeHarness() {
  const rows = [], submitted = [];
  let attempts = 0;
  const db = { auth: { getUser: async () => ({ data: { user: { id: 'user' } } }) },
    from: () => ({ insert: row => {
      rows.push(row);
      return { select: () => ({ single: async () => ({ data: { id: 'generation' } }) }) };
    } }),
  };
  const { POST } = load('src/app/api/fal/generate/route.ts', {
    'next/server': { NextResponse: { json: (value, init) => Response.json(value, init) } },
    '@/lib/supabase/server': { createClient: async () => db },
    '@fal-ai/client': { fal: { config() {}, queue: { submit: async (endpoint, payload) => {
      submitted.push({ endpoint, ...payload }); return { request_id: 'request' };
    } } } },
    '@/lib/generationAttempt': { registerGenerationAttempt: async () => { attempts++; } },
    '@/lib/falStorage': { getFalStorageHeaders: async () => ({ 'storage-test': 'preserved' }) },
    '@/lib/falErrors': { describeFalError: String },
  });
  return { rows, submitted, attempts: () => attempts, post: body => POST({ json: async () => body }) };
}

test('Veo follows Wan 3.0 Prime in the Fal reference catalog and normalizes incompatible saved settings', () => {
  const menu = reference.REFERENCE_VIDEO_MODELS;
  assert.equal(menu[menu.findIndex(model => model.id === 'wan-3-prime') + 1].id, 'veo-3-1');
  const video = settings({ model: 'veo-3-1', duration: 15, videoResolution: '480p', aspectRatio: '1:1', draftMode: true });
  assert.equal(video.duration, 8);
  assert.equal(video.resolution, '720p');
  assert.equal(video.aspectRatio, '16:9');
  assert.equal(video.draftMode, false);
  assert.equal(video.supportsEndFrame, false);
  assert.equal(video.supportsAudio, true);
  assert.deepEqual(video.durations, [4, 6, 8]);
  assert.equal(video.endpoint, endpoints[0]);
  assert.equal(settings({ model: 'veo-3-1', startFrameUrl: images[0] }).endpoint, endpoints[1]);
});

for (const hasImage of [false, true]) {
  test(`Veo ${hasImage ? 'image' : 'text'} mode queues exact Fal fields and recoverable metadata`, async () => {
    const route = routeHarness();
    for (const duration of [4, 6, 8]) for (const videoResolution of ['720p', '1080p', '4k']) {
      const promptSnapshot = { prompt: 'A cinematic scene', promptTags: [] };
      const body = { ...base, duration, videoResolution, aspectRatio: '9:16', generateAudio: false,
        negativePrompt: 'blur', generationRunId: 'run', promptSnapshot,
        ...(hasImage ? { startFrameUrl: images[0] } : {}) };
      const response = await route.post(body);
      assert.equal(response.status, 200);
      const result = await response.json();
      const endpoint = endpoints[hasImage ? 1 : 0];
      assert.deepEqual(result, { generationId: 'generation', requestId: 'request', endpoint, status: 'pending' });
      assert.deepEqual(route.submitted.at(-1), { endpoint, headers: { 'storage-test': 'preserved' }, input: {
        prompt: base.prompt, aspect_ratio: '9:16', duration: `${duration}s`, resolution: videoResolution,
        generate_audio: false, negative_prompt: 'blur', ...(hasImage ? { image_url: images[0] } : {}),
      } });
      const row = route.rows.at(-1);
      assert.equal(row.model, 'veo-3-1');
      assert.equal(row.media_type, 'video');
      assert.equal(row.fal_request_id, 'request');
      assert.deepEqual(row.parameters, { generationRunId: 'run', aspectRatio: '9:16', promptSnapshot,
        resolution: videoResolution, duration, endpoint, generateAudio: false });
      assert.equal(videoGenerationMetadata({ ...row, id: 'generation' }).duration, duration);
    }
    assert.equal((await route.post({ ...base, ...(hasImage ? { startFrameUrl: images[0] } : {}) })).status, 200);
    assert.deepEqual(route.submitted.at(-1).input, { prompt: base.prompt, aspect_ratio: hasImage ? 'auto' : '16:9',
      duration: '8s', resolution: '720p', generate_audio: true, ...(hasImage ? { image_url: images[0] } : {}) });
  });
}

test('Veo reference mode preserves image order, compiles tags, sends 8s, and saves numeric history duration', async () => {
  const route = routeHarness();
  for (const videoResolution of ['720p', '1080p', '4k']) for (const aspectRatio of ['16:9', '9:16']) {
    const body = { ...base, prompt: 'Combine @image3 with @image1', generationMode: 'reference-to-video',
      referenceImageUrls: images, referenceVideoUrls: [], referenceDuration: 8, generateAudio: false,
      videoResolution, aspectRatio };
    assert.equal((await route.post(body)).status, 200);
    assert.deepEqual(route.submitted.at(-1).input, { prompt: 'Combine Image 3 with Image 1', image_urls: images,
      aspect_ratio: aspectRatio, resolution: videoResolution, duration: '8s', generate_audio: false });
    assert.equal(route.submitted.at(-1).endpoint, endpoints[2]);
    const row = route.rows.at(-1);
    assert.deepEqual(row.reference_image_urls, images);
    assert.equal(row.parameters.endpoint, endpoints[2]);
    assert.equal(row.parameters.generationMode, 'reference-to-video');
    assert.equal(row.parameters.duration, 8);
    assert.equal(videoGenerationMetadata({ ...row, id: 'generation' }).duration, 8);
  }
  assert.equal(reference.buildReferenceVideoInput({ ...base, referenceImageUrls: [images[0]] }).input.generate_audio, true);
});

test('invalid Veo requests never register an attempt, submit a paid job, or write a generation', async () => {
  const route = routeHarness();
  const invalid = [
    { duration: 5 }, { duration: '8s' }, { duration: 6.5 }, { duration: 30 },
    { videoResolution: '480p' }, { aspectRatio: '1:1' }, { aspectRatio: 'auto' },
    { prompt: '' }, { prompt: ' ' }, { prompt: 12 }, { prompt: 'x'.repeat(20_001) },
    { startFrameUrl: ' ' }, { startFrameUrl: 12 }, { startFrameUrl: images[0], endFrameUrl: images[1] },
    { endFrameUrl: images[0] }, { generateAudio: 'false' }, { negativePrompt: false }, { draft: true },
  ];
  const ref = { generationMode: 'reference-to-video', referenceImageUrls: images };
  invalid.push(...[
    { referenceDuration: 4 }, { referenceDuration: 6 }, { referenceDuration: '8s' }, { referenceDuration: 'auto' },
    { referenceImageUrls: [] }, { referenceImageUrls: [...images, images[0]] }, { referenceImageUrls: [undefined] },
    { referenceVideoUrls: ['https://example.com/clip.mp4'] }, { aspectRatio: 'auto' }, { videoResolution: '480p' },
    { generateAudio: 'false' }, { prompt: 'Use @image4' }, { prompt: 'x'.repeat(20_001) },
  ].map(changes => ({ ...ref, ...changes })));
  for (const changes of invalid) {
    const response = await route.post({ ...base, ...changes });
    assert.equal(response.status, 400, JSON.stringify(changes).slice(0, 150));
    assert.ok((await response.json()).error);
  }
  assert.equal(route.attempts(), 0);
  assert.deepEqual(route.submitted, []);
  assert.deepEqual(route.rows, []);
});

test('all Veo endpoints estimate audio and resolution tiers without assuming a live base rate', () => {
  for (const endpoint of endpoints) {
    assert.ok(models.getFalPricingEndpointIds().includes(endpoint));
    for (const [resolution, silent, audio] of [['720p', 1.6, 3.2], ['1080p', 1.6, 3.2], ['4k', 3.2, 4.8]]) {
      const input = { endpoint, resolution, duration: 8 };
      const rule = models.getFalPricingRule(endpoint);
      assert.equal(estimateFalCost(undefined, rule, { ...input, generateAudio: false }), silent);
      assert.equal(estimateFalCost(undefined, rule, { ...input, generateAudio: true }), audio);
      assert.equal(estimateFalCost(undefined, rule, input), audio);
    }
  }
});

function elements(tree) {
  if (!tree || typeof tree !== 'object') return [];
  if (Array.isArray(tree)) return tree.flatMap(elements);
  return [tree, ...elements(tree.props?.children), ...elements(tree.props?.footer)];
}
function textContent(tree) {
  if (typeof tree === 'string' || typeof tree === 'number') return String(tree);
  if (Array.isArray(tree)) return tree.map(textContent).join('');
  return tree?.props ? textContent(tree.props.children) + textContent(tree.props.footer) : '';
}
function renderNode(kind, { model = 'veo-3-1', withVideo = false, withEndFrame = false,
  withStartFrame = true, withImage = true, settings = {}, connected = true, clip } = {}) {
  const data = { ...base, model, aspectRatio: '16:9', status: 'idle', ...(withStartFrame && { startFrameUrl: images[0] }),
    ...(withEndFrame ? { endFrameUrl: images[1] } : {}), ...settings };
  const edges = [...(withStartFrame ? [{ id: 'start', target: 'node', source: 'image', targetHandle: 'start_frame' }] : []),
    ...(withEndFrame ? [{ id: 'end', target: 'node', source: 'end', targetHandle: 'end_frame' }] : [])];
  const state = { currentFlow: { id: 'flow' }, nodes: [], edges };
  const useFlowStore = selector => selector(state);
  useFlowStore.getState = () => ({ consumeGcsOnlyEligibility() {} });
  const requests = [];
  const dependencies = {
    react: { useEffect() {}, useLayoutEffect() {}, useRef: () => ({ current: null }),
      useState: initial => [typeof initial === 'function' ? initial() : initial, () => {}] },
    'next/image': { default: 'Image' },
    '@/lib/stores/flowStore': { useFlowStore },
    '@/lib/stores/generationStore': { generationJobId: () => 'job', useGenerationStore: selector => selector({ jobs: {} }) },
    '@/lib/generationTracker': { startTrackedVideoGeneration: input => requests.push(input) }, '@/lib/utils/download': {},
    '@/lib/useHiggsfieldOptions': { useHiggsfieldOptions: () => ({
      connected, loading: false, error: null, presets: [{ id: 'style', name: 'Cel animation' }],
    }) },
    '@/lib/useGenerationHistoryPrompt': { useGenerationHistoryPrompt: () => ({}) },
    '@/lib/useFalCostEstimate': { useFalCostEstimateValue: () => 3.2 },
    '@/lib/useMediaMetadata': { useMediaMetadata: () => new Map([['https://example.com/clip.mp4', clip]]) },
    '../referenceVideoInputs': {
      REFERENCE_IMAGE_HANDLE: 'reference_images', REFERENCE_VIDEO_HANDLE: 'reference_videos',
      getReferenceVideoTaggableInputs: () => [],
      getReferenceVideoInputs: () => ({ images: withImage ? [{ edgeId: 'image', url: images[0] }] : [],
        videos: withVideo ? [{ edgeId: 'clip', url: 'https://example.com/clip.mp4' }] : [] }),
    },
    './ImageGenerationGlass.module.css': {},
  };
  const components = {
    HiggsfieldCredits: ['HiggsfieldCredits'], HiggsfieldPresetSelect: ['HiggsfieldPresetSelect'],
    NodeWrapper: ['NodeWrapper'], TypedHandle: ['TypedHandle'], PromptEditor: ['PromptEditor'],
    ReferenceInputRow: ['ReferenceInputRow'], DisconnectInputButton: ['DisconnectInputButton'],
    ModelSelect: ['ModelSelect'], NodeSelect: ['NodeSelect'], AspectRatioGlyph: ['AspectRatioGlyph'],
    GenerationPreview: ['GenerationPreview'], GenerationFailure: ['GenerationFailureOverlay', 'RegenerateGate'],
    ExpensiveGenerationDialog: ['ExpensiveGenerationDialog'], SeedanceDraftControls: ['SeedanceDraftActions', 'SeedanceDraftToggle'],
    VideoHdrToggle: ['VideoHdrToggle'],
  };
  for (const [module, names] of Object.entries(components)) dependencies[`./${module}`] = Object.fromEntries(names.map(name => [name, name]));
  dependencies['./TypedHandle'].PORT_COLORS = {};
  dependencies['./FalCostEstimate'] = { __esModule: true, default: 'FalCostEstimate' };
  dependencies['../CanvasMedia'] = dependencies['@/components/canvas/CanvasMedia'] = { CanvasImage: 'CanvasImage', CanvasVideo: 'CanvasVideo' };
  const Component = load(`src/components/canvas/nodes/${kind}.tsx`, dependencies)[kind];
  const tree = Component({ id: 'node', data });
  return { tree, elements: elements(tree), requests };
}

test('Genjutsu exposes only clip editing settings and submits exclusively through Higgsfield', () => {
  const model = 'higgsfield-genjutsu';
  const menu = reference.REFERENCE_VIDEO_OPTIONS.map(option => option.id);
  const seedance = menu.indexOf('seedance-2');
  assert.deepEqual(menu.slice(seedance, seedance + 4), ['seedance-2', model, 'wan-3-prime', 'veo-3-1']);
  assert.equal(menu.filter(id => id === model).length, 1);
  assert.throws(() => reference.buildReferenceVideoInput({ model }), /Unknown/);
  assert.ok(!models.getFalPricingEndpointIds().includes('higgsfield/genjutsu'));
  for (const mode of ['motion-transfer', 'object-swap', 'restyle']) {
    const node = renderNode('ReferenceVideoNode', { model, withVideo: true, withImage: mode !== 'restyle',
      settings: { prompt: mode === 'restyle' ? 'An unused @image1' : '', genjutsuMode: mode, genjutsuPreset: 'style', draftMode: true,
        generateAudio: true, referenceDuration: 12, videoResolution: '1080p' } });
    assert.deepEqual(node.elements.find(el => el.props?.label === 'Genjutsu mode').props.options,
      ['Motion transfer', 'Object swap', 'Restyle']);
    assert.deepEqual(node.elements.find(el => el.props?.label === 'Resolution').props.options,
      ['480p', '720p', '1080p']);
    assert.equal(node.elements.some(el => el.type === 'HiggsfieldPresetSelect'), mode === 'restyle');
    assert.equal(node.elements.some(el => el.type === 'PromptEditor'), mode !== 'restyle');
    assert.equal(node.elements.some(el => el.props?.id === 'prompt'), mode !== 'restyle');
    assert.ok(node.elements.some(el => el.type === 'HiggsfieldCredits'));
    assert.ok(!node.elements.some(el => el.type === 'FalCostEstimate' || el.type === 'SeedanceDraftActions'
      || ['Seconds to generate', 'Aspect ratio'].includes(el.props?.label) || el.props?.['aria-label'] === 'Generate audio'));
    const generate = node.elements.find(el => el.type === 'button' && textContent(el).startsWith('Generate'));
    assert.equal(generate.props.disabled, false);
    generate.props.onClick();
    assert.equal(node.requests.length, 1);
    const [request] = node.requests;
    assert.equal(request.submissionUrl, '/api/higgsfield/generate');
    assert.equal(request.endpoint, 'higgsfield/genjutsu');
    assert.deepEqual(request.payload, {
      model, generationMode: 'reference-to-video', videoResolution: '1080p', genjutsuMode: mode,
      ...(mode === 'restyle' ? { genjutsuPreset: 'style' } : { prompt: '' }),
      referenceImageUrls: mode === 'restyle' ? [] : [images[0]], referenceVideoUrls: ['https://example.com/clip.mp4'],
      sourceType: 'canvas', sourceId: 'flow', nodeId: 'node',
    });
  }
});

test('Genjutsu prevents incompatible references, stale styles and disconnected submissions', () => {
  const model = 'higgsfield-genjutsu';
  for (const options of [
    { connected: false }, { withVideo: false }, { withImage: false },
    { settings: { genjutsuMode: 'restyle', genjutsuPreset: 'deleted' } },
    { clip: { width: 1280, height: 720, duration: 3 } },
    { settings: { genjutsuMode: 'object-swap' }, clip: { width: 320, height: 240, duration: 8 } },
  ]) {
    const node = renderNode('ReferenceVideoNode', { model, withVideo: true, ...options });
    const generate = node.elements.find(el => el.type === 'button' && textContent(el).startsWith('Generate'));
    assert.equal(generate.props.disabled, true);
    generate.props.onClick();
    assert.equal(node.requests.length, 0);
  }
  for (const mode of reference.GENJUTSU_MODES) {
    const config = reference.getReferenceVideoModel(model, mode.id);
    assert.equal(config.maxVideos, 1);
    assert.equal(config.maxReferences, config.maxImages + 1);
    assert.match(reference.genjutsuInputError(mode, config.maxImages + 1, 1, null, '', true), /up to/);
    assert.match(reference.genjutsuInputError(mode, config.maxImages, 2, null, '', true), /one source/);
  }
});

test('Happy Wan Prime canvas HDR matches the estimate, queued video and saved history in all modes', async () => {
  const model = 'happy-wan-prime';
  const toggle = node => node.elements.find(el => el.type === 'VideoHdrToggle')?.props;
  const route = routeHarness();
  for (const [kind, withStartFrame] of [['VideoGenNode', false], ['VideoGenNode', true], ['ReferenceVideoNode', false]]) {
    const settings = { videoResolution: '4k', hdr: true };
    const node = renderNode(kind, { model, withStartFrame, settings });
    assert.equal(toggle(node).available, true);
    assert.equal(toggle(node).enabled, true);
    assert.equal(node.elements.find(el => el.type === 'FalCostEstimate').props.input.hdr, true);
    node.elements.find(el => el.type === 'button' && textContent(el).startsWith('Generate')).props.onClick();
    assert.equal((await route.post(node.requests[0].payload)).status, 200);
    assert.equal(route.submitted.at(-1).input.hdr, true);
    assert.equal(videoGenerationMetadata({ ...route.rows.at(-1), id: 'generation' }).hdr, true);
    const lower = renderNode(kind, { model, settings: { ...settings, videoResolution: '1080p' } });
    assert.equal(toggle(lower).available, false);
    assert.equal(toggle(lower).enabled, false);
    assert.equal(toggle(renderNode(kind, { model: 'seedance-2-6', settings })), undefined);
  }
});

test('Happy Wan Prime reference node sends a 45s 4K request and blocks invalid clips', async () => {
  const options = { model: 'happy-wan-prime', withVideo: true,
    settings: { aspectRatio: '21:9', referenceDuration: 45, videoResolution: '4k', generateAudio: false } };
  const node = renderNode('ReferenceVideoNode', { ...options, clip: { duration: 5 } });
  assert.equal(node.elements.find(el => el.props?.label === 'Seconds to generate').props.value, '45s');
  const generate = node.elements.find(el => el.type === 'button' && textContent(el).startsWith('Generate'));
  assert.equal(generate.props.disabled, false);
  generate.props.onClick();
  const route = routeHarness();
  assert.equal((await route.post(node.requests[0].payload)).status, 200);
  assert.equal(route.submitted[0].endpoint, 'alibaba/happy-wan/prime/reference-to-video');
  assert.deepEqual(route.submitted[0].input, {
    prompt: base.prompt, aspect_ratio: '21:9', duration: 45, resolution: '4k', audio: false,
    reference_image_urls: [images[0]], reference_video_urls: ['https://example.com/clip.mp4'],
  });
  const invalid = renderNode('ReferenceVideoNode', { ...options, clip: { duration: 1 } });
  assert.match(textContent(invalid.tree), /between 2 and 45 seconds/);
  assert.equal(invalid.elements.find(el => el.type === 'button' && textContent(el).startsWith('Generate')).props.disabled, true);
});

test('Happy Wan Prime canvas can animate into an end frame without a start frame', async () => {
  const node = renderNode('VideoGenNode', { model: 'happy-wan-prime', withStartFrame: false, withEndFrame: true,
    settings: { videoResolution: '4k', duration: 45, generateAudio: false } });
  assert.equal(node.elements.find(el => el.props?.id === 'end_frame').props.disabled, false);
  const generate = node.elements.find(el => el.type === 'button' && textContent(el).startsWith('Generate'));
  assert.equal(generate.props.disabled, false);
  generate.props.onClick();
  const route = routeHarness();
  const request = node.requests[0];
  assert.equal(request.endpoint, 'alibaba/happy-wan/prime/image-to-video');
  assert.equal((await route.post(request.payload)).status, 200);
  assert.equal(route.submitted[0].endpoint, request.endpoint);
  assert.deepEqual(route.submitted[0].input, {
    prompt: base.prompt, end_image_url: images[1], duration: 45, resolution: '4k', audio: false,
  });
  const oldWan = renderNode('VideoGenNode', { model: 'wan-3-prime', withStartFrame: false, withEndFrame: true });
  assert.equal(oldWan.elements.find(el => el.props?.id === 'end_frame').props.disabled, true);
  assert.ok(oldWan.elements.find(el => el.type === 'button' && textContent(el).startsWith('Generate')).props.disabled);
});

test('Seedance 2.6 reference node submits a 4K clip with both media types and ignores stale draft settings', async () => {
  const node = renderNode('ReferenceVideoNode', { model: 'seedance-2-6', withVideo: true,
    settings: { referenceDuration: 23, videoResolution: '4k', generateAudio: false, draftMode: true } });
  assert.equal(node.elements.some(el => el.type === 'SeedanceDraftToggle'), false);
  assert.deepEqual(node.elements.find(el => el.props?.label === 'Resolution').props.options, ['720p', '1080p', '4k']);
  assert.equal(node.elements.find(el => el.props?.label === 'Seconds to generate').props.value, '23s');
  const generate = node.elements.find(el => el.type === 'button' && textContent(el).startsWith('Generate'));
  assert.equal(generate.props.disabled, false);
  generate.props.onClick();
  const route = routeHarness();
  assert.equal((await route.post(node.requests[0].payload)).status, 200);
  assert.equal(route.submitted[0].endpoint, 'bytedance/seedance-2.6/reference-to-video');
  assert.deepEqual(route.submitted[0].input, {
    task: 'reference', prompt: base.prompt, aspect_ratio: '16:9', duration: '23', resolution: '4k',
    image_urls: [images[0]], video_urls: ['https://example.com/clip.mp4'], generate_audio: false,
  });
});

test('Veo reference controls lock 8s, hide the video input, and keep old video connections removable', () => {
  const node = renderNode('ReferenceVideoNode');
  const duration = node.elements.find(el => el.props?.label === 'Seconds to generate');
  assert.equal(duration.props.value, '8s');
  assert.deepEqual(duration.props.options, ['8s']);
  assert.equal(duration.props.locked, true);
  assert.equal(node.elements.some(el => el.props?.id === 'reference_videos'), false);
  assert.match(textContent(node.tree), /Image References \(1\/3\)/);
  const old = renderNode('ReferenceVideoNode', { withVideo: true });
  assert.equal(old.elements.find(el => el.props?.id === 'reference_videos').props.disabled, true);
  assert.ok(old.elements.some(el => el.type === 'ReferenceInputRow' && el.props.edgeId === 'clip'));
  assert.equal(old.elements.find(el => el.type === 'button' && textContent(el).startsWith('Generate')).props.disabled, true);
  assert.match(textContent(old.tree), /Disconnect video references/);
  assert.ok(renderNode('ReferenceVideoNode', { model: 'seedance-2' }).elements.some(el => el.props?.id === 'reference_videos'));
});

test('Veo video controls omit end frames, but keep an existing end frame visible with generation blocked', () => {
  const node = renderNode('VideoGenNode');
  assert.equal(node.elements.some(el => el.props?.id === 'end_frame'), false);
  const old = renderNode('VideoGenNode', { withEndFrame: true });
  assert.equal(old.elements.find(el => el.props?.id === 'end_frame').props.disabled, true);
  assert.ok(old.elements.some(el => el.type === 'ReferenceInputRow' && el.props.edgeId === 'end'));
  assert.equal(old.elements.find(el => el.type === 'button' && textContent(el).startsWith('Generate')).props.disabled, true);
  assert.match(textContent(old.tree), /Disconnect the end frame/);
});

test('saved video nodes with unavailable models require a new selection before another submission', async () => {
  for (const type of ['VideoGenNode', 'ReferenceVideoNode']) {
    const model = 'retired-video-model';
    const node = renderNode(type, { model, withImage: true });
    assert.match(textContent(node.tree), /no longer available/);
    const button = node.elements.find(el => el.type === 'button' && textContent(el).startsWith('Generate'));
    assert.equal(button.props.disabled, true);
    button.props.onClick();
    assert.equal(node.requests.length, 0);
    const route = routeHarness();
    const body = type === 'VideoGenNode' ? { ...base, model, startFrameUrl: images[0] }
      : { ...base, model, generationMode: 'reference-to-video', referenceImageUrls: images };
    assert.equal((await route.post(body)).status, 400);
    assert.equal(route.submitted.length, 0);
  }
});

for (const [model, endpoint, resolution] of [
  ['seedance-2-6', 'bytedance/seedance-2.6/image-to-video', '4k'],
  ['seedance-2-6-flash', 'bytedance/seedance-2.6/flash/image-to-video', '720p'],
]) test(`${model} canvas node submits both frames and clears incompatible settings`, async () => {
  const node = renderNode('VideoGenNode', { model, withEndFrame: true,
    settings: { draftMode: true, videoResolution: '4k', duration: 23, generateAudio: false } });
  assert.equal(node.elements.some(el => el.type === 'SeedanceDraftToggle'), false);
  assert.equal(node.elements.find(el => el.props?.id === 'end_frame').props.disabled, false);
  assert.ok(node.elements.find(el => el.type === 'ModelSelect').props.options.some(option => option.id === model));
  node.elements.find(el => el.type === 'button' && textContent(el).startsWith('Generate')).props.onClick();
  const route = routeHarness();
  assert.equal((await route.post(node.requests[0].payload)).status, 200);
  assert.equal(route.submitted[0].endpoint, endpoint);
  assert.equal(route.rows[0].parameters.aspectRatio, 'auto');
  assert.equal(route.rows[0].parameters.generateAudio, false);
  assert.equal(route.rows[0].parameters.resolution, resolution);
  assert.deepEqual(route.submitted[0].input, { prompt: base.prompt, image_url: images[0], end_image_url: images[1],
    resolution, duration: '23', generate_audio: false });
});
