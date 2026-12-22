'use client';

import { currentImageModel, getGptImage26Size } from '@/lib/gptImage26';
import { GenerationPreview } from './GenerationPreview';
import { useGenerationHistoryPrompt } from '@/lib/useGenerationHistoryPrompt';

import { Handle, Position, useUpdateNodeInternals, type NodeProps } from '@xyflow/react';
import { Aperture, Download, ChevronLeft, ChevronRight, RefreshCw, Pencil, Star } from 'lucide-react';
import { SendToFigmaButton } from './SendToFigmaButton';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import Image from 'next/image';
import { downloadGeneratedImages as downloadAllFromUrls, downloadGeneratedImage as downloadFromUrl } from '@/lib/utils/imageDownload';
import { imageOutputFormats, imageFormatLabel, imageFormatFromLabel, normalizeImageFormat, NANO_BANANA_SVG_ENDPOINT } from '@/lib/imageOutputFormats';
import { CanvasImage } from '@/components/canvas/CanvasMedia';
import { useCanvasReadOnly } from '@/components/canvas/CanvasGenerationPreview';
import { NodeWrapper } from './NodeWrapper';
import { GenerationFailureOverlay, RegenerateGate } from './GenerationFailure';
import { imageReferencePortCount } from '../imageReferenceInputs';
import { getImageOutputIndex } from '../mediaOutputs';
import { ReferenceInputRow } from './ReferenceInputRow';
import { DisconnectInputButton } from './DisconnectInputButton';
import { acknowledgeImageFailure, preserveImageBatch } from '@/lib/imageGenerationResults';
import { TypedHandle, PORT_COLORS } from './TypedHandle';
import type { ImageGenNodeData } from '@/types';
import {
  IMAGE_MODELS,
  FAL_MODELS,
  getGenerationEndpoint,
  getImageReferenceLimit,
  getPromptReferenceStyle,
  supportsMultipleImageReferences,
  usesStyleReferences,
} from '@/lib/api/models';
import { ModelSelect } from './ModelSelect';
import { NodeSelect } from './NodeSelect';
import { HiggsfieldCredits } from './HiggsfieldCredits';
import { HiggsfieldPresetSelect } from './HiggsfieldPresetSelect';
import { useHiggsfieldOptions } from '@/lib/useHiggsfieldOptions';
import { getSoulSelection } from '@/lib/higgsfield/soulSelection';
import { PromptEditor } from './PromptEditor';
import { compilePromptForModel, findBrokenTags, getTaggableInputs, syncTagsWithText } from '@/lib/promptTags';
import { ASPECT_RATIOS } from '@/lib/utils/constants';
import { useFlowStore } from '@/lib/stores/flowStore';
import { generationJobId, useGenerationStore } from '@/lib/stores/generationStore';
import { startTrackedImageGeneration } from '@/lib/generationTracker';
import { cn } from '@/lib/utils/cn';
import glassStyles from './ImageGenerationGlass.module.css';
import { AspectRatioGlyph } from './AspectRatioGlyph';
import FalCostEstimate from './FalCostEstimate';
import { EDITED_IMAGE_COLOR, hasImageEdits, resolveEditedImageUrl } from '@/lib/imageEdits';
import { ImageEditorEntry } from '../image-editor/ImageEditorEntry';

const REF_ROW_HEIGHT = 29;
const ROW_GAP = 10;
const GLASS_PERFORMANCE_NODE_THRESHOLD = 20;

