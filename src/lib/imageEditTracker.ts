'use client';

import { budgetFetch as fetch } from '@/lib/budgetClient';

import { useMemo } from 'react';
import { create } from 'zustand';
import { mediaEditorRecoveryKey } from '@/lib/mediaImageEdits';
import type { PromptTag } from '@/types';
import type { MaskDrawing } from '@/lib/maskGeneration';
import { useFlowStore } from '@/lib/stores/flowStore';
import {
  IMAGE_EDIT_ENDPOINT,
  mergeImageEditVersions,
  sameImageEditSource,
  setImageEditFavorite,
  isImageEditorNode,
  type ImageEditableNodeData,
  type ImageEditJob,
  type ImageEditVersion,
} from '@/lib/imageEdits';

interface RecoveryReceipt { recoveryReceipt?: string }
interface TrackedImageEditJob extends ImageEditJob, RecoveryReceipt { flowId: string }
interface ImageEditState {
  jobs: Record<string, TrackedImageEditJob>;
  errors: Record<string, string | undefined>;
}

const useImageEditStore = create<ImageEditState>(() => ({ jobs: {}, errors: {} }));
const inFlightRecovery = new Map<string, Promise<void>>();
const recoveryLoops = new Map<string, { users: number; timer?: ReturnType<typeof setTimeout> }>();
const hydratedReceipts = new Set<string>();
const terminal = (job: ImageEditJob) => job.status === 'completed' || job.status === 'failed';
const jobKey = (flowId: string, id: string) => `${flowId}:${id}`;

const receiptStorageKey = (flowId: string) => `canvas-flow-image-edit-receipts:${flowId}`;

function saveRecoveryReceipts(flowId: string) {
  try {
    if (typeof localStorage === 'undefined') return;
    const receipts = Object.values(useImageEditStore.getState().jobs).filter(job => job.flowId === flowId && job.recoveryReceipt);
    if (receipts.length) localStorage.setItem(receiptStorageKey(flowId), JSON.stringify(receipts));
    else localStorage.removeItem(receiptStorageKey(flowId));
  } catch { /* The in-memory receipt still repairs the server during this session. */ }
}

function hydrateRecoveryReceipts(flowId: string) {
  if (hydratedReceipts.has(flowId)) return;
  try {
    if (typeof localStorage === 'undefined') return;
    hydratedReceipts.add(flowId);
    const saved: unknown = JSON.parse(localStorage.getItem(receiptStorageKey(flowId)) ?? '[]');
    if (!Array.isArray(saved)) return;
    const jobs = saved.filter((job): job is TrackedImageEditJob => job && job.flowId === flowId
      && typeof job.id === 'string' && typeof job.nodeId === 'string' && typeof job.originalImageUrl === 'string'
      && typeof job.recoveryReceipt === 'string' && typeof job.createdAt === 'string').slice(0, 200);
    useImageEditStore.setState(state => ({ jobs: { ...state.jobs, ...Object.fromEntries(jobs.map(job => [jobKey(flowId, job.id), job])) } }));
  } catch { /* A malformed local cache cannot prevent server recovery. */ }
}

function publishJob(flowId: string, job: ImageEditJob & RecoveryReceipt) {
  useImageEditStore.setState(state => {
    const key = jobKey(flowId, job.id);
    const old = state.jobs[key];
    // A stale DB response must not hide a result that a status poll finished.
    if (old?.status === 'completed' && job.status !== 'completed') return state;
    return { jobs: { ...state.jobs, [key]: { ...old, ...job, flowId,
      requestId: job.requestId ?? old?.requestId, endpoint: job.endpoint ?? old?.endpoint,
      recoveryReceipt: job.recoveryReceipt ?? old?.recoveryReceipt,
    } } };
  });
  saveRecoveryReceipts(flowId);
}

function confirmReceiptSaved(flowId: string, id: string) {
  useImageEditStore.setState(state => {
    const key = jobKey(flowId, id);
    const old = state.jobs[key];
    if (!old?.recoveryReceipt) return state;
    return { jobs: { ...state.jobs, [key]: { ...old, recoveryReceipt: undefined } } };
  });
  saveRecoveryReceipts(flowId);
}

