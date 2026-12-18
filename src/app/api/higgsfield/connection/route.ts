import { higgsfieldAuthFailure, higgsfieldConnection } from '@/lib/higgsfield/auth';

export async function GET() {
  try {
    const status = await higgsfieldConnection();
    return Response.json(status, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    return higgsfieldAuthFailure(error);
  }
}