export function ImageGenNode({ data, selected, id }: NodeProps & { data: ImageGenNodeData }) {
  const readOnly = useCanvasReadOnly();
  const currentFlow = useFlowStore((state) => state.currentFlow);
  const usePerformanceGlass = useFlowStore(
    (state) => state.nodes.length > GLASS_PERFORMANCE_NODE_THRESHOLD
  );
  const activeJobId = currentFlow ? generationJobId(currentFlow.id, id) : '';
  const isGenerating = useGenerationStore((state) => !!state.jobs[activeJobId]);
  const [isDownloading, setIsDownloading] = useState(false);
  const [downloadingImageIndex, setDownloadingImageIndex] = useState<number | null>(null);
  const [editingOriginal, setEditingOriginal] = useState<string>();
  const storeEdges = useFlowStore((state) => state.edges);
  const promptEdge = storeEdges.find(edge => edge.target === id && edge.targetHandle === 'prompt');
  const singleReferenceEdge = storeEdges.find(edge => edge.target === id && edge.targetHandle === 'reference_image');
  const hasLegacyOutput = storeEdges.some((edge) => edge.source === id && edge.sourceHandle === 'image');
  const updateNodeInternals = useUpdateNodeInternals();
  const previewListRef = useRef<HTMLDivElement>(null);
  const [outputTops, setOutputTops] = useState<number[]>([]);
  const genHistory = data.generationHistory ?? [];
  const [histIdx, setHistIdx] = useState(() => {
    const savedIndex = genHistory.findLastIndex((batch) => batch.length === data.generatedImages?.length
      && batch.every((url, index) => url === data.generatedImages?.[index]));
    return savedIndex >= 0 ? savedIndex : Math.max(0, genHistory.length - 1);
  });
  const [historyLength, setHistoryLength] = useState(genHistory.length);
  if (historyLength !== genHistory.length) {
    setHistoryLength(genHistory.length);
    if (genHistory.length > historyLength) setHistIdx(genHistory.length - 1);
  }
  const promptSectionRef = useRef<HTMLDivElement>(null);
  const rowsListRef = useRef<HTMLDivElement>(null);
  const [promptHandleTop, setPromptHandleTop] = useState(50);
  const [rowsStartTop, setRowsStartTop] = useState(220);

  const [localPrompt, setLocalPrompt] = useState(() => data.prompt ?? '');
  const { restoreVersion, restoringPrompt, promptHistoryError } = useGenerationHistoryPrompt(id, setLocalPrompt);
  const isFocused = useRef(false);
  const taggableInputs = getTaggableInputs(id, storeEdges, data.inputImageUrls);
  const promptTags = syncTagsWithText(data.prompt ?? '', data.promptTags ?? [], taggableInputs);
  const promptTagCount = promptTags.length;
  const lastTagCount = useRef(promptTagCount);
  useEffect(() => {
    // External prompt changes are ignored while typing, except tag edits.
    const tagsChanged = lastTagCount.current !== promptTagCount;
    lastTagCount.current = promptTagCount;
    if (!isFocused.current || tagsChanged) setLocalPrompt(data.prompt ?? '');
  }, [data.prompt, promptTagCount]);
  const [tagError, setTagError] = useState<string | null>(null);

  const selectedModel = currentImageModel(data.model);
  const isGptImage26 = selectedModel === 'gpt-image-2-6';
  const isNanoBanana3 = selectedModel === 'nano-banana-3';
  const formatOptions = imageOutputFormats(selectedModel);
  const hasFormatOptions = formatOptions.length > 1;
  const isSoul = selectedModel === 'higgsfield-soul-2';
  const gcsOnly = currentFlow?.is_gcs_only ?? false;
  const higgsfield = useHiggsfieldOptions(isSoul && !readOnly && !gcsOnly);
  const outputFormat = normalizeImageFormat(selectedModel, data.outputFormat);
  const isGif = isGptImage26 && outputFormat === 'gif';
  const modelConfig = IMAGE_MODELS.find((m) => m.id === selectedModel);
  const aspectOptions = modelConfig?.supportedAspectRatios.length
    ? modelConfig.supportedAspectRatios
    : ASPECT_RATIOS.map((ratio) => ratio.value);
  const resolutionOptions = modelConfig?.supportedResolutions.length
    ? modelConfig.supportedResolutions
    : ['1K'];
  const selectedAspectRatio = aspectOptions.includes(data.aspectRatio)
    ? data.aspectRatio
    : aspectOptions[0];
  const selectedResolution = resolutionOptions.includes(data.resolution)
    ? data.resolution
    : resolutionOptions[0];
  const gifSize = isGif ? getGptImage26Size(selectedAspectRatio, selectedResolution, 'gif') : null;
  const gifResolution = gifSize ? `${gifSize.width} × ${gifSize.height}` : '512 × 512';
  const falConfig = FAL_MODELS[selectedModel as keyof typeof FAL_MODELS];
  const isMultiImageModel = supportsMultipleImageReferences(selectedModel);
  const usesStyleReference = usesStyleReferences(selectedModel);
  const maxReferenceImages = getImageReferenceLimit(selectedModel);
  const portCount = isMultiImageModel
    ? imageReferencePortCount(id, storeEdges, maxReferenceImages)
    : 0;
  const connectedReferenceHandles = new Set(
    storeEdges
      .filter((edge) => edge.target === id && edge.targetHandle?.startsWith('ref_'))
      .map((edge) => edge.targetHandle)
  );
  const connectedCount = connectedReferenceHandles.size;
  const hasPendingInputs = taggableInputs.some(input => !input.url);

  const hasEditVariant = isSoul || (!!falConfig && 'editEndpoint' in falConfig);
  const connectedImageCount = taggableInputs.length;
  const hasImageInput = connectedImageCount > 0;
  const showCharacterPicker = isSoul && !readOnly && !gcsOnly && !hasImageInput && higgsfield.connected;
  const { styles: soulStyles, characters: soulCharacters, styleId, characterId, missing } =
    getSoulSelection(isSoul && !gcsOnly && !hasImageInput, higgsfield, data);
  const soulUnavailable = isSoul && (gcsOnly || !higgsfield.connected || higgsfield.loading || !!higgsfield.error || !!missing || !data.prompt?.trim());
  const isEditMode = hasEditVariant && hasImageInput;
  const requestedImageCount = Math.min(4, Math.max(1, Math.round(data.numImages)));
  const pricingEndpoint = isNanoBanana3 && outputFormat === 'svg' ? NANO_BANANA_SVG_ENDPOINT : falConfig
    ? isEditMode && 'editEndpoint' in falConfig
      ? falConfig.editEndpoint
      : hasImageInput && 'styleReferenceEndpoint' in falConfig
        ? falConfig.styleReferenceEndpoint
        : falConfig.endpoint
    : null;

  useLayoutEffect(() => {
    if (!promptSectionRef.current) return;
    const el = promptSectionRef.current;
    setPromptHandleTop(el.offsetTop + el.offsetHeight / 2);
  }, [data.promptConnected, localPrompt]);

  useLayoutEffect(() => {
    if (!isMultiImageModel || !rowsListRef.current) return;
    setRowsStartTop(rowsListRef.current.offsetTop);
  }, [isMultiImageModel, portCount, data.generatedImages?.length, data.status, hasFormatOptions, isGif, outputFormat, soulStyles.length, soulCharacters.length, showCharacterPicker, tagError]);

  function updateData(updates: Partial<ImageGenNodeData>) {
    document.dispatchEvent(new CustomEvent('node:update', {
      detail: { nodeId: id, data: updates },
    }));
  }

  function navigateHistory(idx: number) {
    setHistIdx(idx);
    restoreVersion(idx);
  }

  function handleModelChange(newModel: string) {
    const newModelConfig = IMAGE_MODELS.find((model) => model.id === newModel);
    const newLimit = getImageReferenceLimit(newModel);
    if (newModel === 'muse-image-2-0' && taggableInputs.some(input => input.portIndex >= newLimit)) {
      setTagError(`Muse Image 2.0 accepts up to ${newLimit} references. Disconnect the extra inputs before switching.`);
      return;
    }
    if (newModel === 'higgsfield-soul-2' && taggableInputs.some(input => input.portIndex > 0)) {
      setTagError('Soul 2 accepts one reference. Keep only the first image input before switching.');
      return;
    }
    setTagError(null);
    const nextAspectRatio = newModelConfig?.supportedAspectRatios.includes(data.aspectRatio)
      ? data.aspectRatio
      : newModelConfig?.supportedAspectRatios[0] ?? data.aspectRatio;
    const nextResolution = newModelConfig?.supportedResolutions.includes(data.resolution)
      ? data.resolution
      : newModelConfig?.supportedResolutions[0] ?? data.resolution;
    const modelUpdates = {
      model: newModel,
      outputFormat: normalizeImageFormat(newModel, data.outputFormat),
      aspectRatio: nextAspectRatio,
      resolution: nextResolution,
    };
    const nowMulti = supportsMultipleImageReferences(newModel);
    const freshEdges = useFlowStore.getState().edges;
    const keptEdges = freshEdges.filter((edge) => {
      if (edge.target !== id) return true;
      if (edge.targetHandle === 'reference_image') return !nowMulti;
      if (!edge.targetHandle?.startsWith('ref_')) return true;
      const index = Number(edge.targetHandle.slice(4));
      return nowMulti && Number.isInteger(index) && index < newLimit;
    });
    if (keptEdges.length !== freshEdges.length) {
      useFlowStore.getState().setEdges(keptEdges);
    }

    if (!nowMulti || isMultiImageModel !== nowMulti) {
      updateData({ ...modelUpdates, inputImageUrls: [], imagePortCount: nowMulti ? 1 : 0 });
      return;
    }

    const urls = (data.inputImageUrls ?? []).slice(0, newLimit);
    const occupiedIndexes = keptEdges
      .filter((edge) => edge.target === id && edge.targetHandle?.startsWith('ref_'))
      .map((edge) => Number(edge.targetHandle?.slice(4)))
      .filter(Number.isInteger);
    const highestOccupied = occupiedIndexes.length > 0 ? Math.max(...occupiedIndexes) : -1;
    const nextPortCount = Math.min(
      Math.max(highestOccupied + 2, urls.filter(Boolean).length + 1, 1),
      newLimit
    );
    updateData({ ...modelUpdates, inputImageUrls: urls, imagePortCount: nextPortCount });
  }

  function handleGenerate() {
    if (isGenerating || restoringPrompt || !currentFlow || soulUnavailable) return;

    if (hasPendingInputs) {
      setTagError('A connected image is still uploading or has no media. Wait for it before generating.');
      return;
    }
    const broken = findBrokenTags(id, promptTags, useFlowStore.getState().edges, data.inputImageUrls);
    if (broken.length > 0) {
      const labels = broken.map((t) => `@${t.label}`).join(', ');
      setTagError(
        broken.length === 1
          ? `${labels} has no image yet. Connect an image to that input or remove the tag.`
          : `${labels} have no images yet. Connect images to those inputs or remove the tags.`,
      );
      return;
    }
    setTagError(null);

    const slotCount = requestedImageCount;
    const endpoint = getGenerationEndpoint(selectedModel);
    const inputImageUrls = (data.inputImageUrls ?? []).filter(Boolean);
    if (modelConfig?.provider !== 'google') {
      useFlowStore.getState().consumeGcsOnlyEligibility();
    }

    // Rewrite "@imageN" chips into this model's vocabulary. Positions follow
    // the compacted list above, so the text and the images sent always agree.
    const { prompt: compiledPrompt } = compilePromptForModel(
      data.prompt ?? '',
      promptTags,
      data.inputImageUrls,
      getPromptReferenceStyle(selectedModel),
    );

    const payload = {
      model: selectedModel,
      ...(hasFormatOptions ? { outputFormat } : {}),
      ...(styleId && !inputImageUrls.length ? { higgsfieldStyleId: styleId } : {}),
      ...(characterId && !inputImageUrls.length ? { higgsfieldSoulId: characterId } : {}),
      prompt: compiledPrompt,
      aspectRatio: selectedAspectRatio,
      resolution: selectedResolution,
      referenceImageUrls: inputImageUrls,
      sourceType: 'canvas',
      sourceId: useFlowStore.getState().currentFlow?.id,
      nodeId: id,
      numImages: 1,
    };
    void startTrackedImageGeneration({
      flowId: currentFlow.id,
      flowTitle: currentFlow.title,
      nodeId: id,
      data: { ...data, promptTags },
      endpoint,
      payload,
      slotCount,
    });
  }

  const displayImages = data.generatedImages ?? genHistory[histIdx] ?? [];

  async function handleDownload() {
    if (isDownloading || downloadableImages.length === 0) return;
    setIsDownloading(true);
    try {
      await downloadAllFromUrls(downloadableImages, `image-generation-v${displayVersion}`);
    } catch (error) {
      console.error('[ImageGenNode] Batch download failed', error);
      window.alert('Could not download this image batch. Please try again.');
    } finally {
      setIsDownloading(false);
    }
  }

  async function handleImageDownload(url: string, imageIndex: number) {
    if (downloadingImageIndex !== null) return;
    setDownloadingImageIndex(imageIndex);
    try {
      await downloadFromUrl(url, `image-generation-v${displayVersion}-${imageIndex + 1}`);
    } finally {
      setDownloadingImageIndex(null);
    }
  }

  /** Clears the failure so the Generate button unlocks for the edited inputs. */
  function acknowledgeFailure() {
    if (isGenerating || data.pendingRequests?.length) return;
    const updates = acknowledgeImageFailure(data);
    updateData(updates);
    setHistIdx(Math.max(0, (updates.generationHistory?.length ?? 1) - 1));
    if (updates.generatedImages?.[0]) {
      document.dispatchEvent(new CustomEvent('node:image-propagate', {
        detail: { sourceNodeId: id, imageUrl: updates.generatedImages[0] },
      }));
    }
  }

  const sliderPct = ((data.numImages - 1) / 3) * 100;
  const hasPendingRequests = !!data.pendingRequests?.length;
  const generationSlots = data.generationSlots ?? [];
  const isShowingActiveGeneration = generationSlots.length > 0
    && (isGenerating || data.status === 'processing' || data.status === 'error' || hasPendingRequests);
  const hasActiveSlotRequests = isGenerating || data.status === 'processing' || hasPendingRequests;
  const originalPreviewSlots: Array<string | null> = isShowingActiveGeneration
    ? generationSlots
    : displayImages;
  // Keep generation batches immutable. Every use of a result (preview, download,
  // Figma, and connected outputs) resolves its own edit history by original URL.
  const previewSlots = originalPreviewSlots.map(url => url ? resolveEditedImageUrl(data.imageEdits, url) : null);
  const downloadableImages = previewSlots.filter((url): url is string => !!url);
  const hasFailure = data.status === 'error';
  const originalBatchImages = originalPreviewSlots.filter((url): url is string => !!url);
  const batchAlreadySaved = hasFailure && originalBatchImages.length > 0
    && preserveImageBatch(genHistory, originalBatchImages) === genHistory;
  const displayVersion = isShowingActiveGeneration ? genHistory.length + (batchAlreadySaved ? 0 : 1) : histIdx + 1;
  const previewAspectRatio = data.aspectRatio.replace(':', ' / ');

  // Keep connected slots mounted when switching to a version with fewer images.
  // They resolve to no image until that slot exists again.
  const connectedOutputIndexes = storeEdges
    .filter((edge) => edge.source === id)
    .map((edge) => getImageOutputIndex(edge.sourceHandle))
    .filter((index): index is number => index !== null);
  const outputCount = Math.max(previewSlots.length, 1, ...connectedOutputIndexes.map((index) => index + 1));

  useLayoutEffect(() => {
    const list = previewListRef.current;
    if (!list) {
      setOutputTops((previous) => previous.length ? [] : previous);
      return;
    }
    const measure = () => {
      // Preview rows and the handles share nodeContent as their offset parent.
      const tops = Array.from(list.children, (child) => {
        const row = child as HTMLElement;
        return Math.round(row.offsetTop + row.offsetHeight / 2);
      });
      setOutputTops((previous) => previous.length === tops.length && previous.every((top, i) => top === tops[i])
        ? previous : tops);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(list.parentElement!);
    observer.observe(list);
    return () => observer.disconnect();
  }, [previewSlots.length]);

  useLayoutEffect(() => {
    updateNodeInternals(id);
  }, [id, outputCount, outputTops, hasLegacyOutput, updateNodeInternals, hasFormatOptions, isGif, outputFormat, soulStyles.length, soulCharacters.length, showCharacterPicker, rowsStartTop]);

  const footer = (
    <div className={glassStyles.footerStack}>
      {(restoringPrompt || promptHistoryError) && <p className={glassStyles.microLabel} role="status">{restoringPrompt ? 'Restoring prompt…' : promptHistoryError}</p>}
      {hasPendingInputs && <p className={glassStyles.microLabel}>Waiting for connected image uploads</p>}
      {isSoul && !readOnly && <HiggsfieldCredits options={higgsfield} gcsOnly={gcsOnly}
        missingSelection={missing && { label: missing.label, clear: () => updateData(missing.reset) }} />}
      <button
        onClick={handleGenerate}
        disabled={isGenerating || restoringPrompt || hasFailure || hasPendingInputs || soulUnavailable || (data.status === 'processing' && hasPendingRequests)}
        title={hasFailure ? 'Change the prompt or inputs, then confirm below to regenerate' : undefined}
        className={cn(
          glassStyles.glassSurface,
          glassStyles.button,
          glassStyles.generateButton,
          'transition-opacity disabled:opacity-40 nodrag',
        )}
      >
        <span className={cn(glassStyles.glassContent, glassStyles.buttonContent)}>
          <Image src="/node-icons/icon-generate.svg" alt="" width={11} height={11} aria-hidden />
          {isGenerating ? 'Generating…' : 'Generate'}
          <FalCostEstimate description={['nano-banana-3', 'nano-banana-2-1'].includes(selectedModel)
            ? 'Estimated USD cost based on output resolution and approximate prompt/reference image tokens. Excludes variable output text, thinking, and search costs; actual cost may be higher.'
            : undefined} input={pricingEndpoint ? {
            endpoint: pricingEndpoint,
            prompt: data.prompt ?? '',
            aspectRatio: selectedAspectRatio,
            resolution: selectedResolution,
            outputCount: requestedImageCount,
            referenceImageCount: connectedImageCount,
          } : null} />
        </span>
      </button>
      {hasFailure && <RegenerateGate onChangesApplied={acknowledgeFailure} disabled={isGenerating || hasPendingRequests} />}
      {downloadableImages.length > 0 && (
        <div key={downloadableImages[0]} className={glassStyles.footerSecondary}>
          <button
            onClick={handleDownload}
            disabled={isDownloading}
            className={cn(
              glassStyles.glassSurface,
              glassStyles.button,
              glassStyles.downloadButton,
              glassStyles.footerAction,
              'nodrag transition-opacity hover:opacity-80 active:opacity-60 disabled:opacity-50',
            )}
            aria-label={downloadableImages.length > 1 ? `Download all ${downloadableImages.length} images` : 'Download image'}
          >
            <span className={cn(glassStyles.glassContent, glassStyles.buttonContent)}>
              {isDownloading
                ? <RefreshCw size={12} className="animate-spin" />
                : <Download size={12} aria-hidden />}
              {isDownloading
                ? 'Downloading…'
                : downloadableImages.length > 1
                  ? `Download all (${downloadableImages.length})`
                  : 'Download'}
            </span>
          </button>
          <SendToFigmaButton
            imageUrl={downloadableImages[0]}
            style={{ flex: '1 1 0', minWidth: 0 }}
            appearance="imageGenerationGlass"
          />
        </div>
      )}
    </div>
  );

  return (
    <NodeWrapper
      title="Image Generation"
      icon={<Aperture size={14} />}
      status={data.status}
      errorMessage={data.errorMessage}
      selected={selected}
      minWidth={300}
      accentColor={PORT_COLORS.image}
      titlePosition="outside"
      footer={footer}
      appearance="imageGenerationGlass"
      glassPerformanceMode={usePerformanceGlass}
    >
      {/* ── Handles ─────────────────────────────────────────── */}
      <TypedHandle
        type="target"
        position={Position.Left}
        id="prompt"
        portType="text"
        offset={`${promptHandleTop}px`}
        connected={!!data.promptConnected}
        appearance="imageGenerationGlass"
      />

      {!isMultiImageModel && (
        <TypedHandle
          type="target"
          position={Position.Left}
          id="reference_image"
          portType="image"
          offset="55%"
          connected={!!(data.inputImageUrls?.[0])}
          appearance="imageGenerationGlass"
        />
      )}

      {isMultiImageModel && Array.from({ length: portCount }, (_, i) => (
        <TypedHandle
          key={`ref_${i}`}
          type="target"
          position={Position.Left}
          id={`ref_${i}`}
          portType="image"
          offset={`${rowsStartTop + REF_ROW_HEIGHT / 2 + i * (REF_ROW_HEIGHT + ROW_GAP)}px`}
          connected={connectedReferenceHandles.has(`ref_${i}`) || !!(data.inputImageUrls?.[i])}
          appearance="imageGenerationGlass"
        />
      ))}

      {/* ── Inline prompt ────────────────────────────────────── */}
      {data.promptConnected && !data.promptHistorySource ? (
        <div
          ref={promptSectionRef}
          className={cn(
            glassStyles.glassSurface,
            glassStyles.promptSection,
            glassStyles.promptSurface,
            glassStyles.connectedTextPrompt,
          )}
        >
          <div
            className={cn(
              glassStyles.glassContent,
              glassStyles.connectedPrompt,
            )}
          >
            Prompt connected
            {promptEdge && <DisconnectInputButton edgeId={promptEdge.id} label="prompt" style={{ height: 20 }} />}
          </div>
        </div>
      ) : (
        <PromptEditor
          containerRef={promptSectionRef}
          value={localPrompt}
          tags={promptTags}
          taggable={taggableInputs}
          placeholder="Write your prompt here. Type @ to reference specific image inputs..."
          onFocusChange={(focused) => { isFocused.current = focused; }}
          onChange={({ prompt, tags }) => {
            setLocalPrompt(prompt);
            setTagError(null);
            updateData(tags === promptTags ? { prompt } : { prompt, promptTags: tags });
          }}
        />
      )}
      {tagError && (
        <p
          className="text-[10px] leading-snug px-1 nodrag"
          style={{ color: 'var(--color-error)' }}
        >
          {tagError}
        </p>
      )}

      {/* ── Model selector ───────────────────────────────────── */}
      <ModelSelect
        options={IMAGE_MODELS}
        value={selectedModel}
        onChange={handleModelChange}
        appearance="imageGenerationGlass"
      />

      {/* ── Image-to-image / Text-to-image badge ─────────────── */}
      {(hasEditVariant || usesStyleReference) && (
        <div className={glassStyles.modePillRow}>
          <span
            className={cn(
              glassStyles.glassSurface,
              glassStyles.modePill,
              isEditMode ? glassStyles.modePillImage : glassStyles.modePillText,
            )}
          >
            <span className={glassStyles.glassContent}>
              ● {isEditMode ? 'Image-to-image' : 'Text-to-image'}
            </span>
          </span>
          {usesStyleReference && (
            <span className={cn(glassStyles.glassSurface, glassStyles.modePill, glassStyles.modePillStyle)}>
              <span className={glassStyles.glassContent}>● Style-reference</span>
            </span>
          )}
        </div>
      )}

      {/* ── Aspect ratio + resolution ─────────────────────────── */}
      <div className={glassStyles.selectRow}>
        <NodeSelect
          label="Aspect ratio"
          options={aspectOptions}
          value={selectedAspectRatio}
          onChange={(v) => updateData({ aspectRatio: v })}
          leadingIcon={<AspectRatioGlyph ratio={selectedAspectRatio} />}
          optionIcon={(ratio) => <AspectRatioGlyph ratio={ratio} />}
          appearance="imageGenerationGlass"
        />
        <NodeSelect
          label="Resolution"
          options={isGif ? [gifResolution] : resolutionOptions}
          value={isGif ? gifResolution : selectedResolution}
          onChange={(v) => updateData({ resolution: v })}
          leadingIcon={<Image src="/node-icons/icon-resolution.svg" alt="" width={10} height={10} aria-hidden />}
          optionIcon={() => <Image src="/node-icons/icon-resolution.svg" alt="" width={10} height={10} aria-hidden />}
          appearance="imageGenerationGlass"
          locked={isGif || resolutionOptions.length === 1}
        />
      </div>

      {soulStyles.length > 0 && (
        <div className={glassStyles.sliderSection}>
          <label className={glassStyles.microLabel}>Soul style</label>
          <HiggsfieldPresetSelect presets={soulStyles} label="Soul style" noneLabel="No style preset"
            value={styleId} onChange={higgsfieldStyleId => updateData({ higgsfieldStyleId })} />
        </div>
      )}
      {showCharacterPicker && (
        <div className={glassStyles.sliderSection}>
          <label className={glassStyles.microLabel}>Soul character</label>
          <HiggsfieldPresetSelect kind="character" presets={soulCharacters} label="Soul character" noneLabel="No character"
            onCreate={() => document.dispatchEvent(new CustomEvent('node:add-create-character', { detail: { targetNodeId: id } }))}
            value={characterId} onChange={higgsfieldSoulId => updateData({ higgsfieldSoulId })} />
        </div>
      )}

      {hasFormatOptions && (
        <div className={glassStyles.sliderSection}>
          <label className={glassStyles.microLabel}>Output format</label>
          <NodeSelect
            label="Output format"
            options={formatOptions.map(imageFormatLabel)}
            value={imageFormatLabel(outputFormat)}
            onChange={(value) => updateData({ outputFormat: imageFormatFromLabel(value) })}
            appearance="imageGenerationGlass"
          />
          {isGif && <p className={glassStyles.microLabel}>9 frames · 200 ms per frame · 1.8 seconds</p>}
          {outputFormat === 'svg' && <p className={glassStyles.microLabel}>Editable SVG download · PNG preview for image connections</p>}
        </div>
      )}

      {/* ── Images to generate slider ─────────────────────────── */}
      <div className={glassStyles.sliderSection}>
        <label className={glassStyles.microLabel}>
          Images to generate: {data.numImages}
        </label>
        {/* Custom slider: track + ticks + thumb, native input on top for interaction */}
        <div className="relative nodrag" style={{ height: 24 }}>
          {/* Track */}
          <div
            style={{
              position: 'absolute',
              left: 0, right: 0,
              top: '50%',
              height: 4,
              transform: 'translateY(-50%)',
              borderRadius: 2,
              background: `linear-gradient(to right, #b36af7 ${sliderPct}%, #4a4a4a ${sliderPct}%)`,
            }}
          >
            {/* Tick marks at each step value */}
            {[0, 1, 2, 3].map((i) => {
              const tickPct = (i / 3) * 100;
              const isThumb = i === data.numImages - 1;
              return (
                <div
                  key={i}
                  style={{
                    position: 'absolute',
                    width: 10,
                    height: 10,
                    borderRadius: '50%',
                    background: i < data.numImages ? '#b36af7' : '#4a4a4a',
                    top: '50%',
                    left: `${tickPct}%`,
                    transform: 'translate(-50%, -50%)',
                    opacity: isThumb ? 0 : 1,
                  }}
                />
              );
            })}
          </div>
          {/* Thumb */}
          <div
            style={{
              position: 'absolute',
              width: 18,
              height: 18,
              borderRadius: '50%',
              background: '#b36af7',
              top: '50%',
              left: `${sliderPct}%`,
              transform: 'translate(-50%, -50%)',
              pointerEvents: 'none',
            }}
          />
          {/* Invisible native input for interaction */}
          <input
            type="range" min={1} max={4} step={1} value={data.numImages}
            onChange={(e) => updateData({ numImages: Number(e.target.value) })}
            className="absolute inset-0 w-full opacity-0 cursor-pointer nodrag"
            style={{ height: '100%', margin: 0 }}
          />
        </div>
      </div>

      {/* ── Reference image rows (multi-image models) ──────────── */}
      {isMultiImageModel && (
        <div className={glassStyles.referenceSection}>
          <label className={glassStyles.microLabel}>
            {usesStyleReference ? 'Style Reference' : maxReferenceImages === 1 ? 'Reference Image' : 'Reference Images'}
            {connectedCount > 0 ? ` ( ${connectedCount} / ${maxReferenceImages} )` : ''}
          </label>
          <div ref={rowsListRef} className={glassStyles.connectorRows}>
            {Array.from({ length: portCount }, (_, i) => {
              const hasImage = !!(data.inputImageUrls?.[i]);
              const isConnected = connectedReferenceHandles.has(`ref_${i}`) || hasImage;
              return (
                <ReferenceInputRow key={i} nodeId={id}
                  edgeId={storeEdges.find(edge => edge.target === id && edge.targetHandle === `ref_${i}`)?.id}
                  connected={isConnected} canReorder={connectedCount > 1} compact
                  label={usesStyleReference ? `Style Reference ${i + 1}` : `@image${i + 1}`}>
                  {hasImage && <CanvasImage src={data.inputImageUrls![i]} alt={`Reference ${i + 1}`} draggable={false}
                    style={{ width: '100%', height: '100%', objectFit: 'cover' }} />}
                </ReferenceInputRow>
              );
            })}
          </div>
        </div>
      )}

      {!isMultiImageModel && singleReferenceEdge && (
        <ReferenceInputRow nodeId={id} edgeId={singleReferenceEdge.id} label="Reference image" canReorder={false} compact>
          {data.inputImageUrls?.[0] && <CanvasImage src={data.inputImageUrls[0]} alt="Reference image" draggable={false}
            style={{ width: '100%', height: '100%', objectFit: 'cover' }} />}
        </ReferenceInputRow>
      )}

      {/* ── Generation history navigation ─────────────────────── */}
      {genHistory.length > 1 && (
        <div className={glassStyles.historyNav}>
          <button
            onClick={() => navigateHistory(Math.max(0, histIdx - 1))}
            disabled={histIdx === 0}
            className="flex items-center p-0.5 rounded transition-opacity disabled:opacity-30 nodrag"
            style={{ color: 'var(--color-white-muted)' }}
          >
            <ChevronLeft size={13} />
          </button>
          <span
            className={glassStyles.microLabel}
            style={{ color: histIdx < genHistory.length - 1 ? 'var(--color-accent)' : undefined }}
          >
            {`VERSION ${histIdx + 1}`}
          </span>
          <button
            onClick={() => navigateHistory(Math.min(genHistory.length - 1, histIdx + 1))}
            disabled={histIdx === genHistory.length - 1}
            className="flex items-center p-0.5 rounded transition-opacity disabled:opacity-30 nodrag"
            style={{ color: 'var(--color-white-muted)' }}
          >
            <ChevronRight size={13} />
          </button>
        </div>
      )}

      {/* A failure before any slot existed still has to show its reason. */}
      {hasFailure && !previewSlots.some((url) => !url) && (
        <div
          className={cn('relative', glassStyles.preview)}
          style={{
            aspectRatio: previewAspectRatio,
            borderRadius: 8,
            border: '1px solid var(--color-error)',
            overflow: 'hidden',
            background: 'var(--color-bg-surface)',
            marginBottom: previewSlots.length > 0 ? 8 : 0,
          }}
        >
          <GenerationFailureOverlay message={data.errorMessage} />
        </div>
      )}

      {/* ── Generated previews ───────────────────────────────── */}
      {previewSlots.length > 0 && (
        <div ref={previewListRef} className={glassStyles.previewList}>
          {previewSlots.map((url, i) => (
            <div
              key={i}
              className="relative"
              style={{
                aspectRatio: previewAspectRatio,
                borderRadius: 8,
                border: `1px solid ${originalPreviewSlots[i] && hasImageEdits(data.imageEdits, originalPreviewSlots[i]!)
                  ? EDITED_IMAGE_COLOR : 'rgba(255,255,255,0.08)'}`,
                overflow: 'hidden',
                background: 'var(--color-bg-surface)',
              }}
            >
              <GenerationPreview
                pending={!url && hasActiveSlotRequests && !data.generationErrors?.[i]}
                failed={!url && (!hasActiveSlotRequests || !!data.generationErrors?.[i])}
                resultSrc={url}
                aspectRatio={previewAspectRatio}
                fill
              >
                {url ? (
                  <>
                    <CanvasImage
                      src={url}
                      preview
                      alt={`Generated ${i + 1}`}
                      className="w-full h-full object-cover nodrag"
                      fill
                    />
                    {hasImageEdits(data.imageEdits, originalPreviewSlots[i]!) && (
                      <span
                        className="absolute top-2 left-2 pointer-events-none"
                        title="Edited image"
                        aria-label="Image has been edited"
                        style={{ color: EDITED_IMAGE_COLOR, zIndex: 2, filter: 'drop-shadow(0 1px 3px rgba(0,0,0,0.5))' }}
                      >
                        <Star size={15} fill="currentColor" strokeWidth={0} aria-hidden />
                      </span>
                    )}
                    {!readOnly && <button
                      type="button"
                      onPointerDown={event => event.stopPropagation()}
                      onMouseDown={event => event.stopPropagation()}
                      onClick={event => { event.stopPropagation(); setEditingOriginal(originalPreviewSlots[i]!); }}
                      className="absolute bottom-2 flex items-center justify-center nodrag nopan transition-opacity hover:opacity-80 active:opacity-60"
                      style={{
                        right: 42, width: 28, height: 28, borderRadius: 6,
                        background: '#fff', color: '#111', pointerEvents: 'auto', zIndex: 2,
                        boxShadow: '0 2px 10px rgba(0,0,0,0.28)',
                      }}
                      title={`Edit image ${i + 1}`}
                      aria-label={`Edit image ${i + 1}`}
                    >
                      <Pencil size={13} aria-hidden style={{ pointerEvents: 'none' }} />
                    </button>}
                    <button
                      type="button"
                      onClick={() => handleImageDownload(url, i)}
                      disabled={downloadingImageIndex !== null}
                      className="absolute bottom-2 right-2 flex items-center justify-center nodrag transition-opacity hover:opacity-80 active:opacity-60 disabled:opacity-50"
                      style={{
                        width: 28,
                        height: 28,
                        borderRadius: 6,
                        background: '#fff',
                        color: '#111',
                        boxShadow: '0 2px 10px rgba(0,0,0,0.28)',
                      }}
                      title={`Download image ${i + 1}`}
                      aria-label={`Download image ${i + 1}`}
                    >
                      {downloadingImageIndex === i
                        ? <RefreshCw size={13} className="animate-spin" />
                        : <Download size={13} />}
                    </button>
                  </>
                ) : hasActiveSlotRequests && !data.generationErrors?.[i] ? null : (
                  <GenerationFailureOverlay
                    message={data.generationErrors?.[i]?.message ?? data.errorMessage}
                    requestId={data.generationErrors?.[i]?.requestId}
                  />
                )}
              </GenerationPreview>
            </div>
          ))}
        </div>
      )}

      {Array.from({ length: outputCount }, (_, index) => {
        const handleId = `image_${index}`;
        if (index >= previewSlots.length && index > 0) {
          return <Handle key={handleId} type="source" position={Position.Right} id={handleId} isConnectable={false}
            style={{ opacity: 0, pointerEvents: 'none', right: -44, width: 36, height: 36,
              top: outputTops.at(-1) ?? '50%', transform: 'translateY(-50%)' }} />;
        }
        const unavailable = previewSlots.length > 0 && !previewSlots[index];
        const top = outputTops[index] ?? 40 + index * 44;
        return (
          <TypedHandle
            key={handleId}
            type="source"
            position={Position.Right}
            id={handleId}
            portType="image"
            offset={previewSlots.length || index > 0 ? `${top}px` : '50%'}
            title={`Image ${index + 1} output`}
            aria-label={`Image ${index + 1} output`}
            connected={storeEdges.some((edge) => edge.source === id && edge.sourceHandle === handleId)}
            disabled={unavailable}
            disabledReason={`Image ${index + 1} is not available in this generation`}
            appearance="imageGenerationGlass"
          />
        );
      })}
      {/* Saved batch connections retain their behavior without exposing another circle. */}
      {hasLegacyOutput && (
        <Handle type="source" position={Position.Right} id="image" isConnectable={false}
          style={{ opacity: 0, pointerEvents: 'none', right: -44, width: 36, height: 36,
            top: outputTops[0] ?? '50%', transform: 'translateY(-50%)' }} />
      )}
      {editingOriginal && !readOnly && (
        <ImageEditorEntry nodeId={id} originalImageUrl={editingOriginal}
          model={modelConfig?.name ?? selectedModel} onClose={() => setEditingOriginal(undefined)} />
      )}
    </NodeWrapper>
  );
}
