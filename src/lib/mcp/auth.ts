import { createHash } from 'node:crypto';
import { createAdminClient } from '@/lib/supabase/server';
import { getMcpClient, getMcpMetadataUrl, getMcpResourceUrl, MCP_SCOPES, type McpScope } from './oauthConfig';

export interface McpActor {
  userId: string;
  clientId: string;
  grantId: string;
  scopes: string[];
}
export type McpPrincipal = McpActor;
export class McpAuthError extends Error {
  constructor(public status: number, public code: string, message: string, public scope?: string) {
    super(message);
    this.name = 'McpAuthError';
  }
}
export function hashMcpToken(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

/** Current user and approval are checked for every call, including after revocation by an admin. */
export async function requireApprovedWithinUser(userId: string, admin = createAdminClient()) {
  const [{ data: auth, error: authError }, { data: profile, error: profileError }] = await Promise.all([
    admin.auth.admin.getUserById(userId),
    admin.from('profiles').select('approved').eq('id', userId).maybeSingle(),
  ]);
  if (profileError || (authError && authError.status !== 404)) {
    throw new McpAuthError(503, 'temporarily_unavailable', 'Glide could not verify your account. Try again shortly.');
  }
  const user = auth?.user;
  const email = user?.email?.toLowerCase();
  if (!user || !email || !email.endsWith('@within.co') || !user.email_confirmed_at || !profile?.approved
    || (user.banned_until && new Date(user.banned_until).getTime() > Date.now())) {
    throw new McpAuthError(403, 'access_denied', 'An approved, verified WITHIN Glide account is required.');
  }
  return { userId: user.id, email };
}

export async function authenticateMcpRequest(request: Request): Promise<McpActor> {
  const header = request.headers.get('authorization');
  const match = header?.match(/^Bearer (glide_at_[A-Za-z0-9_-]{43})$/i);
  if (!match) throw new McpAuthError(401, 'invalid_token', 'Connect your WITHIN Glide account in Claude.');
  const admin = createAdminClient();
  const { data: token, error } = await admin.from('mcp_oauth_tokens')
    .select('grant_id, scopes, expires_at, rotated_at')
    .eq('access_token_hash', hashMcpToken(match[1])).maybeSingle();
  if (error) throw new McpAuthError(503, 'temporarily_unavailable', 'Glide could not verify this connection.');
  if (!token || token.rotated_at || Date.parse(token.expires_at) <= Date.now()) {
    throw new McpAuthError(401, 'invalid_token', 'The Glide connection expired. Reconnect in Claude.');
  }
  const { data: grant, error: grantError } = await admin.from('mcp_oauth_grants')
    .select('id, user_id, client_id, resource, revoked_at, expires_at')
    .eq('id', token.grant_id).maybeSingle();
  if (grantError) throw new McpAuthError(503, 'temporarily_unavailable', 'Glide could not verify this connection.');
  const client = grant && getMcpClient(grant.client_id);
  if (!grant || !client || grant.revoked_at || Date.parse(grant.expires_at) <= Date.now()
    || grant.resource !== getMcpResourceUrl()) {
    throw new McpAuthError(401, 'invalid_token', `The Glide connection was revoked or expired. Reconnect in ${client?.name ?? 'Claude'}.`);
  }
  await requireApprovedWithinUser(grant.user_id, admin);
  return { userId: grant.user_id, clientId: grant.client_id, grantId: grant.id, scopes: token.scopes };
}

export function requireMcpScope(actor: Pick<McpActor, 'scopes'>, scope: McpScope): void {
  if (!actor.scopes.includes(scope)) {
    throw new McpAuthError(403, 'insufficient_scope', 'Reconnect Glide and allow this action.', scope);
  }
}
export function mcpAuthErrorResponse(error: unknown): Response {
  const known = error instanceof McpAuthError;
  const status = known ? error.status : 503;
  const code = known ? error.code : 'temporarily_unavailable';
  const headers = new Headers({ 'Cache-Control': 'no-store', 'Access-Control-Expose-Headers': 'WWW-Authenticate' });
  if (status === 401 || (known && code === 'insufficient_scope')) {
    const scope = known && error.scope ? error.scope : MCP_SCOPES.join(' ');
    try {
      headers.set('WWW-Authenticate', `Bearer resource_metadata="${getMcpMetadataUrl()}", error="${code}", scope="${scope}"`);
    } catch {
      return Response.json({ error: 'temporarily_unavailable', error_description: 'The Glide connector is not configured.' }, { status: 503, headers });
    }
  }
  return Response.json({ error: code, error_description: known ? error.message : 'The Glide connector is not configured.' }, { status, headers });
}
