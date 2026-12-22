import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { loadTypeScript } from './helpers/load-typescript.mjs';

const cache = new Map();
const { ProcessImageInputSchema, MCP_RUN_MODELS } = loadTypeScript('src/lib/mcp/mediaSchemas.ts', {}, cache);
const { buildMcpImageOperation } = loadTypeScript('src/lib/mcp/operations.ts', {}, cache);
const request = {
  request_id: randomUUID(), flow_id: randomUUID(), operation: 'generate',
  model: 'gpt-image-2-6', prompt: 'A ceramic vase on a windowsill',
};
const upload = () => ({ upload_id: randomUUID() });

test('GPT Image 2.6 generation uses Sunburst sizing, PNG and high quality by default', () => {
  const model = MCP_RUN_MODELS.image.find(item => item.id === request.model);
  assert.equal(model.max_images_including_source, 16);
  assert.deepEqual(model.resolutions, ['1K', '2K', '4K']);
  assert.equal(model.default_quality, 'high');
  assert.equal(model.default_output_format, 'png');
  const job = buildMcpImageOperation(ProcessImageInputSchema.parse(request));
  assert.equal(job.endpoint, 'openai/gpt-image-2.6/sunburst/text-to-image');
  assert.deepEqual(job.input, {
    prompt: request.prompt, image_size: { width: 1024, height: 1024 }, quality: 'high', output_format: 'png',
  });
  assert.equal(job.nodeData.model, request.model);
  assert.equal(job.nodeData.outputFormat, 'png');
});

test('GPT edits preserve all 16 ordered inputs and keep QA images out of the provider request', () => {
  const references = Array.from({ length: 15 }, upload);
  const edit = {
    ...request, operation: 'edit', ...upload(), reference_images: references, qa_reference_images: [upload()],
    aspect_ratio: '4:5', resolution: '2K', quality: 'medium', output_format: 'jpeg',
  };
  const urls = references.map((_, index) => `reference-${index}`);
  const input = ProcessImageInputSchema.parse(edit);
  const job = buildMcpImageOperation(input, 'primary', urls);
  assert.equal(job.endpoint, 'openai/gpt-image-2.6/sunburst/edit');
  assert.deepEqual(job.input, {
    prompt: request.prompt, image_size: { width: 1600, height: 2000 }, quality: 'medium', output_format: 'jpeg',
    image_urls: ['primary', ...urls],
  });
  assert.equal(job.nodeData.outputFormat, 'jpeg');
  assert.equal(job.nodeData.imagePortCount, 16);
  assert.deepEqual(job.nodeData.inputImageUrls, []);
  assert.throws(() => buildMcpImageOperation(input, 'primary', urls.slice(1)), /Resolve all/);
  assert.equal(ProcessImageInputSchema.safeParse({ ...edit, reference_images: [...references, upload()] }).success, false);
});

test('animated GPT output uses the app’s per-frame GIF dimensions and timing', () => {
  const input = ProcessImageInputSchema.parse({
    ...request, aspect_ratio: '16:9', resolution: '4K', output_format: 'gif', quality: 'low',
  });
  const job = buildMcpImageOperation(input);
  assert.deepEqual(job.input, {
    prompt: request.prompt, image_size: { width: 512, height: 288 }, quality: 'low', output_format: 'gif',
    frame_count: 9, frame_duration_ms: 200,
  });
  assert.equal(job.nodeData.outputFormat, 'gif');
  for (const review of [{ review_before_save: true }, { qa_reference_images: [upload()] }]) {
    assert.equal(ProcessImageInputSchema.safeParse({ ...input, ...review }).success, false);
  }
});

test('GPT-only options and unsupported sizes are rejected before generation', () => {
  for (const options of [
    { aspect_ratio: '4:1' }, { resolution: '8K' }, { output_format: 'svg' }, { quality: 'invalid' },
    { model: 'seedream-5', output_format: 'gif' }, { model: 'seedream-5', quality: 'high' },
    { model: undefined, operation: 'upscale', ...upload(), output_format: 'jpeg' },
  ]) {
    assert.equal(ProcessImageInputSchema.safeParse({ ...request, ...options }).success, false, JSON.stringify(options));
  }
});
