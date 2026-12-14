'use client';

/* eslint-disable @next/next/no-img-element -- Local reference previews use browser object URLs. */

import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from 'react';
import { createPortal } from 'react-dom';
import { ReactFlowProvider } from '@xyflow/react';
import { ArrowLeft, ArrowUp, Brush, Check, ChevronRight, Columns2, Download, Heart, History, Layers, LoaderCircle, MoreHorizontal, MousePointer2, Plus, Redo2, RefreshCw, Sparkles, Undo2, X, ZoomIn, ZoomOut } from 'lucide-react';
import type { PromptTag } from '@/types';
import { imageTagLabel, labelInputsForTags, missingPromptTags, reconcileMediaPromptTags, syncTagsWithText } from '@/lib/promptTags';
import { MAX_IMAGE_EDITOR_REFERENCES } from '@/lib/imageEditorReferences';
import { ORIGINAL_IMAGE_VERSION_ID } from '@/lib/imageEdits';
import { downloadFromUrl } from '@/lib/utils/download';
import { processImageFile } from '@/lib/utils/imageProcessing';
import { UploadProgress } from '@/components/ui/UploadProgress';
import { EditorImage } from './EditorImage';
import { blockImageEditorBrowserZoom } from './browserZoom';
import { useEditorImageTilt } from './useEditorImageTilt';
import { useEditorImageReady } from './useEditorImageReady';
import { BrushMaskCanvas, BrushMaskControls, useBrushMask } from './BrushMask';
import FalCostEstimate from '../nodes/FalCostEstimate';
import { PromptEditor } from '../nodes/PromptEditor';
import { effectiveEditorVersion, type EditorAnalysis, type EditorAnalysisOptions, type ImageEditorPreviewProps } from './types';
import styles from './ImageEditorPreview.module.css';
import { EditorLayerizePanel, type LayerPreview } from './EditorLayerizePanel';

const COLORS = ['#e5d9bc', '#896b5f', '#727e64', '#3c526f', '#b66f55', '#323130', '#f4f1e9'];
const PAINTED_AREA = { id: 'painted-area', label: 'Painted area', description: '', color: '#ffc9d9', outline: '',
  point: { x: 50, y: 50 }, crop: { x: 0, y: 0, width: 100, height: 100 } };
interface EditorReference { id: string; file: File; url: string }

