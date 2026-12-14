import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@/lib/supabase/server';
import { IMAGE_UPLOAD_HARD_LIMIT_BYTES } from '@/lib/utils/imageUploadLimits';
import {
  getSignedUploadUrl,
  getSignedReadUrl,
  MEDIA_CACHE_CONTROL,
} from '@/lib/gcs';

const ALLOWED_TYPES: Record<string, string> = {
  'image/jpeg':      'jpg',
  'image/png':       'png',
  'image/webp':      'webp',
  'image/gif':       'gif',
  'video/mp4':       'mp4',
  'video/webm':      'webm',
  'video/quicktime': 'mov',
  'video/mpeg':      'mpeg',
};

// POST /api/upload/sign
// Returns a one-time signed write URL so the browser can PUT the file
// directly to GCS — file bytes never cross a Vercel function.
export async function POST(request: NextRequest) {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

  const body = await request.json().catch(() => null);
  if (!body || typeof body !== 'object') {
    return NextResponse.json({ error: 'Invalid upload request.' }, { status: 400 });
  }
  const { contentType, sizeBytes } = body;
  const ext = typeof contentType === 'string' && Object.hasOwn(ALLOWED_TYPES, contentType)
    ? ALLOWED_TYPES[contentType] : undefined;
  if (!ext) {
    return NextResponse.json({ error: 'Unsupported file type' }, { status: 400 });
  }

  const isStillImage = ['image/jpeg', 'image/png', 'image/webp'].includes(contentType);
  const isImage = contentType.startsWith('image/');
  if (isImage) {
    if (!Number.isSafeInteger(sizeBytes) || sizeBytes < 1) {
      return NextResponse.json({ error: 'Provide the image file size in bytes.' }, { status: 400 });
    }
    if (sizeBytes > IMAGE_UPLOAD_HARD_LIMIT_BYTES) {
      return NextResponse.json({ error: 'Image exceeds the 100 MB upload limit.' }, { status: 413 });
    }
  }

  const objectPath = `${user.id}/${isStillImage ? 'uploads' : 'refs'}/${Date.now()}-${Math.random().toString(36).slice(2)}.${ext}`;
  const ref = `gcs:${objectPath}`;

  const [uploadUrl, readUrl] = await Promise.all([
    getSignedUploadUrl(objectPath, contentType as string, undefined, isImage ? sizeBytes : undefined),
    getSignedReadUrl(objectPath),
  ]);

  return NextResponse.json({
    uploadUrl,
    readUrl,
    ref,
    cacheControl: MEDIA_CACHE_CONTROL,
  });
}
