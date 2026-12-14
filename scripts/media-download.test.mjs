import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import ts from 'typescript';

function load(file, deps = {}) {
  const { outputText } = ts.transpileModule(readFileSync(file, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  const loaded = { exports: {} };
  new Function('require', 'module', 'exports', outputText)(name => {
    assert.ok(name in deps, `Unexpected import: ${name}`); return deps[name];
  }, loaded, loaded.exports);
  return loaded.exports;
}

function setup(t, fetch) {
  const clicks = [], zipFiles = [];
  t.mock.method(globalThis, 'fetch', fetch);
  t.mock.method(URL, 'createObjectURL', () => 'blob:download');
  t.mock.method(URL, 'revokeObjectURL', () => {});
  t.mock.method(globalThis, 'setTimeout', callback => { callback(); });
  const previous = globalThis.document;
  globalThis.document = {
    createElement: () => ({ click() { clicks.push({ href: this.href, filename: this.download }); } }),
    body: { appendChild() {}, removeChild() {} },
  };
  t.after(() => { globalThis.document = previous; });
  const media = load('src/lib/utils/mediaUtils.ts');
  const downloads = load('src/lib/utils/download.ts', {
    './mediaUtils': media,
    'client-zip': { downloadZip: files => { zipFiles.push(...files); return { blob: async () => new Blob(['zip']) }; } },
  });
  return { ...downloads, clicks, zipFiles };
}
const signed = 'https://storage.googleapis.com/within-glide/user/image.png?GoogleAccessId=test&Expires=4102444800&Signature=test';

test('node canonical references are signed before saving the image as a local download', async t => {
  const requests = [];
  const h = setup(t, async (url, options) => {
    requests.push(url);
    if (url === '/api/media/sign') {
      assert.deepEqual(JSON.parse(options.body), { paths: ['gcs:user/image.png'] });
      return Response.json({ urls: { 'gcs:user/image.png': signed } });
    }
    assert.equal(url, signed);
    return new Response('image bytes', { headers: { 'Content-Type': 'image/png' } });
  });
  await h.downloadFromUrl('gcs:user/image.png', 'current-image');
  assert.deepEqual(requests, ['/api/media/sign', signed]);
  assert.deepEqual(h.clicks, [{ href: 'blob:download', filename: 'current-image.png' }]);
});

test('expired signed node URLs are refreshed before download', async t => {
  const expired = signed.replace('4102444800', '1');
  const h = setup(t, async url => {
    if (url === '/api/media/sign') return Response.json({ urls: { [expired]: signed } });
    assert.equal(url, signed);
    return new Response('bytes', { headers: { 'Content-Type': 'image/png' } });
  });
  await h.downloadFromUrl(expired);
  assert.equal(h.clicks.length, 1);
});

test('batch downloads resolve every reference and preserve file types inside the zip', async t => {
  const h = setup(t, async (url, options) => {
    if (url === '/api/media/sign') {
      const ref = JSON.parse(options.body).paths[0];
      return Response.json({ urls: { [ref]: `https://files/${ref.slice(4)}` } });
    }
    assert.match(url, /^https:\/\/files\//);
    return new Response('bytes', { headers: { 'Content-Type': url.endsWith('svg') ? 'image/svg+xml' : 'image/png' } });
  });
  await h.downloadAllFromUrls(['gcs:user/a.png', 'gcs:user/b.svg'], 'images');
  assert.deepEqual(h.zipFiles.map(file => file.name), ['images-1.png', 'images-2.svg']);
  assert.equal(h.clicks[0].filename, 'images.zip');
});

test('failed signing and asset requests reject without opening a tab or downloading an error page', async t => {
  let failSigning = true;
  const h = setup(t, async url => {
    if (url === '/api/media/sign') return Response.json({ urls: {} }, { status: failSigning ? 401 : 200 });
    return new Response('Access denied', { status: 403 });
  });
  await assert.rejects(h.downloadFromUrl('gcs:user/image.png'), /Could not load this file/);
  failSigning = false;
  await assert.rejects(h.downloadFromUrl('gcs:user/image.png'), /Could not load this file/);
  await assert.rejects(h.downloadFromUrl('https://files/image.png'), /403/);
  assert.equal(h.clicks.length, 0);
});
