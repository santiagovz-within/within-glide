BEGIN;

-- One shared policy, applied to each Glide member separately. A NULL cap
-- tracks usage without blocking it. Zero pauses all new paid submissions.
CREATE TABLE public.higgsfield_credit_settings (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  daily_limit numeric CHECK (daily_limit BETWEEN 0 AND 1000000000 AND round(daily_limit, 4) = daily_limit),
  updated_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO public.higgsfield_credit_settings (daily_limit) VALUES (NULL);

-- One entry per generation slot or training request. No provider credentials,
-- prompts or media are required to account for usage. Keep the submission day
-- even when a job finishes or its receipt arrives after midnight.
CREATE TABLE public.higgsfield_credit_ledger (
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  request_id uuid NOT NULL,
  operation text NOT NULL CHECK (operation IN ('soul-2', 'genjutsu', 'character')),
  provider_job_id text UNIQUE CHECK (provider_job_id IS NULL OR
    (operation <> 'character' AND provider_job_id ~ '^[a-zA-Z0-9_-]{1,160}$')),
  usage_day date NOT NULL,
  estimate numeric CHECK (estimate > 0 AND estimate <= 1000000000 AND round(estimate, 4) = estimate),
  actual numeric CHECK (actual BETWEEN 0 AND 1000000000 AND round(actual, 4) = actual),
  status text NOT NULL DEFAULT 'reserved' CHECK (status IN ('reserved', 'estimated', 'settled', 'released')),
  -- Missing prices stay NULL, distinct from a confirmed zero-cost result.
  charge numeric GENERATED ALWAYS AS (
    CASE WHEN status = 'released' THEN 0 WHEN status = 'settled' THEN actual ELSE estimate END
  ) STORED,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, request_id),
  CHECK ((status = 'settled') = (actual IS NOT NULL))
);
CREATE INDEX higgsfield_credits_day_user ON public.higgsfield_credit_ledger (usage_day, user_id);
ALTER TABLE public.higgsfield_credit_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.higgsfield_credit_ledger ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.higgsfield_credit_settings, public.higgsfield_credit_ledger
  FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION public.glide_higgsfield_usage(p_user uuid, p_include_users boolean DEFAULT false)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  d date := (now() AT TIME ZONE 'America/Mexico_City')::date;
  cap numeric;
  admin boolean;
  show_users boolean;
  summary jsonb;
BEGIN
  SELECT coalesce(is_admin, false) INTO admin FROM public.profiles WHERE id = p_user AND approved;
  IF NOT FOUND THEN RAISE EXCEPTION 'Account approval required'; END IF;
  show_users := admin AND coalesce(p_include_users, false);
  SELECT daily_limit INTO STRICT cap FROM public.higgsfield_credit_settings WHERE singleton;

  WITH daily AS (
    SELECT user_id, sum(charge) AS used,
      sum(charge) FILTER (WHERE status = 'reserved') AS reserved,
      sum(charge) FILTER (WHERE status = 'estimated') AS estimated,
      count(*) FILTER (WHERE charge IS NULL) AS unpriced
    FROM public.higgsfield_credit_ledger
    WHERE usage_day = d AND (show_users OR user_id = p_user)
    GROUP BY user_id
  ), totals AS (
    SELECT p.id, coalesce(nullif(btrim(p.display_name), ''), nullif(btrim(p.username), ''), p.id::text) AS name,
      coalesce(u.used, 0) AS used, coalesce(u.reserved, 0) AS reserved,
      coalesce(u.estimated, 0) AS estimated, coalesce(u.unpriced, 0) AS unpriced
    FROM public.profiles p LEFT JOIN daily u ON u.user_id = p.id
    WHERE p.id = p_user OR (show_users AND (p.approved OR u.used > 0 OR u.unpriced > 0))
  )
  SELECT jsonb_build_object(
    'day', d, 'resetAt', (d + 1)::timestamp AT TIME ZONE 'America/Mexico_City',
    'isAdmin', admin, 'limit', cap, 'used', t.used, 'reserved', t.reserved, 'estimated', t.estimated,
    'unknown', t.unpriced, 'remaining', CASE WHEN cap IS NULL THEN NULL
      WHEN t.unpriced > 0 THEN 0 ELSE greatest(0, cap - t.used) END
  ) || CASE WHEN show_users THEN jsonb_build_object('users', (
    SELECT jsonb_agg(jsonb_build_object('userId', a.id, 'name', a.name, 'used', a.used,
      'reserved', a.reserved, 'estimated', a.estimated, 'unknown', a.unpriced)
      ORDER BY a.used DESC, a.name, a.id) FROM totals a
  )) ELSE '{}'::jsonb END INTO summary
  FROM totals t WHERE t.id = p_user;
  RETURN summary;
END $$;

CREATE FUNCTION public.glide_set_higgsfield_limit(p_admin uuid, p_limit numeric)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.profiles WHERE id = p_admin AND approved AND is_admin)
    THEN RAISE EXCEPTION 'Admins only'; END IF;
  UPDATE public.higgsfield_credit_settings
    SET daily_limit = p_limit, updated_by = p_admin, updated_at = now() WHERE singleton;
  RETURN public.glide_higgsfield_usage(p_admin, true);
