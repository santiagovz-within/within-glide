import assert from 'node:assert/strict';
import { test } from 'node:test';
import { canvas, handles, load, media } from './helpers/canvas-harness.mjs';

const { resetNarrations } = load('lib/narrationNodes.ts');
const prompt = { id: 'text', type: 'promptNode', position: { x: 0, y: 0 }, data: { prompt: 'One.\n\nTwo.' } };
const settings = { voice: 'Alice', model: 'elevenlabs-eleven-v3' };
const narration = {
  defaults: settings,
  paragraphs: [{ id: 'original', text: 'One.', settings, locked: true, selectedId: 'take',
    takes: [{ id: 'take', url: 'one.mp3' }], pending: { id: 'job' }, error: 'old failure' }],
  track: { id: 'track', url: 'combined.wav', generationIds: ['take'] },
};
const node = { id: 'narrator', type: 'narrationNode', position: { x: 0, y: 0 }, selected: true,
  data: { narration, generatedAudios: ['combined.wav'], status: 'completed', label: 'Voiceover' } };

test('dragging text into a new Narration node keeps it in sync until disconnected', () => {
  const h = canvas([prompt]);
  assert.equal(h.graph.nodeTypes.narrationNode, 'narrator');
  h.graph.onConnectStart(null, { nodeId: prompt.id, handleId: 'prompt', handleType: 'source' });
  h.graph.onConnectEnd({ clientX: 60, clientY: 40 }, { isValid: false });
  h.render().picker.onAdd('narrationNode');
  const target = () => h.state().nodes.at(-1);
  assert.equal(target().type, 'narrationNode');
  assert.equal(target().data.status, 'idle');
  assert.equal(target().data.prompt, prompt.data.prompt);
  assert.equal(target().data.promptConnected, true);
  h.render();
  h.propagate(prompt.id, 'New script');
  assert.equal(target().data.prompt, 'New script');
  h.render().graph.onEdgesChange([{ type: 'remove', id: h.state().edges[0].id }]);
  h.render();
  h.propagate(prompt.id, 'Unrelated edit');
  assert.equal(target().data.promptConnected, false);
  assert.equal(target().data.prompt, 'New script');
});

test('the gallery accepts narration audio, with no output for individual takes', () => {
  const draft = { ...node, data: { narration: { ...narration, track: undefined } } };
  const h = canvas([draft, { id: 'image', type: 'imageInputNode', data: {} }]);
  assert.equal(handles.PORT_TYPE_MAP['narrationNode:prompt:target'], 'text');
  assert.equal(media.getSourceMediaType(draft, 'audio'), 'audio');
  assert.equal(media.getActiveMediaSourceHandle(draft, 'audio', [draft], []), 'audio');
  assert.deepEqual(media.getNodeMediaUrls(draft, 'audio'), []);
  assert.deepEqual(media.getNodeMediaUrls(node, 'audio'), ['combined.wav']);
  assert.deepEqual(media.getNodeMediaUrls({ ...node, type: 'musicGenNode', data: { generatedAudios: ['a', 'b'] } }, 'audio'), ['a', 'b']);
  assert.equal(h.graph.isValidConnection({ source: 'image', sourceHandle: 'image', target: node.id, targetHandle: 'prompt' }), false);
  h.graph.onConnectStart(null, { nodeId: node.id, handleId: 'audio', handleType: 'source' });
  h.graph.onConnectEnd({ clientX: 120, clientY: 80 }, { isValid: false });
  h.render().picker.onAdd('galleryOutputNode');
  const { nodes, edges } = h.state();
  assert.equal(edges[0].sourceHandle, 'audio');
  assert.equal(edges[0].target, nodes.at(-1).id);
  assert.equal(edges[0].targetHandle, 'input');
  assert.equal(h.render().graph.isValidConnection(edges[0]), true);
});

