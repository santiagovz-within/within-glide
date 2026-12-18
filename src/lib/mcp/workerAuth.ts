import { timingSafeEqual } from 'node:crypto';

/** Separate from user OAuth tokens; provisioned only to Cloud Scheduler. */
export function authenticateMcpWorker(request: Request): 'authorized' | 'unconfigured' | 'unauthorized' {
  const secret = process.env.MCP_JOB_RUNNER_SECRET;
  if (!secret || secret.length < 32) return 'unconfigured';
  const authorization = request.headers.get('authorization');
  if (!authorization?.startsWith('Bearer ')) return 'unauthorized';
  const provided = Buffer.from(authorization.slice(7));
  const expected = Buffer.from(secret);
  return provided.length === expected.length && timingSafeEqual(provided, expected)
    ? 'authorized' : 'unauthorized';
}
