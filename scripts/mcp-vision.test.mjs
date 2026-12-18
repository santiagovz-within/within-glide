import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import sharp from 'sharp';
import { loadTypeScript } from './helpers/load-typescript.mjs';

const owner = randomUUID();
const jobId = randomUUID();
const path = id => `${owner}/${id}`;
const ref = id => `gcs:${path(id)}`;
const loadedFlows = loadTypeScript('src/lib/mcp/flows.ts', {
  'server-only': {}, '@/lib/gcs': {}, './uploads': {}, '@/lib/mcp/uploads': {},
});
const solid = (background, width = 30, height = 20) => sharp({
  create: { width, height, channels: 3, background },
}).png().toBuffer();
const decode = block => sharp(Buffer.from(block.data, 'base64'));

function harness() {
  const files = new Map();
  const reads = [];
  const job = {
    user_id: owner, id: jobId, media_type: 'image', status: 'completed',
    output_ref: ref('candidate'), parameters: { review_before_save: true },
  };
  const actor = { userId: owner, supabase: { from(table) {
    assert.equal(table, 'mcp_jobs');
    const filters = {};
    return {
      select() { return this; },
      eq(field, value) { filters[field] = value; return this; },
      async maybeSingle() {
        assert.deepEqual(Object.keys(filters).sort(), ['id', 'user_id']);
        return { data: job.user_id === filters.user_id && job.id === filters.id ? job : null };
      },
    };
  } } };
  const bucket = { file(key, options) {
    assert.ok(key.startsWith(`${owner}/`));
    const file = files.get(key);
    return {
      async getMetadata() { return [{ size: file.length, generation: '123' }]; },
      async download(params) {
        assert.equal(options.generation, '123');
        assert.equal(params.decompress, false);
        reads.push(key);
        return [file];
      },
    };
  } };
  const api = loadTypeScript('src/lib/mcp/vision.ts', {
    'server-only': {}, '@/lib/gcs': { getImageUploadBucket: () => bucket },
    './flows': { ...loadedFlows, resolveMcpAsset: async (account, input) => {
      assert.equal(account.userId, owner);
      return { ref: ref(input.upload_id ?? input.asset_id ?? input.source.node_id), mediaType: input.source?.media_type ?? 'image' };
    } },
  });
  return { api, job, files, reads, inspect: input => api.inspectMcpImages(actor, input) };
}

test('held image QA returns real pixels in order, including saved QA-only references on subsequent pages', async () => {
  const { inspect, job, files, reads } = harness();
  Object.assign(job.parameters, { sourceRef: ref('scene'), referenceRefs: [ref('pack')], qaReferenceRefs: [ref('label')] });
  for (const [name, color] of Object.entries({ candidate: 'red', scene: 'green', pack: 'blue', label: 'yellow' })) {
    files.set(path(name), await solid(color));
  }
  const first = await inspect({ job_id: jobId });
  assert.equal(first.data.held_for_review, true);
  assert.equal(first.data.reference_count, 3);
  assert.equal(first.data.reference_offset, 0);
  assert.equal(first.data.next_reference_offset, 2);
  assert.deepEqual(first.data.images.map(x => [x.role, x.image_index]), [['candidate', 0], ['source', 1], ['generation_reference', 2]]);
  assert.deepEqual(reads, ['candidate', 'scene', 'pack'].map(path));
  assert.equal(first.images.length, 3);
  for (const [idx, block] of first.images.entries()) {
    const rgb = await decode(block).raw().toBuffer();
    assert.equal(block.type, 'image');
    assert.equal(block.mimeType, 'image/jpeg');
    assert.ok(rgb[idx] > 100, 'Each image block contains the expected channel');
  }
  assert.doesNotMatch(JSON.stringify(first.data), /gcs:|storage.googleapis.com|fal.media/);
  assert.match(first.data.review_instructions, /uncertain/);
  assert.match(first.data.review_instructions, /anatomy/);
  assert.equal('decision' in first.data, false);
  const second = await inspect({ job_id: jobId, reference_offset: first.data.next_reference_offset });
  assert.equal(second.data.next_reference_offset, null);
  assert.equal(second.data.reference_offset, 2);
  assert.deepEqual(second.data.images.map(x => [x.role, x.image_index]), [['candidate', 0], ['qa_reference', 3]]);
  assert.deepEqual(reads.slice(-2), ['candidate', 'label'].map(path));
  await assert.rejects(inspect({ job_id: jobId, reference_offset: 4 }), /No such reference/);
});

