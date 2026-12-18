BEGIN;

-- Start disconnected. Existing personal grants must never be promoted.
CREATE TABLE public.higgsfield_shared_connection (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  admin_user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  connection_id uuid NOT NULL DEFAULT gen_random_uuid(),
  encrypted_tokens text NOT NULL,
  revision uuid NOT NULL DEFAULT gen_random_uuid(),
  refresh_until timestamptz NOT NULL DEFAULT 'epoch',
  updated_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.higgsfield_shared_connection ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.higgsfield_shared_connection FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.higgsfield_shared_connection TO service_role;

-- Recheck ownership inside the transaction in case an admin was demoted
-- while OAuth was in flight. Token rotation does not change admin_user_id.
CREATE FUNCTION public.check_higgsfield_admin() RETURNS trigger
LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  PERFORM 1 FROM public.profiles
    WHERE id = NEW.admin_user_id AND approved AND is_admin FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'An approved Glide admin must connect Higgsfield';
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.check_higgsfield_admin() FROM PUBLIC, anon, authenticated;
CREATE TRIGGER check_higgsfield_admin
  BEFORE INSERT OR UPDATE OF admin_user_id ON public.higgsfield_shared_connection
  FOR EACH ROW EXECUTE FUNCTION public.check_higgsfield_admin();

-- Demotion or loss of approval invalidates the grant for every user.
-- Restoring the role later must not silently reconnect the account.
CREATE FUNCTION public.clear_higgsfield_admin_grant() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  IF TG_OP = 'DELETE' OR NEW.approved IS NOT TRUE OR NEW.is_admin IS NOT TRUE THEN
    DELETE FROM public.higgsfield_shared_connection WHERE admin_user_id = OLD.id;
  END IF;
  RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION public.clear_higgsfield_admin_grant() FROM PUBLIC, anon, authenticated;
CREATE TRIGGER clear_higgsfield_admin_grant
  AFTER UPDATE OF approved, is_admin OR DELETE ON public.profiles
  FOR EACH ROW EXECUTE FUNCTION public.clear_higgsfield_admin_grant();

COMMIT;
