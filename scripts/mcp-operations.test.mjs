import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { loadTypeScript } from './helpers/load-typescript.mjs';

const cache = new Map();
const load = name => loadTypeScript('src/lib/mcp/' + name + '.ts', {}, cache);
const { ProcessImageInputSchema: image, ProcessVideoInputSchema: video, MediaReferenceSchema: reference, MCP_RUN_MODELS } = load('mediaSchemas');
const { buildMcpImageOperation: imageJob, buildMcpVideoOperation: videoJob } = load('operations');
const request = { request_id: randomUUID(), flow_id: randomUUID(), operation: 'generate', prompt: 'A product shot' };
const upload = () => ({ upload_id: randomUUID() });
const asset = () => ({ asset_id: randomUUID() });
const node = media_type => ({ source: { flow_id: randomUUID(), node_id: 'source', media_type } });

test('existing requests parse identically so their original request hashes remain valid', () => {
  assert.deepEqual(image.parse(request), { ...request, aspect_ratio: '1:1', resolution: '1K', scale_factor: 2 });
  const existing = { ...request, ...asset() };
  assert.deepEqual(video.parse(existing), { ...existing, aspect_ratio: '16:9', duration_seconds: 5, scale_factor: 2 });
  assert.equal(imageJob(image.parse(request)).endpoint, 'google/nano-banana-3');
  const original = videoJob(video.parse(existing), 'source');
  assert.equal(original.model, 'seedance-2');
  assert.equal(original.endpoint, 'bytedance/seedance-2.0/us/image-to-video');
  assert.deepEqual(original.input, { prompt: request.prompt, image_url: 'source', duration: '5', generate_audio: false, resolution: '720p' });
  assert.equal(video.safeParse(request).success, false);
});

test('one user-owned reference per slot, no raw URLs, no invalid or ambiguous sources', () => {
  for (const value of [upload(), asset(), node('image'), node('video')]) assert.equal(reference.safeParse(value).success, true);
  for (const value of [{}, { url: 'https://example.com' }, { ...node('image'), ...asset() }, { ...upload(), ...asset() }, { upload_id: 'invalid' }]) {
    assert.equal(reference.safeParse(value).success, false);
  }
  for (const value of [{ ...upload() }, { reference_images: [asset()] }, { qa_reference_images: [node('video')] },
    { operation: 'edit', ...upload(), reference_images: [node('video')] }, { ...upload(), ...asset(), operation: 'edit' },
    { review_before_save: false, qa_reference_images: [upload()] }]) {
    assert.equal(image.safeParse({ ...request, ...value }).success, false);
  }
  for (const variant_count of [0, 1.5, 5, '2']) {
    assert.equal(image.safeParse({ ...request, variant_count }).success, false);
    assert.equal(video.safeParse({ ...request, ...upload(), variant_count }).success, false);
  }
});

test('image edits preserve primary, product and style order without sending QA-only images or embedding signed links in the node', () => {
  const input = image.parse({ ...request, operation: 'edit', ...upload(), reference_images: [asset(), node('image')],
    variant_count: 4, resolution: '8K', qa_reference_images: [upload()], review_before_save: true });
  const job = imageJob(input, 'signed-scene', ['signed-product', 'signed-style']);
  assert.equal(job.endpoint, 'google/nano-banana-3/edit');
  assert.deepEqual(job.input, { prompt: request.prompt, aspect_ratio: '1:1', resolution: '8K', output_format: 'png',
    image_urls: ['signed-scene', 'signed-product', 'signed-style'] });
  assert.equal(job.nodeData.imagePortCount, 3);
  assert.equal(job.nodeData.numImages, 1);
  assert.doesNotMatch(JSON.stringify(job.nodeData), /signed-/);
  assert.throws(() => imageJob(input, 'signed-scene', ['signed-product']), /Resolve all/);
});

