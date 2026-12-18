import 'server-only';
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto';
import { createAdminClient, createClient } from '@/lib/supabase/server';

// Pinned to https://mcp.higgsfield.ai/.well-known/oauth-protected-resource/mcp.
// Do not follow user-provided endpoints or redirects when sending credentials.
export const HIGGSFIELD_MCP_URL = 'https://mcp.higgsfield.ai/mcp';
const ISSUER = 'https://higgsfield.ai/_clerk';
const AUTHORIZATION_ENDPOINT = `${ISSUER}/oauth/authorize`;
const TOKEN_ENDPOINT = `${ISSUER}/oauth/token`;
const TABLE = 'higgsfield_shared_connection';
const UNLOCKED = new Date(0).toISOString();
const PKCE_TTL = 600;
export const higgsfieldCookie = {
  name: '__Host-glide-higgsfield-shared', httpOnly: true, secure: true,
  sameSite: 'lax' as const, path: '/', maxAge: PKCE_TTL,
};

export class HiggsfieldAuthError extends Error {
  constructor(message = 'Higgsfield connection unavailable. Please try again.', readonly status = 503) {
    super(message);
  }
}

const reconnect = () => new HiggsfieldAuthError('A Glide admin needs to connect the shared Higgsfield account.', 401);
const connectionChanged = () => new HiggsfieldAuthError('The shared Higgsfield connection changed. Refresh Glide to continue.', 409);

export function higgsfieldAuthFailure(error: unknown) {
  const failure = error instanceof HiggsfieldAuthError ? error : new HiggsfieldAuthError();
  return Response.json({ error: failure.message }, { status: failure.status, headers: { 'Cache-Control': 'no-store' } });
}

// Higgsfield uses a public HTTPS Client ID Metadata Document (CIMD) instead
// of dynamic client registration. The configured origin is never taken from Host.
export function higgsfieldClientMetadata() {
  const url = new URL(process.env.NEXT_PUBLIC_APP_URL?.trim() || 'about:blank');
  if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new HiggsfieldAuthError('Configure a public HTTPS URL for Glide.');
  }
  return {
    client_id: `${url.origin}/api/higgsfield/client-metadata.json`,
    client_name: 'Glide',
    client_uri: url.origin,
    redirect_uris: [`${url.origin}/api/higgsfield/callback`],
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    token_endpoint_auth_method: 'none',
  };
}

async function member(userId: string, adminOnly = false) {
  const { data, error } = await createAdminClient().from('profiles')
    .select('approved, is_admin').eq('id', userId).maybeSingle();
  if (error) throw new HiggsfieldAuthError();
  if (!data?.approved) throw new HiggsfieldAuthError('Glide account approval required.', 403);
  if (adminOnly && data.is_admin !== true) throw new HiggsfieldAuthError('Glide admin access required.', 403);
  return { userId, isAdmin: data.is_admin === true };
}

async function currentMember(mutation?: Request, adminOnly = false) {
  if (mutation && mutation.headers.get('origin') !== higgsfieldClientMetadata().client_uri) {
    throw new HiggsfieldAuthError('Use the configured Glide site to manage this connection.', 403);
  }
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) throw new HiggsfieldAuthError('Unauthorized', 401);
  return member(user.id, adminOnly);
}

export async function requireHiggsfieldUser(mutation?: Request): Promise<string> {
  return (await currentMember(mutation)).userId;
}

export async function requireHiggsfieldAdmin(mutation?: Request): Promise<string> {
  return (await currentMember(mutation, true)).userId;
}

function encryptionKey() {
  const value = process.env.HIGGSFIELD_TOKEN_ENCRYPTION_KEY?.trim() || '';
  const key = Buffer.from(value, 'base64');
  if (key.length !== 32 || key.toString('base64') !== value) {
    throw new HiggsfieldAuthError('Higgsfield is not configured on this server.');
  }
  return key;
}

type Authorizing = { state: string; verifier: string; expiresAt: number; previousId: string | null };
type Grant = { accessToken: string; refreshToken?: string; expiresAt: number };
type Secrets = { pkce: Authorizing; tokens: Grant };

// The new context rejects personal grants and in-flight personal OAuth flows.
// A reconnect creates a new connection ID, even for the same Glide admin.
function context(adminId: string, purpose: keyof Secrets, connectionId?: string) {
  return Buffer.from(JSON.stringify(['shared-v1', higgsfieldClientMetadata().client_id, adminId, purpose, connectionId]));
}

function seal<K extends keyof Secrets>(adminId: string, purpose: K, value: Secrets[K], connectionId?: string) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', encryptionKey(), iv);
  cipher.setAAD(context(adminId, purpose, connectionId));
  return Buffer.concat([iv, cipher.update(JSON.stringify(value)), cipher.final(), cipher.getAuthTag()]).toString('base64url');
}

