import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import sharp from 'sharp';
import { loadTypeScript } from './helpers/load-typescript.mjs';

const alice = { userId: randomUUID() };
const bob = { userId: randomUUID() };
const picture = (width = 32, height = 20) => sharp({ create: { width, height, channels: 3, background: '#dfefee' } }).png().toBuffer();
const inline = (bytes, request_id = randomUUID()) => ({ action: 'inline', data_base64: bytes.toString('base64'), request_id });

function harness({ dns = () => ['8.8.8.8'], response } = {}) {
  const files = new Map();
  const requests = [];
  let version = 0;
  const storage = {
    file(path, options) {
      return {
        async getMetadata() {
          if (!files.has(path)) throw Object.assign(new Error('Not found'), { code: 404 });
          return [files.get(path).metadata];
        },
        async save(bytes, { metadata, preconditionOpts }) {
          assert.deepEqual(preconditionOpts, { ifGenerationMatch: 0 });
          if (files.has(path)) throw Object.assign(new Error('Already saved'), { code: 412 });
          files.set(path, { metadata: { ...metadata, size: bytes.length, generation: String(++version) }, bytes });
        },
        createReadStream(opts) {
          const { metadata, bytes } = files.get(path);
          assert.equal(options.generation, metadata.generation);
          assert.equal(opts.decompress, false);
          return Readable.from([bytes]);
        },
        async delete() {
          assert.equal(options.generation, files.get(path)?.metadata.generation);
          files.delete(path);
        },
      };
    },
  };
  const api = loadTypeScript('src/lib/mcp/uploads.ts', {
    'server-only': {},
    '@/lib/gcs': {
      getGcsBucket: () => storage, MEDIA_CACHE_CONTROL: 'private, immutable',
      getSignedUploadUrl: async (path, type, cacheControl, length) => {
        requests.push({ method: 'PUT', path, type, cacheControl, length });
        return 'https://storage.example/staging?token=secret';
      },
    },
    'node:dns/promises': { Resolver: class { async resolve4(host) { return dns(host); } } },
    'node:https': { get(url, options, done) {
      assert.equal(options.agent, false);
      assert.equal(options.family, 4);
      assert.equal(options.headers, undefined);
      options.lookup(url.hostname, {}, (error, address, family) => {
        assert.ifError(error);
        assert.equal(family, 4);
        requests.push({ method: 'GET', url, address });
      });
      const { statusCode = 200, headers = {}, bytes } = response(url);
      done(Object.assign(Readable.from(bytes ? [bytes] : []), { statusCode, headers }));
      return new EventEmitter();
    } },
  });
  return { api, files, requests };
}

test('inline transfer preserves the original pixels and bytes, and an upload ID cannot cross accounts', async () => {
  const { api, files } = harness();
  const bytes = await picture(8192, 24);
  const input = inline(bytes);
  const result = await api.uploadMcpMedia(alice, input);
  assert.equal(result.status, 'ready');
  assert.equal(result.upload_id, input.request_id);
  assert.equal(result.width, 8192);
  assert.equal(result.height, 24);
  const source = await api.resolveMcpUpload(alice, result.upload_id);
  assert.equal(source.mediaType, 'image');
  assert.ok(source.ref.startsWith(`gcs:${alice.userId}/`));
  assert.deepEqual(files.get(source.ref.slice(4)).bytes, bytes);
  await assert.rejects(api.resolveMcpUpload(bob, result.upload_id), { status: 404 });
  await assert.rejects(api.resolveMcpUpload(alice, '../another-user'), { status: 400 });
  assert.deepEqual(await api.uploadMcpMedia(alice, input), result);
  await assert.rejects(api.uploadMcpMedia(alice, inline(await picture(), input.request_id)), { status: 409 });
  assert.equal(files.size, 1);
});

