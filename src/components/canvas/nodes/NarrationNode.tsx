'use client';

import { useCallback, useContext, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Position, type NodeProps } from '@xyflow/react';
import { ArrowLeft, CheckCircle2, Download, Lock, Mic, Pencil } from 'lucide-react';
import { NarrationAction, NarrationDefaults, NarrationEditor, NarrationTransport } from '@/components/audio/NarrationEditor';
import { MAX_PARAGRAPHS, paragraphError, type NarrationScript } from '@/lib/narration';
import { useFlowStore } from '@/lib/stores/flowStore';
import { useNarration } from '@/lib/useNarration';
import { cn } from '@/lib/utils/cn';
import { downloadFromUrl } from '@/lib/utils/download';
import type { NarrationNodeData } from '@/types';
import { useCanvasReadOnly } from '../CanvasGenerationPreview';
import { CanvasSaveContext } from '../canvasSave';
import { AudioTrack } from './AudioTrack';
import { DisconnectInputButton } from './DisconnectInputButton';
import { NodeWrapper } from './NodeWrapper';
import { PORT_COLORS, TypedHandle } from './TypedHandle';
import glass from './ImageGenerationGlass.module.css';

function ScriptDialog({ controller, title, onClose }: {
  controller: ReturnType<typeof useNarration>;
  title: string;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    dialog.showModal();
    return () => dialog.close();
  }, []);

  // Keep focus, undo and pointer gestures inside the editor at any canvas zoom.
  return createPortal(
    <dialog ref={ref} aria-label="Narration editor"
      onCancel={event => { event.preventDefault(); onClose(); }}
      onKeyDown={event => event.stopPropagation()}
      onPointerDown={event => event.stopPropagation()}
      onMouseDown={event => event.stopPropagation()}
      onClick={event => event.stopPropagation()}
      onDoubleClick={event => event.stopPropagation()}
      onContextMenu={event => event.stopPropagation()}
      onWheel={event => event.stopPropagation()}
      className="nodrag nopan nowheel m-auto max-h-[92dvh] w-[900px] max-w-[calc(100vw-24px)] overflow-y-auto overscroll-contain rounded-[20px] px-4 pb-6 sm:px-7 backdrop:bg-black/60"
      style={{ background: 'var(--color-bg-darkest)', color: 'var(--color-white)', border: 'var(--border-default)', boxShadow: 'var(--shadow-modal)' }}>
      <header className="sticky top-0 z-10 flex items-center gap-3 py-5" style={{ background: 'var(--color-bg-darkest)' }}>
        <span className="flex size-10 shrink-0 items-center justify-center rounded-xl" style={{ background: 'var(--port-tint-audio)', color: PORT_COLORS.audio }}>
          <Mic size={20} aria-hidden />
        </span>
        <div className="min-w-0 flex-1">
          <p className="text-xs" style={{ color: 'var(--color-white-muted)' }}>Narration node</p>
          <h2 className="truncate text-lg font-semibold tracking-tight">{title}</h2>
        </div>
        <button type="button" className="inline-flex shrink-0 cursor-pointer items-center gap-2 rounded-lg px-3 py-2.5 text-xs font-semibold hover:opacity-80"
          style={{ background: 'var(--color-bg-surface)' }} onClick={onClose}>
          <ArrowLeft size={14} aria-hidden /> Back to canvas
        </button>
      </header>
      <NarrationEditor controller={controller} />
    </dialog>,
    document.body,
  );
}

