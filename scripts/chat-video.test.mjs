import { withBudgetStubs } from './helpers/budget-stubs.mjs';
import { canvas } from './helpers/canvas-harness.mjs';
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
const videoTools = load('src/lib/videoGenerationSettings.ts');
const chat = load('src/lib/chatGeneration.ts');
const { estimateFalCost } = load('src/lib/falPricing.ts');
const defaults = { model: 'nano-banana-3', aspectRatio: '1:1', resolution: '1K', quality: 'medium',
  numGenerations: 1, duration: 5, videoResolution: '720p', generateAudio: true, draftMode: false };

function routeHarness() {
  const rows = [], submitted = [];
  const db = { auth: { getUser: async () => ({ data: { user: { id: 'user' } } }) },
    from: () => ({ insert: row => { rows.push(row); return { select: () => ({ single: async () => ({ data: { id: 'generated' } }) }) }; } }),
  };
  const { POST } = load('src/app/api/fal/generate/route.ts', {
    'next/server': { NextResponse: { json: (value, init) => Response.json(value, init) } },
    '@/lib/supabase/server': { createClient: async () => db },
    '@fal-ai/client': { fal: { config() {}, queue: { submit: async (endpoint, payload) => {
      submitted.push({ endpoint, ...payload }); return { request_id: 'request' };
    } } } },
    '@/lib/generationAttempt': { registerGenerationAttempt: async () => {} },
    '@/lib/falStorage': { getFalStorageHeaders: async () => ({}) },
    '@/lib/falErrors': { describeFalError: String },
  });
  return { rows, submitted, post: body => POST({ json: async () => body }) };
}

test('switching chat modes defaults to Happy Wan Prime for video and Nano Banana 3 for images', () => {
  const { useChatStore } = load('src/lib/stores/chatStore.ts');
  assert.equal(useChatStore.getState().settings.model, 'nano-banana-3');
  useChatStore.getState().setMode('video');
  assert.equal(useChatStore.getState().settings.model, 'happy-wan-prime');
  assert.equal(useChatStore.getState().settings.hdr, false);
  useChatStore.getState().updateSettings({ model: 'seedance-2-5', draftMode: true, videoResolution: '4k', duration: 30 });
  assert.equal(useChatStore.getState().settings.draftMode, true);
  useChatStore.getState().updateSettings({ model: 'minimax-h3-max' });
  assert.equal(useChatStore.getState().settings.videoResolution, '768P');
  assert.equal(useChatStore.getState().settings.duration, 5);
  assert.equal(useChatStore.getState().settings.draftMode, false);
  useChatStore.getState().setMode('image');
  assert.equal(useChatStore.getState().settings.model, 'nano-banana-3');
  assert.equal(useChatStore.getState().settings.resolution, '1K');
});

for (const model of models.VIDEO_MODELS) {
  test(`${model.name}: chat exposes and submits every canvas duration and resolution in text and frame modes`, async () => {
    const route = routeHarness();
    const options = videoTools.getVideoGenerationSettings({ model: model.id });
    for (const hasFrame of [false, true]) for (const duration of options.durations) for (const videoResolution of options.resolutions) {
      const references = hasFrame ? ['start.png', 'end.png'] : [];
      const settings = chat.normalizeChatSettings('video', { ...defaults, model: model.id, duration, videoResolution, generateAudio: false });
      const body = chat.buildChatGenerationRequest('video', settings, 'Original scene', references, 'session');
      const response = await route.post(body);
      assert.equal(response.status, 200, `${model.id} ${duration}s ${videoResolution}: ${await response.clone().text()}`);
      const queued = route.submitted.at(-1);
      assert.equal(queued.endpoint, videoTools.getVideoGenerationSettings({ ...settings, startFrameUrl: references[0] }).endpoint);
      assert.equal(route.rows.at(-1).source_type, 'chat');
      assert.equal(route.rows.at(-1).parameters.duration, duration);
      assert.equal(route.rows.at(-1).parameters.resolution, videoResolution);
      if (options.supportsAudio) assert.equal(queued.input.generate_audio ?? queued.input.audio, false);
      if (!options.supportsEndFrame) assert.equal(body.endFrameUrl, undefined);
    }
  });
}

test('Seedance 2.5 draft locks submission at 480p and keeps the full-quality resolution when switched off', async () => {
  const full = { ...defaults, model: 'seedance-2-5', videoResolution: '4k', duration: 30 };
  const draft = chat.normalizeChatSettings('video', { ...full, draftMode: true });
  assert.equal(draft.videoResolution, '4k');
  const body = chat.buildChatGenerationRequest('video', draft, 'Draft scene', [], 'session');
  assert.equal(body.videoResolution, '480p');
  assert.equal(body.draft, true);
  const route = routeHarness();
  assert.equal((await route.post(body)).status, 200);
  assert.equal(route.submitted[0].input.draft, true);
  assert.equal(route.rows[0].parameters.draft, true);
  assert.equal(route.rows[0].parameters.input.resolution, '480p');
  const final = chat.buildChatGenerationRequest('video', { ...draft, draftMode: false }, 'Full scene', [], 'session');
  assert.equal(final.videoResolution, '4k');
  assert.equal(final.draft, false);
});

