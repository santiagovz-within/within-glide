'use client';

import { useEffect, useState } from 'react';
import type { Generation } from '@/types';
import { canCompleteSeedanceDraft, seedanceDraftCompletionEndpoint, seedanceResolutionLabel, videoGenerationMetadata, type SeedanceCompletionResolution } from '@/lib/seedanceDraft';
import { useFalCostEstimateValue } from '@/lib/useFalCostEstimate';
import { formatFalCostEstimate } from '@/lib/falPricing';
import { useMediaMetadata } from '@/lib/useMediaMetadata';
import { ExpensiveGenerationDialog } from '@/components/canvas/nodes/ExpensiveGenerationDialog';
import { NodeSelect } from '@/components/canvas/nodes/NodeSelect';

export function ChatDraftActions({ generation, generations, submitting, onComplete, onView }: {
  generation: Generation;
  generations: Record<string, Generation>;
  submitting: boolean;
  onComplete: (generation: Generation, resolution: SeedanceCompletionResolution) => void;
  onView: (generation: Generation) => void;
}) {
  const metadata = videoGenerationMetadata(generation);
  const [resolution, setResolution] = useState<SeedanceCompletionResolution>('1080p');
  const [now, setNow] = useState(() => Date.now());
  const [confirming, setConfirming] = useState(false);
  useEffect(() => {
    if (!metadata.isDraft) return;
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, [metadata.isDraft]);
  const references = metadata.isDraft ? metadata.referenceVideoUrls ?? [] : [];
  const referenceMetadata = useMediaMetadata(references, 'video');
  const estimate = useFalCostEstimateValue(metadata.isDraft ? {
    endpoint: seedanceDraftCompletionEndpoint(metadata), resolution,
    aspectRatio: metadata.aspectRatio, duration: metadata.duration,
    referenceVideos: references.map(url => referenceMetadata.get(url) ?? null),
  } : null);
  if (!metadata.isDraft && !metadata.sourceDraftGenerationId) return null;
  if (!metadata.isDraft) return <p className="text-sm">{seedanceResolutionLabel(metadata.resolution)} Final</p>;
  const completionId = generation.parameters?.draftCompletionGenerationId;
  const final = (typeof completionId === 'string' ? generations[completionId] : undefined)
    ?? Object.values(generations).find(item => item.parameters?.sourceDraftGenerationId === generation.id);
  const completed = final?.status === 'completed';
  const pending = final ? ['pending', 'processing'].includes(final.status) : typeof completionId === 'string';
  const canComplete = canCompleteSeedanceDraft(metadata, now) && generation.status === 'completed';
  const finalResolution = typeof final?.parameters?.resolution === 'string' ? final.parameters.resolution : undefined;
  const resolutionLabel = seedanceResolutionLabel((completed || pending) ? finalResolution ?? resolution : resolution);
  function complete() {
    setConfirming(false);
    if (!submitting && !pending && canCompleteSeedanceDraft(metadata)) onComplete(generation, resolution);
  }
  return (
    <div className="flex flex-col gap-2">
      <p className="text-sm">480p Draft</p>
      {!completed && <NodeSelect standalone label="Final resolution" options={['1080p', '4K']} value={seedanceResolutionLabel(resolution)}
        locked={submitting || pending || !canComplete} onChange={value => setResolution(value === '4K' ? '4k' : '1080p')} />}
      <button type="button" disabled={!completed && (submitting || pending || !canComplete)}
        className="rounded-full px-4 py-2.5 text-sm font-semibold bg-white text-black disabled:opacity-40"
        onClick={() => {
          if (completed) onView(final!);
          else if (estimate !== null && estimate > 8) setConfirming(true);
          else complete();
        }}>
        {completed ? `View ${resolutionLabel} version` : submitting || pending ? `Rendering ${resolutionLabel}…` : `Generate ${seedanceResolutionLabel(resolution)}`}
        {!completed && !pending && estimate !== null && ` · ${formatFalCostEstimate(estimate)}`}
      </button>
      {!completed && !pending && <p className="text-xs" style={{ color: 'var(--color-white-muted)' }}>
        {canComplete ? 'Render this saved draft at 1080p or 4K within 14 days. This is an additional charge.'
          : 'This draft has expired or cannot be completed. Generate a new draft to render at full resolution.'}
      </p>}
      {confirming && estimate !== null && <ExpensiveGenerationDialog estimatedCostUsd={estimate}
        onConfirm={complete} onCancel={() => setConfirming(false)} />}
    </div>
  );
}
