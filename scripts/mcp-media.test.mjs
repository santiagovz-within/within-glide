import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { loadTypeScript } from './helpers/load-typescript.mjs';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { PGlite } from '@electric-sql/pglite';

const user = '00000000-0000-4000-8000-000000000001';
const other = '00000000-0000-4000-8000-000000000002';
const flowId = '00000000-0000-4000-8000-000000000003';
const schemas = loadTypeScript('src/lib/mcp/mediaSchemas.ts');
const operations = loadTypeScript('src/lib/mcp/operations.ts');
const graph = loadTypeScript('src/lib/mcp/flowSchema.ts');
const review = loadTypeScript('src/lib/mcp/review.ts', { 'server-only': {}, './vision': { MCP_QA_PAGE_SIZE: 2 } });
const clone = value => value === undefined ? undefined : structuredClone(value);

function harness() {
  const db = {
    mcp_jobs: [], generations: [], daily_budget_ledger: [], profiles: [{ id: user, approved: true }],
    flows: [{ id: flowId, user_id: user, client_id: randomUUID(), is_gcs_only: false, updated_at: '2026-12-01T00:00:00.000Z',
      flow_data: { nodes: [{ id: 'prompt', type: 'promptNode', position: { x: 0, y: 0 }, data: { prompt: 'Keep me' } }], edges: [], viewport: { x: 0, y: 0, zoom: 1 } } }],
  };
  const calls = { payloads: [], submissions: 0, polls: 0, downloads: 0, uploads: 0, budget: 0, failedSettlements: 0 };
  const state = { budgetError: null, submitError: null, pollError: null, uploadError: null, signError: null, bannedUntil: null, verified: true, providerStatus: 'COMPLETED', failFlowWrites: 0, acceptedDelay: null, outputHost: 'v3.fal.media' };
  const client = {
    auth: { admin: { getUserById: async id => ({ data: { user: { id, email: state.verified ? 'person@within.co' : 'person@outside.co', email_confirmed_at: '2026-01-01', banned_until: state.bannedUntil } }, error: null }) } },
    from(table) {
      const filters = []; let action = 'select', values, returning = false, single = false, maximum = Infinity, order;
      let promise;
      const q = {
        select() { returning = true; return q; },
        insert(value) { action = 'insert'; values = value; return q; },
        update(value) { action = 'update'; values = value; return q; },
        eq(key, value) { filters.push(row => row[key] === value); return q; },
        in(key, values) { filters.push(row => values.includes(row[key])); return q; },
        not(key, _operator, value) { filters.push(row => row[key] !== value); return q; },
        limit(value) { maximum = value; return q; },
        order(key) { order = key; return q; },
        maybeSingle() { single = true; return q; },
        single() { single = true; return q; },
        then(resolve, reject) {
          if (!promise) promise = Promise.resolve().then(() => {
            let rows = db[table].filter(row => filters.every(filter => filter(row)));
            if (action === 'insert') {
              if (table === 'mcp_jobs' && db[table].some(row => row.user_id === values.user_id && row.request_key === values.request_key)) return { error: { code: '23505' }, data: null };
              if (db[table].some(row => row.id === values.id)) return { error: { code: '23505' }, data: null };
              db[table].push(clone(values)); rows = [db[table].at(-1)];
            }
            if (action === 'update') {
              if (table === 'flows' && state.failFlowWrites > 0) { state.failFlowWrites--; return { data: [], error: null }; }
              for (const row of rows) Object.assign(row, clone(values));
            }
            if (order) rows = [...rows].sort((a, b) => String(a[order]).localeCompare(String(b[order])));
            rows = rows.slice(0, maximum);
            return { data: returning || action === 'select' ? clone(single ? rows[0] ?? null : rows) : null, error: null };
          });
          return promise.then(resolve, reject);
        },
      };
      return q;
    },
  };
  const deps = {
    'server-only': {}, './mediaSchemas': schemas, './operations': operations, './review': review,
    '@/lib/supabase/server': { createAdminClient: () => client },
    '@/lib/mcp/flowSchema': graph,
    '@/lib/mcp/flows': { resolveMcpAsset: async (actor, input) => {
      if (input.upload_id) {
        const upload = state.uploads?.[input.upload_id];
        if (!upload) throw Object.assign(new Error('Upload not found'), { status: 404 });
        return upload;
      }
      if (input.source) {
        const flow = db.flows.find(row => row.id === input.source.flow_id && row.user_id === actor.userId);
        const node = flow?.flow_data.nodes.find(row => row.id === input.source.node_id);
        const ref = node?.data.gifUrl ?? node?.data.mediaUrl ?? node?.data.imageUrl;
        if (!ref) throw Object.assign(new Error('Asset not found'), { status: 404 });
        return { ref, mediaType: input.source.media_type };
      }
      const asset = db.generations.find(row => row.id === input.asset_id && row.user_id === actor.userId && row.status === 'completed');
      if (!asset) throw Object.assign(new Error('Asset not found'), { status: 404 });
      return { ref: asset.media_url, mediaType: asset.media_type };
    } },
    '@/lib/dailyBudgetServer': { assertDailyBudget: async () => { calls.budget++; if (calls.budget > state.allowedJobs) throw Object.assign(new Error('Insufficient budget'), { status: 402 }); if (state.budgetError) throw state.budgetError; } },
    '@/lib/falStorage': { getFalStorageHeaders: async () => undefined },
    '@/lib/falErrors': { isTerminalFalError: () => false },
    '@/lib/budgetedFal': {
      settleFalBudget: async (_request, _units, failed) => { if (failed) calls.failedSettlements++; },
      submitBudgetedFal: async (_owner, endpoint, options) => { calls.payloads.push({ endpoint, ...options }); calls.submissions++; if (state.acceptedDelay) await state.acceptedDelay; if (state.submitError) throw state.submitError; return { request_id: 'provider-id-' + calls.submissions }; },
    },
    '@fal-ai/client': { ApiError: class extends Error {}, fal: { config() {}, queue: { status: async () => {
      calls.polls++; if (state.pollError) throw state.pollError; return { status: state.providerStatus, response_url: 'https://queue.fal.run/result' };
    } } } },
    '@/lib/falResult': { fetchFalQueueResult: async () => ({ data: { video: { url: `https://${state.outputHost}/result.mp4` }, image: { url: `https://${state.outputHost}/result.png`, width: 1024, height: 1024 } }, billableUnits: 1 }),
      getFalBillingColumns: async () => ({ fal_cost_usd: 0.1 }), mergeFalBillingParameters: (p, b) => ({ ...p, falBilling: b }) },
    '@/lib/gcs': { getSignedReadUrl: async path => { if (state.signError) throw state.signError; return `https://storage.example/${path}`; } },
    '@/lib/mediaDerivatives': { uploadMediaToGCS: async (buffer, path, contentType) => {
      calls.uploads++;
      if (state.uploadError) throw state.uploadError;
      calls.saved = { buffer, contentType };
      return `gcs:${path}`;
    } },
  };
  const api = loadTypeScript('src/lib/mcp/media.ts', deps);
  const fetch = async () => { calls.downloads++; return new Response(new Uint8Array([137, 80, 78, 71]), { headers: { 'content-type': 'image/png' } }); };
  return { api, db, calls, state, client, actor: { userId: user, supabase: client }, fetch };
}
const input = () => ({ request_id: randomUUID(), flow_id: flowId, operation: 'generate', prompt: 'A beach scene' });

