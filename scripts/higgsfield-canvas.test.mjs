import assert from 'node:assert/strict';
import { test } from 'node:test';
import { canvas, character, handles, references } from './helpers/canvas-harness.mjs';

const image = id => ({ id, type: 'mediaInputNode', selected: true, position: { x: 0, y: 0 },
  data: { imageUrl: id + '.png', mediaType: 'image' } });
const connect = (source, target = 'trainer', sourceHandle = 'image') =>
  ({ source, sourceHandle, target, targetHandle: 'reference_images' });

test('character shortcut positions a new draft beside its Soul node, avoids overlaps and refocuses unfinished work', () => {
  const soul = { ...image('soul'), type: 'imageGenNode', data: { model: 'higgsfield-soul-2' },
    bounds: { x: 50, y: 100, width: 320, height: 400 } };
  const other = { ...image('existing'), bounds: { x: 450, y: 100, width: 300, height: 320 } };
  const h = canvas([soul, other]);
  assert.equal(h.graph.nodeTypes.createCharacterNode, 'trainer');
  h.shortcut('soul');
  const trainer = h.state().nodes.at(-1);
  assert.equal(trainer.type, 'createCharacterNode');
  assert.ok(trainer.position.x > 370 && trainer.position.y > 420);
  assert.deepEqual(trainer.data, { name: '', photoUrls: [], status: 'idle', targetNodeId: 'soul' });
  assert.equal(h.focus(), trainer.id);
  h.shortcut('soul');
  assert.equal(h.state().nodes.length, 3);
  for (const props of [{ readOnly: true }, { isTestUser: true }]) {
    const restricted = canvas([soul], props);
    restricted.shortcut('soul');
    assert.equal(restricted.state().nodes.length, 1);
    if (props.readOnly) {
      assert.equal(restricted.wrapper.onContextMenu, undefined);
      assert.equal(restricted.wrapper.onDrop, undefined);
      assert.equal(restricted.graph.onConnect, undefined);
    }
  }
});

test('single and bulk connections enforce image type, duplicates and the 20-photo cap including inline uploads', () => {
  const target = { id: 'trainer', type: 'createCharacterNode', data: character.characterDraft({ photoUrls: Array(18).fill('local') }) };
  const video = { ...image('clip'), data: { mediaType: 'video' } };
  const h = canvas([image('one'), image('two'), video, image('three'), target]);
  assert.equal(handles.PORT_TYPE_MAP['createCharacterNode:reference_images:target'], 'image');
  assert.equal(h.graph.isValidConnection(connect('clip', 'trainer', 'video')), false);
  assert.equal(h.graph.isValidConnection(connect('one')), true);
  h.graph.onConnect(connect('one'));
  assert.equal(h.graph.isValidConnection(connect('one')), false);
  h.graph.onConnectStart(null, { nodeId: 'two', handleId: 'image', handleType: 'source' });
  h.graph.onConnect(connect('two'));
  assert.deepEqual(h.state().edges.map(e => e.source), ['one', 'two']);
  assert.equal(h.graph.isValidConnection(connect('three')), false);
});

test('dragging a selection to empty space connects the selected photos to the new character card', () => {
  const h = canvas([image('first'), image('second')]);
  h.graph.onConnectStart(null, { nodeId: 'second', handleId: 'image', handleType: 'source' });
  h.graph.onConnectEnd({ clientX: 20, clientY: 60 }, { isValid: false });
  h.render().picker.onAdd('createCharacterNode');
  const { nodes, edges } = h.state();
  const trainer = nodes.at(-1);
  assert.equal(trainer.type, 'createCharacterNode');
  assert.equal(trainer.data.status, 'idle');
  assert.deepEqual(references.getReferenceVideoInputs(trainer.id, nodes, edges).images.map(r => r.url), ['second.png', 'first.png']);
});

test('local paste keeps editable photos and connections but drops training, result and original target IDs', () => {
  const data = { name: 'Draft', photoUrls: ['local.jpg'], status: 'completed', trainingId: 'job', trainingPhotos: ['past.jpg'],
    startedAt: 'time', targetNodeId: 'original', soulId: 'soul', previewUrl: 'preview', errorMessage: 'old' };
  const h = canvas([{ ...image('source'), selected: false }, { ...image('trainer'), type: 'createCharacterNode', data }]);
  h.graph.onConnect(connect('source'));
  h.key('c');
  h.key('v');
  const { nodes, edges } = h.state();
  const copy = nodes.at(-1);
  assert.deepEqual(copy.data, { name: 'Draft', photoUrls: ['local.jpg'], status: 'idle' });
  assert.notEqual(copy.data.photoUrls, data.photoUrls);
  assert.equal(edges.at(-1).target, copy.id);
  assert.equal(edges.at(-1).source, 'source');
  assert.equal(nodes[1].data.trainingId, 'job');
});

test('a character drop clears the canvas overlay and a full card never creates stray media nodes', () => {
  const h = canvas([{ id: 'trainer', type: 'createCharacterNode', data: character.characterDraft() }]);
  const drag = overCard => ({
    target: { closest: selector => overCard && selector === '.react-flow__node-createCharacterNode' ? {} : null },
    dataTransfer: { items: [{ kind: 'file', type: 'image/jpeg' }], files: [new File(['photo'], 'photo.jpg', { type: 'image/jpeg' })] },
    clientX: 30, clientY: 80, preventDefault() { this.defaultPrevented = true; },
  });
  const overlay = () => !!h.render().wrapper.children[0];
  const empty = drag(false);
  const card = drag(true);
  h.wrapper.onDragOverCapture(empty);
  assert.equal(overlay(), true);
  h.wrapper.onDragOverCapture(card);
  assert.equal(overlay(), false);
  h.wrapper.onDragOverCapture(empty);
  assert.equal(overlay(), true);
  // An enabled react-dropzone stops propagation before the bubble phase.
  h.wrapper.onDropCapture(card);
  assert.equal(overlay(), false);
  assert.equal(h.state().nodes.length, 1);
  // A disabled or full card lets the drop bubble to the outer canvas.
  h.wrapper.onDrop(card);
  assert.equal(h.state().nodes.length, 1);
  h.wrapper.onDropCapture(empty);
  h.wrapper.onDrop(empty);
  assert.equal(h.state().nodes.length, 2);
  assert.equal(h.state().nodes[1].type, 'mediaInputNode');
  URL.revokeObjectURL(h.state().nodes[1].data.uploadPreviewUrl);
});