test('inline imports reject spoofed media, corrupted PNGs, 8K dimension overruns and invalid encodings', async () => {
  const { api, files } = harness();
  const png = await picture();
  for (const data of [Buffer.from('<html>drive login</html>'), png.subarray(0, 40), await picture(8193, 3)]) {
    await assert.rejects(api.uploadMcpMedia(alice, inline(data)), error => [413, 415].includes(error.status));
  }
  await assert.rejects(api.uploadMcpMedia(alice, { ...inline(png), data_base64: '%%%%' }), { status: 400 });
  await assert.rejects(api.uploadMcpMedia(alice, inline(Buffer.alloc(320 * 1024 + 1))), { status: 400 });
  assert.equal(files.size, 0);
});

test('a signed PUT targets a private staging path and cannot overwrite the original after completion', async () => {
  const { api, files, requests } = harness();
  const photo = await sharp(await picture()).jpeg().withMetadata({ orientation: 6 }).toBuffer();
  const request_id = randomUUID();
  const input = { action: 'prepare', request_id, content_type: 'image/jpeg', size_bytes: photo.length };
  const result = await api.uploadMcpMedia(alice, input);
  assert.equal(result.status, 'awaiting_upload');
  assert.deepEqual(result.headers, { 'content-type': 'image/jpeg', 'content-length': String(photo.length) });
  const [signed] = requests;
  assert.equal(signed.length, photo.length);
  assert.equal(signed.type, 'image/jpeg');
  assert.ok(!signed.path.startsWith(alice.userId));
  const complete = { action: 'complete', request_id };
  await assert.rejects(api.uploadMcpMedia(alice, complete), { status: 409 });
  files.set(signed.path, { metadata: { size: photo.length, generation: '33', contentType: 'image/jpeg' }, bytes: photo });
  await assert.rejects(api.resolveMcpUpload(alice, request_id), { status: 404 });
  await assert.rejects(api.uploadMcpMedia(bob, complete), { status: 409 });
  const saved = await api.uploadMcpMedia(alice, complete);
  assert.equal(saved.width, 20);
  assert.equal(saved.height, 32);
  assert.equal(files.has(signed.path), false);
  const original = (await api.resolveMcpUpload(alice, request_id)).ref.slice(4);
  files.set(signed.path, { metadata: { size: 1, generation: '34', contentType: 'image/jpeg' }, bytes: Buffer.from('x') });
  assert.deepEqual(await api.uploadMcpMedia(alice, complete), saved);
  assert.deepEqual(await api.uploadMcpMedia(alice, input), saved);
  assert.deepEqual(files.get(original).bytes, photo);
  await assert.rejects(api.uploadMcpMedia(alice, { ...input, size_bytes: 2 }), { status: 409 });
});

test('invalid staged data cannot become an asset, even with a valid signed MIME type', async () => {
  const { api, requests, files } = harness();
  const request_id = randomUUID();
  const input = { request_id, action: 'prepare', content_type: 'image/jpeg' };
  await assert.rejects(api.uploadMcpMedia(alice, { ...input, size_bytes: 101 * 1024 * 1024 }), { status: 413 });
  const bytes = await picture();
  await api.uploadMcpMedia(alice, { ...input, size_bytes: bytes.length });
  files.set(requests[0].path, { metadata: { size: bytes.length, generation: '3', contentType: 'image/jpeg' }, bytes });
  await assert.rejects(api.uploadMcpMedia(alice, { request_id, action: 'complete' }), { status: 415 });
  await assert.rejects(api.resolveMcpUpload(alice, request_id), { status: 404 });
  assert.equal(files.size, 0);
});

