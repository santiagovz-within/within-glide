/** Dedicated OAuth resource: browser sessions and provider keys are never MCP tokens. */
export const MCP_CLIENT_ID = 'glide-claude';
export const MCP_REDIRECT_URI = 'https://claude.ai/api/mcp/auth_callback';

// Static public registrations. Keep each ID/callback pair in sync with glide_mcp_authorize.
const MCP_CLIENTS = [
  { id: MCP_CLIENT_ID, name: 'Claude', redirectUri: MCP_REDIRECT_URI },
  {
    id: 'glide-within-generation-tools',
    name: 'WITHIN Generation Tools',
    redirectUri: 'https://creative-tools-probe-826731196355.us-central1.run.app/connect/glide/callback',
  },
] as const;
export type McpClient = typeof MCP_CLIENTS[number];
export function getMcpClient(clientId: string) {
  return MCP_CLIENTS.find(client => client.id === clientId);
}

export const MCP_SCOPES = ['glide:read', 'glide:write', 'glide:generate'] as const;
export type McpScope = typeof MCP_SCOPES[number];
export const MCP_SCOPE_LABELS: Record<McpScope, string> = {
  'glide:read': 'Read your flows, assets, and available clients',
  'glide:write': 'Create and edit your flows',
  'glide:generate': 'Generate and edit media using your Glide budget',
};
export const ACCESS_TOKEN_SECONDS = 3600;
export const CODE_SECONDS = 300;
export const CONNECTION_DAYS = 30;

export function getMcpOrigin(): string {
  const configured = process.env.NEXT_PUBLIC_APP_URL;
  if (!configured) throw new Error('NEXT_PUBLIC_APP_URL must be set before enabling the Glide connector.');
  const url = new URL(configured);
  if (url.username || url.password || url.search || url.hash || (url.pathname !== '/' && url.pathname !== '')) {
    throw new Error('NEXT_PUBLIC_APP_URL must be an origin without a path.');
  }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.protocol !== 'https:' && !(local && url.protocol === 'http:' && process.env.NODE_ENV !== 'production')) {
    throw new Error('The Glide connector requires an HTTPS app URL.');
  }
  return url.origin;
}
export const getMcpResourceUrl = () => `${getMcpOrigin()}/api/mcp`;
export const getMcpMetadataUrl = () => `${getMcpOrigin()}/.well-known/oauth-protected-resource/api/mcp`;

export function authorizationMetadata() {
  const origin = getMcpOrigin();
  return {
    issuer: origin,
    authorization_endpoint: `${origin}/oauth/authorize`,
    token_endpoint: `${origin}/api/mcp/oauth/token`,
    revocation_endpoint: `${origin}/api/mcp/oauth/revoke`,
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    token_endpoint_auth_methods_supported: ['none'],
    revocation_endpoint_auth_methods_supported: ['none'],
    code_challenge_methods_supported: ['S256'],
    scopes_supported: [...MCP_SCOPES],
    authorization_response_iss_parameter_supported: true,
  };
}
export function protectedResourceMetadata() {
  return {
    resource: getMcpResourceUrl(),
    resource_name: 'WITHIN Glide',
    authorization_servers: [getMcpOrigin()],
    scopes_supported: [...MCP_SCOPES],
    bearer_methods_supported: ['header'],
  };
}
