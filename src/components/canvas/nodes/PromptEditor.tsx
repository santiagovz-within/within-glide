'use client';

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from 'react';
import { createPortal } from 'react-dom';
import { useStoreApi } from '@xyflow/react';
import { Film, ImageIcon } from 'lucide-react';
import { CanvasImage, CanvasVideo } from '@/components/canvas/CanvasMedia';
import { cn } from '@/lib/utils/cn';
import type { PromptTag } from '@/types';
import {
  activeMentionQuery,
  segmentPrompt,
  syncTagsWithText,
  tagFromInput,
  resolvePromptTag,
  missingPromptTags,
  type PromptSegment,
  type TaggableInput,
} from '@/lib/promptTags';
import glassStyles from './ImageGenerationGlass.module.css';

// Prompt textarea with inline "@imageN" and "@videoN" chips.
//
// Rendering: the textarea's text is made transparent whenever a live tag exists
// and a mirror <div> with identical typography is painted over it, colouring the
// chips. The mirror ignores pointer events except on chips, which show a
// thumbnail on hover. Typing "@" opens a picker of the connected inputs.

export interface PromptEditorChange {
  prompt: string;
  tags: PromptTag[];
}

interface PromptEditorProps {
  value: string;
  tags: PromptTag[];
  taggable: TaggableInput[];
  onChange: (change: PromptEditorChange) => void;
  onFocusChange?: (focused: boolean) => void;
  placeholder?: string;
  /** Ref to the outer surface (used by callers to position handles). */
  containerRef?: RefObject<HTMLDivElement | null>;
  className?: string;
  /** Custom renderer for plain-text runs (e.g. the Prompt node colours "@colorN"). */
  renderText?: (text: string) => React.ReactNode;
  /** Paint the mirror even without chips (when `renderText` has something to show). */
  alwaysOverlay?: boolean;
  /** Message shown in the picker when there is nothing to tag. */
  emptyHint?: string;
  /** Optional controls for use inside dialogs; canvas callers retain their defaults. */
  disabled?: boolean;
  id?: string;
  textareaRef?: RefObject<HTMLTextAreaElement | null>;
  portalContainer?: HTMLElement | null;
}

interface Anchor {
  top: number;
  left: number;
  width: number;
  scale: number;
}

// Chip visuals live in the CSS module (.promptChip / .promptChipText). The
// chip box must advance exactly like the invisible textarea text underneath,
// so it gets no padding or margin: the label is scaled down inside the box to
// fake inner padding, and the background is drawn by a pseudo-element inset
// from the top and bottom so it never touches neighbouring lines.
//
// Chips are atomic inline-blocks, and browsers allow a line break on either
// side of an atomic inline even with no space there. The textarea only breaks
// at whitespace, so a chip glued to a word ("as@image2" or "@image2.") could
// wrap differently in the mirror and shift everything after it. A zero-width
// word joiner (U+2060) next to the chip forbids that break; it is only added
// where there is no whitespace, because a joiner right after a space would
// also forbid the legitimate break at that space.
const WORD_JOINER = '\u2060';

function joinsPrevious(segments: PromptSegment[], i: number): boolean {
  const prev = segments[i - 1];
  if (!prev) return false;
  return prev.kind === 'tag' || !/\s$/.test(prev.text);
}

function joinsNext(segments: PromptSegment[], i: number): boolean {
  const next = segments[i + 1];
  if (!next) return false;
  return next.kind === 'tag' || !/^\s/.test(next.text);
}

function measure(el: HTMLElement): Anchor {
  const rect = el.getBoundingClientRect();
  const scale = el.offsetWidth > 0 ? rect.width / el.offsetWidth : 1;
  return { top: rect.bottom, left: rect.left, width: el.offsetWidth, scale };
}

function autoResize(el: HTMLTextAreaElement) {
  el.style.height = 'auto';
  el.style.height = `${el.scrollHeight}px`;
}

