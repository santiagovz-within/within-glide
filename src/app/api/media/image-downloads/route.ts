import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@/lib/supabase/server';
import { canonicalizeGcsUrl } from '@/lib/utils/mediaUtils';
import { signGcsRef } from '@/lib/gcs';

/** Resolve the original downloadable file without changing image-preview URLs. */
export async function POST(request: NextRequest) {
  const db = await createClient();
  const { data: { user } } = await db.auth.getUser();
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  const { urls } = await request.json();
  if (!Array.isArray(urls) || urls.length > 64 || urls.some(url => typeof url !== 'string' || url.length > 16000)) {
    return NextResponse.json({ error: 'Invalid image downloads.' }, { status: 400 });
  }
  const refs = urls.map(canonicalizeGcsUrl);
  const { data: rows, error } = await db.from('generations').select('media_url,parameters')
    .eq('user_id', user.id).eq('media_type', 'image').eq('status', 'completed').in('media_url', refs);
  if (error) return NextResponse.json({ error: 'Could not load downloadable images.' }, { status: 503 });
  const files = new Map((rows ?? []).map(row => [row.media_url, row.parameters?.svgUrl]));
  const downloads = await Promise.all(refs.map(async (ref, index) => {
    const svg = files.get(ref);
    // Sign only files belonging to this user, taken from a completed generation.
    if (typeof svg === 'string' && svg.startsWith(`gcs:${user.id}/`) && svg.endsWith('.svg')) return signGcsRef(svg);
    return urls[index];
  }));
  return NextResponse.json({ urls: downloads });
}
