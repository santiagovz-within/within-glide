import { processImageFile } from './imageProcessing';
import { IMAGE_UPLOAD_HARD_LIMIT_BYTES } from './imageUploadLimits';
import type { ImageUploadEvent, ImageUploadProgressCallback } from './imageUploadProgress';

const REQUEST_TIMEOUT_MS = 30_000;
const TRANSFER_TIMEOUT_MS = 5 * 60_000;
const FINALIZE_TIMEOUT_MS = 8 * 60_000;
const STREAM_IDLE_TIMEOUT_MS = 45_000;
const CLEANUP_TIMEOUT_MS = 5_000;

class UploadRequestError extends Error {
  constructor(message: string, readonly status = 503) { super(message); }
}

/** Keep the deadline active while consuming the response body as well. */
async function timedRequest<T>(
  url: string, options: RequestInit, timeoutMs: number,
  consume: (response: Response) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try { return await consume(await fetch(url, { ...options, signal: controller.signal })); }
  catch (error) {
    if (controller.signal.aborted) throw new UploadRequestError('The upload connection timed out. Please try again.');
    throw error;
  } finally { clearTimeout(timeout); }
}

function transferImage(file: File, url: string, onProgress?: ImageUploadProgressCallback): Promise<void> {
  onProgress?.({ stage: 'uploading', percent: 0 });
  // XMLHttpRequest exposes actual upload bytes; fetch has no upload progress API.
  if (typeof XMLHttpRequest === 'undefined') {
    return timedRequest(url, { method: 'PUT', body: file, headers: { 'Content-Type': file.type } }, TRANSFER_TIMEOUT_MS, async response => {
      if (!response.ok) throw new UploadRequestError(`Storage upload failed (${response.status}).`, response.status);
      onProgress?.({ stage: 'uploading', percent: 100 });
    });
  }
  return new Promise((resolve, reject) => {
    const request = new XMLHttpRequest();
    request.open('PUT', url);
    request.timeout = TRANSFER_TIMEOUT_MS;
    request.setRequestHeader('Content-Type', file.type);
    request.upload.onprogress = event => {
      if (event.lengthComputable) onProgress?.({ stage: 'uploading', percent: Math.min(100, Math.round(event.loaded / event.total * 100)) });
    };
    request.onload = () => {
      if (request.status >= 200 && request.status < 300) {
        onProgress?.({ stage: 'uploading', percent: 100 });
        resolve();
      } else reject(new UploadRequestError(`Storage upload failed (${request.status}).`, request.status));
    };
    request.onerror = () => reject(new UploadRequestError('Could not upload the image. Check your connection and try again.'));
    request.ontimeout = () => reject(new UploadRequestError('The image transfer timed out. Please try again.'));
    request.onabort = () => reject(new UploadRequestError('The image upload was interrupted. Please try again.'));
    request.send(file);
  });
}

type UploadedImage = { readUrl: string; ref: string };

async function readFinalization(response: Response, onProgress?: ImageUploadProgressCallback): Promise<UploadedImage> {
  if (!response.ok) {
    const result = await response.json().catch(() => ({}));
    throw new UploadRequestError(result.error || 'Could not prepare the uploaded image. Please try again.', response.status);
  }
  // Older servers can finish the same request with a JSON response during a rollout.
  if (!response.headers.get('Content-Type')?.includes('application/x-ndjson')) return await response.json() as UploadedImage;
  if (!response.body) throw new UploadRequestError('Upload progress was interrupted. Please try again.');
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let pending = '';
  const parse = (line: string): UploadedImage | undefined => {
    if (!line.trim()) return;
    const event = JSON.parse(line) as ImageUploadEvent;
    if (event.type === 'error') throw new UploadRequestError(event.error, event.status);
    if (event.type === 'complete' && typeof event.ref === 'string' && typeof event.readUrl === 'string') return { ref: event.ref, readUrl: event.readUrl };
    if (event.type === 'progress') onProgress?.({ stage: event.stage, percent: event.percent, queuePosition: event.queuePosition });
  };
  try {
    while (true) {
      let timeout: ReturnType<typeof setTimeout> | undefined;
      const result = await Promise.race([
        reader.read(),
        new Promise<never>((_, reject) => {
          timeout = setTimeout(() => reject(new UploadRequestError('Upload processing stopped responding. Please try again.')), STREAM_IDLE_TIMEOUT_MS);
        }),
      ]).finally(() => clearTimeout(timeout));
      pending += decoder.decode(result.value, { stream: !result.done });
      if (pending.length > 65_536) throw new UploadRequestError('Invalid upload progress response. Please try again.');
      const lines = pending.split('\n');
      pending = lines.pop() ?? '';
      for (const line of lines) {
        const completed = parse(line);
        if (completed) return completed;
      }
      if (result.done) {
        const completed = parse(pending);
        if (completed) return completed;
        throw new UploadRequestError('Upload processing was interrupted. Please try again.');
      }
    }
  } finally { void reader.cancel().catch(() => {}); }
}

