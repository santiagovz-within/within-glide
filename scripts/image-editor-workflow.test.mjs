import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { test } from 'node:test';
import ts from 'typescript';

const require = createRequire(import.meta.url);
function load(file, deps, cache = new Map()) {
  file = path.resolve(file);
  if (cache.has(file)) return cache.get(file).exports;
  const loaded = { exports: {} }; cache.set(file, loaded);
  const { outputText } = ts.transpileModule(readFileSync(file, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true },
  });
  new Function('require', 'module', 'exports', outputText)(name => {
    if (name in deps) return deps[name];
    if (name.endsWith('.css')) return {};
    if (name.startsWith('@/') || name.startsWith('.')) {
      const base = name.startsWith('@/') ? `src/${name.slice(2)}` : path.resolve(path.dirname(file), name);
      return load(`${base}${existsSync(`${base}.ts`) ? '.ts' : '.tsx'}`, deps, cache);
    }
    return require(name);
  }, loaded, loaded.exports);
  return loaded.exports;
}

// Execute real component handlers and dependency-driven effects without a DOM renderer.
function hooks() {
  const slots = []; let cursor = 0, dirty = true, renderComponent, tree;
  const effects = [];
  const changed = (a, b) => !a || !b || a.length !== b.length || a.some((v, i) => !Object.is(v, b[i]));
  function effect(run, deps) {
    const index = cursor++, old = slots[index];
    if (old && !changed(old.deps, deps)) return;
    const slot = { deps }; slots[index] = slot;
    effects.push(() => { old?.cleanup?.(); slot.cleanup = run(); });
  }
  function memo(fn, deps) {
    const index = cursor++, old = slots[index];
    if (!old || changed(old.deps, deps)) slots[index] = { deps, value: fn() };
    return slots[index].value;
  }
  const react = {
    useState(initial) {
      const index = cursor++;
      if (!(index in slots)) slots[index] = { value: typeof initial === 'function' ? initial() : initial };
      const slot = slots[index];
      slot.set ??= value => { const next = typeof value === 'function' ? value(slot.value) : value;
        if (!Object.is(next, slot.value)) { slot.value = next; dirty = true; } };
      return [slot.value, slot.set];
    },
    useRef(initial) { const index = cursor++; return slots[index] ??= { current: initial }; },
    useCallback: (fn, deps) => memo(() => fn, deps), useMemo: memo, useEffect: effect, useLayoutEffect: effect,
  };
  return {
    react, mount(fn) { renderComponent = fn; }, update() { dirty = true; },
    async flush() {
      for (let pass = 0; pass < 40; pass++) {
        if (dirty) { dirty = false; cursor = 0; tree = renderComponent(); }
        effects.splice(0).forEach(run => run());
        await Promise.resolve();
      }
      assert.equal(dirty, false, 'Component should settle');
      return tree;
    },
    close() { slots.forEach(slot => slot?.cleanup?.()); },
    get tree() { return tree; },
  };
}
function elements(node) {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (!node || typeof node !== 'object') return [];
  return [node, ...elements(node.props?.children)];
}
function text(node) {
  if (Array.isArray(node)) return node.map(text).join('');
  return node && typeof node === 'object' ? text(node.props?.children) : typeof node === 'string' ? node : '';
}
function button(h, label) {
  const found = elements(h.tree).find(n => n.type === 'button' && (n.props['aria-label'] === label || text(n) === label));
  assert.ok(found, `Missing button: ${label}`); return found;
}
function deferred() { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; }
const original = { id: 'original', label: 'Original', imageUrl: 'https://images/original', colors: {}, prompt: '', createdAt: '' };
const edited = { ...original, id: 'v1', label: 'Edit 1', imageUrl: 'https://images/v1', baseVersionId: 'original' };
const cap = { id: 'cap', label: 'Cap', description: 'Bottle cap', color: '#ddd', crop: { x: 40, y: 10, width: 20, height: 15 }, point: { x: 50, y: 20 }, outline: '' };
const bottle = { ...cap, id: 'bottle', label: 'Bottle' };
const analysis = { width: 900, height: 600, objects: [cap, bottle] };
const previousDocument = globalThis.document, previousWindow = globalThis.window;
test.before(() => {
  globalThis.document = { body: { style: {} }, activeElement: null };
  globalThis.window = { Image: class {}, setTimeout };
});
test.after(() => { globalThis.document = previousDocument; globalThis.window = previousWindow; });
function preview(extra = {}) {
  const h = hooks();
  const { ImageEditorPreview } = load('src/components/canvas/image-editor/ImageEditorPreview.tsx', {
    react: h.react, 'react-dom': { createPortal: node => node }, '@xyflow/react': { ReactFlowProvider: 'FlowProvider' },
    'lucide-react': new Proxy({}, { get: (_, key) => String(key) }),
    './EditorImage': { EditorImage: 'EditorImage' }, './browserZoom': { blockImageEditorBrowserZoom: () => () => {} },
    './useEditorImageTilt': { useEditorImageTilt() {} },
    './useEditorImageReady': { useEditorImageReady: () => extra.imageState ?? { visible: true, ready: true, size: { width: 900, height: 600 } } },
    '../nodes/FalCostEstimate': { __esModule: true, default: 'Cost' }, '../nodes/PromptEditor': { PromptEditor: 'PromptEditor' },
    '@/lib/utils/imageProcessing': { processImageFile: async file => file },
    '@/lib/utils/download': { downloadFromUrl: extra.downloadFromUrl ?? (async () => {}) },
    './ImageEditorPreview.module.css': { __esModule: true, default: new Proxy({}, { get: (_, key) => String(key) }) },
  });
  const props = { asset: { id: 'asset', title: 'Image', model: 'Any', originalUrl: original.imageUrl, objects: [] },
    versions: [original], previewMode: false, onFavorite() {}, onClose() {}, onCreateVersion: async () => 'v1',
    onAnalyze: async () => analysis, ...extra };
  h.mount(() => ImageEditorPreview(props));
  return Object.assign(h, { props });
}

