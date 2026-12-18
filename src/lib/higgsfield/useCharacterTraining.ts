'use client';

import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from 'react';
import { budgetFetch } from '@/lib/budgetClient';
import { getTaggableInputs } from '@/lib/promptTags';
import { useFlowStore } from '@/lib/stores/flowStore';
import type { CreateCharacterNodeData as Character } from '@/types';

interface TrainingProps {
  data: Character;
  updateData: (patch: Partial<Character>) => void;
  sourceType: 'chat' | 'canvas';
  sourceId: string;
  nodeId?: string;
  enabled: boolean;
  onReady?: (id: string, name: string) => void;
}

interface Job {
  trainingId: string;
  status: 'processing' | 'completed' | 'error';
  name: string;
  photoUrls: string[];
  createdAt: string;
  soulId?: string;
  previewUrl?: string;
  error?: string;
  pollAfter?: number;
}

const endpoint = '/api/higgsfield/characters';
const uncertain = 'Training could not be confirmed. Ask a Glide admin to check the shared Higgsfield workspace before retrying.';

function targetImage(flowId: string, targetId?: string) {
  if (!targetId) return;
  const flow = useFlowStore.getState();
  if (flow.currentFlow?.id !== flowId) return;
  const node = flow.nodes.find(item => item.id === targetId && item.type === 'imageGenNode');
  if (node?.data.model === 'higgsfield-soul-2' && !getTaggableInputs(targetId, flow.edges, undefined).length) return node;
}

/** Only the explicit train action can POST. Reopening a node, polling and
 * recovering an interrupted submission always go through the read endpoint. */
