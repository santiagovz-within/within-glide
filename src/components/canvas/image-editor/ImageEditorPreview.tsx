'use client';

/* eslint-disable @next/next/no-img-element -- Local reference previews use browser object URLs. */

import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties } from 'react';
import { createPortal } from 'react-dom';
import { ReactFlowProvider } from '@xyflow/react';
import { ArrowLeft, ArrowUp, Check, ChevronRight, Columns2, Heart, History, LoaderCircle, MoreHorizontal, MousePointer2, Plus, Redo2, RefreshCw, Sparkles, Undo2, X, ZoomIn, ZoomOut } from 'lucide-react';
import type { PromptTag } from '@/types';
import { imageTagLabel, labelInputsForTags, missingPromptTags, reconcileMediaPromptTags, syncTagsWithText } from '@/lib/promptTags';
import { MAX_IMAGE_EDITOR_REFERENCES } from '@/lib/imageEditorReferences';
import { processImageFile } from '@/lib/utils/imageProcessing';
import { EditorImage } from './EditorImage';
import { blockImageEditorBrowserZoom } from './browserZoom';
import { useEditorImageTilt } from './useEditorImageTilt';
import FalCostEstimate from '../nodes/FalCostEstimate';
import { PromptEditor } from '../nodes/PromptEditor';
import { effectiveEditorVersion, type EditorAnalysis, type EditorSelection, type ImageEditorPreviewProps } from './types';
import styles from './ImageEditorPreview.module.css';

const COLORS = ['#e5d9bc', '#896b5f', '#727e64', '#3c526f', '#b66f55', '#323130', '#f4f1e9'];
interface EditorReference { id: string; file: File; url: string }

