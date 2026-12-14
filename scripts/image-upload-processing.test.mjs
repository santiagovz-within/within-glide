import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import ts from 'typescript';

const require = createRequire(import.meta.url);
const sharp = require('sharp');
function load(file, dependencies = {}) {
  const loaded = { exports: {} };
  const { outputText } = ts.transpileModule(readFileSync(file, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  });
  new Function('require', 'module', 'exports', outputText)(name => name in dependencies ? dependencies[name] : require(name), loaded, loaded.exports);
  return loaded.exports;
}
const limits = load('src/lib/utils/imageUploadLimits.ts');
function processor(overrides = {}) {
  return load('src/lib/imageUploadProcessing.ts', {
    'server-only': {}, '@/lib/utils/imageUploadLimits': limits, ...overrides,
  });
}
const processing = processor();
const solid = (width, height, color = '#4287ab') => sharp({ create: { width, height, channels: 3, background: color } });
const decoded = bytes => sharp(bytes).ensureAlpha().raw().toBuffer();

function crc32(data) {
  let crc = 0xffffffff;
  for (const byte of data) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

test('100 MB limit rejects original bytes before calling the decoder', async () => {
  let decodes = 0;
  const helper = processor({ sharp: () => { decodes++; throw new Error('Should not decode'); } });
  assert.equal(limits.IMAGE_UPLOAD_HARD_LIMIT_BYTES, 100 * 1024 * 1024);
  const tooLarge = Buffer.allocUnsafe(limits.IMAGE_UPLOAD_HARD_LIMIT_BYTES + 1);
  await assert.rejects(helper.prepareLosslessImageUpload(tooLarge, 'image/png'), error => error.status === 413 && /100 MB/.test(error.message));
  assert.equal(decodes, 0);
});

test('size boundary is inclusive and accepted images never gain pixels or exceed the original bytes', async () => {
  const input = await solid(128, 96).png({ compressionLevel: 0 }).toBuffer();
  const helper = processor({ '@/lib/utils/imageUploadLimits': { ...limits, IMAGE_UPLOAD_HARD_LIMIT_BYTES: input.length } });
  const output = await helper.prepareLosslessImageUpload(input, 'image/png');
  assert.deepEqual([output.width, output.height], [128, 96]);
  assert.ok(output.bytes.length <= input.length);
  assert.equal(output.contentType, 'image/webp');
  assert.deepEqual(await decoded(output.bytes), await decoded(input));
});

test('8K edge is accepted at native dimensions and larger dimensions are rejected', async () => {
  const edge = await solid(8192, 1).png().toBuffer();
  const result = await processing.prepareLosslessImageUpload(edge, 'image/png');
  assert.deepEqual([result.width, result.height], [8192, 1]);
  const wide = await solid(8193, 1).png().toBuffer();
  await assert.rejects(processing.prepareLosslessImageUpload(wide, 'image/png'), error => error.status === 413 && /8K/.test(error.message));
  const tall = await solid(1, 8193).png().toBuffer();
  await assert.rejects(processing.prepareLosslessImageUpload(tall, 'image/png'), error => error.status === 413);
});

test('rejects MIME mismatch, unsupported format, missing dimensions and truncated payloads', async () => {
  const input = await solid(128, 128).png({ compressionLevel: 0 }).toBuffer();
  await assert.rejects(processing.prepareLosslessImageUpload(input, 'image/jpeg'), /do not match/);
  await assert.rejects(processing.prepareLosslessImageUpload(input, 'image/gif'), error => error.status === 415);
  await assert.rejects(processing.prepareLosslessImageUpload(input.subarray(0, 8), 'image/png'), /decoded/);
  await assert.rejects(processing.prepareLosslessImageUpload(input.subarray(0, Math.floor(input.length / 2)), 'image/png'), /decoded/);
});

test('APNG animation markers are rejected rather than flattened to a still image', async () => {
  const input = await solid(4, 4).png().toBuffer();
  const control = Buffer.alloc(20);
  control.writeUInt32BE(8, 0); control.write('acTL', 4); control.writeUInt32BE(2, 8);
  control.writeUInt32BE(crc32(control.subarray(4, 16)), 16);
  const animated = Buffer.concat([input.subarray(0, 33), control, input.subarray(33)]);
  await assert.rejects(processing.prepareLosslessImageUpload(animated, 'image/png'), /Animated/);
});

test('lossless conversion preserves ICC profile, EXIF orientation, dimensions and decoded pixels', async () => {
  const input = await solid(128, 96).withMetadata({ orientation: 6 }).png({ compressionLevel: 0 }).toBuffer();
  const output = await processing.prepareLosslessImageUpload(input, 'image/png');
  assert.equal(output.contentType, 'image/webp');
  const before = await sharp(input).metadata(), after = await sharp(output.bytes).metadata();
  assert.equal(after.orientation, 6);
  assert.deepEqual([after.width, after.height], [before.width, before.height]);
  assert.deepEqual(after.icc, before.icc);
  assert.deepEqual(await decoded(output.bytes), await decoded(input));
});

test('16-bit images keep their original encoding and precision', async () => {
  const input = await solid(64, 64).toColourspace('rgb16').png({ compressionLevel: 0 }).toBuffer();
  assert.equal((await sharp(input).metadata()).depth, 'ushort');
  const output = await processing.prepareLosslessImageUpload(input, 'image/png');
  assert.strictEqual(output.bytes, input);
  assert.equal(output.contentType, 'image/png');
  assert.equal((await sharp(output.bytes).metadata()).depth, 'ushort');
});

test('transparent hidden RGB is retained when libwebp would alter it', async () => {
  const pixels = Buffer.alloc(64 * 64 * 4);
  for (let offset = 0; offset < pixels.length; offset += 4) {
    pixels[offset] = 17; pixels[offset + 1] = 83; pixels[offset + 2] = 210;
    pixels[offset + 3] = offset % 8 ? 128 : 0;
  }
  const input = await sharp(pixels, { raw: { width: 64, height: 64, channels: 4 } }).png({ compressionLevel: 0 }).toBuffer();
  const output = await processing.prepareLosslessImageUpload(input, 'image/png');
  assert.strictEqual(output.bytes, input);
  assert.deepEqual(await decoded(output.bytes), pixels);
});

test('retains compact JPEG originals when a real lossless WebP candidate is larger', async () => {
  const pixels = Buffer.alloc(64 * 64 * 3);
  let state = 1234567;
  for (let i = 0; i < pixels.length; i++) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    pixels[i] = state >>> 24;
  }
  const input = await sharp(pixels, { raw: { width: 64, height: 64, channels: 3 } }).jpeg({ quality: 20 }).toBuffer();
  const candidate = await sharp(input).keepMetadata().webp({ lossless: true, effort: 4 }).toBuffer();
  assert.ok(candidate.length > input.length);
  const output = await processing.prepareLosslessImageUpload(input, 'image/jpeg');
  assert.strictEqual(output.bytes, input);
  assert.equal(output.extension, 'jpg');
});

