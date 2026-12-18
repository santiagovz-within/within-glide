'use client';

import { useEffect, useState } from 'react';
import { Check, ChevronRight, Loader2 } from 'lucide-react';
import { useNarration } from '@/lib/useNarration';
import { draftWriter, loadNarrationDraft, type SaveState } from '@/lib/narrationDraft';
import { NEW_RECORDING_SESSION } from '@/lib/audioGeneration';
import { useAudioStore } from '@/lib/stores/audioStore';
import { createClient } from '@/lib/supabase/client';
import type { ChatSession, Generation } from '@/types';
import type { NarrationScript } from '@/lib/narration';
import { NarrationEditor } from './NarrationEditor';
import s from './Narration.module.css';

type Snapshot = Awaited<ReturnType<typeof loadNarrationDraft>>;
interface Props { session: ChatSession; tracks: Generation[]; onSelect: (id: string) => void }

export function NarrationSession(props: Props) {
  const [snapshot, setSnapshot] = useState<Snapshot>();
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);
  const id = props.session.id;
  useEffect(() => {
    let cancelled = false;
    loadNarrationDraft(id).then(next => {
      if (!cancelled) setSnapshot(next);
    }).catch(() => {
      if (!cancelled) setError('Could not open your script.');
    });
    return () => { cancelled = true; };
  }, [id, attempt]);
  if (error) return <div className={s.session} role="alert">{error} <button className="underline" onClick={() => {
    setError(''); setAttempt(n => n + 1);
  }}>Retry</button></div>;
  if (snapshot === undefined) return <div className={s.session}><Loader2 size={18} className="animate-spin" aria-label="Loading script" /></div>;
  return <SessionEditor {...props} initial={snapshot} />;
}

function SessionEditor({ session, tracks, onSelect, initial }: Props & { initial: Snapshot }) {
  const [script, setScript] = useState(initial?.script);
  const [state, setState] = useState<SaveState>('saved');
  const [writer] = useState(() => draftWriter(session.id, initial, status => {
    setState(current => current === 'conflict' ? 'conflict' : status);
  }));
  const controller = useNarration({
    source: { sourceType: 'chat', sourceId: state === 'conflict' ? '' : session.id },
    value: script,
    onChange: (next: NarrationScript) => { setScript(next); writer.change(next); },
    beforeGenerate: async () => {
      await writer.flush();
      const title = script?.paragraphs.find(p => p.text.trim())?.text.trim().slice(0, 60);
      if (!title || session.title !== NEW_RECORDING_SESSION) return;
      const { data } = await createClient().from('chat_sessions').update({ title })
        .eq('id', session.id).eq('kind', 'audio').eq('title', NEW_RECORDING_SESSION).select('id').maybeSingle();
      if (data) useAudioStore.getState().updateSession(session.id, { title, updated_at: new Date().toISOString() });
    },
  });
  useEffect(() => {
    const flush = () => { void writer.flush().catch(() => setState('error')); };
    window.addEventListener('pagehide', flush);
    return () => { window.removeEventListener('pagehide', flush); flush(); };
  }, [writer]);
  return <div className={s.session}>
    <NarrationEditor controller={controller} />
    <div className={s.saved} role="status">
      {state === 'saving' ? 'Saving…' : state === 'conflict' ? 'This script changed in another tab. Reopen the session to load it.'
        : state === 'error' ? <>Could not save this script. <button onClick={() => void writer.flush().catch(() => setState('error'))}>Retry</button></>
        : script ? <><Check size={13} /> Script saved</> : null}
    </div>
    {tracks.length > 0 && <details className={s.history}>
      <summary>Assembled tracks ({tracks.length})</summary>
      {tracks.map(track => <button key={track.id} className={s.historyItem + ' w-full text-left'} onClick={() => onSelect(track.id)}>
        <span>{track.prompt}</span><small>{new Date(track.created_at).toLocaleString()}</small><ChevronRight size={14} />
      </button>)}
    </details>}
  </div>;
}
