import { createHash, timingSafeEqual } from 'node:crypto';
import { getMcpClient, getMcpResourceUrl, MCP_SCOPES, type McpScope } from './oauthConfig';
import { McpAuthError } from './auth';

export function sameSecret(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false;
  const aa = Buffer.from(a), bb = Buffer.from(b);
  return aa.length === bb.length && timingSafeEqual(aa, bb);
}
export function readUnique(params: URLSearchParams, key: string, required = true): string {
  const values = params.getAll(key);
  if (values.length > 1 || (required && (!values.length || !values[0]))) {
    throw new McpAuthError(400, 'invalid_request', `Provide exactly one ${key}.`);
  }
  return values[0] ?? '';
}
export function parseMcpScopes(value: string): McpScope[] {
  const scopes = [...new Set(value.split(' ').filter(Boolean))];
  if (!scopes.length || scopes.some(scope => !MCP_SCOPES.includes(scope as McpScope))) {
    throw new McpAuthError(400, 'invalid_scope', 'Unsupported Glide permissions.');
  }
  return scopes as McpScope[];
}
export function validateMcpClient(clientId: string) {
  const client = getMcpClient(clientId);
  if (!client) throw new McpAuthError(400, 'invalid_client', 'Choose your own OAuth client in Claude and use client ID glide-claude.');
  return client;
}
export function validateMcpResource(resource: string): void {
  if (resource !== getMcpResourceUrl()) throw new McpAuthError(400, 'invalid_target', 'The resource must match this Glide MCP endpoint.');
}
export function parseAuthorizationRequest(params: URLSearchParams) {
  const clientId = readUnique(params, 'client_id');
  const client = validateMcpClient(clientId);
  const redirectUri = readUnique(params, 'redirect_uri');
  if (redirectUri !== client.redirectUri) throw new McpAuthError(400, 'invalid_request', `Unrecognized ${client.name} callback.`);
  if (readUnique(params, 'response_type') !== 'code') throw new McpAuthError(400, 'unsupported_response_type', 'Only authorization code is supported.');
  const resource = readUnique(params, 'resource');
  validateMcpResource(resource);
  const challenge = readUnique(params, 'code_challenge');
  if (readUnique(params, 'code_challenge_method') !== 'S256' || !/^[A-Za-z0-9_-]{43}$/.test(challenge)) {
    throw new McpAuthError(400, 'invalid_request', 'S256 PKCE is required.');
  }
  const state = readUnique(params, 'state', false);
  if (state.length > 2048) throw new McpAuthError(400, 'invalid_request', 'State is too long.');
  const scopes = parseMcpScopes(readUnique(params, 'scope', false) || MCP_SCOPES.join(' '));
  return { clientId, clientName: client.name, redirectUri: client.redirectUri, resource, challenge, state, scopes };
}
export function pkceChallenge(verifier: string): string {
  if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier)) {
    throw new McpAuthError(400, 'invalid_grant', 'Invalid authorization code or verifier.');
  }
  return createHash('sha256').update(verifier).digest('base64url');
}
export async function readOAuthForm(request: Request): Promise<URLSearchParams> {
  if (!request.headers.get('content-type')?.toLowerCase().startsWith('application/x-www-form-urlencoded')) {
    throw new McpAuthError(400, 'invalid_request', 'Use application/x-www-form-urlencoded.');
  }
  if (Number(request.headers.get('content-length') ?? 0) > 16384) throw new McpAuthError(413, 'invalid_request', 'Request is too large.');
  const reader = request.body?.getReader();
  if (!reader) throw new McpAuthError(400, 'invalid_request', 'Provide an OAuth form.');
  const chunks: Uint8Array[] = [];
  let length = 0;
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    length += value.byteLength;
    if (length > 16384) {
      await reader.cancel();
      throw new McpAuthError(413, 'invalid_request', 'Request is too large.');
    }
    chunks.push(value);
  }
  return new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
}
