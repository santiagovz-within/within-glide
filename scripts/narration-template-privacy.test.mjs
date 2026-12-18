import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { PGlite } from '@electric-sql/pglite';

const owner = 'cccccccc-1111-4444-8888-111111111111';
const viewer = 'cccccccc-1111-4444-8888-222222222222';
const migration = name => readFileSync(new URL('../supabase/migrations/' + name + '.sql', import.meta.url), 'utf8');

test('narration template privacy preserves other policies, owner writes and sanitized service-role access', async t => {
  const db = new PGlite();
  t.after(() => db.close());
  await db.exec(`
    CREATE ROLE anon;
    CREATE ROLE authenticated;
    CREATE ROLE service_role BYPASSRLS;
    CREATE SCHEMA auth;
    CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$
      SELECT nullif(current_setting('app.user_id', true), '')::uuid
    $$;
    GRANT USAGE ON SCHEMA auth TO anon, authenticated;
    CREATE TABLE public.flows (id text PRIMARY KEY, user_id uuid NOT NULL, is_template boolean NOT NULL, flow_data jsonb);
    GRANT SELECT ON public.flows TO anon, authenticated, service_role;
    GRANT UPDATE ON public.flows TO authenticated;
    ALTER TABLE public.flows ENABLE ROW LEVEL SECURITY;
    CREATE POLICY public_templates ON public.flows FOR SELECT USING (is_template);
    CREATE POLICY flow_owner ON public.flows FOR ALL USING (auth.uid() = user_id);
    INSERT INTO public.flows VALUES
      ('character', '${owner}', true, '{"nodes":[{"type":"createCharacterNode"}]}'),
      ('legacy', '${owner}', true, NULL),
      ('ordinary', '${owner}', true, '{"nodes":[{"type":"promptNode","data":{"prompt":"narrationNode"}}]}'),
      ('personal', '${owner}', false, '{"nodes":[]}'),
      ('recording', '${owner}', true, '{"nodes":[{"type":"promptNode"},{"type":"narrationNode","data":{"narration":{"paragraphs":[{"takes":[{"url":"private.mp3"}]}]}}}]}'),
      ('viewer', '${viewer}', false, '{"nodes":[{"type":"narrationNode"}]}');
  `);
  const ids = async () => (await db.query('SELECT id FROM public.flows ORDER BY id')).rows.map(row => row.id);
  await db.exec(migration('028_higgsfield_template_privacy'));
  await db.exec('SET ROLE anon');
  assert.deepEqual(await ids(), ['legacy', 'ordinary', 'recording']);
  await db.exec('RESET ROLE');
  await db.exec(migration('030_narration_template_privacy'));
  await db.exec('SET ROLE anon');
  assert.deepEqual(await ids(), ['legacy', 'ordinary']);
  await db.exec(`RESET ROLE; SET ROLE authenticated; SET app.user_id = '${viewer}'`);
  assert.deepEqual(await ids(), ['legacy', 'ordinary', 'viewer']);
  await db.exec(`SET app.user_id = '${owner}'`);
  assert.deepEqual(await ids(), ['character', 'legacy', 'ordinary', 'personal', 'recording']);
  await db.query("UPDATE public.flows SET flow_data = $1 WHERE id = 'ordinary'", [{ nodes: [{ type: 'narrationNode' }] }]);
  await db.exec(`SET app.user_id = '${viewer}'`);
  assert.deepEqual(await ids(), ['legacy', 'viewer']);
  await db.exec('RESET ROLE; SET ROLE service_role');
  const raw = (await db.query("SELECT flow_data FROM public.flows WHERE id = 'recording'")).rows[0].flow_data;
  assert.equal(raw.nodes[1].data.narration.paragraphs[0].takes[0].url, 'private.mp3');
});
