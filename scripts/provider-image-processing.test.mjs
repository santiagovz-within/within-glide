import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import ts from 'typescript';
const require = createRequire(import.meta.url);
const sharp = require('sharp');
function load(file, dependencies = {}) {
  const loaded = { exports: {} };
  const { outputText } = ts.transpileModule(readFileSync(file, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true } });
  new Function('require', 'module', 'exports', outputText)(name => name in dependencies ? dependencies[name] : require(name), loaded, loaded.exports);
  return loaded.exports;
}
const policies = load('src/lib/providerImagePolicies.ts');
const core = () => load('src/lib/providerImageProcessing.ts', { 'server-only': {} });
const processor = core();
const sam = policies.SAM_IMAGE_POLICY;
const solid = (width, height) => sharp({ create: { width, height, channels: 3, background: '#4287ab' } });
const pixels = bytes => sharp(bytes).rotate().toColourspace('srgb').ensureAlpha().raw().toBuffer();
const custom = extra => ({ ...sam, id: 'fixture', ...extra });

test('policies distinguish observed provider caps from application budgets and exclude non-image fields', () => {
  assert.equal(sam.providerMaxBytes, 104_857_600); assert.equal(sam.limitSource, 'observed');
  assert.equal(policies.getProviderImagePolicy('alibaba/wan-3.0-prime/reference-to-video', 'reference_image_urls').providerMaxBytes, 20_000_000);
  assert.equal(policies.getProviderImagePolicy('alibaba/qwen-image-3/edit', 'image_urls').maxImages, 3);
  assert.equal(policies.getProviderImagePolicy('kling/v4/image-to-video').providerMaxBytes, 30 * 1024 * 1024);
  assert.equal(policies.getProviderImagePolicy('bytedance/seedance-2.5/us/reference-to-video', 'image_urls').maxImages, 30);
  assert.equal(policies.getProviderImagePolicy('bytedance/seedance-2.6/reference-to-video', 'image_urls').maxImages, 30);
  assert.equal(policies.getProviderImagePolicy('bytedance/seedance-2.6/image-to-video', 'end_image_url').providerMaxBytes, 30_000_000);
  assert.equal(policies.getProviderImagePolicy('openai/gpt-image-2.6/sunburst/edit', 'image_urls').maxImages, 16);
  assert.equal(policies.getProviderImagePolicy('unknown/endpoint').limitSource, 'application');
  assert.equal(policies.getProviderImagePolicy('unknown/endpoint').providerMaxBytes, undefined);
  assert.equal(policies.getProviderImagePolicy('anything', 'video_url'), undefined);
  assert.equal(policies.getProviderImagePolicy('anything', 'audio_url'), undefined);
  assert.equal(policies.getProviderImagePolicy('openai/future-edit', 'mask_url'), undefined);
  assert.deepEqual(policies.getProviderImagePolicy('fal-ai/veo3.1/reference-to-video', 'image_urls').formats, ['jpeg', 'png']);
  assert.equal(policies.getProviderImagePolicy('google/nano-banana-3/edit', 'mask_url').binaryMask, true);
  const masked = { mask_url: 'mask.png' };
  assert.equal(policies.getProviderImagePolicy('google/nano-banana-3/edit', 'image_urls.0', masked).alpha, 'opaque');
  assert.equal(policies.getProviderImagePolicy('google/nano-banana-3/edit', 'image_urls.1', masked).alpha, 'preserve');
  assert.equal(policies.getProviderImagePolicy('google/nano-banana-3/edit', 'image_urls', masked).maxImages, 14);
  assert.ok(policies.getProviderImagePolicy('kling/v4/image-to-video', 'start_frame_url'));
});

test('compatible originals are fully validated and reused without altering their bytes', async () => {
  const original = await solid(96, 64).png().toBuffer();
  const result = await processor.prepareProviderImageBytes(original, sam);
  assert.strictEqual(result.bytes, original); assert.equal(result.changed, false); assert.equal(result.lossless, true);
  assert.deepEqual([result.width, result.height, result.sourceWidth, result.sourceHeight], [96, 64, 96, 64]);
});