function unseal<K extends keyof Secrets>(adminId: string, purpose: K, value: string, connectionId?: string): Secrets[K] {
  try {
    const bytes = Buffer.from(value, 'base64url');
    const decipher = createDecipheriv('aes-256-gcm', encryptionKey(), bytes.subarray(0, 12));
    decipher.setAAD(context(adminId, purpose, connectionId));
    decipher.setAuthTag(bytes.subarray(-16));
    return JSON.parse(Buffer.concat([decipher.update(bytes.subarray(12, -16)), decipher.final()]).toString('utf8'));
  } catch {
    throw reconnect();
  }
}

async function currentConnectionId(): Promise<string | null> {
  const { data, error } = await createAdminClient().from(TABLE).select('connection_id').eq('singleton', true).maybeSingle();
  if (error) throw new HiggsfieldAuthError();
  return data?.connection_id ?? null;
}

export async function beginHiggsfieldAuthorization(userId: string) {
  await member(userId, true);
  const client = higgsfieldClientMetadata();
  const state = randomBytes(32).toString('base64url');
  const verifier = randomBytes(64).toString('base64url');
  const cookie = seal(userId, 'pkce', {
    state, verifier, expiresAt: Date.now() + PKCE_TTL * 1000, previousId: await currentConnectionId(),
  });
  const discovery = await fetch('https://higgsfield.ai/.well-known/oauth-authorization-server/_clerk', {
    cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(8000),
  });
  const server = discovery.ok && await discovery.json();
  if (server?.issuer !== ISSUER || server.authorization_endpoint !== AUTHORIZATION_ENDPOINT
      || server.token_endpoint !== TOKEN_ENDPOINT || server.client_id_metadata_document_supported !== true
      || !server.code_challenge_methods_supported?.includes('S256')) throw new HiggsfieldAuthError();

  const url = new URL(AUTHORIZATION_ENDPOINT);
  url.search = new URLSearchParams({
    client_id: client.client_id, redirect_uri: client.redirect_uris[0],
    response_type: 'code', scope: 'openid email offline_access', resource: HIGGSFIELD_MCP_URL,
    state, code_challenge_method: 'S256', code_challenge: createHash('sha256').update(verifier).digest('base64url'),
  }).toString();
  return { url: url.href, cookie };
}

async function exchange(fields: Record<string, string>): Promise<Grant> {
  try {
    const response = await fetch(TOKEN_ENDPOINT, {
      method: 'POST', cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(8000),
      body: new URLSearchParams({
        ...fields, client_id: higgsfieldClientMetadata().client_id, resource: HIGGSFIELD_MCP_URL,
      }),
    });
    const data = await response.json();
    if (!response.ok && data?.error === 'invalid_grant') throw reconnect();
    if (!response.ok || typeof data?.access_token !== 'string' || !data.access_token
        || data.token_type?.toLowerCase() !== 'bearer' || !Number.isFinite(data.expires_in)
        || data.expires_in <= 0) throw new HiggsfieldAuthError();
    return {
      accessToken: data.access_token,
      refreshToken: typeof data.refresh_token === 'string' && data.refresh_token
        ? data.refresh_token : fields.refresh_token,
      expiresAt: Date.now() + data.expires_in * 1000,
    };
  } catch (error) {
    if (error instanceof HiggsfieldAuthError) throw error;
    throw new HiggsfieldAuthError();
  }
}

function tokenRow(adminId: string, connectionId: string, grant: Grant) {
  return {
    encrypted_tokens: seal(adminId, 'tokens', grant, connectionId), revision: randomUUID(),
    refresh_until: UNLOCKED, updated_at: new Date().toISOString(),
  };
}

export async function finishHiggsfieldAuthorization(userId: string, cookie: string, params: URLSearchParams) {
  await member(userId, true);
  const pending = unseal(userId, 'pkce', cookie);
  if (pending.expiresAt <= Date.now() || params.get('state') !== pending.state
      || (params.has('iss') && params.get('iss') !== ISSUER)) throw reconnect();
  if (params.get('error') === 'access_denied') return 'denied';
  const code = params.get('code');
  if (!code || params.has('error')) throw reconnect();
  if (await currentConnectionId() !== pending.previousId) throw connectionChanged();
  const grant = await exchange({
    grant_type: 'authorization_code', code, code_verifier: pending.verifier,
    redirect_uri: higgsfieldClientMetadata().redirect_uris[0],
  });

  // Two admins can start OAuth at once. Only replace the connection that was
  // present at the start. The database rechecks the admin role at write time.
  const connectionId = randomUUID();
  const row = {
    singleton: true, admin_user_id: userId, connection_id: connectionId, ...tokenRow(userId, connectionId, grant),
  };
  const db = createAdminClient();
  const write = pending.previousId
    ? db.from(TABLE).update(row).eq('singleton', true).eq('connection_id', pending.previousId)
    : db.from(TABLE).insert(row);
  const { data, error } = await write.select('connection_id').maybeSingle();
  if (error && error.code !== '23505') throw new HiggsfieldAuthError();
  if (!data) throw connectionChanged();
  return 'connected';
}

