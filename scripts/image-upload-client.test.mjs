import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import ts from 'typescript';
function load(file, deps = {}) {
  const loaded = { exports: {} };
  const { outputText } = ts.transpileModule(readFileSync(file, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } });
  new Function('require','module','exports',outputText)(name => { assert.ok(name in deps, name); return deps[name]; },loaded,loaded.exports);
  return loaded.exports;
}
const limits = load('src/lib/utils/imageUploadLimits.ts');
const processing = load('src/lib/utils/imageProcessing.ts', { './imageUploadLimits': limits });
const uploader = load('src/lib/utils/uploadImage.ts', { './imageProcessing': processing, './imageUploadLimits': limits });
const png = () => new File([new Uint8Array([137,80,78,71,13,10,26,10,0,0,0,0])], 'original.png', { type: 'image/png' });
function bitmap(t, width, height) {
  const old = globalThis.createImageBitmap;
  globalThis.createImageBitmap = async () => ({ width, height, close() {} });
  t.after(() => { globalThis.createImageBitmap = old; });
}
test('full resolution files pass unchanged and exactly 8K is accepted', async t => {
  bitmap(t, 8192, 8192);
  const file = png(); assert.equal(await processing.processImageFile(file, () => {}), file);
});
test('oversized original is rejected before decoding, signing, or storing', async t => {
  let fetches = 0;
  t.mock.method(globalThis, 'fetch', async () => { fetches++; });
  const file = png(); Object.defineProperty(file, 'size', { value: limits.IMAGE_UPLOAD_HARD_LIMIT_BYTES + 1 });
  await assert.rejects(processing.processImageFile(file, () => {}), /100 MB/);
  await assert.rejects(uploader.uploadImageToStorage(file), /100 MB/);
  assert.equal(fetches, 0);
});
test('over-8K images are rejected even when their compressed file is tiny', async t => {
  bitmap(t, 8193, 1); let fetches = 0;
  t.mock.method(globalThis, 'fetch', async () => { fetches++; });
  await assert.rejects(uploader.uploadImageToStorage(png()), /8192/);
  assert.equal(fetches, 0);
});
test('direct upload sends size and returns finalized asset, never the staging reference', async t => {
  bitmap(t, 3712, 3712); const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    calls.push({ url, options });
    if (url === '/api/upload/sign') return Response.json({ uploadUrl: 'https://storage/upload', readUrl: 'https://storage/staging', ref: 'gcs:user/uploads/image.png' });
    if (url === 'https://storage/upload') return new Response(null, { status: 200 });
    assert.equal(url, '/api/upload/finalize');
    return Response.json({ ref: 'gcs:user/refs/image.webp', readUrl: 'https://storage/final' });
  });
  const file = png(); assert.equal(await uploader.uploadImageRefToStorage(file), 'gcs:user/refs/image.webp');
  assert.equal(JSON.parse(calls[0].options.body).sizeBytes, file.size);
  assert.equal(calls[1].options.body, file);
});
test('failed finalization is surfaced instead of treating temporary storage as a successful upload', async t => {
  bitmap(t, 3712, 3712);
  t.mock.method(globalThis, 'fetch', async url => url === '/api/upload/sign'
    ? Response.json({ uploadUrl:'https://storage/upload',ref:'gcs:user/uploads/image.png' })
    : url === 'https://storage/upload' ? new Response(null) : Response.json({error:'Invalid image'}, {status:400}));
  await assert.rejects(uploader.uploadImageToStorage(png()), /Invalid image/);
});

test('temporary finalization failures retry the same upload and clean staging after exhaustion', async t => {
  bitmap(t, 3712, 3712); const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    calls.push({url, ...options});
    if (url === '/api/upload/sign') return Response.json({uploadUrl:'https://storage/upload',ref:'gcs:user/uploads/image.png'});
    if (url === 'https://storage/upload') return new Response(null);
    if (options.method === 'DELETE') return Response.json({success:true});
    return Response.json({error:'Storage unavailable'}, {status:503});
  });
  await assert.rejects(uploader.uploadImageToStorage(png()), /Storage unavailable/);
  assert.equal(calls.filter(c => c.url === 'https://storage/upload').length, 1);
  const attempts = calls.filter(c => c.url === '/api/upload/finalize' && c.method === 'POST');
  assert.equal(attempts.length, 3);
  assert.ok(attempts.every(c => JSON.parse(c.body).ref === 'gcs:user/uploads/image.png'));
  assert.equal(calls.at(-1).method, 'DELETE');
});
