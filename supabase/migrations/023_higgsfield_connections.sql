BEGIN;

-- Only the server holds the encryption key. No direct browser access, even to
-- the owner's ciphertext. The revision doubles as the refresh lease ID.
CREATE TABLE public.higgsfield_connections (
  user_id uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  encrypted_tokens text NOT NULL,
  revision uuid NOT NULL DEFAULT gen_random_uuid(),
  refresh_until timestamptz NOT NULL DEFAULT 'epoch',
  updated_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.higgsfield_connections ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.higgsfield_connections FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.higgsfield_connections TO service_role;

COMMIT;
