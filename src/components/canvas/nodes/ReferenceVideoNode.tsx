'use client';

import { useLayoutEffect, useRef, useState } from 'react';
import { Position, type NodeProps } from '@xyflow/react';
import { ChevronLeft, ChevronRight, Clock3, Download, Video } from 'lucide-react';
import Image from 'next/image';
import type { ReferenceVideoNodeData } from '@/types';
import { reconcileMediaPromptTags, missingPromptTags, syncTagsWithText, compileMediaPromptTags } from '@/lib/promptTags';
import {
  buildReferenceVideoInput, GENJUTSU_MODES, genjutsuInputError, getReferenceVideoModel, happyWanClipError,
  REFERENCE_VIDEO_MODELS, REFERENCE_VIDEO_OPTIONS, referenceDurationOptions, supportsVideoHdr,
} from '@/lib/api/referenceVideo';
import { useHiggsfieldOptions } from '@/lib/useHiggsfieldOptions';
import { useFlowStore } from '@/lib/stores/flowStore';
import { generationJobId, useGenerationStore } from '@/lib/stores/generationStore';
import { startTrackedVideoGeneration } from '@/lib/generationTracker';
import { downloadFromUrl } from '@/lib/utils/download';
import { cn } from '@/lib/utils/cn';
import { useMediaMetadata } from '@/lib/useMediaMetadata';
import { CanvasImage, CanvasVideo } from '../CanvasMedia';
import { getReferenceVideoTaggableInputs, getReferenceVideoInputs, REFERENCE_IMAGE_HANDLE, REFERENCE_VIDEO_HANDLE } from '../referenceVideoInputs';
import { NodeWrapper } from './NodeWrapper';
import { TypedHandle, PORT_COLORS } from './TypedHandle';
import { ReferenceInputRow } from './ReferenceInputRow';
import { DisconnectInputButton } from './DisconnectInputButton';
import { PromptEditor } from './PromptEditor';
import { ModelSelect } from './ModelSelect';
import { NodeSelect } from './NodeSelect';
import { VideoHdrToggle } from './VideoHdrToggle';
import { HiggsfieldCredits } from './HiggsfieldCredits';
import { HiggsfieldPresetSelect } from './HiggsfieldPresetSelect';
import { AspectRatioGlyph } from './AspectRatioGlyph';
import { GenerationPreview } from './GenerationPreview';
import { useGenerationHistoryPrompt } from '@/lib/useGenerationHistoryPrompt';
import FalCostEstimate from './FalCostEstimate';
import { GenerationFailureOverlay, RegenerateGate } from './GenerationFailure';
import glassStyles from './ImageGenerationGlass.module.css';
import { SeedanceDraftActions, SeedanceDraftToggle } from './SeedanceDraftControls';

