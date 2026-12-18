import { NextResponse, type NextRequest } from 'next/server';
import { finishHiggsfieldAuthorization, higgsfieldCookie, requireHiggsfieldAdmin } from '@/lib/higgsfield/auth';

export async function GET(request: NextRequest) {
  let result = 'error';
  try {
    const userId = await requireHiggsfieldAdmin();
    const cookie = request.cookies.get(higgsfieldCookie.name);
    if (cookie) result = await finishHiggsfieldAuthorization(userId, cookie.value, request.nextUrl.searchParams);
  } catch { /* Never echo authorization codes or upstream error details. */ }

  const response = new NextResponse(null, {
    status: 303,
    headers: {
      Location: `/dashboard/settings?higgsfield=${result}#higgsfield`,
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
    },
  });
  response.cookies.set({ ...higgsfieldCookie, value: '', maxAge: 0 });
  return response;
}
