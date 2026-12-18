import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { load } from './helpers/canvas-harness.mjs';

const api = load('lib/api/narration.ts');
const { newScript, narrationStats, setScriptText, scriptText, setDefaults, paragraphError,
  replaceParagraphs, chooseTake, settleTake, needsSpeech, selectedTake } = load('lib/narration.ts', { './api/narration': api });

function recorded(text = 'First\n\nSecond\n\nThird') {
  const script = setScriptText(newScript(), text);
  for (const row of script.paragraphs) {
    const id = crypto.randomUUID();
    row.takes.push({ id, text: row.text, settings: row.settings, url: 'gcs:user/' + id + '.mp3' });
    row.selectedId = id;
  }
  return { ...script, track: { id: 'mix', url: 'gcs:user/mix.mp3', generationIds: script.paragraphs.map(row => row.selectedId) } };
}

test('Only changed paragraphs cost money, including in a mixed-voice script', () => {
  const script = recorded();
  const edited = setScriptText(script, 'First\r\n\r\nHi 👋\r\n\r\nThird');
  const stats = narrationStats(edited);
  assert.equal(scriptText(edited), 'First\n\nHi 👋\n\nThird');
  assert.equal(stats.ready, 2);
  assert.equal(stats.reused, 10);
  assert.equal(stats.characters, 4);
  assert.equal(stats.cost, 0.0004);
  assert.equal(stats.canAssemble, false);
  assert.equal(stats.changed[0].id, script.paragraphs[1].id);
  assert.equal(selectedTake(stats.changed[0]).text, 'Second');
  assert.equal(edited.track, undefined);
  const restored = setScriptText(edited, 'First\n\n Second \n\nThird');
  assert.equal(narrationStats(restored).canAssemble, true);
  assert.equal(narrationStats(restored).cost, 0);
});

test('Inserting, reordering and deleting preserve matching takes but invalidate the old track', () => {
  const script = recorded('A\n\nB\n\nA');
  const [a, b, otherA] = script.paragraphs;
  const edited = setScriptText(script, 'A\n\nA\n\nNew\n\nB');
  assert.deepEqual(edited.paragraphs.map(p => p.selectedId), [a.selectedId, otherA.selectedId, undefined, b.selectedId]);
  assert.equal(edited.track, undefined);
  const reordered = replaceParagraphs(script, [otherA, a, b]);
  assert.equal(reordered.track, undefined);
  assert.equal(narrationStats(reordered).canAssemble, true);
  assert.equal(replaceParagraphs(script, [a, b]).track, undefined);
  assert.equal(replaceParagraphs(script, [{ ...a, locked: true }, b, otherA]).track, script.track);
});

test('A duplicate line keeps the locked take in its original position', () => {
  const script = recorded('Before\n\nRepeated');
  script.paragraphs[1].locked = true;
  const next = setScriptText(script, 'Repeated\n\nRepeated');
  assert.equal(next.paragraphs[1], script.paragraphs[1]);
  assert.equal(narrationStats(next).changed[0].id, script.paragraphs[0].id);
});

test('Long scripts keep their full text but bound the number of paragraph controls', () => {
  const pasted = Array.from({ length: 2000 }, (_, i) => 'Line ' + i).join('\n\n');
  const next = setScriptText(newScript(), pasted);
  assert.equal(next.paragraphs.length, 65);
  assert.equal(scriptText(next), pasted);
  assert.equal(narrationStats(next).canAssemble, false);
});

test('Global controls preserve locked and pending takes and reset settings unsupported by the new model', () => {
  const script = recorded();
  const [first, second, third] = script.paragraphs;
  first.locked = true;
  third.pending = { id: 'job' };
  second.settings = { ...second.settings, speed: 1.2, style: 0.6 };
  const next = setDefaults(script, { voice: 'Daniel', model: 'elevenlabs-eleven-v3' });
  assert.equal(next.paragraphs[0], first);
  assert.equal(next.paragraphs[2], third);
  assert.equal(next.paragraphs[1].settings.voice, 'Daniel');
  assert.equal(next.paragraphs[1].settings.speed, 1);
  assert.equal(next.paragraphs[1].settings.style, 0);
  assert.equal(next.defaults.voice, 'Daniel');
  assert.equal(narrationStats(next).pending, 1);
  assert.equal(narrationStats(next).changed.length, 1);
  assert.equal(narrationStats(next).canAssemble, false);
});

test('A retried take can restore its old voice and text, while connected text stays authoritative', () => {
  const script = recorded('Original');
  const [row] = script.paragraphs;
  const firstId = row.selectedId;
  row.text = 'New';
  row.settings = { ...row.settings, voice: 'Daniel' };
  row.pending = { id: 'retry' };
  assert.equal(chooseTake(row, firstId), row);
  const take = { id: 'retry', text: row.text, settings: row.settings, url: 'gcs:user/retry.mp3' };
  const done = settleTake(script, 'retry', take);
  const [saved] = settleTake(done, 'retry', take).paragraphs;
  assert.equal(saved.takes.length, 2);
  assert.equal(saved.selectedId, 'retry');
  const old = chooseTake(saved, firstId);
  assert.equal(old.text, 'Original');
  assert.equal(old.settings.voice, 'Rachel');
  assert.equal(needsSpeech(old), false);
  const linked = chooseTake(saved, firstId, true);
  assert.equal(linked.text, 'New');
  assert.equal(needsSpeech(linked), true);
  const locked = { ...saved, locked: true };
  assert.equal(chooseTake(locked, firstId), locked);
});