export function ReferenceVideoNode({ data, selected, id }: NodeProps & { data: ReferenceVideoNodeData }) {
  const currentFlow = useFlowStore(state => state.currentFlow);
  const { restoreVersion, restoringPrompt, promptHistoryError } = useGenerationHistoryPrompt(id);
  const nodes = useFlowStore(state => state.nodes);
  const edges = useFlowStore(state => state.edges);
  const promptEdge = edges.find(edge => edge.target === id && edge.targetHandle === 'prompt');
  const activeJobId = currentFlow ? generationJobId(currentFlow.id, id) : '';
  const isGenerating = useGenerationStore(state => !!state.jobs[activeJobId]);
  const config = getReferenceVideoModel(data.model, data.genjutsuMode) ?? REFERENCE_VIDEO_MODELS[0];
  const modelAvailable = config.id === data.model;
  const isGenjutsu = config.provider === 'higgsfield';
  const presetOnly = isGenjutsu && config.mode.id === 'restyle';
  const gcsOnly = currentFlow?.is_gcs_only ?? false;
  const higgsfield = useHiggsfieldOptions(isGenjutsu && !gcsOnly, 'genjutsu');
  const connectionBlocked = isGenjutsu && (gcsOnly || higgsfield.loading || !higgsfield.connected || !!higgsfield.error);
  const stylesUnavailable = presetOnly && !connectionBlocked && !higgsfield.presets.length;
  const supportsVideoReferences = config.maxVideos > 0;
  const draftMode = config.id === 'seedance-2-5' && data.draftMode === true;
  const references = getReferenceVideoInputs(id, nodes, edges);
  // Keep existing unsupported connections visible so they can be disconnected.
  const showVideoReferences = supportsVideoReferences || references.videos.length > 0;
  const taggable = getReferenceVideoTaggableInputs(id, nodes, edges);
  const reconciled = data.promptConnected && !data.promptHistorySource ? null : reconcileMediaPromptTags(data.prompt ?? '', data.promptTags ?? [], taggable);
  const prompt = reconciled?.prompt ?? data.prompt ?? '';
  const promptTags = reconciled?.tags ?? syncTagsWithText(prompt, data.promptTags ?? [], taggable);
  const missingTags = presetOnly ? [] : missingPromptTags(promptTags, taggable);
  const durationOptions = isGenjutsu ? [] : referenceDurationOptions(config);
  const duration = isGenjutsu ? 'auto' : durationOptions.includes(data.referenceDuration ?? config.defaultDuration)
    ? data.referenceDuration ?? config.defaultDuration : config.defaultDuration;
  const aspectRatio = isGenjutsu ? 'auto' : config.aspectRatios.includes(data.aspectRatio) ? data.aspectRatio : config.defaultAspectRatio;
  const resolution = draftMode ? '480p' : data.videoResolution && config.resolutions.includes(data.videoResolution)
    ? data.videoResolution : config.defaultResolution;
  const hdrAvailable = supportsVideoHdr(config.id, resolution);
  const hdr = hdrAvailable && data.hdr === true;
  const pricesReferenceImages = !isGenjutsu && config.pricing.kind === 'video-reference-tokens';
  const needsVideoMetadata = isGenjutsu || pricesReferenceImages || config.pricing.kind === 'seedance-reference'
    || config.pricing.kind === 'video-seconds-rates';
  const imageMetadata = useMediaMetadata(
    pricesReferenceImages ? references.images.map(reference => reference.url ?? '') : [], 'image',
  );
  const videoMetadata = useMediaMetadata(
    needsVideoMetadata ? references.videos.map(reference => reference.url ?? '') : [], 'video',
  );
  const sourceClip = videoMetadata.get(references.videos[0]?.url ?? '');
  const costEstimateInput = {
    endpoint: config.endpoint,
    aspectRatio,
    resolution,
    hdr,
    duration: typeof duration === 'number' ? duration : undefined,
    generateAudio: data.generateAudio ?? true,
    referenceImages: references.images.map(reference => imageMetadata.get(reference.url ?? '') ?? null),
    referenceVideos: references.videos.map(reference => videoMetadata.get(reference.url ?? '') ?? null),
  };
  const videoHistory = data.videoHistory ?? [];
  const [historyIndex, setHistoryIndex] = useState(() => {
    const savedIndex = data.videoUrl ? videoHistory.lastIndexOf(data.videoUrl) : -1;
    return savedIndex >= 0 ? savedIndex : Math.max(0, videoHistory.length - 1);
  });
  const [historyLength, setHistoryLength] = useState(videoHistory.length);
  if (historyLength !== videoHistory.length) {
    setHistoryLength(videoHistory.length);
    setHistoryIndex(Math.max(0, videoHistory.length - 1));
  }
  const displayVideoUrl = videoHistory[historyIndex] ?? data.videoUrl;
  const hasFailure = data.status === 'error';
  const videoAspect = isGenjutsu && sourceClip ? `${sourceClip.width}/${sourceClip.height}`
    : aspectRatio.includes(':') ? aspectRatio.replace(':', '/') : '16/9';
  const promptRef = useRef<HTMLDivElement>(null);
  const imageRef = useRef<HTMLDivElement>(null);
  const videoRef = useRef<HTMLDivElement>(null);
  const [offsets, setOffsets] = useState([50, 220, 280]);

  useLayoutEffect(() => {
    const elements = [promptRef.current, imageRef.current, videoRef.current];
    function measure() {
      const next = elements.map(el => el ? el.offsetTop + el.offsetHeight / 2 : 0);
      setOffsets(previous => previous.every((value, index) => value === next[index]) ? previous : next);
    }
    measure();
    const observer = new ResizeObserver(measure);
    elements.forEach(el => { if (el) observer.observe(el); });
    return () => observer.disconnect();
  }, [config.id, data.genjutsuMode, references.images.length, references.videos.length, data.prompt, data.promptConnected, gcsOnly]);

  function updateData(updates: Partial<ReferenceVideoNodeData>) {
    document.dispatchEvent(new CustomEvent('node:update', { detail: { nodeId: id, data: updates } }));
  }

  function changeModel(model: string) {
    const next = getReferenceVideoModel(model, data.genjutsuMode);
    if (!next) return;
    if (next.provider === 'higgsfield') {
      updateData({ model, genjutsuMode: next.mode.id, videoResolution: '720p', hdr: false });
      return;
    }
    updateData({
      model,
      hdr: model === data.model && hdr,
      aspectRatio: next.aspectRatios.includes(data.aspectRatio) ? data.aspectRatio : next.defaultAspectRatio,
      videoResolution: (next.resolutions.includes(resolution) ? resolution : next.defaultResolution) as ReferenceVideoNodeData['videoResolution'],
      referenceDuration: data.referenceDuration && referenceDurationOptions(next).includes(data.referenceDuration)
        ? data.referenceDuration : next.defaultDuration,
    });
  }

  function generationPayload() {
    return {
      model: config.id, generationMode: 'reference-to-video',
      ...(!presetOnly && { prompt: compileMediaPromptTags(prompt, promptTags, taggable) }),
      videoResolution: resolution,
      ...(isGenjutsu ? {
        genjutsuMode: config.mode.id,
        ...(presetOnly && { genjutsuPreset: data.genjutsuPreset }),
      } : {
        aspectRatio, referenceDuration: duration, draft: draftMode, generateAudio: data.generateAudio ?? true,
        ...(hdr ? { hdr: true } : {}),
      }),
      referenceImageUrls: references.images.map(reference => reference.url),
      referenceVideoUrls: references.videos.map(reference => reference.url),
      sourceType: 'canvas', sourceId: currentFlow?.id, nodeId: id,
    };
  }

  let validationMessage: string | undefined;
  if (!modelAvailable) {
    validationMessage = 'This model is no longer available. Select a video model to generate again.';
  } else if (missingTags.length) {
    validationMessage = `Missing reference: ${missingTags.map(tag => `@${tag.label}`).join(', ')}. Reconnect it, wait for its upload, or edit the tag.`;
  } else if ([...references.images, ...references.videos].some(reference => !reference.url)) {
    validationMessage = 'A connected reference has no media yet. Upload or generate it before continuing.';
  } else if (isGenjutsu) {
    if (!connectionBlocked) {
      validationMessage = genjutsuInputError(config.mode, references.images.length, references.videos.length,
        sourceClip, presetOnly ? '' : prompt, higgsfield.presets.some(preset => preset.id === data.genjutsuPreset));
    }
  } else {
    try {
      buildReferenceVideoInput(generationPayload());
      if (config.id === 'happy-wan-prime') validationMessage = happyWanClipError(costEstimateInput.referenceVideos);
    } catch (error) { validationMessage = error instanceof Error ? error.message : 'Check the references.'; }
  }

  function generate() {
    if (!currentFlow || isGenerating || restoringPrompt || validationMessage || hasFailure || connectionBlocked) return;
    const payload = generationPayload();
    // Recheck immediately before submission, including limits after a model switch.
    const endpoint = isGenjutsu ? config.endpoint : buildReferenceVideoInput(payload).endpoint;
    useFlowStore.getState().consumeGcsOnlyEligibility();
    void startTrackedVideoGeneration({
      flowId: currentFlow.id, flowTitle: currentFlow.title, nodeId: id,
      nodeType: 'referenceVideoNode', data: { ...data, prompt, promptTags }, endpoint, payload,
      submissionUrl: isGenjutsu ? '/api/higgsfield/generate' : undefined,
      promptSnapshot: presetOnly ? null : undefined,
    });
  }

  function navigateHistory(index: number) {
    setHistoryIndex(index);
    restoreVersion(index);
  }

  const footer = (
    <div className={glassStyles.footerStack}>
      {(restoringPrompt || promptHistoryError) && <p className={glassStyles.microLabel} role="status">{restoringPrompt ? 'Restoring prompt…' : promptHistoryError}</p>}
      {stylesUnavailable ? (
        <p className="nodrag text-xs" role="status">No Restyle presets available.{' '}
          <button type="button" className="underline" onClick={higgsfield.retry}>Retry</button>
        </p>
      ) : validationMessage && <p className={cn(glassStyles.microLabel, 'nodrag')} role="status">{validationMessage}</p>}
      {isGenjutsu && <HiggsfieldCredits options={higgsfield} gcsOnly={gcsOnly} />}
      <button onClick={generate} disabled={isGenerating || restoringPrompt || hasFailure || !!validationMessage || !currentFlow || connectionBlocked}
        className={cn(glassStyles.glassSurface, glassStyles.button, glassStyles.generateButton, 'nodrag disabled:opacity-40')}>
        <span className={cn(glassStyles.glassContent, glassStyles.buttonContent)}>
          <Image src="/node-icons/icon-generate.svg" alt="" width={11} height={11} aria-hidden />
          {isGenerating ? 'Generating…' : draftMode ? 'Generate draft' : 'Generate'}
          {modelAvailable && !isGenjutsu && <FalCostEstimate input={costEstimateInput} unavailableText="Estimate unavailable"
            unavailableDescription={duration === 'auto' ? 'Select a duration to estimate the cost. Auto duration is chosen during generation.' : undefined}
            description={config.id === 'kling-4'
              ? 'Estimated USD cost using published Fal rates. Video references bill input plus output duration, with a minimum of twice the output duration.'
              : config.id === 'happy-wan-prime'
              ? 'Estimated USD cost using published Fal rates. Reference clips and generated video are billed separately at the selected output resolution.'
              : config.id === 'minimax-h3-max'
              ? 'Estimated USD cost including the shared reference allowance. Video references use Fal’s 24 fps, 16:9 examples, capped at output duration; other frame rates and shapes may differ.'
              : 'Estimated USD cost using live Fal pricing when available, otherwise published endpoint rates. Auto aspect ratio uses a 16:9 estimate. Seedance includes input video duration and the video-reference discount.'} />}
        </span>
      </button>
      {hasFailure && <RegenerateGate onChangesApplied={() => updateData({ status: 'idle', errorMessage: undefined, errorRequestId: undefined })} />}
      {!isGenjutsu && <SeedanceDraftActions key={data.videoHistoryMetadata?.[historyIndex]?.generationId ?? 'legacy'}
        data={data} nodeId={id} nodeType="referenceVideoNode" historyIndex={historyIndex}
        isGenerating={isGenerating} onSelectVersion={navigateHistory} />}
      {displayVideoUrl && (
        <button onClick={() => downloadFromUrl(displayVideoUrl)}
          className={cn(glassStyles.glassSurface, glassStyles.button, glassStyles.downloadButton, 'nodrag')}>
          <span className={cn(glassStyles.glassContent, glassStyles.buttonContent)}><Download size={12} />Download</span>
        </button>
      )}
    </div>
  );

  return (
    <NodeWrapper title="Reference to Video" icon={<Video size={14} />} status={data.status}
      errorMessage={data.errorMessage} selected={selected} minWidth={320} accentColor={PORT_COLORS.video}
      titlePosition="outside" appearance="imageGenerationGlass" footer={footer}>
      {(!presetOnly || promptEdge) && <TypedHandle type="target" position={Position.Left} id="prompt" portType="text"
        offset={`${offsets[0]}px`} connected={!!data.promptConnected} disabled={presetOnly}
        disabledReason="Restyle uses a style preset." />}
      <TypedHandle type="target" position={Position.Left} id={REFERENCE_IMAGE_HANDLE} portType="image"
        offset={`${offsets[1]}px`} connected={references.images.length > 0} title="Connect image references" />
      {showVideoReferences && <TypedHandle type="target" position={Position.Left} id={REFERENCE_VIDEO_HANDLE} portType="video"
        offset={`${offsets[2]}px`} connected={references.videos.length > 0} title="Connect video references"
        disabled={!supportsVideoReferences} disabledReason={`${config.name} accepts image references only`} />}

      {(presetOnly ? !!promptEdge : data.promptConnected && !data.promptHistorySource) ? (
        <div ref={promptRef} className={cn(glassStyles.glassSurface, glassStyles.promptSection,
          glassStyles.promptSurface, glassStyles.connectedTextPrompt)}>
          <div className={cn(glassStyles.glassContent, glassStyles.connectedPrompt)} title={prompt}>
            {presetOnly ? 'Prompt unused for Restyle' : 'Prompt connected'}
            {promptEdge && <DisconnectInputButton edgeId={promptEdge.id} label="prompt" style={{ height: 20 }} />}
          </div>
        </div>
      ) : !presetOnly && (
        <PromptEditor containerRef={promptRef} value={prompt} tags={promptTags} taggable={taggable}
          placeholder={isGenjutsu ? config.mode.placeholder : supportsVideoReferences ? 'Describe the video. Type @ to add an image or video reference…' : 'Describe the video. Type @ to add an image reference…'}
          emptyHint={supportsVideoReferences ? 'Connect an image or video reference to tag it.' : 'Connect an image reference to tag it.'}
          onChange={({ prompt, tags }) => updateData({ prompt, promptTags: tags })} />
      )}
      <ModelSelect options={REFERENCE_VIDEO_OPTIONS} value={data.model} onChange={changeModel} />
      {config.id === 'seedance-2-5' && <SeedanceDraftToggle enabled={draftMode} disabled={isGenerating}
        onChange={draftMode => updateData({ draftMode })} />}
      {!isGenjutsu && config.audioParam && (
        <div className={glassStyles.rowBetween}>
          <span className={glassStyles.microLabel}>Generate Audio</span>
          <button aria-label="Generate audio" aria-pressed={data.generateAudio ?? true}
            onClick={() => updateData({ generateAudio: !(data.generateAudio ?? true) })}
            className={cn(glassStyles.glassSurface, glassStyles.switch, (data.generateAudio ?? true) && glassStyles.switchOn, 'nodrag')}>
            <span className={cn(glassStyles.glassContent, glassStyles.switchKnob)} />
          </button>
        </div>
      )}
      {config.id === 'happy-wan-prime' && <VideoHdrToggle enabled={hdr} available={hdrAvailable}
        disabled={isGenerating} onChange={hdr => updateData({ hdr })} />}
      {isGenjutsu ? (
        <>
          <div className={glassStyles.grid2}>
            <NodeSelect label="Genjutsu mode" options={GENJUTSU_MODES.map(mode => mode.name)} value={config.mode.name}
              onChange={name => updateData({ genjutsuMode: GENJUTSU_MODES.find(mode => mode.name === name)?.id })} />
            <NodeSelect label="Resolution" options={config.resolutions} value={resolution}
              onChange={value => updateData({ videoResolution: value as ReferenceVideoNodeData['videoResolution'] })} />
          </div>
          {presetOnly && !gcsOnly && <HiggsfieldPresetSelect label="Restyle preset" presets={higgsfield.presets}
            value={data.genjutsuPreset} onChange={genjutsuPreset => updateData({ genjutsuPreset })}
            noneLabel={higgsfield.loading ? 'Loading styles…' : 'Choose a style'} />}
        </>
      ) : <div className={glassStyles.grid3}>
        <NodeSelect label="Aspect ratio" options={config.aspectRatios.map(value => ['auto', 'adaptive'].includes(value) ? 'Auto' : value)}
          value={['auto', 'adaptive'].includes(aspectRatio) ? 'Auto' : aspectRatio}
          onChange={value => updateData({ aspectRatio: value === 'Auto' ? config.defaultAspectRatio : value })}
          leadingIcon={<AspectRatioGlyph ratio={aspectRatio} />} optionIcon={value => <AspectRatioGlyph ratio={value} />} />
        <NodeSelect label="Seconds to generate" options={durationOptions.map(value => value === 'auto' ? 'Auto' : `${value}s`)}
          value={duration === 'auto' ? 'Auto' : `${duration}s`} leadingIcon={<Clock3 size={10} />}
          locked={durationOptions.length === 1}
          onChange={value => updateData({ referenceDuration: value === 'Auto' ? 'auto' : Number.parseInt(value, 10) })} />
        <NodeSelect label="Resolution" options={draftMode ? ['480p'] : config.resolutions} value={resolution} locked={draftMode}
          onChange={value => updateData({ videoResolution: value as ReferenceVideoNodeData['videoResolution'], hdr: value === '4k' && hdr })} />
      </div>}
      <p className={cn(glassStyles.microLabel, 'nodrag')} style={{ textTransform: 'none' }}>
        {isGenjutsu ? config.mode.hint : supportsVideoReferences ? 'Type @ to choose a connected image or video. References are included automatically.'
          : `Type @ to choose a connected image. ${config.referenceHint}`}
      </p>

      {(['image', 'video'] as const).map(kind => {
        if (kind === 'video' && !showVideoReferences) return null;
        const items = kind === 'image' ? references.images : references.videos;
        const limit = kind === 'image' ? config.maxImages : config.maxVideos;
        const referenceLabel = (index: number) => `@${taggable.find(input => input.edgeId === items[index].edgeId)?.label ?? `${kind}${index + 1}`}`;
        return (
          <div key={kind} className={glassStyles.referenceSection}>
            <div ref={kind === 'image' ? imageRef : videoRef}
              className={cn(glassStyles.glassSurface, glassStyles.connector, items.length
                ? kind === 'video' ? glassStyles.connectorActiveVideo : glassStyles.connectorActive : glassStyles.connectorInactive)}>
              <span className={glassStyles.glassContent}>{isGenjutsu && kind === 'video' ? 'Source video' : kind === 'image' ? 'Image References' : 'Video References'} ({items.length}/{limit})</span>
            </div>
            {items.length === 0 && !isGenjutsu && <p className={glassStyles.microLabel}>Connect {kind} outputs to the port.</p>}
            {items.map((item, index) => (
              <ReferenceInputRow key={item.edgeId} nodeId={id} edgeId={item.edgeId} kind={kind}
                canReorder={items.length > 1} label={`${referenceLabel(index)}${!item.url ? ' · Waiting for media' : ''}`}>
                {item.url && (kind === 'image'
                  ? <CanvasImage src={item.url} alt={`Image ${index + 1}`} draggable={false} style={{ width: '100%', height: '100%', objectFit: 'cover' }} />
                  : <CanvasVideo src={item.url} muted draggable={false} style={{ width: '100%', height: '100%', objectFit: 'cover' }} />)}
              </ReferenceInputRow>
            ))}
            {kind === 'video' && <p className={cn(glassStyles.microLabel, 'nodrag')} style={{ textTransform: 'none' }}>{config.videoHint}</p>}
          </div>
        );
      })}

      {videoHistory.length > 1 && (
        <div className={glassStyles.historyNav}>
          <button aria-label="Previous version" onClick={() => navigateHistory(historyIndex - 1)} disabled={historyIndex === 0} className="nodrag disabled:opacity-30"><ChevronLeft size={13} /></button>
          <span className={glassStyles.microLabel}>VERSION {historyIndex + 1}</span>
          <button aria-label="Next version" onClick={() => navigateHistory(historyIndex + 1)} disabled={historyIndex >= videoHistory.length - 1} className="nodrag disabled:opacity-30"><ChevronRight size={13} /></button>
        </div>
      )}
      {hasFailure && (
        <div className={glassStyles.mediaFrame} style={{ aspectRatio: videoAspect }}>
          <GenerationFailureOverlay message={data.errorMessage} requestId={data.errorRequestId} />
        </div>
      )}
      <GenerationPreview pending={isGenerating || data.status === 'processing'} failed={hasFailure}
        resultSrc={displayVideoUrl} kind="video" aspectRatio={videoAspect}>
        {displayVideoUrl && <div className={glassStyles.mediaFrame}><CanvasVideo src={displayVideoUrl} preview className="w-full block nodrag" style={{ aspectRatio: videoAspect }} /></div>}
      </GenerationPreview>
      <TypedHandle type="source" position={Position.Right} id="video" portType="video"
        connected={edges.some(edge => edge.source === id && edge.sourceHandle === 'video')} />
    </NodeWrapper>
  );
}