async function loadGrant() {
  const { data, error } = await createAdminClient().from(TABLE)
    .select('admin_user_id, connection_id, encrypted_tokens, revision, refresh_until').eq('singleton', true).maybeSingle();
  if (error) throw new HiggsfieldAuthError();
  if (!data) throw reconnect();
  return {
    grant: unseal(data.admin_user_id, 'tokens', data.encrypted_tokens, data.connection_id),
    adminId: data.admin_user_id as string, connectionId: data.connection_id as string,
    revision: data.revision, until: Date.parse(data.refresh_until),
  };
}

export async function higgsfieldConnection(userId?: string) {
  const { isAdmin } = userId ? await member(userId) : await currentMember();
  try {
    higgsfieldClientMetadata();
    encryptionKey();
  } catch {
    return { configured: false, connected: false, isAdmin };
  }
  try {
    const { grant } = await loadGrant();
    return { configured: true, connected: !!grant.refreshToken || grant.expiresAt > Date.now(), isAdmin };
  } catch (error) {
    if (error instanceof HiggsfieldAuthError && error.status === 401) return { configured: true, connected: false, isAdmin };
    throw error;
  }
}

/** The caller's Glide ID is independent of the admin who connected Higgsfield.
 * Pin a retry to its original connection so no work crosses an account switch. */
export async function getHiggsfieldSession(
  userId: string, rejectedToken?: string, expectedConnectionId?: string,
): Promise<{ accessToken: string; connectionId: string }> {
  await member(userId);
  const db = createAdminClient();
  const deadline = Date.now() + 10_000;
  let pinnedId = expectedConnectionId;
  while (Date.now() < deadline) {
    const { grant, adminId, connectionId, revision, until } = await loadGrant();
    if (pinnedId && pinnedId !== connectionId) throw connectionChanged();
    if (!pinnedId && rejectedToken && grant.accessToken !== rejectedToken) throw connectionChanged();
    pinnedId = connectionId;
    const refreshAhead = grant.refreshToken ? 30_000 : 0;
    if (grant.accessToken !== rejectedToken && grant.expiresAt > Date.now() + refreshAhead) {
      return { accessToken: grant.accessToken, connectionId };
    }
    if (!grant.refreshToken) {
      await db.from(TABLE).delete().eq('connection_id', connectionId).eq('revision', revision);
      throw reconnect();
    }
    if (until > Date.now()) {
      await new Promise(resolve => setTimeout(resolve, 250));
      continue;
    }

    // A lease serializes refreshes across Glide users and server instances.
    // Neither a stale success nor an invalid_grant can change a new connection.
    const lease = randomUUID();
    const { data, error } = await db.from(TABLE).update({
      revision: lease, refresh_until: new Date(Date.now() + 20_000).toISOString(),
    }).eq('connection_id', connectionId).eq('revision', revision).select('revision').maybeSingle();
    if (error) throw new HiggsfieldAuthError();
    if (!data) continue;
    try {
      const next = await exchange({ grant_type: 'refresh_token', refresh_token: grant.refreshToken });
      const saved = await db.from(TABLE).update(tokenRow(adminId, connectionId, next))
        .eq('connection_id', connectionId).eq('revision', lease).select('revision').maybeSingle();
      if (saved.error) throw new HiggsfieldAuthError();
      if (saved.data) return { accessToken: next.accessToken, connectionId };
    } catch (error) {
      const invalid = error instanceof HiggsfieldAuthError && error.status === 401;
      const cleanup = invalid ? db.from(TABLE).delete() : db.from(TABLE).update({ refresh_until: UNLOCKED });
      await cleanup.eq('connection_id', connectionId).eq('revision', lease);
      throw error;
    }
  }
  throw new HiggsfieldAuthError();
}

export async function getHiggsfieldAccessToken(userId: string, rejectedToken?: string): Promise<string> {
  return (await getHiggsfieldSession(userId, rejectedToken)).accessToken;
}

export async function disconnectHiggsfield(userId: string) {
  await member(userId, true);
  const { data, error } = await createAdminClient().from(TABLE).delete().eq('singleton', true)
    .select('admin_user_id, connection_id, encrypted_tokens').maybeSingle();
  if (error) throw new HiggsfieldAuthError();
  if (!data) return;

  // Any approved admin can disconnect. Revocation must use the grant's
  // original owner, even if a different admin performs the disconnect.
  try {
    const { refreshToken, accessToken } = unseal(data.admin_user_id, 'tokens', data.encrypted_tokens, data.connection_id);
    await fetch(`${TOKEN_ENDPOINT}/revoke`, {
      method: 'POST', cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(5000),
      body: new URLSearchParams({
        client_id: higgsfieldClientMetadata().client_id, token: refreshToken || accessToken,
        token_type_hint: refreshToken ? 'refresh_token' : 'access_token',
      }),
    });
  } catch { /* The local grant is already removed. */ }
}
