'use client';

import { useEffect, useRef, useState } from 'react';
import { LoaderCircle, UserRoundPlus, X } from 'lucide-react';
import { CharacterForm } from '@/components/canvas/nodes/CreateCharacterNode';
import { useCharacterTraining } from '@/lib/higgsfield/useCharacterTraining';
import { useChatStore } from '@/lib/stores/chatStore';
import { characterDraft } from '@/lib/characterNodes';
import type { CreateCharacterNodeData } from '@/types';

interface Props {
  sessionId: string;
  open: boolean;
  onOpen: () => void;
  onClose: () => void;
}

export default function CharacterDialog({ sessionId, open, onOpen, onClose }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [data, setData] = useState(() => characterDraft());
  const updateData = (patch: Partial<CreateCharacterNodeData>) => setData(current => ({ ...current, ...patch }));
  const previousChoice = useRef<string | undefined>(undefined);

  function select(id: string, explicit = false) {
    const chat = useChatStore.getState();
    if (chat.activeSessionId !== sessionId || chat.settings.model !== 'higgsfield-soul-2'
        || chat.referenceImages.some(Boolean) || (!explicit && chat.settings.higgsfieldSoulId !== previousChoice.current)) return;
    chat.updateSettings({ higgsfieldSoulId: id });
  }

  const training = useCharacterTraining({
    data, updateData, sourceType: 'chat', sourceId: sessionId, enabled: true,
    onReady: id => select(id),
  });

  useEffect(() => {
    const element = dialog.current;
    if (!open || !element) return;
    element.showModal();
    return () => element.close();
  }, [open]);

  // Leave the watcher mounted when the user returns to the composer.
  if (!open) {
    if (data.status !== 'processing' && data.status !== 'error') return null;
    return (
      <button type="button" onClick={onOpen}
        className="mb-2 flex max-w-full cursor-pointer items-center gap-2 rounded-xl border border-white/10 bg-[#222] px-3 py-2 text-xs text-white">
        {training.busy && <LoaderCircle size={14} className="shrink-0 animate-spin" />}
        <span className="truncate">{training.busy ? `Training ${data.name}…` : 'Review character training'}</span>
        <span className="underline">View</span>
      </button>
    );
  }
  return (
    <dialog ref={dialog} aria-labelledby="character-title" onCancel={event => { event.preventDefault(); onClose(); }}
      className="m-auto max-h-[90dvh] w-[380px] max-w-[calc(100vw-24px)] overflow-y-auto rounded-[20px] border border-white/10 bg-[#161617] p-3 text-white shadow-2xl backdrop:bg-black/60">
      <header className="mb-2 flex items-center gap-2 pl-1">
        <UserRoundPlus size={16} aria-hidden />
        <h2 id="character-title" className="flex-1 text-sm font-semibold">Create Character</h2>
        <button type="button" className="cursor-pointer rounded-md p-1.5 hover:bg-white/10" onClick={onClose} aria-label="Close">
          <X size={16} />
        </button>
      </header>
      <CharacterForm data={data} updateData={updateData} references={[]} standalone readOnly={false} gcsOnly={false}
        training={{ ...training, train: photos => {
          previousChoice.current = useChatStore.getState().settings.higgsfieldSoulId;
          return training.train(photos);
        } }} />
      {data.status === 'completed' && data.soulId && (
        <button type="button" className="mt-2 w-full cursor-pointer rounded-xl bg-white py-2 text-xs font-semibold text-black"
          onClick={() => { select(data.soulId!, true); onClose(); }}>
          Use in Soul 2
        </button>
      )}
    </dialog>
  );
}
