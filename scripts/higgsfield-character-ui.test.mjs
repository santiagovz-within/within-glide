import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import ts from 'typescript';

const require = createRequire(import.meta.url);
const { outputText } = ts.transpileModule(readFileSync(new URL('../src/components/canvas/nodes/CreateCharacterNode.tsx', import.meta.url), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
});

const photos = Array.from({ length: 20 }, (_, i) => 'gcs:owner/photo-' + i + '.jpg');
function elements(tree) {
  if (Array.isArray(tree)) return tree.flatMap(elements);
  if (!tree?.props) return [];
  return [tree, ...elements(tree.props.children), ...elements(tree.props.footer)];
}
function text(tree) {
  if (typeof tree === 'string' || typeof tree === 'number') return String(tree);
  if (Array.isArray(tree)) return tree.map(text).join('');
  return tree?.props ? text(tree.props.children) : '';
}

function form(overrides = {}) {
  const jobs = [], uploads = [], state = [], checks = [];
  const data = { name: 'Ari', status: 'idle', photoUrls: photos.slice(0, 5), ...overrides.data };
  const props = {
    updateData: patch => Object.assign(data, patch),
    training: { train: urls => jobs.push(urls), reset: () => { data.status = 'idle'; } },
    references: [], readOnly: false, gcsOnly: false, ...overrides, data,
  };
  let index, drop, tree;
  const mocks = {
    react: {
      useState(initial) {
        const i = index++;
        if (!(i in state)) state[i] = initial;
        return [state[i], value => { state[i] = value; }];
      },
      useRef(initial) { return state[index++] ??= { current: initial }; },
      useEffect() {},
    },
    'react-dropzone': { useDropzone(options) {
      drop = options;
      return { getRootProps: attrs => attrs, getInputProps: () => ({}) };
    } },
    '@xyflow/react': { Position: { Left: 'left' } },
    'next/image': { default: 'Image' },
    '@/lib/useHiggsfieldOptions': { useHiggsfieldOptions(enabled, model) {
      checks.push({ enabled, model });
      return { connected: enabled && (overrides.connected ?? true), loading: false };
    } },
    '@/lib/utils/constants': { ACCEPTED_IMAGE_TYPES: { 'image/jpeg': ['.jpg'] } },
    '@/lib/characterNodes': { MAX_CHARACTER_PHOTOS: 20 },
    '@/lib/utils/uploadImage': { uploadImageToStorage: async file => {
      uploads.push(file.name);
      if (file.name === 'bad.jpg') throw new Error('Upload failed');
      return 'gcs:owner/' + file.name;
    } },
    '@/lib/utils/mediaUtils': { canonicalizeGcsUrl: value => value },
    '@/lib/utils/cn': { cn: () => '' },
    './HiggsfieldCredits': { HiggsfieldCredits: 'credits' },
    './NodeWrapper': { NodeWrapper: 'node' },
    './TypedHandle': { PORT_COLORS: { image: '#a855f7' }, TypedHandle: 'handle' },
    '../referenceVideoInputs': { REFERENCE_IMAGE_HANDLE: 'reference_images' },
    './DisconnectInputButton': { DisconnectInputButton: 'disconnect' },
    './ImageGenerationGlass.module.css': { default: {} },
  };
  const loaded = {};
  new Function('require', 'exports', outputText)(name => mocks[name] ??
    (name.startsWith('@/') || name.startsWith('../') ? {} : require(name)), loaded);
  function render() { index = 0; tree = elements(loaded.CharacterForm(props)); }
  render();
  return {
    props, jobs, uploads, checks, render, drop: () => drop,
    all: () => tree, find: type => tree.find(el => el.type === type),
    button: label => tree.find(el => el.type === 'button' && text(el).includes(label)),
    consent: () => tree.find(el => el.props.type === 'checkbox'),
    approve() { this.consent().props.onChange({ target: { checked: true } }); render(); },
  };
}

