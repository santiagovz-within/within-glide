import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { loadTypeScript } from './helpers/load-typescript.mjs';

const cache = new Map();
const load = name => loadTypeScript(`src/lib/mcp/${name}.ts`, {}, cache);
const { ProcessVideoInputSchema: video, MCP_RUN_MODELS } = load('mediaSchemas');
const { buildMcpVideoOperation: build } = load('operations');
const { buildMcpGraph, buildMcpNode, editableNodeSettings, McpNodeInputSchema } = load('flowSchema');
const base = { request_id: randomUUID(), flow_id: randomUUID(), operation: 'generate', prompt: 'Shift focus to the vase' };
const upload = () => ({ upload_id: randomUUID() });

function checkCanvas(job) {
  assert.doesNotMatch(JSON.stringify(job.nodeData), /signed-/);
  const node = { id: 'output', type: job.nodeType, data: job.nodeData };
  const rebuilt = buildMcpNode({ id: node.id, type: node.type, settings: editableNodeSettings(node) });
  assert.equal(rebuilt.data.model, job.model);
  assert.equal(rebuilt.data.videoResolution, job.input.resolution);
  assert.equal(rebuilt.data.duration ?? rebuilt.data.referenceDuration, job.input.duration);
  assert.equal(rebuilt.data.aspectRatio, job.nodeData.aspectRatio);
  assert.equal(rebuilt.data.generateAudio, job.input.audio ?? false);
}

test('Happy Wan Prime routes text and any combination of first and last frames to the correct endpoint', () => {
  const request = { ...base, model: 'happy-wan-prime' };
  const entry = MCP_RUN_MODELS.video.find(option => option.id === request.model);
  assert.equal(entry.name, 'Happy Wan Prime');
  assert.equal(entry.supports_end_frame_only, true);
  assert.equal(entry.default_resolution, '1080p');
  const text = build(video.parse(request));
  assert.equal(text.endpoint, 'alibaba/happy-wan/prime/text-to-video');
  assert.deepEqual(text.input, { prompt: base.prompt, aspect_ratio: '16:9', duration: 5, resolution: '1080p', audio: true });
  checkCanvas(text);
  const wide = build(video.parse({ ...request, video_resolution: '4k', duration_seconds: 2, aspect_ratio: '21:9' }));
  assert.deepEqual(wide.input, { prompt: base.prompt, aspect_ratio: '21:9', duration: 2, resolution: '4k', audio: true });
  for (const [start, end] of [[true, false], [false, true], [true, true]]) {
    const parsed = video.parse({ ...request, ...(start ? upload() : {}), ...(end ? { end_frame: upload() } : {}),
      duration_seconds: 45, prompt: 'a'.repeat(25_000), video_resolution: '4k', generate_audio: false });
    assert.equal(parsed.aspect_ratio, 'adaptive');
    assert.throws(() => build(parsed), /source|end frame/);
    const motion = build(parsed, start ? 'signed-first' : undefined, [], [], end ? 'signed-last' : undefined);
    assert.equal(motion.endpoint, 'alibaba/happy-wan/prime/image-to-video');
    assert.equal(motion.targetHandle, start ? 'start_frame' : 'end_frame');
    assert.deepEqual(motion.input, { prompt: parsed.prompt, duration: 45, resolution: '4k', audio: false,
      ...(start ? { start_image_url: 'signed-first' } : {}), ...(end ? { end_image_url: 'signed-last' } : {}) });
    checkCanvas(motion);
    const videoNode = { id: 'video', type: motion.nodeType, settings: editableNodeSettings({ type: motion.nodeType, data: motion.nodeData }) };
    const graph = buildMcpGraph([buildMcpNode(McpNodeInputSchema.parse(videoNode)), buildMcpNode({ id: 'photo', type: 'imageInputNode' })],
      [{ source: 'photo', source_handle: 'image', target: 'video', target_handle: motion.targetHandle }]);
    assert.equal(graph.nodes[0].data.duration, 45);
  }
});

