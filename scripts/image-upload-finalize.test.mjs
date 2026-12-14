import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import ts from 'typescript';

const require = createRequire(import.meta.url);
function load(file, dependencies = {}) {
  const { outputText } = ts.transpileModule(readFileSync(file, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  });
  const loaded = { exports: {} };
  new Function('require', 'module', 'exports', outputText)(name => name in dependencies ? dependencies[name] : require(name), loaded, loaded.exports);
  return loaded.exports;
}
const limits = load('src/lib/utils/imageUploadLimits.ts');
const source = 'owner/uploads/123-test.png';
const original = Buffer.from('original image bytes');
const candidate = Buffer.from('webp');
class ImageUploadError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}
function harness(options = {}) {
  const calls = [], files = new Map([[source, { bytes: original, contentType: 'image/png', size: String(original.length), generation: '42' }]]);
  const { POST, DELETE } = load('src/app/api/upload/finalize/route.ts', {
    '@/lib/supabase/server': { createClient: async () => ({ auth: { getUser: async () => ({ data: { user: options.user === null ? null : { id: 'owner' } } }) } }) },
    '@/lib/utils/imageUploadLimits': limits,
    '@/lib/imageUploadProcessing': {
      ImageUploadError: options.slot?.ImageUploadError ?? ImageUploadError,
      withImageUploadProcessingSlot: options.slot ?? (operation => operation()),
      prepareLosslessImageUpload: async (bytes, contentType) => {
        calls.push(['prepare', bytes, contentType]);
        if (options.prepareError) throw options.prepareError;
        if (options.prepare) return options.prepare(bytes, contentType);
        return { bytes: candidate, contentType: 'image/webp', extension: 'webp', width: 3712, height: 3712 };
      },
    },
    '@/lib/gcs': {
      MEDIA_CACHE_CONTROL: 'private',
      getImageUploadBucket: () => ({ file: (path, fileOptions) => ({
        exists: async () => { calls.push(['exists', path]); return [files.has(path)]; },
        getMetadata: async () => {
          calls.push(['metadata', path]);
          if (!files.has(path)) throw new Error('Not found');
          return [{ ...files.get(path), ...options.metadata }];
        },
        createReadStream: () => {
          calls.push(['download', path, fileOptions]);
          if (options.downloadError) return Readable.from((async function* () { throw options.downloadError; })());
          return Readable.from([files.get(path).bytes]);
        },
        delete: async () => { calls.push(['delete', path]); files.delete(path); },
      }) }),
      uploadToGCS: async (bytes, path, contentType, metadata) => {
        calls.push(['save', path, bytes, contentType, metadata]);
        if (options.saveError) throw options.saveError;
        files.set(path, { bytes, contentType }); return `gcs:${path}`;
      },
      getSignedReadUrl: async path => { calls.push(['sign', path]); return `https://storage/${path}`; },
    },
    '@/lib/mediaDerivatives': { ensureMediaDerivatives: async (...args) => {
      calls.push(['derivatives', ...args]); if (options.derivativeError) throw options.derivativeError;
      return options.derivatives?.(...args);
    } },
  });
  return { calls, files, POST, DELETE, post: (ref = `gcs:${source}`, init = {}) => POST(new Request('https://glide/api/upload/finalize', {
    method: 'POST', body: JSON.stringify({ ref }), ...init, headers: { 'Content-Type': 'application/json', ...init.headers },
  })) };
}

test('finalize requires authentication and an owned staging path before accessing GCS', async () => {
  const denied = harness({ user: null });
  assert.equal((await denied.post()).status, 401); assert.equal(denied.calls.length, 0);
  const h = harness();
  for (const ref of [null, 'gcs:another/uploads/image.png', 'gcs:owner/refs/image.png', 'gcs:owner/uploads/../refs/image.png',
    'gcs:owner/uploads/nested/image.png', 'gcs:owner/uploads/image.gif', 'https://storage/image.png']) {
    assert.equal((await h.post(ref)).status, 400, String(ref));
  }
  assert.equal((await h.POST(new Request('https://glide/api/upload/finalize', { method: 'POST', body: '{' }))).status, 400);
  assert.equal(h.calls.length, 0);
});

test('oversized metadata rejects before download and removes staging', async () => {
  const h = harness({ metadata: { size: String(limits.IMAGE_UPLOAD_HARD_LIMIT_BYTES + 1) } });
  assert.equal((await h.post()).status, 413);
  assert.equal(h.files.has(source), false);
  assert.equal(h.calls.some(([operation]) => ['download', 'prepare', 'save'].includes(operation)), false);
  assert.deepEqual(h.calls.filter(([operation]) => operation === 'delete'), [['delete', source]]);
});