test('every listed image model can generate and accepts only its supported references and edits', () => {
  for (const { id: model, max_images_including_source: maximum, supports_edit: editable } of MCP_RUN_MODELS.image) {
    const generated = imageJob(image.parse({ ...request, model }));
    assert.equal(generated.model, model);
    if (!editable) {
      assert.equal(image.safeParse({ ...request, operation: 'edit', ...asset(), model }).success, false);
      const style = image.parse({ ...request, model, reference_images: Array.from({ length: maximum }, upload) });
      assert.equal(imageJob(style, undefined, style.reference_images.map((_, i) => 'style-' + i)).nodeData.imagePortCount, maximum);
      continue;
    }
    const edit = { ...request, operation: 'edit', ...asset(), model, reference_images: Array.from({ length: maximum - 1 }, upload) };
    const edited = imageJob(image.parse(edit), 'scene', edit.reference_images.map((_, index) => 'product-' + index));
    assert.equal(edited.model, model);
    assert.equal(edited.input.image_urls.length, maximum);
    assert.equal(edited.nodeData.model, model);
    assert.notEqual(generated.endpoint, edited.endpoint);
    assert.equal(image.safeParse({ ...edit, reference_images: [...edit.reference_images, upload()] }).success, false);
  }
  assert.equal(MCP_RUN_MODELS.image.find(m => m.id === 'seedream-5').name, 'Seedream 5 Pro');
  const generated = imageJob(image.parse({ ...request, model: 'seedream-5' }));
  assert.equal(generated.endpoint, 'bytedance/seedream/v5/pro/text-to-image');
  assert.deepEqual(generated.input, { prompt: request.prompt, image_size: { width: 1024, height: 1024 } });
  const seedream = imageJob(image.parse({ ...request, operation: 'edit', ...asset(), model: 'seedream-5', aspect_ratio: '16:9' }), 'scene');
  assert.equal(seedream.endpoint, 'bytedance/seedream/v5/pro/edit');
  const { width, height } = seedream.input.image_size;
  assert.ok(width * height >= 921600 && width * height <= 4624220);
  assert.ok(Math.abs(width / height - 16 / 9) < 0.03);
  assert.equal('aspect_ratio' in seedream.input, false);
  assert.equal('resolution' in seedream.input, false);
  for (const options of [{ model: 'seedream-5', resolution: '8K' }, { model: 'qwen-image-3', aspect_ratio: '5:4' },
    { model: 'arbitrary-provider' }, { operation: 'upscale', ...asset(), model: 'nano-banana-3' }]) {
    assert.equal(image.safeParse({ ...request, ...options }).success, false);
  }
});

test('Muse generates and edits at provider-aligned sizes and limits formats to the selected model', () => {
  const model = 'muse-image-2-0';
  const entry = MCP_RUN_MODELS.image.find(m => m.id === model);
  assert.deepEqual(entry.output_formats, ['png', 'jpeg', 'webp']);
  assert.equal(entry.max_images_including_source, 10);
  const generated = imageJob(image.parse({ ...request, model }));
  assert.equal(generated.endpoint, 'meta/muse-image-2');
  assert.deepEqual(generated.input, { prompt: request.prompt, image_size: { width: 1024, height: 1024 }, output_format: 'png' });
  for (const output_format of entry.output_formats) {
    const edit = image.parse({ ...request, model, operation: 'edit', ...asset(), reference_images: [upload()],
      prompt: 'Place @Image2 in @Image1', output_format, aspect_ratio: '4:5', resolution: '2K' });
    const job = imageJob(edit, 'scene', ['product']);
    assert.equal(job.endpoint, 'meta/muse-image-2/edit');
    assert.deepEqual(job.input, { prompt: edit.prompt, image_size: { width: 1632, height: 2048 }, output_format, image_urls: ['scene', 'product'] });
    assert.equal(job.nodeData.outputFormat, output_format);
  }
  for (const extra of [{ quality: 'high' }, { output_format: 'gif' }, { resolution: '4K' }, { aspect_ratio: '8:1' },
    { model: 'seedream-5', output_format: 'webp' }, { model: 'gpt-image-2-6', output_format: 'webp' }]) {
    assert.equal(image.safeParse({ ...request, model, ...extra }).success, false);
  }
});