function applyCompletedVersions(flowId: string, jobs: ImageEditJob[]) {
  const store = useFlowStore.getState();
  if (store.currentFlow?.id !== flowId) return;
  const grouped = new Map<string, ImageEditVersion[]>();
  for (const job of jobs) {
    if (job.status !== 'completed' || !job.imageUrl) continue;
    const versions = grouped.get(job.nodeId) ?? [];
    versions.push({ ...job, imageUrl: job.imageUrl });
    grouped.set(job.nodeId, versions);
  }
  for (const [nodeId, versions] of grouped) {
    // Read afresh: separate jobs can finish and the canvas can change meanwhile.
    const current = useFlowStore.getState();
    if (current.currentFlow?.id !== flowId) return;
    const node = current.nodes.find(item => item.id === nodeId && isImageEditorNode(item));
    if (!node) continue;
    const data = node.data as ImageEditableNodeData;
    const merged = mergeImageEditVersions(data.imageEdits, versions);
    if (merged !== data.imageEdits && merged.length) current.updateNodeData(nodeId, { imageEdits: merged });
  }
}

async function jsonResponse<T>(response: Response): Promise<T> {
  const body = await response.json().catch(() => null);
  if (!response.ok) throw new Error(body?.error || `Could not check image editing (${response.status}).`);
  if (!body) throw new Error('The image editor returned an empty response.');
  return body as T;
}

/** Recover results server-side even if the tab closed before canvas autosave. */
export function recoverImageEdits(flowId: string): Promise<void> {
  hydrateRecoveryReceipts(flowId);
  const running = inFlightRecovery.get(flowId);
  if (running) return running;
  const task = (async () => {
    try {
      const receipts = Object.values(useImageEditStore.getState().jobs).filter(job => job.flowId === flowId && job.recoveryReceipt);
      for (const job of receipts) {
        try {
          const repaired = await jsonResponse<{ requestId: string; status: string; endpoint?: string }>(await fetch('/api/image-editor/edit', {
            method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ recoveryReceipt: job.recoveryReceipt }),
            signal: AbortSignal.timeout(60_000),
          }));
          publishJob(flowId, { ...job, requestId: repaired.requestId, endpoint: repaired.endpoint ?? job.endpoint });
        } catch (error) {
          publishJob(flowId, { ...job, errorMessage: `Could not save the edit receipt yet. ${(error as Error).message}` });
        }
      }
      const query = flowId.startsWith('asset:') ? `assetId=${encodeURIComponent(flowId.slice(6))}` : `sourceId=${encodeURIComponent(flowId)}`;
      const response = await fetch(`/api/image-editor/edit?${query}`, {
        signal: AbortSignal.timeout(60_000), cache: 'no-store',
      });
      const { jobs: savedJobs } = await jsonResponse<{ jobs: ImageEditJob[] }>(response);
      if (!Array.isArray(savedJobs)) throw new Error('The saved image edit history could not be read.');
      const savedRequestIds = new Map(savedJobs.map(job => [job.id, job.requestId]));
      const jobs = savedJobs.map(saved => {
        const local = useImageEditStore.getState().jobs[jobKey(flowId, saved.id)];
        if (local?.recoveryReceipt && saved.requestId && saved.requestId === local.requestId) confirmReceiptSaved(flowId, saved.id);
        if (local?.status === 'completed' && saved.status !== 'completed') return local;
        return { ...saved, requestId: saved.requestId ?? local?.requestId, endpoint: saved.endpoint ?? local?.endpoint };
      });
      // The status route needs the saved request ID to find the mask-composite
      // metadata. Retain a local ID for receipt repair, but wait for the DB to
      // confirm it before polling, so a transient repair failure stays pending.
      const pending = jobs.filter(job => !terminal(job) && job.requestId && savedRequestIds.get(job.id) === job.requestId);
      for (let i = 0; i < pending.length; i += 4) {
        await Promise.all(pending.slice(i, i + 4).map(async job => {
          try {
            const status = await fetch(`/api/fal/status/${encodeURIComponent(job.requestId!)}?endpoint=${encodeURIComponent(job.endpoint ?? IMAGE_EDIT_ENDPOINT)}&mediaType=image`, {
              signal: AbortSignal.timeout(60_000), cache: 'no-store',
            });
            const result = await jsonResponse<{ status: string; mediaUrls?: string[]; error?: string }>(status);
            if (result.status === 'completed' && result.mediaUrls?.[0]) {
              job.status = 'completed'; job.imageUrl = result.mediaUrls[0]; job.errorMessage = undefined;
            } else if (result.status === 'failed') {
              job.status = 'failed'; job.errorMessage = result.error || 'The image edit failed. Please try again.';
            }
          } catch (error) {
            // Transient polling errors leave queued work recoverable, not failed.
            job.errorMessage = `${(error as Error).message} We will keep checking.`;
          }
        }));
      }
      for (const job of jobs) publishJob(flowId, job);
      applyCompletedVersions(flowId, Object.values(useImageEditStore.getState().jobs).filter(job => job.flowId === flowId));
      useImageEditStore.setState(state => ({ errors: { ...state.errors, [flowId]: undefined } }));
    } catch (error) {
      useImageEditStore.setState(state => ({ errors: { ...state.errors, [flowId]: (error as Error).message } }));
      throw error;
    }
  })();
  inFlightRecovery.set(flowId, task);
  void task.finally(() => { if (inFlightRecovery.get(flowId) === task) inFlightRecovery.delete(flowId); }).catch(() => {});
  return task;
}