test('oversized PNG becomes a smaller pixel-identical WebP at exactly the same dimensions', async () => {
  const original = await solid(128, 96).png({ compressionLevel: 0 }).toBuffer();
  const result = await processor.prepareProviderImageBytes(original, custom({ maxBytes: 1000 }));
  assert.equal(result.contentType, 'image/webp'); assert.ok(result.bytes.length <= 1000);
  assert.equal(result.lossless, true); assert.equal(result.changed, true);
  assert.deepEqual([result.width, result.height], [128, 96]);
  assert.deepEqual(await pixels(result.bytes), await pixels(original));
});

test('8K-class wide images do not inherit the 8192-pixel original-upload cap', async () => {
  const original = await solid(9088, 8).png().toBuffer();
  const result = await processor.prepareProviderImageBytes(original, sam);
  assert.equal(result.width, 9088); assert.equal(result.height, 8);
  assert.strictEqual(result.bytes, original);
});

test('Qwen changes provider-copy dimensions only as required and retains the original', async () => {
  const original = await solid(4096, 2048).png().toBuffer();
  const saved = Buffer.from(original);
  const policy = policies.getProviderImagePolicy('alibaba/qwen-image-3/edit', 'image_urls');
  const result = await processor.prepareProviderImageBytes(original, policy);
  assert.deepEqual([result.width, result.height], [2048, 1024]);
  assert.equal(result.lossless, false); assert.deepEqual(original, saved);
  const tiny = await processor.prepareProviderImageBytes(await solid(256, 256).png().toBuffer(), policy);
  assert.deepEqual([tiny.width, tiny.height], [384, 384]);
  await assert.rejects(processor.prepareProviderImageBytes(await solid(4096, 256).png().toBuffer(), policy), /dimension limits/);
});

test('Kling aspect and minimum dimension rules fail without cropping or silently upscaling', async () => {
  const policy = policies.getProviderImagePolicy('kling/v4/image-to-video');
  await assert.rejects(processor.prepareProviderImageBytes(await solid(600, 100).png().toBuffer(), policy), /aspect ratio/);
  await assert.rejects(processor.prepareProviderImageBytes(await solid(128, 128).png().toBuffer(), policy), /dimension limits/);
});

test('oriented sources keep their displayed dimensions and orientation is not applied twice', async () => {
  const original = await solid(96, 64).withMetadata({ orientation: 6 }).png({ compressionLevel: 0 }).toBuffer();
  const result = await processor.prepareProviderImageBytes(original, sam);
  const metadata = await sharp(result.bytes).metadata();
  assert.deepEqual([result.width, result.height], [64, 96]);
  assert.ok(!metadata.orientation || metadata.orientation === 1);
  assert.deepEqual([metadata.width, metadata.height], [64, 96]);
  assert.equal(result.lossless, true);
  assert.deepEqual(metadata.icc, (await sharp(original).metadata()).icc);
  assert.deepEqual(await pixels(result.bytes), await pixels(original));
});

test('high-bit-depth compliant PNGs are retained at their original precision', async () => {
  const original = await solid(64, 64).toColourspace('rgb16').png().toBuffer();
  assert.equal((await sharp(original).metadata()).depth, 'ushort');
  const result = await processor.prepareProviderImageBytes(original, sam);
  assert.strictEqual(result.bytes, original); assert.equal(result.lossless, true);
});

test('transparent sources retain alpha and never become JPEG working copies', async () => {
  const raw = Buffer.alloc(64 * 64 * 4);
  for (let i = 0; i < raw.length; i += 4) { raw[i] = 17; raw[i + 1] = 83; raw[i + 2] = 210; raw[i + 3] = i % 8 ? 128 : 0; }
  const original = await sharp(raw, { raw: { width: 64, height: 64, channels: 4 } }).png({ compressionLevel: 0 }).toBuffer();
  const result = await processor.prepareProviderImageBytes(original, custom({ maxBytes: 1000 }));
  assert.notEqual(result.contentType, 'image/jpeg'); assert.equal((await sharp(result.bytes).metadata()).hasAlpha, true);
  if (result.lossless) assert.deepEqual(await pixels(result.bytes), await pixels(original));
  await assert.rejects(processor.prepareProviderImageBytes(original, policies.MASKED_BASE_IMAGE_POLICY), /opaque/);
});

