'use client';

/* eslint-disable @next/next/no-img-element -- Brush coordinates use the original image dimensions. */
import { useCallback, useEffect, useRef, useState, type PointerEvent } from 'react';
import { createPortal } from 'react-dom';
import { Brush, Eraser, Undo2, Redo2, Trash2, X, Minus, Plus } from 'lucide-react';
import type { MaskDrawing, MaskStroke } from '@/lib/maskGeneration';
import styles from './MaskGen.module.css';

function paint(canvas: HTMLCanvasElement, strokes: MaskStroke[]) {
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  for (const stroke of strokes) {
    ctx.globalCompositeOperation = stroke.tool === 'eraser' ? 'destination-out' : 'source-over';
    ctx.strokeStyle = ctx.fillStyle = '#b99aff';
    ctx.lineWidth = stroke.size * Math.min(canvas.width, canvas.height);
    ctx.lineCap = ctx.lineJoin = 'round';
    ctx.beginPath();
    if (stroke.points.length === 1) {
      const p = stroke.points[0];
      ctx.arc(p.x * canvas.width, p.y * canvas.height, ctx.lineWidth / 2, 0, Math.PI * 2);
      ctx.fill();
    } else {
      stroke.points.forEach((p, i) => {
        if (i === 0) ctx.moveTo(p.x * canvas.width, p.y * canvas.height);
        else ctx.lineTo(p.x * canvas.width, p.y * canvas.height);
      });
      ctx.stroke();
    }
  }
  ctx.globalCompositeOperation = 'source-over';
}