test('Layerize sits below Select, uses the selected version, and never triggers object analysis', async () => {
  let scans = 0;
  const scope = { assetId: 'asset' };
  const h = preview({ versions: [original, edited], layerizeScope: scope, onAnalyze: async () => { scans++; return analysis; } });
  try {
    await h.flush();
    const tools = elements(h.tree).find(n => n.type === 'nav');
    assert.deepEqual(elements(tools).filter(n => n.type === 'button').map(n => n.props['aria-label']),
      ['Paint mask', 'Select objects', 'Layerize image', 'Compare with original', 'Version history']);
    button(h, 'Layerize image').props.onClick(); await h.flush();
    let panel = elements(h.tree).find(n => n.type?.name === 'EditorLayerizePanel');
    assert.equal(panel.props.version.id, edited.id); assert.deepEqual(panel.props.scope, scope);
    panel.props.onVersion(original.id); await h.flush();
    panel = elements(h.tree).find(n => n.type?.name === 'EditorLayerizePanel');
    assert.equal(panel.props.version.id, original.id); assert.equal(scans, 0);
  } finally { h.close(); }
});

test('Layerize checks saved work on open, only submits on click, and recovers on reopen', async () => {
  const requests = [], previews = []; let saved = false;
  const layers = [0,1,2,3].map(i => ({ id:`layer-${i}`,name:i ? `Layer ${i}`:'Background',imageUrl:`https://images/layer-${i}` }));
  async function fetch(url, options) {
    requests.push({ url, options });
    if (options?.method === 'POST') { saved = true; return Response.json({ requestId: 'request', status: 'pending' }); }
    if (url.includes('/status/')) return Response.json({ status: 'completed', layers, imageUrl: 'https://images/composite' });
    return Response.json(saved ? { requestId: 'request', status: 'completed' } : null);
  }
  function panel() {
    const h = hooks();
    const { EditorLayerizePanel } = load('src/components/canvas/image-editor/EditorLayerizePanel.tsx', {
      react:h.react, '@/lib/budgetClient':{ budgetFetch:fetch },
      'lucide-react':new Proxy({}, { get:(_,key)=>String(key) }),
      './ImageEditorPreview.module.css':{ __esModule:true,default:new Proxy({}, { get:(_,key)=>String(key) }) },
    });
    const props = { scope:{assetId:'asset'},versions:[original,edited],version:edited,disabled:false,onVersion(){},onPreview:value=>previews.push(value) };
    h.mount(()=>EditorLayerizePanel(props)); return h;
  }
  const h = panel();
  try {
    await h.flush(); assert.equal(requests.length,1); assert.equal(requests[0].options.method,undefined);
    const generate = elements(h.tree).find(n=>n.type==='button'&&text(n).trim()==='Layerize');
    assert.equal(generate.props.disabled,false); await generate.props.onClick(); await h.flush();
    assert.equal(requests.filter(r=>r.options.method==='POST').length,1);
    assert.equal(JSON.parse(requests.find(r=>r.options.method==='POST').options.body).imageUrl,edited.imageUrl);
    const choose = elements(h.tree).find(n=>n.type==='button'&&text(n)==='Layer 1');
    choose.props.onClick(); await h.flush(); assert.deepEqual(previews.at(-1),{versionId:edited.id,url:'https://images/layer-1',label:'Layer 1'});
    assert.equal(elements(h.tree).some(n=>n.type==='button'&&text(n).trim()==='Saved'),true);
  } finally { h.close(); }
  const reopened = panel();
  try { await reopened.flush(); assert.equal(requests.filter(r=>r.options.method==='POST').length,1); button(reopened,'Download all'); }
  finally { reopened.close(); }
});

