'use client';

import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Check, ChevronDown } from 'lucide-react';
import styles from './ImageEditorPreview.module.css';

interface Option { value: string; label: string; description?: string }
interface MenuPosition { top: number; left: number; width: number; maxHeight: number }

function measure(trigger: HTMLButtonElement): MenuPosition {
  const rect = trigger.getBoundingClientRect();
  return { top: rect.bottom + 8, left: rect.left, width: rect.width, maxHeight: Math.max(0, Math.min(280, window.innerHeight - rect.bottom - 20)) };
}

export function EditorSelect({ id, label, options, value, disabled, onChange }: {
  id: string; label: string; options: Option[]; value: string; disabled?: boolean; onChange: (value: string) => void;
}) {
  const trigger = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const search = useRef({ text: '', time: 0 });
  const [menu, setMenu] = useState<{ host: Element; position: MenuPosition } | null>(null);
  const [active, setActive] = useState(0);
  const selectedIndex = Math.max(0, options.findIndex(option => option.value === value));
  const selected = options[selectedIndex];
  const open = !!menu && !disabled;

  function show(index = selectedIndex) {
    if (disabled || !trigger.current || !options.length) return;
    const host = trigger.current.closest('[role="dialog"]');
    if (!host) return;
    setActive(index);
    setMenu({ host, position: measure(trigger.current) });
  }

  function choose(index: number) {
    const option = options[index];
    if (!option) return;
    setMenu(null);
    trigger.current?.focus({ preventScroll: true });
    onChange(option.value);
  }

  useLayoutEffect(() => {
    if (open) list.current?.querySelector<HTMLElement>(`[data-index="${active}"]`)?.scrollIntoView({ block: 'nearest' });
  }, [open, active]);

  useEffect(() => {
    if (!open) return;
    function dismiss(event: Event) {
      const target = event.target as Node;
      if (!trigger.current?.contains(target) && !list.current?.contains(target)) setMenu(null);
    }
    function reposition(event: Event) {
      if (list.current?.contains(event.target as Node)) return;
      if (trigger.current) {
        const position = measure(trigger.current);
        setMenu(current => current ? { ...current, position } : null);
      }
    }
    document.addEventListener('pointerdown', dismiss, true);
    document.addEventListener('focusin', dismiss);
    window.addEventListener('resize', reposition);
    window.addEventListener('scroll', reposition, true);
    return () => {
      document.removeEventListener('pointerdown', dismiss, true);
      document.removeEventListener('focusin', dismiss);
      window.removeEventListener('resize', reposition);
      window.removeEventListener('scroll', reposition, true);
    };
  }, [open]);

  return <>
    <label id={`${id}-label`} className={styles.sectionLabel} htmlFor={id}>{label}</label>
    <button id={id} type="button" ref={trigger} className={styles.editorSelectTrigger} role="combobox"
      aria-labelledby={`${id}-label`} aria-haspopup="listbox" aria-expanded={open}
      aria-controls={open ? `${id}-list` : undefined} aria-activedescendant={open ? `${id}-option-${active}` : undefined}
      disabled={disabled || !options.length} onClick={() => open ? setMenu(null) : show()}
      onKeyDown={event => {
        if (event.key === 'Escape' && open) { event.preventDefault(); event.stopPropagation(); setMenu(null); return; }
        if (event.key === 'Tab') { setMenu(null); return; }
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault(); event.stopPropagation();
          if (open) choose(active); else show();
          return;
        }
        let next: number | undefined;
        if (event.key === 'ArrowDown') next = open ? (active + 1) % options.length : selectedIndex;
        else if (event.key === 'ArrowUp') next = open ? (active - 1 + options.length) % options.length : selectedIndex;
        else if (event.key === 'Home') next = 0;
        else if (event.key === 'End') next = options.length - 1;
        else if (event.key.length === 1 && !event.metaKey && !event.ctrlKey && !event.altKey) {
          const now = Date.now();
          search.current = { text: (now - search.current.time < 700 ? search.current.text : '') + event.key.toLowerCase(), time: now };
          const match = options.findIndex(option => option.label.toLowerCase().startsWith(search.current.text));
          if (match >= 0) next = match;
        }
        if (next !== undefined) {
          event.preventDefault(); event.stopPropagation();
          if (open) setActive(next); else show(next);
        }
      }}>
      <span>{selected?.label}{selected?.description ? ` · ${selected.description}` : ''}</span>
      <ChevronDown size={16} aria-hidden="true" />
    </button>
    {open && menu && createPortal(<div ref={list} id={`${id}-list`} role="listbox" aria-labelledby={`${id}-label`}
      className={styles.editorSelectMenu} style={menu.position}>
      {options.map((option, index) => <button key={option.value} id={`${id}-option-${index}`} type="button" role="option"
        tabIndex={-1} aria-selected={option.value === value} data-index={index} data-active={index === active}
        className={styles.editorSelectOption} onMouseMove={() => setActive(index)}
        onPointerDown={event => event.preventDefault()} onClick={() => choose(index)}>
        <span><strong>{option.label}</strong>{option.description && <small>{option.description}</small>}</span>
        {option.value === value && <Check size={15} aria-hidden="true" />}
      </button>)}
    </div>, menu.host)}
  </>;
}
