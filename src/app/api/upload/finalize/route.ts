import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@/lib/supabase/server';
import { getGcsBucket, getSignedReadUrl, MEDIA_CACHE_CONTROL, uploadToGCS } from '@/lib/gcs';
import { ensureMediaDerivatives } from '@/lib/mediaDerivatives';
import { ImageUploadError, prepareLosslessImageUpload, withImageUploadProcessingSlot } from '@/lib/imageUploadProcessing';
import { IMAGE_UPLOAD_HARD_LIMIT_BYTES } from '@/lib/utils/imageUploadLimits';

export const maxDuration = 300;
const inFlight = new Map<string, Promise<{ ref: string; readUrl: string }>>();

/** Only signed staging uploads can be finalized; existing saved assets are never replaced. */
export async function POST(request: NextRequest) {
  const db = await createClient();
  const { data: { user } } = await db.auth.getUser();
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  const body = await request.json().catch(() => null);
  const prefix = `gcs:${user.id}/uploads/`;
  if (typeof body?.ref !== 'string' || !body.ref.startsWith(prefix)
    || !/^[\w-]+\.(png|jpg|webp)$/.test(body.ref.slice(prefix.length))) {
    return NextResponse.json({ error: 'Invalid image upload.' }, { status: 400 });
  }
  const path = body.ref.slice(4) as string;
  let task = inFlight.get(path);
  if (!task) {
    task = withImageUploadProcessingSlot(() => finalize(path));
    inFlight.set(path, task);
    void task.finally(() => inFlight.delete(path)).catch(() => {});
  }
  try { return NextResponse.json(await task); }
  catch (error) {
    if (error instanceof ImageUploadError) return NextResponse.json({ error: error.message }, { status: error.status });
    console.error('[image-upload] Finalization failed', error);
    return NextResponse.json({ error: 'Could not prepare the image. Please retry the upload.' }, { status: 503 });
  }
}

async function finalize(path: string) {
  const file = getGcsBucket().file(path);
  const destinationBase = path.replace('/uploads/', '/refs/').replace(/\.[^.]+$/, '');
  // A retry after successful cleanup returns the saved asset without duplicating storage.
  for (const extension of ['webp', path.split('.').at(-1)!]) {
    const destination = `${destinationBase}.${extension}`;
    const [exists] = await getGcsBucket().file(destination).exists();
    if (exists) {
      await file.delete({ ignoreNotFound: true });
      return { ref: `gcs:${destination}`, readUrl: await getSignedReadUrl(destination) };
    }
  }
  try {
    const [metadata] = await file.getMetadata();
    const size = Number(metadata.size);
    if (!Number.isSafeInteger(size) || size <= 0 || size > IMAGE_UPLOAD_HARD_LIMIT_BYTES) {
      throw new ImageUploadError('Image is too large. Maximum file size is 100 MB.', 413);
    }
    // Read the inspected generation so a re-used signed URL cannot swap the bytes.
    const [input] = await getGcsBucket().file(path, { generation: metadata.generation }).download();
    const prepared = await prepareLosslessImageUpload(input, metadata.contentType ?? '');
    const destination = `${destinationBase}.${prepared.extension}`;
    const ref = await uploadToGCS(prepared.bytes, destination, prepared.contentType, { cacheControl: MEDIA_CACHE_CONTROL });
    await file.delete({ ignoreNotFound: true });
    try { await ensureMediaDerivatives(destination, prepared.contentType, prepared.bytes); }
    catch (error) { console.warn('[image-upload] Saved original without previews', error); }
    return { ref, readUrl: await getSignedReadUrl(destination) };
  } catch (error) {
    // Rejected uploads must not remain stored. Operational failures retain staging for retry.
    if (error instanceof ImageUploadError) await file.delete({ ignoreNotFound: true });
    throw error;
  }
}


/** Clean up a failed upload; permanent references are outside this namespace. */
export async function DELETE(request: NextRequest) {
  const db = await createClient();
  const { data: { user } } = await db.auth.getUser();
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  const body = await request.json().catch(() => null);
  const prefix = `gcs:${user.id}/uploads/`;
  if (typeof body?.ref !== 'string' || !body.ref.startsWith(prefix)
    || !/^[\w-]+\.(png|jpg|webp)$/.test(body.ref.slice(prefix.length))) {
    return NextResponse.json({ error: 'Invalid image upload.' }, { status: 400 });
  }
  const path = body.ref.slice(4) as string;
  await inFlight.get(path)?.catch(() => {});
  await getGcsBucket().file(path).delete({ ignoreNotFound: true });
  return NextResponse.json({ success: true });
}
