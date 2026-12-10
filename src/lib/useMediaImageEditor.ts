'use client';
import { useEffect, useMemo } from 'react';
import { create } from 'zustand';
import { resolveMediaUrl } from '@/lib/utils/mediaUtils';
import { budgetFetch } from '@/lib/budgetClient';
import { mediaEditorRecoveryKey, mediaEditorTargetKey, type MediaEditorAsset, type MediaEditorRecord, type MediaEditorTarget } from '@/lib/mediaImageEdits';
import { seedMediaImageEditJobs, startImageEditRecovery, useImageEditJobs } from '@/lib/imageEditTracker';
import { resolveEditedImageUrl, type ImageEditVersion } from '@/lib/imageEdits';

interface State { records: Record<string, MediaEditorRecord | null>; errors: Record<string, string | undefined> }
const useMediaEditorStore = create<State>(() => ({ records: {}, errors: {} }));
const queued = new Map<string, MediaEditorTarget>();
const loading = new Set<string>();
let timer: ReturnType<typeof setTimeout> | undefined;
const openRequests = new Map<string, Promise<MediaEditorRecord>>();
function publish(key: string, record: MediaEditorRecord | null) {
  if (record) seedMediaImageEditJobs(record.asset.id, record.jobs);
  useMediaEditorStore.setState(state => {
    const current = state.records[key];
    if (current && (!record || current.asset.updated_at > record.asset.updated_at)) return state;
    return { records: { ...state.records, [key]: record }, errors: { ...state.errors, [key]: undefined } };
  });
}
async function json<T>(response: Response): Promise<T> {
  const body = await response.json(); if (!response.ok) throw new Error(body.error || 'Could not load image editing.'); return body;
}
async function flushLookups() {
  timer = undefined;
  const targets = [...queued.values()].slice(0, 64); targets.forEach(target => queued.delete(mediaEditorTargetKey(target)));
  if (queued.size) timer = setTimeout(() => void flushLookups(), 20);
  try {
    const result = await json<{ entries: { key: string; record?: MediaEditorRecord | null; error?: string }[] }>(await budgetFetch('/api/image-editor/assets', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'lookup', targets }), signal: AbortSignal.timeout(60_000),
    }));
    for (const entry of result.entries) {
      if (entry.error) useMediaEditorStore.setState(state => ({ errors: { ...state.errors, [entry.key]: entry.error } }));
      else publish(entry.key, entry.record ?? null);
    }
  } catch (error) {
    for (const target of targets) useMediaEditorStore.setState(state => ({ errors: { ...state.errors, [mediaEditorTargetKey(target)]: (error as Error).message } }));
  } finally { targets.forEach(target => loading.delete(mediaEditorTargetKey(target))); }
}
function lookup(target: MediaEditorTarget) {
  const key = mediaEditorTargetKey(target);
  if (loading.has(key)) return;
  loading.add(key); queued.set(key, target);
  timer ??= setTimeout(() => void flushLookups(), 20);
}
export function openMediaImageEditor(target: MediaEditorTarget): Promise<MediaEditorRecord> {
  const key = mediaEditorTargetKey(target), existing = openRequests.get(key); if (existing) return existing;
  const task = (async () => {
    const record = await json<MediaEditorRecord>(await budgetFetch('/api/image-editor/assets', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'open', target }), signal: AbortSignal.timeout(60_000),
    }));
    publish(key, record); return record;
  })();
  openRequests.set(key, task); void task.finally(() => openRequests.delete(key)).catch(() => {}); return task;
}
const favoriteRequests = new Map<string, Promise<void>>();
export function favoriteMediaImage(asset: MediaEditorAsset, versionId?: string) {
  // Serialize writes so rapid clicks cannot restore an older favorite out of order.
  const task = (favoriteRequests.get(asset.id) ?? Promise.resolve()).catch(() => {}).then(async () => {
    const record = await json<MediaEditorRecord>(await budgetFetch('/api/image-editor/assets', {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ assetId: asset.id, favoriteVersionId: versionId ?? null }), signal: AbortSignal.timeout(60_000),
    }));
    for (const [key, current] of Object.entries(useMediaEditorStore.getState().records)) if (current?.asset.id === asset.id) publish(key, record);
  });
  favoriteRequests.set(asset.id, task); void task.finally(() => { if (favoriteRequests.get(asset.id) === task) favoriteRequests.delete(asset.id); }).catch(() => {}); return task;
}
export function useMediaImageEditor(target: MediaEditorTarget | undefined, originalUrl = '') {
  const key = target ? mediaEditorTargetKey(target) : '';
  const record = useMediaEditorStore(state => state.records[key]);
  const lookupError = useMediaEditorStore(state => state.errors[key]);
  const asset = record?.asset;
  const jobs = useImageEditJobs(asset ? mediaEditorRecoveryKey(asset.id) : undefined, asset?.node_id ?? '', asset?.original_image_url ?? '');
  useEffect(() => { if (target) lookup(target); /* Load once per mounted identity, not on every parent render. */
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  useEffect(() => { if (asset && jobs.pending) return startImageEditRecovery(mediaEditorRecoveryKey(asset.id)); }, [asset?.id, jobs.pending]); // eslint-disable-line react-hooks/exhaustive-deps
  const versions = useMemo(() => jobs.jobs.flatMap(job => job.status === 'completed' && job.imageUrl ? [{ ...job, imageUrl: job.imageUrl } as ImageEditVersion] : []), [jobs.jobs]);
  const original = asset?.original_image_url ?? originalUrl;
  const history = { originalImageUrl: original, versions, favoriteVersionId: asset?.favorite_version_id ?? undefined };
  return { asset, history, outputUrl: resolveEditedImageUrl([history], original), edited: versions.length > 0,
    pending: jobs.pending, error: jobs.error || lookupError, jobs: jobs.jobs };
}
/** Resolve the chosen version again at submit time, including edits completed after render. */
export async function resolveMediaEditorReferences(urls: string[], sessionId?: string) {
  const result = await json<{ entries: { key: string; record?: MediaEditorRecord | null; error?: string }[] }>(await budgetFetch('/api/image-editor/assets', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'lookup', targets: urls.filter(Boolean).map(imageUrl => ({ imageUrl, sessionId })) }),
  }));
  const entries = new Map(result.entries.map(entry => [entry.key, entry]));
  return Promise.all(urls.map(async url => {
    if (!url) return url;
    const entry = entries.get(mediaEditorTargetKey({ imageUrl: url, sessionId }));
    if (entry?.error) throw new Error(entry.error);
    const record = entry?.record;
    if (!record) return resolveMediaUrl(url);
    if (record.jobs.some(job => !['completed','failed'].includes(job.status))) throw new Error('A reference image is still being edited. Wait for it to finish.');
    const versions = record.jobs.flatMap(job => job.status === 'completed' && job.imageUrl ? [{ ...job, imageUrl: job.imageUrl } as ImageEditVersion] : []);
    return resolveMediaUrl(resolveEditedImageUrl([{ originalImageUrl: record.asset.original_image_url, versions, favoriteVersionId: record.asset.favorite_version_id ?? undefined }], record.asset.original_image_url));
  }));
}