test('HDR is opt-in for 4K Happy Wan Prime text, frames and reference jobs and their saved nodes', () => {
  const request = { ...base, model: 'happy-wan-prime', video_resolution: '4k' };
  for (const list of [MCP_RUN_MODELS.video, MCP_RUN_MODELS.reference_video]) {
    const hdr = list.filter(model => model.supports_hdr);
    assert.deepEqual(hdr.map(model => model.id), [request.model]);
    assert.deepEqual(hdr[0].hdr_resolutions, ['4k']);
    assert.equal(hdr[0].default_hdr, false);
  }
  for (const [extra, args] of [
    [{}, []],
    [{ ...upload(), end_frame: upload() }, ['signed-first', [], [], 'signed-last']],
    [{ end_frame: upload() }, [undefined, [], [], 'signed-last']],
    [{ operation: 'reference', reference_images: [upload()] }, [undefined, ['signed-photo']]],
  ]) {
    const source = { ...request, ...extra };
    const standard = video.parse(source);
    assert.deepEqual(video.parse({ ...source, hdr: false }), standard);
    assert.ok(!Object.hasOwn(standard, 'hdr'));
    const normal = build(standard, ...args);
    assert.ok(!Object.hasOwn(normal.input, 'hdr'));
    assert.ok(!Object.hasOwn(normal.nodeData, 'hdr'));
    const job = build(video.parse({ ...source, hdr: true }), ...args);
    assert.deepEqual(job.input, { ...normal.input, hdr: true });
    const node = { id: 'motion', type: job.nodeType, settings: editableNodeSettings({ type: job.nodeType, data: job.nodeData }) };
    const saved = buildMcpNode(McpNodeInputSchema.parse(node));
    assert.equal(saved.data.hdr, true);
    assert.equal(saved.data.videoResolution, '4k');
    const changed = buildMcpNode({ ...node, settings: { videoResolution: '1080p' } }, saved);
    assert.equal(changed.data.hdr, undefined);
    for (const [model, videoResolution] of [[request.model, undefined], [request.model, '1080p'], ['seedance-2-6', '4k'], ['veo-3-1', '4k']]) {
      assert.equal(video.safeParse({ ...source, model, video_resolution: videoResolution, hdr: true }).success, false);
      const invalid = { ...node, settings: { model, videoResolution, hdr: true } };
      assert.equal(McpNodeInputSchema.safeParse(invalid).success, false);
      assert.throws(() => buildMcpNode(invalid), /HDR/);
    }
  }
  assert.equal(video.safeParse({ ...request, hdr: 'true' }).success, false);
  assert.equal(video.safeParse({ ...base, ...upload(), operation: 'upscale', hdr: true }).success, false);
});

test('Happy Wan Prime exposes 2–45 seconds, 4K and long prompts only on the supported models', () => {
  const request = { ...base, model: 'happy-wan-prime' };
  for (const list of [MCP_RUN_MODELS.video, MCP_RUN_MODELS.reference_video]) {
    const model = list.find(entry => entry.id === request.model);
    assert.deepEqual(model.duration_seconds, Array.from({ length: 44 }, (_, i) => i + 2));
    assert.deepEqual(model.resolutions, ['480p', '720p', '1080p', '4k']);
    assert.equal(model.default_audio && model.supports_audio, true);
  }
  const refs = { ...request, operation: 'reference', reference_images: [upload()], reference_videos: [upload()] };
  const job = build(video.parse({ ...refs, prompt: 'Use @Image1 like @Video1', duration_seconds: 45, video_resolution: '4k' }),
    undefined, ['signed-image'], ['signed-clip']);
  assert.equal(job.endpoint, 'alibaba/happy-wan/prime/reference-to-video');
  assert.deepEqual(job.input, { prompt: 'Use Image 1 like Video 1', reference_image_urls: ['signed-image'], reference_video_urls: ['signed-clip'],
    aspect_ratio: 'adaptive', duration: 45, resolution: '4k', audio: true });
  checkCanvas(job);
  for (const valid of [request, refs]) {
    assert.ok(video.safeParse({ ...valid, prompt: 'a'.repeat(25_000), duration_seconds: 2, video_resolution: '480p' }).success);
    for (const invalid of [{ duration_seconds: 1 }, { duration_seconds: 46 }, { duration_seconds: 2.5 }, { prompt: 'a'.repeat(25_001) },
      { prompt: '' }, { video_resolution: '4K' }, { model: 'wan-3-prime', duration_seconds: 45 },
      { model: 'wan-3-prime', prompt: 'a'.repeat(10_001) }, { model: 'veo-3-1', prompt: 'a'.repeat(20_001) }]) {
      assert.equal(video.safeParse({ ...valid, ...invalid }).success, false);
    }
  }
  for (const invalid of [{ ...request, end_frame: upload(), prompt: '' }, { ...refs, end_frame: upload() },
    { ...refs, reference_images: Array.from({ length: 51 }, upload) }, { ...refs, reference_videos: Array.from({ length: 11 }, upload) }]) {
    assert.equal(video.safeParse(invalid).success, false);
  }
  for (const type of ['videoGenNode', 'referenceVideoNode']) {
    const duration = type === 'videoGenNode' ? 'duration' : 'referenceDuration';
    for (const settings of [{ model: 'wan-3-prime', [duration]: 31 }, { model: 'veo-3-1', prompt: 'a'.repeat(20_001) },
      { model: 'happy-wan-prime', [duration]: 46 }, { model: 'happy-wan-prime', prompt: 'a'.repeat(25_001) }]) {
      assert.equal(McpNodeInputSchema.safeParse({ type, id: 'video', settings }).success, false);
    }
  }
});