test('edited versions open with a cache-only lookup; scanning is explicit and cached versions remain selectable', async () => {
  const calls = []; let saved = null;
  const h = preview({ versions: [original, edited], onAnalyze: async (version, _signal, options) => {
    calls.push({ id: version.id, ...options }); if (!options.cacheOnly) saved = analysis; return saved;
  } });
  try {
    await h.flush();
    assert.equal(calls.length, 0, 'Opening Mask must not analyze the image');
    button(h, 'Select objects').props.onClick(); await h.flush();
    assert.deepEqual(calls, [{ id: 'v1', refresh: false, cacheOnly: true }]);
    button(h, 'Re-scan to edit more');
    assert.equal(elements(h.tree).some(n => n.props?.className === 'scanLine'), false);
    button(h, 'Version history').props.onClick(); await h.flush();
    button(h, 'Select objects').props.onClick(); await h.flush();
    assert.equal(calls.at(-1).cacheOnly, true);
    button(h, 'Re-scan to edit more').props.onClick(); await h.flush();
    assert.deepEqual(calls.at(-1), { id: 'v1', refresh: false, cacheOnly: false });
    button(h, 'Select Cap');
    button(h, 'Version history').props.onClick(); await h.flush();
    button(h, 'Select objects').props.onClick(); await h.flush();
    button(h, 'Select Cap'); assert.equal(calls.at(-1).cacheOnly, true);
    assert.equal(calls.filter(call => !call.cacheOnly).length, 1);
  } finally { h.close(); }
});

test('cache lookup failures retry without buying a scan, and late results cannot replace another version', async () => {
  const calls = [], late = deferred(); let fail = true;
  const h = preview({ versions: [original, edited], onAnalyze: async (version, _signal, options) => {
    calls.push({ id: version.id, ...options });
    if (fail) throw new Error('Storage unavailable');
    return version.id === 'v1' ? late.promise : analysis;
  } });
  try {
    await h.flush(); button(h, 'Select objects').props.onClick(); await h.flush();
    button(h, 'Try again').props.onClick(); await h.flush();
    assert.ok(calls.every(call => call.cacheOnly));
    fail = false; button(h, 'Try again').props.onClick(); await h.flush();
    button(h, 'Previous version').props.onClick(); await h.flush(); button(h, 'Select Cap');
    late.resolve({ ...analysis, objects: [{ ...cap, id: 'wrong', label: 'Wrong version' }] }); await h.flush();
    assert.equal(elements(h.tree).some(n => n.props?.['aria-label'] === 'Select Wrong version'), false);
    button(h, 'Select Cap');
  } finally { h.close(); }
});

