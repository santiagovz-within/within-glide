import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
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
      ImageUploadError,
      withImageUploadProcessingSlot: operation => operation(),
      prepareLosslessImageUpload: async (bytes, contentType) => {
        calls.push(['prepare', bytes, contentType]);
        if (options.prepareError) throw options.prepareError;
        if (options.prepare) return options.prepare(bytes, contentType);
        return { bytes: candidate, contentType: 'image/webp', extension: 'webp', width: 3712, height: 3712 };
      },
    },
    '@/lib/gcs': {
      MEDIA_CACHE_CONTROL: 'private',
      getGcsBucket: () => ({ file: (path, fileOptions) => ({
        exists: async () => { calls.push(['exists', path]); return [files.has(path)]; },
        getMetadata: async () => {
          calls.push(['metadata', path]);
          if (!files.has(path)) throw new Error('Not found');
          return [{ ...files.get(path), ...options.metadata }];
        },
        download: async () => {
          calls.push(['download', path, fileOptions]);
          if (options.downloadError) throw options.downloadError;
          return [files.get(path).bytes];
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
    } },
  });
  return { calls, files, POST, DELETE, post: (ref = `gcs:${source}`) => POST(new Request('https://glide/api/upload/finalize', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ref }),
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
  assert.equal(h.files.get('owner/refs/123-test.png').bytes, original);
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