test('schemas reject remote URLs, unknown parameters, invalid kinds and unsupported edit settings', () => {
  const i = input();
  for (const invalid of [{ ...i, image_url: 'http://localhost' }, { ...i, endpoint: 'custom' }, { ...i, prompt: '' }, { ...i, resolution: '16K' }, { ...i, operation: 'edit' }]) {
    assert.equal(schemas.ProcessImageInputSchema.safeParse(invalid).success, false);
  }
  assert.equal(schemas.ProcessVideoInputSchema.safeParse({ ...i, operation: 'outpaint', asset_id: randomUUID() }).success, false);
  assert.equal(schemas.ProcessVideoInputSchema.safeParse({ ...i, source: { flow_id: flowId, node_id: 'input', media_type: 'video' } }).success, false);
});

test('fixed provider mappings use reviewed endpoints and preserve image source parameters', () => {
  const { api } = harness();
  const parsed = schemas.ProcessImageInputSchema.parse({ ...input(), operation: 'edit', asset_id: randomUUID() });
  const edit = api.buildMcpImageOperation(parsed, 'https://source');
  assert.equal(edit.endpoint, 'google/nano-banana-3/edit'); assert.deepEqual(edit.input.image_urls, ['https://source']);
  const video = api.buildMcpVideoOperation(schemas.ProcessVideoInputSchema.parse({ ...input(), asset_id: randomUUID() }), 'https://source');
  assert.equal(video.model, 'seedance-2');
  assert.equal(video.input.duration, '5'); assert.equal(video.input.generate_audio, false); assert.equal(video.input.image_url, 'https://source');
  assert.equal(video.input.aspect_ratio, undefined); // The start frame determines the aspect ratio.
  assert.match(schemas.ProcessVideoInputSchema.shape.aspect_ratio.description, /inherits the source image ratio/);
  const expanded = api.buildMcpVideoOperation(schemas.ProcessVideoInputSchema.parse({ ...input(), operation: 'outpaint', asset_id: randomUUID(), source_width: 1920, source_height: 1080, source_duration_seconds: 5 }), 'https://video');
  assert.equal(expanded.endpoint, 'lightricks/ltx-2.5/reframe'); assert.equal(expanded.nodeType, 'modifyNode');
  assert.equal(api.mediaRequestHash('image', parsed), api.mediaRequestHash('image', Object.fromEntries(Object.entries(parsed).reverse())));
});

test('same-flow GIF source uses its gif connector and output-only sources get an input snapshot', async () => {
  for (const type of ['videoToGifNode', 'outputNode']) {
    const h = harness();
    const ref = `gcs:${user}/original.gif`;
    h.db.flows[0].flow_data.nodes.push({ id: 'source', type, position: { x: 100, y: 100 }, data: type === 'videoToGifNode' ? { gifUrl: ref } : { mediaUrl: ref, mediaType: 'image' } });
    const result = await h.api.processMcpImage(h.actor, { ...input(), operation: 'edit', source: { flow_id: flowId, node_id: 'source', media_type: 'image' } });
    const graph = h.db.flows[0].flow_data;
    const edge = graph.edges.find(row => row.target === result.node_id);
    assert.equal(edge.sourceHandle, type === 'videoToGifNode' ? 'gif' : 'image');
    assert.equal(edge.targetHandle, 'ref_0');
    if (type === 'outputNode') assert.equal(graph.nodes.find(row => row.id === edge.source).type, 'imageInputNode');
    else assert.equal(edge.source, 'source');
  }
});

