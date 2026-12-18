import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadTypeScript } from './helpers/load-typescript.mjs';

function harness(metadata) {
  const original = { nodes: [{ id: 'image', type: 'imageGenNode', data: { status: 'completed', generatedImages: ['gcs:alice/image.png'] } }], edges: [], ...metadata };
  let writes = 0;
  let saved;
  const admin = { from: () => {
    let update;
    const query = {
      select: () => query, eq: () => query,
      maybeSingle: async () => ({ data: { user_id: 'alice', flow_data: original, updated_at: '2026-12-15T00:00:00.000Z', lifecycle_state: 'active' } }),
      update: value => { update = value; return query; },
      then: resolve => { if (update) { writes++; saved = update; } return Promise.resolve({ data: [{ id: 'flow' }] }).then(resolve); },
    };
    return query;
  } };
  const { PATCH } = loadTypeScript('src/app/api/flows/[flowId]/autosave/route.ts', {
    '@/lib/supabase/server': { createAdminClient: () => admin, createClient: async () => ({ auth: { getUser: async () => ({ data: { user: { id: 'alice' } } }) } }) },
    '@/lib/flowMedia': { signFlowMedia: async value => value },
  });
  const save = body => PATCH(new Request('https://glide.example/api/flows/flow/autosave', { method: 'PATCH', body: JSON.stringify({ baseNodes: original.nodes, flowData: original, ...body }) }), { params: Promise.resolve({ flowId: 'flow' }) });
  return { save, get writes() { return writes; }, get saved() { return saved; } };
}

test('a stale browser cannot overwrite a graph edited through MCP', async () => {
  const h = harness({ _mcp: { graph_revision: 'new-revision', creation_hash: 'creation' } });
  const response = await h.save({ baseMcpRevision: 'old-revision' });
  assert.equal(response.status, 409);
  assert.equal((await response.json()).code, 'mcp_revision_conflict');
  assert.equal(h.writes, 0);
});

test('old tabs without a connector revision also fail safely after an MCP edit', async () => {
  const h = harness({ _mcp: { graph_revision: 'new-revision' } });
  assert.equal((await h.save({})).status, 409);
  assert.equal(h.writes, 0);
});

test('current browser saves retain server-owned idempotency metadata', async () => {
  const metadata = { graph_revision: 'current', creation_hash: 'creation' };
  const h = harness({ _mcp: metadata });
  const response = await h.save({ baseMcpRevision: 'current', flowData: { nodes: [], edges: [], _mcp: { graph_revision: 'forged', creation_hash: 'forged' } } });
  assert.equal(response.status, 200);
  assert.deepEqual(h.saved.flow_data._mcp, metadata);
});

test('ordinary flows keep existing autosave behavior and cannot forge connector metadata', async () => {
  const h = harness({});
  const response = await h.save({ flowData: { nodes: [], edges: [], _mcp: { graph_revision: 'forged' } } });
  assert.equal(response.status, 200);
  assert.equal(h.saved.flow_data._mcp, undefined);
});
