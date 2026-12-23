'use client';

import { EditableReferenceThumbnail } from './EditableReferenceThumbnail';
import { budgetFetch as fetch } from '@/lib/budgetClient';

import { useLayoutEffect, useRef, useState } from 'react';
import { Sparkles, Plus, Minus, ImagePlus, Image as ImageIcon, Video, X, AlertTriangle, Loader2, Timer, Maximize } from 'lucide-react';
import { useChatStore } from '@/lib/stores/chatStore';
import type { ChatSettings } from '@/types';
import { FAL_MODELS, IMAGE_MODELS, VIDEO_MODELS, MODELS } from '@/lib/api/models';
import { ACCEPTED_IMAGE_TYPES } from '@/lib/utils/constants';
import type { ImageUploadProgress } from '@/lib/utils/imageUploadProgress';
import { UploadProgress } from '@/components/ui/UploadProgress';
import { uploadImageToStorage } from '@/lib/utils/uploadImage';
import { getVideoGenerationSettings } from '@/lib/videoGenerationSettings';
import { useFalCostEstimateValue } from '@/lib/useFalCostEstimate';
import { formatFalCostEstimate } from '@/lib/falPricing';
import { imageOutputFormats, imageFormatLabel, imageFormatFromLabel, normalizeImageFormat, NANO_BANANA_SVG_ENDPOINT } from '@/lib/imageOutputFormats';
import { ExpensiveGenerationDialog } from '@/components/canvas/nodes/ExpensiveGenerationDialog';
import { SeedanceDraftToggle } from '@/components/canvas/nodes/SeedanceDraftControls';
import { VideoHdrToggle } from '@/components/canvas/nodes/VideoHdrToggle';
import { useHiggsfieldOptions } from '@/lib/useHiggsfieldOptions';
import { getSoulSelection } from '@/lib/higgsfield/soulSelection';
import { HiggsfieldCredits } from '@/components/canvas/nodes/HiggsfieldCredits';
import { HiggsfieldPresetSelect } from '@/components/canvas/nodes/HiggsfieldPresetSelect';

import { ModelSelect } from '@/components/canvas/nodes/ModelSelect';
import { NodeSelect } from '@/components/canvas/nodes/NodeSelect';
import { AspectRatioGlyph } from '@/components/canvas/nodes/AspectRatioGlyph';
import { cn } from '@/lib/utils/cn';
import glass from '@/components/canvas/nodes/ImageGenerationGlass.module.css';
import styles from './ImageVideo.module.css';

interface ChatInputProps {
  onSubmit: (settings: ChatSettings) => void;
  onCreateCharacter?: () => void;
}