function elements(tree) {
  if (!tree || typeof tree !== 'object') return [];
  if (Array.isArray(tree)) return tree.flatMap(elements);
  return [tree, ...elements(tree.props?.children)];
}
function textContent(tree) {
  if (typeof tree === 'string' || typeof tree === 'number') return String(tree);
  if (Array.isArray(tree)) return tree.map(textContent).join('');
  return tree?.props ? textContent(tree.props.children) : '';
}
function composer(model, { draftMode = false, cost = 1, references = [], mode = 'video', numGenerations = 1, resolution = '1K',
  videoResolution = '720p', hdr = false, processImage = async file => file, higgsfield = {}, higgsfieldStyleId, higgsfieldSoulId } = {}) {
  const submitted = [];
  const states = [];
  const estimates = [];
  const uploads = [];
  const settings = chat.normalizeChatSettings(mode, { ...defaults, model, draftMode, numGenerations, resolution, videoResolution, hdr, higgsfieldStyleId, higgsfieldSoulId });
  const state = { mode, settings, prompt: 'A scene', referenceImages: [...references], isGenerating: false,
    updateSettings: value => { Object.assign(settings, value); },
    addReferenceImage: url => { state.referenceImages.push(url); },
    setReferenceImages: urls => { state.referenceImages = urls; },
  };
  const useChatStore = Object.assign(() => state, { getState: () => state });
  const { ChatInput } = load('src/components/chat/ChatInput.tsx', {
    react: { useLayoutEffect() {}, useRef: () => ({ current: null }),
      useState: initial => [typeof initial === 'function' ? initial() : initial, value => states.push(value)] },
    '@/lib/stores/chatStore': { useChatStore },
    '@/lib/api/models': models,
    '@/lib/videoGenerationSettings': videoTools,
    '@/lib/utils/imageProcessing': { processImageFile: processImage },
    '@/lib/utils/uploadImage': { uploadImageToStorage: async file => {
      await processImage(file); uploads.push(file); return `stored:${file.name}`;
    } },
    '@/lib/budgetClient': { budgetFetch: async () => { throw new Error('Uploads must use the direct storage helper'); } },
    '@/lib/useFalCostEstimate': { useFalCostEstimateValue: input => { estimates.push(input); return input ? cost : null; } },
    '@/lib/useHiggsfieldOptions': { useHiggsfieldOptions: enabled => ({ connected: enabled, loading: false, error: null, soulStyles: [], soulCharacters: [], ...higgsfield }) },
    '@/components/canvas/nodes/HiggsfieldCredits': { HiggsfieldCredits: 'HiggsfieldCredits' },
    '@/components/canvas/nodes/HiggsfieldPresetSelect': { HiggsfieldPresetSelect: 'HiggsfieldPresetSelect' },
    '@/lib/utils/cn': { cn: (...values) => values.filter(Boolean).join(' ') },
    '@/components/canvas/nodes/ModelSelect': { ModelSelect: 'ModelSelect' },
    '@/components/canvas/nodes/NodeSelect': { NodeSelect: 'NodeSelect' },
    '@/components/canvas/nodes/AspectRatioGlyph': { AspectRatioGlyph: 'AspectRatioGlyph' },
    '@/components/canvas/nodes/SeedanceDraftControls': { SeedanceDraftToggle: 'DraftToggle' },
    '@/components/canvas/nodes/VideoHdrToggle': { VideoHdrToggle: 'VideoHdrToggle' },
    '@/components/canvas/nodes/ExpensiveGenerationDialog': { ExpensiveGenerationDialog: 'ConfirmDialog' },
    './EditableReferenceThumbnail': { EditableReferenceThumbnail: 'EditableReferenceThumbnail' },
    '@/components/ui/UploadProgress': { UploadProgress: 'UploadProgress' },
    '@/components/canvas/nodes/ImageGenerationGlass.module.css': {}, './ImageVideo.module.css': {},
  });
  const tree = ChatInput({ onSubmit: settings => { submitted.push(settings); } });
  return { tree, elements: elements(tree), states, estimates, state, uploads, submitted, submissions: () => submitted.length };
}

function fileDrop(files, types = ['Files']) {
  return { dataTransfer: { files, types }, prevented: false, stopped: false,
    preventDefault() { this.prevented = true; }, stopPropagation() { this.stopped = true; } };
}

test('Soul 2 supports a style and character together, superseded by one reference', () => {
  const model = 'higgsfield-soul-2';
  assert.equal(models.IMAGE_MODELS.filter(m => m.id === model).length, 1);
  assert.ok(!models.VIDEO_MODELS.some(m => m.id === model));
  assert.equal(models.getGenerationEndpoint(model), '/api/higgsfield/generate');
  assert.equal(models.getGenerationEndpoint(defaults.model), '/api/fal/generate');
  assert.equal(models.FAL_MODELS[model], undefined);
  assert.equal(models.getImageReferenceLimit(model), 1);
  assert.equal(models.supportsMultipleImageReferences(model), true); // Reuse canvas ref_0.
  const settings = chat.normalizeChatSettings('image', { ...defaults, model, aspectRatio: '8:1',
    resolution: '8K', outputFormat: 'svg', higgsfieldStyleId: 'style-a', higgsfieldSoulId: 'actor-a' });
  assert.equal(settings.aspectRatio, '1:1');
  assert.equal(settings.resolution, '2K');
  const build = refs => chat.buildChatGenerationRequest('image', settings, 'Editorial portrait', refs, 'session');
  assert.deepEqual(build([]), { model, prompt: 'Editorial portrait', sourceType: 'chat', sourceId: 'session',
    aspectRatio: '1:1', resolution: '2K', numImages: 1, higgsfieldStyleId: 'style-a', higgsfieldSoulId: 'actor-a', referenceImageUrls: [] });
  assert.deepEqual(build(['', 'portrait.png']).referenceImageUrls, ['portrait.png']);
  assert.equal(build(['portrait.png']).higgsfieldStyleId, undefined);
  assert.equal(build(['portrait.png']).higgsfieldSoulId, undefined);
  assert.throws(() => build(['a.png', 'b.png']), /one reference/);
  const fal = chat.buildChatGenerationRequest('image', { ...settings, model: 'nano-banana-3' }, 'Photo', [], 'session');
  assert.equal(fal.higgsfieldStyleId, undefined);
  assert.equal(fal.higgsfieldSoulId, undefined);
});