test('invalid dimensions and invalid image data are rejected and removed without a final asset', async () => {
  for (const prepareError of [new ImageUploadError('Image exceeds the 8K limit.', 413), new ImageUploadError('Unsupported format.', 415)]) {
    const h = harness({ prepareError });
    assert.equal((await h.post()).status, prepareError.status);
    assert.equal(h.files.size, 0);
    assert.equal(h.calls.some(([operation]) => operation === 'save'), false);
    assert.deepEqual(h.calls.find(([operation]) => operation === 'download')[2], { generation: '42' });
  }
});

test('a smaller WebP is saved as the final asset and staging is removed', async () => {
  const h = harness();
  const response = await h.post();
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ref: 'gcs:owner/refs/123-test.webp', readUrl: 'https://storage/owner/refs/123-test.webp' });
  assert.equal(h.files.has(source), false);
  assert.equal(h.files.get('owner/refs/123-test.webp').bytes, candidate);
  assert.equal(h.calls.find(([operation]) => operation === 'save')[3], 'image/webp');
});

test('when lossless conversion is not smaller the original bytes and type are retained', async () => {
  const h = harness({ prepare: async (bytes, contentType) => ({ bytes, contentType, extension: 'png', width: 3712, height: 3712 }) });
  const response = await h.post();
  assert.equal(response.status, 200);
  assert.equal((await response.json()).ref, 'gcs:owner/refs/123-test.png');
  assert.deepEqual(h.files.get('owner/refs/123-test.png').bytes, original);
  assert.equal(h.files.get('owner/refs/123-test.png').contentType, 'image/png');
  assert.equal(h.files.has(source), false);
});

test('repeat finalization returns the existing asset without another download, conversion or write', async () => {
  const h = harness();
  const first = await (await h.post()).json();
  const second = await h.post();
  assert.equal(second.status, 200); assert.deepEqual(await second.json(), first);
  for (const operation of ['download', 'prepare', 'save']) assert.equal(h.calls.filter(([name]) => name === operation).length, 1);
  assert.equal(h.files.size, 1);
});

test('operational download, conversion and storage failures retain staging for retry and return failure', async t => {
  t.mock.method(console, 'error', () => {});
  for (const key of ['downloadError', 'prepareError', 'saveError']) {
    const h = harness({ [key]: new Error('Temporary failure') });
    assert.equal((await h.post()).status, 503, key);
    assert.equal(h.files.has(source), true, key);
    assert.equal(h.files.size, 1, key);
    assert.equal(h.calls.some(([operation]) => operation === 'sign'), false, key);
  }
});

test('a preview failure still returns the successfully stored original asset', async t => {
  t.mock.method(console, 'warn', () => {});
  const h = harness({ derivativeError: new Error('Preview unavailable') });
  const response = await h.post();
  assert.equal(response.status, 200);
  assert.equal((await response.json()).ref, 'gcs:owner/refs/123-test.webp');
  assert.equal(h.files.get('owner/refs/123-test.webp').bytes, candidate);
  assert.equal(h.files.has(source), false);
});


test('cleanup deletes only owned temporary files and rejects saved or foreign assets', async () => {
  const h = harness();
  for (const ref of ['gcs:owner/refs/image.png', 'gcs:other/uploads/image.png']) {
    assert.equal((await h.DELETE(new Request('https://glide/api/upload/finalize', { method:'DELETE', body:JSON.stringify({ref}) }))).status, 400);
  }
  assert.equal(h.calls.length, 0);
  assert.equal((await h.DELETE(new Request('https://glide/api/upload/finalize', { method:'DELETE', body:JSON.stringify({ref:`gcs:${source}`}) }))).status, 200);
  assert.equal(h.files.has(source), false);
  const denied = harness({user:null});
  assert.equal((await denied.DELETE(new Request('https://glide/api/upload/finalize', { method:'DELETE', body:JSON.stringify({ref:`gcs:${source}`}) }))).status, 401);
});

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}
const streaming = { headers: { Accept: 'application/x-ndjson' } };
async function events(response) {
  return (await response.text()).trim().split('\n').map(line => JSON.parse(line));
}
function realSlot() {
  const helper = load('src/lib/imageUploadProcessing.ts', { 'server-only': {}, '@/lib/utils/imageUploadLimits': limits });
  return Object.assign(helper.withImageUploadProcessingSlot, { ImageUploadError: helper.ImageUploadError });
}

