'use client';

import { useCallback, useEffect, useState } from 'react';
import type { HiggsfieldUsage } from '@/lib/higgsfield/usage';

type Style = { id: string; name: string; previewUrl?: string };
export type HiggsfieldDailyCredits = Pick<HiggsfieldUsage, 'used' | 'limit' | 'remaining' | 'unknown'>;
type Options = {
  connected: boolean; isAdmin: boolean; usage?: HiggsfieldDailyCredits;
  presets: Style[]; soulStyles: Style[]; soulCharacters: Style[];
};
type Gallery = 'soul' | 'genjutsu' | 'connection';
const empty: Options = { connected: false, isAdmin: false, presets: [], soulStyles: [], soulCharacters: [] };

// Coalesce concurrent nodes, but never cache a user's account between sessions.
const pending: Partial<Record<Gallery, Promise<Options>>> = {};
function readOptions(model: Gallery) {
  const url = model === 'connection' ? '/api/higgsfield/connection' : '/api/higgsfield/options?model=' + model;
  pending[model] ??= fetch(url, { cache: 'no-store', signal: AbortSignal.timeout(30_000) })
    .then(async response => {
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || 'Could not load Higgsfield.');
      return { ...empty, ...result } as Options;
    }).finally(() => { delete pending[model]; });
  return pending[model];
}

// One lightweight read per batch of submissions, shared by all mounted models.
// Never load the admin's per-person breakdown into the canvas.
let pendingUsage: Promise<HiggsfieldDailyCredits> | undefined;
function readUsage() {
  pendingUsage ??= fetch('/api/higgsfield/usage?summary=1', { cache: 'no-store', signal: AbortSignal.timeout(15_000) })
    .then(async response => {
      if (!response.ok) throw new Error('Could not refresh usage.');
      return await response.json() as HiggsfieldDailyCredits;
    }).finally(() => { pendingUsage = undefined; });
  return pendingUsage;
}

export function useHiggsfieldOptions(enabled: boolean, model: Gallery = 'soul') {
  const [options, setOptions] = useState<Options | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const retry = useCallback(() => setAttempt(n => n + 1), []);
  useEffect(() => {
    if (!enabled) return;
    let active = true;
    let usageTimer: ReturnType<typeof setTimeout>;
    function usageChanged() {
      clearTimeout(usageTimer);
      usageTimer = setTimeout(async () => {
        const usage = await readUsage().catch(() => undefined);
        if (active) setOptions(value => value?.connected ? { ...value, usage } : value);
      }, 200);
    }
    // A finished job can become ready before the list endpoint catches up.
    const ready = new Map<string, Style>();
    function withReady(value: Options) {
      if (!value.connected) ready.clear();
      for (const character of value.soulCharacters) ready.delete(character.id);
      return ready.size ? { ...value, soulCharacters: [...ready.values(), ...value.soulCharacters] } : value;
    }
    function characterReady(event: Event) {
      const character = (event as CustomEvent<Style>).detail;
      ready.set(character.id, character);
      setOptions(value => value?.connected && !value.soulCharacters.some(item => item.id === character.id)
        ? { ...value, soulCharacters: [character, ...value.soulCharacters] } : value);
      load();
    }
    function load() {
      readOptions(model).then(value => {
        if (active) { setOptions(withReady(value)); setError(null); }
      }).catch(reason => {
        if (active) {
          setOptions(null);
          setError(reason instanceof Error ? reason.message : 'Could not load Higgsfield.');
        }
      });
    }
    load();
    window.addEventListener('focus', load);
    if (model !== 'connection') window.addEventListener('higgsfield:usage-changed', usageChanged);
    if (model === 'soul') window.addEventListener('higgsfield:character-ready', characterReady);
    return () => {
      active = false;
      clearTimeout(usageTimer);
      window.removeEventListener('focus', load);
      window.removeEventListener('higgsfield:usage-changed', usageChanged);
      window.removeEventListener('higgsfield:character-ready', characterReady);
    };
  }, [enabled, attempt, model]);
  return { ...(options ?? empty), loading: enabled && !options && !error, error, retry };
}