/** A flow and an open submission can independently keep recovery alive. */
export function startImageEditRecovery(flowId: string): () => void {
  hydrateRecoveryReceipts(flowId);
  const existing = recoveryLoops.get(flowId);
  if (existing) existing.users++;
  else {
    const loop = { users: 1, timer: undefined as ReturnType<typeof setTimeout> | undefined };
    recoveryLoops.set(flowId, loop);
    const tick = async () => {
      await recoverImageEdits(flowId).catch(() => {});
      if (recoveryLoops.get(flowId) !== loop) return;
      const pending = Object.values(useImageEditStore.getState().jobs).some(job => job.flowId === flowId && !terminal(job));
      loop.timer = setTimeout(() => void tick(), pending ? 3_000 : 20_000);
    };
    void tick();
  }
  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    const loop = recoveryLoops.get(flowId);
    if (!loop || --loop.users > 0) return;
    clearTimeout(loop.timer); recoveryLoops.delete(flowId);
  };
}

export interface SubmitImageEditInput {
  assetId?: string;
  sourceId: string;
  nodeId: string;
  originalImageUrl: string;
  imageUrl: string;
  baseVersionId?: string;
  prompt: string;
  promptTags?: PromptTag[];
  selectionToken?: string;
  drawing?: MaskDrawing;
  referenceImageUrls?: string[];
  referenceImageUrl?: string;
}

function waitForVersion(flowId: string, id: string): Promise<ImageEditVersion> {
  return new Promise((resolve, reject) => {
    const key = jobKey(flowId, id);
    let unsubscribe = () => {};
    const timer = setTimeout(() => {
      unsubscribe();
      reject(new Error('The image edit is still processing. You can close the editor; it will recover when ready.'));
    }, 20 * 60_000);
    const check = () => {
      const job = useImageEditStore.getState().jobs[key];
      if (!job || !terminal(job)) return;
      clearTimeout(timer); unsubscribe();
      if (job.status === 'completed' && job.imageUrl) resolve({ ...job, imageUrl: job.imageUrl });
      else reject(new Error(job.errorMessage || 'The image edit failed.'));
    };
    unsubscribe = useImageEditStore.subscribe(check);
    check();
  });
}

