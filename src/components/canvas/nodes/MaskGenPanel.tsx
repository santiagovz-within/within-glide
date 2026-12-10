'use client';

import { budgetFetch as fetch } from '@/lib/budgetClient';

/* eslint-disable @next/next/no-img-element -- Compare original image pixels without an optimizer crop. */
import { useCallback, useEffect, useRef, useState, type PointerEvent, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { Brush, Download, Maximize2, RotateCcw, Sparkles, X } from 'lucide-react';
import { useFlowStore } from '@/lib/stores/flowStore';
import { MASK_ENDPOINT, MASK_RESOLUTION, mergeMaskVersions, sameMaskImage, type MaskJob, type MaskVersion } from '@/lib/maskGeneration';
import { resolveMediaUrl } from '@/lib/utils/mediaUtils';
import { downloadFromUrl } from '@/lib/utils/download';
import { playSuccessSound } from '@/lib/utils/sound';
import type { ModifyNodeData } from '@/types';
import { MaskEditor } from './MaskEditor';
import { ModelSelect } from './ModelSelect';
import { SendToFigmaButton } from './SendToFigmaButton';
import FalCostEstimate from './FalCostEstimate';
import styles from './MaskGen.module.css';
import glass from './ImageGenerationGlass.module.css';

const MODELS = [{ id: 'nano-banana-3', name: 'Nano Banana 3' }];
const EMPTY_VERSIONS: MaskVersion[] = [];

function useImageUrl(value?: string) {
  const [resolved, setResolved] = useState<{ value: string; url: string }>();
  useEffect(() => {
    let cancelled = false;
    if (value) void resolveMediaUrl(value).then(url => { if (!cancelled) setResolved({ value, url }); }).catch(() => {});
    return () => { cancelled = true; };
  }, [value]);
  return resolved && resolved.value === value ? resolved.url : value?.startsWith('https:') ? value : undefined;
}

export function MaskCompare({ original, result, label }: { original: string; result: string; label: string }) {
  const [position, setPosition] = useState(50);
  const [aspect, setAspect] = useState(1);
  function moveDivider(event: PointerEvent<HTMLDivElement>) {
    const rect = event.currentTarget.getBoundingClientRect();
    setPosition(Math.max(0, Math.min(100, (event.clientX - rect.left) / rect.width * 100)));
  }
  return <div>
    <div className={styles.compare} style={{ aspectRatio: aspect }}
      onPointerDown={event => { if (event.button !== 0) return; event.currentTarget.setPointerCapture(event.pointerId); moveDivider(event); }}
      onPointerMove={event => { if (event.currentTarget.hasPointerCapture(event.pointerId)) moveDivider(event); }}
      onPointerUp={event => { if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId); }}>
      <img src={result} alt={label} draggable={false} />
      <div className={styles.before} style={{ clipPath: `inset(0 ${100 - position}% 0 0)` }}>
        <img src={original} alt="Original before any Mask Gen edits" draggable={false}
          onLoad={event => setAspect(event.currentTarget.naturalWidth / event.currentTarget.naturalHeight)} />
      </div>
      <span className={styles.divider} style={{ left: `${position}%` }} />
      <span className={styles.badge}>Original</span><span className={`${styles.badge} ${styles.afterBadge}`}>{label}</span>
    </div>
    <input className={styles.slider} type="range" min={0} max={100} value={position} aria-label="Before and after comparison"
      aria-valuetext={`${position}% original image`} onChange={event => setPosition(Number(event.target.value))} />
  </div>;
}

