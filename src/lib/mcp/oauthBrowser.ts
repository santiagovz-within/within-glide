import { randomBytes } from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@/lib/supabase/server';
import { McpAuthError, requireApprovedWithinUser } from './auth';
import { getMcpClient, getMcpOrigin, MCP_REDIRECT_URI, type McpClient } from './oauthConfig';
import { readUnique, sameSecret } from './oauthValidation';

export function escapeOAuthHtml(value: string): string {
  return value.replace(/[&<>"']/g, character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]!);
}
export function hiddenInput(name: string, value: string): string {
  return `<input type="hidden" name="${escapeOAuthHtml(name)}" value="${escapeOAuthHtml(value)}">`;
}
export function oauthPage(title: string, content: string, status = 200, callback: McpClient['redirectUri'] = MCP_REDIRECT_URI): NextResponse {
  return new NextResponse(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escapeOAuthHtml(title)} · WITHIN Glide</title><style>
  *{box-sizing:border-box}body{margin:0;background:#101013;color:#f6f6f8;font:15px/1.6 system-ui,-apple-system,sans-serif;min-height:100vh;display:grid;place-items:center;padding:32px 16px}main{width:100%;max-width:560px;background:#19191e;border:1px solid #303038;border-radius:20px;padding:32px;box-shadow:0 24px 80px #0005}header{display:flex;align-items:center;gap:12px;margin-bottom:30px;font-weight:650;letter-spacing:.02em}header img{width:36px;height:36px;border-radius:9px}h1{font-size:27px;line-height:1.2;letter-spacing:-.02em;margin:0 0 15px}p{color:#b7b7c3;margin:14px 0}strong{color:#eeeef4}ul{padding-left:22px;margin:22px 0}li{margin:9px 0}a{color:#c5b5ff;text-decoration:none}a:hover{text-decoration:underline}.actions{display:flex;gap:10px;margin-top:26px}button,.button{font:inherit;font-weight:600;border:1px solid #42424c;border-radius:9px;padding:10px 18px;background:#26262d;color:#fff;cursor:pointer;display:inline-block}.primary{background:#ece8ff;color:#201736;border-color:#ece8ff}.note{font-size:13px;color:#91919f}.connection{padding:18px 0;border-top:1px solid #303038}.connection p{margin:4px 0}.connection button{font-size:13px;padding:7px 12px;margin-top:9px}.email{overflow-wrap:anywhere}footer{margin-top:26px;font-size:13px}
  </style></head><body><main><header><img src="/logo.png" alt="">WITHIN Glide</header><h1>${escapeOAuthHtml(title)}</h1>${content}</main></body></html>`, {
    status,
    headers: {
      // Native POST forms use this policy for Origin too: no-referrer would
      // turn our own form's Origin into null and fail the strict CSRF check.
      'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Referrer-Policy': 'same-origin',
      'X-Content-Type-Options': 'nosniff',
      // Chromium also checks the destination of a form's 303 redirect.
      'Content-Security-Policy': `default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; form-action 'self' ${callback}; base-uri 'none'; frame-ancestors 'none'`,
    },
  });
}
export function oauthBrowserError(error: unknown): NextResponse {
  const known = error instanceof McpAuthError;
  return oauthPage('Could not connect', `<p>${escapeOAuthHtml(known ? error.message : 'Glide could not complete this request. Please try again.')}</p><footer><a href="/dashboard">Return to Glide</a></footer>`, known ? error.status : 500);
}
export async function browserUser(request: Request) {
  const client = await createClient();
  const { data: { user }, error } = await client.auth.getUser();
  if (error || !user) {
    const requested = new URL(request.url);
    const next = `${requested.pathname}${requested.search}`;
    return { redirect: NextResponse.redirect(`${getMcpOrigin()}/login?next=${encodeURIComponent(next)}`, 303) } as const;
  }
  return { user: await requireApprovedWithinUser(user.id) } as const;
}
export const csrfCookieName = () => getMcpOrigin().startsWith('https:') ? '__Host-glide_mcp_csrf' : 'glide_mcp_csrf';
export const newCsrf = () => randomBytes(32).toString('base64url');
export function withCsrf(response: NextResponse, csrf: string): NextResponse {
  response.cookies.set(csrfCookieName(), csrf, {
    httpOnly: true, secure: getMcpOrigin().startsWith('https:'), sameSite: 'lax', path: '/', maxAge: csrf ? 600 : 0,
  });
  return response;
}
export function assertOAuthCsrf(request: NextRequest, form: URLSearchParams): void {
  const csrf = readUnique(form, 'csrf');
  if (request.headers.get('origin') !== getMcpOrigin() || !/^[A-Za-z0-9_-]{43}$/.test(csrf)
    || !sameSecret(csrf, request.cookies.get(csrfCookieName())?.value)) {
    const client = getMcpClient(form.get('client_id') ?? '');
    throw new McpAuthError(403, 'access_denied', `This form expired. Return to ${client?.name ?? 'Claude'} and connect Glide again.`);
  }
}
