import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import ts from 'typescript';

const require = createRequire(import.meta.url);
const USER = '11111111-1111-4111-a111-111111111111';
const OTHER = '22222222-2222-4222-a222-222222222222';
const FLOW = '33333333-3333-4333-a333-333333333333';
const CLIENT = '44444444-4444-4444-a444-444444444444';
const REQUEST = '55555555-5555-4555-a555-555555555555';
const ASSET = '66666666-6666-4666-a666-666666666666';
const DATE = '2026-12-15T12:00:00.000Z';
const models = {
  'nano-banana-3': { id: 'nano-banana-3', type: 'image', supportedAspectRatios: ['1:1', '16:9'], supportedResolutions: ['1K', '2K'], maxBatchSize: 1, maxReferenceImages: 14 },
  'wan-3-prime': { id: 'wan-3-prime', type: 'video', supportedAspectRatios: ['16:9', '9:16'], supportedResolutions: ['720p', '1080p'], maxBatchSize: 1 },
  seedvr2: { id: 'seedvr2', type: 'upscale', supportedAspectRatios: [], supportedResolutions: [], maxBatchSize: 1 },
};
const loaded = new Map();
function load(path) {
  if (loaded.has(path)) return loaded.get(path);
  const { outputText } = ts.transpileModule(readFileSync(new URL(`../${path}`, import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  const loadedModule = { exports: {} };
  new Function('require', 'module', 'exports', outputText)(name => {
    if (name === '@/lib/mcp/uploads') return { resolveMcpUpload: async (actor, id) => ({ ref: `gcs:${actor.userId}/mcp-uploads/${id}`, mediaType: 'image' }) };
    if (name === '@/lib/mcp/mediaSchemas') return { MCP_RUN_MODELS: { max_variants: 4 } };
    if (name === '@/lib/api/models') return { MODELS: models, isWanPrime: id => id === 'wan-3-prime' || id === 'happy-wan-prime',
      VIDEO_MODELS: Object.values(models).filter(model => model.type === 'video'), FAL_MODELS: Object.fromEntries(Object.keys(models).map(key => [key, { endpoint: `fal/${key}` }])) };
    if (name === '@/lib/gcs') return { getSignedReadUrl: async path => `https://preview.example/${path}` };
    if (name === './flowSchema') return load('src/lib/mcp/flowSchema.ts');
    if (name.startsWith('@/')) return load(`src/${name.slice(2)}.ts`);
    return require(name);
  }, loadedModule, loadedModule.exports);
  loaded.set(path, loadedModule.exports); return loadedModule.exports;
}
const schema = load('src/lib/mcp/flowSchema.ts');
const service = load('src/lib/mcp/flows.ts');
const { buildMcpNode: node, buildMcpGraph: graph } = schema;
const edge = (source, target, source_handle = 'image', target_handle = 'ref_0') => ({ source, target, source_handle, target_handle });

function fakeDb(initial = {}, beforeWrite) {
  const rows = structuredClone({ clients: [{ id: CLIENT, name: 'Client A' }], flows: [], generations: [], ...initial });
  const calls = [];
  return { rows, calls, from(table) {
    const query = { table, filters: [], kind: 'select', values: null, count: Infinity, order: null };
    calls.push(query);
    const execute = async single => {
      if (query.kind !== 'select') beforeWrite?.(query, rows);
      let matches = (rows[table] ?? []).filter(row => query.filters.every(f => f(row)));
      if (query.kind === 'insert') {
        if (rows[table].some(row => row.id === query.values.id)) return { data: null, error: { code: '23505' } };
        const value = { updated_at: DATE, description: null, ...structuredClone(query.values) };
        rows[table].push(value); matches = [value];
      } else if (query.kind === 'update') {
        matches.forEach(row => Object.assign(row, structuredClone(query.values)));
      }
      if (query.order) matches.sort((a, b) => String(a[query.order.key]).localeCompare(String(b[query.order.key])) * (query.order.ascending ? 1 : -1));
      matches = matches.slice(0, query.count);
      return { data: structuredClone(single ? matches[0] ?? null : matches), error: null };
    };
    const api = {
      select() { return api; },
      eq(key, value) { query.filters.push(row => row[key] === value); (query.equalities ??= []).push([key, value]); return api; },
      in(key, values) { query.filters.push(row => values.includes(row[key])); return api; },
      ilike(key, pattern) { const value = pattern.slice(1, -1).replace(/\\([%_\\])/g, '$1').toLowerCase(); query.filters.push(row => String(row[key] ?? '').toLowerCase().includes(value)); return api; },
      order(key, options = {}) { query.order = { key, ascending: options.ascending !== false }; return api; },
      limit(count) { query.count = count; return api; },
      insert(values) { query.kind = 'insert'; query.values = values; return api; },
      update(values) { query.kind = 'update'; query.values = values; return api; },
      maybeSingle() { return execute(true); }, single() { return execute(true); },
      then(resolve, reject) { return execute(false).then(resolve, reject); },
    };
    return api;
  } };
}
function actor(db) { return { userId: USER, supabase: db }; }
function record(flow_data, changes = {}) { return { id: FLOW, user_id: USER, client_id: CLIENT, title: 'Original', description: null, updated_at: DATE, lifecycle_state: 'active', flow_data, ...changes }; }
function createInput(changes = {}) { return { request_id: REQUEST, client_id: CLIENT, title: 'Campaign', nodes: [{ id: 'prompt', type: 'promptNode', settings: { prompt: 'Beach' } }, { id: 'image', type: 'imageGenNode' }], edges: [edge('prompt', 'image', 'prompt', 'prompt')], ...changes }; }

test('input schema rejects arbitrary URLs, output data, unknown settings, and unsupported types', () => {
  for (const bad of [
    { id: 'x', type: 'imageInputNode', imageUrl: 'https://internal.example' },
    { id: 'x', type: 'imageGenNode', settings: { generatedImages: ['gcs:other/secret'] } },
    { id: 'x', type: 'promptNode', settings: { scaleFactor: 4 } },
    { id: 'x', type: 'shellNode' },
    { id: 'x', type: 'imageGenNode', asset_id: ASSET },
  ]) assert.equal(schema.McpNodeInputSchema.safeParse(bad).success, false);
});
test('schema bounds prompts, graph sizes, finite positions and conflicting source selectors', () => {
  assert.equal(schema.McpNodeInputSchema.safeParse({ id: 'x', type: 'promptNode', settings: { prompt: 'a'.repeat(12001) } }).success, false);
  assert.equal(schema.McpNodeInputSchema.safeParse({ id: 'x', type: 'imageInputNode', asset_id: ASSET, source: { flow_id: FLOW, node_id: 'a', media_type: 'image' } }).success, false);
  assert.equal(schema.McpNodeInputSchema.safeParse({ id: 'x', type: 'promptNode', position: { x: Infinity, y: 0 } }).success, false);
  assert.equal(schema.CreateFlowInputSchema.safeParse(createInput({ nodes: Array.from({ length: 33 }, (_, i) => ({ id: `p${i}`, type: 'promptNode' })) })).success, false);
});
test('graph lays out a DAG and wires prompt and image references into actual node data', () => {
  const input = node({ id: 'source', type: 'imageInputNode' }); input.data.imageUrl = `gcs:${USER}/photo.png`;
  const result = graph([input, node({ id: 'p', type: 'promptNode', settings: { prompt: 'Beach scene' } }), node({ id: 'g', type: 'imageGenNode' })],
    [edge('source', 'g'), edge('p', 'g', 'prompt', 'prompt')], new Set(['source', 'p', 'g']));
  const output = result.nodes.find(n => n.id === 'g');
  assert.equal(output.data.prompt, 'Beach scene'); assert.equal(output.data.promptConnected, true);
  assert.deepEqual(output.data.inputImageUrls, [`gcs:${USER}/photo.png`]);
  assert.equal(output.data.imagePortCount, 1); assert.equal(output.position.x, 460);
});
test('graph rejects duplicate nodes, missing nodes, self-edges, duplicate edges and port mismatches', () => {
  const inputs = [node({ id: 'i', type: 'imageInputNode' }), node({ id: 'g', type: 'imageGenNode' })];
  assert.throws(() => graph([inputs[0], inputs[0]], []), /unique/);
  for (const edges of [[edge('missing', 'g')], [edge('g', 'g', 'image_0')], [edge('i', 'g'), edge('i', 'g')], [edge('i', 'g', 'image', 'prompt')], [edge('i', 'g', 'image', 'fake')], [edge('i', 'g', '__proto__', '__proto__')], [edge('i', 'g', 'constructor', 'constructor')]]) {
    assert.throws(() => graph(structuredClone(inputs), edges));
  }
});
test('graph rejects cycles and multiple sources for one input port', () => {
  const inputs = [node({ id: 'a', type: 'modifyNode' }), node({ id: 'b', type: 'modifyNode' }), node({ id: 'c', type: 'imageInputNode' })];
  assert.throws(() => graph(structuredClone(inputs), [edge('a', 'b', 'image', 'image'), edge('b', 'a', 'image', 'image')]), /cycles/);
  assert.throws(() => graph(structuredClone(inputs), [edge('a', 'b', 'image', 'image'), edge('c', 'b', 'image', 'image')]), /one connection/);
});
test('video graph requires start frame before end frame and matches modify output type', () => {
  const inputs = [node({ id: 'i', type: 'imageInputNode' }), node({ id: 'v', type: 'videoGenNode' }), node({ id: 'm', type: 'modifyNode' }), node({ id: 'o', type: 'outputNode' })];
  assert.throws(() => graph(structuredClone(inputs), [edge('i', 'v', 'image', 'end_frame')]), /Start Frame/);
  assert.throws(() => graph(structuredClone(inputs), [edge('v', 'm', 'video', 'image'), edge('m', 'o', 'image', 'image')]), /match/);
  assert.doesNotThrow(() => graph(structuredClone(inputs), [edge('v', 'm', 'video', 'image'), edge('m', 'o', 'video', 'video')]));
});
test('model validation rejects unsupported models, model types, resolution and unavailable batch slots', () => {
  for (const settings of [{ model: 'shell' }, { model: 'wan-3-prime' }, { resolution: '99K' }, { numImages: 4 }]) assert.throws(() => node({ id: 'g', type: 'imageGenNode', settings }));
  assert.throws(() => graph([node({ id: 'g', type: 'imageGenNode' }), node({ id: 'o', type: 'outputNode' })], [edge('g', 'o', 'image_1', 'image')]), /batch/);
  assert.throws(() => node({ id: 'v', type: 'videoGenNode', settings: { duration: 7 } }), /Unsupported duration/);
  assert.throws(() => node({ id: 'v', type: 'videoGenNode', settings: { videoResolution: '4k' } }), /videoResolution/);
});
test('media references require exact ownership and reject network URLs and traversal', () => {
  assert.equal(service.ownedMcpMediaRef(`gcs:${USER}/uploads/image.png`, USER), `gcs:${USER}/uploads/image.png`);
  for (const bad of [`gcs:${OTHER}/secret.png`, `gcs:${USER}/../secret.png`, `gcs:${USER}//secret.png`, `gcs:${USER}/x\u0000.png`, 'http://169.254.169.254/latest/meta-data', `https://storage.googleapis.com/other-bucket/${USER}/x.png`]) assert.throws(() => service.ownedMcpMediaRef(bad, USER));
});
test('asset lookup does not expose another user generation even with a known UUID', async () => {
  const db = fakeDb({ generations: [{ id: ASSET, user_id: OTHER, media_type: 'image', status: 'completed', media_url: `gcs:${OTHER}/secret.png` }] });
  await assert.rejects(service.resolveMcpAsset(actor(db), { asset_id: ASSET }), /not found/);
  assert.ok(db.calls[0].equalities.some(([key, value]) => key === 'user_id' && value === USER));
});
test('asset resolution rejects tampered cross-owner storage references in owned generation rows', async () => {
  const db = fakeDb({ generations: [{ id: ASSET, user_id: USER, media_type: 'image', status: 'completed', media_url: `gcs:${OTHER}/secret.png` }] });
  await assert.rejects(service.resolveMcpAsset(actor(db), { asset_id: ASSET }), /your Glide account/);
});
test('node asset lookup authorizes its source flow and resolves uploaded images', async () => {
  const input = node({ id: 'upload', type: 'imageInputNode' }); input.data.imageUrl = `gcs:${USER}/uploads/photo.png`;
  const db = fakeDb({ flows: [record(graph([input], []))] });
  const source = { flow_id: FLOW, node_id: 'upload', media_type: 'image' };
  assert.deepEqual(await service.resolveMcpAsset(actor(db), { source }), { ref: input.data.imageUrl, mediaType: 'image' });
  db.rows.flows[0].user_id = OTHER;
  await assert.rejects(service.resolveMcpAsset(actor(db), { source }), /not found/);
});
test('source assets use the visible edited version and preserve partial generation slot indexes', async () => {
  const original = `gcs:${USER}/original.png`, edited = `gcs:${USER}/edited.png`;
  const input = node({ id: 'input', type: 'imageInputNode' });
  input.data.imageUrl = original;
  input.data.imageEdits = [{ originalImageUrl: original, versions: [{ id: 'edited', imageUrl: edited }] }];
  const generated = node({ id: 'g', type: 'imageGenNode' });
  generated.data.generatedImages = [original]; generated.data.generationSlots = [null, original]; generated.data.status = 'error';
  generated.data.imageEdits = input.data.imageEdits;
  assert.deepEqual(schema.getMcpNodeMedia(input, 'image'), [edited]);
  assert.deepEqual(schema.getMcpNodeMedia(generated, 'image'), ['', edited]);
  const db = fakeDb({ flows: [record({ nodes: [input, generated], edges: [], viewport: { x: 0, y: 0, zoom: 1 } })] });
  await assert.rejects(service.resolveMcpAsset(actor(db), { source: { flow_id: FLOW, node_id: 'g', media_type: 'image', index: 0 } }), /no media/);
  assert.equal((await service.resolveMcpAsset(actor(db), { source: { flow_id: FLOW, node_id: 'g', media_type: 'image', index: 1 } })).ref, edited);
  const response = await service.getMcpFlow(actor(db), { flow_id: FLOW });
  assert.equal(response.nodes.find(n => n.id === 'g').media[0].source.index, 1);
  generated.data.imageEdits[0].favoriteVersionId = 'original';
  assert.deepEqual(schema.getMcpNodeMedia(generated, 'image'), ['', original]);
});
test('create saves a client-tagged flow once and detects changed inputs on retry', async () => {
  const db = fakeDb(); const input = createInput();
  const first = await service.createMcpFlow(actor(db), input);
  const retry = await service.createMcpFlow(actor(db), input);
  assert.equal(db.rows.flows.length, 1); assert.equal(first.flow_id, retry.flow_id);
  assert.equal(first.replayed, false); assert.equal(retry.replayed, true);
  assert.match(db.rows.flows[0].flow_data._mcp.graph_revision, /^[a-f0-9-]{36}$/);
  assert.equal(db.rows.flows[0].client_id, CLIENT); assert.equal(db.rows.flows[0].user_id, USER);
  await assert.rejects(service.createMcpFlow(actor(db), createInput({ title: 'Different' })), /different input/);
  assert.notEqual(service.mcpFlowId(USER, REQUEST), service.mcpFlowId(OTHER, REQUEST));
});
test('creation requires a real client and correctly typed owned source media', async () => {
  await assert.rejects(service.createMcpFlow(actor(fakeDb({ clients: [] })), createInput()), /client.*unavailable/i);
  const db = fakeDb({ generations: [{ id: ASSET, user_id: USER, media_type: 'video', status: 'completed', media_url: `gcs:${USER}/video.mp4` }] });
  await assert.rejects(service.createMcpFlow(actor(db), createInput({ nodes: [{ id: 'i', type: 'imageInputNode', asset_id: ASSET }], edges: [] })), /requires an image/);
  assert.equal(db.rows.flows.length, 0);
});
test('flow reads and writes require ownership and do not reveal arbitrary saved metadata', async () => {
  const input = node({ id: 'i', type: 'imageInputNode' }); input.data.secret = 'never-return'; input.data.imageUrl = `gcs:${OTHER}/secret.png`;
  const db = fakeDb({ flows: [record(graph([input], []))] });
  const visible = await service.getMcpFlow(actor(db), { flow_id: FLOW });
  assert.equal(JSON.stringify(visible).includes('never-return'), false); assert.deepEqual(visible.nodes[0].media, []);
  db.rows.flows[0].user_id = OTHER;
  await assert.rejects(service.getMcpFlow(actor(db), { flow_id: FLOW }), /not found/);
  await assert.rejects(service.updateMcpFlow(actor(db), { flow_id: FLOW, expected_updated_at: DATE, title: 'Hacked' }), /not found/);
});
test('update preserves generated output and metadata while editing a prompt', async () => {
  const original = node({ id: 'g', type: 'imageGenNode' }); original.data.generatedImages = [`gcs:${USER}/result.png`]; original.data.status = 'completed'; original.data.generationRunId = 'old-run';
  const db = fakeDb({ flows: [record(graph([original], []))] });
  const result = await service.updateMcpFlow(actor(db), { flow_id: FLOW, expected_updated_at: DATE,
    nodes: [{ id: 'g', type: 'imageGenNode', settings: { prompt: 'New prompt' } }] });
  const saved = db.rows.flows[0].flow_data.nodes[0];
  assert.equal(saved.data.prompt, 'New prompt'); assert.deepEqual(saved.data.generatedImages, [`gcs:${USER}/result.png`]);
  assert.equal(saved.data.generationRunId, 'old-run'); assert.equal(saved.data.status, 'completed');
  assert.match(db.rows.flows[0].flow_data._mcp.graph_revision, /^[a-f0-9-]{36}$/);
  assert.notEqual(result.updated_at, DATE);
});
test('update rejects stale revisions and races without overwriting newer work', async () => {
  const stored = record(graph([node({ id: 'p', type: 'promptNode' })], []));
  const db = fakeDb({ flows: [stored] });
  await assert.rejects(service.updateMcpFlow(actor(db), { flow_id: FLOW, expected_updated_at: '2025-01-01T00:00:00.000Z', title: 'Old edit' }), /changed/);
  const raced = fakeDb({ flows: [stored] }, (query, rows) => { if (query.kind === 'update') rows.flows[0].updated_at = '2026-12-15T12:01:00.000Z'; });
  await assert.rejects(service.updateMcpFlow(actor(raced), { flow_id: FLOW, expected_updated_at: DATE, title: 'Raced edit' }), /changed while saving/);
  assert.equal(raced.rows.flows[0].title, 'Original');
});
test('new connections cannot reuse a retained edge ID after reordering', async () => {
  const stored = graph([node({ id: 'a', type: 'imageInputNode' }), node({ id: 'b', type: 'imageInputNode' }), node({ id: 'g', type: 'imageGenNode' })], [edge('a', 'g')]);
  const db = fakeDb({ flows: [record(stored)] });
  await service.updateMcpFlow(actor(db), { flow_id: FLOW, expected_updated_at: DATE, edges: [edge('b', 'g', 'image', 'ref_1'), edge('a', 'g')] });
  const edges = db.rows.flows[0].flow_data.edges;
  assert.equal(edges[1].id, stored.edges[0].id); assert.notEqual(edges[0].id, edges[1].id);
});
test('running jobs cannot be deleted, have their settings changed, or receive changed upstream prompts', async () => {
  const storedGraph = graph([node({ id: 'p', type: 'promptNode', settings: { prompt: 'Original' } }), node({ id: 'g', type: 'imageGenNode' })], [edge('p', 'g', 'prompt', 'prompt')]);
  storedGraph.nodes[1].data.status = 'processing'; storedGraph.nodes[1].data.pendingRequestId = 'provider-request';
  for (const change of [
    { nodes: [{ id: 'p', type: 'promptNode' }], edges: [] },
    { nodes: [{ id: 'p', type: 'promptNode', settings: { prompt: 'Changed' } }, { id: 'g', type: 'imageGenNode' }] },
    { nodes: [{ id: 'p', type: 'promptNode' }, { id: 'g', type: 'imageGenNode', settings: { resolution: '2K' } }] },
  ]) {
    const db = fakeDb({ flows: [record(storedGraph)] });
    await assert.rejects(service.updateMcpFlow(actor(db), { flow_id: FLOW, expected_updated_at: DATE, ...change }), /running jobs/);
  }
});
test('context discovery is bounded, searches names, and only lists current user assets and flows', async () => {
  const db = fakeDb({ flows: [record({ nodes: [], edges: [] }), record({ nodes: [], edges: [] }, { id: REQUEST, user_id: OTHER })],
    generations: [{ id: ASSET, user_id: USER, status: 'completed', media_type: 'image', media_url: `gcs:${USER}/image.png`, prompt: 'Campaign', created_at: DATE },
      { id: REQUEST, user_id: OTHER, status: 'completed', media_type: 'image', media_url: `gcs:${OTHER}/image.png`, prompt: 'Campaign', created_at: DATE }] });
  const result = await service.getMcpContext(actor(db), { limit: 1 });
  assert.equal(result.flows.length, 1); assert.equal(result.assets.length, 1); assert.equal(result.assets[0].asset_id, ASSET);
  assert.equal(JSON.stringify(result).includes(OTHER), false);
  const search = await service.getMcpContext(actor(db), { query: 'Absent' });
  assert.deepEqual(search.flows, []); assert.deepEqual(search.assets, []);
});

test('saved MCP flows can use verified uploads and round-trip ordered Seedance reference edges', async () => {
  const db = fakeDb();
  const created = await service.createMcpFlow(actor(db), createInput({
    nodes: [{ id: 'scene', type: 'imageInputNode', upload_id: REQUEST }, { id: 'pack', type: 'imageInputNode', upload_id: ASSET },
      { id: 'motion', type: 'referenceVideoNode', settings: { prompt: 'Move @image2 into @image1', model: 'seedance-2-5' } }],
    edges: [edge('scene', 'motion', 'image', 'reference_images'), edge('pack', 'motion', 'image', 'reference_images')],
  }));
  const saved = db.rows.flows[0].flow_data;
  assert.equal(saved.nodes[1].data.imageUrl, 'gcs:' + USER + '/mcp-uploads/' + ASSET);
  assert.equal(saved.nodes[2].data.referenceDuration, 5);
  const result = await service.getMcpFlow(actor(db), { flow_id: created.flow_id });
  assert.equal(result.nodes[2].type, 'referenceVideoNode');
  assert.deepEqual(result.edges.map(e => e.source), ['scene', 'pack']);
  assert.equal(schema.CreateFlowInputSchema.safeParse(createInput({ nodes: [{ id: 'upload', type: 'imageInputNode',
    asset_id: ASSET, upload_id: REQUEST }], edges: [] })).success, false);
});

test('Happy Wan Prime reference flows can save and read all 60 inputs without truncating the graph', async () => {
  const db = fakeDb();
  const refs = Array.from({ length: 60 }, (_, i) => ({ id: 'ref' + i, type: i < 50 ? 'imageInputNode' : 'videoInputNode' }));
  const settings = { model: 'happy-wan-prime', referenceDuration: 45, prompt: 'x'.repeat(25_000) };
  const nodes = [...refs, { id: 'motion', type: 'referenceVideoNode', settings }];
  const edges = refs.map(({ id }, i) => i < 50 ? edge(id, 'motion', 'image', 'reference_images') : edge(id, 'motion', 'video', 'reference_videos'));
  const { flow_id } = await service.createMcpFlow(actor(db), createInput({ nodes, edges }));
  const saved = await service.getMcpFlow(actor(db), { flow_id });
  assert.equal(saved.graph_truncated, false);
  assert.equal(saved.nodes.length, 61);
  assert.deepEqual(saved.nodes.at(-1).settings, { ...settings, videoResolution: '1080p', aspectRatio: 'adaptive' });
  assert.deepEqual(saved.edges, edges);
  const revised = await service.updateMcpFlow(actor(db), { flow_id, expected_updated_at: saved.updated_at, nodes, edges });
  assert.deepEqual(revised.nodes, saved.nodes);
  assert.equal(schema.CreateFlowInputSchema.safeParse(createInput({ nodes: [...nodes, ...refs.slice(0, 4)], edges })).success, false);
});

test('connector replacements cannot discard private character cards or Higgsfield model settings', async () => {
  for (const [type, model] of [['createCharacterNode'], ['imageGenNode', 'higgsfield-soul-2'], ['referenceVideoNode', 'higgsfield-genjutsu']]) {
    const saved = { id: 'private', type, position: { x: 0, y: 0 }, data: { model, photoUrls: ['gcs:private/training.jpg'], higgsfieldSoulId: 'private-id' } };
    const db = fakeDb({ flows: [record({ nodes: [saved], edges: [], viewport: { x: 0, y: 0, zoom: 1 } })] });
    const visible = JSON.stringify(await service.getMcpFlow(actor(db), { flow_id: FLOW }));
    assert.doesNotMatch(visible, /training.jpg|private-id/);
    await assert.rejects(service.updateMcpFlow(actor(db), { flow_id: FLOW, expected_updated_at: DATE,
      nodes: [{ id: 'prompt', type: 'promptNode' }], edges: [] }), /Higgsfield nodes/);
    assert.deepEqual(db.rows.flows[0].flow_data.nodes, [saved]);
  }
});

test('connector replacements cannot discard private narration scripts and takes', async () => {
  const saved = { id: 'narrator', type: 'narrationNode', position: { x: 0, y: 0 },
    data: { narration: { paragraphs: [{ text: 'Private narration', takes: [{ url: 'gcs:private/take.mp3' }] }] } } };
  const db = fakeDb({ flows: [record({ nodes: [saved], edges: [], viewport: { x: 0, y: 0, zoom: 1 } })] });
  const visible = JSON.stringify(await service.getMcpFlow(actor(db), { flow_id: FLOW }));
  assert.doesNotMatch(visible, /Private narration|private\/take.mp3/);
  await assert.rejects(service.updateMcpFlow(actor(db), { flow_id: FLOW, expected_updated_at: DATE,
    nodes: [{ id: 'prompt', type: 'promptNode' }], edges: [] }), /Narration nodes/);
  assert.deepEqual(db.rows.flows[0].flow_data.nodes, [saved]);
});
