import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createRequire } from 'node:module';
import sharp from 'sharp';
import { loadTypeScript } from './helpers/load-typescript.mjs';

// The TS test loader emits CommonJS; use the same SDK instance on both sides.
const { createMcpHandler } = createRequire(import.meta.url)('@modelcontextprotocol/server');

const budgets = new Map();
const budgetReads = [];
const dailyBudget = (overrides = {}) => ({
  day: '2026-12-16', resetsAt: '2026-12-17T06:00:00Z', spentUsd: 0, reservedUsd: 0,
  limitUsd: 200, remainingUsd: 200, warningAcknowledged: false, capped: false, request: null, ...overrides,
});
const fakeDb = { async rpc(name, { p_user: userId }) {
  assert.equal(name, 'glide_budget_state');
  budgetReads.push(userId);
  const value = budgets.get(userId);
  return value instanceof Error ? { data: null, error: { message: 'Budget lookup failed' } }
    : { data: value ?? dailyBudget(), error: null };
} };
const budget = loadTypeScript('src/lib/dailyBudgetServer.ts', {
  'server-only': {},
  '@/lib/supabase/server': { createAdminClient: () => fakeDb },
});
const clients = loadTypeScript('src/lib/flowClients.ts');
const calls = [];
const implemented = Object.fromEntries(['getMcpContext', 'getMcpFlow', 'createMcpFlow', 'updateMcpFlow', 'processMcpImage', 'processMcpVideo', 'getMcpJob',
  'uploadMcpMedia', 'requestMcpUploadLink', 'inspectMcpImages', 'recordMcpImageReview'].map(name => [name, async (actor, input) => {
  calls.push({ name, userId: actor.userId, input });
  return { user_id: actor.userId, status: 'pending', job_id: input.request_id };
}]));
const auth = {
  requireMcpScope(principal, scope) {
    if (!principal.scopes.includes(scope)) throw Object.assign(new Error('Missing required permission'), { code: 'insufficient_scope', status: 403 });
  },
};
const { createGlideMcpServer } = loadTypeScript('src/lib/mcp/server.ts', {
  '@/lib/supabase/server': { createAdminClient: () => fakeDb },
  '@/lib/mcp/auth': auth,
  '@/lib/mcp/flows': implemented,
  '@/lib/mcp/media': implemented,
  '@/lib/dailyBudgetServer': budget,
  '@/lib/flowClients': clients,
  'server-only': {},
});
const allScopes = ['glide:read', 'glide:write', 'glide:generate'];
const principal = (userId, scopes = allScopes) => ({ userId, scopes, clientId: 'glide-claude', grantId: 'grant' });
const handler = (actor, services) => createMcpHandler(() => createGlideMcpServer(actor, services), { legacy: 'stateless', maxRequestBodySize: 524288 });

async function rpc(client, method, params = {}, modern = false) {
  const headers = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', 'MCP-Protocol-Version': modern ? '2026-07-28' : '2025-11-25' };
  if (modern) {
    params = { ...params, _meta: {
      'io.modelcontextprotocol/protocolVersion': '2026-07-28',
      'io.modelcontextprotocol/clientInfo': { name: 'glide-test', version: '1' },
      'io.modelcontextprotocol/clientCapabilities': {},
    } };
    headers['Mcp-Method'] = method;
    if (method === 'tools/call') headers['Mcp-Name'] = params.name;
  }
  const response = await client.fetch(new Request('https://glide.example/api/mcp', {
    method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  }));
  const body = await response.text();
  const message = body.startsWith('data:') || body.startsWith('event:')
    ? JSON.parse(body.split('\n').find(line => line.startsWith('data:')).slice(5).trim())
    : JSON.parse(body);
  return { response, message };
}

test('Claude legacy initialization and tool discovery expose all MCP tools', async () => {
  const client = handler(principal('alice'));
  const initialized = await rpc(client, 'initialize', { protocolVersion: '2025-11-25', clientInfo: { name: 'claude', version: 'test' }, capabilities: {} });
  assert.equal(initialized.response.status, 200);
  assert.equal(initialized.message.result.serverInfo.name, 'within-glide');
  assert.match(initialized.message.result.instructions, /budget.warning/);
  assert.match(initialized.message.result.instructions, /once per warning ID/);
  const listed = await rpc(client, 'tools/list');
  assert.deepEqual(listed.message.result.tools.map(tool => tool.name).sort(), ['create_flow', 'get_context', 'get_flow', 'get_job', 'inspect_images', 'process_image', 'process_video', 'record_image_review', 'request_upload_link', 'update_flow', 'upload_media']);
  const image = listed.message.result.tools.find(tool => tool.name === 'process_image');
  assert.equal(image.inputSchema.type, 'object');
  assert.ok(image.inputSchema.required.includes('request_id'));
  assert.equal(image.annotations.readOnlyHint, false);
  assert.equal(image.annotations.idempotentHint, true);
  await client.close();
});