END $$;

CREATE FUNCTION public.glide_reserve_higgsfield_credits(p_user uuid, p_id uuid, p_operation text, p_estimate numeric)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  d date := (now() AT TIME ZONE 'America/Mexico_City')::date;
  prior public.higgsfield_credit_ledger;
  cap numeric;
  spent numeric;
  unpriced boolean;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.profiles WHERE id = p_user AND approved)
    THEN RAISE EXCEPTION 'Account approval required'; END IF;
  -- Serialize this user's holds and receipts. A shared row lock allows other
  -- members to reserve concurrently but orders every hold against cap edits.
  PERFORM pg_advisory_xact_lock(hashtextextended(p_user::text, 926));
  SELECT * INTO prior FROM public.higgsfield_credit_ledger WHERE user_id = p_user AND request_id = p_id;
  IF FOUND THEN
    IF prior.operation IS DISTINCT FROM p_operation OR prior.estimate IS DISTINCT FROM p_estimate
      THEN RETURN 'conflict'; END IF;
    RETURN 'duplicate';
  END IF;
  SELECT daily_limit INTO STRICT cap FROM public.higgsfield_credit_settings WHERE singleton FOR SHARE;
  IF cap IS NOT NULL THEN
    IF cap = 0 THEN RETURN 'paused'; END IF;
    IF p_estimate IS NULL THEN RETURN 'unpriced'; END IF;
    SELECT coalesce(sum(charge), 0), count(*) FILTER (WHERE charge IS NULL) > 0 INTO spent, unpriced
      FROM public.higgsfield_credit_ledger WHERE user_id = p_user AND usage_day = d;
    -- A cap may have been enabled after an unpriced request earlier today.
    IF unpriced THEN RETURN 'unknown_usage'; END IF;
    IF spent + p_estimate > cap THEN RETURN 'exceeded'; END IF;
  END IF;
  INSERT INTO public.higgsfield_credit_ledger (user_id, request_id, operation, usage_day, estimate)
    VALUES (p_user, p_id, p_operation, d, p_estimate);
  RETURN 'reserved';
END $$;

CREATE FUNCTION public.glide_reconcile_higgsfield_credits(p_user uuid, p_id uuid, p_status text, p_actual numeric)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  IF p_status IS NULL OR p_status NOT IN ('estimated', 'settled', 'released')
    OR ((p_status = 'settled') <> (p_actual IS NOT NULL)) THEN RAISE EXCEPTION 'Invalid credit outcome'; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(p_user::text, 926));
  -- An actual receipt supersedes a provisional estimate or release. Repeated
  -- callbacks, stale polls and later errors can never erase a confirmed charge.
  UPDATE public.higgsfield_credit_ledger SET status = p_status, actual = p_actual, updated_at = now()
    WHERE user_id = p_user AND request_id = p_id AND (
      status = 'reserved' OR (status = 'estimated' AND p_status IN ('settled', 'released'))
      OR (status = 'released' AND p_status = 'settled')
    );
  RETURN FOUND;
END $$;

-- A shared provider token can see jobs from multiple members. Never trust
-- a provider ID retrieved from a client-editable generation row or request.
CREATE FUNCTION public.glide_bind_higgsfield_job(p_user uuid, p_id uuid, p_job_id text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  IF p_job_id IS NULL OR p_job_id !~ '^[a-zA-Z0-9_-]{1,160}$' THEN RETURN false; END IF;
  UPDATE public.higgsfield_credit_ledger SET provider_job_id = p_job_id, updated_at = now()
    WHERE user_id = p_user AND request_id = p_id AND operation <> 'character' AND provider_job_id IS NULL;
  IF FOUND THEN RETURN true; END IF;
  RETURN EXISTS (SELECT 1 FROM public.higgsfield_credit_ledger
    WHERE user_id = p_user AND request_id = p_id AND operation <> 'character' AND provider_job_id = p_job_id);
END $$;

CREATE FUNCTION public.glide_owned_higgsfield_job(p_user uuid, p_id uuid)
RETURNS text LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT provider_job_id FROM public.higgsfield_credit_ledger
    WHERE user_id = p_user AND request_id = p_id AND operation <> 'character';
$$;

REVOKE ALL ON FUNCTION public.glide_higgsfield_usage(uuid, boolean), public.glide_set_higgsfield_limit(uuid, numeric),
  public.glide_reserve_higgsfield_credits(uuid, uuid, text, numeric), public.glide_reconcile_higgsfield_credits(uuid, uuid, text, numeric),
  public.glide_bind_higgsfield_job(uuid, uuid, text), public.glide_owned_higgsfield_job(uuid, uuid)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.glide_higgsfield_usage(uuid, boolean), public.glide_set_higgsfield_limit(uuid, numeric),
  public.glide_reserve_higgsfield_credits(uuid, uuid, text, numeric), public.glide_reconcile_higgsfield_credits(uuid, uuid, text, numeric),
  public.glide_bind_higgsfield_job(uuid, uuid, text), public.glide_owned_higgsfield_job(uuid, uuid)
  TO service_role;

COMMIT;