test('streaming clients receive processing stages and exactly one completion with the durable reference', async () => {
  const h = harness();
  const response = await h.post(undefined, streaming);
  assert.match(response.headers.get('content-type'), /application\/x-ndjson/);
  assert.match(response.headers.get('cache-control'), /no-store/);
  const updates = await events(response);
  assert.deepEqual(updates.filter(event => event.type === 'progress').map(event => event.stage), ['queued', 'optimizing', 'saving', 'previews']);
  assert.deepEqual(updates.at(-1), { type: 'complete', ref: 'gcs:owner/refs/123-test.webp', readUrl: 'https://storage/owner/refs/123-test.webp' });
  assert.equal(updates.filter(event => event.type === 'complete').length, 1);
  const saveOptions = h.calls.find(([operation]) => operation === 'save')[4];
  assert.equal(saveOptions.requestPolicy, 'image-upload');
  assert.equal(saveOptions.timeoutMs, 30_000);
});

test('streamed validation failures carry their status and retryable validation timeouts retain staging', async () => {
  for (const status of [413, 503]) {
    const h = harness({ prepareError: new ImageUploadError(status === 503 ? 'Validation took too long.' : 'Invalid dimensions.', status) });
    const updates = await events(await h.post(undefined, streaming));
    assert.equal(updates.at(-1).type, 'error');
    assert.equal(updates.at(-1).status, status);
    assert.equal(updates.some(event => event.type === 'complete'), false);
    assert.equal(h.files.has(source), status === 503);
  }
});

test('preview generation releases the upload slot so the next image can be processed', async () => {
  const previews = deferred(), previewStarted = deferred();
  const h = harness({ slot: realSlot(), derivatives: async path => {
    if (path.includes('123-test')) { previewStarted.resolve(); await previews.promise; }
  } });
  const secondSource = 'owner/uploads/second.png';
  h.files.set(secondSource, { bytes: original, contentType: 'image/png', size: String(original.length), generation: '2' });
  const first = h.post();
  await previewStarted.promise;
  const second = await h.post(`gcs:${secondSource}`);
  assert.equal(second.status, 200);
  assert.equal(h.calls.filter(([operation]) => operation === 'prepare').length, 2);
  previews.resolve();
  assert.equal((await first).status, 200);
});

test('a stream and a JSON caller share work and one cancelled observer does not cancel the other', async () => {
  const held = deferred(), started = deferred();
  const h = harness({ prepare: async () => {
    started.resolve(); await held.promise;
    return { bytes: candidate, contentType: 'image/webp', extension: 'webp', width: 4096, height: 4096 };
  } });
  const response = await h.post(undefined, streaming);
  await started.promise;
  const json = h.post();
  await response.body.cancel();
  held.resolve();
  assert.equal((await json).status, 200);
  assert.equal(h.calls.filter(([operation]) => operation === 'prepare').length, 1);
  assert.equal(h.files.has(source), false);
});

test('disconnecting the only queued observer removes its work before decode', async () => {
  const slot = realSlot(), held = deferred();
  const active = slot(() => held.promise);
  const h = harness({ slot });
  const response = await h.post(undefined, streaming);
  await response.body.cancel();
  held.resolve();
  await active;
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.calls.some(([operation]) => operation === 'prepare'), false);
  assert.equal(h.files.has(source), true);
});

test('cleanup returns promptly for active work and can remove a queued upload', async () => {
  const held = deferred(), started = deferred();
  const h = harness({ prepare: async () => {
    started.resolve(); await held.promise;
    return { bytes: candidate, contentType: 'image/webp', extension: 'webp', width: 4096, height: 4096 };
  } });
  const active = h.post();
  await started.promise;
  const cleanup = () => new Request('https://glide/api/upload/finalize', { method: 'DELETE', body: JSON.stringify({ ref: `gcs:${source}` }) });
  assert.equal((await h.DELETE(cleanup())).status, 409);
  assert.equal(h.files.has(source), true);
  held.resolve(); await active;

  const slot = realSlot(), blocker = deferred();
  const busy = slot(() => blocker.promise);
  const queued = harness({ slot });
  const response = await queued.post(undefined, streaming);
  assert.equal((await queued.DELETE(cleanup())).status, 200);
  blocker.resolve(); await busy;
  const updates = await events(response);
  assert.equal(updates.at(-1).type, 'error');
  assert.equal(queued.calls.some(([operation]) => operation === 'prepare'), false);
  assert.equal(queued.files.has(source), false);
});
