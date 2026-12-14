import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@/lib/supabase/server';
import { IMAGE_UPLOAD_HARD_LIMIT_BYTES } from '@/lib/utils/imageUploadLimits';
import { ImageUploadError, prepareLosslessImageUpload, withImageUploadProcessingSlot } from '@/lib/imageUploadProcessing';
import { getSignedReadUrl } from '@/lib/gcs';
import { uploadMediaToGCS } from '@/lib/mediaDerivatives';

export async function POST(request: NextRequest) {
  try {
    const supabase = await createClient();
    const { data: { user } } = await supabase.auth.getUser();
    if (!user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    if (Number(request.headers.get('content-length')) > IMAGE_UPLOAD_HARD_LIMIT_BYTES + 1024 * 1024) {
      return NextResponse.json({ error: 'File too large (max 100 MB)' }, { status: 413 });
    }
    return await withImageUploadProcessingSlot(async () => {
      const formData = await request.formData();
      const file = formData.get('file') as File | null;
      if (!file) {
        return NextResponse.json({ error: 'No file provided' }, { status: 400 });
      }

      if (file.size > IMAGE_UPLOAD_HARD_LIMIT_BYTES) {
        return NextResponse.json({ error: 'File too large (max 100 MB)' }, { status: 413 });
      }

      const allowedTypes = ['image/png', 'image/jpeg', 'image/webp'];
      if (!allowedTypes.includes(file.type)) {
        return NextResponse.json({ error: 'Unsupported file type' }, { status: 400 });
      }

      const prepared = await prepareLosslessImageUpload(Buffer.from(await file.arrayBuffer()), file.type);
      const ext = prepared.extension;
      const objectPath = `refs/${user.id}/${Date.now()}-${Math.random().toString(36).slice(2)}.${ext}`;

      await uploadMediaToGCS(prepared.bytes, objectPath, prepared.contentType);
      const url = await getSignedReadUrl(objectPath);

      return NextResponse.json({ url });
    });
  } catch (err) {
    if (err instanceof ImageUploadError) return NextResponse.json({ error: err.message }, { status: err.status });
    console.error('Upload error:', err);
    return NextResponse.json({ error: 'Upload failed' }, { status: 500 });
  }
}
