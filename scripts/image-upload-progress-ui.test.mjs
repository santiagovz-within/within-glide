import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import ts from 'typescript';
import { renderToStaticMarkup } from 'react-dom/server';

const require = createRequire(import.meta.url);
const loaded = { exports: {} };
const { outputText } = ts.transpileModule(readFileSync('src/components/ui/UploadProgress.tsx', 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true },
});
new Function('require', 'module', 'exports', outputText)(name => name.endsWith('.css') ? {} : require(name), loaded, loaded.exports);
const render = progress => renderToStaticMarkup(loaded.exports.UploadProgress({ progress, label: 'Photo.png' }));

test('upload transfers expose measured percentages in both the bar and accessible value', () => {
  const markup = render({ stage: 'uploading', percent: 42.2 });
  assert.match(markup, /Uploading image/);
  assert.match(markup, /42%/);
  assert.match(markup, /width:42%/);
  assert.match(markup, /aria-valuenow="42"/);
  assert.match(markup, /aria-label="Photo.png:/);
});

test('queued and processing stages do not invent a completion percentage', () => {
  for (const stage of ['validating', 'queued', 'optimizing', 'saving', 'previews']) {
    const markup = render({ stage, percent: 100, queuePosition: 2 });
    assert.match(markup, /role="progressbar"/);
    assert.doesNotMatch(markup, /aria-valuenow=|100%/);
  }
  assert.match(render({ stage: 'queued', queuePosition: 2 }), /Position 2/);
  assert.match(render({ stage: 'optimizing' }), /losslessly/);
});

test('unknown transfer totals remain indeterminate and completion is explicitly ready', () => {
  assert.doesNotMatch(render({ stage: 'uploading' }), /aria-valuenow=/);
  assert.doesNotMatch(render({ stage: 'uploading', percent: Number.NaN }), /NaN|aria-valuenow=/);
  assert.match(render({ stage: 'complete' }), /aria-valuenow="100"/);
  assert.match(render({ stage: 'complete' }), /aria-valuetext="Image ready"/);
});