test('modern protocol tool discovery is supported too', async () => {
  const client = handler(principal('alice'));
  const listed = await rpc(client, 'tools/list', {}, true);
  assert.equal(listed.response.status, 200, JSON.stringify(listed.message));
  assert.equal(listed.message.result.tools.length, 11);
  await client.close();
});

test('both public clients discover and can submit the new models with the usual generation scopes', async () => {
  for (const clientId of ['glide-claude', 'glide-within-generation-tools']) {
    const client = handler({ ...principal('model-test'), clientId });
    try {
      const tools = (await rpc(client, 'tools/list')).message.result.tools;
      const images = ['gpt-image-2-6', 'recraft-v4', 'krea-2-large', 'muse-image-2-0', 'seedream-5'];
      assert.match(tools.find(tool => tool.name === 'process_image').description, /Seedream 5 Pro \(seedream-5\)/);
      for (const model of [...images, 'kling-4', 'veo-3-1', 'wan-3-prime', 'happy-wan-prime', 'minimax-h3-max', 'minimax-h3', 'seedance-2-6', 'seedance-2-6-flash']) {
        const name = images.includes(model) ? 'process_image' : 'process_video';
        const schema = tools.find(tool => tool.name === name).inputSchema;
        assert.ok(schema.properties.model.enum.includes(model));
        if (model === 'happy-wan-prime') {
          assert.equal(schema.properties.hdr.type, 'boolean');
          assert.equal(schema.properties.duration_seconds.maximum, 45);
          assert.equal(schema.properties.prompt.maxLength, 25_000);
          assert.equal(schema.properties.reference_images.maxItems, 50);
        }
        const args = { model, operation: 'generate', prompt: 'A product on a table',
          ...(model === 'happy-wan-prime' ? { video_resolution: '4k', hdr: true } : {}),
          request_id: '11111111-1111-4111-8111-111111111111', flow_id: '22222222-2222-4222-8222-222222222222' };
        const { message } = await rpc(client, 'tools/call', { name, arguments: args });
        assert.equal(message.result.structuredContent.status, 'pending');
        assert.equal(calls.at(-1).input.model, model);
        if (model === 'happy-wan-prime') assert.equal(calls.at(-1).input.hdr, true);
        if (name === 'process_video') assert.equal(calls.at(-1).input.duration_seconds, model === 'veo-3-1' ? 8 : 5);
      }
    } finally { await client.close(); }
  }
});

test('read-only grants cannot discover or invoke paid/mutating tools', async () => {
  const client = handler(principal('reader', ['glide:read']));
  const listed = await rpc(client, 'tools/list');
  assert.deepEqual(listed.message.result.tools.map(tool => tool.name).sort(), ['get_context', 'get_flow', 'get_job', 'inspect_images']);
  const before = calls.length;
  const denied = await rpc(client, 'tools/call', { name: 'process_image', arguments: {} });
  assert.ok(denied.message.error || denied.message.result?.isError);
  assert.equal(calls.length, before);
  await client.close();
});

const heldJob = '11111111-1111-4111-8111-111111111111';
const uploadId = '22222222-2222-4222-8222-222222222222';
const assessment = {
  job_id: heldJob, decision: 'approve', product: 'pass', aesthetics: 'pass', characters: 'not_applicable',
  text: 'pass', notes: 'Shape, colors and printed label match the supplied pack.',
};

test('inspection, upload and publication enforce their scopes at discovery and invocation', async () => {
  const tools = [
    ['inspect_images', { job_id: heldJob }, ['glide:read']],
    ['upload_media', { request_id: uploadId, action: 'complete' }, ['glide:write']],
    ['request_upload_link', { request_id: uploadId }, ['glide:write']],
    ['record_image_review', assessment, allScopes],
  ];
  for (const missing of allScopes) {
    const client = handler(principal('restricted', allScopes.filter(scope => scope !== missing)), implemented);
    try {
      const listed = (await rpc(client, 'tools/list')).message.result.tools.map(tool => tool.name);
      for (const [name, args, required] of tools) {
        const allowed = !required.includes(missing);
        assert.equal(listed.includes(name), allowed, `${name} without ${missing}`);
        if (allowed) continue;
        const before = calls.length;
        const denied = await rpc(client, 'tools/call', { name, arguments: args });
        assert.ok(denied.message.error || denied.message.result?.isError);
        assert.equal(calls.length, before);
      }
    } finally { await client.close(); }
  }
});

