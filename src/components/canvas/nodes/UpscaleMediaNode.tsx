'use client';

import { budgetFetch as fetch } from '@/lib/budgetClient';

import { GenerationPreview } from './GenerationPreview';
import { useCanvasGenerationPreview } from '../CanvasGenerationPreview';

import { Position, type NodeProps } from '@xyflow/react';
import { Zap, Maximize2, Download, Film, X, RefreshCw, Check, AlertCircle } from 'lucide-react';
import Image from 'next/image';
import { SendToFigmaButton } from './SendToFigmaButton';
import { downloadFromUrl } from '@/lib/utils/download';
import { playSuccessSound } from '@/lib/utils/sound';
import { useEffect, useRef, useState } from 'react';
import { NodeWrapper } from './NodeWrapper';
import { TypedHandle, PORT_COLORS } from './TypedHandle';
import type {
  UpscaleMediaNodeData, BulkItemResult,
} from '@/types';
import { UPSCALE_MODELS, FAL_MODELS, FAL_NODE_ENDPOINTS, getUpscaleVariantConfig, resolveUpscaleVariant } from '@/lib/api/models';
import { ModelSelect } from './ModelSelect';
import { NodeSelect } from './NodeSelect';
import { useFlowStore } from '@/lib/stores/flowStore';
import { getNodeMediaUrls, getSourceMediaType } from '../mediaOutputs';
import { CanvasImage, CanvasVideo } from '@/components/canvas/CanvasMedia';
import { cn } from '@/lib/utils/cn';
import glassStyles from './ImageGenerationGlass.module.css';
import { useMediaMetadata } from '@/lib/useMediaMetadata';
import FalCostEstimate from './FalCostEstimate';

type Dims = { w: number; h: number };

const VIDEO_SCALE_OPTIONS = [2, 3, 4];
const VIDEO_FPS_OPTIONS: Array<{ label: string; value: number | null }> = [
  { label: 'Off', value: null },
  { label: '24', value: 24 },
  { label: '30', value: 30 },
  { label: '60', value: 60 },
];

const IMAGE_CONCURRENCY = 6;
const VIDEO_CONCURRENCY = 2;
const IMAGE_CAP = 30;
const VIDEO_CAP = 10;

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ── Comparison slider ─────────────────────────────────────────────────────────

function ComparisonSlider({ beforeUrl, afterUrl }: { beforeUrl: string; afterUrl: string }) {
  const [pct, setPct] = useState(50);
  const openPreview = useCanvasGenerationPreview();
  const pointerStart = useRef(0);
  const containerRef = useRef<HTMLDivElement>(null);
  const dragging = useRef(false);
  const [beforeDims, setBeforeDims] = useState<Dims | null>(null);
  const [afterDims,  setAfterDims]  = useState<Dims | null>(null);

  const move = useRef((clientX: number) => {
    if (!containerRef.current) return;
    const { left, width } = containerRef.current.getBoundingClientRect();
    setPct(Math.max(0, Math.min(100, ((clientX - left) / width) * 100)));
  });

  useEffect(() => {
    const onMove = (e: MouseEvent) => { if (dragging.current) move.current(e.clientX); };
    const onUp   = () => { dragging.current = false; };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup',   onUp);
    return () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup',   onUp);
    };
  }, []);

  const dimLabel = (d: Dims | null) => d ? `${d.w}×${d.h}` : '';

  return (
    <>
      <div
        ref={containerRef}
        className="relative overflow-hidden select-none nodrag"
        style={{ cursor: 'col-resize', pointerEvents: 'auto' }}
        role="button"
        tabIndex={0}
        aria-label="View upscaled image details"
        onMouseDown={(e) => { pointerStart.current = e.clientX; dragging.current = true; move.current(e.clientX); e.preventDefault(); }}
        onClick={(event) => {
          if (Math.abs(event.clientX - pointerStart.current) < 4) {
            event.stopPropagation();
            openPreview?.(afterUrl, 'image');
          }
        }}
        onKeyDown={(event) => {
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            event.stopPropagation();
            openPreview?.(afterUrl, 'image');
          }
        }}
      >
        <CanvasImage
          src={afterUrl} alt="After" className="w-full block" style={{ height: 'auto' }}
          onLoad={(e) => { const img = e.currentTarget; setAfterDims({ w: img.naturalWidth, h: img.naturalHeight }); }}
        />
        <CanvasImage
          src={beforeUrl} alt="Before"
          className="absolute inset-0 w-full h-full block"
          fill
          style={{ position: 'absolute', inset: 0, objectFit: 'cover', clipPath: `inset(0 ${100 - pct}% 0 0)` }}
          onLoad={(e) => { const img = e.currentTarget; setBeforeDims({ w: img.naturalWidth, h: img.naturalHeight }); }}
        />
        <div
          className="absolute top-0 bottom-0 w-0.5"
          style={{ left: `${pct}%`, background: 'rgba(255,255,255,0.9)', transform: 'translateX(-50%)', pointerEvents: 'none' }}
        >
          <div
            className="absolute top-1/2 -translate-y-1/2 -translate-x-1/2 rounded-full flex items-center justify-center"
            style={{ width: 22, height: 22, background: 'var(--color-white)', color: 'var(--color-bg-darkest)' }}
          >
            <Maximize2 size={12} />
          </div>
        </div>
        <span className="absolute top-1.5 left-2 text-[10px] font-semibold" style={{ color: 'rgba(255,255,255,0.9)', textShadow: '0 1px 4px rgba(0,0,0,0.9)' }}>Before</span>
        <span className="absolute top-1.5 right-2 text-[10px] font-semibold" style={{ color: 'rgba(255,255,255,0.9)', textShadow: '0 1px 4px rgba(0,0,0,0.9)' }}>After</span>
      </div>
      <div className={glassStyles.rowBetween} style={{ padding: '4px 8px 6px' }}>
        <span className={glassStyles.mediaCaption} style={{ padding: 0 }}>{dimLabel(beforeDims)}</span>
        <span className={glassStyles.mediaCaption} style={{ padding: 0 }}>{dimLabel(afterDims)}</span>
      </div>
    </>
  );
}