test('Soul 2 blocks disconnected submission, excess references and incompatible style controls', async () => {
  const make = (references, connection = {}) => composer('higgsfield-soul-2', { mode: 'image', references, higgsfieldStyleId: 'style-a',
    higgsfield: { soulStyles: [{ id: 'style-a', name: 'Editorial' }], ...connection } });
  const generate = c => c.elements.find(el => el.type === 'button' && textContent(el) === 'Generate');
  const empty = make([]);
  assert.equal(empty.estimates[0], null);
  assert.ok(empty.elements.some(el => el.type === 'HiggsfieldCredits'));
  assert.ok(empty.elements.some(el => el.type === 'HiggsfieldPresetSelect'));
  assert.equal(empty.elements.find(el => el.type === 'input').props.multiple, false);
  assert.equal(generate(empty).props.disabled, false);
  assert.ok(!empty.elements.some(el => el.props?.label === 'Output format'));
  generate(empty).props.onClick();
  assert.equal(empty.submitted[0].higgsfieldStyleId, 'style-a');
  for (const soulStyles of [[], [{ id: 'style-b', name: 'Different style' }]]) {
    const expired = make([], { soulStyles });
    assert.equal(generate(expired).props.disabled, true);
    assert.equal(expired.elements.find(el => el.type === 'HiggsfieldCredits').props.missingSelection.label, 'style');
    generate(expired).props.onClick();
    assert.equal(expired.submissions(), 0);
  }
  await empty.tree.props.onDrop(fileDrop([new File(['a'], 'a.png'), new File(['b'], 'b.png')]));
  assert.equal(empty.uploads.length, 0);
  const connected = make(['a.png']);
  assert.equal(generate(connected).props.disabled, false);
  generate(connected).props.onClick();
  assert.equal(connected.submitted[0].higgsfieldStyleId, undefined);
  assert.ok(!connected.elements.some(el => el.type === 'HiggsfieldPresetSelect'));
  assert.ok(connected.elements.find(el => el.props?.['aria-label'] === 'Add reference image').props.disabled);
  for (const c of [make(['a.png', 'b.png']), make([], { connected: false }), make([], { loading: true }), make([], { error: 'Offline' })]) {
    assert.equal(generate(c).props.disabled, true);
    c.elements.find(el => el.type === 'textarea').props.onKeyDown({ key: 'Enter', metaKey: true, preventDefault() {} });
    assert.equal(c.submissions(), 0);
  }
});

test('Soul 2 only shows ready characters and blocks generation if a saved character disappears', () => {
  const make = (soulCharacters, references = [], higgsfieldSoulId = 'actor-a') =>
    composer('higgsfield-soul-2', { mode: 'image', references, higgsfieldStyleId: 'style-a', higgsfieldSoulId,
      higgsfield: { soulStyles: [{ id: 'style-a', name: 'Editorial' }], soulCharacters } });
  const generate = c => c.elements.find(el => el.type === 'button' && textContent(el) === 'Generate');
  const character = c => c.elements.find(el => el.props?.label === 'Soul character');
  const ready = make([{ id: 'actor-a', name: 'Ari' }]);
  assert.equal(character(ready).props.value, 'actor-a');
  generate(ready).props.onClick();
  assert.equal(ready.submitted[0].higgsfieldSoulId, 'actor-a');
  assert.equal(ready.submitted[0].higgsfieldStyleId, 'style-a');
  const none = make([], [], '');
  assert.equal(character(none), undefined);
  assert.equal(generate(none).props.disabled, false);
  for (const catalog of [[], [{ id: 'actor-b', name: 'Another character' }]]) {
    const expired = make(catalog);
    assert.equal(generate(expired).props.disabled, true);
    generate(expired).props.onClick();
    assert.equal(expired.submissions(), 0);
    const missing = expired.elements.find(el => el.type === 'HiggsfieldCredits').props.missingSelection;
    assert.equal(missing.label, 'character');
    missing.clear();
    assert.equal(expired.state.settings.higgsfieldSoulId, undefined);
    assert.equal(expired.state.settings.higgsfieldStyleId, 'style-a');
  }
  const reference = make([], ['portrait.png']);
  assert.equal(character(reference), undefined);
  assert.equal(generate(reference).props.disabled, false);
  generate(reference).props.onClick();
  assert.equal(reference.submitted[0].higgsfieldStyleId, undefined);
  assert.equal(reference.submitted[0].higgsfieldSoulId, undefined);
});

test('dropping multiple images uses the same processed files and upload path as the picker', async () => {
  const processed = [];
  const c = composer('nano-banana-3', { mode: 'image', processImage: async file => {
    processed.push(file.name);
    return file;
  } });
  const event = fileDrop([new File(['a'], 'first.png'), new File(['b'], 'second.png')]);
  await c.tree.props.onDrop(event);
  assert.equal(event.prevented, true); assert.equal(event.stopped, true);
  const picker = c.elements.find(el => el.type === 'input' && el.props.multiple);
  const target = { files: [new File(['c'], 'third.png')], value: 'third.png' };
  await picker.props.onChange({ target });
  assert.equal(target.value, '');
  assert.deepEqual(processed, ['first.png', 'second.png', 'third.png']);
  assert.deepEqual(c.uploads.map(file => file.name), ['first.png', 'second.png', 'third.png']);
  assert.deepEqual(c.state.referenceImages, ['stored:first.png', 'stored:second.png', 'stored:third.png']);
});