for (const [model, path, resolution, alternate, duration] of [
  ['wan-3-prime', 'alibaba/wan-3.0-prime', '720p', '1080p', 30],
  ['minimax-h3-max', 'minimax/h3-max', '768P', '480P', 15],
  ['minimax-h3', 'minimax/h3', '2K', '768P', 15],
]) {
  const wan = model === 'wan-3-prime';
  const request = { ...base, model };

  test(`${model} runs text, start-frame and two-frame generation with Glide defaults`, () => {
    const entry = MCP_RUN_MODELS.video.find(option => option.id === model);
    assert.equal(entry.supports_text_to_video, true);
    assert.equal(entry.supports_end_frame, true);
    assert.equal(entry.supports_audio, wan);
    assert.equal(entry.default_resolution, resolution);
    const text = build(video.parse(request));
    assert.equal(text.endpoint, `${path}/text-to-video`);
    assert.deepEqual(text.input, {
      prompt: base.prompt, aspect_ratio: '16:9', duration: 5, resolution, ...(wan ? { audio: true } : {}),
    });
    assert.equal(text.targetHandle, undefined);
    checkCanvas(text);
    const start = video.parse({ ...request, ...upload(), aspect_ratio: '9:16' });
    assert.throws(() => build(start), /source/i);
    const image = build(start, 'signed-start');
    const frame = { [wan ? 'start_image_url' : 'image_url']: 'signed-start' };
    assert.equal(image.endpoint, `${path}/image-to-video`);
    assert.equal(image.targetHandle, 'start_frame');
    assert.deepEqual(image.input, { prompt: base.prompt, duration: 5, resolution, ...frame, ...(wan ? { audio: true } : {}) });
    checkCanvas(image);
    const frames = video.parse({ ...start, end_frame: upload(), duration_seconds: duration, video_resolution: alternate,
      ...(wan ? { generate_audio: false } : {}) });
    assert.throws(() => build(frames, 'signed-start'), /frames/i);
    const job = build(frames, 'signed-start', [], [], 'signed-end');
    assert.deepEqual(job.input, {
      prompt: base.prompt, duration, resolution: alternate, ...frame, end_image_url: 'signed-end', ...(wan ? { audio: false } : {}),
    });
    checkCanvas(job);
    for (const invalid of [
      { end_frame: upload() }, { prompt: ' ' }, { negative_prompt: 'blur' }, { aspect_ratio: 'adaptive' },
      { video_resolution: '1080P' }, { duration_seconds: duration + 1 }, wan ? { aspect_ratio: '21:9' } : { generate_audio: true },
    ]) assert.equal(video.safeParse({ ...request, ...invalid }).success, false, JSON.stringify(invalid));
  });

  test(`${model} reference support and payload match the canvas reference model`, () => {
    const entry = MCP_RUN_MODELS.reference_video.find(option => option.id === model);
    const refs = { ...request, operation: 'reference', reference_images: [upload(), upload()], reference_videos: [upload()],
      prompt: 'Put @Image2 in @image1, following @Video1' };
    if (model === 'minimax-h3') {
      assert.equal(entry, undefined);
      assert.equal(video.safeParse(refs).success, false);
      return;
    }
    assert.equal(entry.default_aspect_ratio, 'adaptive');
    assert.equal(entry.default_resolution, wan ? '1080p' : '768P');
    const images = ['signed-first', 'signed-second'], videos = ['signed-clip'];
    const job = build(video.parse(refs), undefined, images, videos);
    assert.equal(job.endpoint, `${path}/reference-to-video`);
    assert.deepEqual(job.input, {
      prompt: 'Put Image 2 in Image 1, following Video 1', reference_image_urls: images, reference_video_urls: videos,
      aspect_ratio: 'adaptive', resolution: wan ? '1080p' : '768P', duration: 5,
      ...(wan ? { audio: true } : { prompt_expansion_mode: 'balanced' }),
    });
    checkCanvas(job);
    const clips = { ...refs, prompt: 'Use @video1', reference_images: undefined, aspect_ratio: '4:3',
      duration_seconds: wan ? 12 : 7, video_resolution: wan ? '480p' : '1080P', ...(wan ? { generate_audio: false } : {}) };
    const custom = build(video.parse(clips), undefined, [], videos);
    assert.equal(custom.targetHandle, 'reference_videos');
    assert.deepEqual(custom.input, {
      ...job.input, prompt: 'Use Video 1', reference_image_urls: [], aspect_ratio: '4:3',
      duration: clips.duration_seconds, resolution: clips.video_resolution, ...(wan ? { audio: false } : {}),
    });
    checkCanvas(custom);
    const limit = { ...refs, reference_images: Array.from({ length: wan ? 10 : 9 }, upload),
      reference_videos: Array.from({ length: wan ? 5 : 3 }, upload) };
    assert.ok(video.safeParse(limit).success);
    for (const invalid of [
      { reference_videos: [...limit.reference_videos, upload()] }, { reference_images: [...limit.reference_images, upload()] },
      { video_resolution: wan ? '480P' : '2K' }, { duration_seconds: wan ? 3 : 16 }, { end_frame: upload() },
      wan ? { aspect_ratio: '21:9' } : { generate_audio: true },
    ]) assert.equal(video.safeParse({ ...refs, ...invalid }).success, false, JSON.stringify(invalid));
  });
}
