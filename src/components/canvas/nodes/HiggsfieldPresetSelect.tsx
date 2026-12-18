import Image from 'next/image';
import { Palette, Plus, UserRound } from 'lucide-react';
import { NodeSelect } from './NodeSelect';

interface PresetSelectProps {
  presets: readonly { id: string; name: string; previewUrl?: string }[];
  label: string;
  noneLabel: string;
  value?: string;
  onChange: (id: string | undefined) => void;
  onCreate?: () => void;
  standalone?: boolean;
  kind?: 'style' | 'character';
}

/** Keep provider IDs as values even when two styles have the same display name. */
export function HiggsfieldPresetSelect({ presets, label, noneLabel, value, onChange, onCreate, standalone, kind }: PresetSelectProps) {
  const byId = new Map(presets.map(preset => [preset.id, preset]));
  const selected = value && byId.has(value) ? value : '';
  const Icon = kind === 'character' ? UserRound : Palette;
  const create = kind === 'character' && onCreate;
  const createKey = '__create__';
  if (create && !presets.length) {
    return (
      <button type="button" className="nodrag flex w-full cursor-pointer items-center justify-center gap-1.5 rounded-lg border border-white/10 bg-white/5 px-2 py-2 text-xs text-white hover:bg-white/10"
        onClick={create}>
        <Plus size={14} aria-hidden /> Create character
      </button>
    );
  }
  function thumbnail(id: string) {
    if (id === createKey && create) return <Plus size={14} aria-hidden />;
    const url = byId.get(id)?.previewUrl;
    return url
      ? <Image src={url} alt="" width={20} height={20} unoptimized draggable={false} referrerPolicy="no-referrer"
          className="size-5 shrink-0 rounded object-cover" />
      : <Icon size={14} color="#fff" aria-hidden />;
  }
  return (
    <div className="w-full min-w-0">
      <NodeSelect standalone={standalone} size={standalone ? 'large' : 'default'} placement={standalone ? 'top' : 'bottom'}
        label={label} options={['', ...(create ? [createKey] : []), ...byId.keys()]} value={selected}
        onChange={id => id === createKey && create ? create() : onChange(id || undefined)}
        optionLabel={id => <span className="text-[#fff]">{id === createKey && create ? 'Create character' : byId.get(id)?.name ?? noneLabel}</span>}
        optionIcon={thumbnail} leadingIcon={thumbnail(selected)} />
    </div>
  );
}
