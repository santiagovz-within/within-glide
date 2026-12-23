import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { loadTypeScript } from './helpers/load-typescript.mjs';

const cache = new Map();
const load = name => loadTypeScript(`src/lib/mcp/${name}.ts`, {}, cache);
const { ProcessVideoInputSchema: video, MCP_RUN_MODELS } = load('mediaSchemas');
const { buildMcpVideoOperation: build } = load('operations');
const { buildMcpNode, editableNodeSettings } = load('flowSchema');
const base = { request_id: randomUUID(), flow_id: randomUUID(), operation: 'generate', prompt: 'Orbit the product' };
const kling = { ...base, model: 'kling-4' };
const veo = { ...base, model: 'veo-3-1' };
const seedance26 = { ...base, model: 'seedance-2-6' };
const image = () => ({ upload_id: randomUUID() });
const clip = () => ({ source: { flow_id: base.flow_id, node_id: 'clip', media_type: 'video' } });

function checkCanvas(job) {
  assert.doesNotMatch(JSON.stringify(job.nodeData), /signed-/);
  const node = { id: 'output', type: job.nodeType, data: job.nodeData };
  const rebuilt = buildMcpNode({ id: node.id, type: node.type, settings: editableNodeSettings(node) });
  assert.equal(rebuilt.data.model, job.model);
  assert.equal(rebuilt.data.videoResolution, job.input.resolution);
  assert.equal(rebuilt.data.duration ?? rebuilt.data.referenceDuration, Number.parseInt(job.input.duration, 10));
}

test('Seedance 2.6 offers 4K text, start and end frames, and ordered references through distinct endpoints', () => {
  const generate = MCP_RUN_MODELS.video.find(m => m.id === seedance26.model);
  const reference = MCP_RUN_MODELS.reference_video.find(m => m.id === seedance26.model);
  assert.equal(generate.name, 'Seedance 2.6');
  assert.deepEqual(generate.start_frame_aspect_ratios, ['auto']);
  for (const mode of [generate, reference]) {
    assert.deepEqual(mode.duration_seconds, Array.from({ length: 27 }, (_, i) => i + 4));
    assert.deepEqual(mode.resolutions, ['720p', '1080p', '4k']);
    assert.equal(mode.supports_audio && mode.default_audio, true);
  }
  assert.deepEqual(build(video.parse(seedance26)).input, {
    prompt: base.prompt, aspect_ratio: '16:9', duration: '5', resolution: '720p', generate_audio: true,
  });
  const request = { ...seedance26, video_resolution: '4k' };
  const text = build(video.parse({ ...request, aspect_ratio: '21:9', duration_seconds: 4 }));
  assert.equal(text.endpoint, 'bytedance/seedance-2.6/text-to-video');
  assert.deepEqual(text.input, { prompt: base.prompt, aspect_ratio: '21:9', duration: '4', resolution: '4k', generate_audio: true });
  checkCanvas(text);
  const frames = video.parse({ ...request, ...image(), end_frame: image(), prompt: undefined, duration_seconds: 30, generate_audio: false });
  assert.equal(frames.aspect_ratio, 'auto');
  assert.throws(() => build(frames), /source/);
  assert.throws(() => build(frames, 'signed-start'), /both start and end/);
  const motion = build(frames, 'signed-start', [], [], 'signed-end');
  assert.equal(motion.endpoint, 'bytedance/seedance-2.6/image-to-video');
  assert.deepEqual(motion.input, {
    prompt: '', image_url: 'signed-start', end_image_url: 'signed-end', duration: '30', resolution: '4k', generate_audio: false,
  });
  checkCanvas(motion);
  const refs = { ...request, operation: 'reference', reference_images: [image(), image()], reference_videos: [clip()] };
  const mixed = build(video.parse({ ...refs, prompt: '@image2 follows @Video1 in @Image1', duration_seconds: 17, aspect_ratio: '9:16' }),
    undefined, ['signed-first', 'signed-second'], ['signed-clip']);
  assert.equal(mixed.endpoint, 'bytedance/seedance-2.6/reference-to-video');
  assert.deepEqual(mixed.input, {
    prompt: '@Image2 follows @Video1 in @Image1', task: 'reference', image_urls: ['signed-first', 'signed-second'], video_urls: ['signed-clip'],
    duration: '17', resolution: '4k', aspect_ratio: '9:16', generate_audio: true,
  });
  checkCanvas(mixed);
  for (const invalid of [
    { ...request, prompt: undefined }, { ...request, end_frame: image() }, { ...request, duration_seconds: 3 }, { ...request, video_resolution: '480p' },
    { ...refs, ...image() }, { ...refs, end_frame: image() }, { ...refs, duration_seconds: 31 }, { ...refs, video_resolution: '480p' },
  ]) assert.equal(video.safeParse(invalid).success, false);
});

