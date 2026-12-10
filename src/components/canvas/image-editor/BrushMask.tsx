'use client';

import { useEffect, useRef, useState, type PointerEvent } from 'react';
import { Brush, Eraser, Redo2, Trash2, Undo2 } from 'lucide-react';
import type { MaskDrawing, MaskStroke } from '@/lib/maskGeneration';
import styles from './ImageEditorPreview.module.css';

interface Snapshot { strokes: MaskStroke[]; hasPaint: boolean }
const EMPTY: Snapshot = { strokes: [], hasPaint: false };

/** Each version keeps its own draft; switching versions never reuses another image's mask. */
export function useBrushMask(versionId: string, width: number, height: number) {
  const [drafts, setDrafts] = useState<Record<string, { past: Snapshot[]; present: Snapshot; future: Snapshot[] }>>({});
  const [tool, setTool] = useState<MaskStroke['tool']>('brush');
  const [size, setSize] = useState(.06);
  const key = `${versionId}:${width}x${height}`;
  const draft = drafts[key] ?? { past: [], present: EMPTY, future: [] };
  function change(strokes: MaskStroke[], hasPaint: boolean) {
    setDrafts(all => {
      const previous = all[key] ?? { past: [], present: EMPTY, future: [] };
      return { ...all, [key]: { past: [...previous.past, previous.present].slice(-60), present: { strokes, hasPaint }, future: [] } };
    });
  }
  function travel(direction: 'undo' | 'redo') {
    setDrafts(all => {
      const previous = all[key];
      if (!previous) return all;
      const stack = direction === 'undo' ? previous.past : previous.future;
      if (!stack.length) return all;
      const next = direction === 'undo'
        ? { past: stack.slice(0, -1), present: stack.at(-1)!, future: [...previous.future, previous.present] }
        : { past: [...previous.past, previous.present], present: stack.at(-1)!, future: stack.slice(0, -1) };
      return { ...all, [key]: next };
    });
  }
  const drawing: MaskDrawing = { width, height, strokes: draft.present.strokes };
  return { drawing, hasPaint: draft.present.hasPaint, tool, setTool, size, setSize, change,
    canUndo: !!draft.past.length, canRedo: !!draft.future.length,
    undo: () => travel('undo'), redo: () => travel('redo'), clear: () => change([], false) };
}

type BrushState = ReturnType<typeof useBrushMask>;
export function BrushMaskControls({ brush, disabled }: { brush: BrushState; disabled: boolean }) {
  return <div className={styles.brushTools}>
    <div className={styles.brushActions}>
      <button disabled={disabled} aria-pressed={brush.tool === 'brush'} onClick={() => brush.setTool('brush')}><Brush size={16} />Brush</button>
      <button disabled={disabled} aria-pressed={brush.tool === 'eraser'} onClick={() => brush.setTool('eraser')}><Eraser size={16} />Eraser</button>
    </div>
    <label>Brush size <span>{Math.round(brush.size * Math.min(brush.drawing.width, brush.drawing.height))} px</span>
      <input aria-label="Brush size" type="range" min={.004} max={.4} step={.002} value={brush.size} disabled={disabled} onChange={event => brush.setSize(Number(event.target.value))} />
    </label>
    <div className={styles.brushActions}>
      <button aria-label="Undo mask stroke" disabled={disabled || !brush.canUndo} onClick={brush.undo}><Undo2 size={16} /></button>
      <button aria-label="Redo mask stroke" disabled={disabled || !brush.canRedo} onClick={brush.redo}><Redo2 size={16} /></button>
      <button disabled={disabled || !brush.drawing.strokes.length} onClick={brush.clear}><Trash2 size={15} />Clear mask</button>
    </div>
  </div>;
}

