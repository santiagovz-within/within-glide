import { protectedResourceMetadata } from '@/lib/mcp/oauthConfig';
export async function GET() {
  return Response.json(protectedResourceMetadata(), { headers: { 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store' } });
}
