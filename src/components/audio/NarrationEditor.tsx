'use client';

import { useLayoutEffect, useRef, useState } from 'react';
import {
  ArrowDown, ArrowUp, AudioLines, Check, ChevronDown, Download, FileAudio, Loader2, Lock, LockOpen,
  Mic, Pencil, Play, Plus, RefreshCw, SlidersHorizontal, Sparkles, Square, Trash2,
} from 'lucide-react';
import type { NarrationController } from '@/lib/useNarration';
import { MAX_PARAGRAPHS, needsSpeech, paragraphError, selectedTake, type NarrationParagraph } from '@/lib/narration';
import {
  estimateNarrationCost, getNarrationModel, NARRATION_LANGUAGES, NARRATION_MODELS,
  normalizeNarrationSettings, type NarrationSettings,
} from '@/lib/api/narration';
import { NarrationVoicePicker } from './NarrationVoicePicker';
import { NarrationWaveform } from './NarrationWaveform';
import s from './Narration.module.css';

type Props = { controller: NarrationController; compact?: boolean };
const costLabel = (cost: number) => cost > 0 && cost < 0.0001 ? '< $0.0001' : '≈ $' + cost.toFixed(4);
const models = NARRATION_MODELS.map(m => ({ value: m.id, label: m.name.replace('ElevenLabs ', '') }));
const speeds = Array.from({ length: 11 }, (_, i) => {
  const speed = (14 + i) / 20;
  return { value: String(speed), label: speed.toFixed(i % 2 ? 2 : 1) + '×' };
});

