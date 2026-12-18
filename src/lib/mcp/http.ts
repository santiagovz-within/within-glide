import { createMcpHandler } from '@modelcontextprotocol/server';
import { authenticateMcpRequest, mcpAuthErrorResponse } from '@/lib/mcp/auth';
import { getMcpOrigin } from '@/lib/mcp/oauthConfig';
import { createGlideMcpServer } from '@/lib/mcp/server';

export function allowedMcpOrigin(request: Request): boolean {
  const origin = request.headers.get('origin');
  // Claude's remote connector calls from its servers and normally omits Origin.
  return !origin || [getMcpOrigin(), 'https://claude.ai', 'https://claude.com'].includes(origin);
}

export async function handleMcpRequest(request: Request): Promise<Response> {
  let browserOrigin: string | null = null;
  const finish = (response: Response) => {
    response.headers.set('Cache-Control', 'no-store');
    response.headers.set('X-Content-Type-Options', 'nosniff');
    response.headers.append('Vary', 'Origin');
    if (browserOrigin) {
      response.headers.set('Access-Control-Allow-Origin', browserOrigin);
      response.headers.set('Access-Control-Expose-Headers', 'WWW-Authenticate, MCP-Protocol-Version, MCP-Session-Id');
    }
    return response;
  };
  try {
    getMcpOrigin(); // Fail with a configuration response before constructing an OAuth challenge.
    if (!allowedMcpOrigin(request)) return finish(Response.json({ error: 'Untrusted origin' }, { status: 403 }));
    browserOrigin = request.headers.get('origin');
    const principal = await authenticateMcpRequest(request);
    const handler = createMcpHandler(() => createGlideMcpServer(principal), {
      legacy: 'stateless', maxRequestBodySize: 512 * 1024,
      maxSubscriptions: 0,
      // Do not log request bodies, authorization headers or signed media URLs.
      onerror: () => console.error('[mcp] Protocol request failed'),
    });
    return finish(await handler.fetch(request));
  } catch (error) {
    return finish(mcpAuthErrorResponse(error));
  }
}