test('unsupported dropped files show validation errors while valid images still upload', async () => {
  const c = composer('nano-banana-3', { mode: 'image', processImage: async file => {
    if (file.type !== 'image/png') throw new Error('Unsupported file type');
    return file;
  } });
  await c.tree.props.onDrop(fileDrop([new File(['bad'], 'notes.txt'), new File(['image'], 'good.png', { type: 'image/png' })]));
  assert.deepEqual(c.uploads.map(file => file.name), ['good.png']);
  assert.ok(c.states.includes('Unsupported file type'));
  assert.deepEqual(c.state.referenceImages, ['stored:good.png']);
});

test('text drags retain browser behavior and do not upload', async () => {
  const c = composer('nano-banana-3', { mode: 'image' });
  const event = fileDrop([], ['text/plain']);
  c.tree.props.onDragEnter(event); c.tree.props.onDragOver(event); await c.tree.props.onDrop(event);
  assert.equal(event.prevented, false); assert.equal(event.stopped, false);
  assert.deepEqual(c.states, []); assert.deepEqual(c.uploads, []);
});

test('video drops fill empty supported frame slots and never replace an existing frame', async () => {
  const files = [new File(['a'], 'start.png'), new File(['b'], 'end.png')];
  const both = composer('wan-3-prime');
  await both.tree.props.onDrop(fileDrop(files));
  assert.deepEqual(both.state.referenceImages, ['stored:start.png', 'stored:end.png']);
  const end = composer('wan-3-prime', { references: ['existing-start.png'] });
  await end.tree.props.onDrop(fileDrop(files));
  assert.deepEqual(end.state.referenceImages, ['existing-start.png', 'stored:start.png']);
  assert.equal(end.uploads.length, 1); assert.ok(end.states.some(value => typeof value === 'string' && value.includes('Extra files')));
  const full = composer('wan-3-prime', { references: ['start.png', 'end.png'] });
  await full.tree.props.onDrop(fileDrop(files));
  assert.deepEqual(full.uploads, []); assert.deepEqual(full.state.referenceImages, ['start.png', 'end.png']);
  const startOnly = composer('flux-3');
  await startOnly.tree.props.onDrop(fileDrop(files));
  assert.deepEqual(startOnly.state.referenceImages, ['stored:start.png']); assert.equal(startOnly.uploads.length, 1);
});

test('uploads finishing after a mode or session change do not attach to the new context', async () => {
  for (const context of ['mode', 'activeSessionId']) {
    let finish;
    const c = composer('nano-banana-3', { mode: 'image', processImage: file => new Promise(resolve => { finish = () => resolve(file); }) });
    const pending = c.tree.props.onDrop(fileDrop([new File(['a'], 'first.png')]));
    c.state[context] = context === 'mode' ? 'video' : 'different-session';
    finish(); await pending;
    assert.deepEqual(c.state.referenceImages, []);
  }
});

test('Nano Banana 3 composer displays estimates for text, reference edits and multiple images', () => {
  for (const references of [[], ['first.png', '', 'second.png']]) {
    const c = composer('nano-banana-3', { mode: 'image', references, numGenerations: 4, resolution: '8K', cost: 1.6 });
    assert.deepEqual(c.estimates[0], {
      endpoint: `google/nano-banana-3${references.length ? '/edit' : ''}`,
      resolution: '8K', prompt: 'A scene', referenceImageCount: references.filter(Boolean).length, outputCount: 4,
    });
    assert.match(textContent(c.tree), /\$1\.60/);
    assert.ok(c.elements.some(el => el.props?.title?.includes('actual cost may be higher')));
  }
  const many = composer('nano-banana-3', { mode: 'image', references: Array(15).fill('ref.png') });
  assert.equal(many.estimates[0].referenceImageCount, 14);
});

test('composer lists the exact canvas video menu and offers draft, audio, and locked 480p controls', () => {
  const c = composer('seedance-2-5', { draftMode: true });
  assert.deepEqual(c.elements.find(el => el.type === 'ModelSelect').props.options.map(model => model.id), models.VIDEO_MODELS.map(model => model.id));
  assert.equal(c.elements.find(el => el.type === 'DraftToggle').props.enabled, true);
  assert.ok(c.elements.some(el => el.props?.['aria-label'] === 'Generate audio'));
  const resolution = c.elements.find(el => el.props?.label === 'Video resolution');
  assert.equal(resolution.props.locked, true);
  assert.equal(resolution.props.value, '480p');
  assert.deepEqual(resolution.props.options, ['480p']);
  assert.match(textContent(c.tree), /Generate draft/);
});

test('composer hides unsupported FLUX end frames, keeps image mode simple, and follows start-frame aspect ratios', () => {
  const flux = composer('flux-3');
  assert.doesNotMatch(textContent(flux.tree), /End frame/);
  const image = composer('nano-banana-2-1', { mode: 'image' });
  assert.equal(image.elements.some(el => el.type === 'DraftToggle'), false);
  assert.equal(image.elements.some(el => el.props?.label === 'Video resolution'), false);
  const wan = composer('wan-3-prime', { references: ['start.png'] });
  const aspect = wan.elements.find(el => el.props?.label === 'Aspect ratio');
  assert.equal(aspect.props.locked, true);
  assert.equal(aspect.props.value, 'From start frame');
});