test('MP4 and QuickTime require a video track and media data', async () => {
  const { api } = harness();
  function box(type, ...parts) {
    const bytes = Buffer.concat([Buffer.alloc(4), Buffer.from(type), ...parts]);
    bytes.writeUInt32BE(bytes.length);
    return bytes;
  }
  const video = (brand, handler = 'vide') => Buffer.concat([
    box('ftyp', Buffer.from(brand), Buffer.alloc(4)),
    box('moov', box('trak', box('mdia', box('hdlr', Buffer.alloc(8), Buffer.from(handler))))),
    box('mdat', Buffer.from([1, 2, 3])),
  ]);
  assert.equal((await api.uploadMcpMedia(alice, inline(video('mp42')))).content_type, 'video/mp4');
  assert.equal((await api.uploadMcpMedia(alice, inline(video('qt  ')))).content_type, 'video/quicktime');
  await assert.rejects(api.uploadMcpMedia(alice, inline(video('mp42', 'soun'))), { status: 415 });
  await assert.rejects(api.uploadMcpMedia(alice, inline(video('isom').subarray(0, -2))), { status: 415 });
});

const importLink = url => ({ action: 'import_url', request_id: randomUUID(), url });
test('public Drive file links retain a resource key and pin DNS on every hop, without forwarding credentials', async () => {
  const bytes = await picture();
  const { api, requests, files } = harness({
    dns: host => host === 'drive.usercontent.google.com' ? ['8.8.4.4'] : ['1.1.1.1'],
    response: url => url.hostname === 'drive.usercontent.google.com'
      ? { statusCode: 302, headers: { location: 'https://cdn.example.com/download?secret=sensitive' } }
      : { bytes },
  });
  const input = importLink('https://drive.google.com/file/d/clientMediaId0/view?resourcekey=originalKey&unused=token');
  const result = await api.uploadMcpMedia(alice, input);
  assert.equal(result.status, 'ready');
  assert.equal(requests[0].url.hostname, 'drive.usercontent.google.com');
  assert.equal(requests[0].url.searchParams.get('id'), 'clientMediaId0');
  assert.equal(requests[0].url.searchParams.get('resourcekey'), 'originalKey');
  assert.equal(requests[0].url.searchParams.has('unused'), false);
  assert.deepEqual(requests.map(request => request.address), ['8.8.4.4', '1.1.1.1']);
  assert.deepEqual(await api.uploadMcpMedia(alice, input), result);
  assert.equal(requests.length, 2, 'a replay does not download a potentially changed file');
  assert.doesNotMatch(JSON.stringify([result, ...Array.from(files.values(), f => f.metadata)]), /originalKey|sensitive|clientMediaId0/);
});

test('non-public links, unsafe redirects, mixed or private addresses and oversized files are refused', async () => {
  const { api, requests } = harness();
  for (const url of ['http://example.com/a', 'https://u:p@example.com', 'https://localhost', 'https://metadata.google.internal',
    'https://127.0.0.1/a', 'https://[::ffff:127.0.0.1]/', 'https://0x7f000001/', 'https://example.com:444/', 'https://drive.google.com/drive/folders/example']) {
    await assert.rejects(api.uploadMcpMedia(alice, importLink(url)), { status: 400 });
  }
  assert.equal(requests.length, 0);
  for (const ip of ['10.0.0.2', '169.254.169.254', '172.16.0.1', '192.168.0.2', '127.0.0.1', '100.64.0.1', '::1']) {
    const h = harness({ dns: () => ['8.8.8.8', ip] });
    await assert.rejects(h.api.uploadMcpMedia(alice, importLink('https://example.com')), { code: 'invalid_upload_url' });
    assert.equal(h.requests.length, 0);
  }
  const redirect = harness({ dns: host => host === 'public.example' ? ['8.8.8.8'] : ['169.254.169.254'],
    response: () => ({ statusCode: 307, headers: { location: 'https://private.example/internal' } }) });
  await assert.rejects(redirect.api.uploadMcpMedia(alice, importLink('https://public.example')), { code: 'invalid_upload_url' });
  assert.equal(redirect.requests.length, 1);
  const oversized = harness({ response: () => ({ headers: { 'content-length': String(201 * 1024 * 1024) } }) });
  await assert.rejects(oversized.api.uploadMcpMedia(alice, importLink('https://example.com')), { status: 413 });
  const { readUploadStream } = loadTypeScript('src/lib/mcp/uploadSource.ts', { 'server-only': {} });
  await assert.rejects(readUploadStream(Readable.from([Buffer.alloc(5), Buffer.alloc(6)]), 10), { status: 413 });
});