// ── Item status dot ───────────────────────────────────────────────────────────

function StatusDot({ status }: { status: BulkItemResult['status'] }) {
  if (status !== 'completed' && status !== 'failed') return null;
  const styles: Record<string, { bg: string; content: React.ReactNode }> = {
    completed: { bg: 'var(--color-success)', content: <Check size={8} color="#fff" /> },
    failed:    { bg: 'var(--color-error)',   content: <AlertCircle size={8} color="#fff" /> },
  };
  const s = styles[status];
  if (!s) return null;
  return (
    <div
      className="absolute bottom-1 right-1 rounded-full flex items-center justify-center"
      style={{ width: 14, height: 14, background: s.bg }}
    >
      {s.content}
    </div>
  );
}

// ── Thumbnail (input item) ────────────────────────────────────────────────────

function ImageThumb({ url, result }: { url: string | undefined; result: BulkItemResult | undefined }) {
  return (
    <div className="relative flex-shrink-0 rounded overflow-hidden nodrag" style={{ width: 56, height: 56 }}>
      {url ? (
        <CanvasImage src={url} alt="" focused={false} fill className="w-full h-full" style={{ objectFit: 'cover' }} />
      ) : (
        <div className="w-full h-full flex items-center justify-center" style={{ background: 'rgba(255,255,255,0.06)' }}>
          <Zap size={14} style={{ opacity: 0.4 }} />
        </div>
      )}
      {result && <StatusDot status={result.status} />}
    </div>
  );
}

function VideoThumb({
  url, result, onClick,
}: { url: string | undefined; result: BulkItemResult | undefined; onClick: () => void }) {
  return (
    <div
      className="relative flex-shrink-0 rounded overflow-hidden nodrag cursor-pointer"
      style={{ width: 56, height: 56 }}
      onClick={onClick}
    >
      {url ? (
        <CanvasVideo
          src={url}
          focused={false}
          muted
          fill
          className="w-full h-full"
          style={{ objectFit: 'cover', pointerEvents: 'none' }}
        />
      ) : (
        <div className="w-full h-full" style={{ background: 'rgba(255,255,255,0.06)' }} />
      )}
      {/* Film icon overlay */}
      <div
        className="absolute inset-0 flex items-center justify-center"
        style={{ background: 'rgba(0,0,0,0.35)' }}
      >
        <Film size={14} color="rgba(255,255,255,0.85)" />
      </div>
      {result && <StatusDot status={result.status} />}
    </div>
  );
}

// ── Result card ───────────────────────────────────────────────────────────────

function ImageResultCard({ result, onRetry }: { result: BulkItemResult; onRetry: () => void }) {
  return (
    <div className="relative overflow-hidden" style={{ aspectRatio: '1', borderRadius: 6, background: 'rgba(255,255,255,0.06)' }}>
      <GenerationPreview
        pending={result.status === 'queued' || result.status === 'processing'}
        failed={result.status === 'failed'}
        resultSrc={result.outputUrl}
        kind="image"
        fill
      >
        {result.status === 'completed' && result.outputUrl ? (
          <>
            <CanvasImage src={result.outputUrl} preview alt="" focused={false} fill className="w-full h-full" style={{ objectFit: 'cover' }} />
            <button
              onClick={() => downloadFromUrl(result.outputUrl!)}
              className="absolute bottom-1 right-1 nodrag"
              style={{
                width: 20, height: 20, borderRadius: 6,
                background: 'rgba(0,0,0,0.6)', display: 'flex', alignItems: 'center', justifyContent: 'center',
              }}
            >
              <Download size={10} color="#fff" />
            </button>
          </>
        ) : result.status === 'failed' ? (
          <div className="w-full h-full flex flex-col items-center justify-center gap-1 p-1">
            <AlertCircle size={14} style={{ color: 'var(--color-error)', flexShrink: 0 }} />
            <button
              onClick={onRetry}
              className="nodrag flex items-center gap-0.5 text-[9px] font-medium px-1.5 py-0.5 rounded"
              style={{ background: 'rgba(255,255,255,0.12)', color: 'rgba(255,255,255,0.75)' }}
            >
              <RefreshCw size={8} />
              Retry
            </button>
          </div>
        ) : (
          <div className="w-full h-full flex items-center justify-center">
            <RefreshCw size={16} className="animate-spin" style={{ color: PORT_COLORS.image }} />
          </div>
        )}
      </GenerationPreview>
    </div>
  );
}