/** The same presentation supports the approved preview and real tracked edits. */
export function ImageEditorPreview({ asset, versions, favoriteId, onFavorite, onCreateVersion, onClose,
  previewMode = true, onAnalyze, onSelectObject, pending = false, statusMessage, recoveryError, onRetryRecovery,
}: ImageEditorPreviewProps) {
  const effective = effectiveEditorVersion(versions, favoriteId);
  const [viewId, setViewId] = useState(effective.id);
  const [mode, setMode] = useState<'select' | 'compare' | 'history'>('select');
  const [analyzing, setAnalyzing] = useState(true);
  const [selectedId, setSelectedId] = useState<string>();
  const [hoverId, setHoverId] = useState<string>();
  const [prompt, setPrompt] = useState('');
  const [promptTags, setPromptTags] = useState<PromptTag[]>([]);
  const [color, setColor] = useState(COLORS[2]);
  const [picker, setPicker] = useState(false);
  const [menu, setMenu] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [zoom, setZoom] = useState(1);
  const [comparison, setComparison] = useState(50);
  const [references, setReferences] = useState<EditorReference[]>([]);
  const [preparingReferences, setPreparingReferences] = useState(false);
  const [referenceProgress, setReferenceProgress] = useState('');
  const [analysis, setAnalysis] = useState<{ versionId: string; result: EditorAnalysis }>();
  const [analysisError, setAnalysisError] = useState('');
  const [analysisRetry, setAnalysisRetry] = useState(0);
  const requestedAnalysis = useRef<{ versionId: string; refresh: boolean } | undefined>(undefined);
  const failedAnalysis = useRef<{ versionId: string; refresh: boolean } | undefined>(undefined);
  const [selection, setSelection] = useState<{ versionId: string; objectId: string; result: EditorSelection }>();
  const [selecting, setSelecting] = useState(false);
  const [showRefinement, setShowRefinement] = useState(false);
  const [selectionError, setSelectionError] = useState('');
  const [selectionRetry, setSelectionRetry] = useState(0);
  const [naturalSize, setNaturalSize] = useState({ width: asset.width ?? 1000, height: asset.height ?? 1000 });
  const [frameSize, setFrameSize] = useState<{ width: number; height: number }>();
  const imageScroll = useRef<HTMLDivElement>(null);
  const imageFrame = useRef<HTMLDivElement>(null);
  const mounted = useRef(true);
  const wasPending = useRef(pending);
  const maskId = useId();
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
  const index = versions.indexOf(version);
  const currentAnalysis = analysis?.versionId === version.id ? analysis.result : undefined;
  const displayAsset = previewMode ? asset : { ...asset, ...naturalSize, ...currentAnalysis, objects: currentAnalysis?.objects ?? [] };
  const selected = displayAsset.objects.find(item => item.id === selectedId);
  const highlighted = displayAsset.objects.find(item => item.id === hoverId || (!hoverId && item.id === selectedId));
  const currentSelection = selection?.versionId === version.id && selection.objectId === selectedId ? selection.result : undefined;
  const editing = busy || pending;
  const taggable = labelInputsForTags(references.map((reference, portIndex) => ({
    label: imageTagLabel(portIndex), portIndex, edgeId: reference.id, sourceNodeId: reference.id, url: reference.url,
  })), promptTags);
  const livePromptTags = syncTagsWithText(prompt, promptTags, taggable);
  const missingTags = missingPromptTags(livePromptTags, taggable);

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
    const image = new window.Image();
    image.onload = () => { if (image.naturalWidth && image.naturalHeight) setNaturalSize({ width: image.naturalWidth, height: image.naturalHeight }); };
    image.src = asset.originalUrl;
    return () => { image.onload = null; };
  }, [asset.originalUrl]);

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
    const controller = new AbortController();
    let timer: number | undefined;
    void (async () => {
      await Promise.resolve();
      if (controller.signal.aborted) return;
      // Consume explicit refresh only for this request, never a later mode/version.
      const refresh = requestedAnalysis.current?.versionId === version.id && requestedAnalysis.current.refresh;
      requestedAnalysis.current = undefined; failedAnalysis.current = undefined;
      setSelectedId(undefined); setHoverId(undefined); setSelection(undefined); setAnalysisError(''); setAnalysis(undefined);
      setAnalyzing(true);
      if (previewMode) {
        timer = window.setTimeout(() => setAnalyzing(false), 1100);
        return;
      }
      try {
        if (!onAnalyze) throw new Error('Image analysis is unavailable. Close the editor and try again.');
        const result = await onAnalyze(version, controller.signal, { refresh });
        if (!controller.signal.aborted) setAnalysis({ versionId: version.id, result });
      } catch (error) {
        if (!controller.signal.aborted) {
          failedAnalysis.current = { versionId: version.id, refresh };
          setAnalysisError(error instanceof Error ? error.message : 'Could not analyze this image.');
        }
      } finally { if (!controller.signal.aborted) setAnalyzing(false); }
    })();
    return () => { clearTimeout(timer); controller.abort(); };
    // Analysis is tied to image identity, rather than signed URL refreshes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [version.id, mode, previewMode, onAnalyze, analysisRetry]);

  useEffect(() => {
    if (previewMode || !selected || !onSelectObject) return;
    const controller = new AbortController();
    let indicator: number | undefined;
    void (async () => {
      await Promise.resolve();
      if (controller.signal.aborted) return;
      setSelecting(true); setShowRefinement(false); setSelection(undefined); setSelectionError('');
      // A warm selection should appear immediately, without flashing a loading animation.
      indicator = window.setTimeout(() => { if (!controller.signal.aborted) setShowRefinement(true); }, 250);
      try {
        const result = await onSelectObject(version, selected, controller.signal);
        if (!controller.signal.aborted) setSelection({ versionId: version.id, objectId: selected.id, result });
      } catch (error) {
        if (!controller.signal.aborted) setSelectionError(error instanceof Error ? error.message : 'Could not select this object.');
      } finally {
        clearTimeout(indicator);
        if (!controller.signal.aborted) { setSelecting(false); setShowRefinement(false); }
      }
    })();
    return () => { clearTimeout(indicator); controller.abort(); };
    // Refreshing a signed image URL must not purchase another segmentation.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selected?.id, version.id, onSelectObject, previewMode, selectionRetry]);

  function choose(id: string) { if (editing) return; setSelectedId(id); setPrompt(''); setPromptTags([]); setPicker(false); setError(''); setSelectionError(''); }
  function requestAnalysis(refresh: boolean) {
    if (editing || (mode === 'select' && analyzing)) return;
    requestedAnalysis.current = { versionId: version.id, refresh };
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
    if (!selected || editing || preparing.current || missingTags.length || prompt.trim().length < 3 || (!previewMode && !currentSelection)) return;
    setBusy(true); setError('');
    try {
      const reconciled = reconcileMediaPromptTags(prompt, livePromptTags, taggable);
      const id = await onCreateVersion({ baseVersionId: version.id, prompt: prompt.trim(), promptTags: reconciled?.tags ?? livePromptTags,
        objectId: selected.id, color, selection: currentSelection, referenceFiles: references.map(reference => reference.file) });
      if (mounted.current) {
        setViewId(id); setPrompt(''); setPromptTags([]); setMenu(false); setReferences([]);
        referenceUrls.current.forEach(url => URL.revokeObjectURL(url)); referenceUrls.current.clear();
      }
    } catch (error) {
      if (mounted.current) {
        setError(error instanceof Error ? error.message : 'The edit could not be saved. Try again.');
        if (!previewMode) {
          setSelection(undefined);
          setSelectionError('Refresh the selection before trying another edit.');
        }
      }
    }
    finally { if (mounted.current) setBusy(false); }
  }
  const favorite = version.id === favoriteId;
  const canCompare = versions.length > 1;

  return createPortal(<div ref={mountDialog} className={`${styles.editor} nodrag nopan nowheel`} role="dialog" aria-modal="true" aria-label={previewMode ? "Image editor preview" : "Image editor"} tabIndex={-1}
    onPointerDown={event => event.stopPropagation()} onClick={event => event.stopPropagation()} onWheel={event => event.stopPropagation()}
    onKeyDown={event => {
      event.stopPropagation();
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
        <button className={styles.iconButton} aria-label="Back to canvas" title="Back to canvas" disabled={previewMode && editing} onClick={onClose}><ArrowLeft size={21} /></button>
        <div><strong>Image editor</strong><span>{asset.model} <span className={styles.dot}>·</span> Editing with Nano Banana 3</span></div>
      </div>
      {previewMode && <span className={styles.previewBadge}>UI preview <i /> No AI calls</span>}
      <div className={styles.actions}>
        <button className={styles.iconButton} title="Previous version" aria-label="Previous version" disabled={index === 0 || editing} onClick={() => setViewId(versions[index - 1].id)}><Undo2 size={19} /></button>
        <button className={styles.iconButton} title="Next version" aria-label="Next version" disabled={index === versions.length - 1 || editing} onClick={() => setViewId(versions[index + 1].id)}><Redo2 size={19} /></button>
        <button className={`${styles.iconButton} ${favorite ? styles.favorited : ''}`} title={favorite ? 'Remove favorite' : 'Favorite this version'} aria-label={favorite ? 'Remove favorite' : 'Favorite this version'} aria-pressed={favorite} disabled={editing}
          onClick={() => onFavorite(favorite ? undefined : version.id)}><Heart size={19} fill={favorite ? 'currentColor' : 'none'} /></button>
        <button className={styles.iconButton} title="More options" aria-label="More options" aria-expanded={menu} disabled={editing} onClick={() => setMenu(!menu)}><MoreHorizontal size={21} /></button>
        {menu && <div className={styles.menu}>
          <button onClick={() => { onFavorite(favorite ? undefined : version.id); setMenu(false); }}><Heart size={16} />{favorite ? 'Remove favorite' : 'Favorite this version'}</button>
          <button onClick={() => { setMode('history'); setMenu(false); }}><History size={16} />View all versions</button>
          <button disabled={!canCompare || editing} onClick={() => { compare(); setMenu(false); }}><Columns2 size={16} />Compare with original</button>
          <button disabled={editing || (mode === 'select' && analyzing)} onClick={() => requestAnalysis(true)}><RefreshCw size={16} />Refresh objects</button>
        </div>}
      </div>
    </header>

    <nav className={styles.rail} aria-label="Editing tools">
      <button aria-label="Select objects" title="Select objects" aria-pressed={mode === 'select'} disabled={editing} onClick={() => setMode('select')}><MousePointer2 size={22} /><span>Select</span></button>
      <button aria-label="Compare with original" title="Compare with original" aria-pressed={mode === 'compare'} disabled={!canCompare || editing} onClick={compare}><Columns2 size={22} /><span>Compare</span></button>
      <button aria-label="Version history" title="Version history" aria-pressed={mode === 'history'} disabled={editing} onClick={() => setMode('history')}><History size={22} /><span>Versions</span></button>
    </nav>

    <aside className={styles.sidebar}>
      {recoveryError && <div className={styles.errorPanel} role="alert"><p>{recoveryError}</p>{onRetryRecovery && <button onClick={onRetryRecovery}>Check status</button>}</div>}
      {editing && !previewMode && <p className={styles.finePrint} role="status">{statusMessage || 'Generating your edit…'} You can return to the canvas while it finishes.</p>}
      {mode === 'select' && <>
        {!selected ? <>
          <div className={styles.panelHeading}><h2>Select</h2>{!analyzing && <span>{displayAsset.objects.length} items</span>}</div>
          <p className={styles.panelHelp}>Choose an item here or directly on the image.</p>
          {analyzing ? <div className={styles.scanning} role="status"><LoaderCircle className={styles.spin} size={23} /><strong>Loading object selections…</strong><span>{previewMode ? 'Preparing sample selections' : 'Preparing this image version'}</span>{[0,1,2,3].map(i => <div className={styles.skeleton} key={i} />)}</div>
            : analysisError ? <div className={styles.errorPanel} role="alert"><p>{analysisError}</p><button onClick={() => requestAnalysis(failedAnalysis.current?.versionId === version.id && failedAnalysis.current.refresh)}>Try again</button></div>
            : displayAsset.objects.length === 0 ? <div className={styles.errorPanel}><p>No editable objects were found in this image.</p><button onClick={() => requestAnalysis(true)}>Analyze again</button></div>
            : <div className={styles.objectList}>{displayAsset.objects.map(object => <button key={object.id} className={styles.objectCard}
              onClick={() => choose(object.id)} onMouseEnter={() => setHoverId(object.id)} onMouseLeave={() => setHoverId(undefined)} onFocus={() => setHoverId(object.id)} onBlur={() => setHoverId(undefined)}>
              <div className={styles.objectThumb}><EditorImage asset={displayAsset} version={version} crop={object.crop} /></div>
              <div className={styles.objectCopy}><strong>{object.label}</strong><span>{object.description}</span><i style={{ background: version.colors[object.id] ?? object.color }} /></div><ChevronRight size={15} />
            </button>)}</div>}
        </> : <>
          <div className={styles.detailHeading}><button className={styles.iconButton} aria-label="Back to objects" disabled={editing} onClick={() => { setSelectedId(undefined); setHoverId(undefined); }}><ArrowLeft size={20} /></button><h2>{selected.label}</h2></div>
          <p className={styles.panelHelp}>{previewMode ? 'Only this selection will change.' : selecting ? 'Refining selection… You can write your edits while we find its edges.' : currentSelection ? 'The highlighted area will change. Everything outside it is preserved.' : 'Review the selection before generating.'}</p>
          {selectionError && <div className={styles.errorPanel} role="alert"><p>{selectionError}</p><button disabled={editing} onClick={() => setSelectionRetry(value => value + 1)}>Retry selection</button></div>}
          <div className={styles.selectedCard}><EditorImage asset={displayAsset} version={version} crop={selected.crop} /><span>{selected.description}</span></div>
          <label className={styles.sectionLabel}>Recolor</label>
          <div className={styles.swatches}>{COLORS.map(value => <button key={value} disabled={editing} aria-label={`Choose ${value}`} aria-pressed={value === color} style={{ background: value }} onClick={() => { setColor(value); setPrompt(`Change the ${selected.label.toLowerCase()} to ${value}. Keep its texture and lighting.`); }}>{value === color && <Check size={15} />}</button>)}
            <button className={styles.rainbow} aria-label="Custom color" disabled={editing} aria-expanded={picker} onClick={() => setPicker(!picker)} />
          </div>
          {picker && <div className={styles.colorPicker}><label>Custom color<input aria-label="Custom edit color" type="color" value={color} onChange={event => { setColor(event.target.value); setPrompt(`Change the ${selected.label.toLowerCase()} to ${event.target.value}. Keep its texture and lighting.`); }} /></label><span>{color.toUpperCase()}</span><button className={styles.iconButton} aria-label="Close color picker" onClick={() => setPicker(false)}><Check size={18} /></button></div>}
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
            <div className={styles.composerActions}><button className={styles.iconButton} aria-label="Add reference images" title={`Add reference images (${references.length}/${MAX_IMAGE_EDITOR_REFERENCES})`} disabled={editing || preparingReferences || references.length >= MAX_IMAGE_EDITOR_REFERENCES} onClick={() => file.current?.click()}><Plus size={21} /></button><span>Nano Banana 3</span><button className={styles.send} aria-label={previewMode ? "Preview edit" : "Generate edit"} title={previewMode ? "Preview edit" : "Generate edit"} disabled={prompt.trim().length < 3 || editing || preparingReferences || !!missingTags.length || (!previewMode && !currentSelection)} onClick={() => void generate()}>{editing || preparingReferences ? <LoaderCircle className={styles.spin} size={19} /> : <ArrowUp size={21} />}</button></div>
          </div>
          <input ref={file} type="file" accept="image/png,image/jpeg,image/webp" multiple hidden disabled={editing || preparingReferences} onChange={event => { const images = Array.from(event.target.files ?? []); event.target.value = ''; void addReferences(images); }} />
          {preparingReferences && <p className={styles.referenceProgress} role="status"><LoaderCircle size={13} className={styles.spin} />{referenceProgress || 'Preparing reference images…'}</p>}
          {!!missingTags.length && <p className={styles.referenceError} role="alert">{missingTags.map(tag => `@${tag.label}`).join(', ')} {missingTags.length === 1 ? 'is' : 'are'} missing. Remove the tag or choose a reference with @.</p>}
          <p className={styles.finePrint}>{previewMode ? 'Preview edits show sample color changes. Your image and reference stay on this device.' : 'Your original image is preserved. A new version is saved for each edit.'}</p>
          {!previewMode && <p className={styles.finePrint}>Estimated edit cost <FalCostEstimate input={{ endpoint: 'google/nano-banana-3/edit', prompt, resolution: '2K', aspectRatio: 'auto', outputCount: 1, referenceImageCount: references.length + 1 }} description="Estimated Nano Banana 3 cost for a 2K edit. Object selection is billed separately. Actual cost may vary." unavailableText="unavailable" /></p>}
          {error && <p className={styles.errorPanel} role="alert">{error}</p>}
        </>}
      </>}
      {mode === 'history' && <>
        <div className={styles.panelHeading}><h2>Versions</h2><span>{versions.length}</span></div><p className={styles.panelHelp}>Favorite a version to use it on the canvas. Otherwise, the latest edit is used.</p>
        <div className={styles.versionList}>{[...versions].reverse().map(item => <div className={`${styles.versionCard} ${item.id === version.id ? styles.activeVersion : ''}`} key={item.id}>
          <button className={styles.versionSelect} disabled={editing} aria-label={`View ${item.label}`} onClick={() => setViewId(item.id)}><div className={styles.versionThumb}><EditorImage asset={displayAsset} version={item} /></div><div><strong>{item.label}</strong><span>{item.prompt || 'Your original generation'}</span>{item.id === effective.id && <small><Check size={10} />Canvas output</small>}</div></button>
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
        <div ref={imageFrame} className={`${styles.imageFrame} ${mode === 'select' ? styles.perspective : ''}`} style={{ '--zoom': zoom, ...(frameSize ? { width: frameSize.width, height: frameSize.height, aspectRatio: 'auto' } : {}) } as CSSProperties}>
          <EditorImage asset={displayAsset} version={version} />
          {mode === 'select' && !analyzing && !editing && <>
            <svg className={styles.selectionOutline} viewBox="0 0 1000 1000" preserveAspectRatio="none" aria-hidden="true">
              {currentSelection && <><defs><mask id={maskId} maskUnits="userSpaceOnUse" x="0" y="0" width="1000" height="1000" style={{ maskType: 'luminance' }}><image href={currentSelection.maskUrl} width="1000" height="1000" preserveAspectRatio="none"/></mask></defs><rect width="1000" height="1000" fill="#ffc9d9" opacity=".38" mask={`url(#${maskId})`}/></>}
              {!currentSelection && highlighted && !(selecting && showRefinement && selected) && (highlighted.outline ? <path d={highlighted.outline} /> : <rect className={styles.objectBounds} x={highlighted.crop.x * 10} y={highlighted.crop.y * 10} width={highlighted.crop.width * 10} height={highlighted.crop.height * 10}/>)}</svg>
            {selecting && showRefinement && selected && <svg className={styles.refiningSelection} viewBox="0 0 1000 1000" preserveAspectRatio="none" aria-hidden="true">
              <g className={styles.refiningGlow}>{selected.outline ? <path d={selected.outline} /> : <rect x={selected.crop.x * 10} y={selected.crop.y * 10} width={selected.crop.width * 10} height={selected.crop.height * 10} rx="12" />}</g>
            </svg>}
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
          {!editing && mode === 'select' && selecting && showRefinement && selected && <div className={styles.refiningStatus} role="status"><span aria-hidden="true" />Refining selection…</div>}
          {(editing || (mode === 'select' && analyzing)) && <div className={styles.busyImage}><div className={styles.scanLine} /><span><LoaderCircle size={16} className={styles.spin} />{editing ? previewMode ? 'Creating preview…' : statusMessage || 'Generating edit…' : 'Loading object selections…'}</span></div>}
        </div>
        </div>
      </div>
      </div>
      <div className={styles.imageEdges} aria-hidden="true" />
      <div className={styles.imageToolbar}><span>{version.label}{favorite && <Heart size={12} fill="currentColor" />}</span><button aria-label="Zoom out" disabled={zoom <= 0.8} onClick={() => setZoom(Math.max(.8, zoom - .2))}><ZoomOut size={16} /></button><button onClick={() => setZoom(1)} aria-label="Fit image">{Math.round(zoom * 100)}%</button><button aria-label="Zoom in" disabled={zoom >= 1.8} onClick={() => setZoom(Math.min(1.8, zoom + .2))}><ZoomIn size={16} /></button></div>
    </main>
    <footer className={styles.footer}><span><Sparkles size={14} />{versions.length > 1 ? `${versions.length - 1} saved edit${versions.length > 2 ? 's' : ''}` : 'Your original is always preserved'}</span><span className={styles.outputStatus}><Check size={14} />Canvas output: <strong>{effective.label}</strong><span>{favoriteId ? 'Favorite' : versions.length > 1 ? 'Latest edit' : 'Original'}</span></span></footer>
  </div>, document.body);
}