export function NarrationNode({ data, selected, id }: NodeProps & { data: NarrationNodeData }) {
  const flow = useFlowStore(state => state.currentFlow);
  const readOnly = useCanvasReadOnly() || !flow;
  const saveNow = useContext(CanvasSaveContext);
  const promptEdge = useFlowStore(state => state.edges.find(edge => edge.target === id && edge.targetHandle === 'prompt'));
  const audioConnected = useFlowStore(state => state.edges.some(edge => edge.source === id && edge.sourceHandle === 'audio'));
  const [editing, setEditing] = useState(false);
  const [downloadError, setDownloadError] = useState('');
  const [handleTop, setHandleTop] = useState(54);
  const section = useRef<HTMLDivElement>(null);
  const scriptInput = useRef<HTMLTextAreaElement>(null);
  const onChange = useCallback((narration: NarrationScript) => {
    const state = useFlowStore.getState();
    if (readOnly || state.currentFlow?.id !== flow?.id || !state.nodes.some(node => node.id === id)) return;
    state.updateNodeData(id, {
      narration, generatedAudios: narration.track ? [narration.track.url] : [],
      status: narration.track ? 'completed' : 'idle',
    });
  }, [flow?.id, id, readOnly]);
  const controller = useNarration({
    source: { sourceType: 'canvas', sourceId: readOnly ? '' : flow.id, nodeId: id },
    value: data.narration, onChange,
    connectedText: promptEdge ? data.prompt ?? '' : undefined,
    beforeGenerate: async reserved => {
      // A reload must be able to recover each paid take by its original ID.
      // A concurrent change elsewhere can keep the flow dirty after this save.
      if (saveNow) {
        await saveNow();
        const { currentFlow, nodes } = useFlowStore.getState();
        const saved = currentFlow?.flow_data.nodes.find(node => node.id === id)?.data as NarrationNodeData | undefined;
        const current = nodes.find(node => node.id === id)?.data as NarrationNodeData | undefined;
        const hasJobs = (value?: NarrationScript) => reserved.paragraphs.every((row, i) =>
          !row.pending || value?.paragraphs[i]?.pending?.id === row.pending.id);
        if (currentFlow?.id !== flow?.id || !hasJobs(saved?.narration) || !hasJobs(current?.narration)) {
          throw new Error('Could not save this narration. Try again after the canvas has saved.');
        }
      }
      useFlowStore.getState().consumeGcsOnlyEligibility();
    },
  });
  const { script, busy, summary, text, changeText, stats } = controller;
  const locked = script.paragraphs.some(row => row.locked);
  const track = readOnly ? data.generatedAudios?.[0] : script.track?.url;
  const failed = script.paragraphs.findIndex(row => !!row.error);
  const error = controller.error || (failed >= 0 ? `Paragraph ${failed + 1} · ${script.paragraphs[failed].error}` : '');
  const hint = script.paragraphs.length > MAX_PARAGRAPHS
    ? `Keep the script to ${MAX_PARAGRAPHS} paragraphs per track.`
    : stats.changed.map(paragraphError).find(Boolean) ??
      (stats.ready && !stats.changed.length && !stats.canAssemble && !busy ? 'Finish or remove empty paragraphs.' : '');
  const status = busy ? 'processing' : error ? 'error' : track ? 'completed' : 'idle';

  useLayoutEffect(() => {
    const input = scriptInput.current;
    if (input) {
      input.style.height = 'auto';
      input.style.height = `${input.scrollHeight}px`;
    }
    const box = section.current;
    if (box) setHandleTop(box.offsetTop + box.offsetHeight / 2);
  }, [text, locked, promptEdge, summary]);

  return (
    <NodeWrapper title="Narration" icon={<Mic size={14} />} status={status} errorMessage={error}
      selected={selected} minWidth={320} accentColor={PORT_COLORS.audio}
      titlePosition="outside" appearance="imageGenerationGlass"
      footer={!readOnly && (track
        ? <div className={glass.footerStack}>
            <button type="button" className={cn(glass.glassSurface, glass.button, glass.downloadButton, 'nodrag nopan cursor-pointer hover:opacity-80')}
              onClick={() => {
                setDownloadError('');
                void downloadFromUrl(track, 'narration').catch(() => setDownloadError('Could not download the narration. Try again.'));
              }}>
              <span className={cn(glass.glassContent, glass.buttonContent)}><Download size={12} aria-hidden /> Download track</span>
            </button>
            {downloadError && <span role="alert" className="text-xs" style={{ color: 'var(--color-error)' }}>{downloadError}</span>}
          </div>
        : <div className="nodrag nopan"><NarrationAction controller={controller} compact /></div>)}>
      <TypedHandle type="target" position={Position.Left} id="prompt" portType="text"
        offset={`${handleTop}px`} connected={!!promptEdge} />
      <TypedHandle type="source" position={Position.Right} id="audio" portType="audio" connected={audioConnected} />
      <div ref={section} className={cn(glass.glassSurface, glass.promptSection, glass.promptSurface)}>
        <div className={cn(glass.glassContent, 'flex items-center gap-2 px-2.5 pt-2')}>
          <span className={glass.microLabel}>{promptEdge ? 'Text connected' : 'Script'}</span>
          {promptEdge && <DisconnectInputButton edgeId={promptEdge.id} label="script" style={{ height: 16 }} />}
        </div>
        <textarea ref={scriptInput} aria-label="Narration script" rows={2} value={text}
          placeholder="Write or paste a script. Use a blank line between paragraphs."
          className={cn(glass.glassContent, glass.promptContent, 'nodrag nopan nowheel outline-none', locked && 'opacity-60')}
          style={{ paddingBlock: 6, maxHeight: 132, overflowY: 'auto' }}
          readOnly={readOnly || !!promptEdge || busy || locked} onChange={event => changeText(event.target.value)} />
        <p className={cn(glass.glassContent, 'flex items-center gap-1 px-2.5 pb-2 text-[11px]')} style={{ color: 'var(--color-white-muted)' }}>
          {locked && <Lock size={10} aria-hidden />}
          {readOnly && track ? '1 assembled track' : summary}
          {locked && !promptEdge && ' · Use Edit script for unlocked text'}
        </p>
      </div>
      {readOnly ? track && <AudioTrack url={track} label="Narration" /> : (
        <div className="nodrag nopan nowheel flex w-full flex-col gap-2">
          <NarrationDefaults controller={controller} compact />
          <NarrationTransport controller={controller} compact />
        </div>
      )}
      {!readOnly && <button type="button" onClick={() => setEditing(true)} aria-haspopup="dialog"
        className={cn(glass.glassSurface, glass.button, glass.footerControl, 'nodrag nopan cursor-pointer hover:opacity-80')}>
        <span className={cn(glass.glassContent, glass.buttonContent)}><Pencil size={12} aria-hidden /> Edit script</span>
      </button>}
      {track && audioConnected && <p className="flex items-center gap-1 text-[11px]" style={{ color: 'var(--color-success)' }}>
        <CheckCircle2 size={12} aria-hidden /> Audio connected to gallery
      </p>}
      {error && <p role="alert" className="w-full break-words text-xs" style={{ color: 'var(--color-error)' }}>{error}</p>}
      {!readOnly && !error && hint && <p role="status" className="w-full break-words text-xs" style={{ color: 'var(--color-white-muted)' }}>{hint}</p>}
      {editing && !readOnly && <ScriptDialog controller={controller} title={data.label || flow.title} onClose={() => setEditing(false)} />}
    </NodeWrapper>
  );
}