test('binary masks remain lossless PNG at the same dimensions and invalid masks are rejected', async () => {
  const raw = Buffer.from([0, 255, 0, 255]);
  const original = await sharp(raw, { raw: { width: 2, height: 2, channels: 1 } }).png().toBuffer();
  const result = await processor.prepareProviderImageBytes(original, policies.BINARY_MASK_IMAGE_POLICY);
  assert.strictEqual(result.bytes, original); assert.equal(result.lossless, true); assert.equal(result.contentType, 'image/png');
  const gray = await sharp(Buffer.from([0, 127, 255, 0]), { raw: { width: 2, height: 2, channels: 1 } }).png().toBuffer();
  await assert.rejects(processor.prepareProviderImageBytes(gray, policies.BINARY_MASK_IMAGE_POLICY), /black-and-white/);
  const black = await sharp(Buffer.alloc(4), { raw: { width: 2, height: 2, channels: 1 } }).png().toBuffer();
  await assert.rejects(processor.prepareProviderImageBytes(black, policies.BINARY_MASK_IMAGE_POLICY), /editable white/);
  await assert.rejects(processor.prepareProviderImageBytes(original, custom({ ...policies.BINARY_MASK_IMAGE_POLICY, maxBytes: 1 })), /mask exceeds/);
});

test('mask/base policies reject independent geometry changes instead of breaking alignment', async () => {
  const original = await solid(4096, 2048).png().toBuffer();
  await assert.rejects(processor.prepareProviderImageBytes(original, policies.MASKED_BASE_IMAGE_POLICY), /dimension limits/);
  await assert.rejects(processor.prepareProviderImageBytes(original, policies.BINARY_MASK_IMAGE_POLICY), /dimension limits/);
});

test('corrupt/truncated payloads and impossible byte budgets fail before provider dispatch', async () => {
  const original = await solid(128, 96).png({ compressionLevel: 0 }).toBuffer();
  for (let attempt = 0; attempt < 3; attempt++) {
    await assert.rejects(processor.prepareProviderImageBytes(original.subarray(0, Math.floor(original.length / 2)), sam), /decoded/);
  }
  await assert.rejects(processor.prepareProviderImageBytes(original, custom({ maxBytes: 1 })), error => error.status === 413);
  const oversized = Buffer.alloc(1); Object.defineProperty(oversized, 'length', { value: processor.PROVIDER_IMAGE_MAX_SOURCE_BYTES + 1 });
  await assert.rejects(processor.prepareProviderImageBytes(oversized, sam), error => error.status === 413);
});

test('native processing timeouts are retryable rather than corrupt-image errors', async () => {
  const original = await solid(64, 64).png().toBuffer();
  const failing = load('src/lib/providerImageProcessing.ts', { 'server-only': {}, sharp: () => ({ timeout() { throw new Error('Image processing timeout'); } }) });
  await assert.rejects(failing.prepareProviderImageBytes(original, sam), error => error.status === 503);
});


test('Qwen converts PNG alpha to an allowed encoding without flattening transparent references', async () => {
  const original = await sharp({ create: { width: 384, height: 384, channels: 4, background: { r: 17, g: 83, b: 210, alpha: .5 } } }).png().toBuffer();
  const policy = policies.getProviderImagePolicy('alibaba/qwen-image-3/edit', 'image_urls');
  const result = await processor.prepareProviderImageBytes(original, policy);
  assert.equal(result.contentType, 'image/webp');
  assert.equal((await sharp(result.bytes).metadata()).hasAlpha, true);
  assert.deepEqual([result.width, result.height], [384, 384]);
});

test('when lossless cannot fit, a high-quality working copy meets the byte cap without resizing', async () => {
  const raw = Buffer.alloc(256 * 256 * 3); let state = 1234567;
  for (let i = 0; i < raw.length; i++) { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; raw[i] = state >>> 24; }
  const original = await sharp(raw, { raw: { width: 256, height: 256, channels: 3 } }).png().toBuffer();
  const result = await processor.prepareProviderImageBytes(original, custom({ maxBytes: 45_000 }));
  assert.ok(result.bytes.length <= 45_000);
  assert.equal(result.lossless, false);
  assert.deepEqual([result.width, result.height], [256, 256]);
  assert.notDeepEqual(await pixels(result.bytes), await pixels(original));
});
