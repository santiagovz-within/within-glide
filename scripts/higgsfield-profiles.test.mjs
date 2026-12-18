import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { after, before, beforeEach, test } from 'node:test';
import { PGlite } from '@electric-sql/pglite';

const db = new PGlite();
const id = randomUUID(), other = randomUUID();
const migration = name => readFileSync(new URL('../supabase/migrations/' + name + '.sql', import.meta.url), 'utf8');
const denied = promise => assert.rejects(promise, { code: '42501' });
const profile = async () => (await db.query('SELECT * FROM public.profiles WHERE id = $1', [id])).rows[0];

before(async () => {
  // Deliberately grant broad writes so the tests exercise the new guard even
  // when a pre-existing policy would allow a privileged column or ID change.
  await db.exec(`
    CREATE ROLE anon;
    CREATE ROLE authenticated;
    CREATE ROLE service_role BYPASSRLS;
    CREATE ROLE supabase_auth_admin;
    CREATE SCHEMA auth;
    CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS
      $$ SELECT nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
    GRANT USAGE ON SCHEMA auth TO anon, authenticated, supabase_auth_admin;
    CREATE TABLE auth.users(id uuid PRIMARY KEY, email text, raw_user_meta_data jsonb);
    GRANT INSERT ON auth.users TO supabase_auth_admin;
    CREATE TABLE public.profiles(
      id uuid PRIMARY KEY REFERENCES auth.users(id), username text, display_name text, theme text,
      figma_token_hash text, is_admin boolean NOT NULL DEFAULT false,
      approved boolean NOT NULL DEFAULT false, is_test_user boolean NOT NULL DEFAULT false
    );
    GRANT SELECT, INSERT, UPDATE ON public.profiles TO anon, authenticated, service_role;
    ALTER TABLE public.profiles ENABLE ROW LEVEL SECURITY;
    CREATE POLICY allow_profile_writes ON public.profiles TO authenticated, anon USING (true) WITH CHECK (true);
    INSERT INTO auth.users(id) VALUES ('${id}'), ('${other}');
  `);
  await db.exec(migration('013_google_profile_display_names'));
  await db.exec(migration('027_protect_profile_roles'));
});

beforeEach(async () => {
  await db.exec(`RESET ROLE; TRUNCATE public.profiles; SET request.jwt.claim.sub = '${id}'; SET ROLE authenticated;`);
});
after(() => db.close());

test('clients can create a pending profile and edit ordinary settings while ownership and access stay fixed', async () => {
  await db.query("INSERT INTO public.profiles(id, username) VALUES ($1, 'Alice')", [id]);
  await db.query("UPDATE public.profiles SET username = 'A', display_name = 'Alice A', theme = 'light' WHERE id = $1", [id]);
  await db.query(`INSERT INTO public.profiles(id, theme) VALUES ($1, 'dark')
    ON CONFLICT (id) DO UPDATE SET theme = excluded.theme`, [id]);
  const row = await profile();
  assert.equal(row.username, 'A');
  assert.equal(row.display_name, 'Alice A');
  assert.equal(row.theme, 'dark');
  for (const field of ['approved', 'is_admin', 'is_test_user']) {
    assert.equal(row[field], false);
    await denied(db.query('UPDATE public.profiles SET ' + field + ' = true WHERE id = $1', [id]));
    await denied(db.query('INSERT INTO public.profiles(id) VALUES ($1) ON CONFLICT (id) DO UPDATE SET ' + field + ' = true', [id]));
  }
  await denied(db.query('UPDATE public.profiles SET id = $2 WHERE id = $1', [id, other]));
  await denied(db.query('INSERT INTO public.profiles(id) VALUES ($1) ON CONFLICT (id) DO UPDATE SET id = $2', [id, other]));
  assert.deepEqual(await profile(), row);
});

test('neither PostgREST role can inject privileged fields on initial insert or upsert', async () => {
  for (const role of ['authenticated', 'anon']) {
    await db.exec('SET ROLE ' + role);
    for (const field of ['approved', 'is_admin', 'is_test_user']) {
      await denied(db.query('INSERT INTO public.profiles(id, ' + field + ') VALUES ($1, true)', [id]));
      await denied(db.query('INSERT INTO public.profiles(id, ' + field + ') VALUES ($1, true) ON CONFLICT (id) DO UPDATE SET '
        + field + ' = excluded.' + field, [id]));
    }
    await denied(db.query('INSERT INTO public.profiles(id) VALUES ($1)', [other]));
    assert.equal(await profile(), undefined);
  }
  await db.exec("SET request.jwt.claim.sub = ''");
  await denied(db.query('INSERT INTO public.profiles(id) VALUES ($1)', [id]));
});

test('service-role approval, admin upsert and test restrictions survive browser upserts and setting changes', async () => {
  await db.exec('SET ROLE service_role');
  await db.query('INSERT INTO public.profiles(id, approved, is_test_user) VALUES ($1, true, true)', [id]);
  await db.query(`INSERT INTO public.profiles(id, is_admin, approved) VALUES ($1, true, true)
    ON CONFLICT (id) DO UPDATE SET is_admin = excluded.is_admin, approved = excluded.approved`, [id]);
  await db.query("UPDATE public.profiles SET figma_token_hash = 'server-token' WHERE id = $1", [id]);
  for (const role of ['anon', 'authenticated']) {
    await db.exec('SET ROLE ' + role);
    for (const field of ['approved', 'is_admin', 'is_test_user']) {
      await denied(db.query('UPDATE public.profiles SET ' + field + ' = false WHERE id = $1', [id]));
      await denied(db.query('INSERT INTO public.profiles(id) VALUES ($1) ON CONFLICT (id) DO UPDATE SET '
        + field + ' = excluded.' + field, [id]));
    }
  }
  await db.query(`INSERT INTO public.profiles(id, display_name) VALUES ($1, 'Updated')
    ON CONFLICT (id) DO UPDATE SET display_name = excluded.display_name`, [id]);
  const row = await profile();
  assert.equal(row.display_name, 'Updated');
  assert.equal(row.figma_token_hash, 'server-token');
  assert.ok(row.approved && row.is_admin && row.is_test_user);
  await db.exec('SET ROLE service_role');
  await db.query('UPDATE public.profiles SET approved = false, is_admin = false, is_test_user = false WHERE id = $1', [id]);
  assert.equal((await profile()).approved, false);
});

test('auth provisioning still runs the existing Google name trigger without a browser identity', async () => {
  const signup = randomUUID();
  await db.exec(`
    RESET ROLE;
    CREATE FUNCTION public.on_auth_signup() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
    BEGIN
      INSERT INTO public.profiles(id, username, display_name) VALUES (NEW.id, 'User', 'User');
      RETURN NEW;
    END $$;
    CREATE TRIGGER provision_profile AFTER INSERT ON auth.users FOR EACH ROW EXECUTE FUNCTION public.on_auth_signup();
    SET request.jwt.claim.sub = '';
    SET ROLE supabase_auth_admin;
  `);
  await db.query('INSERT INTO auth.users(id, email, raw_user_meta_data) VALUES ($1, $2, $3)',
    [signup, 'New.User@example.com', JSON.stringify({ full_name: 'New User' })]);
  await db.exec('SET ROLE service_role');
  const { rows } = await db.query('SELECT username, display_name, approved, is_admin FROM public.profiles WHERE id = $1', [signup]);
  assert.deepEqual(rows, [{ username: 'new_user', display_name: 'New User', approved: false, is_admin: false }]);
});