test('inspect_images sends ordered native image blocks once, with metadata and warnings in both protocols', async () => {
  const images = await Promise.all(['red', 'blue'].map(async background => ({
    type: 'image', mimeType: 'image/png',
    data: (await sharp({ create: { width: 3, height: 2, channels: 3, background } }).png().toBuffer()).toString('base64'),
  })));
  const labels = [{ role: 'candidate', image_index: 0 }, { role: 'comparison', image_index: 1 }];
  const userId = 'visual-reader';
  const client = handler(principal(userId, ['glide:read']), {
    ...implemented,
    async inspectMcpImages(actor, input) {
      assert.equal(actor.userId, userId);
      assert.equal(input.image.upload_id, uploadId);
      return { data: { images: labels, held_for_review: false }, images };
    },
  });
  budgets.set(userId, dailyBudget({ spentUsd: 110, remainingUsd: 90 }));
  try {
    for (const modern of [false, true]) {
      const { message } = await rpc(client, 'tools/call', { name: 'inspect_images', arguments: {
        image: { upload_id: uploadId }, reference_images: [{ asset_id: heldJob }],
      } }, modern);
      const { content, structuredContent } = message.result;
      assert.equal(content[0].type, 'text');
      assert.deepEqual(JSON.parse(content[0].text), structuredContent);
      assert.deepEqual(structuredContent.images, labels);
      assert.equal(structuredContent.budget.warning.code, 'daily_budget_warning');
      assert.equal('review_receipt' in structuredContent, false);
      assert.deepEqual(content.slice(1), images);
      for (const block of images) assert.equal(content[0].text.includes(block.data), false);
    }
  } finally { budgets.delete(userId); await client.close(); }
});

test('only default pages of held jobs yield receipts, and approval requires every page from the same account', async () => {
  const { validateImageReview } = loadTypeScript('src/lib/mcp/review.ts', {
    'server-only': {}, './flows': implemented, '@/lib/gcs': {},
  });
  const services = {
    ...implemented,
    async inspectMcpImages(_actor, input) {
      const offset = input.reference_offset ?? 0;
      return { data: { held_for_review: input.job_id === heldJob, reference_offset: offset, next_reference_offset: offset ? null : 2 }, images: [] };
    },
    async recordMcpImageReview(actor, input) { return validateImageReview(actor.userId, input, 3, true); },
  };
  const previous = process.env.MCP_JOB_RUNNER_SECRET;
  process.env.MCP_JOB_RUNNER_SECRET = 'x'.repeat(48);
  const client = handler(principal('reviewer'), services);
  const other = handler(principal('other'), services);
  const inspect = async args => {
    const result = (await rpc(client, 'tools/call', { name: 'inspect_images', arguments: { job_id: heldJob, ...args } })).message.result;
    assert.equal(result.isError, undefined);
    return result.structuredContent;
  };
  const approve = async (session, receipts) => (await rpc(session, 'tools/call', {
    name: 'record_image_review', arguments: { ...assessment, receipts },
  })).message.result;
  try {
    const first = await inspect({});
    const second = await inspect({ reference_offset: first.next_reference_offset });
    const receipts = [first.review_receipt, second.review_receipt];
    for (const receipt of receipts) assert.match(receipt, /^[A-Za-z0-9_-]{43}$/);
    assert.notEqual(...receipts);
    for (const args of [
      { crop: { image_index: 0, left: 0, top: 0, width: 10, height: 10 } },
      { reference_images: [{ upload_id: uploadId }] },
      { job_id: uploadId }, // Already saved.
    ]) assert.equal('review_receipt' in await inspect(args), false);
    assert.equal((await approve(client, [receipts[0]])).structuredContent.error, 'inspection_required');
    assert.equal((await approve(other, receipts)).structuredContent.error, 'inspection_required');
    const approved = await approve(client, receipts);
    assert.equal(approved.structuredContent.decision, 'approve');
    assert.equal('receipts' in approved.structuredContent, false);
  } finally {
    if (previous === undefined) delete process.env.MCP_JOB_RUNNER_SECRET;
    else process.env.MCP_JOB_RUNNER_SECRET = previous;
    await Promise.all([client.close(), other.close()]);
  }
});