function CompareDialog({ original, result, label, children, onClose }: {
  original: string; result: string; label: string; children: React.ReactNode; onClose: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    ref.current?.focus();
    return () => previous?.focus();
  }, []);
  return createPortal(<div className={`${styles.backdrop} nodrag nowheel nopan`} onPointerDown={e => e.stopPropagation()}>
    <div ref={ref} tabIndex={-1} role="dialog" aria-modal="true" aria-label="Compare Mask Gen versions" className={styles.compareModal}
      onKeyDown={event => {
        event.stopPropagation();
        if (event.key === 'Escape') onClose();
        if (event.key === 'Tab') {
          const elements = ref.current!.querySelectorAll<HTMLElement>('button, select, input');
          const first = elements[0], last = elements[elements.length - 1];
          if (event.shiftKey && (document.activeElement === first || document.activeElement === ref.current)) { event.preventDefault(); last.focus(); }
          else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
        }
      }}>
      <div className={styles.modalHeader}><strong>Original vs selected version</strong><button aria-label="Close comparison" onClick={onClose}><X size={18} /></button></div>
      {children}<MaskCompare original={original} result={result} label={label} />
    </div>
  </div>, document.body);
}

export function MaskGenPanel({ id, data, connectedImage, sourceSlotRef, promptSlotRef }: {
  id: string; data: ModifyNodeData; connectedImage?: string;
  sourceSlotRef: RefObject<HTMLDivElement | null>; promptSlotRef: RefObject<HTMLDivElement | null>;
}) {
  const flowId = useFlowStore(state => state.currentFlow?.id);
  const [editorOpen, setEditorOpen] = useState(false);
  const [compareOpen, setCompareOpen] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [checking, setChecking] = useState(true);
  const [recoveryKey, setRecoveryKey] = useState(0);
  const submittingRef = useRef(false);
  const knownVersions = useRef<MaskVersion[]>([]);
  const versions = data.maskVersions ?? EMPTY_VERSIONS;
  const selected = versions.find(version => version.id === data.maskSelectedVersionId);
  const original = data.maskOriginalUrl ?? connectedImage;
  const base = selected?.imageUrl ?? original;
  const originalUrl = useImageUrl(original);
  const baseUrl = useImageUrl(base);
  const drawing = sameMaskImage(data.maskDraft?.baseImageUrl, base) ? data.maskDraft?.drawing : undefined;
  const hasMask = !!drawing?.strokes.some(stroke => stroke.tool === 'brush');
  const busy = submitting || (!!flowId && checking) || !!data.maskPending || !!data.pendingRequestId;
  const versionLabel = selected ? `Version ${versions.findIndex(v => v.id === selected.id) + 1}` : 'Original';
  const changedSource = connectedImage && original && !sameMaskImage(connectedImage, original);

  const patch = useCallback((updates: Partial<ModifyNodeData>, output?: string) => {
    const store = useFlowStore.getState();
    if (store.currentFlow?.id !== flowId || !store.nodes.some(node => node.id === id)) return;
    store.updateNodeData(id, updates);
    if (output) document.dispatchEvent(new CustomEvent('node:image-propagate', { detail: { sourceNodeId: id, imageUrl: output } }));
  }, [id, flowId]);

  // Canvas undo may restore an older node snapshot. Saved generations remain
  // available while the selected version and mask can still be undone normally.
  useEffect(() => {
    const merged = mergeMaskVersions(knownVersions.current, versions);
    knownVersions.current = merged;
    if (merged.length > versions.length) patch({ maskVersions: merged });
  }, [versions, patch]);

  // Adopt the source once. Old Prompt results become a version, never the baseline.
  useEffect(() => {
    if (data.maskOriginalUrl || !connectedImage) return;
    const legacy = !data.maskVersions?.length && data.outputImageUrl && data.mode !== 'mask'
      ? { id: `legacy-${id}`, imageUrl: data.outputImageUrl, originalImageUrl: connectedImage, baseImageUrl: connectedImage,
        prompt: data.prompt ?? '', createdAt: '1970-01-01T00:00:00.000Z' } : undefined;
    patch({ maskOriginalUrl: connectedImage, ...(legacy ? { maskVersions: [legacy], maskSelectedVersionId: legacy.id } : {}) });
  }, [connectedImage, data.maskOriginalUrl, data.maskVersions?.length, data.outputImageUrl, data.mode, data.prompt, id, patch]);

  useEffect(() => {
    if (data.maskOriginalUrl && base && !sameMaskImage(data.outputImageUrl, base)) patch({ outputImageUrl: base }, base);
  }, [data.maskOriginalUrl, data.outputImageUrl, base, patch]);

  // Finish queued edits from the old Prompt tab without losing their results.
  useEffect(() => {
    if (!data.pendingRequestId || !data.pendingEndpoint) return;
    const controller = new AbortController();
    const { signal } = controller;
    async function finishLegacy() {
      try {
        for (let attempt = 0; attempt < 300 && !signal.aborted; attempt++) {
          const response = await fetch(`/api/fal/status/${encodeURIComponent(data.pendingRequestId!)}?endpoint=${encodeURIComponent(data.pendingEndpoint!)}&mediaType=image`, { signal });
          if (!response.ok) throw new Error('Could not recover the previous edit. Check status to retry.');
          const result = await response.json();
          if (signal.aborted) return;
          if (result.status === 'failed') {
            patch({ pendingRequestId: undefined, pendingEndpoint: undefined, status: 'error', errorMessage: result.error }); return;
          }
          if (result.status === 'completed' && result.mediaUrls?.[0]) {
            const latest = useFlowStore.getState().nodes.find(node => node.id === id)?.data as ModifyNodeData | undefined;
            if (!latest) return;
            const original = latest.maskOriginalUrl ?? connectedImage;
            if (!original) throw new Error('Reconnect the original image to recover this edit.');
            const version: MaskVersion = { id: `legacy-${data.pendingRequestId}`, originalImageUrl: original,
              baseImageUrl: original, imageUrl: result.mediaUrls[0], prompt: latest.prompt ?? '', createdAt: new Date().toISOString() };
            patch({ maskVersions: mergeMaskVersions(latest.maskVersions ?? [], [version]), maskSelectedVersionId: version.id,
              maskOriginalUrl: original, outputImageUrl: version.imageUrl, pendingRequestId: undefined, pendingEndpoint: undefined,
              status: 'completed', errorMessage: undefined }, version.imageUrl);
            return;
          }
          await new Promise(resolve => setTimeout(resolve, 3000));
        }
        if (!signal.aborted) throw new Error('The previous edit is still pending. Check status to resume.');
      } catch (error) { if (!signal.aborted) patch({ status: 'error', errorMessage: (error as Error).message }); }
    }
    void finishLegacy();
    return () => controller.abort();
  }, [data.pendingRequestId, data.pendingEndpoint, id, connectedImage, recoveryKey, patch]);

  useEffect(() => {
    if (!flowId) return;
    const controller = new AbortController();
    const { signal } = controller;
    async function recover() {
      await Promise.resolve();
      if (signal.aborted) return;
      setChecking(true);
      let failures = 0;
      try {
        for (let attempt = 0; attempt < 300 && !signal.aborted; attempt++) {
          let jobs: MaskJob[];
          try {
            const response = await fetch(`/api/fal/mask?sourceId=${encodeURIComponent(flowId!)}&nodeId=${encodeURIComponent(id)}`, { signal });
            if (!response.ok) throw new Error('Could not check saved edits. Use Check status to retry.');
            jobs = (await response.json()).jobs;
            for (const job of jobs.filter(job => job.status === 'processing' && job.requestId)) {
              const status = await fetch(`/api/fal/status/${encodeURIComponent(job.requestId!)}?endpoint=${encodeURIComponent(MASK_ENDPOINT)}&mediaType=image`, { signal });
              if (!status.ok) throw new Error('Could not check the edit yet. Use Check status to retry.');
              const result = await status.json();
              if (result.status === 'completed' && result.mediaUrls?.[0]) { job.status = 'completed'; job.imageUrl = result.mediaUrls[0]; }
              if (result.status === 'failed') { job.status = 'failed'; job.errorMessage = result.error; }
            }
            failures = 0;
          } catch (error) {
            if (signal.aborted) return;
            if (++failures >= 5) throw error;
            await new Promise(resolve => setTimeout(resolve, 3000));
            continue;
          }
          if (signal.aborted) return;
          const latest = useFlowStore.getState().nodes.find(node => node.id === id)?.data as ModifyNodeData | undefined;
          if (!latest || useFlowStore.getState().currentFlow?.id !== flowId) return;
          const existing = latest.maskVersions ?? [];
          const completed = jobs.filter((job): job is MaskJob & { imageUrl: string } => job.status === 'completed' && !!job.imageUrl);
          const merged = mergeMaskVersions(existing, completed);
          const unseen = merged.filter(version => !existing.some(old => old.id === version.id)).at(-1);
          const pending = jobs.some(job => job.status === 'processing');
          const newest = [...jobs].sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
          const updates: Partial<ModifyNodeData> = { maskPending: pending };
          if (JSON.stringify(existing) !== JSON.stringify(merged)) updates.maskVersions = merged;
          if (unseen) {
            updates.maskSelectedVersionId = unseen.id; updates.maskOriginalUrl = unseen.originalImageUrl;
            updates.outputImageUrl = unseen.imageUrl;
            updates.maskDraft = unseen.drawing ? { baseImageUrl: unseen.imageUrl, drawing: unseen.drawing } : undefined;
            playSuccessSound();
          }
          if (pending) { updates.status = 'processing'; updates.errorMessage = undefined; }
          else if (newest?.status === 'failed') { updates.status = 'error'; updates.errorMessage = newest.errorMessage ?? 'The mask edit failed. Your previous versions are saved.'; }
          else if (unseen || latest.maskPending) { updates.status = merged.length ? 'completed' : 'idle'; updates.errorMessage = undefined; }
          patch(updates, unseen?.imageUrl);
          setChecking(false);
          if (!pending) return;
          await new Promise(resolve => setTimeout(resolve, 3000));
        }
        if (!signal.aborted) throw new Error('The edit is still pending. Check status to resume without generating again.');
      } catch (error) {
        if (!signal.aborted) patch({ status: 'error', errorMessage: (error as Error).message, maskPending: true });
      } finally { if (!signal.aborted) setChecking(false); }
    }
    void recover();
    return () => controller.abort();
  }, [id, flowId, recoveryKey, patch]);

  function selectVersion(versionId: string) {
    const version = versions.find(candidate => candidate.id === versionId);
    const imageUrl = version?.imageUrl ?? original;
    patch({ maskSelectedVersionId: version?.id, maskOriginalUrl: version?.originalImageUrl ?? original,
      maskDraft: version?.drawing ? { baseImageUrl: version.imageUrl, drawing: version.drawing } : undefined,
      outputImageUrl: imageUrl }, imageUrl);
  }
  async function generate() {
    if (submittingRef.current || busy || !baseUrl || !originalUrl || !drawing || !hasMask || !flowId || (data.prompt ?? '').trim().length < 3) return;
    submittingRef.current = true; setSubmitting(true);
    patch({ status: 'processing', errorMessage: undefined });
    useFlowStore.getState().consumeGcsOnlyEligibility();
    try {
      const response = await fetch('/api/fal/mask', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sourceId: flowId, nodeId: id, versionId: crypto.randomUUID(), imageUrl: baseUrl,
          originalImageUrl: originalUrl, baseVersionId: selected?.id, prompt: data.prompt, drawing }) });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error ?? 'Mask generation failed.');
      patch({ maskPending: true });
      setRecoveryKey(key => key + 1);
    } catch (error) { patch({ status: 'error', errorMessage: (error as Error).message }); }
    finally { submittingRef.current = false; setSubmitting(false); }
  }
  const versionPicker = <select className={styles.select} aria-label="Mask Gen version" value={selected?.id ?? ''}
    disabled={busy} onChange={event => selectVersion(event.target.value)}>
    <option value="">Original image</option>
    {versions.map((version, index) => <option key={version.id} value={version.id}>Version {index + 1}{version.id.startsWith('legacy-') ? ' · previous edit' : ''}</option>)}
  </select>;

  return <div className={`${styles.panel} nodrag nowheel nopan`}>
    <div ref={sourceSlotRef} className={styles.label}><span>Source image</span><span>Original preserved</span></div>
    {!original && <p className={styles.hint}>Connect an image to paint a mask.</p>}
    {changedSource && <div className={styles.notice}><p>A different image is connected. Your original and versions are saved.</p>
      <button className={styles.action} disabled={busy} onClick={() => patch({ maskOriginalUrl: connectedImage,
        maskSelectedVersionId: undefined, maskDraft: undefined, outputImageUrl: connectedImage }, connectedImage)}>Use connected image as original</button></div>}
    <ModelSelect options={MODELS} value="nano-banana-3" onChange={() => {}} disabled compact />
    {versions.length > 0 && <><div className={styles.label}><span>Compare / continue from</span><span>{versions.length} saved</span></div>{versionPicker}</>}
    {originalUrl && baseUrl && <>
      <MaskCompare original={originalUrl} result={baseUrl} label={versionLabel} />
      <button className={styles.action} onClick={() => setCompareOpen(true)}><Maximize2 size={13} />Compare larger</button>
      <button className={styles.action} disabled={busy} onClick={() => setEditorOpen(true)}><Brush size={14} />{hasMask ? 'Edit painted mask' : 'Paint mask'}</button>
      {hasMask && <p className={styles.hint}>Mask saved · Next edit starts from {versionLabel.toLowerCase()}.</p>}
    </>}
    <div ref={promptSlotRef} className={`${glass.glassSurface} ${glass.promptSection} ${glass.promptSurface}`}>
      {data.promptConnected ? <div className={`${glass.glassContent} ${glass.connectedPrompt}`}>Prompt connected</div>
        : <textarea className={`${glass.glassContent} ${glass.promptContent}`} aria-label="Mask edit prompt" rows={3}
          disabled={busy} maxLength={50_000} placeholder="Describe what should change inside the mask…" value={data.prompt ?? ''}
          onChange={event => patch({ prompt: event.target.value })} />}
    </div>
    <p className={styles.hint}>Keeps the original size. Edit quality up to 2K.</p>
    {selected && <p className={styles.versionPrompt} title="Prompt used for this version">{selected.prompt}</p>}
    <button className={`${glass.glassSurface} ${glass.button} ${glass.generateButton}`} onClick={generate}
      disabled={busy || !hasMask || !baseUrl || !flowId || (data.prompt ?? '').trim().length < 3}>
      <span className={`${glass.glassContent} ${glass.buttonContent}`}><Sparkles size={13} />
        {submitting ? 'Preparing mask…' : data.maskPending && data.status === 'processing' ? 'Generating…' : 'Generate version'}
        <FalCostEstimate input={{ endpoint: MASK_ENDPOINT, resolution: MASK_RESOLUTION, prompt: data.prompt, referenceImageCount: 2 }}
          description="Estimated USD cost including approximate image and mask inputs. Reasoning may increase the final charge." />
      </span>
    </button>
    {(data.maskPending || data.pendingRequestId) && data.status === 'error' && <button className={styles.action} disabled={checking || submitting}
      onClick={() => setRecoveryKey(key => key + 1)}><RotateCcw size={13} />Check status</button>}
    {baseUrl && <div className={glass.footerSecondary}><button className={styles.action} onClick={() => downloadFromUrl(baseUrl)}><Download size={13} />Download</button>
      <SendToFigmaButton imageUrl={baseUrl} /></div>}
    {editorOpen && baseUrl && <MaskEditor imageUrl={baseUrl} initial={drawing} onClose={() => setEditorOpen(false)}
      onApply={next => { patch({ maskDraft: { baseImageUrl: base!, drawing: next } }); setEditorOpen(false); }} />}
    {compareOpen && originalUrl && baseUrl && <CompareDialog original={originalUrl} result={baseUrl} label={versionLabel}
      onClose={() => setCompareOpen(false)}>{versionPicker}</CompareDialog>}
  </div>;
}
