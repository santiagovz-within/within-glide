BEGIN;

-- A reservation exists before any photos leave Glide. Only the service role
-- may access the portrait references or change a training outcome.
CREATE TABLE public.higgsfield_characters (
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  training_id uuid NOT NULL,
  source_type text NOT NULL CHECK (source_type IN ('canvas', 'chat')),
  source_id uuid NOT NULL,
  node_id text,
  client_id uuid REFERENCES public.clients(id) ON DELETE RESTRICT,
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 80),
  photo_urls text[] NOT NULL CHECK (cardinality(photo_urls) BETWEEN 5 AND 20),
  status text NOT NULL DEFAULT 'processing' CHECK (status IN ('processing', 'completed', 'error')),
  soul_id uuid,
  preview_url text,
  error_message text,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, training_id),
  CHECK ((source_type = 'canvas' AND node_id IS NOT NULL AND char_length(node_id) BETWEEN 1 AND 255 AND client_id IS NOT NULL)
      OR (source_type = 'chat' AND node_id IS NULL AND client_id IS NULL)),
  CHECK (status <> 'completed' OR soul_id IS NOT NULL)
);
CREATE INDEX higgsfield_characters_recent ON public.higgsfield_characters
  (user_id, source_type, source_id, node_id, created_at DESC);
-- A double click in a second tab can have a different idempotency key.
CREATE UNIQUE INDEX higgsfield_characters_one_active ON public.higgsfield_characters
  (user_id, source_type, source_id, coalesce(node_id, '')) WHERE status = 'processing';
ALTER TABLE public.higgsfield_characters ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.higgsfield_characters FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON public.higgsfield_characters TO service_role;

COMMIT;
