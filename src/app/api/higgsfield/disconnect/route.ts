import { NextResponse } from 'next/server';
import {
  disconnectHiggsfield, higgsfieldAuthFailure, higgsfieldCookie, requireHiggsfieldAdmin,
} from '@/lib/higgsfield/auth';

export async function POST(request: Request) {
  try {
    await disconnectHiggsfield(await requireHiggsfieldAdmin(request));
    const response = NextResponse.json({ connected: false }, { headers: { 'Cache-Control': 'no-store' } });
    response.cookies.set({ ...higgsfieldCookie, value: '', maxAge: 0 });
    return response;
  } catch (error) {
    return higgsfieldAuthFailure(error);
  }
}
