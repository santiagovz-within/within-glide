-- Dedicated Claude connector credentials. Only SHA-256 hashes are stored.
-- Browser sessions and Supabase service credentials are never sent to Claude.
BEGIN;
CREATE TABLE public.mcp_oauth_grants (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  client_id text NOT NULL CHECK (client_id = 'glide-claude'),
  resource text NOT NULL CHECK (length(resource) BETWEEN 1 AND 2048),
  scopes text[] NOT NULL CHECK (cardinality(scopes) BETWEEN 1 AND 3 AND scopes <@ ARRAY['glide:read','glide:write','glide:generate']::text[]),
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL DEFAULT now() + interval '30 days',
  revoked_at timestamptz
);
CREATE INDEX mcp_oauth_grants_user ON public.mcp_oauth_grants(user_id, created_at DESC);
CREATE TABLE public.mcp_oauth_codes (
  code_hash text PRIMARY KEY CHECK (code_hash ~ '^[0-9a-f]{64}$'),
  grant_id uuid NOT NULL REFERENCES public.mcp_oauth_grants(id) ON DELETE CASCADE,
  redirect_uri text NOT NULL CHECK (redirect_uri = 'https://claude.ai/api/mcp/auth_callback'),
  code_challenge text NOT NULL CHECK (code_challenge ~ '^[A-Za-z0-9_-]{43}$'),
  expires_at timestamptz NOT NULL DEFAULT now() + interval '5 minutes',
  consumed_at timestamptz
);
CREATE TABLE public.mcp_oauth_tokens (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  grant_id uuid NOT NULL REFERENCES public.mcp_oauth_grants(id) ON DELETE CASCADE,
  access_token_hash text NOT NULL UNIQUE CHECK (access_token_hash ~ '^[0-9a-f]{64}$'),
  refresh_token_hash text NOT NULL UNIQUE CHECK (refresh_token_hash ~ '^[0-9a-f]{64}$'),
  scopes text[] NOT NULL CHECK (cardinality(scopes) BETWEEN 1 AND 3 AND scopes <@ ARRAY['glide:read','glide:write','glide:generate']::text[]),
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  refresh_expires_at timestamptz NOT NULL,
  rotated_at timestamptz
);
CREATE INDEX mcp_oauth_tokens_grant ON public.mcp_oauth_tokens(grant_id);
ALTER TABLE public.mcp_oauth_grants ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.mcp_oauth_codes ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.mcp_oauth_tokens ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.mcp_oauth_grants, public.mcp_oauth_codes, public.mcp_oauth_tokens FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.mcp_oauth_grants, public.mcp_oauth_codes, public.mcp_oauth_tokens TO service_role;

