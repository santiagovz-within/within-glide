'use client';

import { useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import { Check, ChevronDown, Loader2, Play, Search, Square, X } from 'lucide-react';
import { NARRATION_VOICES } from '@/lib/api/narration';
import { VOICE_PREVIEWS, type NarrationVoice } from '@/lib/narrationVoicePreviews';
import s from './Narration.module.css';

interface Props {
  label: string;
  value: string;
  disabled: boolean;
  onChange: (voice: string) => void;
  stopPlayback: () => void;
}

export function NarrationVoicePicker({ label, value, disabled, onChange, stopPlayback }: Props) {
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLSpanElement>(null);
  const [open, setOpen] = useState(false);

  // A native popover stays above canvas transforms and inside the modal script editor.
  useLayoutEffect(() => {
    const anchor = trigger.current;
    const panel = menu.current;
    if (!open || !anchor || !panel) return;
    if (disabled) { panel.hidePopover(); return; }
    const position = () => {
      const box = anchor.getBoundingClientRect();
      const below = window.innerHeight - box.bottom - 14;
      const above = box.top - 14;
      const flip = below < 356 && above > below;
      panel.style.maxHeight = Math.max(112, Math.min(356, flip ? above : below)) + 'px';
      panel.style.top = flip ? 'auto' : box.bottom + 6 + 'px';
      panel.style.bottom = flip ? window.innerHeight - box.top + 6 + 'px' : 'auto';
      const width = panel.offsetWidth;
      const left = box.left + width > window.innerWidth - 8 ? box.right - width : box.left;
      panel.style.left = Math.max(8, Math.min(left, window.innerWidth - width - 8)) + 'px';
    };
    position();
    const selected = panel.querySelector<HTMLElement>('[data-choice][aria-pressed=true]');
    if (selected) selected.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    if (!window.matchMedia('(pointer: coarse)').matches) panel.querySelector('input')?.focus({ preventScroll: true });
    const onFocus = (event: FocusEvent) => {
      const next = event.target as Node;
      // WebKit may focus the surrounding canvas node when a button is clicked.
      if (next !== anchor && !panel.contains(next) && !next.contains(panel)) panel.hidePopover();
    };
    window.addEventListener('resize', position);
    window.addEventListener('scroll', position, true);
    document.addEventListener('focusin', onFocus);
    return () => {
      window.removeEventListener('resize', position);
      window.removeEventListener('scroll', position, true);
      document.removeEventListener('focusin', onFocus);
    };
  }, [open, disabled]);

  function close() {
    menu.current?.hidePopover();
    trigger.current?.focus({ preventScroll: true });
  }

  return <span className={s.voicePicker}>
    <button ref={trigger} type="button" popoverTarget={id} disabled={disabled} aria-label={label} title={label}
      className={s.picker} aria-expanded={open} aria-haspopup="dialog" aria-controls={id}
      onKeyDown={event => {
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
          event.preventDefault();
          menu.current?.showPopover();
        }
      }}>
      {value}{!disabled && <ChevronDown size={11} aria-hidden />}
    </button>
    <span ref={menu} id={id} popover="auto" role="dialog" aria-label={label + ' options'}
      className={s.voiceMenu + ' nodrag nopan nowheel'}
      onToggle={event => setOpen(event.newState === 'open')}
      onPointerDown={event => event.stopPropagation()} onWheel={event => event.stopPropagation()}
      onMouseDown={event => {
        event.stopPropagation();
        const button = (event.target as Element).closest('button');
        if (button) {
          event.preventDefault();
          button.focus({ preventScroll: true });
        }
      }}
      onClick={event => event.stopPropagation()} onDoubleClick={event => event.stopPropagation()}
      onKeyDown={event => {
        event.stopPropagation();
        if (event.key === 'Escape') { event.preventDefault(); close(); }
      }}>
      {open && !disabled && <VoiceChoices value={value} stopPlayback={stopPlayback}
        choose={voice => { close(); if (voice !== value) onChange(voice); }} />}
    </span>
  </span>;
}

