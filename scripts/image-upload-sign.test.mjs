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
function route(user = { id: 'owner' }) {
  const signed = [];
  const { POST } = load('src/app/api/upload/sign/route.ts', {
    '@/lib/supabase/server': { createClient: async () => ({ auth: { getUser: async () => ({ data: { user } }) } }) },
    '@/lib/utils/imageUploadLimits': limits,
    '@/lib/gcs': {
      MEDIA_CACHE_CONTROL: 'private',
      getSignedUploadUrl: async (...args) => { signed.push(args); return 'https://storage/upload'; },
      getSignedReadUrl: async () => 'https://storage/read',
    },
  });
  return { signed, post: body => POST(new Request('https://glide/api/upload/sign', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  })), POST };
}

test('still-image upload signing accepts the exact cap and binds the URL to its byte length', async () => {
  const h = route();
  const response = await h.post({ contentType: 'image/png', sizeBytes: limits.IMAGE_UPLOAD_HARD_LIMIT_BYTES });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.match(body.ref, /^gcs:owner\/uploads\/.*\.png$/);
  assert.equal(h.signed.length, 1);
  assert.equal(h.signed[0][3], limits.IMAGE_UPLOAD_HARD_LIMIT_BYTES);
});

test('oversized and invalid still images never receive an upload URL', async () => {
  const h = route();
  for (const contentType of ['image/png', 'image/jpeg', 'image/webp', 'image/gif']) {
    for (const sizeBytes of [undefined, null, 0, -1, 1.5, '1000', limits.IMAGE_UPLOAD_HARD_LIMIT_BYTES + 1]) {
      const response = await h.post({ contentType, sizeBytes });
      assert.equal(response.status, sizeBytes === limits.IMAGE_UPLOAD_HARD_LIMIT_BYTES + 1 ? 413 : 400);
    }
  }
  assert.equal(h.signed.length, 0);
});

test('authentication and malformed requests fail without signing, while video and GIF behavior stays intact', async () => {
  const unauthenticated = route(null);
  assert.equal((await unauthenticated.post({ contentType: 'image/png', sizeBytes: 100 })).status, 401);
  assert.equal(unauthenticated.signed.length, 0);
  const h = route();
  assert.equal((await h.post(null)).status, 400);
  assert.equal((await h.POST(new Request('https://glide/api/upload/sign', { method: 'POST', body: '{' }))).status, 400);
  assert.equal((await h.post({ contentType: 'text/html', sizeBytes: 100 })).status, 400);
  assert.equal((await h.post({ contentType: 'constructor', sizeBytes: 100 })).status, 400);
  assert.equal(h.signed.length, 0);
  assert.equal((await h.post({ contentType: 'video/mp4' })).status, 200);
  assert.equal(h.signed.at(-1)[3], undefined);
  assert.equal((await h.post({ contentType: 'image/gif', sizeBytes: 1000 })).status, 200);
  assert.equal(h.signed.at(-1)[3], 1000);
  assert.match(h.signed.at(-1)[0], /\/refs\//);
});

test('GCS V4 signing includes exact content-length alongside optional cache headers', async () => {
  const signed = [];
  const previous = process.env.GCS_CREDENTIALS_JSON;
  delete process.env.GCS_CREDENTIALS_JSON;
  const gcs = load('src/lib/gcs.ts', {
    '@google-cloud/storage': { Storage: class {
      bucket() { return { file: () => ({ getSignedUrl: async options => { signed.push(options); return ['https://storage/upload']; } }) }; }
    } },
    '@/lib/utils/mediaUtils': {},
  });
  try {
    await gcs.getSignedUploadUrl('owner/image.png', 'image/png', 'private', 1234);
    assert.equal(signed[0].version, 'v4');
    assert.equal(signed[0].action, 'write');
    assert.deepEqual(signed[0].extensionHeaders, { 'cache-control': 'private', 'content-length': '1234' });
    await gcs.getSignedUploadUrl('owner/video.mp4', 'video/mp4');
    assert.equal(signed[1].extensionHeaders, undefined);
    await assert.rejects(gcs.getSignedUploadUrl('owner/image.png', 'image/png', undefined, 0), /positive whole number/);
    assert.equal(signed.length, 2);
  } finally {
    if (previous !== undefined) process.env.GCS_CREDENTIALS_JSON = previous;
  }
});

test('interactive finalization uses bounded storage retries without changing generation storage policy', async () => {
  const constructors = [], saves = [];
  const previous = process.env.GCS_CREDENTIALS_JSON;
  process.env.GCS_CREDENTIALS_JSON = JSON.stringify({ client_email: 'fixture@example.test', private_key: 'line1\\nline2' });
  const gcs = load('src/lib/gcs.ts', {
    '@google-cloud/storage': { Storage: class {
      constructor(options) { this.options = options; constructors.push(options); }
      bucket() { return { file: () => ({ save: async (_bytes, options) => saves.push({ policy: this.options, options }) }) }; }
    } },
    '@/lib/utils/mediaUtils': {},
  });
  try {
    await gcs.uploadToGCS(Buffer.from('regular'), 'owner/refs/regular.png', 'image/png');
    await gcs.uploadToGCS(Buffer.from('upload'), 'owner/refs/upload.png', 'image/png', { requestPolicy: 'image-upload', timeoutMs: 30_000 });
    gcs.getImageUploadBucket();
    assert.equal(constructors.length, 2, 'each policy reuses its own client');
    assert.equal(constructors[0].timeout, undefined);
    assert.equal(constructors[0].retryOptions, undefined);
    assert.equal(constructors[1].timeout, 30_000);
    assert.deepEqual(constructors[1].retryOptions, { autoRetry: true, maxRetries: 2, totalTimeout: 60, maxRetryDelay: 5 });
    assert.equal(constructors[1].credentials.private_key, 'line1\nline2');
    assert.equal(saves[0].options.timeout, undefined);
    assert.equal(saves[1].options.timeout, 30_000);
  } finally {
    if (previous === undefined) delete process.env.GCS_CREDENTIALS_JSON;
    else process.env.GCS_CREDENTIALS_JSON = previous;
  }
});