test('browsing objects does no refinement; Generate uses the final object once and a completed edit stays unscanned', async () => {
  const calls = [], edits = [], completion = deferred();
  const h = preview({ onAnalyze: async (version, _signal, options) => {
    calls.push({ id: version.id, ...options }); return options.cacheOnly ? null : analysis;
  }, onCreateVersion: edit => { edits.push(edit); return completion.promise; } });
  try {
    await h.flush(); button(h, 'Select objects').props.onClick(); await h.flush();
    button(h, 'Select Cap').props.onClick(); await h.flush();
    assert.ok(elements(h.tree).some(n => n.type === 'PromptEditor'));
    assert.equal(edits.length, 0); assert.equal(calls.length, 1);
    button(h, 'Back to objects').props.onClick(); await h.flush();
    button(h, 'Select Bottle').props.onClick(); await h.flush();
    elements(h.tree).find(n => n.type === 'PromptEditor').props.onChange({ prompt: 'Make it red', tags: [] }); await h.flush();
    const generate = button(h, 'Generate edit'); assert.equal(generate.props.disabled, false);
    generate.props.onClick(); generate.props.onClick(); await h.flush();
    assert.equal(edits.length, 1); assert.equal(edits[0].object.id, bottle.id);
    // Media job updates recreate the host's analysis callback as generation progresses.
    const analyze = h.props.onAnalyze;
    h.props.onAnalyze = (...args) => analyze(...args);
    h.props.editPhase = 'refining'; h.update(); await h.flush();
    assert.equal(elements(h.tree).find(n => n.type === 'PromptEditor')?.props.value, 'Make it red');
    assert.equal(button(h, 'Back to objects').props.disabled, true);
    await new Promise(resolve => setTimeout(resolve, 270)); await h.flush();
    assert.ok(elements(h.tree).some(n => n.props?.className === 'refiningSelection'));
    assert.equal(elements(h.tree).some(n => n.props?.className === 'scanLine'), false);
    h.props.pending = true;
    h.props.onAnalyze = (...args) => analyze(...args);
    h.props.editPhase = 'generating'; h.update(); await h.flush();
    const composer = elements(h.tree).find(n => n.type === 'PromptEditor');
    assert.equal(composer?.props.value, 'Make it red');
    assert.equal(composer.props.disabled, true);
    assert.equal(calls.length, 1, 'Job updates must not restart object analysis');
    assert.ok(elements(h.tree).some(n => n.props?.className === 'scanLine'));
    h.props.versions = [original, edited]; h.props.pending = false;
    h.props.onAnalyze = (...args) => analyze(...args);
    h.update(); completion.resolve('v1'); await h.flush();
    assert.equal(elements(h.tree).some(n => n.type === 'PromptEditor'), false);
    button(h, 'Re-scan to edit more');
    assert.deepEqual(calls.at(-1), { id: 'v1', refresh: false, cacheOnly: true });
    assert.equal(calls.filter(call => !call.cacheOnly).length, 1);
  } finally { h.close(); }
});

test('a generation failure leaves the prompt and selection ready to retry without reanalysis', async () => {
  let scans = 0, attempts = 0;
  const h = preview({ onAnalyze: async () => { scans++; return analysis; },
    onCreateVersion: async () => { attempts++; throw new Error('Provider unavailable'); } });
  try {
    await h.flush(); button(h, 'Select objects').props.onClick(); await h.flush();
    button(h, 'Select Cap').props.onClick(); await h.flush();
    elements(h.tree).find(n => n.type === 'PromptEditor').props.onChange({ prompt: 'Make it red', tags: [] }); await h.flush();
    button(h, 'Generate edit').props.onClick(); await h.flush();
    assert.equal(elements(h.tree).find(n => n.type === 'PromptEditor').props.value, 'Make it red');
    assert.equal(button(h, 'Generate edit').props.disabled, false);
    button(h, 'Generate edit').props.onClick(); await h.flush();
    assert.equal(attempts, 2); assert.equal(scans, 1);
  } finally { h.close(); }
});

function host(overrides = {}) {
  const h = hooks(), events = [];
  const state = { currentFlow: { id: 'flow' }, nodes: [{ id: 'node', data: {} }] };
  const store = selector => selector(state); store.getState = () => state;
  const { ImageEditor } = load('src/components/canvas/image-editor/ImageEditor.tsx', {
    react: h.react, '@/lib/stores/flowStore': { useFlowStore: store },
    '@/lib/utils/mediaUtils': { canonicalizeGcsUrl: url => url, resolveGcsRefs: async () => new Map(), resolveMediaUrl: async url => url },
    '@/lib/utils/uploadImage': { uploadImageRefToStorage: async file => { events.push(`upload:${file.name}`); return `https://refs/${file.name}`; } },
    '@/lib/budgetClient': { budgetFetch: async (url, options) => {
      const body = JSON.parse(options.body); events.push({ url, body });
      return Response.json(url.endsWith('analyze') ? null : { selectionToken: 'cached-token', maskUrl: 'https://mask', width: 900, height: 600 });
    } },
    '@/lib/imageEditTracker': { useImageEditJobs: () => ({ pending: false }),
      submitImageEdit: async edit => { events.push({ edit }); return { id: 'v1' }; }, ...overrides.tracker },
    './ImageEditorPreview': { ImageEditorPreview: 'Preview' }, ...overrides.deps,
  });
  h.mount(() => ImageEditor({ nodeId: 'node', originalImageUrl: original.imageUrl, model: 'Any', onClose() {} }));
  return Object.assign(h, { events, state });
}
const request = { baseVersionId: 'original', prompt: 'Make the cap red', objectId: 'cap', object: cap, color: '#f00' };

