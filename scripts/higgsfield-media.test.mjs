import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import sharp from 'sharp';
import ts from 'typescript';

const source = readFileSync(new URL('../src/lib/higgsfield/media.ts', import.meta.url), 'utf8');
const { outputText } = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
});
const ref = 'gcs:owner/refs/source.bin';
const result = 'https://cdn.higgsfield.ai/content/result?token=secret';
const large = { contentType: 'video/mp4', size: '50000001' };
class HiggsfieldError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}

function fixture(metadata = {}) {
  const state = { files: [], tools: [], requests: [], saves: [], metadata: {
    generation: '1770000000123456', contentType: 'image/png', size: '50000000', ...metadata,
  } };
  const bucket = { file(path, options) {
    state.files.push({ path, ...options });
    return {
      getMetadata: async () => [state.metadata],
      getSignedUrl: async config => { state.signed = config; return ['https://storage.googleapis.com/pinned']; },
      createReadStream(config) {
        state.streamOptions = config;
        return Readable.from([Buffer.from('pinned data')], { objectMode: false });
      },
    };
  } };
  const save = mode => async (bytes, path, mime, options) => {
    state.saves.push({ mode, bytes, path, mime, options });
    return 'gcs:' + path;
  };
  const dependencies = {
    'server-only': {}, 'node:stream': { Readable }, sharp,
    '@/lib/gcs': { getGcsBucket: () => bucket, MEDIA_CACHE_CONTROL: 'private', uploadToGCS: save('original') },
    '@/lib/mediaDerivatives': { uploadMediaToGCS: save('derivatives') },
    './mcp': { HiggsfieldError, object: x => x && typeof x === 'object' && !Array.isArray(x) ? x : {} },
  };
  const mod = { exports: {} };
  new Function('require', 'module', 'exports', 'fetch', outputText)(
    key => dependencies[key], mod, mod.exports, async (url, init) => {
      state.requests.push({ url, init });
      if (init.method === 'PUT') state.put = await new Response(init.body).text();
      return state.response ?? new Response();
    },
  );
  state.replies = {
    media_import_url: { data: { media_id: 'imported' } },
    media_upload: { uploads: [{ media_id: 'uploaded', confirmed: false, upload_url: 'https://upload.higgsfield.ai/signed' }] },
    media_confirm: { media_id: 'uploaded', success: true },
  };
  state.call = async (name, args) => {
    state.tools.push({ name, args });
    return state.replies[name];
  };
  state.import = (kind = 'image', input = ref) => mod.exports.importReference(state.call, input, kind);
  state.save = (kind = 'image', url = result) => mod.exports.saveResult('owner', 'generation', kind, url);
  return state;
}

test('URL imports are short-lived, generation-pinned and return only a confirmed media ID', async () => {
  const f = fixture();
  const start = Date.now();
  assert.equal(await f.import(), 'imported');
  assert.deepEqual(f.files, [{ path: ref.slice(4) }, { path: ref.slice(4), generation: f.metadata.generation }]);
  assert.equal(f.signed.version, 'v4');
  assert.equal(f.signed.action, 'read');
  assert.ok(f.signed.expires >= start + 600_000 && f.signed.expires <= Date.now() + 600_000);
  assert.deepEqual(f.tools, [{ name: 'media_import_url', args: { type: 'image', url: 'https://storage.googleapis.com/pinned' } }]);
  assert.equal(f.requests.length, 0);
  for (const reply of [{}, { media_id: 'https://untrusted' }, { media_id: 'x', confirmed: false }]) {
    f.replies.media_import_url = reply;
    await assert.rejects(f.import(), { status: 502 });
  }
});

test('invalid references and metadata never cross the provider boundary', async () => {
  for (const metadata of [{ contentType: 'video/mp4' }, { contentType: 'image/svg+xml' }, { contentEncoding: 'gzip' },
    { generation: '' }, { size: 0 }, { size: 'NaN' }, { size: 64 * 1024 ** 2 + 1 }]) {
    const f = fixture(metadata);
    await assert.rejects(f.import(), HiggsfieldError);
    assert.equal(f.tools.length, 0);
    assert.equal(f.signed, undefined);
  }
  const f = fixture({ ...large, size: 200 * 1024 ** 2 + 1 });
  await assert.rejects(f.import('video'), { status: 413 });
  for (const invalid of ['https://example.com/file', 'gcs:', 'gcs:owner/../file', 'gcs:owner\\file']) {
    await assert.rejects(f.import('image', invalid), { status: 400 });
  }
  assert.equal(f.files.length, 1);
  assert.equal(f.tools.length, 0);
});

test('large references stream the pinned version with no credentials and confirm only after HTTP 200', async () => {
  const f = fixture(large);
  assert.equal(await f.import('video'), 'uploaded');
  assert.deepEqual(f.tools, [
    { name: 'media_upload', args: { filename: 'reference.mp4', content_type: 'video/mp4' } },
    { name: 'media_confirm', args: { media_id: 'uploaded', type: 'video' } },
  ]);
  assert.equal(f.files[1].generation, f.metadata.generation);
  assert.equal(f.signed, undefined);
  assert.deepEqual(f.streamOptions, { decompress: false });
  assert.equal(f.put, 'pinned data');
  const { init } = f.requests[0];
  assert.equal(init.method, 'PUT');
  assert.equal(init.redirect, 'error');
  assert.deepEqual(init.headers, { 'Content-Type': 'video/mp4', 'Content-Length': large.size });
  for (const status of [201, 307, 403]) {
    const failure = fixture(large);
    failure.response = new Response(null, { status });
    await assert.rejects(failure.import('video'), { status: 502 });
    assert.equal(failure.tools.length, 1);
  }
  for (const receipt of [{}, { success: false }, { media_id: 'other' }, { status: 'failed' }]) {
    f.replies.media_confirm = receipt;
    await assert.rejects(f.import('video'), { status: 502 });
  }
});