export function MaskEditor({ imageUrl, initial, onApply, onClose }: {
  imageUrl: string; initial?: MaskDrawing; onApply: (drawing: MaskDrawing) => void; onClose: () => void;
}) {
  const dialog = useRef<HTMLDivElement>(null);
  const viewport = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const active = useRef<MaskStroke | null>(null);
  const [size, setSize] = useState<{ width: number; height: number } | null>(null);
  const [viewportSize, setViewportSize] = useState({ width: 900, height: 600 });
  const [strokes, setStrokes] = useState<MaskStroke[]>(initial?.strokes ?? []);
  const [redo, setRedo] = useState<MaskStroke[][]>([]);
  const [undo, setUndo] = useState<MaskStroke[][]>([]);
  const [tool, setTool] = useState<'brush' | 'eraser'>('brush');
  const [brushSize, setBrushSize] = useState(0.06);
  const [zoom, setZoom] = useState(1);
  const [cursor, setCursor] = useState<{ x: number; y: number } | null>(null);
  const [error, setError] = useState<string>();
  const close = useRef(onClose);
  useEffect(() => { close.current = onClose; }, [onClose]);

  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    dialog.current?.focus();
    function key(event: KeyboardEvent) {
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close.current(); }
      if (event.key !== 'Tab') return;
      const items = dialog.current?.querySelectorAll<HTMLElement>('button:not([disabled]), input:not([disabled])');
      if (!items?.length) return;
      const first = items[0], last = items[items.length - 1];
      if (event.shiftKey && (document.activeElement === first || document.activeElement === dialog.current)) {
        event.preventDefault(); last.focus();
      } else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
    }
    document.addEventListener('keydown', key, true);
    return () => { document.removeEventListener('keydown', key, true); previous?.focus(); };
  }, []);
  useEffect(() => {
    const el = viewport.current;
    if (!el) return;
    const observer = new ResizeObserver(() => setViewportSize({ width: el.clientWidth, height: el.clientHeight }));
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const redraw = useCallback(() => {
    if (canvas.current) paint(canvas.current, active.current ? [...strokes, active.current] : strokes);
  }, [strokes]);
  useEffect(redraw, [redraw, size]);

  function commit(next: MaskStroke[]) {
    setUndo(previous => [...previous, strokes]); setRedo([]); setStrokes(next);
  }
  function undoStroke() {
    if (!undo.length) return;
    active.current = null;
    setRedo(previous => [...previous, strokes]); setStrokes(undo.at(-1)!); setUndo(previous => previous.slice(0, -1));
  }
  function redoStroke() {
    if (!redo.length) return;
    setUndo(previous => [...previous, strokes]); setStrokes(redo.at(-1)!); setRedo(previous => previous.slice(0, -1));
  }
  function point(event: PointerEvent<HTMLCanvasElement>) {
    const rect = event.currentTarget.getBoundingClientRect();
    const x = Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width));
    const y = Math.max(0, Math.min(1, (event.clientY - rect.top) / rect.height));
    setCursor({ x: x * rect.width, y: y * rect.height });
    return { x, y };
  }
  function endStroke(event: PointerEvent<HTMLCanvasElement>) {
    if (!active.current) return;
    const next = [...strokes, active.current]; active.current = null;
    commit(next);
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
  }
  function apply() {
    if (!size || !canvas.current) return;
    const pixels = canvas.current.getContext('2d')!.getImageData(0, 0, canvas.current.width, canvas.current.height).data;
    const hasPaint = pixels.some((value, i) => i % 4 === 3 && value > 127);
    onApply({ ...size, strokes: hasPaint ? strokes : [] });
  }
  const fit = size ? Math.min((viewportSize.width - 48) / size.width, (viewportSize.height - 48) / size.height, 1) : 1;
  const width = size ? Math.max(1, size.width * fit * zoom) : 1;
  const height = size ? Math.max(1, size.height * fit * zoom) : 1;
  const backingScale = size ? Math.min(1, 1600 / Math.max(size.width, size.height)) : 1;

  return createPortal(<div className={`${styles.backdrop} nodrag nowheel nopan`} onPointerDown={e => e.stopPropagation()}>
    <div ref={dialog} role="dialog" aria-modal="true" aria-label="Paint regeneration mask" tabIndex={-1} className={styles.editor}
      onKeyDown={event => {
        event.stopPropagation();
        if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'z') {
          event.preventDefault(); if (event.shiftKey) redoStroke(); else undoStroke();
        }
      }}>
      <div className={styles.modalHeader}><div><strong>Paint mask</strong><p>Paint the area to regenerate. Everything outside stays unchanged.</p></div>
        <button aria-label="Close mask editor" onClick={onClose}><X size={19} /></button></div>
      <div className={styles.tools}>
        <button aria-pressed={tool === 'brush'} onClick={() => setTool('brush')}><Brush size={16} />Brush</button>
        <button aria-pressed={tool === 'eraser'} onClick={() => setTool('eraser')}><Eraser size={16} />Eraser</button>
        <label>Size <input aria-label="Brush size" type="range" min={0.002} max={0.5} step={0.002} value={brushSize}
          onChange={event => setBrushSize(Number(event.target.value))} /><span>{Math.round(brushSize * Math.min(size?.width ?? 1000, size?.height ?? 1000))}px</span></label>
        <button aria-label="Undo mask stroke" disabled={!undo.length} onClick={undoStroke}><Undo2 size={16} /></button>
        <button aria-label="Redo mask stroke" disabled={!redo.length} onClick={redoStroke}><Redo2 size={16} /></button>
        <button disabled={!strokes.length} onClick={() => commit([])}><Trash2 size={15} />Clear</button>
        <div className={styles.zoom}><button aria-label="Zoom out" disabled={zoom <= 0.5} onClick={() => setZoom(v => Math.max(0.5, v - 0.25))}><Minus size={15} /></button>
          <button onClick={() => setZoom(1)} title="Fit image">{Math.round(zoom * 100)}%</button>
          <button aria-label="Zoom in" disabled={zoom >= 4} onClick={() => setZoom(v => Math.min(4, v + 0.25))}><Plus size={15} /></button></div>
      </div>
      <div ref={viewport} className={styles.viewport}>
        {!size && !error && <p className={styles.loading}>Loading original image…</p>}
        {error && <p role="alert" className={styles.loading}>{error}</p>}
        <div className={styles.stageSpace} style={{ width: Math.max(viewportSize.width, width + 48), height: Math.max(viewportSize.height, height + 48) }}>
          <div className={styles.stage} style={{ width, height, visibility: size ? 'visible' : 'hidden' }}>
            <img src={imageUrl} alt="Image to mask" draggable={false} onError={() => setError('Could not load the image. Close the editor and try again.')}
              onLoad={event => {
                const { naturalWidth, naturalHeight } = event.currentTarget;
                if (naturalWidth * naturalHeight > 80_000_000) { setError('Mask Gen supports images up to 80 megapixels.'); return; }
                setSize({ width: naturalWidth, height: naturalHeight });
                if (initial && (initial.width !== naturalWidth || initial.height !== naturalHeight)) {
                  setStrokes([]); setUndo([]); setRedo([]);
                }
              }} />
            <canvas ref={canvas} aria-label="Paint on the image to select the regeneration area"
              width={Math.max(1, Math.round((size?.width ?? 1) * backingScale))}
              height={Math.max(1, Math.round((size?.height ?? 1) * backingScale))}
              onPointerDown={event => {
                if (event.button !== 0 || !size) return;
                event.preventDefault(); event.currentTarget.setPointerCapture(event.pointerId);
                active.current = { tool, size: brushSize, points: [point(event)] }; redraw();
              }}
              onPointerMove={event => {
                const next = point(event);
                if (active.current) { active.current.points.push(next); redraw(); }
              }} onPointerUp={endStroke} onPointerCancel={endStroke} onPointerLeave={() => setCursor(null)} />
            {cursor && <span className={styles.cursor} style={{ left: cursor.x, top: cursor.y,
              width: brushSize * Math.min(width, height), height: brushSize * Math.min(width, height) }} />}
          </div>
        </div>
      </div>
      <div className={styles.modalFooter}><span>Zoom in for detail. Use scrollbars to move around.</span>
        <button onClick={onClose}>Cancel</button><button className={styles.primary} onClick={apply} disabled={!size || !!error}>Apply mask</button></div>
    </div>
  </div>, document.body);
}