export function PromptEditor({
  value,
  tags,
  taggable,
  onChange,
  onFocusChange,
  placeholder = 'Write your prompt here…',
  containerRef,
  className,
  renderText,
  alwaysOverlay = false,
  emptyHint = 'Connect an image to this node to tag it.',
  disabled = false, id, textareaRef: providedTextareaRef, portalContainer,
}: PromptEditorProps) {
  const localTextareaRef = useRef<HTMLTextAreaElement>(null);
  const textareaRef = providedTextareaRef ?? localTextareaRef;
  const pickerRef = useRef<HTMLDivElement>(null);
  const reactFlowStore = useStoreApi();

  // React Flow can render the previous node value before its store catches up
  // with an edit. Control the textarea locally so that intermediate render
  // cannot rewrite its value and move the caret. A changed prop still applies
  // external edits (for example undo or reference reordering).
  const [draft, setDraft] = useState({ text: value, source: value });
  if (value !== draft.source) {
    setDraft({ text: value, source: value });
  }
  const text = draft.text;
  const draftTags = useMemo(() => syncTagsWithText(text, tags, taggable), [text, tags, taggable]);

  const [mention, setMention] = useState<{ start: number; query: string } | null>(null);
  const [highlight, setHighlight] = useState(0);
  const [pickerAnchor, setPickerAnchor] = useState<Anchor | null>(null);
  const [hoverTag, setHoverTag] = useState<{ tag: PromptTag; rect: DOMRect } | null>(null);

  const segments = useMemo(() => segmentPrompt(text, draftTags), [text, draftTags]);
  const hasChips = segments.some((s) => s.kind === 'tag');
  const showOverlay = hasChips || alwaysOverlay;
  const missingLabels = new Set(missingPromptTags(draftTags, taggable).map(tag => tag.label));

  const options = useMemo(() => {
    if (!mention) return [];
    const q = mention.query.toLowerCase();
    return taggable.filter((i) => i.label.toLowerCase().startsWith(q) || `@${i.label}`.startsWith(q));
  }, [mention, taggable]);

  useLayoutEffect(() => {
    if (textareaRef.current) autoResize(textareaRef.current);
  }, [text, textareaRef]);

  // Keep the picker glued to the textarea while the canvas or dialog moves.
  useLayoutEffect(() => {
    if (!mention) return;
    let frameId: number | undefined;
    const sync = () => {
      if (textareaRef.current) setPickerAnchor(measure(textareaRef.current));
    };
    sync();
    const schedule = () => {
      if (frameId !== undefined) cancelAnimationFrame(frameId);
      frameId = requestAnimationFrame(sync);
    };
    const unsubscribe = reactFlowStore.subscribe(schedule);
    window.addEventListener('resize', schedule);
    window.addEventListener('scroll', schedule, true);
    return () => {
      unsubscribe();
      window.removeEventListener('resize', schedule);
      window.removeEventListener('scroll', schedule, true);
      if (frameId !== undefined) cancelAnimationFrame(frameId);
    };
  }, [mention, reactFlowStore, textareaRef]);

  useEffect(() => {
    if (!mention) return;
    function onOutsideDown(e: MouseEvent) {
      const target = e.target as Node;
      if (textareaRef.current?.contains(target)) return;
      if (pickerRef.current?.contains(target)) return;
      setMention(null);
    }
    document.addEventListener('mousedown', onOutsideDown, true);
    return () => document.removeEventListener('mousedown', onOutsideDown, true);
  }, [mention, textareaRef]);

  // Clamp at read time rather than in an effect so a shrinking option list
  // never leaves the highlight out of range.
  const activeIndex = Math.min(highlight, Math.max(0, options.length - 1));

  useEffect(() => {
    pickerRef.current?.querySelectorAll('button')[activeIndex]?.scrollIntoView({ block: 'nearest' });
  }, [activeIndex]);

  const commit = useCallback(
    (nextText: string) => {
      setDraft(previous => ({ ...previous, text: nextText }));
      onChange({ prompt: nextText, tags: syncTagsWithText(nextText, draftTags, taggable) });
    },
    [onChange, draftTags, taggable],
  );

  function refreshMention(el: HTMLTextAreaElement) {
    const caret = el.selectionStart ?? el.value.length;
    const next = activeMentionQuery(el.value, caret);
    setMention(next);
    // Only reset the highlight when the mention itself changes. This also runs
    // on key-up after ArrowUp/ArrowDown (which don't move the caret while the
    // picker is open), and resetting there would undo the arrow navigation.
    const changed = !!next && (!mention || next.start !== mention.start || next.query !== mention.query);
    if (changed) setHighlight(0);
  }

  function handleChange(e: React.ChangeEvent<HTMLTextAreaElement>) {
    commit(e.target.value);
    refreshMention(e.target);
  }

  function pick(input: TaggableInput) {
    const el = textareaRef.current;
    if (disabled || !el || !mention) return;
    const caret = el.selectionStart ?? text.length;
    const insert = `@${input.label} `;
    const nextText = text.slice(0, mention.start) + insert + text.slice(caret);
    const nextTags = syncTagsWithText(
      nextText,
      [...draftTags.filter(tag => tag.label !== input.label), tagFromInput(input)],
      taggable,
    );
    setDraft(previous => ({ ...previous, text: nextText }));
    onChange({ prompt: nextText, tags: nextTags });
    setMention(null);
    const nextCaret = mention.start + insert.length;
    requestAnimationFrame(() => {
      const t = textareaRef.current;
      // Do not restore an old caret after the user has already typed again.
      if (!t || t.value !== nextText) return;
      t.focus();
      t.setSelectionRange(nextCaret, nextCaret);
    });
  }

  function handleKeyDown(e: React.KeyboardEvent<HTMLTextAreaElement>) {
    if (disabled || !mention) return;
    if (e.key === 'Escape') {
      e.stopPropagation();
      e.preventDefault();
      setMention(null);
      return;
    }
    if (options.length === 0) return;
    if (e.key === 'ArrowDown') {
      e.stopPropagation();
      e.preventDefault();
      setHighlight((h) => (h + 1) % options.length);
    } else if (e.key === 'ArrowUp') {
      e.stopPropagation();
      e.preventDefault();
      setHighlight((h) => (h - 1 + options.length) % options.length);
    } else if (e.key === 'Enter' || e.key === 'Tab') {
      e.stopPropagation();
      e.preventDefault();
      pick(options[activeIndex] ?? options[0]);
    }
  }

  const hoverInput = hoverTag ? resolvePromptTag(hoverTag.tag, taggable) : undefined;

  return (
    <div
      ref={containerRef}
      className={cn(glassStyles.glassSurface, glassStyles.promptSection, glassStyles.promptSurface, className)}
    >
      {showOverlay && (
        <div
          aria-hidden="true"
          className={cn(glassStyles.glassContent, glassStyles.promptContent, 'pointer-events-none')}
          // Inline positioning: the CSS module also sets `position`, and the
          // module wins over utility classes — inline keeps the mirror pinned.
          style={{
            position: 'absolute',
            zIndex: 2,
            inset: 0,
            whiteSpace: 'pre-wrap',
            wordBreak: 'break-word',
            overflow: 'hidden',
            color: '#fff',
          }}
        >
          {segments.map((seg, i) =>
            seg.kind === 'tag' ? (
              <span key={i}>
                {joinsPrevious(segments, i) ? WORD_JOINER : null}
                <span
                  className={cn(glassStyles.promptChip, missingLabels.has(seg.tag.label) && glassStyles.promptChipMissing)}
                  data-reference-state={missingLabels.has(seg.tag.label) ? 'missing' : 'linked'}
                  title={missingLabels.has(seg.tag.label) ? `@${seg.tag.label}: reference missing or still uploading` : undefined}
                  onMouseEnter={(e) => setHoverTag({ tag: seg.tag, rect: e.currentTarget.getBoundingClientRect() })}
                  onMouseLeave={() => setHoverTag(null)}
                  onMouseDown={(e) => {
                    // Let a click on a chip land in the textarea like normal text.
                    e.preventDefault();
                    textareaRef.current?.focus();
                  }}
                >
                  <span className={glassStyles.promptChipText}>{seg.text}</span>
                </span>
                {joinsNext(segments, i) ? WORD_JOINER : null}
              </span>
            ) : (
              <span key={i}>{renderText ? renderText(seg.text) : seg.text}</span>
            ),
          )}
          {text.endsWith('\n') ? '\u200b' : null}
        </div>
      )}

      <textarea
        ref={textareaRef}
        id={id}
        disabled={disabled}
        className={cn(glassStyles.glassContent, glassStyles.promptContent, 'outline-none nodrag')}
        rows={2}
        placeholder={placeholder}
        value={text}
        onFocus={() => onFocusChange?.(true)}
        onBlur={() => onFocusChange?.(false)}
        onChange={handleChange}
        onKeyDown={handleKeyDown}
        onClick={(e) => refreshMention(e.currentTarget)}
        onKeyUp={(e) => {
          if (e.key.startsWith('Arrow') || e.key === 'Home' || e.key === 'End') refreshMention(e.currentTarget);
        }}
        style={{ color: showOverlay ? 'transparent' : '#fff', caretColor: '#fff' }}
      />

      {/* ── @ picker ─────────────────────────────────────────── */}
      {!disabled && mention && pickerAnchor && typeof document !== 'undefined' && createPortal(
        <div
          ref={pickerRef}
          className={cn('nodrag nowheel', glassStyles.glassSurface, glassStyles.dropdownMenu)}
          style={{
            position: 'fixed',
            top: pickerAnchor.top + 4 * pickerAnchor.scale,
            left: pickerAnchor.left,
            width: pickerAnchor.width,
            transform: `scale(${pickerAnchor.scale})`,
            transformOrigin: 'top left',
            borderRadius: 11,
            maxHeight: Math.max(80, Math.min(280, (window.innerHeight - pickerAnchor.top) / pickerAnchor.scale - 8)),
            overflowY: 'auto',
            zIndex: 99999,
          }}
          onMouseDown={(e) => e.stopPropagation()}
        >
          <div className={glassStyles.glassContent} style={{ padding: 4 }}>
            {taggable.length === 0 ? (
              <div className="px-2 py-1.5 text-[10px]" style={{ color: 'var(--color-white-muted)' }}>
                {emptyHint}
              </div>
            ) : options.length === 0 ? (
              <div className="px-2 py-1.5 text-[10px]" style={{ color: 'var(--color-white-muted)' }}>
                No match for “@{mention.query}”.
              </div>
            ) : (
              options.map((input, i) => (
                <button
                  key={input.label}
                  type="button"
                  className="nodrag w-full flex items-center gap-2 px-2 py-1.5 rounded-md text-left"
                  style={{
                    background: i === activeIndex ? 'rgba(255,255,255,0.07)' : 'transparent',
                    border: 'none',
                    cursor: 'pointer',
                    outline: 'none',
                  }}
                  onMouseEnter={() => setHighlight(i)}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => pick(input)}
                >
                  <Thumb url={input.url} mediaType={input.mediaType} size={22} />
                  <span
                    className="text-[11px] font-semibold"
                    style={{ color: 'var(--tag-image-text)' }}
                  >
                    @{input.label}
                  </span>
                </button>
              ))
            )}
          </div>
        </div>,
        portalContainer ?? document.body,
      )}

      {/* ── Hover thumbnail ──────────────────────────────────── */}
      {!disabled && hoverTag && typeof document !== 'undefined' && createPortal(
        <div
          className="pointer-events-none"
          style={{
            position: 'fixed',
            left: hoverTag.rect.left + hoverTag.rect.width / 2,
            top: hoverTag.rect.top - 8,
            transform: 'translate(-50%, -100%)',
            zIndex: 99999,
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            gap: 6,
            padding: 6,
            borderRadius: 12,
            background: 'rgba(20,20,22,0.96)',
            border: '1px solid rgba(255,255,255,0.1)',
            boxShadow: 'var(--shadow-modal)',
          }}
        >
          <Thumb url={hoverInput?.url ?? ''} mediaType={hoverInput?.mediaType} size={120} radius={8} />
          <span
            className="text-[11px] font-semibold px-1.5 py-0.5 rounded"
            style={{ color: 'var(--tag-image-text)', background: 'var(--tag-image-bg)' }}
          >
            @{hoverTag.tag.label}
          </span>
          {!hoverInput?.url && <span className="text-[10px]" style={{ color: 'var(--color-error)' }}>
            {hoverInput ? 'Waiting for media' : 'Reference missing — reconnect it or choose a reference with @'}
          </span>}
        </div>,
        portalContainer ?? document.body,
      )}
    </div>
  );
}

function Thumb({ url, size, radius = 5, mediaType = 'image' }: { url: string; size: number; radius?: number; mediaType?: 'image' | 'video' }) {
  return (
    <span
      className="flex items-center justify-center shrink-0 overflow-hidden"
      style={{
        width: size,
        height: size,
        borderRadius: radius,
        background: 'var(--tag-image-bg)',
        color: 'var(--tag-image-text)',
      }}
    >
      {url ? (
        mediaType === 'video'
          ? <CanvasVideo src={url} muted playsInline className="object-cover" style={{ width: size, height: size }} />
          : <CanvasImage src={url} alt="" fill className="object-cover" style={{ width: size, height: size }} />
      ) : (
        mediaType === 'video' ? <Film size={Math.max(10, Math.round(size * 0.45))} /> : <ImageIcon size={Math.max(10, Math.round(size * 0.45))} />
      )}
    </span>
  );
}