test('private Drive sign-in pages return an actionable error without exposing the URL or body', async () => {
  const { api } = harness({ response: () => ({ headers: { 'content-type': 'text/html; charset=utf-8' }, bytes: Buffer.from('private body') }) });
  await assert.rejects(api.uploadMcpMedia(alice, importLink('https://drive.google.com/open?id=privateDoc00')), error => {
    assert.equal(error.status, 422);
    assert.match(error.message, /prepare and complete/);
    assert.doesNotMatch(error.message, /private body|privateDoc00/);
    return true;
  });
});

test('staging cleanup pages once per hour, excludes active and permanent files, and pins deletes to the listed generation', async t => {
  let now = Date.parse('2026-12-17T15:00:00Z');
  t.mock.method(Date, 'now', () => now);
  const prefix = '_temporary/mcp-uploads/';
  const staged = () => `${prefix}${alice.userId}/${randomUUID()}`;
  const old = (name = staged()) => ({ name, metadata: { generation: '36', timeCreated: '2026-12-16T14:59:59Z' } });
  const abandoned = old(), replaced = old(), secondPage = old();
  const listed = [], removed = [];
  const bucket = {
    async getFiles(query) {
      listed.push(query);
      if (query.pageToken) return [[secondPage]];
      return [[abandoned, replaced, old(`${alice.userId}/mcp-uploads/${randomUUID()}`), old(`${staged()}/unexpected`),
        old(`${prefix}unrelated`), { name: staged(), metadata: { generation: '36' } },
        { name: staged(), metadata: { generation: '36', timeCreated: '2026-12-17T14:59:00Z' } }], { pageToken: 'next-page' }];
    },
    file: (name, options) => ({ async delete(settings) {
      removed.push({ name, options, settings });
      if (name === replaced.name) throw Object.assign(new Error('Generation changed'), { code: 412 });
    } }),
  };
  const { cleanupMcpUploadStaging } = loadTypeScript('src/lib/mcp/uploads.ts', {
    'server-only': {}, '@/lib/gcs': { getImageUploadBucket: () => bucket },
  });
  await Promise.all([cleanupMcpUploadStaging(), cleanupMcpUploadStaging()]);
  assert.deepEqual(listed, [{ prefix, autoPaginate: false, maxResults: 20, pageToken: undefined }]);
  assert.deepEqual(removed.map(r => r.name), [abandoned.name, replaced.name]);
  now += 60 * 60_000;
  await cleanupMcpUploadStaging();
  assert.equal(listed[1].pageToken, 'next-page');
  assert.deepEqual(removed.map(r => r.name), [abandoned.name, replaced.name, secondPage.name]);
  for (const item of removed) {
    assert.deepEqual(item.options, { preconditionOpts: { ifGenerationMatch: '36' } });
    assert.deepEqual(item.settings, { ignoreNotFound: true });
  }
});

test('storage cleanup failures never fail the job runner or expose signed URLs', async t => {
  const logs = [];
  t.mock.method(console, 'error', message => logs.push(message));
  const { cleanupMcpUploadStaging } = loadTypeScript('src/lib/mcp/uploads.ts', {
    'server-only': {}, '@/lib/gcs': { getImageUploadBucket: () => ({
      getFiles: async () => { throw new Error('signedUrl=sensitive'); },
    }) },
  });
  await cleanupMcpUploadStaging();
  assert.equal(logs.length, 1);
  assert.doesNotMatch(logs[0], /sensitive/);
});
