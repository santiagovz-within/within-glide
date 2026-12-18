import { processPendingMcpJobs } from '@/lib/mcp/media';
import { authenticateMcpWorker } from '@/lib/mcp/workerAuth';
import { cleanupMcpUploadStaging } from '@/lib/mcp/uploads';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 300;

export async function POST(request: Request) {
  const authentication = authenticateMcpWorker(request);
  if (authentication !== 'authorized') {
    return Response.json({ error: authentication === 'unconfigured' ? 'Job runner is not configured' : 'Unauthorized' }, {
      status: authentication === 'unconfigured' ? 503 : 401,
      headers: { 'Cache-Control': 'no-store' },
    });
  }
  try {
    const [result] = await Promise.all([processPendingMcpJobs(10), cleanupMcpUploadStaging()]);
    return Response.json(result, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    console.error('[mcp/jobs] Runner failed:', error instanceof Error ? error.name : 'Unknown error');
    return Response.json({ error: 'Could not check pending media jobs. The next scheduled run will retry.' }, {
      status: 503, headers: { 'Cache-Control': 'no-store' },
    });
  }
}
