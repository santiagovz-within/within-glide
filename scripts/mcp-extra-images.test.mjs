import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { loadTypeScript } from './helpers/load-typescript.mjs';

const cache = new Map();
const { ProcessImageInputSchema: schema, MCP_RUN_MODELS } = loadTypeScript('src/lib/mcp/mediaSchemas.ts', {}, cache);
const { buildMcpImageOperation: build } = loadTypeScript('src/lib/mcp/operations.ts', {}, cache);
const base = { request_id: randomUUID(), flow_id: randomUUID(), operation: 'generate', prompt: 'A hand-painted garden' };
const recraft = { ...base, model: 'recraft-v4' };
const krea = { ...base, model: 'krea-2-large' };
const upload = () => ({ upload_id: randomUUID() });

test('Recraft V4 uses the Pro text endpoint or its separate ordered style endpoint', () => {
  const text = build(schema.parse(recraft));
  assert.equal(text.endpoint, 'fal-ai/recraft/v4/pro/text-to-image');
  assert.deepEqual(text.input, { prompt: base.prompt, image_size: { width: 1024, height: 1024 } });

  const refs = Array.from({ length: 10 }, upload);
  const urls = refs.map((_, i) => `signed-style-${i}`);
  const input = schema.parse({
    ...recraft, aspect_ratio: '4:5', resolution: '2K', reference_images: refs, qa_reference_images: [upload()],
  });
  const style = build(input, undefined, urls);
  assert.equal(style.endpoint, 'recraft/v4/style/pro/text-to-image');
  assert.deepEqual(style.input, { prompt: base.prompt, image_size: { width: 1638, height: 2048 }, image_urls: urls });
  assert.equal(style.nodeData.imagePortCount, 10);
  assert.doesNotMatch(JSON.stringify(style.nodeData), /signed-style/);
  assert.throws(() => build(input, undefined, urls.slice(1)), /Resolve all/);
});

test('Krea 2 Large sends an aspect ratio with an optional weighted style reference', () => {
  const text = build(schema.parse(krea));
  assert.equal(text.endpoint, 'krea/v2/large/text-to-image');
  assert.deepEqual(text.input, { prompt: base.prompt, aspect_ratio: '1:1' });
  const input = schema.parse({ ...krea, aspect_ratio: '2.35:1', reference_images: [upload()] });
  const style = build(input, undefined, ['signed-style']);
  assert.equal(style.endpoint, text.endpoint);
  assert.deepEqual(style.input, {
    prompt: base.prompt, aspect_ratio: '2.35:1', image_style_references: [{ image_url: 'signed-style', strength: 1 }],
  });
  assert.equal(style.nodeData.imagePortCount, 1);
  assert.equal(style.nodeData.aspectRatio, '2.35:1');
  assert.doesNotMatch(JSON.stringify(style.nodeData), /signed-style/);
  assert.throws(() => build(input), /Resolve all/);
});

test('style-only generation accepts the catalog sizes and rejects edits, excess inputs and unrelated parameters', () => {
  for (const [request, limit, sizes] of [[recraft, 10, ['1K', '2K']], [krea, 1, ['1K']]]) {
    const entry = MCP_RUN_MODELS.image.find(item => item.id === request.model);
    assert.equal(entry.supports_edit, false);
    assert.equal(entry.reference_mode, 'style');
    assert.equal(entry.max_style_references, limit);
    assert.deepEqual(entry.resolutions, sizes);
    for (const aspect_ratio of entry.aspect_ratios) for (const resolution of sizes) {
      const job = build(schema.parse({ ...request, aspect_ratio, resolution }));
      assert.equal(job.nodeData.resolution, resolution);
      assert.equal(job.nodeData.aspectRatio, aspect_ratio);
      assert.equal(job.model, request.model);
    }
    for (const options of [
      { operation: 'edit', ...upload() }, upload(), { reference_images: Array.from({ length: limit + 1 }, upload) },
      { reference_images: [{ source: { flow_id: base.flow_id, node_id: 'clip', media_type: 'video' } }] },
      { quality: 'high' }, { output_format: 'png' }, { resolution: '4K' }, { aspect_ratio: '5:4' },
    ]) assert.equal(schema.safeParse({ ...request, ...options }).success, false, JSON.stringify(options));
  }
  assert.equal(schema.safeParse({ ...krea, resolution: '2K' }).success, false);
  assert.equal(schema.safeParse({ ...recraft, aspect_ratio: '2.35:1' }).success, false);
  assert.equal(schema.safeParse({ ...base, reference_images: [upload()] }).success, false);
});