function VideoResultCard({
  result, onRetry,
}: { result: BulkItemResult; onRetry: () => void }) {
  return (
    <div className="relative overflow-hidden" style={{ aspectRatio: '1', borderRadius: 6, background: 'rgba(255,255,255,0.06)' }}>
      <GenerationPreview
        pending={result.status === 'queued' || result.status === 'processing'}
        failed={result.status === 'failed'}
        resultSrc={result.outputUrl}
        kind="video"
        fill
      >
        {result.status === 'completed' && result.outputUrl ? (
          <>
            <div className="w-full h-full">
              <CanvasVideo
                src={result.outputUrl}
                preview
                focused={false}
                muted
                fill
                className="w-full h-full"
                style={{ objectFit: 'cover' }}
              />
              <div className="absolute inset-0 pointer-events-none flex items-center justify-center" style={{ background: 'rgba(0,0,0,0.3)' }}>
                <Film size={14} color="rgba(255,255,255,0.85)" />
              </div>
            </div>
            <button
              onClick={() => downloadFromUrl(result.outputUrl!)}
              className="absolute bottom-1 right-1 nodrag"
              style={{
                width: 20, height: 20, borderRadius: 6,
                background: 'rgba(0,0,0,0.6)', display: 'flex', alignItems: 'center', justifyContent: 'center',
              }}
            >
              <Download size={10} color="#fff" />
            </button>
          </>
        ) : result.status === 'failed' ? (
          <div className="w-full h-full flex flex-col items-center justify-center gap-1 p-1">
            <AlertCircle size={14} style={{ color: 'var(--color-error)', flexShrink: 0 }} />
            <button
              onClick={onRetry}
              className="nodrag flex items-center gap-0.5 text-[9px] font-medium px-1.5 py-0.5 rounded"
              style={{ background: 'rgba(255,255,255,0.12)', color: 'rgba(255,255,255,0.75)' }}
            >
              <RefreshCw size={8} />
              Retry
            </button>
          </div>
        ) : (
          <div className="w-full h-full flex items-center justify-center">
            <RefreshCw size={16} className="animate-spin" style={{ color: PORT_COLORS.video }} />
          </div>
        )}
      </GenerationPreview>
    </div>
  );
}

// ── Main component ────────────────────────────────────────────────────────────

