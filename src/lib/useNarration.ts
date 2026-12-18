'use client';

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useNarrationPlayback } from './useNarrationPlayback';
import { budgetFetch } from '@/lib/budgetClient';
import { pollAudioGeneration } from '@/lib/audioGeneration';
import { NARRATION_CONFIRMATION_TIMEOUT, useAudioStore } from '@/lib/stores/audioStore';
import { useGalleryStore } from '@/lib/stores/galleryStore';
import { createClient } from '@/lib/supabase/client';
import { downloadFromUrl } from '@/lib/utils/download';
import { normalizeNarrationSettings, type NarrationSettings } from '@/lib/api/narration';
import {
  chooseTake, MAX_PARAGRAPHS, narrationStats, newParagraph, newScript, paragraphError,
  replaceParagraphs, scriptText, setDefaults, setScriptText, settleTake, splitParagraphs,
  type NarrationParagraph, type NarrationScript, type NarrationSource,
} from '@/lib/narration';
import type { Generation } from '@/types';

interface Options {
  source: NarrationSource;
  value?: NarrationScript;
  onChange: (value: NarrationScript) => void;
  connectedText?: string;
  beforeGenerate?: (reserved: NarrationScript) => void | Promise<void>;
}

const message = (e: unknown) => e instanceof Error ? e.message : 'Please try again.';
const post = (url: string, body: unknown) => budgetFetch(url, {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  signal: AbortSignal.timeout(120_000),
});

