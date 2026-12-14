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

function streamEvents(events, splitAt = 0) {
  const text = events.map(event => JSON.stringify(event)).join('\n') + '\n';
  const encoded = new TextEncoder().encode(text);
  return new Response(new ReadableStream({ start(controller) {
    if (splitAt) { controller.enqueue(encoded.slice(0, splitAt)); controller.enqueue(encoded.slice(splitAt)); }
    else controller.enqueue(encoded);
    controller.close();
  } }), { headers: { 'Content-Type': 'application/x-ndjson' } });
}

test('streamed queue, optimization and preview stages survive split chunks and complete only with a final asset', async t => {
  bitmap(t, 4096, 4096); const progress = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (url === '/api/upload/sign') return Response.json({ uploadUrl: 'https://storage/upload', ref: 'gcs:user/uploads/image.png' });
    if (url === 'https://storage/upload') return new Response(null);
    assert.equal(options.headers.Accept, 'application/x-ndjson');
    return streamEvents([
      { type: 'progress', stage: 'queued', queuePosition: 2 },
      { type: 'heartbeat' },
      { type: 'progress', stage: 'queued', queuePosition: 1 },
      { type: 'progress', stage: 'optimizing' },
      { type: 'progress', stage: 'saving' },
      { type: 'progress', stage: 'previews' },
      { type: 'complete', ref: 'gcs:user/refs/image.webp', readUrl: 'https://storage/final' },
    ], 19);
  });
  assert.equal(await uploader.uploadImageToStorage(png(), event => progress.push(event)), 'https://storage/final');
  assert.deepEqual(progress.filter(event => event.queuePosition).map(event => event.queuePosition), [2, 1]);
  assert.deepEqual(progress.map(event => event.stage), ['validating', 'uploading', 'uploading', 'queued', 'queued', 'queued', 'optimizing', 'saving', 'previews', 'complete']);
  assert.ok(progress.filter(event => ['queued', 'optimizing', 'saving', 'previews'].includes(event.stage)).every(event => event.percent === undefined));
  assert.deepEqual(progress.at(-1), { stage: 'complete', percent: 100 });
});

test('an error inside a successful HTTP stream surfaces validation failure without retrying or completing', async t => {
  bitmap(t, 4096, 4096); let attempts = 0; const progress = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (url === '/api/upload/sign') return Response.json({ uploadUrl: 'https://storage/upload', ref: 'gcs:user/uploads/image.png' });
    if (url === 'https://storage/upload' || options.method === 'DELETE') return new Response(null);
    attempts++;
    return streamEvents([{ type: 'error', error: 'Image is corrupt.', status: 400 }]);
  });
  await assert.rejects(uploader.uploadImageToStorage(png(), event => progress.push(event)), /Image is corrupt/);
  assert.equal(attempts, 1);
  assert.ok(progress.every(event => event.stage !== 'complete'));
});

test('a disconnected finalization stream retries the same staged file and recovers without reuploading', async t => {
  bitmap(t, 4096, 4096); let attempts = 0, uploads = 0;
  t.mock.method(globalThis, 'fetch', async url => {
    if (url === '/api/upload/sign') return Response.json({ uploadUrl: 'https://storage/upload', ref: 'gcs:user/uploads/image.png' });
    if (url === 'https://storage/upload') { uploads++; return new Response(null); }
    attempts++;
    return attempts === 1 ? streamEvents([{ type: 'progress', stage: 'saving' }])
      : streamEvents([{ type: 'complete', ref: 'gcs:user/refs/image.webp', readUrl: 'https://storage/final' }]);
  });
  assert.equal(await uploader.uploadImageToStorage(png()), 'https://storage/final');
  assert.equal(uploads, 1); assert.equal(attempts, 2);
});

