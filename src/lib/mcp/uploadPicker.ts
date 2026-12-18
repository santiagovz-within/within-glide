import 'server-only';
import { createHmac } from 'node:crypto';
import { z } from 'zod';
import { McpAuthError } from './auth';
import { getMcpOrigin } from './oauthConfig';
import { sameSecret } from './oauthValidation';

export const UploadLinkInputSchema = z.object({
  request_id: z.string().uuid().describe('A fresh UUID for one file. Reuse it when refreshing an expired link or checking completion.'),
}).strict();

const lifetime = 15 * 60_000;
const linkSchema = UploadLinkInputSchema.extend({
  expires: z.string().regex(/^\d{13}$/),
  signature: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
});

function sign(userId: string, requestId: string, expires: string) {
  const secret = process.env.MCP_JOB_RUNNER_SECRET;
  if (!secret || secret.length < 32) throw new McpAuthError(503, 'temporarily_unavailable', 'Glide could not create an upload link.');
  return createHmac('sha256', secret)
    .update(`glide:mcp:choose-file:v1:${getMcpOrigin()}:${userId}:${requestId}:${expires}`)
    .digest('base64url');
}

export function requestMcpUploadLink(actor: { userId: string }, raw: unknown) {
  const { request_id } = UploadLinkInputSchema.parse(raw);
  const expires = String(Date.now() + lifetime);
  const url = new URL('/api/mcp/upload', getMcpOrigin());
  url.search = new URLSearchParams({ request_id, expires, signature: sign(actor.userId, request_id, expires) }).toString();
  return {
    upload_id: request_id, picker_url: url.href, expires_at: new Date(Number(expires)).toISOString(),
    instruction: 'Give the user this file picker link. After they say done, call upload_media with action complete and the same request_id to confirm the upload. Use the verified upload_id for the file. Each additional file needs its own new request_id.',
  };
}

// Validate the public URL before redirecting to sign-in. The link is not a
// bearer credential: the same approved browser account must match on every step.
export function readUploadLink(request: Request) {
  const params = new URL(request.url).searchParams;
  const parsed = linkSchema.safeParse(Object.fromEntries(params));
  if (params.size !== 3 || !parsed.success || Number(parsed.data.expires) <= Date.now()) {
    throw new McpAuthError(400, 'invalid_request', 'This upload link is invalid or expired. Ask Claude for a fresh link.');
  }
  return parsed.data;
}

export function verifyUploadOwner(userId: string, link: z.infer<typeof linkSchema>) {
  if (!sameSecret(link.signature, sign(userId, link.request_id, link.expires))) {
    throw new McpAuthError(403, 'access_denied', 'Open the original upload link with the same WITHIN account you connected to Claude.');
  }
}
