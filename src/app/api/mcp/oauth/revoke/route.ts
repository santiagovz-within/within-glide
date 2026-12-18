import { oauthErrorResponse, revokeOAuthToken } from '@/lib/mcp/oauth';
import { readOAuthForm } from '@/lib/mcp/oauthValidation';
export const runtime = 'nodejs';
export async function POST(request: Request) {
  try {
    await revokeOAuthToken(await readOAuthForm(request));
    return new Response(null, { status: 200, headers: { 'Cache-Control': 'no-store' } });
  } catch (error) { return oauthErrorResponse(error); }
}