test('Training requires explicit credit and photo approval for the exact uploaded and connected inputs', () => {
  const f = form({ data: { photoUrls: photos.slice(0, 4) }, references: [{ edgeId: 'edge', url: photos[4] }] });
  assert.deepEqual(f.checks[0], { enabled: true, model: 'connection' });
  assert.equal(f.find('handle').props.id, 'reference_images');
  assert.equal(f.find('disconnect').props.edgeId, 'edge');
  assert.match(text(f.find('node')), /25 Higgsfield credits/);
  assert.match(text(f.find('node')), /Training sends these photos to Higgsfield/);
  assert.equal(f.button('Train character').props.disabled, true);
  f.button('Train character').props.onClick();
  assert.equal(f.jobs.length, 0);
  f.approve();
  assert.equal(f.button('Train character').props.disabled, false);
  f.props.references[0].url = photos[6];
  f.render();
  assert.equal(f.consent().props.checked, false);
  f.approve();
  f.button('Train character').props.onClick();
  f.render();
  assert.deepEqual(f.jobs, [[...photos.slice(0, 4), photos[6]]]);
  assert.equal(f.consent().props.checked, false);
});

test('Read-only, GCS-only, disconnected, invalid and unresolved inputs cannot train', () => {
  for (const overrides of [
    { readOnly: true }, { gcsOnly: true }, { connected: false },
    { data: { name: '   ' } }, { data: { name: 'a'.repeat(81) } },
    { data: { photoUrls: photos.slice(0, 4) } },
    { data: { photoUrls: photos }, references: [{ edgeId: 'overflow', url: 'gcs:extra' }] },
    { references: [{ edgeId: 'waiting' }] }, { references: [{ edgeId: 'duplicate', url: photos[0] }] },
  ]) {
    const f = form(overrides);
    if (overrides.gcsOnly || overrides.readOnly) assert.equal(f.checks[0].enabled, false);
    if (overrides.gcsOnly || overrides.readOnly || overrides.connected === false) assert.equal(f.drop().disabled, true);
    if (f.consent()) f.approve();
    const train = f.button('Train character');
    if (train) { assert.equal(train.props.disabled, true); train.props.onClick(); }
    assert.equal(f.jobs.length, 0);
  }
});

test('Standalone dropzone limits include all photos, keeps successful uploads and supports removal', async () => {
  const f = form({ standalone: true, data: { photoUrls: photos.slice(0, 18) } });
  assert.equal(f.find('handle'), undefined);
  assert.equal(f.drop().maxFiles, 2);
  assert.equal(f.drop().maxSize, 64 * 1024 * 1024);
  await f.drop().onDrop([], [{ errors: [{ code: 'file-too-large' }] }]);
  f.render();
  assert.match(text(f.all()), /64 MiB/);
  await f.drop().onDrop([{ name: 'a.jpg' }, { name: 'b.jpg' }, { name: 'c.jpg' }], []);
  assert.deepEqual(f.uploads, []);
  await f.drop().onDrop([{ name: 'a.jpg' }, { name: 'bad.jpg' }], []);
  f.render();
  assert.equal(f.props.data.photoUrls.length, 19);
  assert.match(text(f.all()), /1 photo failed/);
  f.all().find(el => el.props['aria-label'] === 'Remove photo 19').props.onClick();
  f.render();
  assert.equal(f.props.data.photoUrls.length, 18);
  await f.drop().onDrop([{ name: 'b.jpg' }, { name: 'c.jpg' }], []);
  f.render();
  assert.equal(f.drop().disabled, true);
  f.approve();
  f.button('Train character').props.onClick();
  assert.equal(f.jobs[0].length, 20);
});

test('Processing and completed forms show the frozen training image, distinguish a returned preview and can reset', () => {
  for (const status of ['processing', 'completed']) {
    const f = form({ data: { status, trainingPhotos: [photos[9]] } });
    const preview = f.all().find(el => el.props.large);
    assert.equal(preview.props.url, photos[9]);
    assert.match(text(f.find('node')), /Reference photo/);
    assert.equal(f.button('Train character'), undefined);
    assert.equal(f.drop().disabled, true);
  }
  const f = form({ data: { status: 'completed', previewUrl: 'https://higgsfield.ai/character.jpg' } });
  assert.equal(f.all().find(el => el.props.large).props.url, f.props.data.previewUrl);
  assert.doesNotMatch(text(f.find('node')), /Reference photo/);
  f.button('Create another character').props.onClick();
  assert.equal(f.props.data.status, 'idle');
  const failed = form({ data: { status: 'error', errorMessage: 'Try different photos' } });
  assert.match(text(failed.find('node')), /Try different photos/);
  failed.button('Review inputs').props.onClick();
  assert.equal(failed.props.data.status, 'idle');
});