test('live host validates/uploads first, then refines, then generates; retries reuse the successful mask', async () => {
  const generation = deferred(); let attempts = 0;
  const h = host({ tracker: { submitImageEdit: async edit => {
    h.events.push({ edit }); attempts++; if (attempts === 1) return generation.promise; return { id: 'v1' };
  } } });
  try {
    await h.flush(); assert.equal(h.events.length, 0); assert.equal(h.tree.props.onSelectObject, undefined);
    const pending = h.tree.props.onCreateVersion({ ...request, referenceFiles: [{ name: 'ref.png' }] });
    const rejected = assert.rejects(pending, /Provider unavailable/);
    await h.flush();
    assert.equal(h.events[0], 'upload:ref.png');
    assert.equal(h.events[1].url, '/api/image-editor/segment');
    assert.equal(h.events[1].body.object.id, 'cap');
    assert.equal(h.events[2].edit.selectionToken, 'cached-token');
    assert.equal(h.tree.props.editPhase, 'generating');
    generation.reject(new Error('Provider unavailable')); await rejected; await h.flush();
    assert.equal(h.tree.props.editPhase, undefined);
    assert.equal(await h.tree.props.onCreateVersion(request), 'v1');
    assert.equal(h.events.filter(event => event.url?.endsWith('/segment')).length, 1);
    assert.equal(attempts, 2);
  } finally { h.close(); }
});

test('invalid prompts, missing references and failed uploads never purchase a mask', async () => {
  const h = host();
  try {
    await h.flush();
    for (const change of [{ prompt: 'x' }, { prompt: 'x'.repeat(49_001) }, { prompt: 'Use @image1' }, { referenceFiles: Array(14).fill({ name: 'ref.png' }) }]) {
      await assert.rejects(h.tree.props.onCreateVersion({ ...request, ...change }));
    }
    assert.equal(h.events.length, 0);
  } finally { h.close(); }
  const failed = host({ deps: { '@/lib/utils/uploadImage': { uploadImageRefToStorage: async () => { throw new Error('Upload failed'); } } } });
  try {
    await failed.flush();
    await assert.rejects(failed.tree.props.onCreateVersion({ ...request, referenceFiles: [{ name: 'ref.png' }] }), /Upload failed/);
    assert.equal(failed.events.length, 0);
  } finally { failed.close(); }
});

test('Mask opens first without analysis; painted drafts support undo/redo and stay isolated by version', async () => {
  const edits = []; let scans = 0;
  const h = preview({ onAnalyze: async () => { scans++; return analysis; }, onCreateVersion: async edit => { edits.push(edit); throw new Error('Retry'); } });
  const brushState = () => elements(h.tree).find(n => n.type?.name === 'BrushMaskControls').props.brush;
  const strokes = [{ tool: 'brush', size: .1, points: [{ x: .5, y: .5 }] }];
  try {
    await h.flush();
    assert.equal(button(h, 'Paint mask').props['aria-pressed'], true);
    assert.equal(scans, 0);
    elements(h.tree).find(n => n.type === 'PromptEditor').props.onChange({ prompt: 'Make the area red', tags: [] }); await h.flush();
    assert.equal(button(h, 'Generate edit').props.disabled, true);
    brushState().change(strokes, true); await h.flush();
    assert.equal(button(h, 'Generate edit').props.disabled, false);
    brushState().undo(); await h.flush(); assert.equal(brushState().hasPaint, false);
    brushState().redo(); await h.flush(); assert.deepEqual(brushState().drawing.strokes, strokes);
    button(h, 'Generate edit').props.onClick(); await h.flush();
    assert.equal(edits.length, 1); assert.equal(edits[0].object, undefined); assert.deepEqual(edits[0].drawing.strokes, strokes);
    assert.deepEqual(brushState().drawing.strokes, strokes, 'Failed generation preserves the mask for retry');
    h.props.versions = [original, edited]; h.update(); await h.flush();
    button(h, 'Next version').props.onClick(); await h.flush(); assert.equal(brushState().hasPaint, false);
    button(h, 'Previous version').props.onClick(); await h.flush(); assert.deepEqual(brushState().drawing.strokes, strokes);
    assert.equal(scans, 0);
    button(h, 'Select objects').props.onClick(); await h.flush(); assert.equal(scans, 1);
  } finally { h.close(); }
});

