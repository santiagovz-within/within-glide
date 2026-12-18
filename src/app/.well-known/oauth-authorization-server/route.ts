import { authorizationMetadata } from '@/lib/mcp/oauthConfig';
export async function GET() {
  return Response.json(authorizationMetadata(), { headers: { 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store' } });
}
