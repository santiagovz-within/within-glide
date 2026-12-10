-- Per-user calendar days in Mexico City. Provider billing remains the source of
-- truth; pending holds prevent concurrent submissions spending the same balance.
BEGIN;
CREATE TABLE public.daily_budget_days (
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  budget_day date NOT NULL,
  warning_acknowledged_at timestamptz,
  PRIMARY KEY (user_id, budget_day)
);
CREATE TABLE public.daily_budget_ledger (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  budget_day date NOT NULL,
  endpoint text NOT NULL,
  provider_request_id text UNIQUE,
  reserved_usd numeric NOT NULL CHECK (reserved_usd >= 0),
  cost_usd numeric CHECK (cost_usd >= 0),
  unit_price_usd numeric CHECK (unit_price_usd >= 0),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'completed', 'unpriced', 'failed')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX daily_budget_ledger_user_day ON public.daily_budget_ledger(user_id, budget_day);
CREATE TABLE public.budget_extension_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  budget_day date NOT NULL,
  email text NOT NULL,
  display_name text,
  reason text NOT NULL CHECK (length(btrim(reason)) BETWEEN 1 AND 1000),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'denied', 'expired')),
  additional_usd numeric(12,2),
  decided_by uuid REFERENCES auth.users(id),
  decided_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((status = 'approved' AND additional_usd > 0) OR (status <> 'approved' AND additional_usd IS NULL))
);
CREATE UNIQUE INDEX budget_one_pending_request ON public.budget_extension_requests(user_id, budget_day) WHERE status = 'pending';
CREATE INDEX budget_requests_day ON public.budget_extension_requests(budget_day, created_at DESC);
CREATE TABLE public.budget_email_outbox (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  request_id uuid NOT NULL REFERENCES public.budget_extension_requests(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('request', 'decision')),
  sent_at timestamptz,
  leased_until timestamptz,
  attempts integer NOT NULL DEFAULT 0,
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(request_id, kind)
);
-- Only service-role code can change money, acknowledgments, requests or mail.
ALTER TABLE public.daily_budget_days ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.daily_budget_ledger ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.budget_extension_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.budget_email_outbox ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.daily_budget_days, public.daily_budget_ledger, public.budget_extension_requests, public.budget_email_outbox FROM anon, authenticated;
GRANT ALL ON public.daily_budget_days, public.daily_budget_ledger, public.budget_extension_requests, public.budget_email_outbox TO service_role;

