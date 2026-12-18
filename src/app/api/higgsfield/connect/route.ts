import { NextResponse } from 'next/server';
import {
  beginHiggsfieldAuthorization, higgsfieldAuthFailure, higgsfieldCookie, requireHiggsfieldAdmin,
} from '@/lib/higgsfield/auth';

export async function POST(request: Request) {
  try {
    const userId = await requireHiggsfieldAdmin(request);
    const { url, cookie } = await beginHiggsfieldAuthorization(userId);
    const response = NextResponse.json({ url }, { headers: { 'Cache-Control': 'no-store' } });
    response.cookies.set({ ...higgsfieldCookie, value: cookie });
    return response;
  } catch (error) {
    return higgsfieldAuthFailure(error);
  }
}