test('concurrent retry uses one durable job and one provider submission', async () => {
  const h = harness(), request = input();
  const results = await Promise.all([h.api.processMcpImage(h.actor, request), h.api.processMcpImage(h.actor, request)]);
  assert.equal(results[0].job_id, results[1].job_id); assert.equal(h.calls.submissions, 1); assert.equal(h.db.mcp_jobs.length, 1);
  assert.equal(h.db.flows[0].flow_data.nodes.length, 2); assert.equal(h.db.generations.length, 1);
  assert.match(results[0].flow_url, /dashboard\/canvas-flow\//);
  await assert.rejects(h.api.processMcpImage(h.actor, { ...request, prompt: 'Changed input' }), error => error.status === 409);
  assert.equal(h.calls.submissions, 1);
});

test('ownership and budget failures happen before paid provider work', async () => {
  const h = harness();
  await assert.rejects(h.api.processMcpImage({ ...h.actor, userId: other }, input()), error => error.status === 404);
  const assetId = randomUUID(); h.db.generations.push({ id: assetId, user_id: other, status: 'completed', media_url: `gcs:${other}/image.png`, media_type: 'image' });
  await assert.rejects(h.api.processMcpImage(h.actor, { ...input(), operation: 'edit', asset_id: assetId }), /Asset not found/);
  h.state.budgetError = Object.assign(new Error('Daily budget reached'), { status: 402 });
  await assert.rejects(h.api.processMcpImage(h.actor, input()), /Daily budget/);
  assert.equal(h.calls.submissions, 0); assert.equal(h.db.mcp_jobs.length, 0);
});

test('GCS-only flow fails closed before a short-lived provider result can be lost', async () => {
  const h = harness(); h.db.flows[0].is_gcs_only = true;
  await assert.rejects(h.api.processMcpImage(h.actor, input()), /GCS-only/);
  assert.equal(h.calls.submissions, 0);
});

test('ambiguous submission is durable and retries never submit paid work again', async () => {
  const h = harness(), request = input(); h.state.submitError = new Error('Network disconnected');
  const result = await h.api.processMcpImage(h.actor, request);
  assert.equal(result.status, 'submission_unknown'); assert.match(result.message, /administrator/);
  const retry = await h.api.processMcpImage(h.actor, request);
  assert.equal(retry.job_id, result.job_id); assert.equal(h.calls.submissions, 1);
});

test('known pre-submission failures preserve a failed job and do not repeat charges', async () => {
  const h = harness(), request = input(); h.state.submitError = Object.assign(new Error('Input preparation failed'), { submitted: false });
  const result = await h.api.processMcpImage(h.actor, request);
  assert.equal(result.status, 'failed'); assert.equal(h.db.flows[0].flow_data.nodes[1].data.status, 'error');
  await h.api.processMcpImage(h.actor, request); assert.equal(h.calls.submissions, 1);
});

test('worker finishes media and attaches it to the saved canvas without a browser', async () => {
  const h = harness(); const originalFetch = globalThis.fetch; globalThis.fetch = h.fetch;
  try {
    const submitted = await h.api.processMcpImage(h.actor, input());
    const worker = await h.api.processPendingMcpJobs(10);
    assert.equal(worker.jobs[0].status, 'completed');
    const result = await h.api.getMcpJob(h.actor, { job_id: submitted.job_id });
    assert.equal(result.status, 'completed'); assert.equal(result.attachment, 'attached'); assert.equal(result.asset_id, submitted.job_id);
    const output = h.db.flows[0].flow_data.nodes.find(node => node.id === submitted.node_id);
    assert.deepEqual(output.data.generatedImages, [`gcs:${user}/${submitted.job_id}.png`]);
    assert.deepEqual(output.data.generationHistory, [output.data.generatedImages]); assert.equal(h.calls.downloads, 1);
    assert.equal(h.db.flows[0].flow_data.nodes[0].data.prompt, 'Keep me');
    await assert.rejects(h.api.getMcpJob({ ...h.actor, userId: other }, { job_id: submitted.job_id }), error => error.status === 404);
  } finally { globalThis.fetch = originalFetch; }
});

test('polling leases prevent duplicate finalization when get_job and worker race', async () => {
  const h = harness(); const originalFetch = globalThis.fetch; globalThis.fetch = h.fetch;
  try {
    const submitted = await h.api.processMcpImage(h.actor, input());
    await Promise.all([h.api.getMcpJob(h.actor, { job_id: submitted.job_id }), h.api.processPendingMcpJobs(10)]);
    assert.equal(h.calls.polls, 1); assert.equal(h.calls.uploads, 1); assert.equal(h.db.mcp_jobs[0].status, 'completed');
  } finally { globalThis.fetch = originalFetch; }
});

test('storage failures remain retryable and retry only persistence, never paid submission', async () => {
  const h = harness(); const originalFetch = globalThis.fetch; globalThis.fetch = h.fetch;
  try {
    const submitted = await h.api.processMcpImage(h.actor, input()); h.state.uploadError = new Error('Storage unavailable');
    const waiting = await h.api.getMcpJob(h.actor, { job_id: submitted.job_id }); assert.equal(waiting.status, 'queued');
    h.state.uploadError = null;
    const complete = await h.api.getMcpJob(h.actor, { job_id: submitted.job_id }); assert.equal(complete.status, 'completed'); assert.equal(h.calls.submissions, 1);
  } finally { globalThis.fetch = originalFetch; }
});

for (const change of ['deleted', 'superseded']) test(`completed media survives a ${change} node without overwriting new work`, async () => {
  const h = harness(); const originalFetch = globalThis.fetch; globalThis.fetch = h.fetch;
  try {
    const submitted = await h.api.processMcpImage(h.actor, input());
    if (change === 'deleted') h.db.flows[0].flow_data.nodes.pop(); else h.db.flows[0].flow_data.nodes[1].data.generationRunId = 'new-run';
    const result = await h.api.getMcpJob(h.actor, { job_id: submitted.job_id });
    assert.equal(result.status, 'completed'); assert.equal(result.attachment, change === 'deleted' ? 'node_removed' : 'node_changed');
    assert.equal(h.db.generations[0].status, 'completed');
    if (change === 'superseded') assert.equal(h.db.flows[0].flow_data.nodes[1].data.generatedImages, undefined);
  } finally { globalThis.fetch = originalFetch; }
});

test('worker does not continue unapproved or external accounts', async () => {
  const h = harness(); await h.api.processMcpImage(h.actor, input());
  h.db.profiles[0].approved = false; assert.equal((await h.api.processPendingMcpJobs()).jobs[0].status, 'account_unavailable');
  h.db.profiles[0].approved = true; h.state.verified = false; await h.api.processPendingMcpJobs();
  h.state.verified = true; h.state.bannedUntil = new Date(Date.now() + 60_000).toISOString(); await h.api.processPendingMcpJobs();
  assert.equal(h.calls.polls, 0);
});

test('an uncertain submission recovers its exact provider ID from the billing ledger without resubmitting', async () => {
  const h = harness(); const originalFetch = globalThis.fetch; globalThis.fetch = h.fetch;
  try {
    h.state.submitError = new Error('Lost submit response');
    const submitted = await h.api.processMcpImage(h.actor, input());
    const job = h.db.mcp_jobs[0];
    h.db.daily_budget_ledger.push({ user_id: user, source_type: 'canvas', source_id: flowId, node_id: job.node_id, endpoint: job.endpoint, provider_request_id: 'recovered-request' });
    const recovered = await h.api.getMcpJob(h.actor, { job_id: submitted.job_id });
    assert.equal(recovered.status, 'completed'); assert.equal(h.calls.submissions, 1);
    assert.equal(h.db.mcp_jobs[0].provider_request_id, 'recovered-request');
    assert.equal(h.db.generations[0].fal_request_id, 'recovered-request');
  } finally { globalThis.fetch = originalFetch; }
});

test('local output rejection does not mark provider inference failed or release its charge', async () => {
  const h = harness(); const originalFetch = globalThis.fetch; globalThis.fetch = h.fetch;
  try {
    const submitted = await h.api.processMcpImage(h.actor, input()); h.state.outputHost = '127.0.0.1';
    const failed = await h.api.getMcpJob(h.actor, { job_id: submitted.job_id });
    assert.equal(failed.status, 'failed'); assert.equal(h.calls.failedSettlements, 0); assert.equal(h.calls.downloads, 0);
  } finally { globalThis.fetch = originalFetch; }
});

test('provider terminal failure settles accounting and records a failed result', async () => {
  const h = harness(); const submitted = await h.api.processMcpImage(h.actor, input()); h.state.providerStatus = 'FAILED';
  const failed = await h.api.getMcpJob(h.actor, { job_id: submitted.job_id });
  assert.equal(failed.status, 'failed'); assert.equal(h.calls.failedSettlements, 1);
  assert.equal(h.db.generations[0].status, 'failed');
});

test('signing outages preserve completed asset identity and output dimensions', async () => {
  const h = harness(); const originalFetch = globalThis.fetch; globalThis.fetch = h.fetch;
  try {
    const submitted = await h.api.processMcpImage(h.actor, input()); await h.api.processPendingMcpJobs(); h.state.signError = new Error('IAM outage');
    const done = await h.api.getMcpJob(h.actor, { job_id: submitted.job_id });
    assert.equal(done.status, 'completed'); assert.equal(done.asset_id, submitted.job_id); assert.equal(done.media_url, null);
    assert.equal(done.width, 1024); assert.equal(done.height, 1024);
  } finally { globalThis.fetch = originalFetch; }
});

test('every media graph mutation rotates the external revision and retains flow creation identity', async () => {
  const h = harness(); const originalFetch = globalThis.fetch; globalThis.fetch = h.fetch;
  try {
    h.db.flows[0].flow_data._mcp = { creation_hash: 'retained', graph_revision: 'before' };
    const submitted = await h.api.processMcpImage(h.actor, input()); const afterSubmit = h.db.flows[0].flow_data._mcp.graph_revision;
    assert.notEqual(afterSubmit, 'before'); await h.api.getMcpJob(h.actor, { job_id: submitted.job_id });
    assert.notEqual(h.db.flows[0].flow_data._mcp.graph_revision, afterSubmit);
    assert.equal(h.db.flows[0].flow_data._mcp.creation_hash, 'retained');
  } finally { globalThis.fetch = originalFetch; }
});

test('migration gives only the service role access and enforces per-user idempotency', async () => {
  const db = new PGlite();
  try {
    await db.exec('CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role BYPASSRLS; CREATE SCHEMA auth; CREATE TABLE auth.users(id uuid PRIMARY KEY); CREATE TABLE flows(id uuid PRIMARY KEY);');
    await db.exec(readFileSync(new URL('../supabase/migrations/024_mcp_jobs.sql', import.meta.url), 'utf8'));
    await db.query('INSERT INTO auth.users VALUES($1),($2);', [user, other]); await db.query('INSERT INTO flows VALUES($1)', [flowId]);
    const request = randomUUID();
    const insert = owner => db.query(`INSERT INTO mcp_jobs(id,user_id,request_key,request_hash,flow_id,node_id,generation_id,media_type,operation,endpoint,model) VALUES($1,$2,$3,$4,$5,'node',$1,'image','generate','model','model')`, [randomUUID(), owner, request, 'a'.repeat(64), flowId]);
    await insert(user); await assert.rejects(insert(user), /unique/); await insert(other);
    await db.exec('SET ROLE authenticated');
    await assert.rejects(db.query('SELECT * FROM mcp_jobs'), /permission denied/);
    await assert.rejects(db.query("UPDATE mcp_jobs SET status='completed'"), /permission denied/);
    await db.exec('RESET ROLE; SET ROLE service_role'); assert.equal((await db.query('SELECT * FROM mcp_jobs')).rows.length, 2);
  } finally { await db.close(); }
});

function upload(h, mediaType = 'image') {
  const upload_id = randomUUID();
  h.state.uploads ??= {};
  h.state.uploads[upload_id] = { mediaType, ref: 'gcs:' + user + '/mcp-uploads/' + upload_id };
  return { upload_id };
}
function setupReview(t) {
  const h = harness();
  const original = process.env.MCP_JOB_RUNNER_SECRET;
  process.env.MCP_JOB_RUNNER_SECRET = 'w'.repeat(48);
  t.after(() => {
    if (original === undefined) delete process.env.MCP_JOB_RUNNER_SECRET;
    else process.env.MCP_JOB_RUNNER_SECRET = original;
  });
  t.mock.method(globalThis, 'fetch', h.fetch);
  return h;
}

test('four ordered image edits share original sources, reserve separately and recover all IDs even after a later failure', async () => {
  const h = harness();
  const primary = upload(h), pack = upload(h), bottle = upload(h);
  const request = { ...input(), ...primary, operation: 'edit', model: 'nano-banana-pro', reference_images: [pack, bottle], variant_count: 4 };
  const batch = await h.api.processMcpImage(h.actor, request);
  assert.equal(batch.requested_variants, 4);
  const ids = batch.jobs.map(j => j.job_id);
  assert.equal(new Set(ids).size, 4);
  assert.equal(h.calls.budget, 4);
  assert.equal(h.db.generations.length, 4);
  assert.equal(h.db.flows[0].flow_data.nodes.length, 8);
  assert.equal(h.db.flows[0].flow_data.edges.length, 12);
  assert.deepEqual(h.db.flows[0].flow_data.edges.slice(0, 3).map(e => e.targetHandle), ['ref_0', 'ref_1', 'ref_2']);
  const refs = [primary, pack, bottle].map(v => h.state.uploads[v.upload_id].ref);
  for (const payload of h.calls.payloads) assert.deepEqual(payload.input.image_urls, refs.map(r => 'https://storage.example/' + r.slice(4)));
  for (const row of h.db.generations) {
    assert.equal(row.model, 'nano-banana-pro');
    assert.deepEqual(row.reference_image_urls, refs);
  }
  assert.doesNotMatch(JSON.stringify(h.db), /storage\.example/);
  h.state.providerStatus = 'FAILED';
  await h.api.getMcpJob(h.actor, { job_id: ids[0] });
  const replay = await h.api.processMcpImage(h.actor, request);
  assert.equal(replay.jobs[0].status, 'failed');
  assert.deepEqual(replay.jobs.map(j => j.job_id), ids);
  await assert.rejects(h.api.processMcpImage(h.actor, { ...request, variant_count: 2 }), /different input/);
  assert.equal(h.calls.submissions, 4);
});

test('style references start at ref_0 and survive review and retries without exposing QA originals', async t => {
  const h = setupReview(t);
  for (const [model, count] of [['recraft-v4', 2], ['krea-2-large', 1]]) {
    const styles = Array.from({ length: count }, () => upload(h));
    const qa = upload(h);
    const request = { ...input(), model, reference_images: styles, qa_reference_images: [qa] };
    const refs = styles.map(item => h.state.uploads[item.upload_id].ref);
    const { job_id } = await h.api.processMcpImage(h.actor, request);
    assert.doesNotMatch(JSON.stringify(h.calls.payloads), new RegExp(qa.upload_id));
    assert.equal((await h.api.getMcpJob(h.actor, { job_id })).held_for_review, true);
    for (const style of styles) delete h.state.uploads[style.upload_id];
    assert.equal((await h.api.processMcpImage(h.actor, request)).job_id, job_id);
    const saved = await h.api.recordMcpImageReview(h.actor, {
      job_id, decision: 'approve', product: 'pass', text: 'pass', characters: 'not_applicable',
      aesthetics: 'pass', notes: 'The product and style match all references.',
      receipts: styles.map((_, index) => review.reviewReceipt(user, job_id, 2 * index)),
    });
    const { nodes, edges } = h.db.flows[0].flow_data;
    const node = nodes.find(n => n.id === saved.node_id);
    assert.equal(node.data.imagePortCount, count);
    assert.deepEqual(node.data.inputImageUrls, refs);
    assert.deepEqual(edges.filter(e => e.target === saved.node_id).map(e => e.targetHandle), styles.map((_, i) => 'ref_' + i));
    assert.deepEqual(h.db.generations.at(-1).reference_image_urls, refs);
    assert.equal(h.db.generations.at(-1).parameters.aspectRatio, '1:1');
    assert.doesNotMatch(JSON.stringify([h.db.generations, h.db.flows]), new RegExp(qa.upload_id));
    assert.doesNotMatch(JSON.stringify(h.db), /storage\.example/);
  }
  assert.equal(h.calls.submissions, 2);
});

test('Wan and MiniMax persist reference settings, clips, prices and history under the correct model', async t => {
  const h = harness();
  t.mock.method(globalThis, 'fetch', h.fetch);
  for (const model of ['wan-3-prime', 'minimax-h3-max']) {
    const clip = upload(h, 'video');
    const request = { ...input(), model, operation: 'reference', reference_images: [upload(h)], reference_videos: [clip] };
    const job = await h.api.processMcpVideo(h.actor, request);
    const wan = model === 'wan-3-prime';
    if (wan) assert.equal(job.cost_note, undefined);
    else assert.match(job.cost_note, /MiniMax H3 Max/);
    assert.equal((await h.api.getMcpJob(h.actor, { job_id: job.job_id })).attachment, 'attached');
    const row = h.db.generations.at(-1);
    assert.equal(row.model, model);
    assert.equal(row.parameters.resolution, wan ? '1080p' : '768P');
    assert.equal(row.parameters.generateAudio, wan ? true : undefined);
    assert.equal(row.parameters.aspectRatio, 'adaptive');
    assert.equal(row.parameters.duration, 5);
    assert.deepEqual(row.parameters.referenceVideoUrls, [h.state.uploads[clip.upload_id].ref]);
    assert.equal((await h.api.processMcpVideo(h.actor, request)).job_id, job.job_id);
  }
  assert.doesNotMatch(JSON.stringify(h.db), /storage\.example/);
  assert.equal(h.calls.submissions, 2);
});

test('Happy Wan Prime preserves HDR in history and on the canvas while standard 4K retries keep their previous identity', async t => {
  const h = harness();
  t.mock.method(globalThis, 'fetch', h.fetch);
  const request = { ...input(), model: 'happy-wan-prime', video_resolution: '4k' };
  const standard = await h.api.processMcpVideo(h.actor, request);
  assert.equal((await h.api.processMcpVideo(h.actor, { ...request, hdr: false })).job_id, standard.job_id);
  await assert.rejects(h.api.processMcpVideo(h.actor, { ...request, hdr: true }), /different input/);
  assert.equal(h.calls.submissions, 1);
  const hdr = { ...request, request_id: randomUUID(), operation: 'reference', reference_images: [upload(h)], hdr: true };
  const job = await h.api.processMcpVideo(h.actor, hdr);
  assert.equal((await h.api.getMcpJob(h.actor, { job_id: job.job_id })).attachment, 'attached');
  assert.equal(h.calls.payloads.at(-1).input.hdr, true);
  assert.equal(h.db.mcp_jobs.at(-1).parameters.hdr, true);
  assert.equal(h.db.generations.at(-1).parameters.hdr, true);
  assert.equal(h.db.flows[0].flow_data.nodes.find(node => node.id === job.node_id).data.hdr, true);
  assert.equal((await h.api.processMcpVideo(h.actor, hdr)).job_id, job.job_id);
  assert.equal(h.calls.submissions, 2);
});

test('Happy Wan Prime keeps a standalone end frame distinct from references across variants and retries', async () => {
  const h = harness();
  const last = upload(h);
  const request = { ...input(), model: 'happy-wan-prime', end_frame: last, variant_count: 2, duration_seconds: 45, video_resolution: '4k', generate_audio: false };
  const ref = h.state.uploads[last.upload_id].ref;
  const batch = await h.api.processMcpVideo(h.actor, request);
  const { nodes, edges } = h.db.flows[0].flow_data;
  assert.deepEqual(edges.map(edge => edge.targetHandle), ['end_frame', 'end_frame']);
  for (const job of batch.jobs) {
    const { data } = nodes.find(node => node.id === job.node_id);
    assert.equal(data.startFrameUrl, undefined);
    assert.equal(data.endFrameUrl, ref);
  }
  for (const row of h.db.generations) {
    assert.deepEqual(row.reference_image_urls, [ref]);
    assert.deepEqual(row.parameters.referenceRefs, []);
    assert.deepEqual([row.parameters.aspectRatio, row.parameters.duration, row.parameters.resolution, row.parameters.generateAudio], ['adaptive', 45, '4k', false]);
  }
  await h.api.processMcpVideo(h.actor, request);
  assert.equal(h.calls.submissions, 2);
  assert.doesNotMatch(JSON.stringify(h.db), /storage\.example/);
});

test('Happy Wan Prime can submit a full reference set and warns about input video costs', async t => {
  const h = harness();
  t.mock.method(globalThis, 'fetch', h.fetch);
  const request = { ...input(), operation: 'reference', model: 'happy-wan-prime', prompt: 'Move @Image50 like @Video10',
    reference_images: Array.from({ length: 50 }, () => upload(h)), reference_videos: Array.from({ length: 10 }, () => upload(h, 'video')) };
  const job = await h.api.processMcpVideo(h.actor, request);
  assert.match(job.cost_note, /input clips/);
  assert.equal((await h.api.getMcpJob(h.actor, { job_id: job.job_id })).attachment, 'attached');
  const graph = h.db.flows[0].flow_data;
  assert.equal(graph.edges.length, 60);
  assert.equal(h.calls.payloads[0].input.prompt, 'Move Image 50 like Video 10');
  const { parameters } = h.db.generations[0];
  assert.deepEqual([parameters.generationMode, parameters.generateAudio, parameters.resolution], ['reference-to-video', true, '1080p']);
  assert.deepEqual(parameters.referenceVideoUrls, request.reference_videos.map(clip => h.state.uploads[clip.upload_id].ref));
  assert.doesNotMatch(JSON.stringify(h.db), /storage\.example/);
});

test('Kling verifies both frames, reuses originals for variants and never persists signed URLs', async () => {
  const h = harness();
  const first = upload(h), last = upload(h);
  const request = { ...input(), ...first, model: 'kling-4', end_frame: last, variant_count: 2 };
  await assert.rejects(h.api.processMcpVideo(h.actor, { ...request, end_frame: upload(h, 'video') }), /must be an image/);
  await assert.rejects(h.api.processMcpVideo(h.actor, { ...request, end_frame: { asset_id: randomUUID() } }), /Asset not found/);
  assert.equal(h.calls.submissions, 0);
  const batch = await h.api.processMcpVideo(h.actor, request);
  const refs = [first, last].map(item => h.state.uploads[item.upload_id].ref);
  const saved = h.db.flows[0].flow_data;
  for (const job of batch.jobs) {
    const node = saved.nodes.find(n => n.id === job.node_id);
    assert.deepEqual([node.data.startFrameUrl, node.data.endFrameUrl], refs);
    assert.deepEqual(saved.edges.filter(e => e.target === job.node_id).map(e => e.targetHandle), ['start_frame', 'end_frame']);
  }
  for (const row of h.db.generations) assert.deepEqual(row.reference_image_urls, refs);
  for (const { input } of h.calls.payloads) {
    assert.deepEqual([input.start_image_url, input.end_image_url], refs.map(ref => 'https://storage.example/' + ref.slice(4)));
  }
  assert.doesNotMatch(JSON.stringify(h.db), /storage\.example/);
  await h.api.processMcpVideo(h.actor, request);
  assert.equal(h.calls.submissions, 2);
});

test('Flash keeps the frame pair and audio choice when a job completes and retries without resubmission', async t => {
  const h = harness();
  t.mock.method(globalThis, 'fetch', h.fetch);
  const first = upload(h), last = upload(h);
  const request = { ...input(), ...first, end_frame: last, model: 'seedance-2-6-flash', duration_seconds: 17, video_resolution: '1080p', generate_audio: false };
  const job = await h.api.processMcpVideo(h.actor, request);
  const result = await h.api.getMcpJob(h.actor, { job_id: job.job_id });
  assert.equal(result.attachment, 'attached');
  const refs = [first, last].map(item => h.state.uploads[item.upload_id].ref);
  const { nodes, edges } = h.db.flows[0].flow_data;
  const { data } = nodes.find(n => n.id === job.node_id);
  assert.deepEqual([data.startFrameUrl, data.endFrameUrl], refs);
  assert.deepEqual(edges.map(e => e.targetHandle), ['start_frame', 'end_frame']);
  const row = h.db.generations[0];
  assert.deepEqual(row.reference_image_urls, refs);
  assert.deepEqual([row.parameters.aspectRatio, row.parameters.duration, row.parameters.resolution, row.parameters.generateAudio], ['auto', 17, '1080p', false]);
  assert.doesNotMatch(JSON.stringify(h.db), /storage\.example/);
  await h.api.processMcpVideo(h.actor, request);
  assert.equal(h.calls.submissions, 1);
});

test('Seedance 2.6 reference jobs retain 4K settings and durable inputs in history and on the canvas', async t => {
  const h = harness();
  t.mock.method(globalThis, 'fetch', h.fetch);
  const image = upload(h), clip = upload(h, 'video');
  const request = { ...input(), operation: 'reference', model: 'seedance-2-6', prompt: 'Animate @Image1 like @Video1',
    reference_images: [image], reference_videos: [clip], duration_seconds: 17, aspect_ratio: '3:4', video_resolution: '4k', generate_audio: false };
  const job = await h.api.processMcpVideo(h.actor, request);
  assert.equal((await h.api.getMcpJob(h.actor, { job_id: job.job_id })).attachment, 'attached');
  const row = h.db.generations[0];
  assert.equal(row.parameters.generationMode, 'reference-to-video');
  assert.deepEqual([row.parameters.duration, row.parameters.resolution, row.parameters.aspectRatio, row.parameters.generateAudio], [17, '4k', '3:4', false]);
  assert.deepEqual(row.reference_image_urls, [h.state.uploads[image.upload_id].ref]);
  assert.deepEqual(row.parameters.referenceVideoUrls, [h.state.uploads[clip.upload_id].ref]);
  const { data } = h.db.flows[0].flow_data.nodes.find(n => n.id === job.node_id);
  assert.deepEqual([data.model, data.referenceDuration, data.videoResolution, data.generateAudio], ['seedance-2-6', 17, '4k', false]);
  assert.doesNotMatch(JSON.stringify(h.db), /storage\.example/);
  assert.equal((await h.api.processMcpVideo(h.actor, request)).job_id, job.job_id);
  assert.equal(h.calls.submissions, 1);
});

test('Veo text and reference video jobs keep numeric history and complete without a start node', async t => {
  const h = harness();
  t.mock.method(globalThis, 'fetch', h.fetch);
  for (const extra of [{}, { operation: 'reference', reference_images: [upload(h)] }]) {
    const job = await h.api.processMcpVideo(h.actor, { ...input(), ...extra, model: 'veo-3-1', video_resolution: '4k' });
    assert.equal(h.calls.payloads.at(-1).input.duration, '8s');
    const result = await h.api.getMcpJob(h.actor, { job_id: job.job_id });
    assert.equal(result.duration_seconds, 8);
    assert.equal(result.attachment, 'attached');
    const row = h.db.generations.at(-1);
    assert.equal(row.parameters.duration, 8);
    assert.equal(row.parameters.resolution, '4k');
    assert.equal(row.parameters.generateAudio, true);
  }
  assert.deepEqual(h.db.flows[0].flow_data.edges.map(e => e.targetHandle), ['reference_images']);
});

test('Kling video references retain their storage refs and report the right model in the cost note', async () => {
  const h = harness(), clip = upload(h, 'video');
  const job = await h.api.processMcpVideo(h.actor, { ...input(), model: 'kling-4', operation: 'reference', reference_videos: [clip] });
  assert.match(job.cost_note, /Kling 4/);
  assert.deepEqual(h.db.generations[0].parameters.referenceVideoUrls, [h.state.uploads[clip.upload_id].ref]);
  assert.doesNotMatch(JSON.stringify(h.db), /storage\.example/);
});

test('GPT Image 2.6 preserves GIF bytes, file type, animation metadata and all 16 canvas ports', async t => {
  const h = harness();
  t.mock.method(globalThis, 'fetch', async () => new Response(Buffer.from('GIF89a'), { headers: { 'Content-Type': 'application/octet-stream' } }));
  const job = await h.api.processMcpImage(h.actor, { ...input(), model: 'gpt-image-2-6', operation: 'edit', output_format: 'gif',
    ...upload(h), reference_images: Array.from({ length: 15 }, () => upload(h)) });
  const result = await h.api.getMcpJob(h.actor, { job_id: job.job_id });
  assert.match(result.media_url, /\.gif$/);
  assert.deepEqual(h.calls.saved, { buffer: Buffer.from('GIF89a'), contentType: 'image/gif' });
  const row = h.db.generations[0];
  assert.equal(row.parameters.frameCount, 9);
  assert.equal(row.parameters.frameDurationMs, 200);
  assert.equal(row.parameters.outputFormat, 'gif');
  assert.equal(row.reference_image_urls.length, 16);
  const { nodes, edges } = h.db.flows[0].flow_data;
  const rebuilt = graph.buildMcpGraph(nodes, edges.map(e => ({
    source: e.source, target: e.target, source_handle: e.sourceHandle, target_handle: e.targetHandle,
  })));
  assert.equal(rebuilt.nodes.find(n => n.id === job.node_id).data.imagePortCount, 16);
});

test('Muse edits retain ordered references, WebP output and aspect ratio on the canvas and in history', async t => {
  const h = harness();
  const buffer = Buffer.from('RIFF0000WEBP');
  t.mock.method(globalThis, 'fetch', async () => new Response(buffer, { headers: { 'Content-Type': 'application/octet-stream' } }));
  const images = Array.from({ length: 10 }, () => upload(h));
  const job = await h.api.processMcpImage(h.actor, { ...input(), model: 'muse-image-2-0', operation: 'edit', output_format: 'webp',
    aspect_ratio: '4:5', ...images[0], reference_images: images.slice(1) });
  const result = await h.api.getMcpJob(h.actor, { job_id: job.job_id });
  assert.match(result.media_url, /\.webp$/);
  assert.deepEqual(h.calls.saved, { buffer, contentType: 'image/webp' });
  const row = h.db.generations[0];
  const refs = images.map(item => h.state.uploads[item.upload_id].ref);
  assert.deepEqual(row.reference_image_urls, refs);
  assert.deepEqual([row.parameters.aspectRatio, row.parameters.outputFormat], ['4:5', 'webp']);
  const { data } = h.db.flows[0].flow_data.nodes.find(n => n.id === job.node_id);
  assert.deepEqual(data.inputImageUrls, refs);
  assert.equal(data.outputFormat, 'webp');
  assert.doesNotMatch(JSON.stringify(h.db), /storage\.example/);
});

test('GPT Image 2.6 keeps JPEG output when the download has a generic MIME type', async t => {
  const h = harness();
  const buffer = Buffer.from([0xff, 0xd8, 0xff, 0xe0]);
  t.mock.method(globalThis, 'fetch', async () => new Response(buffer, { headers: { 'Content-Type': 'application/octet-stream' } }));
  const job = await h.api.processMcpImage(h.actor, { ...input(), model: 'gpt-image-2-6', output_format: 'jpeg' });
  const result = await h.api.getMcpJob(h.actor, { job_id: job.job_id });
  assert.match(result.media_url, /\.jpg$/);
  assert.deepEqual(h.calls.saved, { buffer, contentType: 'image/jpeg' });
});

test('a partially submitted batch never switches video models when the default changes', async () => {
  const h = harness(), request = { ...input(), ...upload(h), variant_count: 2 };
  h.state.allowedJobs = 1;
  const first = await h.api.processMcpVideo(h.actor, request);
  assert.equal(first.partial, true);
  h.db.mcp_jobs[0].model = 'previous-default';
  h.state.allowedJobs = Infinity;
  const retry = await h.api.processMcpVideo(h.actor, request);
  assert.equal(retry.partial, true);
  assert.equal(retry.jobs[0].job_id, first.jobs[0].job_id);
  assert.match(retry.message, /original model/);
  assert.equal(h.calls.submissions, 1);
});

test('a budget stop returns the accepted jobs and retries only the remaining variants', async () => {
  const h = harness(), request = { ...input(), variant_count: 3 };
  h.state.allowedJobs = 1;
  const batch = await h.api.processMcpImage(h.actor, request);
  assert.equal(batch.jobs.length, 1); assert.equal(batch.partial, true);
  assert.match(batch.message, /budget/);
  assert.equal(h.calls.submissions, 1);
  h.state.allowedJobs = 4;
  const rest = await h.api.processMcpImage(h.actor, request);
  assert.equal(rest.jobs.length, 3);
  assert.equal(rest.jobs[0].job_id, batch.jobs[0].job_id);
  assert.equal(h.calls.submissions, 3);
});

test('a Seedance reference run persists image and clip edges in order, then attaches the resulting video', async t => {
  const h = harness();
  t.mock.method(globalThis, 'fetch', h.fetch);
  const request = { ...input(), operation: 'reference', prompt: 'Move @Image2 into @Image1 as in @Video1',
    reference_images: [upload(h), upload(h)], reference_videos: [upload(h, 'video')], model: 'seedance-2-5' };
  const job = await h.api.processMcpVideo(h.actor, request);
  const payload = h.calls.payloads[0];
  assert.equal(payload.input.image_urls.length, 2);
  assert.equal(payload.input.video_urls.length, 1);
  assert.equal(payload.input.prompt, request.prompt);
  const result = await h.api.getMcpJob(h.actor, { job_id: job.job_id });
  assert.match(result.media_url, /storage\.example.*\.mp4$/);
  const graph = h.db.flows[0].flow_data;
  assert.deepEqual(graph.edges.map(e => e.targetHandle), ['reference_images', 'reference_images', 'reference_videos']);
  const node = graph.nodes.find(n => n.id === job.node_id);
  assert.equal(node.type, 'referenceVideoNode');
  assert.equal(node.data.videoUrl, h.db.generations[0].media_url);
  assert.doesNotMatch(JSON.stringify(graph), /storage\.example/);
  await assert.rejects(h.api.processMcpVideo(h.actor, { ...request, request_id: randomUUID(), reference_videos: [upload(h)] }), /video/);
  assert.equal(h.calls.submissions, 1);
});

test('QA jobs stay off the canvas and gallery until every page has been delivered and checks pass', async t => {
  const h = setupReview(t);
  const original = clone(h.db.flows[0]);
  const product = upload(h);
  const request = { ...input(), operation: 'edit', ...upload(h), reference_images: [upload(h)], qa_reference_images: [product] };
  const pending = await h.api.processMcpImage(h.actor, request);
  const job_id = pending.job_id;
  assert.equal(pending.held_for_review, true);
  assert.doesNotMatch(JSON.stringify(h.calls.payloads), new RegExp(product.upload_id));
  assert.equal(h.calls.payloads[0].input.image_urls.length, 2);
  await h.api.processPendingMcpJobs();
  const done = await h.api.getMcpJob(h.actor, { job_id });
  assert.equal(done.status, 'completed'); assert.equal(done.width, 1024);
  assert.equal(done.asset_id, undefined); assert.equal(done.media_url, undefined);
  assert.equal(h.db.generations.length, 0); assert.deepEqual(h.db.flows[0], original);
  const verdict = { job_id, decision: 'approve', product: 'pass', text: 'pass', characters: 'not_applicable',
    aesthetics: 'pass', notes: 'Packaging, logo, details and lighting match.',
    receipts: [review.reviewReceipt(user, job_id, 0), review.reviewReceipt(user, job_id, 2)] };
  await assert.rejects(h.api.recordMcpImageReview({ ...h.actor, userId: other }, verdict), /not found/);
  await assert.rejects(h.api.recordMcpImageReview(h.actor, { ...verdict, receipts: [verdict.receipts[0], review.reviewReceipt(other, job_id, 2)] }), /reference_offset: 2/);
  for (const field of [{ product: 'not_applicable' }, { characters: 'fail' }, { text: 'uncertain' }, { aesthetics: 'not_applicable' }]) {
    await assert.rejects(h.api.recordMcpImageReview(h.actor, { ...verdict, ...field }), /verified checks/);
  }
  const maybe = await h.api.recordMcpImageReview(h.actor, { ...verdict, decision: 'needs_review', text: 'uncertain' });
  assert.equal(maybe.held_for_review, true); assert.equal(maybe.review.decision, 'needs_review');
  h.db.flows[0].client_id = randomUUID();
  await assert.rejects(h.api.recordMcpImageReview(h.actor, verdict), /client changed/);
  assert.equal(h.db.mcp_jobs[0].parameters.review.decision, 'needs_review');
  h.db.flows[0].client_id = original.client_id;
  h.state.failFlowWrites = 4;
  await assert.rejects(h.api.recordMcpImageReview(h.actor, verdict), /flow changed/i);
  assert.equal(h.db.generations.length, 0); assert.deepEqual(h.db.flows[0], original);
  const saved = await h.api.recordMcpImageReview(h.actor, verdict);
  assert.equal(saved.asset_id, job_id); assert.match(saved.media_url, /storage\.example/);
  assert.equal(saved.review.decision, 'approve'); assert.equal(saved.attachment, 'attached');
  assert.deepEqual(await h.api.recordMcpImageReview(h.actor, verdict), saved);
  assert.equal(h.db.generations.length, 1);
  assert.equal(h.db.generations[0].fal_cost_usd, 0.1);
  assert.equal(h.db.generations[0].created_at, h.db.mcp_jobs[0].created_at);
  assert.equal(h.db.generations[0].reference_image_urls.length, 2);
  assert.doesNotMatch(JSON.stringify([h.db.generations, h.db.flows]), new RegExp(product.upload_id));
  assert.equal(h.db.flows[0].flow_data.nodes.length, 4);
  assert.equal(h.calls.submissions, 1);
});

test('rejected held work stays private and cannot be published by retrying submission or changing verdict', async t => {
  const h = setupReview(t);
  const original = clone(h.db.flows[0]);
  const request = { ...input(), review_before_save: true };
  const { job_id } = await h.api.processMcpImage(h.actor, request);
  const reject = { job_id, decision: 'reject', product: 'not_applicable', aesthetics: 'pass', characters: 'fail',
    text: 'not_applicable', notes: 'Left hand has six fingers.' };
  await assert.rejects(h.api.recordMcpImageReview(h.actor, reject), /completed image/);
  await h.api.getMcpJob(h.actor, { job_id });
  const result = await h.api.recordMcpImageReview(h.actor, reject);
  assert.equal(result.review.decision, 'reject');
  assert.equal(result.media_url, undefined);
  await assert.rejects(h.api.recordMcpImageReview(h.actor, { ...reject, decision: 'approve' }), /final review/);
  assert.deepEqual(await h.api.processMcpImage(h.actor, request), result);
  assert.equal(h.db.generations.length, 0); assert.deepEqual(h.db.flows[0], original);
  assert.equal(h.calls.submissions, 1);
});
