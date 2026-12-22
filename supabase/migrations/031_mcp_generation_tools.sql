-- Add a second public PKCE client without replacing any existing grants or codes.
BEGIN;
SET LOCAL lock_timeout = '3s';

ALTER TABLE public.mcp_oauth_grants
  DROP CONSTRAINT mcp_oauth_grants_client_id_check,
  ADD CONSTRAINT mcp_oauth_grants_client_id_check
    CHECK (client_id IN ('glide-claude', 'glide-within-generation-tools'));
ALTER TABLE public.mcp_oauth_codes
  DROP CONSTRAINT mcp_oauth_codes_redirect_uri_check,
  ADD CONSTRAINT mcp_oauth_codes_redirect_uri_check CHECK (redirect_uri IN (
    'https://claude.ai/api/mcp/auth_callback',
    'https://creative-tools-probe-826731196355.us-central1.run.app/connect/glide/callback'
  ));

-- The ID and callback live on different tables. Bind the pair at issuance.
-- CREATE OR REPLACE keeps the service-role-only execute privileges from 023.
CREATE OR REPLACE FUNCTION public.glide_mcp_authorize(
  p_user_id uuid, p_client_id text, p_resource text, p_scopes text[],
  p_code_hash text, p_redirect_uri text, p_code_challenge text
) RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE grant_id uuid;
BEGIN
  IF NOT public.glide_mcp_user_allowed(p_user_id) THEN RAISE EXCEPTION 'Approved WITHIN account required'; END IF;
  IF (p_client_id, p_redirect_uri) NOT IN (
    ('glide-claude', 'https://claude.ai/api/mcp/auth_callback'),
    ('glide-within-generation-tools', 'https://creative-tools-probe-826731196355.us-central1.run.app/connect/glide/callback')
  ) THEN
    RAISE EXCEPTION 'Unrecognized OAuth client and callback';
  END IF;
  INSERT INTO public.mcp_oauth_grants(user_id, client_id, resource, scopes)
    VALUES(p_user_id, p_client_id, p_resource, p_scopes) RETURNING id INTO grant_id;
  INSERT INTO public.mcp_oauth_codes(code_hash, grant_id, redirect_uri, code_challenge)
    VALUES(p_code_hash, grant_id, p_redirect_uri, p_code_challenge);
  RETURN grant_id;
END;
$$;
COMMIT;