CREATE FUNCTION public.glide_mcp_user_allowed(p_user_id uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT EXISTS (
    SELECT 1 FROM auth.users u JOIN public.profiles p ON p.id = u.id
    WHERE u.id = p_user_id AND p.approved IS TRUE
      AND lower(u.email) LIKE '%@within.co' AND u.email_confirmed_at IS NOT NULL
      AND (u.banned_until IS NULL OR u.banned_until <= now())
  );
$$;

-- A grant and code are committed together, only after explicit browser consent.
CREATE FUNCTION public.glide_mcp_authorize(
  p_user_id uuid, p_client_id text, p_resource text, p_scopes text[],
  p_code_hash text, p_redirect_uri text, p_code_challenge text
) RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE grant_id uuid;
BEGIN
  IF NOT public.glide_mcp_user_allowed(p_user_id) THEN RAISE EXCEPTION 'Approved WITHIN account required'; END IF;
  INSERT INTO public.mcp_oauth_grants(user_id, client_id, resource, scopes)
    VALUES(p_user_id, p_client_id, p_resource, p_scopes) RETURNING id INTO grant_id;
  INSERT INTO public.mcp_oauth_codes(code_hash, grant_id, redirect_uri, code_challenge)
    VALUES(p_code_hash, grant_id, p_redirect_uri, p_code_challenge);
  RETURN grant_id;
END;
$$;

-- Locking makes code redemption single-use even across different Cloud Run instances.
CREATE FUNCTION public.glide_mcp_exchange_code(
  p_code_hash text, p_client_id text, p_resource text, p_redirect_uri text,
  p_code_challenge text, p_access_hash text, p_refresh_hash text
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE c public.mcp_oauth_codes; g public.mcp_oauth_grants; lifetime integer;
BEGIN
  SELECT * INTO c FROM public.mcp_oauth_codes WHERE code_hash = p_code_hash FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('error','invalid_grant'); END IF;
  SELECT * INTO g FROM public.mcp_oauth_grants WHERE id = c.grant_id FOR UPDATE;
  IF NOT FOUND OR g.client_id <> p_client_id OR g.resource <> p_resource
    OR c.redirect_uri <> p_redirect_uri OR c.code_challenge <> p_code_challenge THEN
    RETURN jsonb_build_object('error','invalid_grant');
  END IF;
  IF c.consumed_at IS NOT NULL THEN
    UPDATE public.mcp_oauth_grants SET revoked_at = coalesce(revoked_at, now()) WHERE id = g.id;
    RETURN jsonb_build_object('error','invalid_grant');
  END IF;
  IF c.expires_at <= now() OR g.expires_at <= now() OR g.revoked_at IS NOT NULL
    OR NOT public.glide_mcp_user_allowed(g.user_id) THEN
    RETURN jsonb_build_object('error','invalid_grant');
  END IF;
  UPDATE public.mcp_oauth_codes SET consumed_at = now() WHERE code_hash = p_code_hash;
  lifetime := least(3600, floor(extract(epoch FROM g.expires_at - now()))::integer);
  INSERT INTO public.mcp_oauth_tokens(grant_id, access_token_hash, refresh_token_hash, scopes, expires_at, refresh_expires_at)
    VALUES(g.id, p_access_hash, p_refresh_hash, g.scopes, now() + lifetime * interval '1 second', g.expires_at);
  RETURN jsonb_build_object('user_id', g.user_id, 'scope', array_to_string(g.scopes,' '), 'expires_in', lifetime);
END;
$$;

-- Replay of a rotated refresh token revokes the whole connection, not just one token.
CREATE FUNCTION public.glide_mcp_refresh(
  p_refresh_hash text, p_client_id text, p_resource text, p_scopes text[],
  p_access_hash text, p_next_refresh_hash text
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE t public.mcp_oauth_tokens; g public.mcp_oauth_grants; selected_scopes text[]; lifetime integer;
BEGIN
  SELECT * INTO t FROM public.mcp_oauth_tokens WHERE refresh_token_hash = p_refresh_hash FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('error','invalid_grant'); END IF;
  SELECT * INTO g FROM public.mcp_oauth_grants WHERE id = t.grant_id FOR UPDATE;
  IF NOT FOUND OR g.client_id <> p_client_id OR g.resource <> p_resource THEN
    RETURN jsonb_build_object('error','invalid_grant');
  END IF;
  IF t.rotated_at IS NOT NULL THEN
    UPDATE public.mcp_oauth_grants SET revoked_at = coalesce(revoked_at, now()) WHERE id = g.id;
    RETURN jsonb_build_object('error','invalid_grant');
  END IF;
  IF t.refresh_expires_at <= now() OR g.expires_at <= now() OR g.revoked_at IS NOT NULL
    OR NOT public.glide_mcp_user_allowed(g.user_id) THEN
    RETURN jsonb_build_object('error','invalid_grant');
  END IF;
  selected_scopes := coalesce(p_scopes, t.scopes);
  IF NOT selected_scopes <@ t.scopes OR cardinality(selected_scopes) = 0 THEN
    RETURN jsonb_build_object('error','invalid_scope');
  END IF;
  UPDATE public.mcp_oauth_tokens SET rotated_at = now() WHERE id = t.id;
  lifetime := least(3600, floor(extract(epoch FROM g.expires_at - now()))::integer);
  INSERT INTO public.mcp_oauth_tokens(grant_id, access_token_hash, refresh_token_hash, scopes, expires_at, refresh_expires_at)
    VALUES(g.id, p_access_hash, p_next_refresh_hash, selected_scopes, now() + lifetime * interval '1 second', g.expires_at);
  RETURN jsonb_build_object('user_id', g.user_id, 'scope', array_to_string(selected_scopes,' '), 'expires_in', lifetime);
END;
$$;

CREATE FUNCTION public.glide_mcp_revoke(p_token_hash text, p_client_id text) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = '' AS $$
  UPDATE public.mcp_oauth_grants SET revoked_at = coalesce(revoked_at, now())
    WHERE client_id = p_client_id AND id IN (
      SELECT grant_id FROM public.mcp_oauth_tokens
      WHERE access_token_hash = p_token_hash OR refresh_token_hash = p_token_hash
    );
$$;

REVOKE ALL ON FUNCTION public.glide_mcp_user_allowed(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.glide_mcp_authorize(uuid,text,text,text[],text,text,text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.glide_mcp_exchange_code(text,text,text,text,text,text,text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.glide_mcp_refresh(text,text,text,text[],text,text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.glide_mcp_revoke(text,text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.glide_mcp_user_allowed(uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.glide_mcp_authorize(uuid,text,text,text[],text,text,text) TO service_role;
GRANT EXECUTE ON FUNCTION public.glide_mcp_exchange_code(text,text,text,text,text,text,text) TO service_role;
GRANT EXECUTE ON FUNCTION public.glide_mcp_refresh(text,text,text,text[],text,text) TO service_role;
GRANT EXECUTE ON FUNCTION public.glide_mcp_revoke(text,text) TO service_role;
COMMIT;
