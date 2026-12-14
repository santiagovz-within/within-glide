import { processImageFile } from './imageProcessing';
import { IMAGE_UPLOAD_HARD_LIMIT_BYTES } from './imageUploadLimits';

/**
 * Uploads an image file directly from the browser to Google Cloud Storage,
 * completely bypassing Vercel's serverless function payload limit (4.5 MB).
 *
 * Flow:
 *   1. POST /api/upload/sign  →  gets a size-bound signed URL for temporary storage
 *   2. fetch(uploadUrl, PUT)  →  browser-to-GCS PUT, no application request-body limit
 *   3. POST /api/upload/finalize → validates, losslessly compresses, removes staging
 */
async function uploadFileToStorage(
  file: File,
): Promise<{ readUrl: string; ref: string }> {
  if (file.size > IMAGE_UPLOAD_HARD_LIMIT_BYTES) throw new Error('Image is too large. Maximum file size is 100 MB.');
  if (file.type !== 'image/gif') await processImageFile(file, () => {});
  const signRes = await fetch('/api/upload/sign', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ contentType: file.type, sizeBytes: file.size }),
  });

  if (!signRes.ok) {
    const msg = await signRes.text().catch(() => '');
    throw new Error(
      `Could not get upload URL (${signRes.status})${msg ? ': ' + msg.slice(0, 120) : ''}.`,
    );
  }

  const { uploadUrl, readUrl, ref } = await signRes.json() as {
    uploadUrl: string;
    readUrl: string;
    ref: string;
  };

  try {
    const putRes = await fetch(uploadUrl, {
      method: 'PUT',
      body: file,
      headers: { 'Content-Type': file.type },
    });

    if (!putRes.ok) {
      throw new Error(`Storage upload failed: ${putRes.status} ${putRes.statusText}`);
    }

  } catch (error) {
    if (file.type !== 'image/gif') await discardStaging(ref);
    throw error;
  }

  if (file.type === 'image/gif') {
    await fetch('/api/media/derivatives', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ref, contentType: file.type }) });
    return { readUrl, ref };
  }

  // Retry finalization of the same uploaded object, never upload another copy.
  let failure: Error = new Error('Could not prepare the uploaded image. Please try again.');
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const response = await fetch('/api/upload/finalize', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ref }),
      });
      if (response.ok) return await response.json() as { readUrl: string; ref: string };
      const result = await response.json().catch(() => ({}));
      failure = new Error(result.error || 'Could not prepare the uploaded image. Please try again.');
      if (response.status < 500) break;
    } catch (error) {
      failure = error instanceof Error ? error : failure;
    }
  }
  // Clear rejected/failed staging rather than leaving a second copy in storage.
  await discardStaging(ref);
  throw failure;
}

async function discardStaging(ref: string) {
  await fetch('/api/upload/finalize', {
    method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ref }),
  }).catch(() => {});
}

/**
 * Uploads an image and returns a signed URL for immediate canvas display.
 * Canvas loading refreshes this URL before it expires.
 */
export async function uploadImageToStorage(file: File): Promise<string> {
  return (await uploadFileToStorage(file)).readUrl;
}

/**
 * Uploads an image and returns the non-expiring `gcs:` reference for persistence.
 */
export async function uploadImageRefToStorage(file: File): Promise<string> {
  return (await uploadFileToStorage(file)).ref;
}
