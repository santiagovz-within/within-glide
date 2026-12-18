import { createClient } from '@/lib/supabase/client';
import { canonicalizeGcsValue } from '@/lib/utils/mediaUtils';
import type { NarrationScript } from './narration';

interface Snapshot { revision: string; script: NarrationScript }
export type SaveState = 'saved' | 'saving' | 'error' | 'conflict';

const writes = new Map<string, Promise<void>>();

export async function loadNarrationDraft(sessionId: string): Promise<Snapshot | null> {
  // A quick switch back to a session must see the write from the previous editor.
  await writes.get(sessionId);
  const { data, error } = await createClient().from('chat_sessions').select('narration')
    .eq('id', sessionId).eq('kind', 'audio').single();
  if (error || !data) throw new Error('Could not load the narration script. Please try again.');
  return data.narration;
}

/** Serialize writes per recording. A stale tab cannot silently replace another mix. */
export function draftWriter(sessionId: string, initial: Snapshot | null, notify: (state: SaveState) => void) {
  let revision = initial?.revision;
  let draft: NarrationScript | undefined;
  let timer: ReturnType<typeof setTimeout>;
  let inFlight: Promise<void> | undefined;
  const flush = (): Promise<void> => {
    clearTimeout(timer);
    if (inFlight) return inFlight;
    if (!draft) return Promise.resolve();
    const write = async () => {
      while (draft) {
        const current = draft;
        const narration = { revision: crypto.randomUUID(), script: canonicalizeGcsValue(current) };
        const query = createClient().from('chat_sessions').update({ narration, updated_at: new Date().toISOString() })
          .eq('id', sessionId).eq('kind', 'audio');
        const { data, error } = await (revision ? query.eq('narration->>revision', revision) : query.is('narration', null))
          .select('id').maybeSingle();
        if (error) throw new Error('Could not save your script. Retry before leaving the session.');
        if (!data) {
          notify('conflict');
          throw new Error('This script changed in another tab. Reopen the session to load it.');
        }
        revision = narration.revision;
        if (current === draft) draft = undefined;
      }
      notify('saved');
    };
    const task = write().finally(() => {
      if (writes.get(sessionId) === task) writes.delete(sessionId);
      inFlight = undefined;
    });
    inFlight = task;
    writes.set(sessionId, task);
    return task;
  };
  return {
    change(next: NarrationScript) {
      draft = next;
      notify('saving');
      clearTimeout(timer);
      timer = setTimeout(() => void flush().catch(() => notify('error')), 400);
    },
    flush,
  };
}