function VoiceChoices({ value, choose, stopPlayback }: Pick<Props, 'value' | 'stopPlayback'> & {
  choose: (voice: NarrationVoice) => void;
}) {
  const [query, setQuery] = useState('');
  const [preview, setPreview] = useState<{ voice: NarrationVoice; loading: boolean }>();
  const [error, setError] = useState('');
  const player = useRef<HTMLAudioElement | null>(null);
  const filter = query.trim().toLowerCase();
  const voices = NARRATION_VOICES.filter(voice =>
    voice.toLowerCase().includes(filter) || VOICE_PREVIEWS[voice].accent.toLowerCase().includes(filter));

  function release() {
    const audio = player.current;
    if (!audio) return;
    player.current = null;
    audio.onplaying = audio.onended = audio.onerror = null;
    audio.pause();
    audio.removeAttribute('src');
    audio.load();
  }
  useLayoutEffect(() => release, []);

  function toggle(voice: NarrationVoice) {
    release();
    setError('');
    setPreview(undefined);
    if (preview?.voice === voice) return;
    stopPlayback();
    const audio = new Audio();
    player.current = audio;
    setPreview({ voice, loading: true });
    const finish = (failed: boolean) => {
      if (player.current !== audio) return;
      release();
      setPreview(undefined);
      if (failed) setError('Could not play ' + voice + '. Try again.');
    };
    audio.onplaying = () => setPreview({ voice, loading: false });
    audio.onended = () => finish(false);
    audio.onerror = () => finish(true);
    audio.src = VOICE_PREVIEWS[voice].url;
    void audio.play().catch(() => finish(true));
  }

  function navigate(event: KeyboardEvent<HTMLSpanElement>) {
    const target = event.target as HTMLElement;
    const search = target instanceof HTMLInputElement;
    if (search && event.key === 'Enter' && voices.length) {
      event.preventDefault();
      choose(voices[0]);
      return;
    }
    if (!search && (event.key === 'ArrowLeft' || event.key === 'ArrowRight')) {
      event.preventDefault();
      target.parentElement?.querySelector<HTMLButtonElement>(event.key === 'ArrowRight' ? '[data-preview]' : '[data-choice]')?.focus();
      return;
    }
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    event.preventDefault();
    const column = target.hasAttribute('data-preview') ? '[data-preview]' : '[data-choice]';
    const buttons = [...event.currentTarget.querySelectorAll<HTMLButtonElement>(column)];
    const index = buttons.indexOf(target as HTMLButtonElement);
    const next = event.key === 'ArrowDown' ? index + 1 : search ? buttons.length - 1 : index - 1;
    (buttons[next] ?? event.currentTarget.querySelector('input'))?.focus();
  }

  return <span className={s.voiceContent} onKeyDown={navigate}>
    <span className={s.voiceSearch}>
      <Search size={14} aria-hidden />
      <input placeholder="Search voices" aria-label="Search voices" autoComplete="off" value={query}
        onChange={event => {
          release();
          setPreview(undefined);
          setError('');
          setQuery(event.target.value);
        }} />
      {query && <button type="button" aria-label="Clear search" onClick={event => {
        setQuery('');
        event.currentTarget.parentElement?.querySelector('input')?.focus();
      }}><X size={14} /></button>}
    </span>
    <span className={s.voiceList}>
      {voices.length === 0 && <span className={s.noVoices} role="status">No matching voices</span>}
      {voices.map(voice => {
        const sample = VOICE_PREVIEWS[voice];
        const active = preview?.voice === voice;
        return <span key={voice} className={s.voiceRow} data-active={active}>
          <button type="button" data-choice aria-pressed={voice === value} aria-label={'Choose ' + voice}
            className={s.voiceName} onClick={() => choose(voice)}>
            <span>{voice}</span>
            {voice === value && <Check size={13} aria-hidden />}
            <small>{sample.accent}</small>
          </button>
          <button type="button" data-preview className={s.voicePlay} onClick={() => toggle(voice)}
            title={active ? 'Stop preview' : 'Preview ' + voice}
            aria-label={active ? 'Stop ' + voice + ' preview' : 'Preview ' + voice}>
            {active ? preview.loading ? <Loader2 size={13} className="animate-spin" /> : <Square size={10} fill="currentColor" />
              : <Play size={11} fill="currentColor" />}
          </button>
        </span>;
      })}
    </span>
    {error && <span className={s.voiceMessage} role="alert">{error}</span>}
    {preview && VOICE_PREVIEWS[preview.voice].legacy &&
      <span className={s.voiceMessage} role="status">Legacy sample. The current voice may sound different.</span>}
  </span>;
}
