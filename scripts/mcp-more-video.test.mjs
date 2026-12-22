import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { loadTypeScript } from './helpers/load-typescript.mjs';

const cache = new Map();
const load = name => loadTypeScript(`src/lib/mcp/${name}.ts`, {}, cache);
const { ProcessVideoInputSchema: video, MCP_RUN_MODELS } = load('mediaSchemas');
const { buildMcpVideoOperation: build } = load('operations');
const { buildMcpNode, editableNodeSettings } = load('flowSchema');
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