test('existing WebP uploads retain their decoded pixels', async () => {
  const input = await solid(64, 64).webp({ lossless: true }).toBuffer();
  const output = await processing.prepareLosslessImageUpload(input, 'image/webp');
  assert.ok(output.bytes.length <= input.length);
  assert.equal(output.contentType, 'image/webp');
  assert.deepEqual(await decoded(output.bytes), await decoded(input));
});

test('encoder failure preserves the validated original', async () => {
  const input = await solid(64, 64).png().toBuffer();
  const helper = processor({ sharp: (bytes, options) => {
    const image = sharp(bytes, options);
    image.keepMetadata = () => { throw new Error('Encoder unavailable'); };
    return image;
  } });
  assert.strictEqual((await helper.prepareLosslessImageUpload(input, 'image/png')).bytes, input);
});

test('processing slot serializes operations and releases after failures', async () => {
  const helper = processor();
  const events = [];
  let release;
  const held = new Promise(resolve => { release = resolve; });
  const first = helper.withImageUploadProcessingSlot(async () => { events.push('first-start'); await held; events.push('first-end'); throw new Error('Failed'); });
  const failed = assert.rejects(first, /Failed/);
  const second = helper.withImageUploadProcessingSlot(async () => { events.push('second'); return 42; });
  await Promise.resolve(); await Promise.resolve();
  assert.deepEqual(events, ['first-start']);
  release(); await failed;
  assert.equal(await second, 42);
  assert.deepEqual(events, ['first-start', 'first-end', 'second']);
});

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

test('queued uploads report FIFO positions and cancellation reindexes without running cancelled work', async () => {
  const helper = processor();
  const held = deferred(), controller = new AbortController();
  const positions = [], events = [];
  const active = helper.withImageUploadProcessingSlot(() => held.promise);
  const cancelled = helper.withImageUploadProcessingSlot(async () => { events.push('cancelled'); }, { signal: controller.signal });
  const cancelledAssertion = assert.rejects(cancelled, error => error.status === 499);
  const next = helper.withImageUploadProcessingSlot(async () => events.push('next'), { onQueuePosition: position => positions.push(position) });
  assert.deepEqual(positions, [2]);
  controller.abort();
  await cancelledAssertion;
  assert.deepEqual(positions, [2, 1]);
  held.resolve();
  await Promise.all([active, next]);
  assert.deepEqual(events, ['next']);
});

test('a queue deadline removes the waiting request without releasing the active operation', async () => {
  const helper = processor();
  const held = deferred(), events = [];
  const active = helper.withImageUploadProcessingSlot(async () => { await held.promise; events.push('active-finished'); });
  await assert.rejects(helper.withImageUploadProcessingSlot(async () => events.push('expired'), { waitTimeoutMs: 5 }), error => error.status === 503);
  const next = helper.withImageUploadProcessingSlot(async () => events.push('next'));
  assert.deepEqual(events, []);
  held.resolve();
  await Promise.all([active, next]);
  assert.deepEqual(events, ['active-finished', 'next']);
});

test('waiting queue is bounded and an already-aborted caller never starts', async () => {
  const helper = processor(), held = deferred();
  const active = helper.withImageUploadProcessingSlot(() => held.promise);
  const waiting = Array.from({ length: 16 }, () => helper.withImageUploadProcessingSlot(async () => true));
  await assert.rejects(helper.withImageUploadProcessingSlot(async () => assert.fail('overflow must not start')), error => error.status === 503);
  await assert.rejects(helper.withImageUploadProcessingSlot(async () => assert.fail('aborted must not start'), { signal: AbortSignal.abort() }), error => error.status === 499);
  held.resolve();
  await Promise.all([active, ...waiting]);
});

test('native validation timeout is retryable and never mislabels a valid image as corrupt', async () => {
  const input = await solid(64, 64).png().toBuffer();
  const helper = processor({ sharp: (bytes, options) => {
    const image = sharp(bytes, options);
    image.raw = () => { throw new Error('Image processing timeout'); };
    return image;
  } });
  await assert.rejects(helper.prepareLosslessImageUpload(input, 'image/png'), error => error.status === 503 && /took too long/.test(error.message));
});