test('concurrent requests keep user identity isolated', async () => {
  budgets.set('alice', dailyBudget({ spentUsd: 100, remainingUsd: 100 }));
  budgets.set('bob', dailyBudget({ spentUsd: 20, remainingUsd: 180 }));
  const alice = handler(principal('alice'));
  const bob = handler(principal('bob'));
  const results = await Promise.all([rpc(alice, 'tools/call', { name: 'get_context', arguments: {} }), rpc(bob, 'tools/call', { name: 'get_context', arguments: {} })]);
  assert.equal(results[0].message.result.structuredContent.user_id, 'alice');
  assert.equal(results[1].message.result.structuredContent.user_id, 'bob');
  assert.equal(results[0].message.result.structuredContent.budget.spent_usd, 100);
  assert.equal(results[0].message.result.structuredContent.budget.warning.code, 'daily_budget_warning');
  assert.equal(results[1].message.result.structuredContent.budget.spent_usd, 20);
  assert.equal(results[1].message.result.structuredContent.budget.warning, null);
  budgets.delete('alice'); budgets.delete('bob');
  await Promise.all([alice.close(), bob.close()]);
});

test('invalid media inputs are rejected before a paid service is invoked', async () => {
  const client = handler(principal('alice'));
  const before = calls.length;
  const bad = await rpc(client, 'tools/call', { name: 'process_image', arguments: {
    operation: 'edit', request_id: 'not-a-uuid', flow_id: 'not-a-flow', source_url: 'http://internal/', prompt: 'Edit it',
  } });
  assert.ok(bad.message.error || bad.message.result?.isError);
  assert.equal(calls.length, before);
  await client.close();
});

test('a valid image submission passes the exact idempotency key to the service', async () => {
  const client = handler(principal('alice'));
  const requestId = '11111111-1111-4111-8111-111111111111';
  const submitted = await rpc(client, 'tools/call', { name: 'process_image', arguments: {
    operation: 'generate', request_id: requestId, flow_id: '22222222-2222-4222-8222-222222222222', prompt: 'A blue product backdrop',
  } });
  assert.equal(submitted.message.result.structuredContent.job_id, requestId);
  assert.equal(calls.at(-1).input.request_id, requestId);
  await client.close();
});

test('database or provider details are not returned as tool errors', async () => {
  const client = createMcpHandler(() => createGlideMcpServer(principal('alice'), {
    ...implemented, getMcpContext: async () => { throw new Error('secret database URL'); },
  }));
  const result = await rpc(client, 'tools/call', { name: 'get_context', arguments: {} });
  assert.equal(result.message.result.isError, true);
  assert.equal(result.message.result.structuredContent.error, 'service_unavailable');
  assert.doesNotMatch(JSON.stringify(result.message), /secret database URL/);
  await client.close();
});

test('worker authentication fails closed and uses its separate secret', () => {
  const { authenticateMcpWorker } = loadTypeScript('src/lib/mcp/workerAuth.ts');
  const previous = process.env.MCP_JOB_RUNNER_SECRET;
  try {
    delete process.env.MCP_JOB_RUNNER_SECRET;
    const request = value => new Request('https://glide.example/api/mcp/jobs/run', { headers: value ? { Authorization: `Bearer ${value}` } : {} });
    assert.equal(authenticateMcpWorker(request()), 'unconfigured');
    process.env.MCP_JOB_RUNNER_SECRET = 'a'.repeat(48);
    assert.equal(authenticateMcpWorker(request()), 'unauthorized');
    assert.equal(authenticateMcpWorker(request('b'.repeat(48))), 'unauthorized');
    assert.equal(authenticateMcpWorker(request('a'.repeat(48))), 'authorized');
  } finally {
    if (previous === undefined) delete process.env.MCP_JOB_RUNNER_SECRET;
    else process.env.MCP_JOB_RUNNER_SECRET = previous;
  }
});

test('budget limits and unavailable clients return actionable domain errors', async () => {
  for (const [error, code] of [
    [new budget.DailyBudgetError('You have reached your daily budget.', 402), 'daily_budget_exceeded'],
    [new clients.FlowClientError('This client is unavailable. Choose another client.'), 'client_unavailable'],
  ]) {
    const client = createMcpHandler(() => createGlideMcpServer(principal('alice'), {
      ...implemented, getMcpContext: async () => { throw error; },
    }));
    const result = await rpc(client, 'tools/call', { name: 'get_context', arguments: {} });
    assert.equal(result.message.result.isError, true);
    assert.deepEqual(result.message.result.structuredContent, { error: code, message: error.message });
    await client.close();
  }
});

