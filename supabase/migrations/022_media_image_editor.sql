-- Gallery/reference editor identity and favorite; versions stay in generations.
BEGIN;
CREATE TABLE public.image_editor_assets (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  asset_key text NOT NULL CHECK (length(asset_key) = 64),
  source_type text NOT NULL CHECK (source_type IN ('canvas','chat')),
  source_id uuid NOT NULL,
  node_id text NOT NULL,
  original_image_url text NOT NULL,
  model text NOT NULL,
  generation_id uuid REFERENCES public.generations(id) ON DELETE SET NULL,
  favorite_version_id text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, asset_key)
);
ALTER TABLE public.image_editor_assets ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.image_editor_assets FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.image_editor_assets TO authenticated;
GRANT ALL ON public.image_editor_assets TO service_role;
CREATE POLICY image_editor_assets_owner ON public.image_editor_assets FOR SELECT TO authenticated USING (user_id = auth.uid());
CREATE INDEX image_editor_assets_source ON public.image_editor_assets(user_id,source_type,source_id);
CREATE INDEX generations_image_editor_asset ON public.generations(user_id, (parameters->>'imageEditorAssetId'))
 WHERE parameters->>'operation' = 'image-edit';
COMMIT;
