import assert from 'node:assert/strict';
import { test } from 'node:test';
import { load } from './helpers/canvas-harness.mjs';

const catalog = load('lib/api/narration.ts');
const previews = load('lib/narrationVoicePreviews.ts');

test('every Fal voice has its own public ElevenLabs sample, without auth or expiring parameters', () => {
  const records = Object.entries(previews.VOICE_PREVIEWS);
  assert.deepEqual(records.map(([name]) => name).sort(), [...catalog.NARRATION_VOICES].sort());
  assert.equal(new Set(records.map(([, sample]) => sample.url)).size, records.length);
  for (const [, sample] of records) {
    assert.match(sample.url, /^https:\/\/storage\.googleapis\.com\/eleven-public-prod\/premade\/voices\/[A-Za-z0-9]{20}\/[a-f0-9-]{36}\.mp3$/);
  }
  assert.match(previews.VOICE_PREVIEWS.Charlie.url, /\/IKne3meq5aSn9XLyUdCD\//);
  assert.deepEqual(records.filter(([, sample]) => sample.legacy).map(([name]) => name).sort(), ['Aria', 'Charlotte', 'Rachel']);
});

// Render the actual picker's button handlers, replacing only the DOM and audio device.
function render() {
  const sounds = [], chosen = [], cleanups = [];
  let stopped = 0;
  class Audio {
    constructor() { sounds.push(this); }
    play() { this.paused = false; return Promise.resolve(); }
    pause() { this.paused = true; }
    removeAttribute() {}
    load() {}
  }
  const jsx = (type, props) => ({ type, props });
  const { NarrationVoicePicker } = load('components/audio/NarrationVoicePicker.tsx', {
    react: {
      useId: () => 'picker', useRef: () => ({ current: null }),
      useState: initial => [initial === false ? true : initial, () => {}],
      useLayoutEffect: run => { const cleanup = run(); if (cleanup) cleanups.push(cleanup); },
    },
    'react/jsx-runtime': { jsx, jsxs: jsx },
    './Narration.module.css': { default: {} },
    '@/lib/api/narration': catalog,
    '@/lib/narrationVoicePreviews': previews,
  }, { Audio });
  const picker = NarrationVoicePicker({
    label: 'Default voice', value: 'Rachel', disabled: false,
    stopPlayback: () => stopped++, onChange: voice => chosen.push(voice),
  });
  const [, panel] = picker.props.children;
  const choices = panel.props.children;
  const menu = choices.type(choices.props);
  const buttons = new Map();
  function visit(element) {
    if (Array.isArray(element)) return element.forEach(visit);
    if (!element?.props) return;
    if (element.type === 'button') buttons.set(element.props['aria-label'], element.props);
    visit(element.props.children);
  }
  visit(menu);
  return { sounds, chosen, buttons, stopped: () => stopped, unmount: () => cleanups.forEach(cleanup => cleanup()) };
}

test('playing a sample neither changes the voice nor leaves overlapping audio after switching or closing', () => {
  const h = render();
  assert.equal(h.sounds.length, 0);
  assert.equal(h.buttons.get('Choose Rachel')['aria-pressed'], true);
  for (const name of catalog.NARRATION_VOICES) {
    assert.ok(h.buttons.has('Preview ' + name));
    assert.ok(h.buttons.has('Choose ' + name));
  }
  h.buttons.get('Preview Charlie').onClick();
  const [first] = h.sounds;
  assert.equal(first.src, previews.VOICE_PREVIEWS.Charlie.url);
  assert.equal(first.paused, false);
  const lateFailure = first.onerror;
  h.buttons.get('Preview Alice').onClick();
  assert.equal(first.paused, true);
  lateFailure();
  assert.equal(h.sounds[1].paused, false);
  assert.equal(h.stopped(), 2);
  assert.deepEqual(h.chosen, []);
  h.buttons.get('Choose Charlie').onClick();
  assert.deepEqual(h.chosen, ['Charlie']);
  h.unmount();
  assert.ok(h.sounds.every(audio => audio.paused));
});