export function useNarration({ source, value, onChange, connectedText, beforeGenerate }: Options) {
  const [blank] = useState(newScript);
  const script = value ?? blank;
  const latest = useRef(script);
  const save = useRef(onChange);
  const mounted = useRef(false);
  const submitting = useRef(false);
  const [working, setWorking] = useState<'submitting' | 'assembling' | null>(null);
  const [error, setError] = useState('');
  const playback = useNarrationPlayback(script);
  const stats = narrationStats(script);
  const connected = connectedText !== undefined;
  const { sourceId, sourceType, nodeId } = source;
  const busy = !!working || stats.pending > 0;
  const text = scriptText(script);
  const linkedParts = connectedText === undefined ? undefined : splitParagraphs(connectedText);
  const linked = linkedParts?.join('\n\n');
  const lockedConflict = linkedParts !== undefined && script.paragraphs.some((p, i) =>
    p.locked && linkedParts[i] !== p.text);

  useLayoutEffect(() => {
    latest.current = script;
    save.current = onChange;
  }, [script, onChange]);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const commit = useCallback((next: NarrationScript) => {
    if (!mounted.current) return;
    latest.current = next;
    save.current(next);
  }, []);
  useEffect(() => {
    if (sourceId && !busy && !lockedConflict && linked !== undefined && linked !== text) {
      commit(setScriptText(latest.current, linked));
    }
  }, [sourceId, busy, lockedConflict, linked, text, commit]);

  // Recover by the UUID saved before POST, including after a lost submission
  // response. Polling never submits another paid request.
  const pendingIds = script.paragraphs.flatMap(p => p.pending ? [p.pending.id] : []).join(',');
  useEffect(() => {
    if (!sourceId || !pendingIds) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout>;
    const check = async () => {
      try {
        const ids = pendingIds.split(',');
        const { data, error: lookupError } = await createClient().from('generations').select('*')
          .in('id', ids).eq('source_type', sourceType).eq('source_id', sourceId)
          .eq('media_type', 'audio').eq('parameters->>operation', 'narration-take');
        if (cancelled || lookupError || !data) return;
        const owned = (data as Generation[]).filter(g => (g.node_id ?? undefined) === nodeId);
        // A session load can see a reservation just before Fal accepts or
        // rejects it. Keep the dashboard in sync even if no poll was needed.
        const updated = owned.filter(g => g.status !== 'pending' &&
          useAudioStore.getState().generations[g.id]?.status !== g.status);
        if (updated.length) useAudioStore.getState().mergeGenerations(updated);
        const queued = owned.filter(g => g.status === 'processing' && g.fal_request_id);
        for (let i = 0; i < queued.length && !cancelled; i += 4) {
          await Promise.allSettled(queued.slice(i, i + 4).map(pollAudioGeneration));
        }
        if (cancelled) return;
        let next = latest.current;
        for (const row of next.paragraphs) {
          const pending = row.pending;
          if (!pending || !ids.includes(pending.id)) continue;
          const saved = owned.find(g => g.id === pending.id && g.parameters.paragraphId === row.id);
          const cached = useAudioStore.getState().generations[pending.id];
          const generation = saved && cached && (cached.status === 'completed' || cached.status === 'failed') ? cached : saved;
          if (generation?.status === 'completed' && generation.media_url) {
            next = settleTake(next, pending.id, {
              id: pending.id, text: generation.prompt ?? row.text, url: generation.media_url,
              settings: normalizeNarrationSettings(generation.parameters.settings),
              duration: generation.duration_seconds ?? undefined,
            });
          } else if (generation?.status === 'failed') {
            next = settleTake(next, pending.id, generation.error_message || 'Could not generate this paragraph.');
          } else if (!working && !generation?.fal_request_id && Date.now() - pending.startedAt > NARRATION_CONFIRMATION_TIMEOUT) {
            next = settleTake(next, pending.id, 'Submission unconfirmed. Check your usage before retrying.');
          }
        }
        if (next !== latest.current) commit(next);
      } catch { /* Retry transport errors without discarding a paid take. */ }
      finally { if (!cancelled) timer = setTimeout(check, 3_000); }
    };
    void check();
    return () => { cancelled = true; clearTimeout(timer); };
  }, [sourceId, sourceType, nodeId, pendingIds, working, commit]);

  function edit(rows: NarrationParagraph[]) {
    if (busy || !sourceId) return;
    setError('');
    commit(replaceParagraphs(script, rows));
  }
  function changeText(next: string) {
    if (busy || !sourceId || connected || script.paragraphs.some(p => p.locked)) return;
    setError('');
    commit(setScriptText(script, next));
  }
  function update(id: string, patch: Partial<NarrationParagraph>) {
    edit(script.paragraphs.map(row => {
      if (row.id !== id || (row.locked && patch.locked !== false)) return row;
      return { ...row, error: undefined, ...patch };
    }));
  }
  function updateDefaults(patch: Partial<NarrationSettings>) {
    if (busy || !sourceId) return;
    setError('');
    commit(setDefaults(script, patch));
  }
  function changeParagraph(id: string, content: string) {
    if (connected) return;
    const remaining = Math.max(0, MAX_PARAGRAPHS - script.paragraphs.length + 1);
    const parts = splitParagraphs(content.replace(/\n\s*\n/g, '\n\n'), remaining);
    edit(script.paragraphs.flatMap(row => row.id !== id || row.locked ? [row] : [
      { ...row, text: parts[0], error: undefined },
      ...parts.slice(1).map(part => newParagraph(row.settings, part)),
    ]));
  }
  function selectTake(row: NarrationParagraph, takeId: string) {
    update(row.id, chooseTake(row, takeId, connected));
  }
  function move(index: number, offset: number) {
    if (connected) return;
    const rows = [...script.paragraphs];
    if (!rows[index + offset] || rows[index].locked || rows[index + offset].locked) return;
    [rows[index], rows[index + offset]] = [rows[index + offset], rows[index]];
    edit(rows);
  }
  function add() {
    if (!connected && script.paragraphs.length < MAX_PARAGRAPHS) edit([...script.paragraphs, newParagraph(script.defaults)]);
  }
  function remove(id: string) {
    if (!connected && script.paragraphs.length > 1) edit(script.paragraphs.filter(p => p.id !== id || p.locked));
  }

  async function download(url: string, filename: string) {
    setError('');
    try { await downloadFromUrl(url, filename); }
    catch { if (mounted.current) setError('Could not download this recording. Please try again.'); }
  }

  async function generate(onlyId?: string) {
    if (busy || lockedConflict || submitting.current || !sourceId || script.paragraphs.length > MAX_PARAGRAPHS) return;
    const targets = onlyId ? script.paragraphs.filter(p => p.id === onlyId && !p.locked) : stats.changed;
    if (!targets.length || targets.some(paragraphError)) return;
    submitting.current = true;
    setWorking('submitting');
    setError('');
    const jobs = targets.map(row => ({ row, id: crypto.randomUUID(), startedAt: Date.now() }));
    const reserved = script.paragraphs.map(row => {
      const job = jobs.find(j => j.row.id === row.id);
      return job ? { ...row, pending: { id: job.id, startedAt: job.startedAt }, error: undefined } : row;
    });
    const draft = replaceParagraphs(script, reserved);
    commit(draft);
    try {
      await beforeGenerate?.(draft);
      for (let i = 0; i < jobs.length; i += 3) {
        await Promise.all(jobs.slice(i, i + 3).map(async ({ row, id }) => {
          const index = script.paragraphs.indexOf(row);
          try {
            const response = await post('/api/fal/narration', {
              ...source, paragraphId: row.id, takeId: id, text: row.text.trim(), settings: row.settings,
              previousText: script.paragraphs[index - 1]?.text.slice(-500),
              nextText: script.paragraphs[index + 1]?.text.slice(0, 500),
            });
            const result = await response.json();
            if (result.status === 'failed' || (!response.ok && response.status < 500)) {
              commit(settleTake(latest.current, id, result.details || result.error || 'Could not submit this paragraph.'));
            }
          } catch { /* The durable reservation will be checked on the next poll. */ }
        }));
      }
    } catch (e) {
      const reason = message(e);
      commit(jobs.reduce((draft, job) => settleTake(draft, job.id, reason), latest.current));
      setError(reason);
    } finally {
      submitting.current = false;
      if (mounted.current) setWorking(null);
    }
  }

  async function assemble() {
    if (!sourceId || lockedConflict || submitting.current || busy || !stats.canAssemble) return;
    const generationIds = script.paragraphs.map(row => row.selectedId!);
    submitting.current = true;
    setWorking('assembling');
    setError('');
    try {
      const response = await post('/api/fal/narration/assemble', { ...source, generationIds });
      const result = await response.json();
      if (!response.ok || !result.generation?.id || !result.mediaUrl) throw new Error(result.details || result.error || 'Could not assemble this narration.');
      const generation = result.generation as Generation;
      const gallery = useGalleryStore.getState();
      gallery.setGenerations([generation, ...gallery.generations.filter(g => g.id !== generation.id)]);
      if (sourceType === 'chat') useAudioStore.getState().mergeGenerations([generation]);
      if (mounted.current && latest.current.paragraphs.length === generationIds.length &&
          latest.current.paragraphs.every((p, i) => p.selectedId === generationIds[i])) {
        commit({ ...latest.current, track: {
          id: generation.id, url: result.mediaUrl, generationIds, duration: generation.duration_seconds ?? undefined,
        } });
      }
    } catch (e) { if (mounted.current) setError(message(e)); }
    finally { submitting.current = false; if (mounted.current) setWorking(null); }
  }

  const summary = stats.pending ? `Generating ${stats.pending} of ${script.paragraphs.length}`
    : script.track ? '1 assembled track' : stats.changed.length && stats.ready
      ? `${stats.changed.length} changed · ${stats.ready} ready` : `${stats.ready} of ${script.paragraphs.length} ready`;
  return {
    script, text, connected, stats, busy, working, lockedConflict, summary, playback,
    error: lockedConflict ? 'The connected prompt changed a locked paragraph. Unlock it to sync the script.' : error || playback.error,
    readOnly: !sourceId, changeText,
    changeParagraph, selectTake, add, remove, move, update, updateDefaults, generate, assemble, download,
  };
}

export type NarrationController = ReturnType<typeof useNarration>;
