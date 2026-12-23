'use client';

import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import Image from 'next/image';
import { useStoreApi } from '@xyflow/react';
import { Alibaba, Bfl, ByteDance, Fal, Flux, Gemini, Google, Kling, Krea, Meta, Minimax, NanoBanana, OpenAI, Qwen, Recraft, TopazLabs } from '@lobehub/icons';
import { AudioLines, Box, ChevronDown, Music } from 'lucide-react';
import { cn } from '@/lib/utils/cn';
import glassStyles from './ImageGenerationGlass.module.css';

interface Option {
  id: string;
  name: string;
}

interface ModelSelectProps {
  options: Option[];
  value: string;
  onChange: (value: string) => void;
  appearance?: 'default' | 'imageGenerationGlass';
  standalone?: boolean;
  size?: 'default' | 'large';
  placement?: 'top' | 'bottom';
  label?: string;
  compact?: boolean;
  disabled?: boolean;
}

interface DropdownPosition {
  top: number;
  left: number;
  width: number;
  scale: number;
  triggerTop: number;
  viewportHeight: number;
}

function measureDropdown(trigger: HTMLButtonElement): DropdownPosition {
  const rect = trigger.getBoundingClientRect();
  const scale = trigger.offsetWidth > 0 ? rect.width / trigger.offsetWidth : 1;
  return {
    top: rect.bottom + 3 * scale,
    left: rect.left,
    width: trigger.offsetWidth,
    scale,
    triggerTop: rect.top,
    viewportHeight: window.innerHeight,
  };
}

const MODEL_SUBTITLES: Record<string, string> = {
  'higgsfield-soul-2': 'EDITORIAL PORTRAITS · ONE OPTIONAL REFERENCE',
  'higgsfield-genjutsu': 'MOTION TRANSFER · OBJECT SWAP · RESTYLE',
  'lyria-3-5': 'MUSIC FROM YOUR DESCRIPTION · MP3',
  'minimax-music-3': 'SONGS FROM LYRICS · WAV',
  'stable-audio-2-5': 'MUSIC & SOUND EFFECTS · WAV',
  'elevenlabs-music': 'MUSIC GENERATION · MP3, PCM & OPUS',
  'sonilo-v1-1': 'MUSIC GENERATION · AAC / M4A',
  'nano-banana-3': 'IMAGE GENERATION & EDITING (UP TO 8K)',
  'nano-banana-2-1': 'IMAGE GENERATION & EDITING (UP TO 4K)',
  'nano-banana-2': 'BEST & MOST CREATIVE MODEL',
  'gpt-image-2-5': 'HIGH QUALITY IMAGE GENERATION & EDITING',
  'gpt-image-2-6': 'IMAGE GENERATION, EDITING & ANIMATED GIFS',
  'muse-image-2-0': 'GENERATE & EDIT WITH UP TO 10 REFERENCES',
  'seedream-5': 'IMAGE GENERATION & EDITING (UP TO 2K)',
  'nano-banana-pro': 'VERY GOOD ALL-AROUND MODEL',
  'gpt-image-2': 'GOOD FOR TEXT & BRANDING DESIGN',
  'qwen-image-3': 'GREAT TEXT RENDERING & GOOD IMAGE QUALITY',
  'krea-2-large': 'MOST AESTHETIC, STYLE REF. ONLY, NO EDITING',
  'recraft-v4': 'DESIGN GRADE & BRAND AESTHETIC. STYLE REFERENCE ONLY',
  'flux-2-pro': 'DRAFT QUALITY',
  'seedance-2': 'THE BEST VIDEO MODEL',
  'seedance-2-5': 'NEW BEST VIDEO MODEL (UP TO 4K)',
  'seedance-2-6': 'VIDEO WITH AUDIO · 4–30s · UP TO 4K',
  'seedance-2-6-flash': 'FAST VIDEO WITH AUDIO · 4–30s · UP TO 1080p',
  'veo-3-1': 'GOOGLE VIDEO WITH AUDIO (UP TO 4K)',
  'minimax-h3-max': 'ULTRA FAST (VIDEOS IN AS LITTLE AS 3s)',
  'flux-3': 'EXCELLENT ALL-AROUND VIDEO MODEL',
  'kling-4': 'VIDEO GENERATION UP TO 30s (720p / 1080p)',
  'minimax-h3': 'HIGH QUALITY AND FAST',
  'wan-3-prime': 'HIGH QUALITY WITH AUDIO (UP TO 1080p)',
  'happy-wan-prime': 'VIDEO WITH AUDIO · 2–45s · UP TO 4K',
  'seedance-2-mini': 'DRAFT QUALITY (720p)',
  'seedvr2-seamless': 'KEEPS SEAMLESS TILING',
  'topaz-precision': 'FAITHFUL DETAIL, CHOOSE A TOPAZ MODEL',
  'topaz-generative': 'ADDS GENERATED DETAIL, CHOOSE A TOPAZ MODEL',
};