test('both Generate and the keyboard shortcut confirm expensive Seedance requests', () => {
  const c = composer('seedance-2-5', { cost: 12 });
  c.elements.find(el => el.type === 'button' && textContent(el).startsWith('Generate')).props.onClick();
  c.elements.find(el => el.type === 'textarea').props.onKeyDown({ key: 'Enter', metaKey: true, preventDefault() {} });
  assert.equal(c.submissions(), 0);
  assert.deepEqual(c.states, [true, true]);
});

function draftActions(generation, generations = {}) {
  const completed = [], viewed = [], estimates = [];
  const { ChatDraftActions } = load('src/components/chat/ChatDraftActions.tsx', {
    react: { useEffect() {}, useState: initial => [typeof initial === 'function' ? initial() : initial, () => {}] },
    '@/lib/useFalCostEstimate': { useFalCostEstimateValue: input => { estimates.push(input); return 2; } },
    '@/lib/useMediaMetadata': { useMediaMetadata: () => new Map() },
    '@/components/canvas/nodes/ExpensiveGenerationDialog': { ExpensiveGenerationDialog: 'ConfirmDialog' },
    '@/components/canvas/nodes/NodeSelect': { NodeSelect: 'NodeSelect' },
  });
  const tree = ChatDraftActions({ generation, generations, submitting: false,
    onComplete: generation => completed.push(generation), onView: generation => viewed.push(generation) });
  return { tree, completed, viewed, estimates, button: elements(tree).find(el => el.type === 'button') };
}

test('saved draft actions complete the original draft, display progress, and open the final without regenerating', () => {
  const draft = { id: 'draft', model: 'seedance-2-5', status: 'completed', prompt: 'Original scene',
    parameters: { endpoint: 'bytedance/seedance-2.5/text-to-video', draft: true, draftId: 'provider-draft',
      draftExpiresAt: new Date(Date.now() + 60_000).toISOString(), aspectRatio: '16:9', duration: 30 } };
  const action = draftActions(draft);
  assert.equal(action.button.props.disabled, false);
  action.button.props.onClick();
  assert.deepEqual(action.completed, [draft]);
  assert.equal(action.estimates[0].resolution, '1080p');
  assert.equal(action.estimates[0].duration, 30);
  const final = { id: 'final', status: 'processing', parameters: { sourceDraftGenerationId: draft.id } };
  const processing = draftActions(draft, { final });
  assert.equal(processing.button.props.disabled, true);
  assert.match(textContent(processing.tree), /Rendering 1080p/);
  final.status = 'completed';
  const done = draftActions(draft, { final });
  done.button.props.onClick();
  assert.deepEqual(done.viewed, [final]);
  assert.deepEqual(done.completed, []);
  const expired = draftActions({ ...draft, parameters: { ...draft.parameters, draftExpiresAt: '2000-01-01' } });
  assert.equal(expired.button.props.disabled, true);
});

for (const terminal of ['completed', 'failed']) {
  test(`queued chat videos resume polling with their saved endpoint, retry transport errors and settle as ${terminal}`, async () => {
    const savedFetch = globalThis.fetch, savedTimeout = globalThis.setTimeout, savedClear = globalThis.clearTimeout;
    const timers = new Map(); let nextTimer = 0, cleanup, requests = 0;
    const generation = { id: 'generation', fal_request_id: 'request', status: 'processing', media_type: 'video',
      parameters: { endpoint: 'bytedance/seedance-2.5/draft/complete' } };
    const updates = [], gallery = [];
    const store = { generations: { generation }, addGeneration: item => updates.push(item) };
    const useChatStore = selector => selector(store);
    useChatStore.getState = () => store;
    globalThis.setTimeout = callback => { const id = ++nextTimer; timers.set(id, () => { timers.delete(id); callback(); }); return id; };
    globalThis.clearTimeout = id => timers.delete(id);
    globalThis.fetch = async (url, { signal }) => {
      requests++;
      assert.ok(url.includes('mediaType=video'));
      assert.ok(url.includes('endpoint=bytedance%2Fseedance-2.5%2Fdraft%2Fcomplete'));
      assert.equal(signal.aborted, false);
      if (requests === 1) throw new Error('Temporary network error');
      return Response.json({ status: terminal });
    };
    const query = { select() { return query; }, eq() { return query; }, abortSignal() { return query; },
      single: async () => ({ data: { ...generation, status: terminal } }) };
    try {
      const { useChatGenerationPolling } = load('src/lib/useChatGenerationPolling.ts', {
        react: { useEffect: effect => { cleanup = effect(); }, useRef: current => ({ current }) },
        '@/lib/stores/chatStore': { useChatStore },
        '@/lib/stores/galleryStore': { useGalleryStore: { getState: () => ({ addGeneration: item => gallery.push(item) }) } },
        '@/lib/supabase/client': { createClient: () => ({ from: () => query }) },
      });
      useChatGenerationPolling();
      for (let step = 0; step < 2; step++) {
        assert.equal(timers.size, 1);
        [...timers.values()][0]();
        await new Promise(resolve => setImmediate(resolve));
      }
      assert.equal(updates.length, 1);
      assert.equal(updates[0].status, terminal);
      assert.deepEqual(gallery, updates);
      cleanup();
      assert.equal(timers.size, 0);
    } finally {
      globalThis.fetch = savedFetch; globalThis.setTimeout = savedTimeout; globalThis.clearTimeout = savedClear;
    }
  });
}

