import {
  DEFAULT_NARRATION_SETTINGS, estimateNarrationCost, getNarrationModel, normalizeNarrationSettings,
  type NarrationSettings,
} from './api/narration';

export const MAX_PARAGRAPHS = 64;

export interface NarrationSource {
  sourceType: 'chat' | 'canvas';
  sourceId: string;
  nodeId?: string;
}

export interface NarrationTake {
  id: string;
  text: string;
  settings: NarrationSettings;
  url: string;
  duration?: number;
}

export interface NarrationParagraph {
  id: string;
  text: string;
  settings: NarrationSettings;
  locked: boolean;
  takes: NarrationTake[];
  selectedId?: string;
  pending?: { id: string; startedAt: number };
  error?: string;
}

export interface NarrationScript {
  defaults: NarrationSettings;
  paragraphs: NarrationParagraph[];
  track?: { id: string; url: string; generationIds: string[]; duration?: number };
}

export function newParagraph(settings: NarrationSettings, text = ''): NarrationParagraph {
  return { id: crypto.randomUUID(), text, settings: { ...settings }, takes: [], locked: false };
}

export function newScript(): NarrationScript {
  return { defaults: { ...DEFAULT_NARRATION_SETTINGS }, paragraphs: [newParagraph(DEFAULT_NARRATION_SETTINGS)] };
}

export function selectedTake(row: NarrationParagraph) {
  return row.takes.find(take => take.id === row.selectedId);
}

export function needsSpeech(row: NarrationParagraph) {
  const take = selectedTake(row);
  return !take || take.text.trim() !== row.text.trim() ||
    (Object.keys(row.settings) as (keyof NarrationSettings)[]).some(key => row.settings[key] !== take.settings[key]);
}

export function paragraphError(row: NarrationParagraph) {
  const model = getNarrationModel(row.settings.model);
  if (!row.text.trim()) return 'Enter text or remove this paragraph.';
  if (!model) return 'Choose a speech model.';
  if (Array.from(row.text.trim()).length > model.maxLength) return `Split this paragraph into sections of up to ${model.maxLength.toLocaleString()} characters.`;
}

export function narrationStats(script: NarrationScript) {
  const rows = script.paragraphs;
  const changed = rows.filter(row => !row.locked && needsSpeech(row) && row.text.trim());
  const ready = rows.filter(row => !needsSpeech(row)).length;
  const pending = rows.filter(row => row.pending).length;
  const characters = changed.reduce((n, row) => n + Array.from(row.text.trim()).length, 0);
  const reused = rows.reduce((n, row) => n + (!needsSpeech(row) ? Array.from(row.text.trim()).length : 0), 0);
  const cost = changed.reduce((n, row) => n + estimateNarrationCost(row.settings.model, Array.from(row.text.trim()).length), 0);
  const canAssemble = rows.length > 0 && rows.length <= MAX_PARAGRAPHS && ready === rows.length && !pending;
  return { changed, ready, pending, characters, reused, cost, canAssemble };
}

/** Keep a previous mix only while exactly those takes are selected, in that order. */
export function replaceParagraphs(script: NarrationScript, paragraphs: NarrationParagraph[]): NarrationScript {
  const ids = script.track?.generationIds;
  const valid = ids && ids.length === paragraphs.length &&
    paragraphs.every((row, i) => row.selectedId === ids[i] && !needsSpeech(row));
  return { ...script, paragraphs, track: valid ? script.track : undefined };
}

export function scriptText(script: NarrationScript) {
  return script.paragraphs.map(row => row.text).join('\n\n');
}

// Keep overflow in one editable row instead of creating thousands of controls
// for a long paste. Generation remains disabled until the script fits.
export function splitParagraphs(text: string, limit = MAX_PARAGRAPHS) {
  const normalized = text.replace(/\r\n?/g, '\n');
  const parts = normalized.split('\n\n', limit + 1);
  if (parts.length > limit) {
    const offset = parts.slice(0, limit).reduce((sum, part) => sum + part.length + 2, 0);
    parts[limit] = normalized.slice(offset);
  }
  return parts;
}

/** Preserve exact matches first, so inserting a paragraph doesn't relabel later takes. */
export function setScriptText(script: NarrationScript, text: string): NarrationScript {
  const parts = splitParagraphs(text);
  const available = new Set(script.paragraphs);
  // Reserve locked rows first, even if an earlier edit repeats the same text.
  const locked = parts.map((part, index) => {
    const row = script.paragraphs[index];
    if (!row?.locked || row.text !== part) return;
    available.delete(row);
    return row;
  });
  const matches = parts.map((part, i) => {
    if (locked[i]) return locked[i];
    const row = script.paragraphs.find(p => available.has(p) && p.text === part);
    if (row) available.delete(row);
    return row;
  });
  return replaceParagraphs(script, parts.map((part, i) => {
    if (matches[i]) return matches[i];
    const old = available.has(script.paragraphs[i]) ? script.paragraphs[i] : available.values().next().value;
    if (!old) return newParagraph(script.defaults, part);
    available.delete(old);
    return { ...old, locked: false, error: undefined, text: part };
  }));
}

export function setDefaults(script: NarrationScript, patch: Partial<NarrationSettings>) {
  const defaults = normalizeNarrationSettings({ ...script.defaults, ...patch });
  const rows = script.paragraphs.map(row => row.locked || row.pending ? row : {
    ...row, error: undefined, settings: normalizeNarrationSettings({ ...row.settings, ...patch }),
  });
  return replaceParagraphs({ ...script, defaults }, rows);
}

export function chooseTake(row: NarrationParagraph, id: string, connected = false): NarrationParagraph {
  const take = row.takes.find(t => t.id === id);
  if (!take || row.pending || row.locked) return row;
  return { ...row, selectedId: id, settings: { ...take.settings }, error: undefined, text: connected ? row.text : take.text };
}

export function settleTake(script: NarrationScript, id: string, result: NarrationTake | string): NarrationScript {
  return replaceParagraphs(script, script.paragraphs.map(row => {
    if (row.pending?.id !== id) return row;
    if (typeof result === 'string') return { ...row, pending: undefined, error: result };
    return {
      ...row, pending: undefined, error: undefined, selectedId: result.id,
      takes: row.takes.some(take => take.id === result.id) ? row.takes : [...row.takes, result],
    };
  }));
}
