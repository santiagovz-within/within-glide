import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import ts from 'typescript';

const { outputText } = ts.transpileModule(readFileSync(new URL('../src/components/canvas/image-editor/browserZoom.ts', import.meta.url), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
});
const loaded = { exports: {} };
new Function('module', 'exports', outputText)(loaded, loaded.exports);
const { blockImageEditorBrowserZoom } = loaded.exports;
function dispatch(target, type, properties = {}) {
  const event = new Event(type, { cancelable: true, bubbles: true });
  Object.assign(event, properties);
  target.dispatchEvent(event);
  return event.defaultPrevented;
}

test('blocks browser zoom while open, restores it on close and supports reopening', () => {
  const target = new EventTarget();
  const zoomInputs = [
    ...['+', '=', '-', '0'].flatMap(key => ['ctrlKey', 'metaKey'].map(modifier => ['keydown', { key, [modifier]: true }])),
    ...['Equal', 'Minus', 'Digit0', 'NumpadAdd', 'NumpadSubtract', 'Numpad0'].map(code => ['keydown', { key: 'Unidentified', code, ctrlKey: true }]),
    ['wheel', { ctrlKey: true }], ['wheel', { metaKey: true }],
    ...['gesturestart', 'gesturechange', 'gestureend'].map(type => [type, {}]),
  ];
  for (const input of zoomInputs) assert.equal(dispatch(target, ...input), false);
  for (let opening = 0; opening < 2; opening++) {
    const close = blockImageEditorBrowserZoom(target);
    for (const input of zoomInputs) assert.equal(dispatch(target, ...input), true, JSON.stringify(input));
    close();
    for (const input of zoomInputs) assert.equal(dispatch(target, ...input), false, 'Canvas input must be restored after closing');
  }
});

test('preserves normal scrolling, prompt typing, editing shortcuts and image zoom button clicks', () => {
  const target = new EventTarget();
  const close = blockImageEditorBrowserZoom(target);
  for (const [type, properties] of [
    ['wheel', {}], ['wheel', { shiftKey: true }], ['click', {}],
    ['keydown', { key: '}', code: 'Digit0', ctrlKey: true, altKey: true }],
    ['keydown', { key: '\\', code: 'Minus', ctrlKey: true, altKey: true }],
    ...['+', '=', '-', '0', '@', 'Escape', 'Tab'].map(key => ['keydown', { key }]),
    ...['a', 'c', 'v', 'x', 'z'].flatMap(key => ['ctrlKey', 'metaKey'].map(modifier => ['keydown', { key, [modifier]: true }])),
  ]) assert.equal(dispatch(target, type, properties), false, JSON.stringify({ type, properties }));
  close();
});