function ModelIcon({
  modelId,
  size = 13,
  appearance = 'default',
}: {
  modelId: string;
  size?: number;
  appearance?: ModelSelectProps['appearance'];
}) {
  switch (modelId) {
    case 'higgsfield-soul-2':
    case 'higgsfield-genjutsu':
      // Higgsfield's own mark from https://higgsfield.ai/icon.png, served locally.
      return <Image src="/node-icons/higgsfield.png" alt="" width={size} height={size} unoptimized draggable={false} />;
    case 'elevenlabs-music':
      return <AudioLines size={size} />;
    case 'lyria-3-5': return <Google.Color size={size} />;
    case 'minimax-music-3': return <Minimax.Color size={size} />;
    case 'stable-audio-2-5':
    case 'sonilo-v1-1':
      return <Music size={size} />;
    case 'nano-banana-3':
    case 'nano-banana-2-1':
    case 'nano-banana-2':
    case 'nano-banana-pro':
      return appearance === 'imageGenerationGlass'
        ? <Gemini.Color size={size} />
        : <NanoBanana.Color size={size} />;
    case 'seedream-5':
      return <ByteDance.Color size={size} />;
    case 'muse-image-2-0':
      return <Meta.Color size={size} />;
    case 'gpt-image-2-5':
    case 'gpt-image-2-6':
    case 'gpt-image-2':
      return <OpenAI size={size} />;
    case 'qwen-image-3':
      return <Qwen.Color size={size} />;
    case 'krea-2-large':
      return <Krea size={size} />;
    case 'recraft-v4':
      return <Recraft size={size} />;
    case 'flux-2-pro':
      return <Flux size={size} />;
    case 'veo-3-1':
      return <Google.Color size={size} />;
    case 'kling-4':
      return <Kling.Color size={size} />;
    case 'flux-3':
      return <Bfl size={size} />;
    case 'minimax-h3':
    case 'minimax-h3-max':
      return <Minimax.Color size={size} />;
    case 'wan-3-prime':
    case 'happy-wan-prime':
      return <Alibaba.Color size={size} />;
    case 'seedance-2':
    case 'seedance-2-5':
    case 'seedance-2-6':
    case 'seedance-2-6-flash':
    case 'seedance-2-mini':
      return <ByteDance.Color size={size} />;
    case 'seedvr2':
    case 'seedvr2-seamless':
      return <Fal.Color size={size} />;
    case 'topaz':
    case 'topaz-precision':
    case 'topaz-generative':
      return <TopazLabs size={size} />;
    default:
      return null;
  }
}

export function ModelSelect(props: ModelSelectProps) {
  return props.standalone ? <ModelSelectControl {...props} /> : <CanvasModelSelect {...props} />;
}

function CanvasModelSelect(props: ModelSelectProps) {
  const reactFlowStore = useStoreApi();
  return <ModelSelectControl {...props} reactFlowStore={reactFlowStore} />;
}

