import { NextRequest, NextResponse } from 'next/server';
import type { File as GcsFile } from '@google-cloud/storage';
import { createClient } from '@/lib/supabase/server';
import { getImageUploadBucket, getSignedReadUrl, MEDIA_CACHE_CONTROL, uploadToGCS } from '@/lib/gcs';
import { ensureMediaDerivatives } from '@/lib/mediaDerivatives';
import { ImageUploadError, prepareLosslessImageUpload, withImageUploadProcessingSlot } from '@/lib/imageUploadProcessing';
import { IMAGE_UPLOAD_HARD_LIMIT_BYTES } from '@/lib/utils/imageUploadLimits';
import type { ImageUploadEvent, ImageUploadProgress } from '@/lib/utils/imageUploadProgress';

export const maxDuration = 480;
type Result = { ref: string; readUrl: string };
type Observer = (progress: ImageUploadProgress) => void;
type UploadTask = {
  promise: Promise<Result>;
  progress: ImageUploadProgress;
  observers: Set<Observer>;
  abort: AbortController;
  started: boolean;
  settled: boolean;
};
const inFlight = new Map<string, UploadTask>();

function report(task: UploadTask, progress: ImageUploadProgress) {
  task.progress = progress;
  task.observers.forEach(observer => observer(progress));
}

function subscribe(task: UploadTask, observer: Observer) {
  task.observers.add(observer);
  observer(task.progress);
  return () => {
    task.observers.delete(observer);
    // A disconnected queued upload should not hold up uploads still in use.
    // Once native processing starts, finish it safely for an idempotent retry.
    if (!task.observers.size && !task.started && !task.settled) task.abort.abort();
  };
}

function createTask(path: string): UploadTask {
  const task: UploadTask = {
    promise: undefined!, progress: { stage: 'queued' }, observers: new Set(),
    abort: new AbortController(), started: false, settled: false,
  };
  // Defer admission until the first observer is attached.
  task.promise = Promise.resolve().then(() => withImageUploadProcessingSlot(async () => {
    task.started = true;
    report(task, { stage: 'optimizing' });
    return finalize(path, () => report(task, { stage: 'saving' }));
  }, {
    signal: task.abort.signal,
    onQueuePosition: queuePosition => report(task, { stage: 'queued', queuePosition }),
  })).then(async result => {
    // Preview work has its own bounded queue. It must not hold the expensive
    // full-resolution upload slot while other images wait to be optimized.
    if (result.prepared) {
      report(task, { stage: 'previews' });
      try { await ensureMediaDerivatives(result.destination, result.prepared.contentType, result.prepared.bytes); }
      catch { console.warn('[image-upload] Saved image without previews'); }
    }
    return { ref: result.ref, readUrl: await getSignedReadUrl(result.destination) };
  }).finally(() => {
    task.settled = true;
    if (inFlight.get(path) === task) inFlight.delete(path);
  });
  // Disconnected observers can leave a queued rejection with no response reader.
  void task.promise.catch(() => {});
  inFlight.set(path, task);
  return task;
}

function failure(error: unknown): { error: string; status: number } {
  if (error instanceof ImageUploadError) return { error: error.message, status: error.status };
  console.error('[image-upload] Finalization failed', { type: error instanceof Error ? error.name : 'UnknownError' });
  return { error: 'Could not prepare the image. Please retry the upload.', status: 503 };
}

function streamResponse(task: UploadTask, request: NextRequest) {
  const encoder = new TextEncoder();
  let finish: (close: boolean) => void = () => {};
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      let closed = false;
      let unsubscribe = () => {};
      const onAbort = () => finish(true);
      finish = close => {
        if (closed) return;
        closed = true;
        clearInterval(heartbeat);
        request.signal.removeEventListener('abort', onAbort);
        unsubscribe();
        if (close) {
          try { controller.close(); } catch { /* response already cancelled */ }
        }
      };
      const send = (event: ImageUploadEvent) => {
        if (closed) return;
        try { controller.enqueue(encoder.encode(`${JSON.stringify(event)}\n`)); }
        catch { finish(false); }
      };
      const heartbeat = setInterval(() => send({ type: 'heartbeat' }), 10_000);
      unsubscribe = subscribe(task, progress => send({ type: 'progress', ...progress }));
      request.signal.addEventListener('abort', onAbort, { once: true });
      if (request.signal.aborted) finish(true);
      void task.promise.then(result => send({ type: 'complete', ...result }), error => {
        send({ type: 'error', ...failure(error) });
      }).finally(() => finish(true));
    },
    cancel() { finish(false); },
  });
  return new Response(body, { headers: {
    'Content-Type': 'application/x-ndjson; charset=utf-8',
    'Cache-Control': 'no-store, no-transform',
    'X-Accel-Buffering': 'no',
  } });
}