test('local paste and template forks keep scripts and voice settings without reusing takes, jobs or tracks', () => {
  const h = canvas([prompt, node]);
  h.graph.onConnect({ source: prompt.id, sourceHandle: 'prompt', target: node.id, targetHandle: 'prompt' });
  h.key('c');
  h.key('v');
  const copy = h.state().nodes.at(-1);
  assert.equal(h.state().edges.at(-1).target, copy.id);
  assert.equal(copy.data.prompt, prompt.data.prompt);
  assert.equal(copy.data.promptConnected, true);
  const flow = { nodes: [prompt, node], edges: [] };
  const fork = resetNarrations(flow).nodes.at(-1);
  const preview = resetNarrations(flow, true).nodes.at(-1);
  for (const { data } of [copy, fork, preview]) {
    assert.equal(data.label, 'Voiceover');
    assert.deepEqual(data.narration.defaults, settings);
    assert.notEqual(data.narration.defaults, settings);
    const [paragraph] = data.narration.paragraphs;
    assert.notEqual(paragraph.id, 'original');
    assert.deepEqual(paragraph, { id: paragraph.id, text: 'One.', settings, locked: false, takes: [] });
    assert.equal(data.narration.track, undefined);
  }
  assert.equal(copy.data.generatedAudios, undefined);
  assert.equal(fork.data.generatedAudios, undefined);
  assert.deepEqual(preview.data.generatedAudios, ['combined.wav']);
  const cached = { ...node, data: { ...node.data, prompt: 'Previous input' } };
  const disconnected = { nodes: [cached], edges: [] };
  assert.equal(resetNarrations(disconnected, true).nodes[0].data.prompt, undefined);
  const linked = resetNarrations({ nodes: [prompt, cached], edges: [{ source: prompt.id, target: node.id, targetHandle: 'prompt' }] });
  assert.equal(linked.nodes[1].data.prompt, cached.data.prompt);
  assert.equal(linked.nodes[1].data.promptConnected, true);
  assert.equal(narration.paragraphs[0].pending.id, 'job');
  assert.equal(narration.track.id, 'track');
});

test('the card protects locked text, verifies saved job IDs and publishes only the current flow’s assembled track', async () => {
  const api = load('lib/api/narration.ts');
  const domain = load('lib/narration.ts', { './api/narration': api });
  const script = domain.setScriptText(domain.newScript(), 'One.\n\nTwo.');
  const state = {
    currentFlow: { id: 'flow', title: 'Test', flow_data: { nodes: [] } }, nodes: [node], edges: [],
    updateNodeData(id, patch) { writes.push({ id, patch }); },
    consumeGcsOnlyEligibility() { consumed++; },
  };
  const writes = [];
  let consumed = 0;
  let allowSave = false;
  const save = async () => { if (allowSave) state.currentFlow.flow_data.nodes = structuredClone(state.nodes); };
  let options;
  let readOnly = false;
  const jsx = (type, props) => ({ type, props });
  const { NarrationNode } = load('components/canvas/nodes/NarrationNode.tsx', {
    react: { useRef: current => ({ current }), useState: value => [value, () => {}], useCallback: f => f, useLayoutEffect() {}, useContext: () => save },
    'react/jsx-runtime': { jsx, jsxs: jsx },
    '@xyflow/react': { Position: { Left: 'left', Right: 'right' } },
    '@/lib/narration': domain,
    '@/lib/stores/flowStore': { useFlowStore: Object.assign(select => select(state), { getState: () => state }) },
    '@/lib/useNarration': { useNarration: config => {
      options = config;
      return { script, text: domain.scriptText(script), stats: domain.narrationStats(script), busy: false, error: '' };
    } },
    '../CanvasGenerationPreview': { useCanvasReadOnly: () => readOnly },
    './TypedHandle': handles, './ImageGenerationGlass.module.css': { default: {} }, '@/lib/utils/cn': { cn: () => '' },
  });
  function render() {
    const card = NarrationNode({ id: node.id, data: { narration: script, prompt: 'Live text' } }).props;
    const field = card.children.find(item => item?.type === 'div').props.children.find(item => item?.type === 'textarea');
    return { card, field: field.props };
  }
  assert.equal(render().field.readOnly, false);
  assert.equal(options.connectedText, undefined);
  assert.deepEqual(options.source, { sourceType: 'canvas', sourceId: 'flow', nodeId: node.id });
  await assert.rejects(options.beforeGenerate(narration), /Could not save/);
  assert.equal(consumed, 0);
  allowSave = true;
  await options.beforeGenerate(narration);
  assert.equal(consumed, 1);
  state.edges = [{ id: 'edge', target: node.id, targetHandle: 'prompt' }];
  assert.equal(render().field.readOnly, true);
  assert.equal(options.connectedText, 'Live text');
  state.edges = [];
  script.paragraphs[0].locked = true;
  assert.equal(render().field.readOnly, true);
  options.onChange(narration);
  assert.deepEqual(writes[0].patch.generatedAudios, ['combined.wav']);
  options.onChange(script);
  assert.deepEqual(writes[1].patch.generatedAudios, []);
  state.currentFlow = { id: 'other' };
  options.onChange(narration);
  readOnly = true;
  assert.equal(render().card.footer, false);
  assert.equal(options.source.sourceId, '');
  options.onChange(narration);
  assert.equal(writes.length, 2);
});
