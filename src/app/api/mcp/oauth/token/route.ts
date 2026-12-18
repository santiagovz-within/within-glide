import { exchangeOAuthToken, oauthErrorResponse } from '@/lib/mcp/oauth';
import { readOAuthForm } from '@/lib/mcp/oauthValidation';
export const runtime = 'nodejs';
export async function POST(request: Request) {
  try {
    const result = await exchangeOAuthToken(await readOAuthForm(request));
    return Response.json(result, { headers: { 'Cache-Control': 'no-store', Pragma: 'no-cache' } });
  } catch (error) { return oauthErrorResponse(error); }
}