test('Kling 4 uses separate text and start-frame payloads and preserves optional end frames', () => {
  const text = build(video.parse(kling));
  assert.equal(text.endpoint, 'kling/v4/text-to-video');
  assert.deepEqual(text.input, { prompt: base.prompt, duration: 5, resolution: '1080p', aspect_ratio: '16:9' });
  assert.equal(text.targetHandle, undefined);
  checkCanvas(text);
  const wide = build(video.parse({ ...kling, aspect_ratio: '21:9', duration_seconds: 3 }));
  assert.equal(wide.input.aspect_ratio, '21:9');
  assert.equal(wide.input.duration, 3);
  const start = video.parse({ ...kling, ...image() });
  assert.throws(() => build(start), /source/i);
  assert.deepEqual(build(start, 'signed-start').input, {
    prompt: base.prompt, duration: 5, resolution: '1080p', start_image_url: 'signed-start',
  });
  const frames = video.parse({ ...kling, ...image(), prompt: undefined, end_frame: image(), duration_seconds: 30, video_resolution: '720p' });
  assert.throws(() => build(frames, 'signed-start'), /frames/i);
  const job = build(frames, 'signed-start', [], [], 'signed-end');
  assert.equal(job.endpoint, 'kling/v4/image-to-video');
  assert.deepEqual(job.input, {
    prompt: '', duration: 30, resolution: '720p', start_image_url: 'signed-start', end_image_url: 'signed-end',
  });
  assert.equal(job.targetHandle, 'start_frame');
  checkCanvas(job);
});

test('Veo text and start-frame jobs encode seconds, audio, aspect ratio and negative prompt', () => {
  for (const useImage of [false, true]) {
    const request = useImage ? { ...veo, ...image() } : veo;
    const start = useImage ? 'signed-start' : undefined;
    const source = useImage ? { image_url: start } : {};
    const job = build(video.parse(request), start);
    assert.equal(job.endpoint, useImage ? 'fal-ai/veo3.1/image-to-video' : 'fal-ai/veo3.1');
    assert.deepEqual(job.input, {
      prompt: base.prompt, duration: '8s', resolution: '720p', aspect_ratio: useImage ? 'auto' : '16:9', generate_audio: true, ...source,
    });
    assert.equal(job.targetHandle, useImage ? 'start_frame' : undefined);
    assert.equal(job.nodeData.aspectRatio, '16:9');
    checkCanvas(job);
    if (useImage) assert.throws(() => build(video.parse(request)), /source/i);
    for (const duration of [4, 6, 8]) for (const resolution of ['720p', '1080p', '4k']) {
      const custom = build(video.parse({ ...request, aspect_ratio: '9:16', duration_seconds: duration, video_resolution: resolution,
        generate_audio: false, negative_prompt: 'blur' }), start);
      assert.deepEqual(custom.input, {
        prompt: base.prompt, duration: `${duration}s`, resolution, aspect_ratio: '9:16', generate_audio: false, negative_prompt: 'blur', ...source,
      });
      assert.equal(custom.nodeData.generateAudio, false);
      checkCanvas(custom);
    }
  }
});