test('browser upload uses measured XHR bytes and waits for the successful transfer response', async t => {
  bitmap(t, 4096, 4096); const old = globalThis.XMLHttpRequest; const progress = [];
  let transferred = false;
  globalThis.XMLHttpRequest = class {
    upload = {};
    open(method, url) { assert.equal(method, 'PUT'); assert.equal(url, 'https://storage/upload'); }
    setRequestHeader(name, value) { assert.equal(name, 'Content-Type'); assert.equal(value, 'image/png'); }
    send(file) {
      assert.equal(file.type, 'image/png'); assert.ok(this.timeout > 0);
      this.upload.onprogress({ lengthComputable: true, loaded: 25, total: 100 });
      this.upload.onprogress({ lengthComputable: true, loaded: 75, total: 100 });
      this.status = 200; transferred = true; this.onload();
    }
  };
  t.after(() => { globalThis.XMLHttpRequest = old; });
  t.mock.method(globalThis, 'fetch', async url => {
    if (url === '/api/upload/sign') return Response.json({ uploadUrl: 'https://storage/upload', ref: 'gcs:user/uploads/image.png' });
    assert.equal(transferred, true);
    return Response.json({ ref: 'gcs:user/refs/image.webp', readUrl: 'https://storage/final' });
  });
  await uploader.uploadImageToStorage(png(), event => progress.push(event));
  assert.deepEqual(progress.filter(event => event.stage === 'uploading').map(event => event.percent), [0, 25, 75, 100]);
});

test('a timed out transfer cleans staging and never attempts to finalize', async t => {
  bitmap(t, 4096, 4096); const old = globalThis.XMLHttpRequest; const calls = [];
  globalThis.XMLHttpRequest = class {
    upload = {};
    open() {} setRequestHeader() {}
    send() { this.ontimeout(); }
  };
  t.after(() => { globalThis.XMLHttpRequest = old; });
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    calls.push({ url, method: options.method });
    if (url === '/api/upload/sign') return Response.json({ uploadUrl: 'https://storage/upload', ref: 'gcs:user/uploads/image.png' });
    assert.equal(options.method, 'DELETE');
    return Response.json({ success: true });
  });
  await assert.rejects(uploader.uploadImageToStorage(png()), /transfer timed out/);
  assert.equal(calls.length, 2);
});

test('a silent progress stream is cancelled and retried instead of waiting forever', async t => {
  bitmap(t, 4096, 4096); let attempts = 0, cancellations = 0;
  const schedule = globalThis.setTimeout;
  t.mock.method(globalThis, 'setTimeout', (callback, delay, ...args) => schedule(callback, delay === 45_000 ? 5 : delay === 500 ? 0 : delay, ...args));
  t.mock.method(globalThis, 'fetch', async url => {
    if (url === '/api/upload/sign') return Response.json({ uploadUrl: 'https://storage/upload', ref: 'gcs:user/uploads/image.png' });
    if (url === 'https://storage/upload') return new Response(null);
    if (++attempts === 1) return new Response(new ReadableStream({ cancel() { cancellations++; } }), { headers: { 'Content-Type': 'application/x-ndjson' } });
    return streamEvents([{ type: 'complete', ref: 'gcs:user/refs/image.webp', readUrl: 'https://storage/final' }]);
  });
  assert.equal(await uploader.uploadImageToStorage(png()), 'https://storage/final');
  assert.equal(attempts, 2); assert.equal(cancellations, 1);
});

test('staging cleanup has a deadline so it cannot hide the original upload error', async t => {
  bitmap(t, 4096, 4096); let cleanupAborted = false;
  const schedule = globalThis.setTimeout;
  t.mock.method(globalThis, 'setTimeout', (callback, delay, ...args) => schedule(callback, delay === 5_000 ? 5 : delay, ...args));
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (url === '/api/upload/sign') return Response.json({ uploadUrl: 'https://storage/upload', ref: 'gcs:user/uploads/image.png' });
    if (url === 'https://storage/upload') return new Response(null);
    if (options.method === 'DELETE') return new Promise((_, reject) => options.signal.addEventListener('abort', () => {
      cleanupAborted = true; reject(new Error('Cleanup aborted'));
    }));
    return Response.json({ error: 'Image was rejected.' }, { status: 400 });
  });
  await assert.rejects(uploader.uploadImageToStorage(png()), /Image was rejected/);
  assert.equal(cleanupAborted, true);
});
