import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import ts from 'typescript';
import { loadTypeScript } from './load-typescript.mjs';

const require = createRequire(import.meta.url);
const compiled = new Map();
function load(path, dependencies = {}, globals = {}) {
  if (!compiled.has(path)) {
    const source = readFileSync(new URL('../../src/' + path, import.meta.url), 'utf8');
    compiled.set(path, ts.transpileModule(source, { fileName: path, compilerOptions: {
      module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX,
    } }).outputText);
  }
  const mod = { exports: {} };
  new Function('require', 'module', 'exports', ...Object.keys(globals), compiled.get(path))(
    name => dependencies[name] ?? {}, mod, mod.exports, ...Object.values(globals));
  return mod.exports;
}
const character = load('lib/characterNodes.ts');
const models = loadTypeScript('src/lib/api/models.ts');
const handles = load('components/canvas/nodes/TypedHandle.tsx');
const media = load('components/canvas/mediaOutputs.ts', {
  './nodes/TypedHandle': handles, '@/lib/imageEdits': { resolveEditedImageUrl: (_, url) => url },
});
const promptTags = load('lib/promptTags.ts');
const references = load('components/canvas/referenceVideoInputs.ts', { './mediaOutputs': media, '@/lib/promptTags': promptTags });

// Run the actual canvas callbacks against the production store. Only the
// renderer, DOM events, camera and child components are replaced here.
function canvas(nodes, props = {}) {
  const { useFlowStore: store } = load('lib/stores/flowStore.ts', {
    zustand: require('zustand'), '@xyflow/react': require('@xyflow/react'),
  });
  const select = (selector = state => state) => selector(store.getState());
  const useFlowStore = Object.assign(select, store);
  store.getState().setNodes(nodes);
  const listeners = new Map();
  const dom = {
    addEventListener(name, fn) { listeners.set(name, fn); },
    removeEventListener(name) { listeners.delete(name); },
    requestAnimationFrame(fn) { fn(); return 1; }, cancelAnimationFrame() {},
  };
  const state = [];
  let index = 0;
  let focused;
  const jsx = (type, props) => ({ type, props });
  const hooks = {
    useState(initial) {
      const key = index++;
      if (!(key in state)) state[key] = typeof initial === 'function' ? initial() : initial;
      return [state[key], next => { state[key] = next; }];
    },
    useCallback: fn => fn, useRef: current => hooks.useState({ current })[0],
    useEffect: setup => setup(), useLayoutEffect: () => {},
  };
  const { FlowCanvas } = load('components/canvas/FlowCanvas.tsx', {
    react: hooks, 'react/jsx-runtime': { jsx, jsxs: jsx },
    '@xyflow/react': { ReactFlow: 'graph', BackgroundVariant: {}, useReactFlow: () => ({
      getNodesBounds: ([id]) => store.getState().nodes.find(n => n.id === id)?.bounds,
      fitView: config => { focused = config.nodes[0].id; }, screenToFlowPosition: point => point,
    }) },
    './nodes/NarrationNode': { NarrationNode: 'narrator' }, '@/lib/narrationNodes': load('lib/narrationNodes.ts'),
    './nodes/CreateCharacterNode': { CreateCharacterNode: 'trainer' }, './NodeToolbar': { NodeToolbar: 'picker' },
    '@/lib/stores/flowStore': { useFlowStore }, '@/lib/canvasHistory': load('lib/canvasHistory.ts'),
    '@/lib/stores/themeStore': { useThemeStore: () => 'dark' }, '@/lib/stores/mediaLodStore': { useMediaLodStore: () => () => {} },
    '@/lib/api/models': models,
    '@/lib/characterNodes': character, './mediaOutputs': media, './nodes/TypedHandle': handles,
    './referenceVideoInputs': references, '@/lib/promptTags': promptTags,
    '@/lib/imageEdits': { isImageEditorNode: () => false }, '@/lib/utils/pendingFiles': { setPendingFile() {} },
  }, { document: dom, window: dom, navigator: { platform: 'MacIntel' }, setTimeout: () => 0 });
  function render() {
    index = 0;
    const wrapper = FlowCanvas(props).props.children.props;
    const child = type => wrapper.children.find(element => element?.type === type)?.props;
    return { wrapper, graph: child('graph'), picker: child('picker') };
  }
  return {
    ...render(), render, state: store.getState, focus: () => focused,
    propagate: (sourceNodeId, prompt) => listeners.get('node:prompt-propagate')?.({ detail: { sourceNodeId, prompt } }),
    shortcut: id => listeners.get('node:add-create-character')?.({ detail: { targetNodeId: id } }),
    key: key => listeners.get('keydown')?.({ key, metaKey: true, target: { tagName: 'BODY' }, preventDefault() {} }),
  };
}

export { canvas, character, handles, load, media, references };
