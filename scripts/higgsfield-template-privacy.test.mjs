import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { PGlite } from '@electric-sql/pglite';

const owner = 'cccccccc-1111-4444-8888-111111111111';
const viewer = 'cccccccc-1111-4444-8888-222222222222';
const migration = readFileSync(new URL('../supabase/migrations/028_higgsfield_template_privacy.sql', import.meta.url), 'utf8');

test('raw character templates are owner-only without changing other templates or service-role reads', async t => {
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
    CREATE TABLE public.flows (
      id text PRIMARY KEY, user_id uuid NOT NULL, is_template boolean NOT NULL, flow_data jsonb
    );
    GRANT SELECT ON public.flows TO anon, authenticated, service_role;
    GRANT UPDATE ON public.flows TO authenticated;
    ALTER TABLE public.flows ENABLE ROW LEVEL SECURITY;
    CREATE POLICY public_templates ON public.flows FOR SELECT USING (is_template = true);
    CREATE POLICY flow_owner ON public.flows FOR ALL USING (auth.uid() = user_id);
    INSERT INTO public.flows VALUES
      ('character', '${owner}', true, '{"nodes":[{"type":"promptNode"},{"type":"createCharacterNode","data":{"photoUrls":["private"]}}]}'),
      ('empty', '${owner}', true, '{"nodes":[]}'),
      ('legacy', '${owner}', true, NULL),
      ('ordinary', '${owner}', true, '{"nodes":[{"type":"promptNode","data":{"prompt":"createCharacterNode"}}]}'),
      ('personal', '${owner}', false, '{"nodes":[{"type":"imageGenNode"}]}'),
      ('selected', '${owner}', true, '{"nodes":[{"type":"imageGenNode","data":{"higgsfieldSoulId":"private-id"}}]}'),
      ('soul', '${owner}', true, '{"nodes":[{"type":"imageGenNode","data":{"model":"higgsfield-soul-2","higgsfieldStyleId":"style"}}]}'),
      ('viewer', '${viewer}', false, '{"nodes":[{"type":"createCharacterNode"}]}');
  `);
  const ids = async () => (await db.query('SELECT id FROM public.flows ORDER BY id')).rows.map(row => row.id);
  const ordinary = ['empty', 'legacy', 'ordinary', 'soul'];
  const templates = ['character', ...ordinary, 'selected'].sort();
  await db.exec('SET ROLE anon');
  assert.deepEqual(await ids(), templates, 'baseline public policy exposes raw character data');
  await db.exec('RESET ROLE');
  await db.exec(migration);

  await db.exec('SET ROLE anon');
  assert.deepEqual(await ids(), ordinary);
  await db.exec(`RESET ROLE; SET ROLE authenticated; SET app.user_id = '${viewer}'`);
  assert.deepEqual(await ids(), [...ordinary, 'viewer']);
  await db.exec(`SET app.user_id = '${owner}'`);
  assert.deepEqual(await ids(), [...templates, 'personal'].sort());
  const edit = await db.query("UPDATE public.flows SET is_template = true WHERE id = 'personal' RETURNING id");
  assert.equal(edit.rows.length, 1);
  await db.query("UPDATE public.flows SET flow_data = $1 WHERE id = 'personal'",
    [{ nodes: [{ type: 'createCharacterNode', data: {} }] }]);
  await db.exec(`SET app.user_id = '${viewer}'`);
  assert.deepEqual(await ids(), [...ordinary, 'viewer'], 'adding a character to an existing template closes raw reads');

  // The server needs the source graph for its sanitized GET and fork responses.
  await db.exec('RESET ROLE; SET ROLE service_role');
  assert.deepEqual(await ids(), [...templates, 'personal', 'viewer'].sort());
  const raw = await db.query("SELECT flow_data FROM public.flows WHERE id = 'character'");
  assert.deepEqual(raw.rows[0].flow_data.nodes[1].data.photoUrls, ['private']);
});
