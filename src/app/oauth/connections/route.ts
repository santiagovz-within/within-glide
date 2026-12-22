import { NextRequest, NextResponse } from 'next/server';
import { createAdminClient } from '@/lib/supabase/server';
import { McpAuthError } from '@/lib/mcp/auth';
import { getMcpClient, getMcpOrigin, MCP_CLIENT_ID } from '@/lib/mcp/oauthConfig';
import { assertOAuthCsrf, browserUser, escapeOAuthHtml, hiddenInput, newCsrf, oauthBrowserError, oauthPage, withCsrf } from '@/lib/mcp/oauthBrowser';
import { readOAuthForm, readUnique } from '@/lib/mcp/oauthValidation';
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(request: NextRequest) {
  try {
    const browser = await browserUser(request);
    if (browser.redirect) return browser.redirect;
    const { data: grants, error } = await createAdminClient().from('mcp_oauth_grants')
      .select('id, client_id, created_at, expires_at, revoked_at').eq('user_id', browser.user.userId)
      .is('revoked_at', null).gt('expires_at', new Date().toISOString()).order('created_at', { ascending: false }).limit(100);
    if (error) throw new McpAuthError(503, 'temporarily_unavailable', 'Glide could not load your connections.');
    const csrf = newCsrf();
    const title = grants?.some(grant => grant.client_id !== MCP_CLIENT_ID) ? 'Your Glide connections' : 'Your Claude connections';
    const connections = (grants ?? []).map(grant => `<section class="connection"><strong>${escapeOAuthHtml(getMcpClient(grant.client_id)?.name ?? 'Glide connector')}</strong>
      <p class="note">Connected ${escapeOAuthHtml(new Date(grant.created_at).toLocaleDateString('en-US', { dateStyle: 'medium' }))} · expires ${escapeOAuthHtml(new Date(grant.expires_at).toLocaleDateString('en-US', { dateStyle: 'medium' }))}</p>
      <form method="post" action="/oauth/connections">${hiddenInput('grant_id', grant.id)}${hiddenInput('csrf', csrf)}<button type="submit">Disconnect</button></form></section>`).join('');
    return withCsrf(oauthPage(title, `<p class="email">${escapeOAuthHtml(browser.user.email)}</p>
      ${connections || '<p>You have no active Claude connections.</p>'}
      <p class="note">Disconnecting stops future access to Glide. Your saved flows and media remain available.</p>
      <footer><a href="/dashboard/settings">Return to Settings</a></footer>`), csrf);
  } catch (error) { return oauthBrowserError(error); }
}
export async function POST(request: NextRequest) {
  try {
    const form = await readOAuthForm(request);
    assertOAuthCsrf(request, form);
    const browser = await browserUser(request);
    if (browser.redirect) return browser.redirect;
    const grantId = readUnique(form, 'grant_id');
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(grantId)) throw new McpAuthError(400, 'invalid_request', 'Invalid connection.');
    const { error } = await createAdminClient().from('mcp_oauth_grants').update({ revoked_at: new Date().toISOString() })
      .eq('id', grantId).eq('user_id', browser.user.userId);
    if (error) throw new McpAuthError(503, 'temporarily_unavailable', 'Glide could not disconnect Claude. Try again.');
    return withCsrf(NextResponse.redirect(`${getMcpOrigin()}/oauth/connections`, 303), '');
  } catch (error) { return oauthBrowserError(error); }
}