export function useCharacterTraining(props: TrainingProps) {
  const { sourceType, sourceId, nodeId, enabled, data } = props;
  const { trainingId, status, dismissedTrainingId, startedAt } = data;
  const [message, setMessage] = useState<string | null>(null);
  const [recovering, setRecovering] = useState(enabled && status === 'idle');
  const [postingId, setPostingId] = useState<string>();
  const posting = !!postingId && postingId === trainingId;
  const submission = useRef<string | null>(null);
  const nextCheck = useRef(0);

  useLayoutEffect(() => () => {
    // Ignore late replies after navigation. The server keeps the reservation.
    submission.current = null;
    nextCheck.current = 0;
  }, [sourceId, sourceType, nodeId, enabled]);

  function receive(job: Job, fromSubmit = false, previousSoulId = data.previousSoulId) {
    setMessage(null);
    if (job.trainingId === dismissedTrainingId) return;
    const wasProcessing = fromSubmit || status === 'processing';
    if (job.status === 'processing') nextCheck.current = job.pollAfter ?? 15;
    if (job.trainingId === trainingId && job.status === status) return;
    props.updateData({
      status: job.status, trainingId: job.trainingId, name: job.name, startedAt: job.createdAt,
      trainingPhotos: job.photoUrls, soulId: job.soulId, previewUrl: job.previewUrl, errorMessage: job.error,
      ...(sourceType === 'chat' && { photoUrls: job.photoUrls }),
    });
    if (job.status !== 'completed' || !job.soulId) return;
    window.dispatchEvent(new CustomEvent('higgsfield:character-ready', { detail: { id: job.soulId, name: job.name } }));
    if (sourceType === 'canvas') {
      const target = targetImage(sourceId, data.targetNodeId);
      // Preserve any new choice or reference the user made while waiting.
      if (target && target.data.higgsfieldSoulId === previousSoulId) {
        useFlowStore.getState().updateNodeData(target.id, { higgsfieldSoulId: job.soulId });
      }
    }
    if (wasProcessing) props.onReady?.(job.soulId, job.name);
  }

  const onPoll = useEffectEvent(receive);
  const onMissing = useEffectEvent(() => props.updateData({ status: 'error', errorMessage: uncertain }));

  useEffect(() => {
    if (!enabled || !sourceId || posting || (status !== 'processing' && status !== 'idle')) return;
    const params = new URLSearchParams(trainingId ? { trainingId } : { sourceType, sourceId, ...(nodeId && { nodeId }) });
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    function schedule(seconds: number) {
      timer = setTimeout(check, Math.max(3, Math.min(seconds, 60)) * 1000);
    }
    async function check() {
      try {
        const response = await budgetFetch(endpoint + '?' + params, {
          cache: 'no-store', signal: AbortSignal.any([controller.signal, AbortSignal.timeout(45_000)]),
        });
        const result = response.status === 204 ? null : await response.json();
        if (controller.signal.aborted || submission.current) return;
        if (response.status === 204 || response.status === 404) {
          if (!trainingId) { setMessage(null); return; }
          // A lost POST response can precede the canvas autosave and reservation.
          if (Date.now() - Date.parse(startedAt ?? '') < 60_000) schedule(5);
          else onMissing();
        } else if (response.ok) {
          onPoll(result);
          // An adopted job ID starts a new watcher on the next render.
          if (result.status === 'processing' && result.trainingId === trainingId) schedule(result.pollAfter ?? 15);
        } else {
          setMessage(result.error || 'Could not check character training.');
          if (trainingId || response.status >= 500 || response.status === 401) schedule(20);
        }
      } catch {
        if (controller.signal.aborted || submission.current) return;
        setMessage('Could not check training. Retrying automatically…');
        schedule(15);
      } finally {
        if (!controller.signal.aborted) setRecovering(false);
      }
    }
    if (trainingId && nextCheck.current) schedule(nextCheck.current);
    else void check();
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [enabled, sourceId, sourceType, nodeId, posting, status, trainingId, startedAt, dismissedTrainingId]);

  async function train(photoUrls: string[]) {
    if (!enabled || !sourceId || recovering || submission.current || status !== 'idle') return;
    const name = data.name.trim();
    const previous = targetImage(sourceId, data.targetNodeId)?.data.higgsfieldSoulId;
    const previousSoulId = typeof previous === 'string' ? previous : undefined;
    const id = crypto.randomUUID();
    submission.current = id;
    setPostingId(id);
    setMessage(null);
    props.updateData({
      name, trainingId: id, status: 'processing', startedAt: new Date().toISOString(), previousSoulId,
      trainingPhotos: photoUrls, previewUrl: undefined, soulId: undefined, errorMessage: undefined,
    });
    if (sourceType === 'canvas') useFlowStore.getState().consumeGcsOnlyEligibility();
    try {
      const response = await budgetFetch(endpoint, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sourceType, sourceId, nodeId, trainingId: id, name, photoUrls, confirmed: true }),
        signal: AbortSignal.timeout(180_000),
      });
      const result = await response.json();
      if (submission.current !== id) return;
      if (response.ok) receive(result, true, previousSoulId);
      else if (response.status < 500) props.updateData({
        status: 'error', trainingId: undefined, errorMessage: result.error || 'Could not start training.',
      });
      else throw new Error();
    } catch {
      if (submission.current !== id) return;
      setMessage('Checking whether Higgsfield received your request…');
      nextCheck.current = 5;
    } finally {
      if (submission.current === id) {
        submission.current = null;
        setPostingId(undefined);
      }
    }
  }

  function reset() {
    if (!enabled || submission.current || status === 'processing') return;
    setMessage(null);
    nextCheck.current = 0;
    props.updateData({
      ...(status === 'completed' && { name: '', photoUrls: [] }),
      status: 'idle', dismissedTrainingId: trainingId ?? dismissedTrainingId, trainingId: undefined,
      trainingPhotos: undefined, previewUrl: undefined, startedAt: undefined,
      soulId: undefined, previousSoulId: undefined, errorMessage: undefined,
    });
  }

  return { train, reset, busy: posting || status === 'processing', recovering, message };
}
