'use client';

import { useEffect, useState } from 'react';
import { Film } from 'lucide-react';
import type { VideoGenNodeData } from '@/types';
import { useFlowStore } from '@/lib/stores/flowStore';
import { startTrackedVideoGeneration } from '@/lib/generationTracker';
import { canCompleteSeedanceDraft, seedanceDraftCompletionEndpoint, seedanceDraftExpiresAt, seedanceResolutionLabel, type SeedanceCompletionResolution } from '@/lib/seedanceDraft';
import { restoreVideoHistoryMetadata } from '@/lib/restoreVideoHistoryMetadata';
import { useMediaMetadata } from '@/lib/useMediaMetadata';
import { useFalCostEstimateValue } from '@/lib/useFalCostEstimate';
import { formatFalCostEstimate } from '@/lib/falPricing';
import { cn } from '@/lib/utils/cn';
import { ExpensiveGenerationDialog } from './ExpensiveGenerationDialog';
import { NodeSelect } from './NodeSelect';
import glassStyles from './ImageGenerationGlass.module.css';

export function SeedanceDraftToggle({ enabled, disabled, onChange }: {
  enabled: boolean; disabled: boolean; onChange: (enabled: boolean) => void;
}) {
  return (
    <div className={glassStyles.footerStack}>
      <div className={glassStyles.rowBetween}>
        <span className={glassStyles.microLabel}>Draft mode</span>
        <button type="button" aria-label="Draft mode" aria-pressed={enabled} disabled={disabled}
          onClick={() => onChange(!enabled)}
          className={cn(glassStyles.glassSurface, glassStyles.switch, enabled && glassStyles.switchOn, 'nodrag disabled:opacity-40')}>
          <span className={cn(glassStyles.glassContent, glassStyles.switchKnob)} />
        </button>
      </div>
      {enabled && <p className={glassStyles.microLabel}>Preview at 480p. Finish your favorite at 1080p or 4K within 14 days.</p>}
    </div>
  );
}

