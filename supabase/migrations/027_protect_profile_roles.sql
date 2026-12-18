BEGIN;

-- Profile owners may edit settings, but never the fields that authorize access.
-- Check the final row after other profile triggers and the actual INSERT or
-- UPDATE branch of an upsert. SECURITY INVOKER keeps the PostgREST role visible
-- while preserving server-side administration and Auth's profile provisioning.
CREATE FUNCTION public.glide_protect_profile_roles()
RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
BEGIN
  IF current_user NOT IN ('authenticated', 'anon') THEN RETURN NEW; END IF;

  IF NEW.id IS DISTINCT FROM auth.uid() THEN
    RAISE EXCEPTION 'Profile ownership cannot be changed' USING ERRCODE = '42501';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.is_admin IS DISTINCT FROM false OR NEW.approved IS DISTINCT FROM false
        OR NEW.is_test_user IS DISTINCT FROM false THEN
      RAISE EXCEPTION 'Only the server can assign profile access' USING ERRCODE = '42501';
    END IF;
  ELSIF NEW.id IS DISTINCT FROM OLD.id OR NEW.is_admin IS DISTINCT FROM OLD.is_admin
      OR NEW.approved IS DISTINCT FROM OLD.approved OR NEW.is_test_user IS DISTINCT FROM OLD.is_test_user THEN
    RAISE EXCEPTION 'Only the server can change profile access' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER glide_protect_profile_roles
  AFTER INSERT OR UPDATE ON public.profiles
  FOR EACH ROW EXECUTE FUNCTION public.glide_protect_profile_roles();

REVOKE ALL ON FUNCTION public.glide_protect_profile_roles() FROM PUBLIC, anon, authenticated;

COMMIT;