export function UpscaleMediaNode({ data, selected, id }: NodeProps & { data: UpscaleMediaNodeData }) {
  const [isRunning,     setIsRunning]     = useState(false);
  const [doneCount,     setDoneCount]     = useState(0);
  const [expandedUrl,   setExpandedUrl]   = useState<string | null>(null);

  const bulkResultsRef = useRef<BulkItemResult[]>(data.bulkResults ?? []);

  const storeEdges = useFlowStore((state) => state.edges);
  const storeNodes = useFlowStore((state) => state.nodes);

  // ── Derive all inputs from connected edges ──────────────────────────────────

  const incomingEdges = storeEdges.filter((e) => e.target === id && e.targetHandle === 'media');

  const firstIncomingEdge = incomingEdges[0];
  const firstSourceNode = firstIncomingEdge
    ? storeNodes.find((node) => node.id === firstIncomingEdge.source)
    : undefined;
  const sourceMediaType = getSourceMediaType(firstSourceNode, firstIncomingEdge?.sourceHandle);
  const inputMediaType = sourceMediaType === 'audio' ? null : sourceMediaType;

  const inputItems = incomingEdges.map((edge) => {
    const sourceNode = storeNodes.find((n) => n.id === edge.source);
    const url = sourceNode && inputMediaType
      ? getNodeMediaUrls(sourceNode, inputMediaType, edge.sourceHandle)[0]
      : undefined;
    return { url, sourceNodeId: edge.source };
  });

  // Single-item paths use the first item's URL directly.
  const isBulk     = incomingEdges.length > 1;
  const itemCount  = incomingEdges.length;
  const cap        = inputMediaType === 'video' ? VIDEO_CAP : IMAGE_CAP;

  const inputImageUrl = !isBulk && inputMediaType === 'image' ? inputItems[0]?.url : undefined;
  const inputVideoUrl = !isBulk && inputMediaType === 'video' ? inputItems[0]?.url : undefined;
  const inputMetadata = useMediaMetadata(
    inputItems.flatMap(item => item.url ? [item.url] : []),
    inputMediaType,
  );

  // ── Clear stale output when media type switches ─────────────────────────────

  const prevInputMediaTypeRef = useRef<'image' | 'video' | null>(null);

  useEffect(() => {
    const prev = prevInputMediaTypeRef.current;
    if (prev !== null && prev !== inputMediaType) {
      const oldHandle = prev === 'image' ? 'image' : 'video';
      document.dispatchEvent(new CustomEvent('node:remove-source-edges', {
        detail: { nodeId: id, handleId: oldHandle },
      }));
      document.dispatchEvent(new CustomEvent('node:update', {
        detail: {
          nodeId: id,
          data: prev === 'image'
            ? { outputImageUrl: undefined, status: 'idle', bulkResults: undefined }
            : { outputVideoUrl: undefined, status: 'idle', bulkResults: undefined },
        },
      }));
      bulkResultsRef.current = [];
    }
    prevInputMediaTypeRef.current = inputMediaType;
  }, [inputMediaType, id]);

  // ── Image upscale settings ──────────────────────────────────────────────────

  const falModelConfig  = FAL_MODELS[data.model as keyof typeof FAL_MODELS] as unknown as { scaleOptions?: number[] } | undefined;
  const scaleOptions: number[] = falModelConfig?.scaleOptions ?? [2, 4];
  const validScaleFactor = scaleOptions.includes(data.scaleFactor) ? data.scaleFactor : scaleOptions[scaleOptions.length - 1];
  // Sub-model (e.g. Topaz "Standard V2") for image models that expose one
  const variantConfig = getUpscaleVariantConfig(data.model);
  const selectedVariant = resolveUpscaleVariant(data.model, data.modelVariant) ?? variantConfig?.defaultOption;

  // ── Helpers ─────────────────────────────────────────────────────────────────

  function dispatchUpdate(updates: Partial<UpscaleMediaNodeData>) {
    document.dispatchEvent(new CustomEvent('node:update', { detail: { nodeId: id, data: updates } }));
  }

  function handleModelChange(model: string) {
    const cfg  = FAL_MODELS[model as keyof typeof FAL_MODELS] as unknown as { scaleOptions?: number[] } | undefined;
    const opts: number[] = cfg?.scaleOptions ?? [2, 4];
    const clampedScale = opts.includes(data.scaleFactor) ? data.scaleFactor : opts[opts.length - 1];
    // Each model has its own variant list, so fall back to the new model's default.
    dispatchUpdate({ model, scaleFactor: clampedScale, modelVariant: undefined });
  }

  function updateBulkItem(index: number, patch: Partial<BulkItemResult>) {
    bulkResultsRef.current = bulkResultsRef.current.map((r, i) =>
      i === index ? { ...r, ...patch } : r
    );
    dispatchUpdate({ bulkResults: [...bulkResultsRef.current] });
  }

  // ── Single-item image upscale (unchanged from before) ──────────────────────

  async function handleUpscaleImage() {
    if (!inputImageUrl || isRunning) return;
    setIsRunning(true);
    dispatchUpdate({ status: 'processing' });
    useFlowStore.getState().consumeGcsOnlyEligibility();

    try {
      const res = await fetch('/api/fal/upscale', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: data.model,
          imageUrl: inputImageUrl,
          scaleFactor: validScaleFactor,
          modelVariant: selectedVariant,
          sourceType: 'canvas',
          sourceId: useFlowStore.getState().currentFlow?.id,
          nodeId: id,
        }),
      });
      const result = await res.json();
      if (result.mediaUrls?.[0]) {
        dispatchUpdate({ outputImageUrl: result.mediaUrls[0], status: 'completed', errorMessage: undefined });
        playSuccessSound();
        document.dispatchEvent(new CustomEvent('node:image-propagate', {
          detail: { sourceNodeId: id, imageUrl: result.mediaUrls[0] },
        }));
      } else {
        dispatchUpdate({ status: 'error', errorMessage: result.details ?? result.error ?? 'Upscale failed — no output returned.' });
      }
    } catch (err) {
      dispatchUpdate({ status: 'error', errorMessage: err instanceof Error ? err.message : 'Network error — check your connection.' });
    } finally {
      setIsRunning(false);
    }
  }

  // ── Single-item video upscale (unchanged from before) ──────────────────────

  async function handleUpscaleVideo() {
    if (!inputVideoUrl || isRunning) return;
    setIsRunning(true);
    dispatchUpdate({ status: 'processing' });
    useFlowStore.getState().consumeGcsOnlyEligibility();

    try {
      const res = await fetch('/api/fal/video-upscale', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          videoUrl: inputVideoUrl,
          upscaleFactor: data.upscaleFactor ?? 2,
          targetFps: data.targetFps ?? null,
          h264Output: data.h264Output ?? false,
          sourceId: useFlowStore.getState().currentFlow?.id,
          nodeId: id,
        }),
      });
      const result = await res.json();
      if (result.mediaUrls?.[0]) {
        dispatchUpdate({ outputVideoUrl: result.mediaUrls[0], status: 'completed', errorMessage: undefined });
        playSuccessSound();
        document.dispatchEvent(new CustomEvent('node:video-propagate', {
          detail: { sourceNodeId: id, videoUrl: result.mediaUrls[0] },
        }));
        setIsRunning(false);
      } else if (result.requestId) {
        pollVideo(result.requestId);
      } else {
        dispatchUpdate({ status: 'error', errorMessage: result.details ?? result.error ?? 'Video upscale failed — no output returned.' });
        setIsRunning(false);
      }
    } catch (err) {
      dispatchUpdate({ status: 'error', errorMessage: err instanceof Error ? err.message : 'Network error — check your connection.' });
      setIsRunning(false);
    }
  }

  function pollVideo(requestId: string) {
    let attempts = 0;
    const interval = setInterval(async () => {
      attempts++;
      if (attempts > 120) {
        clearInterval(interval);
        dispatchUpdate({ status: 'error', errorMessage: 'Video upscale timed out. The job may still be running — try restarting.' });
        setIsRunning(false);
        return;
      }
      try {
        const res = await fetch(`/api/fal/video-upscale/status/${requestId}`);
        const result = await res.json();
        if (result.status === 'completed' && result.mediaUrls?.[0]) {
          clearInterval(interval);
          dispatchUpdate({ outputVideoUrl: result.mediaUrls[0], status: 'completed', errorMessage: undefined });
          playSuccessSound();
          document.dispatchEvent(new CustomEvent('node:video-propagate', {
            detail: { sourceNodeId: id, videoUrl: result.mediaUrls[0] },
          }));
          setIsRunning(false);
        } else if (result.status === 'failed') {
          clearInterval(interval);
          dispatchUpdate({ status: 'error', errorMessage: result.error ?? 'Video upscale failed on the server.' });
          setIsRunning(false);
        }
      } catch { /* keep polling */ }
    }, 5000);
  }

  // ── Bulk: shared helpers ────────────────────────────────────────────────────

  async function processImageItem(url: string, index: number): Promise<void> {
    updateBulkItem(index, { status: 'processing' });
    useFlowStore.getState().consumeGcsOnlyEligibility();
    try {
      const res = await fetch('/api/fal/upscale', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: data.model,
          imageUrl: url,
          scaleFactor: validScaleFactor,
          modelVariant: selectedVariant,
          sourceType: 'canvas',
          sourceId: useFlowStore.getState().currentFlow?.id,
          nodeId: id,
        }),
      });
      const result = await res.json();
      if (result.mediaUrls?.[0]) {
        updateBulkItem(index, { status: 'completed', outputUrl: result.mediaUrls[0] });
      } else {
        updateBulkItem(index, { status: 'failed', errorMessage: result.details ?? result.error ?? 'Upscale failed.' });
      }
    } catch (err) {
      updateBulkItem(index, { status: 'failed', errorMessage: err instanceof Error ? err.message : 'Network error.' });
    }
  }

  async function processVideoItem(url: string, index: number): Promise<void> {
    updateBulkItem(index, { status: 'processing' });
    useFlowStore.getState().consumeGcsOnlyEligibility();
    try {
      const submitRes = await fetch('/api/fal/video-upscale', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          videoUrl: url,
          upscaleFactor: data.upscaleFactor ?? 2,
          targetFps: data.targetFps ?? null,
          h264Output: data.h264Output ?? false,
          sourceId: useFlowStore.getState().currentFlow?.id,
          nodeId: id,
        }),
      });
      const submitResult = await submitRes.json();

      if (submitResult.mediaUrls?.[0]) {
        // Synchronous result (unlikely for video but handle it)
        updateBulkItem(index, { status: 'completed', outputUrl: submitResult.mediaUrls[0] });
        return;
      }

      if (!submitResult.requestId) {
        updateBulkItem(index, { status: 'failed', errorMessage: submitResult.details ?? submitResult.error ?? 'Submit failed.' });
        return;
      }

      const requestId = submitResult.requestId as string;

      // Poll until done or timed out
      for (let attempt = 0; attempt < 120; attempt++) {
        await delay(5000);
        try {
          const statusRes = await fetch(`/api/fal/video-upscale/status/${requestId}`);
          const statusResult = await statusRes.json();
          if (statusResult.status === 'completed' && statusResult.mediaUrls?.[0]) {
            updateBulkItem(index, { status: 'completed', outputUrl: statusResult.mediaUrls[0] });
            return;
          }
          if (statusResult.status === 'failed') {
            updateBulkItem(index, { status: 'failed', errorMessage: statusResult.error ?? 'Video upscale failed.' });
            return;
          }
        } catch { /* keep polling */ }
      }

      updateBulkItem(index, { status: 'failed', errorMessage: 'Video upscale timed out.' });
    } catch (err) {
      updateBulkItem(index, { status: 'failed', errorMessage: err instanceof Error ? err.message : 'Network error.' });
    }
  }

  // ── Bulk: run batch ─────────────────────────────────────────────────────────

  async function handleBulkUpscale() {
    if (isRunning) return;
    const items = inputItems.filter((item) => item.url);
    if (items.length === 0) return;

    const n = items.length;

    // Initialise per-item state and reset results from previous batch
    const initialResults: BulkItemResult[] = items.map((item) => ({
      inputUrl: item.url!,
      status: 'queued',
    }));
    bulkResultsRef.current = initialResults;
    dispatchUpdate({ bulkResults: [...initialResults], status: 'processing', errorMessage: undefined });
    setIsRunning(true);
    setDoneCount(0);

    const concurrency = inputMediaType === 'video' ? VIDEO_CONCURRENCY : IMAGE_CONCURRENCY;
    let nextIndex = 0;

    async function runWorker() {
      while (nextIndex < n) {
        const i = nextIndex++;
        const url = items[i].url!;
        if (inputMediaType === 'image') {
          await processImageItem(url, i);
        } else {
          await processVideoItem(url, i);
        }
        setDoneCount((c) => c + 1);
      }
    }

    await Promise.all(Array.from({ length: concurrency }, runWorker));

    // Determine overall status
    const results = bulkResultsRef.current;
    const anyCompleted = results.some((r) => r.status === 'completed');
    dispatchUpdate({ status: anyCompleted ? 'completed' : 'error' });

    if (anyCompleted) playSuccessSound();
    setIsRunning(false);
    setDoneCount(0);
  }

  // ── Bulk: retry individual failed item ──────────────────────────────────────

  async function retryItem(index: number) {
    if (isRunning) return;
    const result = data.bulkResults?.[index];
    if (!result || result.status !== 'failed') return;

    // Re-sync the ref from persisted data before making changes
    bulkResultsRef.current = [...(data.bulkResults ?? [])];

    setIsRunning(true);
    const url = result.inputUrl;
    if (inputMediaType === 'image') {
      await processImageItem(url, index);
    } else {
      await processVideoItem(url, index);
    }

    // Re-evaluate overall status
    const anyCompleted = bulkResultsRef.current.some((r) => r.status === 'completed');
    const allDone = bulkResultsRef.current.every((r) => r.status === 'completed' || r.status === 'failed');
    if (allDone) {
      dispatchUpdate({ status: anyCompleted ? 'completed' : 'error' });
      if (anyCompleted) playSuccessSound();
    }
    setIsRunning(false);
  }

  // ── Derived display values ──────────────────────────────────────────────────

  const inputPortType  = inputMediaType === 'video' ? 'video' : inputMediaType === 'image' ? 'image' : 'neutral';
  const outputPortType = inputMediaType === 'video' ? 'video' : inputMediaType === 'image' ? 'image' : 'neutral';
  const outputHandleId = inputMediaType === 'video' ? 'video' : inputMediaType === 'image' ? 'image' : 'media';
  const accentColor    = inputMediaType === 'video' ? PORT_COLORS.video : inputMediaType === 'image' ? PORT_COLORS.image : PORT_COLORS.neutral;

  const upscaleFactor  = data.upscaleFactor ?? 2;
  const pricingEndpoint = inputMediaType === 'video'
    ? FAL_NODE_ENDPOINTS.videoUpscale.endpoint
    : (falModelConfig as { endpoint?: string } | undefined)?.endpoint;
  const pricingJobs = pricingEndpoint
    ? inputItems.flatMap((item) => {
        if (!item.url) return [];
        const metadata = inputMetadata.get(item.url);
        return [{
          endpoint: pricingEndpoint,
          inputMedia: metadata ?? undefined,
          scaleFactor: inputMediaType === 'video' ? upscaleFactor : validScaleFactor,
          modelVariant: inputMediaType === 'video' ? undefined : selectedVariant,
          targetFps: inputMediaType === 'video' ? data.targetFps ?? null : null,
        }];
      })
    : [];
  const hasImageOutput = !isBulk && inputMediaType === 'image' && !!data.outputImageUrl;
  const hasVideoOutput = !isBulk && inputMediaType === 'video' && !!data.outputVideoUrl;

  // Progress label while bulk running
  const bulkDoneCount = isRunning ? doneCount : (data.bulkResults?.filter((r) => r.status === 'completed' || r.status === 'failed').length ?? 0);

  // ── Footer ──────────────────────────────────────────────────────────────────

  const footer = (
    <div className={glassStyles.footerStack}>
      {/* ── Single image ── */}
      {!isBulk && inputMediaType === 'image' && (
        <>
          <button
            onClick={handleUpscaleImage}
            disabled={isRunning || !inputImageUrl}
            className={cn(
              glassStyles.glassSurface,
              glassStyles.button,
              glassStyles.generateButton,
              'transition-opacity disabled:opacity-40 nodrag',
            )}
          >
            <span className={cn(glassStyles.glassContent, glassStyles.buttonContent)}>
              <Image src="/node-icons/icon-generate.svg" alt="" width={11} height={11} aria-hidden />
              {isRunning ? 'Upscaling…' : 'Upscale'}
              <FalCostEstimate input={pricingJobs.length === 1 ? pricingJobs : null} />
            </span>
          </button>
          {hasImageOutput && (
            <div className={glassStyles.footerSecondary}>
              <button
                onClick={() => downloadFromUrl(data.outputImageUrl!)}
                className={cn(
                  glassStyles.glassSurface,
                  glassStyles.button,
                  glassStyles.downloadButton,
                  glassStyles.footerAction,
                  'nodrag transition-opacity hover:opacity-80 active:opacity-60',
                )}
              >
                <span className={cn(glassStyles.glassContent, glassStyles.buttonContent)}>
                  <Download size={12} />
                  Download
                </span>
              </button>
              <SendToFigmaButton imageUrl={data.outputImageUrl} style={{ flex: '1 1 0', minWidth: 0 }} />
            </div>
          )}
        </>
      )}

      {/* ── Single video ── */}
      {!isBulk && inputMediaType === 'video' && (
        <>
          <button
            onClick={handleUpscaleVideo}
            disabled={isRunning || !inputVideoUrl}
            className={cn(
              glassStyles.glassSurface,
              glassStyles.button,
              glassStyles.generateButton,
              'transition-opacity disabled:opacity-40 nodrag',
            )}
          >
            <span className={cn(glassStyles.glassContent, glassStyles.buttonContent)}>
              <Image src="/node-icons/icon-generate.svg" alt="" width={11} height={11} aria-hidden />
              {isRunning ? 'Upscaling…' : 'Upscale Video'}
              <FalCostEstimate input={pricingJobs.length === 1 ? pricingJobs : null} />
            </span>
          </button>
          {hasVideoOutput && (
            <button
              onClick={() => downloadFromUrl(data.outputVideoUrl!)}
              className={cn(
                glassStyles.glassSurface,
                glassStyles.button,
                glassStyles.downloadButton,
                'nodrag transition-opacity hover:opacity-80 active:opacity-60',
              )}
            >
              <span className={cn(glassStyles.glassContent, glassStyles.buttonContent)}>
                <Download size={12} />
                Download
              </span>
            </button>
          )}
        </>
      )}

      {/* ── Bulk run ── */}
      {isBulk && inputMediaType !== null && (
        <button
          onClick={handleBulkUpscale}
          disabled={isRunning || inputItems.every((i) => !i.url)}
          className={cn(
            glassStyles.glassSurface,
            glassStyles.button,
            glassStyles.generateButton,
            'transition-opacity disabled:opacity-40 nodrag',
          )}
        >
          <span className={cn(glassStyles.glassContent, glassStyles.buttonContent)}>
            <Image src="/node-icons/icon-generate.svg" alt="" width={11} height={11} aria-hidden />
            {isRunning
              ? `Upscaling ${bulkDoneCount + 1} of ${itemCount}…`
              : `Upscale all ${itemCount}`}
            <FalCostEstimate input={pricingJobs.length > 0 ? pricingJobs : null} />
          </span>
        </button>
      )}

      {/* ── No input ── */}
      {inputMediaType === null && (
        <button
          disabled
          className={cn(
            glassStyles.glassSurface,
            glassStyles.button,
            glassStyles.generateButton,
            'transition-opacity disabled:opacity-40 nodrag',
          )}
        >
          <span className={cn(glassStyles.glassContent, glassStyles.buttonContent)}>
            <Image src="/node-icons/icon-generate.svg" alt="" width={11} height={11} aria-hidden />
            Upscale
          </span>
        </button>
      )}
    </div>
  );

  // ── Results grid (bulk) ─────────────────────────────────────────────────────

  const bulkResults = data.bulkResults;
  const hasBulkResults = isBulk && bulkResults && bulkResults.length > 0 &&
    bulkResults.some((r) => r.status === 'completed' || r.status === 'failed' || r.status === 'processing');

  const resultsGrid = hasBulkResults ? (
    <div className={glassStyles.field}>
      <span className={glassStyles.microLabel}>
        Results — {bulkResults!.filter((r) => r.status === 'completed').length} of {bulkResults!.length} done
      </span>
      <div className={cn(glassStyles.thumbGrid, 'nodrag')}>
        {bulkResults!.map((result, i) =>
          inputMediaType === 'image' ? (
            <ImageResultCard
              key={i}
              result={result}
              onRetry={() => retryItem(i)}
            />
          ) : (
            <VideoResultCard
              key={i}
              result={result}
              onRetry={() => retryItem(i)}
            />
          )
        )}
      </div>
    </div>
  ) : null;

  // ── Render ──────────────────────────────────────────────────────────────────

  return (
    <NodeWrapper
      title="Upscale Media"
      icon={<Zap size={14} />}
      status={data.status}
      errorMessage={data.errorMessage}
      selected={selected}
      minWidth={560}
      accentColor={accentColor}
      titlePosition="outside"
      appearance="imageGenerationGlass"
      footer={footer}
    >
      <TypedHandle
        type="target"
        position={Position.Left}
        id="media"
        portType={inputPortType}
        connected={incomingEdges.length > 0}
      />

      {/* ── No input ── */}
      {inputMediaType === null && (
        <div className={glassStyles.emptyState}>
          Connect an image or video to upscale
        </div>
      )}

      {/* ── Image settings ── */}
      {inputMediaType === 'image' && (
        <>
          <ModelSelect options={UPSCALE_MODELS} value={data.model} onChange={handleModelChange} />

          {variantConfig && selectedVariant && (
            <div className={glassStyles.field}>
              <span className={glassStyles.microLabel}>{variantConfig.label}</span>
              <NodeSelect
                options={[...variantConfig.options]}
                value={selectedVariant}
                onChange={(modelVariant) => dispatchUpdate({ modelVariant })}
                label={variantConfig.label}
                appearance="imageGenerationGlass"
              />
            </div>
          )}

          <div className={glassStyles.field}>
            <span className={glassStyles.microLabel}>Scale</span>
            <div className={glassStyles.chipRow}>
              {scaleOptions.map((scale) => (
                <button
                  key={scale}
                  onClick={() => dispatchUpdate({ scaleFactor: scale })}
                  className={cn(
                    glassStyles.glassSurface,
                    glassStyles.chip,
                    validScaleFactor === scale && glassStyles.chipActive,
                    'nodrag',
                  )}
                >
                  <span className={cn(glassStyles.glassContent, glassStyles.buttonContent)}>{scale}x</span>
                </button>
              ))}
            </div>
          </div>
        </>
      )}

      {/* ── Video settings ── */}
      {inputMediaType === 'video' && (
        <>
          <div className={glassStyles.field}>
            <span className={glassStyles.microLabel}>Scale Factor</span>
            <div className={glassStyles.chipRow}>
              {VIDEO_SCALE_OPTIONS.map((scale) => (
                <button
                  key={scale}
                  onClick={() => dispatchUpdate({ upscaleFactor: scale })}
                  className={cn(
                    glassStyles.glassSurface,
                    glassStyles.chip,
                    upscaleFactor === scale && glassStyles.chipActive,
                    'nodrag',
                  )}
                >
                  <span className={cn(glassStyles.glassContent, glassStyles.buttonContent)}>{scale}x</span>
                </button>
              ))}
            </div>
          </div>

          <div className={glassStyles.field}>
            <span className={glassStyles.microLabel}>Target FPS</span>
            <div className={glassStyles.chipRow}>
              {VIDEO_FPS_OPTIONS.map(({ label, value }) => {
                const isSelected = (data.targetFps ?? null) === value;
                return (
                  <button
                    key={label}
                    onClick={() => dispatchUpdate({ targetFps: value ?? undefined })}
                    className={cn(
                      glassStyles.glassSurface,
                      glassStyles.chip,
                      isSelected && glassStyles.chipActive,
                      'nodrag',
                    )}
                  >
                    <span className={cn(glassStyles.glassContent, glassStyles.buttonContent)}>{label}</span>
                  </button>
                );
              })}
            </div>
          </div>

          <div className={cn(glassStyles.rowBetween, 'nodrag')}>
            <span className={glassStyles.microLabel}>H264 Output</span>
            <button
              onClick={() => dispatchUpdate({ h264Output: !(data.h264Output ?? false) })}
              className={cn(
                glassStyles.glassSurface,
                glassStyles.switch,
                data.h264Output && glassStyles.switchOn,
                'nodrag',
              )}
              aria-pressed={!!data.h264Output}
            >
              <span className={cn(glassStyles.glassContent, glassStyles.switchKnob)} />
            </button>
          </div>
        </>
      )}

      {/* ── Bulk: count + note + thumbnail strip ── */}
      {isBulk && inputMediaType !== null && (
        <>
          {/* Count + note */}
          <div className={glassStyles.rowBetween}>
            <span className={glassStyles.microLabel}>
              {itemCount} / {cap} {inputMediaType === 'video' ? 'videos' : 'images'}
            </span>
            <span className={glassStyles.microLabel} style={{ opacity: 0.7 }}>
              Settings apply to all
            </span>
          </div>

          {/* Thumbnail strip */}
          <div className={cn(glassStyles.thumbStrip, 'nodrag')}>
            {inputItems.map((item, i) => {
              const result = data.bulkResults?.[i];
              return inputMediaType === 'image' ? (
                <ImageThumb key={i} url={item.url} result={result} />
              ) : (
                <VideoThumb
                  key={i}
                  url={item.url}
                  result={result}
                  onClick={() => item.url && setExpandedUrl(item.url)}
                />
              );
            })}
          </div>
        </>
      )}

      {/* ── Single image: preview ── */}
      {!isBulk && inputMediaType === 'image' && (
        <GenerationPreview
          pending={isRunning || data.status === 'processing'}
          failed={data.status === 'error'}
          resultSrc={data.outputImageUrl}
          sizingSource={inputImageUrl}
        >
          {inputImageUrl && data.outputImageUrl ? (
            <div className={glassStyles.mediaFrame}>
              <ComparisonSlider beforeUrl={inputImageUrl} afterUrl={data.outputImageUrl} />
            </div>
          ) : inputImageUrl ? (
            <div className={glassStyles.mediaFrame}>
              <CanvasImage src={inputImageUrl} alt="Input" className="w-full block" style={{ height: 'auto' }} />
            </div>
          ) : null}
        </GenerationPreview>
      )}

      {/* ── Single video: previews ── */}
      {!isBulk && inputMediaType === 'video' && (
        <div className={glassStyles.section}>
          {inputVideoUrl && (
            <div className={glassStyles.mediaFrame}>
              <CanvasVideo src={inputVideoUrl} controls className="w-full block nodrag" style={{ height: 'auto' }} />
              <p className={glassStyles.mediaCaption}>Input</p>
            </div>
          )}
          <GenerationPreview
            pending={isRunning || data.status === 'processing'}
            failed={data.status === 'error'}
            resultSrc={data.outputVideoUrl}
            kind="video"
            sizingSource={inputVideoUrl}
          >
            {hasVideoOutput && (
              <div className={glassStyles.mediaFrame}>
                <CanvasVideo src={data.outputVideoUrl!} preview className="w-full block nodrag" style={{ height: 'auto' }} />
                <p className={glassStyles.mediaCaption}>Output ({upscaleFactor}x)</p>
              </div>
            )}
          </GenerationPreview>
        </div>
      )}

      {/* ── Bulk results grid ── */}
      {resultsGrid}

      {/* ── Expanded video overlay ── */}
      {expandedUrl && (
        <div className={glassStyles.mediaFrame}>
          <button
            onClick={() => setExpandedUrl(null)}
            className={cn(glassStyles.mediaAction, 'z-10 nodrag')}
            aria-label="Close preview"
          >
            <X size={12} />
          </button>
          <CanvasVideo src={expandedUrl} focused controls className="w-full block nodrag" style={{ height: 'auto' }} />
        </div>
      )}

      <TypedHandle
        type="source"
        position={Position.Right}
        id={outputHandleId}
        portType={outputPortType}
        connected={storeEdges.some((e) => e.source === id && e.sourceHandle === outputHandleId)}
      />
    </NodeWrapper>
  );
}
