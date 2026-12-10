import { NextRequest, NextResponse } from 'next/server';
import { POST as generateWithFal } from '@/app/api/fal/generate/route';

/** Legacy callers use the same metered provider queue as the current Veo UI. */
export async function POST(request: NextRequest) {
  const body = await request.json().catch(() => null);
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return NextResponse.json({ error: 'Invalid video request.' }, { status: 400 });
  }
  return generateWithFal(new NextRequest(new URL('/api/fal/generate', request.url), {
    method: 'POST', headers: request.headers,
    body: JSON.stringify({ ...body, model: 'veo-3-1', duration: 8, videoResolution: '720p', sourceType: body.sourceType ?? 'chat' }),
  }));
}