export function paintBrushMask(canvas: HTMLCanvasElement, strokes: MaskStroke[]) {
  const context = canvas.getContext('2d');
  if (!context) return;
  context.clearRect(0, 0, canvas.width, canvas.height);
  for (const stroke of strokes) {
    context.globalCompositeOperation = stroke.tool === 'eraser' ? 'destination-out' : 'source-over';
    context.strokeStyle = context.fillStyle = '#ffc9d9';
    context.lineWidth = stroke.size * Math.min(canvas.width, canvas.height);
    context.lineCap = context.lineJoin = 'round';
    context.beginPath();
    if (stroke.points.length === 1) {
      context.arc(stroke.points[0].x * canvas.width, stroke.points[0].y * canvas.height, context.lineWidth / 2, 0, Math.PI * 2);
      context.fill();
    } else {
      stroke.points.forEach((point, index) => {
        if (index) context.lineTo(point.x * canvas.width, point.y * canvas.height);
        else context.moveTo(point.x * canvas.width, point.y * canvas.height);
      });
      context.stroke();
    }
  }
  context.globalCompositeOperation = 'source-over';
}

export function BrushMaskCanvas({ brush, disabled }: { brush: BrushState; disabled: boolean }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const active = useRef<{ pointerId: number; stroke: MaskStroke } | null>(null);
  const [cursor, setCursor] = useState<{ x: number; y: number; diameter: number }>();
  const { drawing } = brush;
  const scale = Math.min(1, 1600 / Math.max(drawing.width, drawing.height));
  useEffect(() => {
    active.current = null;
    if (canvas.current) paintBrushMask(canvas.current, drawing.strokes);
  }, [drawing.strokes, drawing.width, drawing.height]);
  function point(event: PointerEvent<HTMLCanvasElement>) {
    const rect = event.currentTarget.getBoundingClientRect();
    const x = Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width));
    const y = Math.max(0, Math.min(1, (event.clientY - rect.top) / rect.height));
    setCursor({ x: x * rect.width, y: y * rect.height, diameter: brush.size * Math.min(rect.width, rect.height) });
    return { x, y };
  }
  function end(event: PointerEvent<HTMLCanvasElement>) {
    if (!active.current || active.current.pointerId !== event.pointerId) return;
    const strokes = [...drawing.strokes, active.current.stroke];
    active.current = null;
    const element = event.currentTarget;
    paintBrushMask(element, strokes);
    const pixels = element.getContext('2d')?.getImageData(0, 0, element.width, element.height).data;
    brush.change(strokes, !!pixels?.some((value, index) => index % 4 === 3 && value > 127));
    if (element.hasPointerCapture(event.pointerId)) element.releasePointerCapture(event.pointerId);
  }
  return <>
    <canvas ref={canvas} className={styles.brushCanvas} aria-label="Paint the area to edit" aria-disabled={disabled}
      width={Math.max(1, Math.round(drawing.width * scale))} height={Math.max(1, Math.round(drawing.height * scale))}
      style={{ pointerEvents: disabled ? 'none' : 'auto' }}
      onPointerDown={event => {
        if (disabled || event.button !== 0 || active.current || drawing.strokes.length >= 1000) return;
        event.preventDefault(); event.stopPropagation(); event.currentTarget.setPointerCapture(event.pointerId);
        active.current = { pointerId: event.pointerId, stroke: { tool: brush.tool, size: brush.size, points: [point(event)] } };
        paintBrushMask(event.currentTarget, [...drawing.strokes, active.current.stroke]);
      }}
      onPointerMove={event => {
        if (disabled) return;
        const next = point(event);
        if (!active.current || active.current.pointerId !== event.pointerId) return;
        const points = active.current.stroke.points;
        const last = points.at(-1)!;
        const count = drawing.strokes.reduce((sum, stroke) => sum + stroke.points.length, points.length);
        if (count < 49_000 && Math.hypot(next.x - last.x, next.y - last.y) > .0005) points.push(next);
        paintBrushMask(event.currentTarget, [...drawing.strokes, active.current.stroke]);
      }} onPointerUp={end} onPointerCancel={end} onLostPointerCapture={end} onPointerLeave={() => setCursor(undefined)} />
    {cursor && !disabled && <span className={styles.brushCursor} style={{ left: cursor.x, top: cursor.y, width: cursor.diameter, height: cursor.diameter }} />}
  </>;
}