test('canvas and chat default to Happy Wan Prime and list Wan 3.0 Prime immediately after Flash', () => {
  const order = ['happy-wan-prime', 'seedance-2-6', 'seedance-2-5', 'seedance-2', 'seedance-2-6-flash', 'wan-3-prime', 'veo-3-1',
    'kling-4', 'minimax-h3-max', 'flux-3', 'minimax-h3'];
  assert.equal(models.getDefaultVideoModel().id, order[0]);
  assert.equal(videoTools.getVideoGenerationSettings({}).model.id, order[0]);
  for (const menu of [models.VIDEO_MODELS, models.CHAT_VIDEO_MODELS]) {
    assert.deepEqual(menu.map(model => model.id), order);
  }
  for (const model of order) {
    assert.equal(chat.normalizeChatSettings('video', { ...defaults, model }).model, model);
    assert.equal(videoTools.getVideoGenerationSettings({ model }).model.id, model);
  }
});

test('new canvas video and reference nodes default to Happy Wan Prime without changing saved choices', () => {
  for (const type of ['videoGenNode', 'referenceVideoNode']) {
    const h = canvas([{ id: 'saved', type, position: { x: 0, y: 0 }, data: { model: 'wan-3-prime' } }]);
    h.wrapper.onContextMenu({ clientX: 500, clientY: 100, preventDefault() {} });
    h.render().picker.onAdd(type);
    const [saved, added] = h.state().nodes;
    assert.equal(saved.data.model, 'wan-3-prime');
    assert.equal(added.type, type);
    assert.equal(added.data.model, 'happy-wan-prime');
  }
});

test('Happy Wan Prime selects the correct endpoint for text, either frame or both frames at 4K', async () => {
  const model = 'happy-wan-prime';
  const options = videoTools.getVideoGenerationSettings({ model });
  assert.deepEqual(options.durations, Array.from({ length: 44 }, (_, i) => i + 2));
  assert.deepEqual(options.resolutions, ['480p', '720p', '1080p', '4k']);
  assert.equal(options.resolution, '1080p');
  assert.equal(options.duration, 5);
  const route = routeHarness();
  assert.equal((await route.post({ model, prompt: 'A scene', sourceType: 'canvas' })).status, 200);
  assert.deepEqual(route.submitted[0].input, { prompt: 'A scene', aspect_ratio: '16:9', duration: 5, resolution: '1080p', audio: true });
  for (const references of [[], ['first'], ['', 'last'], ['first', 'last']]) {
    const c = composer(model, { references, cost: 10, draftMode: true });
    const ratio = c.elements.find(el => el.props?.label === 'Aspect ratio');
    assert.equal(ratio.props.locked, !!references.length);
    if (references.length) assert.equal(ratio.props.value, references[0] ? 'From start frame' : 'From end frame');
    const generate = c.elements.find(el => el.type === 'button' && textContent(el).startsWith('Generate'));
    assert.equal(generate.props.disabled, false);
    generate.props.onClick();
    assert.deepEqual(c.states, [true]);
    const settings = { ...defaults, model, videoResolution: '4k', duration: 45, generateAudio: false, aspectRatio: '21:9' };
    const body = chat.buildChatGenerationRequest('video', settings, 'A scene', references, 'session');
    assert.equal((await route.post(body)).status, 200);
    const endpoint = `alibaba/happy-wan/prime/${references.length ? 'image' : 'text'}-to-video`;
    assert.equal(c.estimates[0].endpoint, endpoint);
    assert.equal(route.submitted.at(-1).endpoint, endpoint);
    assert.deepEqual(route.submitted.at(-1).input, {
      prompt: 'A scene', duration: 45, resolution: '4k', audio: false,
      ...(!references.length && { aspect_ratio: '21:9' }),
      ...(references[0] && { start_image_url: 'first' }),
      ...(references[1] && { end_image_url: 'last' }),
    });
    const history = route.rows.at(-1).parameters;
    assert.equal(history.generateAudio, false);
    assert.equal(history.aspectRatio, references.length ? 'adaptive' : '21:9');
  }
  const oldWan = composer('wan-3-prime', { references: ['', 'last'] });
  assert.ok(oldWan.elements.find(el => el.type === 'button' && textContent(el).startsWith('Generate')).props.disabled);
});

test('Happy Wan Prime chat enables HDR only at 4K and clears it when leaving that mode', async () => {
  const model = 'happy-wan-prime';
  const videoResolution = '4k';
  const toggle = c => c.elements.find(el => el.type === 'VideoHdrToggle')?.props;
  assert.equal(toggle(composer('seedance-2-6', { videoResolution })), undefined);
  assert.equal(toggle(composer(model)).available, false);
  const c = composer(model, { videoResolution });
  assert.equal(toggle(c).available, true);
  assert.equal(toggle(c).enabled, false);
  toggle(c).onChange(true);
  assert.equal(c.state.settings.hdr, true);
  const route = routeHarness();
  for (const references of [[], ['first'], ['', 'last'], ['first', 'last']]) {
    const enabled = composer(model, { videoResolution, hdr: true, references });
    assert.equal(enabled.estimates[0].hdr, true);
    const body = chat.buildChatGenerationRequest('video', enabled.state.settings, 'A scene', references, 'session');
    assert.equal((await route.post(body)).status, 200);
    assert.equal(route.submitted.at(-1).input.hdr, true);
    assert.equal(route.rows.at(-1).parameters.hdr, true);
  }
  const { useChatStore } = load('src/lib/stores/chatStore.ts');
  const { setMode, updateSettings } = useChatStore.getState();
  setMode('video');
  for (const patch of [{ videoResolution: '1080p' }, { model: 'seedance-2-6' }]) {
    updateSettings({ model, videoResolution, hdr: true });
    assert.equal(useChatStore.getState().settings.hdr, true);
    updateSettings(patch);
    updateSettings({ model, videoResolution });
    assert.equal(useChatStore.getState().settings.hdr, false);
  }
  updateSettings({ hdr: true });
  setMode('image');
  assert.equal(useChatStore.getState().settings.hdr, false);
});