CREATE FUNCTION public.glide_budget_state(p_user uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  d date := (now() AT TIME ZONE 'America/Mexico_City')::date;
  start_at timestamptz; finish_at timestamptz;
  spent numeric := 0; held numeric := 0; extra numeric := 0; legacy numeric := 0; realtime numeric := 0;
  acknowledged boolean; latest jsonb;
BEGIN
  start_at := d::timestamp AT TIME ZONE 'America/Mexico_City';
  finish_at := (d + 1)::timestamp AT TIME ZONE 'America/Mexico_City';
  SELECT COALESCE(sum(cost_usd) FILTER (WHERE status = 'completed'), 0),
    COALESCE(sum(reserved_usd) FILTER (WHERE status IN ('pending','unpriced')), 0)
    INTO spent, held FROM daily_budget_ledger WHERE user_id = p_user AND budget_day = d;
  -- Include jobs submitted before this feature and delayed billing reconciliation.
  -- A tracked provider request is counted once in the ledger, never per output.
  SELECT COALESCE(sum(COALESCE(g.fal_cost_usd,
    CASE WHEN jsonb_typeof(g.parameters->'falBilling'->'costUsd') = 'number'
      THEN (g.parameters->'falBilling'->>'costUsd')::numeric END)),0) INTO legacy
    FROM generations g WHERE g.user_id = p_user AND g.created_at >= start_at AND g.created_at < finish_at
      AND g.status = 'completed' AND NOT EXISTS (
        SELECT 1 FROM daily_budget_ledger l WHERE l.provider_request_id = g.fal_request_id);
  SELECT COALESCE(cost_usd,0) INTO realtime FROM realtime_usage WHERE user_id = p_user AND usage_date = d;
  spent := spent + legacy + COALESCE(realtime,0);
  SELECT COALESCE(sum(additional_usd),0) INTO extra FROM budget_extension_requests
    WHERE user_id = p_user AND budget_day = d AND status = 'approved';
  SELECT warning_acknowledged_at IS NOT NULL INTO acknowledged FROM daily_budget_days WHERE user_id = p_user AND budget_day = d;
  SELECT to_jsonb(r) INTO latest FROM budget_extension_requests r WHERE user_id = p_user AND budget_day = d ORDER BY created_at DESC LIMIT 1;
  RETURN jsonb_build_object('day',d,'resetsAt',finish_at,'spentUsd',spent,'reservedUsd',held,
    'limitUsd',200 + extra,'remainingUsd',greatest(0,200 + extra - spent - held),
    'warningAcknowledged',COALESCE(acknowledged,false),'capped',spent >= 200 + extra,'request',latest);
END $$;

CREATE FUNCTION public.glide_reserve_budget(p_user uuid, p_id uuid, p_endpoint text, p_amount numeric, p_unit_price numeric DEFAULT NULL) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE d date := (now() AT TIME ZONE 'America/Mexico_City')::date; state jsonb;
BEGIN
  IF p_amount IS NULL OR p_amount <= 0 OR p_amount > 100000 OR p_amount = 'NaN'::numeric THEN RAISE EXCEPTION 'Invalid budget reservation'; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(p_user::text, 920));
  IF NOT EXISTS (SELECT 1 FROM profiles WHERE id = p_user AND approved) THEN RAISE EXCEPTION 'Account is not approved'; END IF;
  state := glide_budget_state(p_user);
  IF EXISTS (SELECT 1 FROM daily_budget_ledger WHERE id = p_id AND user_id = p_user) THEN
    RETURN jsonb_build_object('allowed',true,'budget',state);
  END IF;
  IF (state->>'remainingUsd')::numeric < p_amount OR (state->>'capped')::boolean THEN
    RETURN jsonb_build_object('allowed',false,'budget',state);
  END IF;
  INSERT INTO daily_budget_ledger(id,user_id,budget_day,endpoint,reserved_usd,unit_price_usd)
    VALUES(p_id,p_user,d,p_endpoint,p_amount,p_unit_price);
  RETURN jsonb_build_object('allowed',true,'budget',glide_budget_state(p_user));
END $$;

CREATE FUNCTION public.glide_request_budget(p_user uuid, p_reason text, p_email text, p_name text) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE d date := (now() AT TIME ZONE 'America/Mexico_City')::date; rid uuid; state jsonb;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(p_user::text,920));
  IF length(btrim(p_reason)) NOT BETWEEN 1 AND 1000 THEN RAISE EXCEPTION 'A reason is required (up to 1000 characters)'; END IF;
  IF NOT EXISTS (SELECT 1 FROM profiles WHERE id = p_user AND approved) THEN RAISE EXCEPTION 'Account is not approved'; END IF;
  state := glide_budget_state(p_user);
  -- Pending holds may exhaust the budget before the final provider bill arrives.
  IF (state->>'spentUsd')::numeric + (state->>'reservedUsd')::numeric < 200 THEN
    RAISE EXCEPTION 'Budget extensions are available after reaching the daily budget';
  END IF;
  SELECT id INTO rid FROM budget_extension_requests WHERE user_id=p_user AND budget_day=d AND status='pending';
  IF rid IS NOT NULL THEN RETURN rid; END IF;
  INSERT INTO budget_extension_requests(user_id,budget_day,email,display_name,reason)
    VALUES(p_user,d,p_email,p_name,btrim(p_reason)) RETURNING id INTO rid;
  INSERT INTO budget_email_outbox(request_id,kind) VALUES(rid,'request');
  RETURN rid;
END $$;

