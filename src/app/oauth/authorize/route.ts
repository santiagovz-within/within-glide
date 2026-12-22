import { randomBytes } from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';
import { createAdminClient } from '@/lib/supabase/server';
import { hashMcpToken, McpAuthError } from '@/lib/mcp/auth';
import { getMcpOrigin, MCP_SCOPE_LABELS } from '@/lib/mcp/oauthConfig';
import { assertOAuthCsrf, browserUser, escapeOAuthHtml, hiddenInput, newCsrf, oauthBrowserError, oauthPage, withCsrf } from '@/lib/mcp/oauthBrowser';
import { parseAuthorizationRequest, readOAuthForm, readUnique } from '@/lib/mcp/oauthValidation';
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(request: NextRequest) {
  try {
    if (request.url.length > 12000) throw new McpAuthError(400, 'invalid_request', 'The authorization request is too long.');
    const params = request.nextUrl.searchParams;
    const authorization = parseAuthorizationRequest(params);
    const browser = await browserUser(request);
    if (browser.redirect) return browser.redirect;
    const csrf = newCsrf();
    const inputs = ['client_id', 'redirect_uri', 'response_type', 'resource', 'code_challenge', 'code_challenge_method', 'state', 'scope']
      .map(key => hiddenInput(key, params.get(key) ?? '')).join('');
    const name = escapeOAuthHtml(authorization.clientName);
    return withCsrf(oauthPage(`Connect ${authorization.clientName} to Glide`, `
      <p>${name} will act on behalf of <strong class="email">${escapeOAuthHtml(browser.user.email)}</strong>.</p>
      <p>Allow ${name} to:</p><ul>${authorization.scopes.map(scope => `<li>${escapeOAuthHtml(MCP_SCOPE_LABELS[scope])}</li>`).join('')}</ul>
      <p>Image and video operations use your existing Glide generation budget.</p>
      <form method="post" action="/oauth/authorize">${inputs}${hiddenInput('csrf', csrf)}
        <div class="actions"><button class="primary" type="submit" name="decision" value="allow">Allow access</button><button type="submit" name="decision" value="deny">Cancel</button></div>
      </form>
      <p class="note">This connection lasts up to 30 days. You can disconnect it at any time.</p>
      <footer><a href="/oauth/connections">Manage connections</a></footer>
    `, 200, authorization.redirectUri), csrf);
  } catch (error) { return oauthBrowserError(error); }
}
export async function POST(request: NextRequest) {
  try {
    const form = await readOAuthForm(request);
    assertOAuthCsrf(request, form);
    const authorization = parseAuthorizationRequest(form);
    const browser = await browserUser(request);
    if (browser.redirect) throw new McpAuthError(401, 'access_denied', `Your Glide session expired. Return to ${authorization.clientName} and connect again.`);
    const decision = readUnique(form, 'decision');
    const redirect = new URL(authorization.redirectUri);
    if (authorization.state) redirect.searchParams.set('state', authorization.state);
    redirect.searchParams.set('iss', getMcpOrigin());
    if (decision === 'deny') {
      redirect.searchParams.set('error', 'access_denied');
      redirect.searchParams.set('error_description', 'Glide access was not approved.');
    } else if (decision === 'allow') {
      const code = `glide_code_${randomBytes(32).toString('base64url')}`;
      const { error } = await createAdminClient().rpc('glide_mcp_authorize', {
        p_user_id: browser.user.userId, p_client_id: authorization.clientId, p_resource: authorization.resource,
        p_scopes: authorization.scopes, p_code_hash: hashMcpToken(code),
        p_redirect_uri: authorization.redirectUri, p_code_challenge: authorization.challenge,
      });
      if (error) throw new McpAuthError(503, 'temporarily_unavailable', 'Glide could not save this connection. Try again shortly.');
      redirect.searchParams.set('code', code);
    } else throw new McpAuthError(400, 'invalid_request', 'Choose Allow access or Cancel.');
    const response = NextResponse.redirect(redirect, 303);
    response.headers.set('Cache-Control', 'no-store');
    response.headers.set('Referrer-Policy', 'no-referrer');
    return withCsrf(response, '');
  } catch (error) { return oauthBrowserError(error); }
}