/** Actions follow the selected history entry, never the current prompt or references. */
export function SeedanceDraftActions({ data, nodeId, nodeType, historyIndex, isGenerating, onSelectVersion }: {
  data: VideoGenNodeData;
  nodeId: string;
  nodeType: 'videoGenNode' | 'referenceVideoNode';
  historyIndex: number;
  isGenerating: boolean;
  onSelectVersion: (index: number) => void;
}) {
  const currentFlow = useFlowStore(state => state.currentFlow);
  const result = data.videoHistoryMetadata?.[historyIndex];
  const mediaUrl = data.videoHistory?.[historyIndex];
  const [resolution, setResolution] = useState<SeedanceCompletionResolution>('1080p');
  const [metadataError, setMetadataError] = useState<{ url: string; message: string }>();
  const [retry, setRetry] = useState(0);
  const [now, setNow] = useState(() => Date.now());
  const [confirming, setConfirming] = useState(false);
  useEffect(() => {
    if (result || !mediaUrl) return;
    const controller = new AbortController();
    void restoreVideoHistoryMetadata(nodeId, historyIndex, controller.signal).catch(() => {
      if (!controller.signal.aborted) setMetadataError({ url: mediaUrl, message: 'Could not load video details.' });
    });
    return () => controller.abort();
  }, [nodeId, historyIndex, mediaUrl, result, retry]);
  useEffect(() => {
    if (!result?.isDraft) return;
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, [result?.isDraft]);
  const referenceUrls = result?.isDraft ? result.referenceVideoUrls ?? [] : [];
  const referenceMetadata = useMediaMetadata(referenceUrls, 'video');
  const endpoint = seedanceDraftCompletionEndpoint(result);
  const resolutionLabel = seedanceResolutionLabel(resolution);
  const estimate = useFalCostEstimateValue(result?.isDraft ? {
    endpoint, resolution,
    aspectRatio: result.aspectRatio, duration: result.duration,
    referenceVideos: referenceUrls.map(url => referenceMetadata.get(url) ?? null),
  } : null);
  if (!result && mediaUrl) return <div className={cn(glassStyles.footerStack, 'nodrag')}>
    <p className={glassStyles.microLabel}>{metadataError?.url === mediaUrl ? metadataError.message : 'Loading video details…'}</p>
    {metadataError?.url === mediaUrl && <button type="button" className="text-xs" onClick={() => {
      setMetadataError(undefined); setRetry(value => value + 1);
    }}>Retry</button>}
  </div>;
  if (!result?.isDraft && !result?.sourceDraftGenerationId) return null;
  const finalIndex = data.videoHistoryMetadata?.findIndex(entry => entry?.sourceDraftGenerationId === result.generationId) ?? -1;
  const canComplete = canCompleteSeedanceDraft(result, now);
  const expiry = seedanceDraftExpiresAt(result);
  const expiresAt = expiry ? new Date(expiry) : undefined;
  const expirationKnown = expiresAt && Number.isFinite(expiresAt.getTime());

  function complete() {
    setConfirming(false);
    if (!currentFlow || isGenerating || !result || !canCompleteSeedanceDraft(result)) return;
    useFlowStore.getState().consumeGcsOnlyEligibility();
    void startTrackedVideoGeneration({
      flowId: currentFlow.id, flowTitle: currentFlow.title, nodeId, nodeType, data,
      endpoint, submissionUrl: '/api/fal/draft/complete',
      promptSnapshot: data.generationPromptHistory?.[historyIndex] ?? null,
      payload: { draftGenerationId: result.generationId, resolution, sourceType: 'canvas', sourceId: currentFlow.id, nodeId },
    });
  }

  return (
    <div className={cn(glassStyles.footerStack, 'nodrag')}>
      <div className={glassStyles.rowBetween}>
        <span className={glassStyles.microLabel}>{result.isDraft ? '480p Draft' : `${seedanceResolutionLabel(result.resolution)} Final`}</span>
        {result.isDraft && expirationKnown && <span className={glassStyles.microLabel} title={expiresAt.toLocaleString()}>
          {canComplete ? `Expires ${expiresAt.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}` : 'Draft expired'}
        </span>}
      </div>
      {result.isDraft && (finalIndex >= 0 ? (
        <button type="button" onClick={() => onSelectVersion(finalIndex)}
          className={cn(glassStyles.glassSurface, glassStyles.button, glassStyles.generateButton)}>
          <span className={cn(glassStyles.glassContent, glassStyles.buttonContent)}>View {seedanceResolutionLabel(data.videoHistoryMetadata?.[finalIndex]?.resolution)} version</span>
        </button>
      ) : (
        <>
          <NodeSelect label="Final resolution" options={['1080p', '4K']} value={resolutionLabel}
            locked={isGenerating || !canComplete} onChange={value => setResolution(value === '4K' ? '4k' : '1080p')} />
          <button type="button" disabled={!canComplete || isGenerating || !currentFlow}
            onClick={() => estimate !== null && estimate > 8 ? setConfirming(true) : complete()}
            title={`Render this saved draft at ${resolutionLabel}. The estimate is an additional charge and includes the original video references.`}
            className={cn(glassStyles.glassSurface, glassStyles.button, glassStyles.generateButton, 'disabled:opacity-40')}>
            <span className={cn(glassStyles.glassContent, glassStyles.buttonContent)}>
              <Film size={12} />
              {isGenerating && data.pendingEndpoint === endpoint ? 'Rendering…' : `Generate ${resolutionLabel}`}
              <span className={glassStyles.costEstimate}>{formatFalCostEstimate(estimate) ?? 'Estimate unavailable'}</span>
            </span>
          </button>
          {!canComplete && <p className={glassStyles.microLabel}>
            {expirationKnown ? 'Generate a new draft to finish at full resolution.' : 'Completion is unavailable for this preview. Generate a new draft.'}
          </p>}
        </>
      ))}
      {confirming && estimate !== null && <ExpensiveGenerationDialog estimatedCostUsd={estimate}
        onConfirm={complete} onCancel={() => setConfirming(false)} />}
    </div>
  );
}
