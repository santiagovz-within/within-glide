BEGIN;

-- A saved graph includes unused voice takes, previous scripts and in-flight jobs.
-- Serve shared narration templates through the sanitized flow and fork routes.
-- Keep all existing grants and restrictive policies, including character privacy.
CREATE POLICY narration_private_flows ON public.flows
  AS RESTRICTIVE FOR SELECT TO anon, authenticated
  USING (
    user_id = (SELECT auth.uid())
    OR NOT coalesce(
      jsonb_path_exists(flow_data::jsonb, '$.nodes[*] ? (@.type == "narrationNode")'),
      false
    )
  );

COMMIT;