test('original upload pixels remain intact and accessible via a native crop beyond preview bounds', async () => {
  const { inspect, files } = harness();
  const upload_id = randomUUID();
  const original = await sharp({ create: { width: 8192, height: 128, channels: 3, background: 'white' } })
    .composite([{ input: await solid('#123456', 1, 1), top: 0, left: 8191 }]).png().toBuffer();
  files.set(path(upload_id), original);
  const overview = await inspect({ image: { upload_id } });
  assert.equal(overview.data.images[0].original_width, 8192);
  assert.equal(overview.data.images[0].width, 1400);
  const detail = await inspect({ image: { upload_id }, crop: { image_index: 0, left: 8191, top: 0, width: 1, height: 1 } });
  assert.equal(detail.images[0].mimeType, 'image/png');
  assert.deepEqual(await decode(detail.images[0]).removeAlpha().raw().toBuffer(), Buffer.from([0x12, 0x34, 0x56]));
  await assert.rejects(inspect({ image: { upload_id }, crop: { image_index: 0, left: 8191, top: 0, width: 2, height: 1 } }), /inside the 8192/);
});

test('an explicit reference override can be cropped using its oriented coordinates without reading the candidate or stored refs', async () => {
  const { inspect, files, job, reads } = harness();
  job.parameters.referenceRefs = [ref('old')];
  const asset_id = randomUUID();
  const original = await sharp({ create: { width: 120, height: 80, channels: 3, background: 'red' } })
    .composite([{ input: await solid('blue', 60, 80), top: 0, left: 60 }])
    .withMetadata({ orientation: 6 }).jpeg().toBuffer();
  files.set(path(asset_id), original);
  const result = await inspect({ job_id: jobId, reference_images: [{ asset_id }],
    crop: { image_index: 1, left: 0, top: 90, width: 10, height: 10 } });
  assert.equal(result.data.images[0].role, 'comparison');
  assert.equal(result.data.images[0].original_height, 120);
  assert.equal(result.data.images[0].original_width, 80);
  assert.ok((await decode(result.images[0]).raw().toBuffer())[2] > 240);
  assert.deepEqual(reads, [path(asset_id)]);
});

test('job ownership, media kind, stored references and completion are checked before returning any pixels', async () => {
  const { inspect, job, reads } = harness();
  const check = () => inspect({ job_id: jobId });
  job.user_id = randomUUID();
  await assert.rejects(check(), { status: 404 });
  job.user_id = owner;
  job.status = 'processing';
  await assert.rejects(check(), { status: 409 });
  job.status = 'completed';
  job.media_type = 'video';
  await assert.rejects(check(), /still images/);
  job.media_type = 'image';
  for (const invalid of ['https://fal.media/photo.png', 'gcs:other/photo.png', ref('../photo.png')]) {
    job.parameters.qaReferenceRefs = [invalid];
    await assert.rejects(check(), /storage reference|Glide account/);
  }
  job.parameters = {};
  job.output_ref = 'gcs:other/photo.png';
  await assert.rejects(check(), { status: 403 });
  await assert.rejects(inspect({ image: { source: { flow_id: randomUUID(), node_id: 'v', media_type: 'video' } } }), /still image/);
  assert.equal(reads.length, 0);
});

test('invalid comparisons, ambiguous page requests and oversized originals fail before image download', async () => {
  const { inspect, files, reads, api } = harness();
  const crop = { image_index: 0, left: 0, top: 0, width: 128, height: 128 };
  for (const input of [{}, { job_id: jobId, image: { asset_id: randomUUID() } }, { job_id: jobId, reference_offset: 1 },
    { job_id: jobId, reference_images: [{ url: 'https://example.org/photo.png' }] }, { job_id: jobId, reference_offset: 0, crop },
    { job_id: jobId, crop: { ...crop, width: 8192 } }, { job_id: jobId, crop: { ...crop, left: -1 } }]) {
    assert.equal(api.InspectImagesInputSchema.safeParse(input).success, false);
  }
  files.set(path('candidate'), { length: 100 * 1024 * 1024 + 1 });
  await assert.rejects(inspect({ job_id: jobId }), { status: 413 });
  assert.equal(reads.length, 0);
});

test('non-raster files cannot masquerade as QA candidates and published jobs do not request another approval', async () => {
  const { inspect, job, files } = harness();
  files.set(path('candidate'), Buffer.from('<svg width="200" height="100"></svg>'));
  await assert.rejects(inspect({ job_id: jobId }), { status: 415 });
  files.set(path('candidate'), await solid('white'));
  job.parameters.published = true;
  const result = await inspect({ job_id: jobId });
  assert.equal(result.data.held_for_review, false);
  assert.equal(result.data.reference_count, 0);
  assert.equal(result.data.next_reference_offset, null);
  assert.equal(result.data.review_action, undefined);
});