function ModelSelectControl({ options, value, onChange, appearance = 'imageGenerationGlass', placement = 'bottom', label = 'Model', compact = false, disabled = false, size = 'default', reactFlowStore }: ModelSelectProps & { reactFlowStore?: ReturnType<typeof useStoreApi> }) {
  const [open, setOpen] = useState(false);
  const [hovered, setHovered] = useState<string | null>(null);
  const [pos, setPos] = useState<DropdownPosition>({ top: 0, left: 0, width: 0, scale: 1, triggerTop: 0, viewportHeight: 0 });
  const triggerRef = useRef<HTMLButtonElement>(null);
  const dropdownRef = useRef<HTMLDivElement>(null);
  const selected = options.find((o) => o.id === value);
  const isImageGenerationGlass = appearance === 'imageGenerationGlass';

  function openDropdown(e: React.MouseEvent) {
    e.stopPropagation();
    if (disabled || !triggerRef.current) return;
    setPos(measureDropdown(triggerRef.current));
    setOpen((o) => !o);
  }

  useLayoutEffect(() => {
    if (!open) return;
    dropdownRef.current?.querySelector<HTMLElement>('[aria-selected="true"]')?.focus({ preventScroll: true });
    let frameId: number | undefined;
    const syncPosition = () => {
      if (triggerRef.current) setPos(measureDropdown(triggerRef.current));
    };
    const scheduleSync = () => {
      if (frameId !== undefined) cancelAnimationFrame(frameId);
      frameId = requestAnimationFrame(syncPosition);
    };
    const unsubscribe = reactFlowStore?.subscribe(scheduleSync);
    window.addEventListener('resize', scheduleSync);
    window.addEventListener('scroll', scheduleSync, true);
    return () => {
      unsubscribe?.();
      window.removeEventListener('resize', scheduleSync);
      window.removeEventListener('scroll', scheduleSync, true);
      if (frameId !== undefined) cancelAnimationFrame(frameId);
    };
  }, [open, reactFlowStore]);

  useEffect(() => {
    if (!open) return;
    function onOutsideDown(e: MouseEvent) {
      const target = e.target as Node;
      if (triggerRef.current?.contains(target)) return;
      if (dropdownRef.current?.contains(target)) return;
      setOpen(false);
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') { setOpen(false); triggerRef.current?.focus(); }
    };
    document.addEventListener('keydown', onKeyDown);
    document.addEventListener('mousedown', onOutsideDown, true);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      document.removeEventListener('mousedown', onOutsideDown, true);
    };
  }, [open]);

  const triggerContent = (
    <>
      <span
        className={cn(isImageGenerationGlass ? glassStyles.modelIcon : 'flex items-center justify-center')}
        style={isImageGenerationGlass ? undefined : { width: 13, height: 13, flexShrink: 0, lineHeight: 0 }}
      >
        <ModelIcon
          modelId={selected?.id ?? ''}
          size={isImageGenerationGlass ? 15 : 13}
          appearance={appearance}
        />
      </span>
      <span className={cn(isImageGenerationGlass && glassStyles.modelText)} style={isImageGenerationGlass ? undefined : { flex: 1, minWidth: 0 }}>
        <span
          className={cn('block', isImageGenerationGlass && glassStyles.modelName)}
          style={isImageGenerationGlass ? undefined : { whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}
        >
          {selected?.name ?? 'Select a model'}
        </span>
        {!compact && selected && MODEL_SUBTITLES[selected.id] && (
          <span
            className={cn(!isImageGenerationGlass && 'flex items-center gap-1', isImageGenerationGlass && glassStyles.modelDescription)}
            style={isImageGenerationGlass ? undefined : { color: 'var(--color-white-muted)', fontSize: 9, fontStyle: 'italic', fontWeight: 600, lineHeight: 1.25, opacity: 0.7 }}
          >
            {!isImageGenerationGlass && <Box size={9} aria-hidden />}
            {MODEL_SUBTITLES[selected.id]}
          </span>
        )}
      </span>
      <ChevronDown
        size={isImageGenerationGlass ? 14 : 20}
        className={cn(isImageGenerationGlass && glassStyles.chevron)}
        style={{
          opacity: isImageGenerationGlass ? 1 : 0.6,
          flexShrink: 0,
          transform: open ? 'rotate(180deg)' : 'none',
          transition: 'transform 0.15s',
        }}
      />
    </>
  );

  const dropdownOptions = options.map((opt) => (
    <button
      key={opt.id}
      role="option"
      aria-selected={opt.id === value}
      className={cn(
        'nodrag w-full flex items-center gap-1.5 px-2 py-1.5 text-xs',
        isImageGenerationGlass && glassStyles.dropdownOption,
      )}
      style={{
        color: opt.id === value ? 'var(--color-white)' : 'var(--color-white-muted)',
        background:
          hovered === opt.id
            ? 'rgba(255,255,255,0.07)'
            : opt.id === value
            ? 'rgba(255,255,255,0.04)'
            : 'transparent',
        border: 'none',
        cursor: 'pointer',
        textAlign: 'left',
        outline: 'none',
        lineHeight: 1.4,
      }}
      onMouseEnter={() => setHovered(opt.id)}
      onMouseLeave={() => setHovered(null)}
      onMouseDown={(e) => e.stopPropagation()}
      onClick={() => { onChange(opt.id); setOpen(false); triggerRef.current?.focus(); }}
    >
      <span
        className="flex items-center justify-center"
        style={{ width: isImageGenerationGlass ? 15 : 13, height: isImageGenerationGlass ? 15 : 13, flexShrink: 0, lineHeight: 0 }}
      >
        <ModelIcon modelId={opt.id} size={isImageGenerationGlass ? 15 : 13} appearance={appearance} />
      </span>
      <span style={{ minWidth: 0 }}>
        <span className={cn('block', isImageGenerationGlass && glassStyles.modelName)}>{opt.name}</span>
        {MODEL_SUBTITLES[opt.id] && (
          <span
            className={cn(!isImageGenerationGlass && 'flex items-center gap-1', isImageGenerationGlass && glassStyles.modelDescription)}
            style={isImageGenerationGlass ? undefined : { color: 'var(--color-white-muted)', fontSize: 9, fontStyle: 'italic', fontWeight: 600, lineHeight: 1.25, opacity: 0.7 }}
          >
            {!isImageGenerationGlass && <Box size={9} aria-hidden />}
            {MODEL_SUBTITLES[opt.id]}
          </span>
        )}
      </span>
    </button>
  ));

  return (
    <div className="nodrag" style={{ position: 'relative', width: isImageGenerationGlass ? '100%' : undefined }}>
      <button
        ref={triggerRef}
        title={label}
        aria-haspopup="listbox"
        aria-expanded={open && !disabled}
        disabled={disabled}
        aria-label={label}
        className={cn(
          'nodrag',
          size === 'large' && glassStyles.largeControls,
          isImageGenerationGlass
            ? [glassStyles.glassSurface, glassStyles.modelTrigger]
            : 'w-full flex items-center gap-1.5 px-2 py-1.5 text-xs',
        )}
        style={isImageGenerationGlass ? undefined : {
          background: 'var(--color-bg-surface)',
          color: 'var(--color-white)',
          border: 'none',
          borderRadius: 11,
          cursor: 'pointer',
          textAlign: 'left',
          outline: 'none',
          lineHeight: 1.4,
        }}
        onClick={openDropdown}
      >
        {isImageGenerationGlass ? (
          <span className={cn(glassStyles.glassContent, glassStyles.modelTriggerContent)}>
            {triggerContent}
          </span>
        ) : triggerContent}
      </button>

      {open && !disabled && typeof document !== 'undefined' && createPortal(
        <div
          ref={dropdownRef}
          role="listbox"
          aria-label={label}
          onKeyDown={event => {
            const options = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="option"]'));
            const index = options.indexOf(document.activeElement as HTMLButtonElement);
            let nextIndex: number;
            if (event.key === 'ArrowDown') nextIndex = (index + 1) % options.length;
            else if (event.key === 'ArrowUp') nextIndex = (index - 1 + options.length) % options.length;
            else if (event.key === 'Home') nextIndex = 0;
            else if (event.key === 'End') nextIndex = options.length - 1;
            else if (event.key === 'Tab') { setOpen(false); triggerRef.current?.focus(); return; }
            else return;
            event.preventDefault();
            options[nextIndex]?.focus();
          }}
          className={cn(
            'nodrag',
            size === 'large' && glassStyles.largeControls,
            isImageGenerationGlass && glassStyles.glassSurface,
            isImageGenerationGlass && glassStyles.dropdownMenu,
          )}
          style={{
            position: 'fixed',
            top: placement === 'top' ? undefined : pos.top,
            bottom: placement === 'top' ? pos.viewportHeight - pos.triggerTop + 3 : undefined,
            maxHeight: placement === 'top' ? Math.max(80, pos.triggerTop - 16) : undefined,
            left: compact ? Math.max(8, Math.min(pos.left, window.innerWidth - Math.min(340, window.innerWidth - 16) - 8)) : pos.left,
            width: compact ? Math.min(340, window.innerWidth - 16) : pos.width,
            transform: `scale(${pos.scale})`,
            transformOrigin: placement === 'top' ? 'bottom left' : 'top left',
            background: isImageGenerationGlass ? undefined : 'var(--color-bg-surface)',
            borderRadius: 11,
            border: isImageGenerationGlass ? 'none' : '1px solid rgba(255,255,255,0.1)',
            overflow: 'auto',
            zIndex: 99999,
          }}
        >
          {isImageGenerationGlass ? (
            <div className={glassStyles.glassContent}>{dropdownOptions}</div>
          ) : dropdownOptions}
        </div>,
        document.body
      )}
    </div>
  );
}
