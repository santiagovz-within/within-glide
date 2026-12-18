import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadTypeScript } from './helpers/load-typescript.mjs';

test('HTTP gate authenticates before invoking tools and exposes challenges only to trusted origins', async () => {
  let authenticated = 0;
  let dispatched = 0;
  const { handleMcpRequest } = loadTypeScript('src/lib/mcp/http.ts', {
    '@modelcontextprotocol/server': { createMcpHandler: () => ({ fetch: async () => {
      dispatched++;
      return Response.json({ result: 'ok' });
    } }) },
    '@/lib/mcp/oauthConfig': { getMcpOrigin: () => 'https://glide.example' },
    '@/lib/mcp/auth': {
      authenticateMcpRequest: async request => {
        authenticated++;
        if (request.headers.get('authorization') !== 'Bearer valid') throw new Error('unauthorized');
        return { userId: 'alice', scopes: ['glide:read'] };
      },
      mcpAuthErrorResponse: () => Response.json({ error: 'invalid_token' }, {
        status: 401, headers: { 'WWW-Authenticate': 'Bearer resource_metadata="https://glide.example/metadata"' },
      }),
    },
    '@/lib/mcp/server': { createGlideMcpServer: () => ({}) },
  });
  const request = headers => new Request('https://glide.example/api/mcp', { method: 'POST', headers });
  const untrusted = await handleMcpRequest(request({ Origin: 'https://attacker.example', Authorization: 'Bearer valid' }));
  assert.equal(untrusted.status, 403);
  assert.equal(untrusted.headers.get('access-control-allow-origin'), null);
  assert.equal(authenticated, 0);
  const challenge = await handleMcpRequest(request({ Origin: 'https://claude.ai' }));
  assert.equal(challenge.status, 401);
  assert.equal(dispatched, 0);
  assert.equal(challenge.headers.get('access-control-allow-origin'), 'https://claude.ai');
  assert.match(challenge.headers.get('access-control-expose-headers'), /WWW-Authenticate/);
  assert.equal(challenge.headers.get('cache-control'), 'no-store');
  for (const headers of [{ Authorization: 'Bearer valid' }, { Authorization: 'Bearer valid', Origin: 'https://claude.ai' }]) {
    const response = await handleMcpRequest(request(headers));
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('access-control-allow-origin'), headers.Origin ?? null);
  }
  assert.equal(dispatched, 2);
});

test('missing canonical origin fails before authentication or protocol work', async () => {
  const { handleMcpRequest } = loadTypeScript('src/lib/mcp/http.ts', {
    '@modelcontextprotocol/server': { createMcpHandler: () => assert.fail('protocol must not run') },
    '@/lib/mcp/oauthConfig': { getMcpOrigin: () => { throw new Error('missing origin'); } },
    '@/lib/mcp/auth': {
      authenticateMcpRequest: () => assert.fail('authentication must not run'),
      mcpAuthErrorResponse: () => Response.json({ error: 'temporarily_unavailable' }, { status: 503 }),
    },
    '@/lib/mcp/server': { createGlideMcpServer: () => ({}) },
  });
  const response = await handleMcpRequest(new Request('https://glide.example/api/mcp'));
  assert.equal(response.status, 503);
  assert.equal(response.headers.get('cache-control'), 'no-store');
});