/** The same presentation supports the approved preview and real tracked edits. */
export function ImageEditorPreview({ asset, versions, favoriteId, onFavorite, onCreateVersion, onClose,
  returnLabel = 'Back to canvas', outputLabel = 'Canvas output',
  outputDescription = 'Favorite a version to use it on the canvas. Otherwise, the latest edit is used.',
  pendingDescription = 'You can return to the canvas while it finishes.',
  previewMode = true, onAnalyze, pending = false, editPhase, statusMessage, referenceUploadProgress, recoveryError, onRetryRecovery,
  layerizeScope,
}: ImageEditorPreviewProps) {
  const effective = effectiveEditorVersion(versions, favoriteId);
  const [viewId, setViewId] = useState(effective.id);
  const [mode, setMode] = useState<'mask' | 'select' | 'layerize' | 'compare' | 'history'>('mask');
  const [layerPreview, setLayerPreview] = useState<LayerPreview>();
  const [analyzing, setAnalyzing] = useState(false);
  const [checkingAnalysis, setCheckingAnalysis] = useState(false);
  const [selectedId, setSelectedId] = useState<string>();
  const [hoverId, setHoverId] = useState<string>();
  const [prompt, setPrompt] = useState('');
  const [promptTags, setPromptTags] = useState<PromptTag[]>([]);
  const [color, setColor] = useState(COLORS[2]);
  const [picker, setPicker] = useState(false);
  const [menu, setMenu] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [downloading, setDownloading] = useState(false);
  const [downloadError, setDownloadError] = useState('');
  const downloadInFlight = useRef(false);
  const [zoom, setZoom] = useState(1);
  const [comparison, setComparison] = useState(50);
  const [references, setReferences] = useState<EditorReference[]>([]);
  const [preparingReferences, setPreparingReferences] = useState(false);
  const [referenceProgress, setReferenceProgress] = useState('');
  const [analysis, setAnalysis] = useState<{ versionId: string; result: EditorAnalysis | null }>();
  const [analysisError, setAnalysisError] = useState('');
  const [analysisRetry, setAnalysisRetry] = useState(0);
  const requestedAnalysis = useRef<({ versionId: string } & EditorAnalysisOptions) | undefined>(undefined);
  const failedAnalysis = useRef<({ versionId: string } & EditorAnalysisOptions) | undefined>(undefined);
  const [showRefinement, setShowRefinement] = useState(false);
  const [frameSize, setFrameSize] = useState<{ width: number; height: number }>();
  const imageScroll = useRef<HTMLDivElement>(null);
  const imageFrame = useRef<HTMLDivElement>(null);
  const mounted = useRef(true);
  const wasPending = useRef(pending);
  const analyzeLatest = useRef(onAnalyze);
  const dialog = useRef<HTMLDivElement>(null);
  const [portalContainer, setPortalContainer] = useState<HTMLDivElement | null>(null);
  const mountDialog = useCallback((element: HTMLDivElement | null) => {
    dialog.current = element; setPortalContainer(element);
  }, []);
  const file = useRef<HTMLInputElement>(null);
  const promptInput = useRef<HTMLTextAreaElement>(null);
  const preparing = useRef(false);
  const referenceUrls = useRef(new Set<string>());
  const version = versions.find(item => item.id === viewId) ?? effective;
  const visibleLayer = mode === 'layerize' && layerPreview?.versionId === version.id ? layerPreview : undefined;
  const imageState = useEditorImageReady(version.id, visibleLayer?.url ?? version.imageUrl);
  const naturalSize = imageState.size ?? { width: asset.width ?? 1000, height: asset.height ?? 1000 };
  const brush = useBrushMask(version.id, naturalSize.width, naturalSize.height);
  const index = versions.indexOf(version);
  const currentAnalysis = analysis?.versionId === version.id ? analysis.result : undefined;
  const displayAsset = previewMode ? asset : { ...asset, ...naturalSize, ...currentAnalysis, objects: currentAnalysis?.objects ?? [] };
  const selected = mode === 'mask' ? PAINTED_AREA : displayAsset.objects.find(item => item.id === selectedId);
  const highlighted = displayAsset.objects.find(item => item.id === hoverId || (!hoverId && item.id === selectedId));
  const editing = busy || pending;
  const refining = editing && editPhase === 'refining';
  const taggable = labelInputsForTags(references.map((reference, portIndex) => ({
    label: imageTagLabel(portIndex), portIndex, edgeId: reference.id, sourceNodeId: reference.id, url: reference.url,
  })), promptTags);
  const livePromptTags = syncTagsWithText(prompt, promptTags, taggable);
  const missingTags = missingPromptTags(livePromptTags, taggable);

  // Job updates can replace the host callback without changing the displayed image.
  // Keep those updates from restarting analysis and clearing the active prompt panel.
  useEffect(() => { analyzeLatest.current = onAnalyze; }, [onAnalyze]);
  useEditorImageTilt(dialog, imageFrame, mode === 'select');
  useEffect(() => blockImageEditorBrowserZoom(document), []);
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    dialog.current?.focus();
    const overflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    mounted.current = true;
    return () => { mounted.current = false; document.body.style.overflow = overflow; previous?.focus(); };
  }, []);
  useEffect(() => {
    const urls = referenceUrls.current;
    return () => { urls.forEach(url => URL.revokeObjectURL(url)); urls.clear(); };
  }, []);
  useEffect(() => {
    const finished = wasPending.current && !pending;
    wasPending.current = pending;
    if (finished) void Promise.resolve().then(() => {
      if (mounted.current) setViewId(versions.at(-1)!.id);
    });
  }, [pending, versions]);
  useEffect(() => {
    if (selectedId && mode === 'select' && !editing) promptInput.current?.focus();
    else dialog.current?.focus();
  }, [selectedId, mode, editing]);

  useEffect(() => {
    const element = imageScroll.current;
    if (!element) return;
    const measure = () => {
      const style = getComputedStyle(element);
      const width = Math.max(1, element.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight));
      // Fit leaves room for the controls; the actual viewport extends behind them.
      const height = Math.max(1, element.clientHeight - parseFloat(style.getPropertyValue('--image-fit-inset')));
      const aspect = (displayAsset.width ?? 1000) / (displayAsset.height ?? 1000);
      const fittedWidth = Math.min(width, height * aspect);
      setFrameSize({ width: fittedWidth, height: fittedWidth / aspect });
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [displayAsset.width, displayAsset.height]);

  useLayoutEffect(() => {
    const element = imageScroll.current;
    if (!element || !frameSize) return;
    // The layout wrapper includes zoom, so both ends remain reachable by scrolling.
    element.scrollLeft = Math.max(0, (element.scrollWidth - element.clientWidth) / 2);
    element.scrollTop = Math.max(0, (element.scrollHeight - element.clientHeight) / 2);
  }, [zoom, frameSize]);

  useEffect(() => {
    if (mode !== 'select') {
      requestedAnalysis.current = undefined; failedAnalysis.current = undefined;
      return;
    }
    // Entering Select may happen before the image has decoded and faded in.
    if (!imageState.ready) return;
    const controller = new AbortController();
    let timer: number | undefined;
    void (async () => {
      await Promise.resolve();
      if (controller.signal.aborted) return;
      // Consume explicit refresh only for this request, never a later mode/version.
      const requested = requestedAnalysis.current?.versionId === version.id ? requestedAnalysis.current : undefined;
      const refresh = requested?.refresh === true;
      const cacheOnly = requested?.cacheOnly ?? (!requested && version.id !== ORIGINAL_IMAGE_VERSION_ID);
      requestedAnalysis.current = undefined; failedAnalysis.current = undefined;
      setSelectedId(undefined); setHoverId(undefined); setAnalysisError(''); setAnalysis(undefined);
      setAnalyzing(previewMode || !cacheOnly); setCheckingAnalysis(!previewMode && cacheOnly);
      if (previewMode) {
        timer = window.setTimeout(() => setAnalyzing(false), 1100);
        return;
      }
      try {
        if (!analyzeLatest.current) throw new Error('Image analysis is unavailable. Close the editor and try again.');
        const result = await analyzeLatest.current(version, controller.signal, { refresh, cacheOnly });
        if (!controller.signal.aborted) setAnalysis({ versionId: version.id, result });
      } catch (error) {
        if (!controller.signal.aborted) {
          failedAnalysis.current = { versionId: version.id, refresh, cacheOnly };
          setAnalysisError(error instanceof Error ? error.message : 'Could not analyze this image.');
        }
      } finally { if (!controller.signal.aborted) { setAnalyzing(false); setCheckingAnalysis(false); } }
    })();
    return () => { clearTimeout(timer); controller.abort(); };
    // Analysis is tied to image identity, rather than signed URL refreshes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [version.id, mode, previewMode, analysisRetry, imageState.ready]);

  useEffect(() => {
    if (!refining) return;
    // Cached masks usually finish before the glow needs to appear.
    const indicator = window.setTimeout(() => setShowRefinement(true), 250);
    return () => clearTimeout(indicator);
  }, [refining]);

  function choose(id: string) { if (editing || preparing.current) return; setSelectedId(id); setPrompt(''); setPromptTags([]); setPicker(false); setError(''); }
  function requestAnalysis(refresh: boolean, cacheOnly = false) {
    if (editing || !imageState.ready || (mode === 'select' && (analyzing || checkingAnalysis))) return;
    requestedAnalysis.current = { versionId: version.id, refresh, cacheOnly };
    setMode('select'); setMenu(false); setAnalysisRetry(value => value + 1);
  }
  function compare() { if (index === 0) setViewId(versions.at(-1)!.id); setMode('compare'); }
  async function addReferences(files: File[]) {
    if (!files.length || preparing.current || editing) return;
    if (references.length + files.length > MAX_IMAGE_EDITOR_REFERENCES) {
      setError(`Add up to ${MAX_IMAGE_EDITOR_REFERENCES} reference images per edit.`);
      return;
    }
    preparing.current = true;
    setPreparingReferences(true); setError('');
    const prepared: EditorReference[] = [];
    try {
      for (const [index, image] of files.entries()) {
        const processed = await processImageFile(image, (stage, percent) => {
          if (mounted.current) setReferenceProgress(`${stage === 'compressing' ? 'Compressing' : 'Validating'} image ${index + 1} of ${files.length}${stage === 'compressing' ? ` · ${Math.round(percent ?? 0)}%` : '…'}`);
        });
        if (!mounted.current) return;
        const url = URL.createObjectURL(processed);
        referenceUrls.current.add(url);
        prepared.push({ id: crypto.randomUUID(), file: processed, url });
      }
      setReferences(previous => [...previous, ...prepared]);
    } catch (error) {
      for (const reference of prepared) {
        URL.revokeObjectURL(reference.url); referenceUrls.current.delete(reference.url);
      }
      if (mounted.current) setError(error instanceof Error ? error.message : 'Could not prepare the reference images.');
    } finally {
      preparing.current = false;
      if (mounted.current) { setPreparingReferences(false); setReferenceProgress(''); }
    }
  }
  function removeReference(reference: EditorReference) {
    URL.revokeObjectURL(reference.url); referenceUrls.current.delete(reference.url);
    setReferences(previous => previous.filter(item => item.id !== reference.id));
  }
  async function generate() {
    if (!selected || !imageState.ready || (mode === 'mask' && !brush.hasPaint) || editing || preparing.current || missingTags.length || prompt.trim().length < 3) return;
    preparing.current = true;
    setBusy(true); setShowRefinement(false); setError('');
    try {
      const reconciled = reconcileMediaPromptTags(prompt, livePromptTags, taggable);
      const id = await onCreateVersion({ baseVersionId: version.id, prompt: prompt.trim(), promptTags: reconciled?.tags ?? livePromptTags,
        ...(mode === 'mask' ? { drawing: brush.drawing } : { objectId: selected.id, object: selected }),
        color, referenceFiles: references.map(reference => reference.file) });
      if (mounted.current) {
        setViewId(id); setPrompt(''); setPromptTags([]); setMenu(false); setReferences([]);
        referenceUrls.current.forEach(url => URL.revokeObjectURL(url)); referenceUrls.current.clear();
      }
    } catch (error) {
      if (mounted.current) {
        setError(error instanceof Error ? error.message : 'The edit could not be saved. Try again.');
      }
    }
    finally { preparing.current = false; if (mounted.current) { setBusy(false); setShowRefinement(false); } }
  }
  async function downloadCurrentImage() {
    const url = visibleLayer?.url ?? version.imageUrl;
    if (!url || downloadInFlight.current) return;
    downloadInFlight.current = true;
    setDownloading(true); setDownloadError('');
    try {
      await downloadFromUrl(url, `image-${version.label}${visibleLayer ? `-${visibleLayer.label}` : ''}`);
    } catch {
      if (mounted.current) setDownloadError('Could not download this image. Please try again.');
    } finally {
      downloadInFlight.current = false;
      if (mounted.current) setDownloading(false);
    }
  }
  const favorite = version.id === favoriteId;
  const canCompare = versions.length > 1;

  return createPortal(<div ref={mountDialog} className={`${styles.editor} nodrag nopan nowheel`} role="dialog" aria-modal="true" aria-label={previewMode ? "Image editor preview" : "Image editor"} tabIndex={-1}
    onPointerDown={event => event.stopPropagation()} onClick={event => event.stopPropagation()} onWheel={event => event.stopPropagation()}
    onKeyDown={event => {
      event.stopPropagation();
      if (mode === 'mask' && !editing && (event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'z'
        && !(event.target as HTMLElement).closest('input, textarea, [contenteditable="true"]')) {
        event.preventDefault(); if (event.shiftKey) brush.redo(); else brush.undo();
      }
      if (event.key === 'Escape') { if (picker) setPicker(false); else if (menu) setMenu(false); else if (!previewMode || !editing) onClose(); }
      if (event.key === 'Tab') {
        const elements = [...dialog.current!.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), textarea:not(:disabled), [tabindex="0"]')].filter(el => el.getClientRects().length);
        const first = elements[0], last = elements.at(-1);
        if (event.shiftKey && (document.activeElement === first || document.activeElement === dialog.current)) { event.preventDefault(); last?.focus(); }
        else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
      }
    }}>
    <div className={styles.ambient} style={{ backgroundImage: `url("${asset.originalUrl}")` }} />
    <div className={styles.shade} />
    <header className={styles.header}>
      <div className={styles.headerLeft}>
        <button className={styles.iconButton} aria-label={returnLabel} title={returnLabel} disabled={previewMode && editing} onClick={onClose}><ArrowLeft size={21} /></button>
        <div><strong>Image editor</strong><span>{asset.model} <span className={styles.dot}>·</span> Editing with Nano Banana 3</span></div>
      </div>
      {previewMode && <span className={styles.previewBadge}>UI preview <i /> No AI calls</span>}
      <div className={styles.actions}>
        <button className={styles.iconButton} title="Download current image" aria-label="Download current image" disabled={downloading || !(visibleLayer?.url ?? version.imageUrl)} onClick={() => void downloadCurrentImage()}>
          {downloading ? <LoaderCircle className={styles.spin} size={19} /> : <Download size={19} />}
        </button>
        <button className={styles.iconButton} title="Previous version" aria-label="Previous version" disabled={index === 0 || editing} onClick={() => setViewId(versions[index - 1].id)}><Undo2 size={19} /></button>
        <button className={styles.iconButton} title="Next version" aria-label="Next version" disabled={index === versions.length - 1 || editing} onClick={() => setViewId(versions[index + 1].id)}><Redo2 size={19} /></button>
        <button className={`${styles.iconButton} ${favorite ? styles.favorited : ''}`} title={favorite ? 'Remove favorite' : 'Favorite this version'} aria-label={favorite ? 'Remove favorite' : 'Favorite this version'} aria-pressed={favorite} disabled={editing}
          onClick={() => onFavorite(favorite ? undefined : version.id)}><Heart size={19} fill={favorite ? 'currentColor' : 'none'} /></button>
        <button className={styles.iconButton} title="More options" aria-label="More options" aria-expanded={menu} disabled={editing} onClick={() => setMenu(!menu)}><MoreHorizontal size={21} /></button>
        {menu && <div className={styles.menu}>
          <button onClick={() => { onFavorite(favorite ? undefined : version.id); setMenu(false); }}><Heart size={16} />{favorite ? 'Remove favorite' : 'Favorite this version'}</button>
          <button onClick={() => { setMode('history'); setMenu(false); }}><History size={16} />View all versions</button>
          <button disabled={!canCompare || editing} onClick={() => { compare(); setMenu(false); }}><Columns2 size={16} />Compare with original</button>
          <button disabled={editing || !imageState.ready || (mode === 'select' && (analyzing || checkingAnalysis))} onClick={() => requestAnalysis(true)}><RefreshCw size={16} />Refresh objects</button>
        </div>}
      </div>
    </header>

    <nav className={styles.rail} aria-label="Editing tools">
      <button aria-label="Paint mask" title="Paint mask" aria-pressed={mode === 'mask'} disabled={editing} onClick={() => setMode('mask')}><Brush size={22} /><span>Mask</span></button>
      <button aria-label="Select objects" title="Select objects" aria-pressed={mode === 'select'} disabled={editing} onClick={() => setMode('select')}><MousePointer2 size={22} /><span>Select</span></button>
      <button aria-label="Layerize image" title="Layerize image" aria-pressed={mode === 'layerize'} disabled={editing} onClick={() => setMode('layerize')}><Layers size={22} /><span>Layerize</span></button>
      <button aria-label="Compare with original" title="Compare with original" aria-pressed={mode === 'compare'} disabled={!canCompare || editing} onClick={compare}><Columns2 size={22} /><span>Compare</span></button>
      <button aria-label="Version history" title="Version history" aria-pressed={mode === 'history'} disabled={editing} onClick={() => setMode('history')}><History size={22} /><span>Versions</span></button>
    </nav>

    <aside className={styles.sidebar}>
      {downloadError && <p className={styles.errorPanel} role="alert">{downloadError}</p>}
      {recoveryError && <div className={styles.errorPanel} role="alert"><p>{recoveryError}</p>{onRetryRecovery && <button onClick={onRetryRecovery}>Check status</button>}</div>}
      {editing && !previewMode && referenceUploadProgress && <UploadProgress label={referenceUploadProgress.label} progress={referenceUploadProgress.progress} />}
      {editing && !previewMode && !referenceUploadProgress && <p className={styles.finePrint} role="status">{statusMessage || 'Generating your edit…'} {pendingDescription}</p>}
      {imageState.error && <p className={styles.errorPanel} role="alert">{imageState.error}</p>}
      {mode === 'layerize' && <EditorLayerizePanel scope={layerizeScope} versions={versions} version={version} disabled={editing}
        onVersion={setViewId} onPreview={setLayerPreview} />}
      {(mode === 'select' || mode === 'mask') && <>
        {!selected ? <>
          <div className={styles.panelHeading}><h2>Select</h2>{!analyzing && !checkingAnalysis && (previewMode || currentAnalysis) && <span>{displayAsset.objects.length} items</span>}</div>
          {(previewMode || currentAnalysis) && <p className={styles.panelHelp}>Choose an item here or directly on the image.</p>}
          {!imageState.ready ? null : analyzing ? <div className={styles.scanning} role="status"><LoaderCircle className={styles.spin} size={23} /><strong>Loading object selections…</strong><span>{previewMode ? 'Preparing sample selections' : 'Preparing this image version'}</span>{[0,1,2,3].map(i => <div className={styles.skeleton} key={i} />)}</div>
            : checkingAnalysis ? <p className={styles.finePrint} role="status">Loading saved selections…</p>
            : analysisError ? <div className={styles.errorPanel} role="alert"><p>{analysisError}</p><button onClick={() => requestAnalysis(failedAnalysis.current?.versionId === version.id && failedAnalysis.current.refresh === true, failedAnalysis.current?.versionId === version.id && failedAnalysis.current.cacheOnly === true)}>Try again</button></div>
            : !previewMode && !currentAnalysis ? <div className={styles.scanPrompt}><RefreshCw size={25} /><p>Your edit is saved. Scan this version only when you want to make another change.</p><button disabled={editing} onClick={() => requestAnalysis(false)}>Re-scan to edit more</button></div>
            : displayAsset.objects.length === 0 ? <div className={styles.errorPanel}><p>No editable objects were found in this image.</p><button onClick={() => requestAnalysis(true)}>Analyze again</button></div>
            : <div className={styles.objectList}>{displayAsset.objects.map(object => <button key={object.id} className={styles.objectCard}
              onClick={() => choose(object.id)} onMouseEnter={() => setHoverId(object.id)} onMouseLeave={() => setHoverId(undefined)} onFocus={() => setHoverId(object.id)} onBlur={() => setHoverId(undefined)}>
              <div className={styles.objectThumb}><EditorImage asset={displayAsset} version={version} crop={object.crop} /></div>
              <div className={styles.objectCopy}><strong>{object.label}</strong><span>{object.description}</span><i style={{ background: version.colors[object.id] ?? object.color }} /></div><ChevronRight size={15} />
            </button>)}</div>}
        </> : <>
          <div className={styles.detailHeading}>{mode !== 'mask' && <button className={styles.iconButton} aria-label="Back to objects" disabled={editing} onClick={() => { setSelectedId(undefined); setHoverId(undefined); }}><ArrowLeft size={20} /></button>}<h2>{mode === 'mask' ? 'Mask' : selected.label}</h2></div>
          <p className={styles.panelHelp}>{mode === 'mask' ? 'Brush over the area you want to change, then describe your edit. Everything outside the edit area stays intact.' : previewMode ? 'Only this selection will change.' : refining ? 'Refining selection… Finding the edges before applying your edit.' : 'Describe your change. We’ll refine this area when you generate; everything outside the edit area is preserved.'}</p>
          {mode === 'mask' ? <BrushMaskControls brush={brush} disabled={editing || !imageState.ready} /> : <>
          <div className={styles.selectedCard}><EditorImage asset={displayAsset} version={version} crop={selected.crop} /><span>{selected.description}</span></div>
          <label className={styles.sectionLabel}>Recolor</label>
          <div className={styles.swatches}>{COLORS.map(value => <button key={value} disabled={editing} aria-label={`Choose ${value}`} aria-pressed={value === color} style={{ background: value }} onClick={() => { setColor(value); setPrompt(`Change the ${selected.label.toLowerCase()} to ${value}. Keep its texture and lighting.`); }}>{value === color && <Check size={15} />}</button>)}
            <button className={styles.rainbow} aria-label="Custom color" disabled={editing} aria-expanded={picker} onClick={() => setPicker(!picker)} />
          </div>
          {picker && <div className={styles.colorPicker}><label>Custom color<input aria-label="Custom edit color" type="color" value={color} onChange={event => { setColor(event.target.value); setPrompt(`Change the ${selected.label.toLowerCase()} to ${event.target.value}. Keep its texture and lighting.`); }} /></label><span>{color.toUpperCase()}</span><button className={styles.iconButton} aria-label="Close color picker" onClick={() => setPicker(false)}><Check size={18} /></button></div>}
          </>}
          <label htmlFor="item-edit-prompt" className={styles.sectionLabel}>Type your edits</label>
          <div className={styles.composer}>
            {!!references.length && <div className={styles.references} aria-label="Reference images">{references.map((reference, referenceIndex) => <div key={reference.id} className={styles.reference}>
              <img src={reference.url} alt={`@${taggable[referenceIndex].label}: ${reference.file.name}`} />
              <span className={styles.referenceTag}>@{taggable[referenceIndex].label}</span>
              <button aria-label={`Remove @${taggable[referenceIndex].label}`} disabled={editing || preparingReferences} onClick={() => removeReference(reference)}><X size={12} /></button>
            </div>)}</div>}
            <ReactFlowProvider><PromptEditor id="item-edit-prompt" textareaRef={promptInput} className={styles.promptEditor}
              value={prompt} tags={livePromptTags} taggable={taggable} disabled={editing || preparingReferences}
              placeholder={`Describe the changes to ${selected.label.toLowerCase()}. Type @ to reference an image…`}
              emptyHint="Add a reference image with + to tag it here." portalContainer={portalContainer}
              onChange={({ prompt, tags }) => { setPrompt(prompt); setPromptTags(tags); }} /></ReactFlowProvider>
            <div className={styles.composerActions}><button className={styles.iconButton} aria-label="Add reference images" title={`Add reference images (${references.length}/${MAX_IMAGE_EDITOR_REFERENCES})`} disabled={editing || preparingReferences || references.length >= MAX_IMAGE_EDITOR_REFERENCES} onClick={() => file.current?.click()}><Plus size={21} /></button><span>Nano Banana 3</span><button className={styles.send} aria-label={previewMode ? "Preview edit" : "Generate edit"} title={previewMode ? "Preview edit" : "Generate edit"} disabled={!imageState.ready || (mode === 'mask' && !brush.hasPaint) || prompt.trim().length < 3 || editing || preparingReferences || !!missingTags.length} onClick={() => void generate()}>{editing || preparingReferences ? <LoaderCircle className={styles.spin} size={19} /> : <ArrowUp size={21} />}</button></div>
          </div>
          <input ref={file} type="file" accept="image/png,image/jpeg,image/webp" multiple hidden disabled={editing || preparingReferences} onChange={event => { const images = Array.from(event.target.files ?? []); event.target.value = ''; void addReferences(images); }} />
          {preparingReferences && <p className={styles.referenceProgress} role="status"><LoaderCircle size={13} className={styles.spin} />{referenceProgress || 'Preparing reference images…'}</p>}
          {!!missingTags.length && <p className={styles.referenceError} role="alert">{missingTags.map(tag => `@${tag.label}`).join(', ')} {missingTags.length === 1 ? 'is' : 'are'} missing. Remove the tag or choose a reference with @.</p>}
          <p className={styles.finePrint}>{previewMode ? 'Preview edits show sample color changes. Your image and reference stay on this device.' : 'Your original image is preserved. A new version is saved for each edit.'}</p>
          {!previewMode && <p className={styles.finePrint}>Estimated edit cost <FalCostEstimate input={{ endpoint: 'google/nano-banana-3/edit', prompt, resolution: '2K', aspectRatio: 'auto', outputCount: 1, referenceImageCount: references.length + 1 }} description={`Estimated Nano Banana 3 cost for a 2K edit.${mode === 'select' ? ' Object selection is billed separately.' : ''} Actual cost may vary.`} unavailableText="unavailable" /></p>}
          {error && <p className={styles.errorPanel} role="alert">{error}</p>}
        </>}
      </>}
      {mode === 'history' && <>
        <div className={styles.panelHeading}><h2>Versions</h2><span>{versions.length}</span></div><p className={styles.panelHelp}>{outputDescription}</p>
        <div className={styles.versionList}>{[...versions].reverse().map(item => <div className={`${styles.versionCard} ${item.id === version.id ? styles.activeVersion : ''}`} key={item.id}>
          <button className={styles.versionSelect} disabled={editing} aria-label={`View ${item.label}`} onClick={() => setViewId(item.id)}><div className={styles.versionThumb}><EditorImage asset={displayAsset} version={item} /></div><div><strong>{item.label}</strong><span>{item.prompt || 'Your original generation'}</span>{item.id === effective.id && <small><Check size={10} />{outputLabel}</small>}</div></button>
          <button className={`${styles.iconButton} ${item.id === favoriteId ? styles.favorited : ''}`} disabled={editing} aria-label={`${item.id === favoriteId ? 'Unfavorite' : 'Favorite'} ${item.label}`} aria-pressed={item.id === favoriteId} onClick={() => onFavorite(item.id === favoriteId ? undefined : item.id)}><Heart size={16} fill={item.id === favoriteId ? 'currentColor' : 'none'} /></button>
        </div>)}</div>
      </>}
      {mode === 'compare' && <>
        <h2>Before & after</h2><p className={styles.panelHelp}>Your original image, compared with any edit. Drag the divider to explore.</p>
        <label className={styles.sectionLabel}>Compare original with</label>
        <div className={styles.compareVersions}>{versions.slice(1).map(item => <button disabled={editing} aria-pressed={item.id === version.id} key={item.id} onClick={() => setViewId(item.id)}>{item.label}{favoriteId === item.id && <Heart size={13} fill="currentColor" />}</button>)}</div>
      </>}
    </aside>

    <main className={styles.stage}>
      <div className={styles.imageViewport}>
      <div ref={imageScroll} className={styles.imageScroll}>
        <div className={styles.imageSizer} style={frameSize ? { width: frameSize.width * zoom, height: frameSize.height * zoom } : undefined}>
        <div ref={imageFrame} className={`${styles.imageFrame} ${imageState.visible ? styles.imageVisible : ''} ${mode === 'select' ? styles.perspective : ''}`} style={{ '--zoom': zoom, ...(frameSize ? { width: frameSize.width, height: frameSize.height, aspectRatio: 'auto' } : {}) } as CSSProperties}>
          <EditorImage className={visibleLayer ? styles.layerizeImage : undefined} asset={displayAsset} version={visibleLayer ? { ...version, label: `${version.label} · ${visibleLayer.label}`, imageUrl: visibleLayer.url } : version} />
          {mode === 'mask' && imageState.ready && <BrushMaskCanvas key={version.id} brush={brush} disabled={editing} />}
          {mode === 'select' && !analyzing && !editing && <>
            <svg className={styles.selectionOutline} viewBox="0 0 1000 1000" preserveAspectRatio="none" aria-hidden="true">
              {highlighted && (highlighted.outline ? <path d={highlighted.outline} /> : <rect className={styles.objectBounds} x={highlighted.crop.x * 10} y={highlighted.crop.y * 10} width={highlighted.crop.width * 10} height={highlighted.crop.height * 10}/>)}</svg>
            {displayAsset.objects.map(object => <button key={object.id} className={`${styles.hotspot} ${object.id === selectedId ? styles.selectedHotspot : ''}`}
              style={{ left: `${object.point.x}%`, top: `${object.point.y}%` }} aria-label={`Select ${object.label}`} title={object.label}
              onMouseEnter={() => setHoverId(object.id)} onMouseLeave={() => setHoverId(undefined)} onClick={() => choose(object.id)}><span /><em>{object.label}</em></button>)}
          </>}
          {mode === 'compare' && <>
            <div className={styles.before} style={{ clipPath: `inset(0 ${100 - comparison}% 0 0)` }}><EditorImage asset={displayAsset} version={versions[0]} /></div>
            <span className={styles.beforeLabel}>Original</span><span className={styles.afterLabel}>{version.label}</span>
            <div className={styles.divider} style={{ left: `${comparison}%` }}><span>↔</span></div>
            <input className={styles.compareRange} type="range" min="0" max="100" value={comparison} aria-label="Original versus selected version" onChange={event => setComparison(Number(event.target.value))} />
          </>}
          {mode === 'select' && refining && showRefinement && selected && <>
            <svg className={styles.refiningSelection} viewBox="0 0 1000 1000" preserveAspectRatio="none" aria-hidden="true">
              <g className={styles.refiningGlow}>{selected.outline ? <path d={selected.outline} /> : <rect x={selected.crop.x * 10} y={selected.crop.y * 10} width={selected.crop.width * 10} height={selected.crop.height * 10} rx="12" />}</g>
            </svg>
            <div className={styles.refiningStatus} role="status"><span aria-hidden="true" />Refining selection…</div>
          </>}
          {imageState.ready && ((editing && !refining) || (mode === 'select' && analyzing)) && <div className={styles.busyImage}><div className={styles.scanLine} /><span><LoaderCircle size={16} className={styles.spin} />{editing ? previewMode ? 'Creating preview…' : statusMessage || 'Generating edit…' : 'Loading object selections…'}</span></div>}
        </div>
        </div>
      </div>
      </div>
      <div className={styles.imageEdges} aria-hidden="true" />
      <div className={styles.imageToolbar}><span>{version.label}{visibleLayer && ` · ${visibleLayer.label}`}{favorite && <Heart size={12} fill="currentColor" />}</span><button aria-label="Zoom out" disabled={zoom <= 0.8} onClick={() => setZoom(Math.max(.8, zoom - .2))}><ZoomOut size={16} /></button><button onClick={() => setZoom(1)} aria-label="Fit image">{Math.round(zoom * 100)}%</button><button aria-label="Zoom in" disabled={zoom >= 1.8} onClick={() => setZoom(Math.min(1.8, zoom + .2))}><ZoomIn size={16} /></button></div>
    </main>
    <footer className={styles.footer}><span><Sparkles size={14} />{versions.length > 1 ? `${versions.length - 1} saved edit${versions.length > 2 ? 's' : ''}` : 'Your original is always preserved'}</span><span className={styles.outputStatus}><Check size={14} />{outputLabel}: <strong>{effective.label}</strong><span>{favoriteId ? 'Favorite' : versions.length > 1 ? 'Latest edit' : 'Original'}</span></span></footer>
  </div>, document.body);
}