/** One submission ID per user action. Closing the editor cannot cancel saved work. */
export async function submitImageEdit(input: SubmitImageEditInput): Promise<ImageEditVersion> {
  const recoveryKey = input.assetId ? mediaEditorRecoveryKey(input.assetId) : input.sourceId;
  const duplicate = Object.values(useImageEditStore.getState().jobs).some(job => job.flowId === recoveryKey
    && job.nodeId === input.nodeId && sameImageEditSource(job.originalImageUrl, input.originalImageUrl) && !terminal(job));
  if (duplicate) throw new Error('This image already has an edit processing. Wait for it to finish.');
  const id = crypto.randomUUID();
  const initial: ImageEditJob = {
    id, nodeId: input.nodeId, originalImageUrl: input.originalImageUrl, baseImageUrl: input.imageUrl,
    baseVersionId: input.baseVersionId, prompt: input.prompt, createdAt: new Date().toISOString(), status: 'submitting',
  };
  publishJob(recoveryKey, initial);
  const stop = startImageEditRecovery(recoveryKey);
  try {
    let response: Response;
    try {
      response = await fetch('/api/image-editor/edit', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...input, versionId: id }), signal: AbortSignal.timeout(120_000),
      });
    } catch {
      publishJob(recoveryKey, { ...initial, status: 'checking', errorMessage: 'The submission could not be confirmed. Checking saved edits before retrying.' });
      await recoverImageEdits(recoveryKey).catch(() => {});
      throw new Error('The submission could not be confirmed. Use Check status before trying another edit.');
    }
    const result = await response.json().catch(() => ({})) as { requestId?: string; status?: string; endpoint?: string; error?: string; submitted?: boolean | 'unknown'; recoveryReceipt?: string };
    if (!response.ok) {
      publishJob(recoveryKey, { ...initial, status: (response.status >= 500 || response.status === 409) && result.submitted !== false ? 'checking' : 'failed', errorMessage: result.error || 'The edit could not be submitted.' });
      await recoverImageEdits(recoveryKey).catch(() => {});
      throw new Error(result.error || 'The edit could not be submitted. Check status before retrying.');
    }
    publishJob(recoveryKey, { ...initial, status: result.status ?? 'processing', requestId: result.requestId,
      endpoint: result.endpoint ?? IMAGE_EDIT_ENDPOINT, recoveryReceipt: result.recoveryReceipt });
    await recoverImageEdits(recoveryKey).catch(() => {});
    return await waitForVersion(recoveryKey, id);
  } finally { stop(); }
}

export function setNodeImageEditFavorite(flowId: string, nodeId: string, originalImageUrl: string, versionId?: string) {
  const store = useFlowStore.getState();
  if (store.currentFlow?.id !== flowId) return;
  const node = store.nodes.find(item => item.id === nodeId && isImageEditorNode(item));
  if (!node) return;
  const histories = (node.data as ImageEditableNodeData).imageEdits;
  const next = setImageEditFavorite(histories, originalImageUrl, versionId);
  if (next !== histories) store.updateNodeData(nodeId, { imageEdits: next });
}

export function useImageEditJobs(flowId: string | undefined, nodeId: string, originalImageUrl: string) {
  const all = useImageEditStore(state => state.jobs);
  const recoveryError = useImageEditStore(state => flowId ? state.errors[flowId] : undefined);
  return useMemo(() => {
    const jobs = Object.values(all).filter(job => job.flowId === flowId && job.nodeId === nodeId && sameImageEditSource(job.originalImageUrl, originalImageUrl))
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
    const latest = jobs.at(-1);
    return { jobs, pending: jobs.some(job => !terminal(job)), error: recoveryError ?? (latest?.status !== 'completed' ? latest?.errorMessage : undefined) };
  }, [all, flowId, nodeId, originalImageUrl, recoveryError]);
}

/** Hydrate durable media history without depending on the active canvas. */
export function seedMediaImageEditJobs(assetId: string, jobs: ImageEditJob[]) {
  for (const job of jobs) publishJob(mediaEditorRecoveryKey(assetId), job);
}
