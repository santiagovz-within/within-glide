'use client';

import type { VideoGenNodeData } from '@/types';
import { useFlowStore } from '@/lib/stores/flowStore';
import { createClient } from '@/lib/supabase/client';
import { findCanvasGeneration } from '@/lib/canvasGeneration';
import { videoGenerationMetadata } from '@/lib/seedanceDraft';
import { savedGenerationPrompt, withPromptHistoryEntry } from '@/lib/generationPromptHistory';

/** Recover the selected asset's draft ID even when its prompt was already cached. */
export async function restoreVideoHistoryMetadata(nodeId: string, index: number, signal: AbortSignal): Promise<void> {
  const state = useFlowStore.getState();
  const flowId = state.currentFlow?.id;
  const data = state.nodes.find(node => node.id === nodeId)?.data as VideoGenNodeData | undefined;
  const url = data?.videoHistory?.[index];
  if (!flowId || !url || data?.videoHistoryMetadata?.[index] || signal.aborted) return;

  const generation = await findCanvasGeneration(createClient(), url, signal);
  if (signal.aborted) return;
  if (!generation) throw new Error('The saved video details are unavailable.');
  const latest = useFlowStore.getState();
  const current = latest.nodes.find(node => node.id === nodeId)?.data as VideoGenNodeData | undefined;
  if (latest.currentFlow?.id !== flowId || current?.videoHistory?.[index] !== url
    || current.videoHistoryMetadata?.[index]) return;
  latest.updateNodeData(nodeId, {
    videoHistoryMetadata: current.videoHistory.map((_, i) => i === index
      ? videoGenerationMetadata(generation) : current.videoHistoryMetadata?.[i] ?? null),
    generationPromptHistory: withPromptHistoryEntry(current.generationPromptHistory, current.videoHistory.length,
      index, current.generationPromptHistory?.[index] ?? savedGenerationPrompt(generation)),
  });
}