function ownedStagingPath(ref: unknown, userId: string) {
  const prefix = `gcs:${userId}/uploads/`;
  return typeof ref === 'string' && ref.startsWith(prefix) && /^[\w-]+\.(png|jpg|webp)$/.test(ref.slice(prefix.length))
    ? ref.slice(4) : null;
}

/** Streams live stages when requested; older callers keep the JSON contract. */
export async function POST(request: NextRequest) {
  const db = await createClient();
  const { data: { user } } = await db.auth.getUser();
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  const body = await request.json().catch(() => null);
  const path = ownedStagingPath(body?.ref, user.id);
  if (!path) return NextResponse.json({ error: 'Invalid image upload.' }, { status: 400 });
  const task = inFlight.get(path) ?? createTask(path);
  if (request.headers.get('accept')?.includes('application/x-ndjson')) return streamResponse(task, request);
  const unsubscribe = subscribe(task, () => {});
  request.signal.addEventListener('abort', unsubscribe, { once: true });
  if (request.signal.aborted) unsubscribe();
  try { return NextResponse.json(await task.promise); }
  catch (error) {
    const result = failure(error);
    return NextResponse.json({ error: result.error }, { status: result.status });
  } finally {
    request.signal.removeEventListener('abort', unsubscribe);
    unsubscribe();
  }
}

async function downloadStaging(file: GcsFile): Promise<Buffer> {
  const stream = file.createReadStream();
  const timer = setTimeout(() => stream.destroy(new Error('Image download timed out.')), 60_000);
  const chunks: Buffer[] = [];
  let length = 0;
  try {
    for await (const chunk of stream) {
      length += chunk.length;
      if (length > IMAGE_UPLOAD_HARD_LIMIT_BYTES) {
        throw new ImageUploadError('Image is too large. Maximum file size is 100 MB.', 413);
      }
      chunks.push(chunk);
    }
    return Buffer.concat(chunks, length);
  } finally { clearTimeout(timer); }
}

async function finalize(path: string, onSaving: () => void) {
  const file = getImageUploadBucket().file(path);
  const destinationBase = path.replace('/uploads/', '/refs/').replace(/\.[^.]+$/, '');
  // A retry after successful cleanup returns the saved asset without duplicating storage.
  for (const extension of new Set(['webp', path.split('.').at(-1)!])) {
    const destination = `${destinationBase}.${extension}`;
    const [exists] = await getImageUploadBucket().file(destination).exists();
    if (exists) {
      await file.delete({ ignoreNotFound: true });
      return { ref: `gcs:${destination}`, destination, prepared: null };
    }
  }
  try {
    const [metadata] = await file.getMetadata();
    const size = Number(metadata.size);
    if (!Number.isSafeInteger(size) || size <= 0 || size > IMAGE_UPLOAD_HARD_LIMIT_BYTES) {
      throw new ImageUploadError('Image is too large. Maximum file size is 100 MB.', 413);
    }
    // Read the inspected generation so a re-used signed URL cannot swap the bytes.
    const input = await downloadStaging(getImageUploadBucket().file(path, { generation: metadata.generation }));
    const prepared = await prepareLosslessImageUpload(input, metadata.contentType ?? '');
    onSaving();
    const destination = `${destinationBase}.${prepared.extension}`;
    const ref = await uploadToGCS(prepared.bytes, destination, prepared.contentType, {
      cacheControl: MEDIA_CACHE_CONTROL, timeoutMs: 30_000, requestPolicy: 'image-upload',
    });
    await file.delete({ ignoreNotFound: true });
    return { ref, destination, prepared };
  } catch (error) {
    // Rejected uploads must not remain stored. Operational failures retain staging for retry.
    if (error instanceof ImageUploadError && error.status < 500) await file.delete({ ignoreNotFound: true });
    throw error;
  }
}

/** Cleanup never waits for an active encoder or touches a saved asset. */
export async function DELETE(request: NextRequest) {
  const db = await createClient();
  const { data: { user } } = await db.auth.getUser();
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  const body = await request.json().catch(() => null);
  const path = ownedStagingPath(body?.ref, user.id);
  if (!path) return NextResponse.json({ error: 'Invalid image upload.' }, { status: 400 });
  const task = inFlight.get(path);
  if (task?.started && !task.settled) return NextResponse.json({ error: 'Image processing is still running.' }, { status: 409 });
  task?.abort.abort();
  await getImageUploadBucket().file(path).delete({ ignoreNotFound: true });
  return NextResponse.json({ success: true });
}