test('Seedance 2.6 Flash supports text or frames and rejects invalid jobs before submission', () => {
  const base = { ...request, model: 'seedance-2-6-flash' };
  const entry = MCP_RUN_MODELS.video.find(m => m.id === base.model);
  assert.equal(entry.name, 'Seedance 2.6 Flash');
  assert.equal(entry.supports_text_to_video && entry.supports_end_frame && entry.supports_audio, true);
  assert.deepEqual(entry.duration_seconds, Array.from({ length: 27 }, (_, i) => i + 4));
  assert.deepEqual(entry.resolutions, ['720p', '1080p']);
  const text = videoJob(video.parse(base));
  assert.equal(text.endpoint, 'bytedance/seedance-2.6/flash/text-to-video');
  assert.deepEqual(text.input, { prompt: base.prompt, aspect_ratio: '16:9', duration: '5', resolution: '720p', generate_audio: true });
  const framed = video.parse({ ...base, ...upload(), end_frame: asset(), prompt: undefined, video_resolution: '1080p', duration_seconds: 30, generate_audio: false });
  assert.throws(() => videoJob(framed), /source/);
  assert.throws(() => videoJob(framed, 'first'), /both start and end/);
  const job = videoJob(framed, 'first', [], [], 'last');
  assert.equal(job.endpoint, 'bytedance/seedance-2.6/flash/image-to-video');
  assert.deepEqual(job.input, { prompt: '', image_url: 'first', end_image_url: 'last', duration: '30', resolution: '1080p', generate_audio: false });
  assert.equal(job.nodeData.aspectRatio, '16:9');
  for (const extra of [{ duration_seconds: 3 }, { duration_seconds: 4.5 }, { duration_seconds: 31 }, { video_resolution: '4k' },
    { video_resolution: '480p' }, { aspect_ratio: 'auto' }, { prompt: '' }, { end_frame: upload() },
    { ...upload(), end_frame: node('video') }, { operation: 'reference', reference_images: [upload()] }]) {
    assert.equal(video.safeParse({ ...base, ...extra }).success, false);
  }
});

test('Seedance start-frame generation is distinct from reference-to-video and uses the correct endpoint fields', () => {
  for (const [model, version] of [['seedance-2', '2.0'], ['seedance-2-5', '2.5']]) {
    const start = videoJob(video.parse({ ...request, ...upload(), model, duration_seconds: 8, generate_audio: true, video_resolution: '1080p' }), 'photo');
    assert.equal(start.endpoint, 'bytedance/seedance-' + version + '/us/image-to-video');
    assert.deepEqual(start.input, { image_url: 'photo', prompt: request.prompt, duration: '8', resolution: '1080p', generate_audio: true });
    assert.equal(start.targetHandle, 'start_frame');
    const input = video.parse({ ...request, model, operation: 'reference', prompt: 'Animate @image2 in @Image1 following @video1',
      reference_images: [asset(), upload()], reference_videos: [node('video')], aspect_ratio: '9:16', variant_count: 2 });
    const motion = videoJob(input, undefined, ['scene', 'pack'], ['clip']);
    assert.equal(motion.endpoint, 'bytedance/seedance-' + version + '/us/reference-to-video');
    assert.equal(motion.input.prompt, 'Animate @Image2 in @Image1 following @Video1');
    assert.equal(motion.input.aspect_ratio, '9:16');
    assert.deepEqual(motion.input.image_urls, ['scene', 'pack']);
    assert.deepEqual(motion.input.video_urls, ['clip']);
    assert.equal(motion.input.task, model === 'seedance-2-5' ? 'reference' : undefined);
    assert.equal(motion.nodeType, 'referenceVideoNode');
    assert.equal(motion.targetHandle, 'reference_images');
    assert.equal(motion.nodeData.referenceDuration, 5);
    assert.equal(motion.nodeData.videoResolution, '720p');
    assert.equal('start_image_url' in motion.input, false);
  }
});

test('reference video accepts clips alone and rejects invalid source combinations, tags, counts and model settings', () => {
  const base = { ...request, operation: 'reference', reference_videos: [upload()] };
  const clip = videoJob(video.parse(base), undefined, [], ['clip']);
  assert.equal(clip.targetHandle, 'reference_videos');
  assert.equal(clip.model, 'seedance-2-5');
  assert.throws(() => videoJob(video.parse({ ...base, prompt: 'Follow @Image2' }), undefined, [], ['clip']), error =>
    error.code === 'invalid_input' && error.status === 400 && /no connected image/.test(error.message));
  for (const options of [{ ...asset() }, { reference_videos: undefined }, { operation: 'generate', ...upload() },
    { model: 'seedance-2-6-flash' }, { reference_images: [node('video')] }, { reference_videos: [node('image')] },
    { model: 'seedance-2', reference_images: Array.from({ length: 10 }, upload) },
    { model: 'seedance-2', reference_videos: Array.from({ length: 4 }, upload) },
    { model: 'seedance-2', duration_seconds: 20 }, { duration_seconds: 7 }]) {
    assert.equal(video.safeParse({ ...base, ...options }).success, false);
  }
  assert.equal(video.safeParse({ ...request, ...upload(), video_resolution: '480p' }).success, false);
  assert.equal(video.safeParse({ ...request, ...upload(), aspect_ratio: 'auto' }).success, false);
  assert.equal(video.safeParse({ ...request, ...upload(), operation: 'upscale', model: 'seedance-2' }).success, false);
});