CREATE FUNCTION public.glide_decide_budget(p_request uuid, p_admin uuid, p_decision text, p_amount numeric DEFAULT NULL) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE r budget_extension_requests; d date := (now() AT TIME ZONE 'America/Mexico_City')::date;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM profiles WHERE id=p_admin AND is_admin AND approved) THEN RAISE EXCEPTION 'Admins only'; END IF;
  IF p_decision NOT IN ('approved','denied') THEN RAISE EXCEPTION 'Invalid decision'; END IF;
  IF p_decision='approved' AND (p_amount IS NULL OR p_amount <= 0 OR p_amount > 100000 OR p_amount = 'NaN'::numeric OR round(p_amount,2) <> p_amount) THEN RAISE EXCEPTION 'Invalid additional amount'; END IF;
  SELECT * INTO r FROM budget_extension_requests WHERE id=p_request FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Request not found'; END IF;
  IF r.status <> 'pending' THEN RETURN to_jsonb(r); END IF;
  IF r.budget_day <> d THEN
    UPDATE budget_extension_requests SET status='expired',decided_at=now() WHERE id=r.id RETURNING * INTO r;
    RETURN to_jsonb(r);
  END IF;
  -- Serialize approval with provider reservations as well as other decisions.
  PERFORM pg_advisory_xact_lock(hashtextextended(r.user_id::text,920));
  UPDATE budget_extension_requests SET status=p_decision,
    additional_usd=CASE WHEN p_decision='approved' THEN p_amount ELSE NULL END,
    decided_by=p_admin,decided_at=now() WHERE id=r.id RETURNING * INTO r;
  INSERT INTO budget_email_outbox(request_id,kind) VALUES(r.id,'decision') ON CONFLICT DO NOTHING;
  RETURN to_jsonb(r);
END $$;

CREATE FUNCTION public.glide_claim_budget_mail(p_user uuid DEFAULT NULL) RETURNS SETOF public.budget_email_outbox
LANGUAGE sql SECURITY DEFINER SET search_path = public, pg_temp AS $$
  UPDATE budget_email_outbox o SET leased_until=now()+interval '2 minutes',attempts=o.attempts+1
    WHERE o.id IN (SELECT q.id FROM budget_email_outbox q JOIN budget_extension_requests r ON r.id=q.request_id
      WHERE q.sent_at IS NULL AND (q.leased_until IS NULL OR q.leased_until < now())
        AND (p_user IS NULL OR r.user_id=p_user) ORDER BY q.created_at LIMIT 10 FOR UPDATE OF q SKIP LOCKED)
    RETURNING o.*;
$$;
-- Usage is now server-owned; clients may read it but cannot reset their spend.
REVOKE INSERT, UPDATE, DELETE ON public.realtime_usage FROM anon, authenticated;

-- Realtime frames retain the existing $4 sub-limit, now using the same CDMX
-- day and user lock. Admit/record a frame before sending it to the socket.
CREATE FUNCTION public.glide_charge_realtime(p_user uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE d date := (now() AT TIME ZONE 'America/Mexico_City')::date; state jsonb; used numeric := 0; requests integer := 0;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(p_user::text,920));
  IF NOT EXISTS (SELECT 1 FROM profiles WHERE id=p_user AND approved) THEN RAISE EXCEPTION 'Account is not approved'; END IF;
  state := glide_budget_state(p_user);
  SELECT cost_usd,request_count INTO used,requests FROM realtime_usage WHERE user_id=p_user AND usage_date=d;
  used := COALESCE(used,0); requests := COALESCE(requests,0);
  IF used + 0.00388 > 4 OR (state->>'remainingUsd')::numeric < 0.00388 THEN
    RETURN jsonb_build_object('allowed',false,'realtimeCapped',used+0.00388>4,'costUsd',used,'requestCount',requests,'budget',state);
  END IF;
  INSERT INTO realtime_usage(user_id,usage_date,cost_usd,request_count) VALUES(p_user,d,used+0.00388,requests+1)
    ON CONFLICT(user_id,usage_date) DO UPDATE SET cost_usd=EXCLUDED.cost_usd, request_count=EXCLUDED.request_count;
  RETURN jsonb_build_object('allowed',true,'costUsd',used+0.00388,'requestCount',requests+1);
END $$;
REVOKE ALL ON FUNCTION public.glide_charge_realtime(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.glide_charge_realtime(uuid) TO service_role;
REVOKE ALL ON FUNCTION public.glide_budget_state(uuid), public.glide_reserve_budget(uuid,uuid,text,numeric,numeric),
  public.glide_request_budget(uuid,text,text,text), public.glide_decide_budget(uuid,uuid,text,numeric), public.glide_claim_budget_mail(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.glide_budget_state(uuid), public.glide_reserve_budget(uuid,uuid,text,numeric,numeric),
  public.glide_request_budget(uuid,text,text,text), public.glide_decide_budget(uuid,uuid,text,numeric), public.glide_claim_budget_mail(uuid) TO service_role;
COMMIT;
