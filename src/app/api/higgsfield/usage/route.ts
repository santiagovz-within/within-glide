import { requireHiggsfieldAdmin, requireHiggsfieldUser } from '@/lib/higgsfield/auth';
import { connectionError } from '@/lib/higgsfield/mcp';
import { getHiggsfieldUsage, setHiggsfieldLimit } from '@/lib/higgsfield/usage';

const headers = { 'Cache-Control': 'private, no-store' };

export async function GET(request: Request) {
  try {
    const userId = await requireHiggsfieldUser();
    const includeUsers = new URL(request.url).searchParams.get('summary') !== '1';
    // The RPC independently checks approval and only includes member totals for admins.
    return Response.json(await getHiggsfieldUsage(userId, includeUsers), { headers });
  } catch (error) {
    return connectionError(error);
  }
}

export async function POST(request: Request) {
  try {
    const adminId = await requireHiggsfieldAdmin(request);
    const body = await request.json().catch(() => null);
    return Response.json(await setHiggsfieldLimit(adminId, body?.limit), { headers });
  } catch (error) {
    return connectionError(error);
  }
}