export function ChatInput({ onSubmit, onCreateCharacter }: ChatInputProps) {
  const {
    activeSessionId, mode, setMode,
    prompt, setPrompt,
    referenceImages, setReferenceImages, addReferenceImage, removeReferenceImage,
    settings, updateSettings,
    isGenerating,
  } = useChatStore();

  // Uploading state: count for image mode, slot-specific for video mode
  const [imgUploadingCount, setImgUploadingCount] = useState(0);
  const [videoUploadingSlots, setVideoUploadingSlots] = useState<Set<0 | 1>>(new Set());
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [uploads, setUploads] = useState<Record<string, { label: string; mode: typeof mode; sessionId: typeof activeSessionId; progress: ImageUploadProgress }>>({});
  const [isDraggingFiles, setIsDraggingFiles] = useState(false);
  const dragDepth = useRef(0);

  const fileImageRef = useRef<HTMLInputElement>(null);
  const fileStartRef = useRef<HTMLInputElement>(null);
  const fileEndRef   = useRef<HTMLInputElement>(null);
  const textareaRef  = useRef<HTMLTextAreaElement>(null);

  const models = mode === 'image' ? IMAGE_MODELS : VIDEO_MODELS;
  const currentModel = MODELS[settings.model];
  const isSoul = mode === 'image' && settings.model === 'higgsfield-soul-2';
  const isMuse = mode === 'image' && settings.model === 'muse-image-2-0';
  const higgsfield = useHiggsfieldOptions(isSoul);
  const video = getVideoGenerationSettings({ ...settings, startFrameUrl: referenceImages[0], endFrameUrl: referenceImages[1] });
  const confirmHighCost = mode === 'video' && video.confirmHighCost;
  const attachedImages = referenceImages.filter(Boolean).length;
  const imageLimit = currentModel?.maxReferenceImages ?? 14;
  const imageReferenceCount = Math.min(attachedImages, imageLimit);
  const referencesFull = (isSoul || isMuse) && attachedImages >= imageLimit;
  const museLimitMessage = `Muse Image 2.0 accepts up to ${imageLimit} reference images.`;
  const { styles: soulStyles, characters: soulCharacters, styleId, characterId, missing } =
    getSoulSelection(isSoul && !attachedImages, higgsfield, settings);
  const [confirmingCost, setConfirmingCost] = useState(false);
  const estimatedCost = useFalCostEstimateValue(mode === 'video' ? {
    endpoint: video.endpoint, aspectRatio: video.isSeedance && video.followsInputAspect ? 'auto' : settings.aspectRatio, resolution: video.resolution,
    duration: video.duration, generateAudio: settings.generateAudio ?? true,
    hdr: video.hdr,
  } : isMuse ? {
    endpoint: attachedImages ? FAL_MODELS['muse-image-2-0'].editEndpoint : FAL_MODELS['muse-image-2-0'].endpoint,
    outputCount: settings.numGenerations,
  } : settings.model === 'nano-banana-3' ? {
    endpoint: settings.outputFormat === 'svg' ? NANO_BANANA_SVG_ENDPOINT : imageReferenceCount > 0 ? FAL_MODELS['nano-banana-3'].editEndpoint : FAL_MODELS['nano-banana-3'].endpoint,
    resolution: settings.resolution, prompt, referenceImageCount: imageReferenceCount, outputCount: settings.numGenerations,
  } : null);
  const validAspects = currentModel?.supportedAspectRatios ?? [];
  const frameAspectLabel = referenceImages[0] ? 'From start frame' : 'From end frame';
  const inputWarning = isSoul && attachedImages > 1
    ? 'Soul 2 accepts one reference image. Remove the extra images to continue.'
    : isMuse && attachedImages > imageLimit ? museLimitMessage
    : mode === 'video' && video.supportsEndFrame && !video.supportsEndFrameOnly && referenceImages[1] && !referenceImages[0]
    ? 'Add a start frame to use an end frame.' : undefined;

  // ── Shared upload pipeline: validate → direct upload → lossless preparation ──
  async function uploadFile(file: File, label = file.name): Promise<string> {
    const id = crypto.randomUUID();
    const item = { label, mode, sessionId: activeSessionId, progress: { stage: 'validating' as const } };
    setUploads(previous => ({ ...previous, [id]: item }));
    try {
      return await uploadImageToStorage(file, progress => {
        setUploads(previous => ({ ...previous, [id]: { ...item, progress } }));
      });
    } finally {
      setUploads(previous => { const next = { ...previous }; delete next[id]; return next; });
    }
  }

  // ── Image mode: multi-file reference images ──────────────────────────────────
  async function uploadImages(files: File[]) {
    if (!files.length) return;
    if (isSoul && files.length + attachedImages > 1) {
      setUploadError('Choose one reference image for Soul 2.');
      return;
    }
    if (isMuse && files.length + attachedImages > imageLimit) {
      setUploadError(museLimitMessage);
      return;
    }
    setUploadError(null);
    setImgUploadingCount(c => c + files.length);
    await Promise.all(files.map(async (file) => {
      try {
        const url = await uploadFile(file);
        const latest = useChatStore.getState();
        if (url && latest.mode === 'image' && latest.activeSessionId === activeSessionId) addReferenceImage(url);
      } catch (err) {
        setUploadError(err instanceof Error ? err.message : 'Upload failed');
      } finally {
        setImgUploadingCount(c => Math.max(0, c - 1));
      }
    }));
  }

  async function handleImageFilesChange(e: React.ChangeEvent<HTMLInputElement>) {
    const files = Array.from(e.target.files ?? []);
    e.target.value = '';
    await uploadImages(files);
  }

  // ── Video mode: slot-specific frame upload ───────────────────────────────────
  async function uploadVideoFrame(file: File, slot: 0 | 1) {
    setVideoUploadingSlots(prev => new Set([...prev, slot]));
    try {
      const url = await uploadFile(file, `${slot === 0 ? 'Start' : 'End'} frame · ${file.name}`);
      if (url) {
        const latest = useChatStore.getState();
        if (latest.mode !== 'video' || latest.activeSessionId !== activeSessionId) return;
        if (slot === 1 && !getVideoGenerationSettings({ ...latest.settings }).supportsEndFrame) return;
        const next = [...latest.referenceImages];
        next[slot] = url;
        setReferenceImages(next);
      }
    } catch (err) {
      setUploadError(err instanceof Error ? err.message : 'Upload failed');
    } finally {
      setVideoUploadingSlots(prev => { const n = new Set(prev); n.delete(slot); return n; });
    }
  }

  async function handleVideoFrameChange(e: React.ChangeEvent<HTMLInputElement>, slot: 0 | 1) {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setUploadError(null);
    await uploadVideoFrame(file, slot);
  }

  function clearVideoSlot(slot: 0 | 1) {
    const next = [...referenceImages];
    next[slot] = '';
    setReferenceImages(next);
  }

  async function handleEnhance() {
    if (!prompt.trim()) return;
    const res = await fetch('/api/google/enhance-prompt', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt, mediaType: mode, modelName: settings.model, sourceType: 'chat' }),
    });
    const { enhancedPrompt } = await res.json();
    if (enhancedPrompt) setPrompt(enhancedPrompt);
  }

  function handleModelChange(model: string) {
    setUploadError(null);
    updateSettings({ model });
  }

  const isUploading = imgUploadingCount > 0 || videoUploadingSlots.size > 0;
  const emptyFrameSlots = ([0, 1] as const).filter(slot => (slot === 0 || video.supportsEndFrame) && !referenceImages[slot]);
  const canDropFiles = !isUploading && (mode === 'image' ? !referencesFull : emptyFrameSlots.length > 0);
  const dropMessage = isUploading ? 'Wait for the current uploads to finish'
    : referencesFull ? 'Remove a reference before adding another'
    : isSoul ? 'Drop one reference image'
    : mode === 'image' ? 'Drop images to add references'
    : !emptyFrameSlots.length ? 'Remove a frame before adding another'
    : emptyFrameSlots.length === 2 ? 'Drop images for start and end frames'
    : `Drop an image for the ${emptyFrameSlots[0] === 0 ? 'start' : 'end'} frame`;

  function resetFileDrag() {
    dragDepth.current = 0;
    setIsDraggingFiles(false);
  }

  async function handleFileDrop(event: React.DragEvent<HTMLDivElement>) {
    if (!event.dataTransfer.types.includes('Files')) return;
    event.preventDefault();
    event.stopPropagation();
    resetFileDrag();
    const files = Array.from(event.dataTransfer.files);
    if (!files.length) return;
    if (!canDropFiles) { setUploadError(dropMessage); return; }
    if (mode === 'image') { await uploadImages(files); return; }
    setUploadError(null);
    await Promise.all(emptyFrameSlots.slice(0, files.length).map((slot, index) => uploadVideoFrame(files[index], slot)));
    if (files.length > emptyFrameSlots.length) setUploadError(`Only ${emptyFrameSlots.length} empty frame slot${emptyFrameSlots.length === 1 ? ' was' : 's were'} available. Extra files were not uploaded.`);
  }

  const canGenerate = !!prompt.trim() && !isGenerating && !isUploading && !inputWarning
    && (!isSoul || (higgsfield.connected && !higgsfield.loading && !higgsfield.error && !missing));
  function submit() {
    if (!canGenerate) return;
    if (confirmHighCost && estimatedCost !== null && estimatedCost > 8) setConfirmingCost(true);
    else onSubmit(isSoul ? { ...settings, higgsfieldStyleId: styleId, higgsfieldSoulId: characterId } : settings);
  }

  useLayoutEffect(() => {
    const textarea = textareaRef.current;
    if (!textarea) return;
    const resize = () => {
      textarea.style.height = 'auto';
      textarea.style.height = `${Math.min(textarea.scrollHeight, 140)}px`;
    };
    resize();
    let width = textarea.clientWidth;
    let frame: number | undefined;
    const observer = new ResizeObserver(() => {
      if (textarea.clientWidth === width) return;
      width = textarea.clientWidth;
      // WebKit reports an observer loop if we resize the observed box here.
      if (frame !== undefined) cancelAnimationFrame(frame);
      frame = requestAnimationFrame(resize);
    });
    observer.observe(textarea);
    return () => {
      observer.disconnect();
      if (frame !== undefined) cancelAnimationFrame(frame);
    };
  }, [prompt]);

  return (
    <div className={cn(glass.nodeShell, glass.nodeSurface, glass.glassSurface, styles.composer)}
      onDragEnter={event => {
        if (!event.dataTransfer.types.includes('Files')) return;
        event.preventDefault();
        event.stopPropagation();
        dragDepth.current++;
        setIsDraggingFiles(true);
      }}
      onDragOver={event => {
        if (!event.dataTransfer.types.includes('Files')) return;
        event.preventDefault();
        event.stopPropagation();
        event.dataTransfer.dropEffect = canDropFiles ? 'copy' : 'none';
      }}
      onDragLeave={event => {
        if (!dragDepth.current) return;
        event.stopPropagation();
        dragDepth.current = Math.max(0, dragDepth.current - 1);
        if (!dragDepth.current) setIsDraggingFiles(false);
      }}
      onDragEnd={resetFileDrag}
      onDrop={handleFileDrop}>
      {isDraggingFiles && <div className={styles.dropOverlay} role="status">
        <ImagePlus size={24} aria-hidden="true" />
        <strong>{dropMessage}</strong>
        {canDropFiles && <span>JPEG, PNG or WebP · up to 100 MB and 8K · full resolution</span>}
      </div>}
      <div className={styles.promptRow}>
        <button
          className={cn(glass.glassSurface, styles.iconButton)}
          onClick={() => mode === 'image' ? fileImageRef.current?.click() : fileStartRef.current?.click()}
          disabled={isUploading || referencesFull}
          title={referencesFull ? dropMessage : isSoul ? 'Add one reference image' : mode === 'image' ? 'Add images (up to 100 MB and 8K each)' : 'Add start frame (up to 100 MB and 8K)'}
          aria-label={isSoul ? 'Add reference image' : mode === 'image' ? 'Add images' : 'Add start frame'}
        >
          {isUploading ? <Loader2 size={16} className="animate-spin" /> : <Plus size={16} />}
        </button>
        <input ref={fileImageRef} type="file" accept={Object.keys(ACCEPTED_IMAGE_TYPES).join(',')} multiple={!isSoul} hidden onChange={handleImageFilesChange} />
        <textarea
          ref={textareaRef}
          rows={1}
          aria-label="Prompt"
          placeholder={`Describe your ${mode}...`}
          value={prompt}
          onChange={e => setPrompt(e.target.value)}
          onKeyDown={e => {
            if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
              e.preventDefault();
              submit();
            }
          }}
          className={styles.prompt}
        />
      </div>

      {mode === 'image' && (referenceImages.length > 0 || imgUploadingCount > 0) && (
        <div className={styles.references}>
          {referenceImages.map((url, index) => (
            <EditableReferenceThumbnail key={`${url}-${index}`} url={url} index={index} sessionId={activeSessionId??undefined}
              onRemove={()=>removeReferenceImage(url)}/>
          ))}
          {Array.from({ length: imgUploadingCount }, (_, index) => (
            <div key={index} className={styles.reference}><Loader2 size={16} className="animate-spin" /></div>
          ))}
        </div>
      )}

      {mode === 'video' && (
        <div className={styles.references}>
          {([0, 1] as const).filter(slot => slot === 0 || video.supportsEndFrame).map(slot => {
            const label = slot === 0 ? 'Start frame' : 'End frame';
            const fileRef = slot === 0 ? fileStartRef : fileEndRef;
            const url = referenceImages[slot];
            return (
              <div key={slot} className={styles.frame}>
                <input ref={fileRef} type="file" accept={Object.keys(ACCEPTED_IMAGE_TYPES).join(',')} hidden onChange={e => handleVideoFrameChange(e, slot)} />
                {url ? <EditableReferenceThumbnail url={url} index={slot} label={label} sessionId={activeSessionId??undefined} onRemove={()=>clearVideoSlot(slot)}/> :
                <button className={cn(glass.glassSurface, styles.frameButton)} onClick={() => fileRef.current?.click()} disabled={videoUploadingSlots.has(slot)} title={label}>
                  {videoUploadingSlots.has(slot) ? <Loader2 size={16} className="animate-spin" /> : <ImagePlus size={16} />}
                  <span>{label}{slot === 1 ? ' (optional)' : ''}</span>
                </button>}
              </div>
            );
          })}
        </div>
      )}

      {Object.values(uploads).some(upload => upload.mode === mode && upload.sessionId === activeSessionId) && (
        <div className={styles.uploads}>
          {Object.entries(uploads).filter(([, upload]) => upload.mode === mode && upload.sessionId === activeSessionId).map(([id, upload]) => (
            <div key={id} className={styles.uploadItem}><UploadProgress label={upload.label} progress={upload.progress} /></div>
          ))}
        </div>
      )}

      {mode === 'video' && (video.supportsAudio || settings.model === 'seedance-2-5') && (
        <div className={styles.videoOptions}>
          {settings.model === 'seedance-2-5' && <SeedanceDraftToggle enabled={video.draftMode} disabled={isGenerating}
            onChange={draftMode => updateSettings({ draftMode })} />}
          {video.supportsAudio && <div className={styles.audioOption}>
            <span>Generate audio</span>
            <button type="button" aria-label="Generate audio" aria-pressed={settings.generateAudio ?? true}
              onClick={() => updateSettings({ generateAudio: !(settings.generateAudio ?? true) })}
              className={cn(glass.glassSurface, glass.switch, (settings.generateAudio ?? true) && glass.switchOn)}>
              <span className={cn(glass.glassContent, glass.switchKnob)} />
            </button>
          </div>}
          {settings.model === 'happy-wan-prime' && <VideoHdrToggle className={styles.audioOption}
            enabled={video.hdr} available={video.hdrAvailable} disabled={isGenerating} onChange={hdr => updateSettings({ hdr })} />}
        </div>
      )}
      {inputWarning && <p className={styles.warning} role="status">{inputWarning}</p>}
      {isSoul && (
        <div className="mb-3 flex flex-wrap items-center gap-3">
          {soulStyles.length > 0 && (
            <div className="w-48 max-w-full">
              <HiggsfieldPresetSelect standalone presets={soulStyles} label="Soul style" noneLabel="No style preset"
                value={styleId} onChange={higgsfieldStyleId => updateSettings({ higgsfieldStyleId })} />
            </div>
          )}
          {higgsfield.connected && !attachedImages && (soulCharacters.length > 0 || onCreateCharacter) && (
            <div className="w-48 max-w-full">
              <HiggsfieldPresetSelect standalone kind="character" presets={soulCharacters} label="Soul character" noneLabel="No character"
                onCreate={onCreateCharacter}
                value={characterId} onChange={higgsfieldSoulId => updateSettings({ higgsfieldSoulId })} />
            </div>
          )}
          <HiggsfieldCredits options={higgsfield}
            missingSelection={missing && { label: missing.label, clear: () => updateSettings(missing.reset) }} />
        </div>
      )}
      {uploadError && (
        <div className={styles.error} role="alert">
          <AlertTriangle size={14} /><span>{uploadError}</span>
          <button onClick={() => setUploadError(null)} aria-label="Dismiss error"><X size={14} /></button>
        </div>
      )}

      <div className={styles.controls}>
        <div className={cn(glass.glassSurface, styles.modeToggle)} role="group" aria-label="Media type">
          {(['image', 'video'] as const).map(m => (
            <button key={m} onClick={() => { if (mode !== m) setMode(m); }} aria-pressed={mode === m} title={m === 'image' ? 'Image' : 'Video'} aria-label={m === 'image' ? 'Image' : 'Video'}>
              {m === 'image' ? <ImageIcon size={15} /> : <Video size={15} />}
            </button>
          ))}
        </div>
        <div className={styles.model}>
          <ModelSelect standalone size="large" compact placement="top" options={models} value={settings.model} onChange={handleModelChange} />
        </div>
        <NodeSelect standalone size="large" placement="top" label="Aspect ratio" options={validAspects} value={mode === 'video' && video.followsInputAspect ? frameAspectLabel : settings.aspectRatio} locked={mode === 'video' && video.followsInputAspect} onChange={aspectRatio => updateSettings({ aspectRatio })} leadingIcon={<AspectRatioGlyph ratio={settings.aspectRatio} />} optionIcon={value => <AspectRatioGlyph ratio={value} />} />
        {mode === 'image' ? (
          <>
            <NodeSelect standalone size="large" placement="top" label="Resolution" options={currentModel?.supportedResolutions ?? ['1K']} value={settings.resolution} onChange={resolution => updateSettings({ resolution: resolution as typeof settings.resolution })} leadingIcon={<Maximize size={12} />} />
            {(settings.model === 'nano-banana-3' || isMuse) && <NodeSelect standalone size="large" placement="top" label="Output format"
              options={imageOutputFormats(settings.model).map(imageFormatLabel)} value={imageFormatLabel(normalizeImageFormat(settings.model, settings.outputFormat))}
              onChange={value => updateSettings({ outputFormat: imageFormatFromLabel(value) })} />}
            <div className={cn(glass.glassSurface, styles.stepper)} role="group" aria-label="Number of images">
              <button onClick={() => updateSettings({ numGenerations: settings.numGenerations - 1 })} disabled={settings.numGenerations <= 1} title="Fewer images" aria-label="Fewer images"><Minus size={13} /></button>
              <output aria-label="Image count">{settings.numGenerations}/4</output>
              <button onClick={() => updateSettings({ numGenerations: settings.numGenerations + 1 })} disabled={settings.numGenerations >= 4} title="More images" aria-label="More images"><Plus size={13} /></button>
            </div>
          </>
        ) : (
          <>
            <NodeSelect standalone size="large" placement="top" label="Duration" options={video.durations.map(d => `${d}s`)} value={`${video.duration}s`} onChange={duration => updateSettings({ duration: Number.parseInt(duration, 10) })} leadingIcon={<Timer size={12} />} />
            <NodeSelect standalone size="large" placement="top" label="Video resolution" options={video.resolutions} value={video.resolution} locked={!!video.lockedResolution}
              onChange={videoResolution => updateSettings({ videoResolution: videoResolution as typeof settings.videoResolution })} leadingIcon={<Maximize size={12} />} />
          </>
        )}
        {confirmHighCost && estimatedCost !== null && estimatedCost > 8 && <span className={styles.warning} title="Estimated cost exceeds $8"><AlertTriangle size={13} />Expensive</span>}
        <div className={styles.actions}>
          <button className={cn(glass.glassSurface, styles.iconButton)} onClick={handleEnhance} disabled={!prompt.trim()} title="Enhance prompt" aria-label="Enhance prompt"><Sparkles size={15} /></button>
          <button className={cn(glass.glassSurface, glass.button, glass.generateButton, styles.generate)} onClick={submit} disabled={!canGenerate}>
            <span className={cn(glass.glassContent, styles.generateContent)}>
              {isGenerating ? <Loader2 size={14} className="animate-spin" /> : <Sparkles size={14} />}
              {isGenerating ? 'Generating...' : mode === 'video' && video.draftMode ? 'Generate draft' : 'Generate'}
              {estimatedCost !== null && <span title={settings.model === 'nano-banana-3'
                ? 'Estimated USD cost based on output resolution and approximate prompt/reference image tokens. Excludes variable output text, thinking, and search costs; actual cost may be higher.'
                : undefined}>{formatFalCostEstimate(estimatedCost)}</span>}
            </span>
          </button>
        </div>
      </div>
      {confirmingCost && estimatedCost !== null && <ExpensiveGenerationDialog estimatedCostUsd={estimatedCost}
        onCancel={() => setConfirmingCost(false)} onConfirm={() => { setConfirmingCost(false); if (canGenerate) onSubmit(settings); }} />}
    </div>
  );
}