test('PUT and result URLs reject untrusted hosts, plain HTTP, nonstandard ports and credentials before fetch', async () => {
  for (const invalid of ['http://cdn.higgsfield.ai/file', 'https://evil.higgsfield.ai.example.org/file',
    'https://cdn.higgsfield.ai:8000/file', 'https://cdn.higgsfield.ai@localhost/file',
    'https://secret@cdn.higgsfield.ai/file', 'https://169.254.169.254/', 'https://other.cloudfront.net/file',
    'https://arbitrary.s3.amazonaws.com/unverified', 'file:///etc/hosts', 'not a URL']) {
    const f = fixture(large);
    f.replies.media_upload = { media_id: 'upload', upload_url: invalid };
    await assert.rejects(f.import('video'), { status: 502 });
    await assert.rejects(f.save('image', invalid), { status: 502 });
    assert.equal(f.requests.length, 0);
    assert.equal(f.saves.length, 0);
  }
});

test('decoded images use Glide derivatives, original bytes and stable owner-scoped paths', async () => {
  for (const [format, ext] of [['png', 'png'], ['jpeg', 'jpg'], ['webp', 'webp']]) {
    const f = fixture();
    const input = await sharp({ create: { width: 12, height: 9, channels: 3, background: 'red' } }).toFormat(format).toBuffer();
    f.response = new Response(input, { headers: {
      'Content-Type': format === 'webp' ? 'application/octet-stream' : 'image/' + format, 'Content-Length': String(input.length),
    } });
    const path = 'owner/generation.' + ext;
    assert.deepEqual(await f.save(), { mediaUrl: 'gcs:' + path, width: 12, height: 9 });
    assert.deepEqual(f.saves, [{ mode: 'derivatives', path, bytes: input, mime: 'image/' + format, options: undefined }]);
    assert.equal(f.requests[0].init.redirect, 'error');
    assert.equal(f.requests[0].init.cache, 'no-store');
  }
});

test('rejects incomplete, undeclared oversized, mismatched and corrupt result data before storage', async () => {
  const bytes = await sharp({ create: { width: 200, height: 100, channels: 3, background: 'red' } }).png().toBuffer();
  const chunk = new Uint8Array(1024 ** 2);
  let cancelled = false;
  const overflow = new ReadableStream({ pull(controller) { controller.enqueue(chunk); }, cancel() { cancelled = true; } });
  for (const response of [
    new Response(bytes, { status: 206 }), new Response(null, { status: 302 }),
    new Response(bytes, { headers: { 'Content-Length': String(64 * 1024 ** 2 + 1) } }),
    new Response(bytes, { headers: { 'Content-Length': String(bytes.length + 1) } }),
    new Response(bytes, { headers: { 'Content-Type': 'image/jpeg' } }),
    new Response(bytes.subarray(0, 70)), new Response('<html>wrong</html>'), new Response(overflow),
  ]) {
    const f = fixture();
    f.response = response;
    await assert.rejects(f.save(), error => error.status === 502 && !error.message.includes('secret'));
    assert.equal(f.saves.length, 0);
  }
  assert.equal(cancelled, true);
});

function box(type, ...contents) {
  const box = Buffer.concat([Buffer.alloc(4), Buffer.from(type), ...contents]);
  box.writeUInt32BE(box.length);
  return box;
}
test('MP4 requires a video track and media data, and bypasses Fal-backed video derivatives', async () => {
  const ftyp = box('ftyp', Buffer.from('isom0000'));
  const track = handler => box('trak', box('mdia', box('hdlr', Buffer.alloc(8), Buffer.from(handler))));
  const mdat = box('mdat', Buffer.from('frames'));
  const mp4 = Buffer.concat([ftyp, box('moov', track('soun'), track('vide')), mdat]);
  const f = fixture();
  f.response = new Response(mp4, { headers: { 'Content-Type': 'video/mp4' } });
  assert.deepEqual(await f.save('video', 'https://d8j0ntlcm91z4.cloudfront.net/video.mp4'), { mediaUrl: 'gcs:owner/generation.mp4' });
  assert.deepEqual(f.saves, [{ mode: 'original', path: 'owner/generation.mp4', bytes: mp4, mime: 'video/mp4', options: { cacheControl: 'private' } }]);
  for (const invalid of [ftyp, Buffer.concat([ftyp, box('moov', track('soun')), mdat]), mp4.subarray(0, -1)]) {
    const bad = fixture();
    bad.response = new Response(invalid, { headers: { 'Content-Type': 'video/mp4' } });
    await assert.rejects(bad.save('video'), { status: 502 });
    assert.equal(bad.saves.length, 0);
  }
});