test('reference jobs compile ordered image and video tags for each provider', () => {
  const refs = { operation: 'reference', reference_images: [image(), image()] };
  const urls = ['signed-first', 'signed-second'];
  const mix = video.parse({ ...kling, ...refs, prompt: '@image2 follows @Video1 in @Image1', reference_videos: [clip()] });
  const motion = build(mix, undefined, urls, ['signed-clip']);
  assert.equal(motion.endpoint, 'kling/v4/reference-to-video');
  assert.deepEqual(motion.input, {
    prompt: '@Image2 follows @Video1 in @Image1', image_urls: urls, video_urls: ['signed-clip'],
    aspect_ratio: '16:9', resolution: '1080p', duration: 5,
  });
  assert.equal(motion.nodeData.prompt, '@image2 follows @video1 in @image1');
  checkCanvas(motion);
  const stills = video.parse({ ...veo, ...refs, prompt: '@Image2 beside @image1', aspect_ratio: '9:16' });
  const subject = build(stills, undefined, urls);
  assert.equal(subject.endpoint, 'fal-ai/veo3.1/reference-to-video');
  assert.deepEqual(subject.input, {
    prompt: 'Image 2 beside Image 1', image_urls: urls, aspect_ratio: '9:16', resolution: '720p', duration: '8s', generate_audio: true,
  });
  checkCanvas(subject);
  assert.throws(() => build(stills, undefined, urls.slice(1)), /Resolve all/);
  assert.throws(() => build({ ...stills, prompt: 'Use @Image3' }, undefined, urls), /no connected image/);
  assert.throws(() => build({ ...mix, prompt: 'Use @video2' }, undefined, urls, ['signed-clip']), /no connected video/);
});

test('discovery and validation agree on model-specific reference limits, settings and source requirements', () => {
  for (const [request, images, videos] of [[kling, 10, 5], [veo, 3, 0], [seedance26, 30, 10]]) {
    assert.ok(MCP_RUN_MODELS.video.some(model => model.id === request.model));
    const ref = MCP_RUN_MODELS.reference_video.find(model => model.id === request.model);
    assert.equal(ref.max_images, images);
    assert.equal(ref.max_videos, videos);
    const maximum = { ...request, operation: 'reference', reference_images: Array.from({ length: images }, image),
      ...(videos ? { reference_videos: Array.from({ length: videos }, clip) } : {}) };
    assert.ok(video.safeParse(maximum).success);
    assert.ok(!video.safeParse({ ...maximum, reference_images: [...maximum.reference_images, image()] }).success);
    assert.ok(!video.safeParse({ ...maximum, reference_videos: [...(maximum.reference_videos ?? []), clip()] }).success);
  }
  const reference = { operation: 'reference', reference_images: [image()] };
  for (const request of [
    { ...kling, duration_seconds: 31 }, { ...kling, video_resolution: '4k' }, { ...kling, aspect_ratio: '4:3' },
    { ...kling, generate_audio: true }, { ...kling, end_frame: image() }, { ...kling, ...image(), end_frame: clip() },
    { ...kling, negative_prompt: 'blur' }, { ...kling, prompt: undefined }, { ...kling, ...reference, end_frame: image() },
    { ...veo, prompt: undefined }, { ...veo, aspect_ratio: 'auto' }, { ...veo, ...image(), end_frame: image() },
    { ...veo, duration_seconds: 5 }, { ...veo, video_resolution: '480p' }, { ...veo, ...reference, duration_seconds: 6 },
    { ...veo, ...reference, negative_prompt: 'blur' }, { ...veo, ...reference, aspect_ratio: 'auto' },
    { ...veo, prompt: 'x'.repeat(20_001) }, { ...base, ...image(), prompt: 'x'.repeat(10_001) },
    { ...base, model: 'seedance-2' }, { ...base, model: 'seedance-2-5' }, { ...base, ...image(), end_frame: image() },
    { ...base, ...image(), model: 'retired-video-model' },
  ]) assert.equal(video.safeParse(request).success, false, JSON.stringify(request).slice(0, 300));
  assert.ok(video.safeParse({ ...veo, prompt: 'x'.repeat(20_000) }).success);
});