test('invalid video HDR settings fail before queueing or writing history', async () => {
  const route = routeHarness();
  const base = { model: 'happy-wan-prime', sourceType: 'canvas', prompt: 'Orbit a vase', hdr: true };
  for (const mode of [{}, { generationMode: 'reference-to-video', referenceImageUrls: ['first'] }]) {
    for (const patch of [{}, { videoResolution: '1080p' }, { videoResolution: '4k', hdr: 'true' },
      { videoResolution: '4k', model: 'seedance-2-6' }]) {
      const response = await route.post({ ...base, ...mode, ...patch });
      assert.equal(response.status, 400);
      assert.match((await response.json()).error, /HDR/);
    }
  }
  assert.equal(route.submitted.length, 0);
  assert.equal(route.rows.length, 0);
});

test('Happy Wan Prime validates prompt, frames, audio and duration before submitting', async () => {
  const route = routeHarness();
  const valid = { model: 'happy-wan-prime', sourceType: 'canvas', prompt: 'Orbit a vase' };
  for (const changes of [{ duration: 1 }, { duration: 46 }, { duration: 2.5 }, { duration: '5' }, { prompt: '  ' },
    { prompt: 'x'.repeat(25001), endFrameUrl: 'last' }, { prompt: 12 }, { draft: true }, { aspectRatio: '2:1' },
    { videoResolution: '8k' }, { startFrameUrl: '' }, { endFrameUrl: 5 }, { generateAudio: 'false' }]) {
    assert.equal((await route.post({ ...valid, ...changes })).status, 400);
  }
  assert.equal(route.submitted.length, 0);
  assert.equal(route.rows.length, 0);
  assert.equal((await route.post({ ...valid, prompt: 'x'.repeat(25000) })).status, 200);
});

test('Seedance 2.0 and 2.5 keep US routing, Flash uses its own endpoints and Mini stays disabled', async () => {
  for (const [model, version] of [['seedance-2', '2.0'], ['seedance-2-5', '2.5']]) {
    const route = routeHarness();
    for (const image of [false, true]) {
      const body = chat.buildChatGenerationRequest('video', { ...defaults, model }, 'Original scene', image ? ['start.png'] : [], 'session');
      assert.equal((await route.post(body)).status, 200);
      assert.equal(route.submitted.at(-1).endpoint, `bytedance/seedance-${version}/us/${image ? 'image' : 'text'}-to-video`);
    }
  }
  const route = routeHarness();
  assert.equal((await route.post({ model: 'seedance-2-mini', prompt: 'Old tab still open' })).status, 400);
  assert.equal(route.submitted.length, 0);
  assert.equal(route.rows.length, 0);
  assert.equal(chat.normalizeChatSettings('video', { ...defaults, model: 'seedance-2-mini' }).model, 'happy-wan-prime');
});

for (const [model, path, resolutions, priceAt30s] of [
  ['seedance-2-6', 'bytedance/seedance-2.6', ['720p', '1080p', '4k'], 60.6528],
  ['seedance-2-6-flash', 'bytedance/seedance-2.6/flash', ['720p', '1080p'], 12.2472],
]) test(`${model} uses the start frame ratio, optional end frame and audio, with no 2.5 draft settings`, async () => {
  const videoResolution = resolutions.at(-1);
  const settings = { ...defaults, model, duration: 30, draftMode: true, aspectRatio: '9:16', videoResolution };
  const options = videoTools.getVideoGenerationSettings(settings);
  assert.deepEqual(options.durations, Array.from({ length: 27 }, (_, i) => i + 4));
  assert.deepEqual(options.resolutions, resolutions);
  const route = routeHarness();
  for (const references of [[], ['start.png', 'end.png']]) {
    const c = composer(model, { draftMode: true, references, cost: 12 });
    assert.equal(c.elements.some(el => el.type === 'DraftToggle'), false);
    assert.ok(c.elements.some(el => el.props?.['aria-label'] === 'Generate audio'));
    assert.equal(c.elements.find(el => el.props?.label === 'Aspect ratio').props.locked, !!references.length);
    c.elements.find(el => el.type === 'button' && textContent(el).startsWith('Generate')).props.onClick();
    assert.deepEqual(c.states, [true]);
    const body = chat.buildChatGenerationRequest('video', settings, 'A scene', references, 'session');
    assert.equal(body.draft, false);
    assert.equal((await route.post(body)).status, 200);
    const endpoint = `${path}/${references.length ? 'image' : 'text'}-to-video`;
    assert.equal(route.submitted.at(-1).endpoint, endpoint);
    assert.deepEqual(route.submitted.at(-1).input, {
      prompt: 'A scene', duration: '30', resolution: videoResolution, generate_audio: true,
      ...(references.length ? { image_url: 'start.png', end_image_url: 'end.png' } : { aspect_ratio: '9:16' }),
    });
    assert.equal(route.rows.at(-1).parameters.aspectRatio, references.length ? 'auto' : '9:16');
    const price = estimateFalCost(undefined, models.getFalPricingRule(endpoint),
      { endpoint, duration: 30, resolution: videoResolution, aspectRatio: '9:16' });
    assert.ok(Math.abs(price - priceAt30s) < 1e-6);
  }
});