test('Late events and a failed retry cannot destroy a previous recording', () => {
  const script = recorded('Good take');
  const [row] = script.paragraphs;
  row.pending = { id: 'current' };
  const stale = settleTake(script, 'stale', 'Too late');
  assert.equal(stale.paragraphs[0], row);
  assert.equal(narrationStats(stale).canAssemble, false);
  const next = settleTake(stale, 'current', 'Fal unavailable');
  assert.equal(next.paragraphs[0].error, 'Fal unavailable');
  assert.equal(selectedTake(next.paragraphs[0]).id, row.selectedId);
  assert.equal(next.track, script.track);
  assert.equal(narrationStats(next).canAssemble, true);
});

test('Empty sections block assembly and model limits count Unicode characters', () => {
  const blank = newScript();
  assert.match(paragraphError(blank.paragraphs[0]), /Enter text/);
  assert.equal(narrationStats(blank).canAssemble, false);
  for (const model of api.NARRATION_MODELS) {
    const [row] = setDefaults(blank, { model: model.id }).paragraphs;
    row.text = '🌊'.repeat(model.maxLength);
    assert.equal(paragraphError(row), undefined);
    row.text += 'x';
    assert.match(paragraphError(row), /Split this paragraph/);
  }
});

function store() {
  let snapshot = null;
  const writes = [];
  const db = { from(table) {
    assert.equal(table, 'chat_sessions');
    const filters = {};
    let next;
    return {
      select() { return this; },
      update(value) { next = value.narration; return this; },
      eq(k, v) { filters[k] = v; return this; }, is(k, v) { return this.eq(k, v); },
      single() { return { data: { narration: snapshot } }; },
      async maybeSingle() {
        assert.equal(filters.id, 'session');
        assert.equal(filters.kind, 'audio');
        await Promise.resolve();
        if (snapshot ? filters['narration->>revision'] !== snapshot.revision : filters.narration !== null) return { data: null };
        writes.push(next);
        snapshot = next;
        return { data: { id: 'session' } };
      },
    };
  } };
  return { writes, ...load('lib/narrationDraft.ts', {
    '@/lib/supabase/client': { createClient: () => db },
    '@/lib/utils/mediaUtils': load('lib/utils/mediaUtils.ts'),
  }) };
}

test('Quick session switches wait for every queued edit and store durable media references', async () => {
  const { draftWriter, loadNarrationDraft, writes } = store();
  const changes = [];
  const writer = draftWriter('session', null, state => changes.push(state));
  writer.change(newScript());
  const first = writer.flush();
  const script = recorded('Final copy');
  script.track.url = 'https://storage.googleapis.com/within-glide/user/mix.mp3?GoogleAccessId=local&Signature=temporary&Expires=123';
  writer.change(script);
  assert.equal(writer.flush(), first);
  const restored = await loadNarrationDraft('session');
  assert.equal(writes.length, 2);
  assert.equal(restored.script.track.url, 'gcs:user/mix.mp3');
  assert.equal(scriptText(restored.script), 'Final copy');
  assert.equal(changes.at(-1), 'saved');
});

test('A stale session cannot overwrite another tab’s script', async () => {
  const { draftWriter, loadNarrationDraft } = store();
  const changes = [];
  const first = draftWriter('session', null, () => {});
  const stale = draftWriter('session', null, state => changes.push(state));
  first.change(recorded('Original'));
  await first.flush();
  stale.change(recorded('Old tab'));
  await assert.rejects(stale.flush(), /another tab/);
  assert.equal(changes.at(-1), 'conflict');
  assert.equal(scriptText((await loadNarrationDraft('session')).script), 'Original');
});

test('The draft migration preserves prior session data and row privacy on repeated application', async t => {
  const db = new PGlite();
  t.after(() => db.close());
  await db.exec(`CREATE ROLE active_user;
    CREATE TABLE public.chat_sessions (id int PRIMARY KEY, kind text, owner text);
    INSERT INTO public.chat_sessions VALUES (1, 'audio', 'active_user'), (2, 'audio', 'other'), (3, 'image-video', 'active_user');
    GRANT SELECT, UPDATE ON public.chat_sessions TO active_user;
    ALTER TABLE public.chat_sessions ENABLE ROW LEVEL SECURITY;
    CREATE POLICY own_session ON public.chat_sessions FOR ALL USING (owner = current_user);`);
  const migration = readFileSync(new URL('../supabase/migrations/029_audio_narration.sql', import.meta.url), 'utf8');
  await db.exec(migration);
  await db.exec(migration);
  await db.exec('SET ROLE active_user');
  await db.query('UPDATE chat_sessions SET narration=$1 WHERE kind=$2', [{ revision: 'saved', script: recorded() }, 'audio']);
  assert.deepEqual((await db.query("SELECT id, narration->>'revision' AS rev FROM chat_sessions ORDER BY id")).rows,
    [{ id: 1, rev: 'saved' }, { id: 3, rev: null }]);
  await db.exec('RESET ROLE');
  assert.equal((await db.query('SELECT narration FROM chat_sessions WHERE id=2')).rows[0].narration, null);
});