test('Select waits for the displayed image to finish loading and fading before scanning', async () => {
  let scans = 0;
  const imageState = { visible: false, ready: false };
  const h = preview({ imageState, onAnalyze: async () => { scans++; return analysis; } });
  try {
    await h.flush(); button(h, 'Select objects').props.onClick(); await h.flush();
    assert.equal(scans, 0);
    imageState.visible = true; h.update(); await h.flush(); assert.equal(scans, 0);
    imageState.ready = true; h.update(); await h.flush(); assert.equal(scans, 1);
  } finally { h.close(); }
});

test('painted Generate submits the drawing directly and never calls segmentation', async () => {
  const h = host();
  const drawing = { width: 900, height: 600, strokes: [{ tool: 'brush', size: .1, points: [{ x: .5, y: .5 }] }] };
  try {
    await h.flush();
    await h.tree.props.onCreateVersion({ baseVersionId: 'original', prompt: 'Make it red', drawing, color: '#f00' });
    assert.equal(h.events.length, 1); assert.deepEqual(h.events[0].edit.drawing, drawing);
    assert.equal(h.events[0].edit.selectionToken, undefined);
  } finally { h.close(); }
});

test('image decoding completes before reveal, and a late previous image cannot replace the selected version', async () => {
  const h = hooks(), images = [], previous = globalThis.window.Image;
  const decoding = deferred(); let version = 'original', url = original.imageUrl;
  globalThis.window.Image = class { naturalWidth = 900; naturalHeight = 600; constructor() { images.push(this); } decode() { return decoding.promise; } };
  const { useEditorImageReady } = load('src/components/canvas/image-editor/useEditorImageReady.ts', { react: h.react });
  h.mount(() => useEditorImageReady(version, url));
  try {
    await h.flush(); assert.equal(h.tree.visible, false);
    const loading = images[0].onload(); await h.flush(); assert.equal(h.tree.visible, false);
    decoding.resolve(); await loading; await h.flush(); assert.equal(h.tree.visible, true); assert.equal(h.tree.ready, false);
    await new Promise(resolve => setTimeout(resolve, 335)); await h.flush(); assert.equal(h.tree.ready, true);
    version = 'v1'; url = edited.imageUrl; h.update(); await h.flush(); assert.equal(h.tree.visible, false);
    images[1].onerror(); await h.flush(); assert.match(h.tree.error, /Could not load/); assert.equal(h.tree.ready, false);
  } finally { h.close(); globalThis.window.Image = previous; }
});


test('editor downloads the viewed version and visible layer, independent of the favorite', async () => {
  const downloads = [];
  const h = preview({ versions: [original, edited], favoriteId: original.id,
    downloadFromUrl: async (...args) => { downloads.push(args); } });
  try {
    await h.flush(); button(h, 'Download current image').props.onClick(); await h.flush();
    assert.equal(downloads.at(-1)[0], original.imageUrl);
    button(h, 'Next version').props.onClick(); await h.flush();
    button(h, 'Download current image').props.onClick(); await h.flush();
    assert.equal(downloads.at(-1)[0], edited.imageUrl);
    button(h, 'Layerize image').props.onClick(); await h.flush();
    elements(h.tree).find(n => n.type?.name === 'EditorLayerizePanel').props.onPreview({ versionId: edited.id, url: 'https://images/layer', label: 'Bottle' });
    await h.flush(); button(h, 'Download current image').props.onClick(); await h.flush();
    assert.equal(downloads.at(-1)[0], 'https://images/layer');
  } finally { h.close(); }
});

test('editor prevents duplicate downloads and shows failures without leaving the editor', async () => {
  const task = deferred(); let calls = 0;
  const h = preview({ downloadFromUrl: () => { calls++; return task.promise; } });
  try {
    await h.flush(); const download = button(h, 'Download current image');
    download.props.onClick(); download.props.onClick(); await h.flush();
    assert.equal(calls, 1); assert.equal(button(h, 'Download current image').props.disabled, true);
    task.reject(new Error('Unavailable')); await h.flush();
    assert.equal(button(h, 'Download current image').props.disabled, false);
    assert.match(text(h.tree), /Could not download this image/);
  } finally { h.close(); }
});