function Picker({ label, value, options, disabled, onChange }: {
  label: string; value: string; options: readonly { value: string; label: string }[];
  disabled?: boolean; onChange: (next: string) => void;
}) {
  return <label className={s.picker} title={label}>
    <span>{options.find(option => option.value === value)?.label ?? value}</span>
    {!disabled && <ChevronDown size={11} aria-hidden />}
    <select aria-label={label} value={value} disabled={disabled} onChange={event => onChange(event.target.value)}>
      {options.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
    </select>
  </label>;
}

function VoiceSettings({ settings, change, disabled, label }: {
  settings: NarrationSettings; disabled: boolean; label: string; change: (patch: Partial<NarrationSettings>) => void;
}) {
  const model = getNarrationModel(settings.model)!;
  const slider = (key: 'stability' | 'similarityBoost' | 'style', name: string) =>
    <label className={s.slider}>{name}
      <input type="range" aria-label={label + ' ' + name} min={0} max={1} step={0.01} disabled={disabled}
        value={settings[key]} onChange={e => change({ [key]: Number(e.target.value) })} />
      <output>{Math.round(settings[key] * 100)}%</output>
    </label>;
  return <div className={s.tuning}>
    <div className={s.setting}>Language
      <Picker label={label + ' language'} value={settings.languageCode} disabled={disabled}
        options={NARRATION_LANGUAGES.map(l => ({ value: l.code, label: l.name }))} onChange={languageCode => change({ languageCode })} />
    </div>
    <div className={s.setting} title="How numbers, dates and abbreviations are read aloud">Text normalization
      <Picker label={label + ' text normalization'} value={settings.normalization} disabled={disabled}
        options={['auto', 'on', 'off'].map(value => ({ value, label: value[0].toUpperCase() + value.slice(1) }))}
        onChange={v => change({ normalization: v as NarrationSettings['normalization'] })} />
    </div>
    {model.supportsSpeed && <div className={s.setting}>Speed
      <Picker label={label + ' speed'} value={String(settings.speed)} options={speeds} disabled={disabled}
        onChange={v => change({ speed: Number(v) })} />
    </div>}
    {model.id === 'elevenlabs-eleven-v3'
      ? <div className={s.setting}>Stability
          <Picker label={label + ' stability'} value={String(settings.stability)} disabled={disabled}
            options={['Creative', 'Natural', 'Robust'].map((name, i) => ({ value: String(i / 2), label: name }))}
            onChange={v => change({ stability: Number(v) })} />
        </div>
      : slider('stability', 'Stability')}
    {model.supportsSimilarity && slider('similarityBoost', 'Similarity')}
    {model.supportsSpeed && slider('style', 'Style')}
    {model.supportsTags && <p>Use inline cues like <code>[whispers]</code> or <code>[laughs]</code> to direct the performance.</p>}
  </div>;
}

export function NarrationDefaults({ controller: c, compact }: Props) {
  const [open, setOpen] = useState(false);
  const { defaults } = c.script;
  const disabled = c.busy || c.readOnly;
  return <div className={s.defaults} data-compact={compact}>
    <div className={s.defaultLine}>
      <span className={s.model}><AudioLines size={15} />{!compact && <span>ElevenLabs</span>}
        <Picker label="Default narration model" value={defaults.model} options={models} disabled={disabled}
          onChange={model => c.updateDefaults({ model })} />
      </span>
      <span className={s.defaultVoice}>{!compact && <span>Voice</span>}
        <NarrationVoicePicker label="Default voice" value={defaults.voice} disabled={disabled} stopPlayback={c.playback.stop}
          onChange={voice => c.updateDefaults({ voice })} />
      </span>
      {!compact && <button className={s.icon} title="Voice settings for all unlocked paragraphs" aria-label="Default voice settings"
        aria-expanded={open} onClick={() => setOpen(v => !v)}><SlidersHorizontal size={15} /></button>}
    </div>
    {open && <div className={s.globalSettings}>
      <div className={s.hint}>Changes apply to all unlocked paragraphs.</div>
      <VoiceSettings settings={defaults} disabled={disabled} label="Default" change={c.updateDefaults} />
    </div>}
  </div>;
}

function Paragraph({ controller: c, row, index }: Props & { row: NarrationParagraph; index: number }) {
  const [open, setOpen] = useState(false);
  const input = useRef<HTMLTextAreaElement>(null);
  const number = index + 1;
  const label = 'Paragraph ' + number;
  const selected = selectedTake(row);
  const active = selected && c.playback.playing === selected.id;
  const dirty = needsSpeech(row);
  const edited = !!selected && dirty;
  const style = getNarrationModel(row.settings.model)!;
  const count = Array.from(row.text.trim()).length;
  const invalid = paragraphError(row);
  const disabled = c.busy || c.readOnly || row.locked;
  const change = (patch: Partial<NarrationSettings>) => c.update(row.id, { settings: normalizeNarrationSettings({ ...row.settings, ...patch }) });
  const estimate = costLabel(estimateNarrationCost(row.settings.model, count));
  useLayoutEffect(() => {
    const area = input.current;
    if (!area) return;
    function size() {
      area!.style.height = 'auto';
      area!.style.height = area!.scrollHeight + 'px';
    }
    size();
    let width = area.parentElement!.getBoundingClientRect().width;
    let frame: number | undefined;
    const resize = new ResizeObserver(([entry]) => {
      // React to wrapping, not to the height change from our own measurement.
      if (entry.contentRect.width === width) return;
      width = entry.contentRect.width;
      if (frame !== undefined) cancelAnimationFrame(frame);
      frame = requestAnimationFrame(size);
    });
    resize.observe(area.parentElement!);
    return () => {
      resize.disconnect();
      if (frame !== undefined) cancelAnimationFrame(frame);
    };
  }, [row.text, open]);
  return <div className={s.paragraph} data-edited={edited} data-active={!!active}>
    <span className={s.number}>{String(number).padStart(2, '0')}</span>
    <button className={s.play} aria-label={(active ? 'Stop' : 'Play') + ' paragraph ' + number} disabled={!selected}
      onClick={() => selected && c.playback.play(selected.id)}>{active ? <Square size={11} fill="currentColor" /> : <Play size={12} fill="currentColor" />}</button>
    <div className={s.copy}>
      <textarea ref={input} rows={1} aria-label={label + ' text'} data-script-row={index}
        placeholder={index === 0 ? 'Write or paste your script. Use a blank line between paragraphs.' : 'Write the next paragraph…'}
        readOnly={disabled || c.connected} value={row.text} onChange={e => c.changeParagraph(row.id, e.currentTarget.value)} />
      <div className={s.meta}>
        <NarrationVoicePicker label={label + ' voice'} value={row.settings.voice} disabled={disabled} stopPlayback={c.playback.stop}
          onChange={voice => change({ voice })} />
        {style.supportsSpeed && <Picker label={label + ' pace'} value={String(row.settings.speed)} disabled={disabled} options={speeds} onChange={v => change({ speed: Number(v) })} />}
        {row.settings.model !== c.script.defaults.model && <span>{style.name.replace('ElevenLabs ', '')}</span>}
        {selected && <Picker label={label + ' take'} value={selected.id} disabled={disabled || row.takes.length < 2}
          options={row.takes.map((t, n) => ({ value: t.id, label: 'Take ' + (n + 1) }))}
          onChange={id => c.selectTake(row, id)} />}
        {row.pending ? <span className={s.pending}><Loader2 className="animate-spin" size={12} /> Generating</span>
          : row.locked ? <span><Lock size={11} /> Locked</span>
          : edited ? <span className={s.edited}><Pencil size={11} /> Edited</span>
          : selected ? <span className={s.ready}><Check size={13} /> Ready</span>
          : <span>{count.toLocaleString()} characters</span>}
      </div>
    </div>
    <div className={s.rowActions}>
      {!row.locked && <>
        <button className={s.icon} aria-expanded={open} title="Paragraph settings" aria-label={label + ' settings'}
          onClick={() => setOpen(!open)}><SlidersHorizontal size={15} /></button>
        <button className={s.icon} aria-label={'Generate paragraph ' + number}
          title={invalid ?? ((selected ? 'Record another take ' : 'Generate paragraph ') + estimate)}
          disabled={disabled || c.lockedConflict || !!invalid || c.script.paragraphs.length > MAX_PARAGRAPHS}
          onClick={() => void c.generate(row.id)}>{selected ? <RefreshCw size={15} /> : <Mic size={15} />}</button>
      </>}
      <button className={s.icon} title={dirty ? 'Generate a take before locking' : row.locked ? 'Unlock paragraph' : 'Lock selected take'}
        aria-label={(row.locked ? 'Unlock' : 'Lock') + ' paragraph ' + number} aria-pressed={row.locked}
        disabled={c.busy || c.readOnly || (!row.locked && dirty)} onClick={() => { setOpen(false); c.update(row.id, { locked: !row.locked }); }}>
        {row.locked ? <Lock size={14} /> : <LockOpen size={14} />}
      </button>
    </div>
    {open && !row.locked && <div className={s.inspector}>
      <div className={s.inspectorHead}>
        <Picker label={label + ' model'} value={row.settings.model} options={models} disabled={disabled} onChange={model => change({ model })} />
        <span>{count.toLocaleString()} / {style.maxLength.toLocaleString()}</span>
        <div className={s.rowActions}>
          {selected && <button title="Download selected take" className={s.icon} onClick={() => void c.download(selected.url, 'paragraph-' + number + '.mp3')}><Download size={15} /></button>}
          {!c.connected && <>
            <button title="Move up" className={s.icon} disabled={disabled || !index || c.script.paragraphs[index - 1]?.locked} onClick={() => c.move(index, -1)}><ArrowUp size={14} /></button>
            <button title="Move down" className={s.icon} disabled={disabled || number === c.script.paragraphs.length || c.script.paragraphs[number]?.locked} onClick={() => c.move(index, 1)}><ArrowDown size={14} /></button>
            <button title="Remove paragraph" className={s.icon} disabled={disabled || c.script.paragraphs.length === 1}
              onClick={() => { if (!row.takes.length || confirm('Remove this paragraph and its saved takes from the script?')) c.remove(row.id); }}><Trash2 size={14} /></button>
          </>}
        </div>
      </div>
      <VoiceSettings settings={row.settings} disabled={disabled} label={label} change={change} />
    </div>}
    {(row.error || (invalid && count > 0)) && <div className={s.issue} role="alert">{row.error || invalid}</div>}
  </div>;
}

export function NarrationTransport({ controller: c, compact }: Props) {
  const { playback, script, stats } = c;
  const hasTakes = script.paragraphs.some(row => !!selectedTake(row));
  const label = playback.all ? 'Stop' : script.track ? 'Play track' : stats.canAssemble ? 'Play all' : 'Play saved';
  if (compact && !hasTakes) return null;
  return <div className={s.transport} data-compact={compact}>
    <button className={compact ? s.play : s.button} onClick={() => playback.play()} aria-label={label} disabled={!hasTakes}>
      {playback.all ? <Square size={11} fill="currentColor" /> : <Play size={12} fill="currentColor" />}{!compact && label}
    </button>
    <NarrationWaveform controller={c} />
  </div>;
}

export function NarrationAction({ controller: c, compact }: Props) {
  const { stats, script } = c;
  const done = !!script.track && !c.busy;
  const generate = stats.changed.length > 0;
  if (done && compact) return null;
  const disabled = c.busy || c.readOnly || c.lockedConflict || script.paragraphs.length > MAX_PARAGRAPHS ||
    (generate ? stats.changed.some(paragraphError) : !stats.canAssemble);
  return <button className={s.primary} data-compact={compact} disabled={disabled && !done}
    onClick={() => done ? void c.download(script.track!.url, 'narration.mp3') : generate ? void c.generate() : void c.assemble()}>
    {c.busy ? <><Loader2 size={15} className="animate-spin" />{c.working === 'assembling' ? 'Assembling…' : 'Generating…'}</>
      : done ? <><Download size={15} /> Download MP3</>
      : !generate && stats.canAssemble ? <><FileAudio size={16} /> Assemble track</>
      : <><Sparkles size={15} />{stats.ready || script.paragraphs.some(p => p.takes.length) ? 'Generate changed' : 'Generate narration'}
          {stats.cost > 0 && <small>{costLabel(stats.cost)}</small>}</>}
  </button>;
}

export function NarrationEditor({ controller: c }: Props) {
  const { script, stats } = c;
  const count = script.paragraphs.length;
  const hasText = script.paragraphs.some(row => row.text.trim());
  const sheet = useRef<HTMLDivElement>(null);
  const previousCount = useRef(count);
  useLayoutEffect(() => {
    const added = count - previousCount.current;
    previousCount.current = count;
    const active = document.activeElement;
    if (added <= 0 || c.connected || !active || !sheet.current?.contains(active)) return;
    // After a blank line or a multi-paragraph paste, keep typing in the inserted row.
    const index = active instanceof HTMLTextAreaElement ? Number(active.dataset.scriptRow) + added : count - 1;
    const next = sheet.current.querySelector<HTMLTextAreaElement>(`textarea[data-script-row="${index}"]`);
    if (next) {
      next.focus();
      next.setSelectionRange(next.value.length, next.value.length);
    }
  }, [count, c.connected]);
  return <div className={s.editor + ' nodrag nopan nowheel'}>
    <div className={s.strip}>
      <div className={s.title}><h2>Script</h2><span>{count} paragraph{count === 1 ? '' : 's'}</span></div>
      <NarrationDefaults controller={c} />
    </div>
    {c.connected && <p className={s.hint}>Text connected · Edit the script in the connected prompt.</p>}
    <div className={s.sheet} ref={sheet}>
      {script.paragraphs.map((row, index) => <Paragraph key={row.id} controller={c} row={row} index={index} />)}
      {!c.connected && !c.readOnly && <button className={s.add} disabled={c.busy || count >= MAX_PARAGRAPHS}
        onClick={() => c.add()}><Plus size={14} /> Add paragraph</button>}
    </div>
    <NarrationTransport controller={c} />
    {c.error && <p className={s.issue} role="alert">{c.error}</p>}
    {count > MAX_PARAGRAPHS && <p className={s.issue} role="alert">Keep the script to {MAX_PARAGRAPHS} paragraphs per track.</p>}
    <div className={s.bottom}>
      <div aria-live="polite">
        <strong>{c.busy ? c.working === 'assembling' ? 'Combining selected takes' : c.summary
          : script.track ? 'Voiceover ready' : stats.canAssemble ? count === 1 ? '1 paragraph ready' : `All ${count} paragraphs ready`
          : !hasText ? 'Start with your script' : stats.changed.length ? `${stats.changed.length} of ${count} paragraphs to generate` : 'Finish or remove empty paragraphs'}</strong>
        <div className={s.hint}>{script.track ? 'Saved to Gallery · MP3' : stats.canAssemble
          ? 'Combine selected takes in order at no extra cost.'
          : hasText ? `${stats.characters.toLocaleString()} characters to generate · ${stats.reused.toLocaleString()} reused`
          : 'Each paragraph keeps its own voice and take history.'}</div>
      </div>
      <NarrationAction controller={c} />
    </div>
  </div>;
}