test('job completion crossing $100 appears in both text and structured output, including later polls', async () => {
  const userId = 'completion-user';
  budgets.set(userId, dailyBudget({ spentUsd: 99.99, reservedUsd: 1, remainingUsd: 99.01 }));
  const client = createMcpHandler(() => createGlideMcpServer(principal(userId), {
    ...implemented, getMcpJob: async () => {
      budgets.set(userId, dailyBudget({ spentUsd: 100, remainingUsd: 100 }));
      return { status: 'completed', job_id: 'job', asset_id: 'asset', flow_url: 'https://glide.example/flow' };
    },
  }), { legacy: 'stateless' });
  try {
    const call = () => rpc(client, 'tools/call', { name: 'get_job', arguments: { job_id: '11111111-1111-4111-8111-111111111111' } });
    const before = budgetReads.length;
    const completed = (await call()).message.result;
    assert.equal(completed.isError, undefined);
    assert.equal(completed.structuredContent.status, 'completed');
    assert.equal(completed.structuredContent.asset_id, 'asset');
    assert.equal(completed.structuredContent.budget.spent_usd, 100);
    assert.match(completed.structuredContent.budget.warning.message, /\$100\.00/);
    assert.deepEqual(JSON.parse(completed.content[0].text), completed.structuredContent);
    const polled = (await call()).message.result;
    assert.equal(polled.structuredContent.budget.warning.id, completed.structuredContent.budget.warning.id);
    assert.deepEqual(budgetReads.slice(before), [userId, userId]);
  } finally { budgets.delete(userId); await client.close(); }
});

test('image and video submissions return current budget warnings without losing accepted job identity', async () => {
  for (const name of ['process_image', 'process_video']) {
    const userId = name;
    budgets.set(userId, dailyBudget({ spentUsd: 120, reservedUsd: 5, remainingUsd: 75 }));
    const client = handler(principal(userId));
    try {
      const requestId = '11111111-1111-4111-8111-111111111111';
      const result = (await rpc(client, 'tools/call', { name, arguments: {
        operation: 'generate', request_id: requestId, flow_id: '22222222-2222-4222-8222-222222222222', prompt: 'A product backdrop',
        ...(name === 'process_video' ? { asset_id: '33333333-3333-4333-8333-333333333333' } : {}),
      } })).message.result;
      assert.equal(result.isError, undefined);
      assert.equal(result.structuredContent.job_id, requestId);
      assert.equal(result.structuredContent.budget.remaining_usd, 75);
      assert.equal(result.structuredContent.budget.warning.code, 'daily_budget_warning');
    } finally { budgets.delete(userId); await client.close(); }
  }
});

test('budget reporting outages preserve successful submissions and their retry identity', async () => {
  const userId = 'reporting-outage';
  budgets.set(userId, new Error('private database details'));
  const client = handler(principal(userId));
  try {
    const requestId = '11111111-1111-4111-8111-111111111111';
    const result = (await rpc(client, 'tools/call', { name: 'process_image', arguments: {
      operation: 'generate', request_id: requestId, flow_id: '22222222-2222-4222-8222-222222222222', prompt: 'A product backdrop',
    } })).message.result;
    assert.equal(result.isError, undefined);
    assert.equal(result.structuredContent.job_id, requestId);
    assert.equal(result.structuredContent.budget.status, 'unavailable');
    assert.doesNotMatch(JSON.stringify(result), /private database details/);
  } finally { budgets.delete(userId); await client.close(); }
});

test('cap errors retain their authoritative budget snapshot and exclude private extension details', async () => {
  const snapshot = dailyBudget({ spentUsd: 250, limitUsd: 250, remainingUsd: 0, capped: true,
    request: { email: 'private@example.com', reason: 'private extension reason' },
  });
  const client = createMcpHandler(() => createGlideMcpServer(principal('capped-user'), {
    ...implemented, processMcpImage: async () => { throw new budget.DailyBudgetError('Daily limit reached.', 402, snapshot); },
  }), { legacy: 'stateless' });
  try {
    const before = budgetReads.length;
    const result = (await rpc(client, 'tools/call', { name: 'process_image', arguments: {
      operation: 'generate', request_id: '11111111-1111-4111-8111-111111111111', flow_id: '22222222-2222-4222-8222-222222222222', prompt: 'A product backdrop',
    } })).message.result;
    assert.equal(result.isError, true);
    assert.equal(result.structuredContent.error, 'daily_budget_exceeded');
    assert.equal(result.structuredContent.budget.limit_usd, 250);
    assert.equal(result.structuredContent.budget.capped, true);
    assert.equal(budgetReads.length, before);
    assert.doesNotMatch(JSON.stringify(result), /private@example.com|private extension reason/);
  } finally { await client.close(); }
});