test('Muse offers ordered edits, multiple formats and valid 16-pixel sizes in both generation surfaces', async () => {
  const model = 'muse-image-2-0';
  const config = models.IMAGE_MODELS.find(option => option.id === model);
  assert.equal(config.name, 'Muse Image 2.0');
  assert.equal(models.getImageReferenceLimit(model), 10);
  const tags = load('src/lib/promptTags.ts');
  assert.equal(tags.compilePromptForModel('Use @image3', [{ label: 'image3', portIndex: 2 }],
    ['first', '', 'third'], models.getPromptReferenceStyle(model)).prompt, 'Use @Image2');
  const route = routeHarness();
  const refs = Array.from({ length: 10 }, (_, i) => `image-${i}.png`);
  for (const references of [[], refs]) {
    const endpoint = references.length ? 'meta/muse-image-2/edit' : 'meta/muse-image-2';
    const c = composer(model, { mode: 'image', references, numGenerations: 3 });
    assert.ok(c.elements.find(el => el.type === 'ModelSelect').props.options.includes(config));
    assert.deepEqual(c.elements.find(el => el.props?.label === 'Output format').props.options, ['PNG', 'JPG', 'WebP']);
    assert.deepEqual(c.estimates[0], { endpoint, outputCount: 3 });
    assert.equal(estimateFalCost(undefined, models.getFalPricingRule(endpoint), c.estimates[0]), 0.03);
    for (const aspectRatio of config.supportedAspectRatios) for (const resolution of config.supportedResolutions) {
      const settings = { ...defaults, model, aspectRatio, resolution, outputFormat: 'webp' };
      const body = chat.buildChatGenerationRequest('image', settings, 'A poster', references, 'session');
      assert.equal((await route.post(body)).status, 200);
      const { width, height } = route.rows.at(-1);
      assert.equal(width % 16 + height % 16, 0);
      assert.ok(width * height >= 262144 && width * height <= 4608000);
      assert.equal(Math.max(width, height), resolution === '1K' ? 1024 : 2048);
      assert.equal(route.submitted.at(-1).endpoint, endpoint);
      assert.deepEqual(route.submitted.at(-1).input, { prompt: 'A poster', output_format: 'webp', image_size: { width, height },
        ...(references.length ? { image_urls: refs } : {}) });
    }
  }
  const excess = composer(model, { mode: 'image', references: [...refs, 'extra.png'] });
  assert.equal(excess.elements.find(el => el.type === 'button' && textContent(el).startsWith('Generate')).props.disabled, true);
  assert.equal((await route.post({ model, prompt: 'A poster', sourceType: 'canvas' })).status, 200);
  assert.equal(route.submitted.at(-1).input.output_format, 'png');
});

test('invalid Seedance 2.6, Flash and Muse settings never reach the paid queue', async () => {
  const invalidSeedance = [{ duration: 3 }, { duration: 31 }, { duration: 5.5 }, { draft: true }, { videoResolution: '480p' },
    { aspectRatio: '5:4' }, { endFrameUrl: 'end.png' }, { startFrameUrl: ' ' }, { generateAudio: 'false' }, { prompt: 42 }, { prompt: '' }];
  const route = routeHarness();
  for (const [model, invalid] of [
    ['seedance-2-6', invalidSeedance],
    ['seedance-2-6-flash', [...invalidSeedance, { videoResolution: '4k' }]],
    ['muse-image-2-0', [{ resolution: '4K' }, { aspectRatio: '8:1' }, { outputFormat: 'gif' }, { prompt: ' ' },
      { referenceImageUrls: Array(11).fill('ref.png') }, { referenceImageUrls: [''] }]],
  ]) for (const changes of invalid) {
    assert.equal((await route.post({ model, prompt: 'A scene', sourceType: 'canvas', ...changes })).status, 400);
  }
  assert.deepEqual(route.submitted, []);
  assert.deepEqual(route.rows, []);
});

test('chat completion sends the selected 4K resolution and shows 4K on the saved final', () => {
  const states = []; let cursor = 0;
  const requests = [], estimates = [];
  const draft = { id: 'draft', status: 'completed', created_at: new Date().toISOString(), parameters: {
    endpoint: 'bytedance/seedance-2.5/us/text-to-video', draft: true, draftId: 'saved-provider-id', duration: 5,
  } };
  const { ChatDraftActions } = load('src/components/chat/ChatDraftActions.tsx', {
    react: { useEffect() {}, useState(initial) {
      const i = cursor++;
      if (!(i in states)) states[i] = typeof initial === 'function' ? initial() : initial;
      return [states[i], value => { states[i] = value; }];
    } },
    '@/lib/useFalCostEstimate': { useFalCostEstimateValue: input => { estimates.push(input); return 7; } },
    '@/lib/useMediaMetadata': { useMediaMetadata: () => new Map() },
    '@/components/canvas/nodes/NodeSelect': { NodeSelect: 'NodeSelect' },
    '@/components/canvas/nodes/ExpensiveGenerationDialog': { ExpensiveGenerationDialog: 'ConfirmDialog' },
  });
  const props = { generation: draft, generations: {}, submitting: false,
    onComplete: (generation, resolution) => requests.push({ generation, resolution }), onView() {} };
  const render = () => { cursor = 0; return ChatDraftActions(props); };
  elements(render()).find(el => el.type === 'NodeSelect').props.onChange('4K');
  const tree = render();
  assert.match(textContent(tree), /Generate 4K/);
  assert.equal(estimates.at(-1).resolution, '4k');
  elements(tree).find(el => el.type === 'button').props.onClick();
  assert.deepEqual(requests, [{ generation: draft, resolution: '4k' }]);
  props.generation = { id: 'final', parameters: { sourceDraftGenerationId: draft.id, resolution: '4k' } };
  assert.match(textContent(render()), /4K Final/);
});
