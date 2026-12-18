BEGIN;

-- Existing permissive template policies expose the entire saved graph. Only
-- the owner may read raw character data. The service-role routes still list
-- templates and remove private character fields before serving or forking.
CREATE POLICY higgsfield_private_character_flows ON public.flows
  AS RESTRICTIVE FOR SELECT TO anon, authenticated
  USING (
    user_id = (SELECT auth.uid())
    OR NOT coalesce(
      jsonb_path_exists(flow_data::jsonb,
        '$.nodes[*] ? (@.type == "createCharacterNode" || exists (@.data.higgsfieldSoulId))'),
      false
    )
  );

COMMIT;
