import { randomBytes } from 'node:crypto';
import { createAdminClient } from '@/lib/supabase/server';
import { hashMcpToken, McpAuthError } from './auth';
import { MCP_REDIRECT_URI } from './oauthConfig';
import { parseMcpScopes, pkceChallenge, readUnique, validateMcpClient, validateMcpResource } from './oauthValidation';

export async function exchangeOAuthToken(form: URLSearchParams) {
  const clientId = readUnique(form, 'client_id');
  validateMcpClient(clientId);
  const resource = readUnique(form, 'resource');
  validateMcpResource(resource);
  const grantType = readUnique(form, 'grant_type');
  const accessToken = `glide_at_${randomBytes(32).toString('base64url')}`;
  const refreshToken = `glide_rt_${randomBytes(32).toString('base64url')}`;
  const admin = createAdminClient();
  let result;
  if (grantType === 'authorization_code') {
    const code = readUnique(form, 'code');
    const redirectUri = readUnique(form, 'redirect_uri');
    if (redirectUri !== MCP_REDIRECT_URI || !/^glide_code_[A-Za-z0-9_-]{43}$/.test(code)) {
      throw new McpAuthError(400, 'invalid_grant', 'Invalid authorization code.');
    }
    const challenge = pkceChallenge(readUnique(form, 'code_verifier'));
    result = await admin.rpc('glide_mcp_exchange_code', {
      p_code_hash: hashMcpToken(code), p_client_id: clientId, p_resource: resource,
      p_redirect_uri: redirectUri, p_code_challenge: challenge,
      p_access_hash: hashMcpToken(accessToken), p_refresh_hash: hashMcpToken(refreshToken),
    });
  } else if (grantType === 'refresh_token') {
    const token = readUnique(form, 'refresh_token');
    if (!/^glide_rt_[A-Za-z0-9_-]{43}$/.test(token)) throw new McpAuthError(400, 'invalid_grant', 'Invalid refresh token.');
    const scope = readUnique(form, 'scope', false);
    result = await admin.rpc('glide_mcp_refresh', {
      p_refresh_hash: hashMcpToken(token), p_client_id: clientId, p_resource: resource,
      p_scopes: scope ? parseMcpScopes(scope) : null,
      p_access_hash: hashMcpToken(accessToken), p_next_refresh_hash: hashMcpToken(refreshToken),
    });
  } else {
    throw new McpAuthError(400, 'unsupported_grant_type', 'Use authorization_code or refresh_token.');
  }
  if (result.error || !result.data) throw new McpAuthError(503, 'temporarily_unavailable', 'Glide could not complete authorization.');
  if (result.data.error) throw new McpAuthError(400, result.data.error, 'Authorization expired or is no longer valid. Reconnect Glide in Claude.');
  return { access_token: accessToken, token_type: 'Bearer', expires_in: result.data.expires_in,
    refresh_token: refreshToken, scope: result.data.scope };
}
export async function revokeOAuthToken(form: URLSearchParams) {
  const clientId = readUnique(form, 'client_id');
  validateMcpClient(clientId);
  const token = readUnique(form, 'token');
  if (!/^glide_(at|rt)_[A-Za-z0-9_-]{43}$/.test(token)) return;
  const { error } = await createAdminClient().rpc('glide_mcp_revoke', { p_token_hash: hashMcpToken(token), p_client_id: clientId });
  if (error) throw new McpAuthError(503, 'temporarily_unavailable', 'Glide could not revoke this connection.');
}
export function oauthErrorResponse(error: unknown): Response {
  const known = error instanceof McpAuthError;
  return Response.json({ error: known ? error.code : 'server_error', error_description: known ? error.message : 'Glide could not complete this request.' }, {
    status: known ? error.status : 500,
    headers: { 'Cache-Control': 'no-store', Pragma: 'no-cache' },
  });
}
