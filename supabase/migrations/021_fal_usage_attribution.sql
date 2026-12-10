-- All queued FAL work shares the existing budget ledger: one record per provider
-- request, including segmentation and derivatives that produce no generation row.
BEGIN;
ALTER TABLE public.daily_budget_ledger
  ADD COLUMN client_id uuid REFERENCES public.clients(id) ON DELETE SET NULL,
  ADD COLUMN source_type text,
  ADD COLUMN source_id text,
  ADD COLUMN node_id text,
  ADD COLUMN operation text,
  ADD COLUMN media_ref text,
  ADD COLUMN gateway_request_id text,
  ADD COLUMN billable_units numeric CHECK (billable_units >= 0),
  ADD COLUMN provider_failed boolean NOT NULL DEFAULT false;
CREATE INDEX daily_budget_ledger_brand_date ON public.daily_budget_ledger(client_id,created_at,id);
CREATE INDEX daily_budget_ledger_created ON public.daily_budget_ledger(created_at,id);

-- Recover attribution for existing ledger rows where a generation was saved.
UPDATE public.daily_budget_ledger l SET client_id=g.client_id,source_type=g.source_type,
  source_id=g.source_id,node_id=g.node_id,operation='generation'
FROM (SELECT DISTINCT ON (user_id,fal_request_id) user_id,fal_request_id,client_id,source_type,source_id,node_id
      FROM public.generations WHERE fal_request_id IS NOT NULL ORDER BY user_id,fal_request_id,created_at,id) g
WHERE l.user_id=g.user_id AND l.provider_request_id=g.fal_request_id AND l.operation IS NULL;

CREATE FUNCTION public.glide_bind_fal_request(p_id uuid,p_user uuid,p_request text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
BEGIN
  IF p_request IS NULL OR length(p_request) NOT BETWEEN 1 AND 256 THEN RAISE EXCEPTION 'Invalid provider request'; END IF;
  UPDATE daily_budget_ledger SET provider_request_id=p_request,updated_at=now()
    WHERE id=p_id AND user_id=p_user AND (provider_request_id IS NULL OR provider_request_id=p_request);
  IF NOT FOUND THEN RAISE EXCEPTION 'Provider request does not match reservation'; END IF;
END $$;
REVOKE ALL ON FUNCTION public.glide_bind_fal_request(uuid,uuid,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.glide_bind_fal_request(uuid,uuid,text) TO service_role;
-- Realtime uses a websocket, so costs remain explicitly estimated. Keep each
-- admitted frame with its brand; the old daily total still enforces both caps.
CREATE TABLE public.realtime_usage_events (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  client_id uuid REFERENCES clients(id) ON DELETE SET NULL,
  usage_date date NOT NULL,
  endpoint text NOT NULL DEFAULT 'fal-ai/flux-2/klein/realtime',
  cost_usd numeric NOT NULL CHECK(cost_usd >= 0),
  cost_basis text NOT NULL DEFAULT 'estimate' CHECK(cost_basis='estimate'),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX realtime_usage_events_day ON public.realtime_usage_events(user_id,usage_date);
CREATE INDEX realtime_usage_events_created ON public.realtime_usage_events(created_at,id);
ALTER TABLE public.realtime_usage_events ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.realtime_usage_events FROM PUBLIC,anon,authenticated;
GRANT ALL ON public.realtime_usage_events TO service_role;
CREATE FUNCTION public.glide_charge_realtime_tracked(p_user uuid,p_event uuid,p_client uuid DEFAULT NULL) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE result jsonb; existing realtime_usage_events; d date := (now() AT TIME ZONE 'America/Mexico_City')::date;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(p_user::text,920));
  SELECT * INTO existing FROM realtime_usage_events WHERE id=p_event;
  IF FOUND THEN
    IF existing.user_id <> p_user OR existing.client_id IS DISTINCT FROM p_client THEN RAISE EXCEPTION 'Realtime usage identifier conflict'; END IF;
    SELECT jsonb_build_object('allowed',true,'costUsd',cost_usd,'requestCount',request_count)
      INTO result FROM realtime_usage WHERE user_id=p_user AND usage_date=d;
    RETURN COALESCE(result,jsonb_build_object('allowed',true,'costUsd',0,'requestCount',0));
  END IF;
  IF p_client IS NOT NULL AND NOT EXISTS(SELECT 1 FROM clients WHERE id=p_client) THEN RAISE EXCEPTION 'Client not found'; END IF;
  result := glide_charge_realtime(p_user);
  IF (result->>'allowed')::boolean THEN
    INSERT INTO realtime_usage_events(id,user_id,client_id,usage_date,cost_usd) VALUES(p_event,p_user,p_client,d,0.00388);
  END IF;
  RETURN result;
END $$;
REVOKE ALL ON FUNCTION public.glide_charge_realtime_tracked(uuid,uuid,uuid) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.glide_charge_realtime_tracked(uuid,uuid,uuid) TO service_role;
-- Subtract tracked frames from legacy daily totals for reports, never count both.
CREATE VIEW public.realtime_usage_legacy WITH (security_invoker=true) AS
 SELECT r.user_id,r.usage_date,greatest(0,r.cost_usd-COALESCE(e.cost_usd,0)) AS cost_usd
 FROM realtime_usage r LEFT JOIN (
   SELECT user_id,usage_date,sum(cost_usd) AS cost_usd FROM realtime_usage_events GROUP BY user_id,usage_date
 ) e ON e.user_id=r.user_id AND e.usage_date=r.usage_date;
REVOKE ALL ON public.realtime_usage_legacy FROM PUBLIC,anon,authenticated;
GRANT SELECT ON public.realtime_usage_legacy TO service_role;
COMMIT;