/**
 * Uploads an image file directly from the browser to Google Cloud Storage,
 * completely bypassing Vercel's serverless function payload limit (4.5 MB).
 *
 * Flow:
 *   1. POST /api/upload/sign  →  gets a size-bound signed URL for temporary storage
 *   2. XMLHttpRequest PUT    →  direct transfer with measured byte progress
 *   3. POST /api/upload/finalize → streams queued/processing stages and the final asset
 */
async function uploadFileToStorage(
  file: File,
  onProgress?: ImageUploadProgressCallback,
): Promise<UploadedImage> {
  if (file.size > IMAGE_UPLOAD_HARD_LIMIT_BYTES) throw new Error('Image is too large. Maximum file size is 100 MB.');
  onProgress?.({ stage: 'validating' });
  if (file.type !== 'image/gif') await processImageFile(file, () => {});
  const { uploadUrl, readUrl, ref } = await timedRequest('/api/upload/sign', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ contentType: file.type, sizeBytes: file.size }),
  }, REQUEST_TIMEOUT_MS, async response => {
    if (!response.ok) throw new UploadRequestError(`Could not get an upload URL (${response.status}). Please try again.`, response.status);
    return await response.json() as UploadedImage & { uploadUrl: string };
  });

  try {
    await transferImage(file, uploadUrl, onProgress);
  } catch (error) {
    if (file.type !== 'image/gif') await discardStaging(ref);
    throw error;
  }

  if (file.type === 'image/gif') {
    onProgress?.({ stage: 'previews' });
    await timedRequest('/api/media/derivatives', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ref, contentType: file.type }) }, FINALIZE_TIMEOUT_MS, async () => {});
    onProgress?.({ stage: 'complete', percent: 100 });
    return { readUrl, ref };
  }

  // Retry finalization of the same uploaded object, never upload another copy.
  let failure: Error = new Error('Could not prepare the uploaded image. Please try again.');
  const deadline = Date.now() + FINALIZE_TIMEOUT_MS;
  for (let attempt = 0; attempt < 3; attempt++) {
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) break;
    onProgress?.({ stage: 'queued' });
    try {
      const result = await timedRequest('/api/upload/finalize', {
        method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/x-ndjson' }, body: JSON.stringify({ ref }),
      }, remainingMs, response => readFinalization(response, onProgress));
      onProgress?.({ stage: 'complete', percent: 100 });
      return result;
    } catch (error) {
      failure = error instanceof Error ? error : failure;
      if (error instanceof UploadRequestError && error.status < 500 && error.status !== 429) break;
      if (attempt < 2) await new Promise(resolve => setTimeout(resolve, 500 * 2 ** attempt));
    }
  }
  // Clear rejected/failed staging rather than leaving a second copy in storage.
  await discardStaging(ref);
  throw failure;
}

async function discardStaging(ref: string) {
  await timedRequest('/api/upload/finalize', {
    method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ref }),
  }, CLEANUP_TIMEOUT_MS, async () => {}).catch(() => {});
}

/**
 * Uploads an image and returns a signed URL for immediate canvas display.
 * Canvas loading refreshes this URL before it expires.
 */
export async function uploadImageToStorage(file: File, onProgress?: ImageUploadProgressCallback): Promise<string> {
  return (await uploadFileToStorage(file, onProgress)).readUrl;
}

/**
 * Uploads an image and returns the non-expiring `gcs:` reference for persistence.
 */
export async function uploadImageRefToStorage(file: File, onProgress?: ImageUploadProgressCallback): Promise<string> {
  return (await uploadFileToStorage(file, onProgress)).ref;
}
