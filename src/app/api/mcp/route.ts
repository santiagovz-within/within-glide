import { handleMcpRequest, allowedMcpOrigin } from '@/lib/mcp/http';
import { mcpAuthErrorResponse } from '@/lib/mcp/auth';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

export const POST = handleMcpRequest;
export const GET = handleMcpRequest;
export const DELETE = handleMcpRequest;

export function OPTIONS(request: Request) {
  try {
    if (!allowedMcpOrigin(request)) return new Response(null, { status: 403 });
  } catch (error) { return mcpAuthErrorResponse(error); }
  const headers = new Headers({
    Allow: 'POST, GET, DELETE, OPTIONS',
    'Access-Control-Allow-Methods': 'POST, GET, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Authorization, Content-Type, Accept, MCP-Protocol-Version, MCP-Session-Id, Mcp-Method, Mcp-Name',
    'Access-Control-Expose-Headers': 'WWW-Authenticate, MCP-Protocol-Version, MCP-Session-Id',
    'Cache-Control': 'no-store',
    Vary: 'Origin',
  });
  const origin = request.headers.get('origin');
  if (origin) headers.set('Access-Control-Allow-Origin', origin);
  return new Response(null, { status: 204, headers });
}
