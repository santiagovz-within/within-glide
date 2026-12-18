import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import ts from 'typescript';

const require = createRequire(import.meta.url);
function load(path, deps = {}) {
  const { outputText } = ts.transpileModule(readFileSync(new URL('../' + path + '.ts', import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  const target = {};
  new Function('require', 'exports', outputText)(key => key === 'server-only' ? {} : deps[key] ?? require(key), target);
  return target;
}

const user = '11111111-1111-4111-8111-111111111111';
const sourceId = '22222222-2222-4222-8222-222222222222';
const generationIds = ['33333333-3333-4333-8333-333333333333', '44444444-4444-4444-8444-444444444444'];
const chat = { sourceType: 'chat', sourceId, generationIds };
const canvas = { ...chat, sourceType: 'canvas', nodeId: 'narrationNode-node' };
const model = load('src/lib/api/narration');
const narration = load('src/lib/narration', { './api/narration': model });
const clients = load('src/lib/flowClients');
const { NarrationAssemblyError } = load('src/lib/narrationAssembly', { '@/lib/gcs': {} });

function harness(source = chat) {
  const generations = generationIds.map((id, i) => ({
    id, model: model.NARRATION_MODELS[i].id, user_id: user, prompt: ['Hello', 'world'][i],
    source_type: source.sourceType, source_id: sourceId, node_id: source.nodeId ?? null, media_type: 'audio',
    media_url: 'gcs:' + user + '/' + id + '.mp3', status: 'completed',
    parameters: { operation: 'narration-take', paragraphId: id },
  })).reverse(); // A SELECT IN (...) has no guaranteed order.
  const tables = {
    chat_sessions: [{ id: sourceId, user_id: user, kind: 'audio' }],
    flows: [{ id: sourceId, user_id: user, flow_data: { nodes: [{ id: canvas.nodeId, type: 'narrationNode' }] } }],
    generations,
  };
  const calls = { assemble: [], upload: [], signed: [] };
  const state = { user: { id: user }, insertRace: false };
  const db = {
    auth: { getUser: async () => ({ data: { user: state.user } }) },
    from: table => {
      let insert;
      const filters = [];
      const query = {
        select() { return query; },
        insert(row) { insert = row; return query; },
        eq(key, value) { filters.push(row => (key === 'parameters->>operation' ? row.parameters.operation : row[key]) === value); return query; },
        is(key, value) { return query.eq(key, value); },
        in(key, values) { filters.push(row => values.includes(row[key])); return query; },
        contains(key, value) {
          const [{ id, type }] = value.nodes;
          filters.push(row => row[key].nodes.some(node => node.id === id && node.type === type));
          return query;
        },
        async maybeSingle() { const { data } = await query; return { data: data[0] ?? null }; },
        async single() {
          assert.equal(table, 'generations');
          tables.generations.push(insert);
          return state.insertRace ? { error: { code: '23505' } } : { data: insert };
        },
        then(resolve) { return resolve({ data: tables[table].filter(row => filters.every(f => f(row))) }); },
      };
      return query;
    },
  };
  const route = load('src/app/api/fal/narration/assemble/route', {
    '@/lib/gcs': {
      uploadToGCS: async (_audio, path, mime) => { calls.upload.push([path, mime]); return 'gcs:' + path; },
      signGcsRef: async ref => { calls.signed.push(ref); return 'https://example.com/' + ref.slice(4); },
    },
    '@/lib/api/narration': model, '@/lib/flowClients': clients, '@/lib/narration': narration,
    '@/lib/narrationAssembly': {
      NarrationAssemblyError,
      assembleNarration: async (owner, ids) => {
        assert.equal(owner, user);
        calls.assemble.push(ids);
        return { audio: Buffer.from('track'), duration: 1.32 };
      },
    },
    '@/lib/supabase/server': { createClient: async () => db },
  });
  const post = async (body = source) => {
    const response = await route.POST(new Request('https://glide.example/api/fal/narration/assemble', {
      method: 'POST', body: JSON.stringify(body),
    }));
    return { status: response.status, ...await response.json() };
  };
  return { tables, state, calls, post };
}

for (const source of [chat, canvas]) {
  test(source.sourceType + ' assembly uses saved text and ordered takes, caches retries and creates a new mix on reorder', async () => {
    const h = harness(source);
    const [first, concurrent] = await Promise.all([h.post({ ...source, prompt: 'untrusted', mediaUrl: 'https://other.example' }), h.post()]);
    assert.equal(first.status, 200);
    const g = first.generation;
    assert.equal(g.id, concurrent.generation.id);
    assert.equal(g.id, (await h.post()).generation.id);
    assert.deepEqual(h.calls.assemble, [generationIds]);
    assert.deepEqual(h.calls.upload, [[user + '/' + g.id + '.mp3', 'audio/mpeg']]);
    assert.equal(g.prompt, 'Hello\n\nworld');
    assert.equal(g.parameters.operation, 'narration-track');
    assert.deepEqual(g.parameters.generationIds, generationIds);
    assert.equal(g.node_id, source.nodeId ?? null);
    assert.equal(g.source_id, sourceId);
    assert.equal(g.model, 'elevenlabs-narration');
    assert.equal(g.fal_cost_usd, 0);
    assert.equal(g.duration_seconds, 1.32);
    assert.equal(first.mediaUrl, 'https://example.com/' + user + '/' + g.id + '.mp3');
    const reversed = await h.post({ ...source, generationIds: [...generationIds].reverse() });
    assert.notEqual(g.id, reversed.generation.id);
    assert.equal(reversed.generation.prompt, 'world\n\nHello');
  });
}

test('a concurrent insert on another instance returns the verified winning row', async () => {
  const h = harness();
  h.state.insertRace = true;
  assert.equal((await h.post()).status, 200);
  assert.equal(h.tables.generations.length, 3);
  h.tables.generations[2].media_url = 'gcs:someone-else/secret.mp3';
  assert.equal((await h.post()).status, 409);
  assert.equal(h.calls.signed.length, 1);
});

test('unowned, missing, mismatched or malformed sources cannot access media', async () => {
  const h = harness();
  for (const body of [null, { ...chat, nodeId: 'x' }, { ...canvas, nodeId: '' }, { ...chat, sourceId: 'bad' },
    ...[[], ['not-a-uuid'], Array(65).fill(sourceId), [sourceId, sourceId]].map(generationIds => ({ ...chat, generationIds }))]) {
    assert.equal((await h.post(body)).status, 400);
  }
  h.tables.chat_sessions[0].kind = 'image-video';
  assert.equal((await h.post()).status, 404);
  h.tables.chat_sessions[0].kind = 'audio';
  h.tables.chat_sessions[0].user_id = 'other';
  assert.equal((await h.post()).status, 404);
  h.tables.flows[0].flow_data.nodes[0].type = 'musicGenNode';
  assert.equal((await h.post(canvas)).status, 404);
  h.state.user = null;
  assert.equal((await h.post()).status, 401);
  assert.deepEqual(h.calls, { assemble: [], upload: [], signed: [] });
});

test('only owned completed speech from this exact node can be mixed, one take per paragraph', async () => {
  for (const change of [
    { user_id: 'other' }, { source_id: 'other' }, { source_type: 'chat' }, { node_id: 'other' }, { status: 'processing' },
    { media_type: 'video' }, { model: 'elevenlabs-music' }, { media_url: 'https://example.com/voice.mp3' },
    { media_url: 'gcs:other/voice.mp3' }, { media_url: 'gcs:' + user + '/' + generationIds[0] + '.mp3' },
    { parameters: { operation: 'narration-track' } }, { parameters: { operation: 'narration-take', paragraphId: generationIds[0] } },
  ]) {
    const h = harness(canvas);
    Object.assign(h.tables.generations[0], change);
    assert.ok([400, 409].includes((await h.post()).status));
    assert.deepEqual(h.calls, { assemble: [], upload: [], signed: [] });
  }
});

function engine(stream) {
  return load('src/lib/narrationAssembly', {
    '@/lib/gcs': { getGcsBucket: () => ({ file: path => ({ createReadStream: () => stream(path) }) }) },
  });
}

test('assembly bounds total bytes across streams before transcoding', async () => {
  const chunk = Buffer.alloc(1024 * 1024);
  const h = engine(() => Readable.from(Array(21).fill(chunk)));
  await assert.rejects(h.assembleNarration(user, generationIds), error => error.status === 413);
});

const ffmpeg = spawnSync('ffmpeg', ['-version']).status === 0;
test('native FFmpeg decodes mixed sample rates into a seekable ordered MP3 and rejects invalid inputs', {
  skip: ffmpeg ? false : 'Install FFmpeg to verify the native encoder',
}, async () => {
  const tones = [330, 880].map((hz, index) => execFileSync('ffmpeg', [
    '-nostdin', '-loglevel', 'error', '-f', 'lavfi', '-i', 'sine=frequency=' + hz + ':duration=0.45',
    '-ar', index ? '44100' : '22050', '-c:a', 'libmp3lame', '-f', 'mp3', 'pipe:1',
  ]));
  const files = new Map(generationIds.map((id, i) => [user + '/' + id + '.mp3', tones[i]]));
  const h = engine(path => Readable.from([files.get(path)]));
  const { audio, duration } = await h.assembleNarration(user, generationIds);
  assert.ok(duration > 0.85 && duration < 1.15);
  assert.ok(audio.includes('Info') || audio.includes('Xing'));
  const pcm = execFileSync('ffmpeg', ['-nostdin', '-loglevel', 'error', '-f', 'mp3', '-i', 'pipe:0',
    '-ar', '8000', '-ac', '1', '-f', 's16le', 'pipe:1'], { input: audio });
  function measuredFrequency(start) {
    let zeroes = 0;
    for (let i = start; i < start + 1600; i++) {
      if (pcm.readInt16LE(2 * i) <= 0 && pcm.readInt16LE(2 * (i + 1)) > 0) zeroes++;
    }
    return zeroes * 5;
  }
  assert.ok(Math.abs(measuredFrequency(1000) - 330) < 10);
  assert.ok(Math.abs(measuredFrequency(5500) - 880) < 10);
  assert.ok((await h.assembleNarration(user, [generationIds[0]])).duration > 0.4);
  const full = engine(() => Readable.from([tones[1]]));
  const batch = await full.assembleNarration(user, Array.from({ length: narration.MAX_PARAGRAPHS }, (_, i) => String(i)));
  assert.ok(batch.duration > 0.43 * narration.MAX_PARAGRAPHS);
  const invalid = engine(() => Readable.from([Buffer.from('#EXTM3U\nfile:///etc/passwd')]));
  await assert.rejects(invalid.assembleNarration(user, generationIds), error => error.status === 502);
});
