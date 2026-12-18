-- Durable MCP media work. Only the trusted server can submit or advance jobs.
CREATE TABLE IF NOT EXISTS public.mcp_jobs (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  request_key uuid NOT NULL,
  request_hash text NOT NULL CHECK (length(request_hash) = 64),
  flow_id uuid NOT NULL REFERENCES public.flows(id) ON DELETE CASCADE,
  node_id text NOT NULL,
  generation_id uuid NOT NULL,
  media_type text NOT NULL CHECK (media_type IN ('image', 'video')),
  operation text NOT NULL,
  endpoint text NOT NULL,
  model text NOT NULL,
  parameters jsonb NOT NULL DEFAULT '{}'::jsonb,
  status text NOT NULL DEFAULT 'submitting'
    CHECK (status IN ('submitting', 'submission_unknown', 'queued', 'processing', 'completed', 'failed')),
  provider_request_id text,
  error_message text,
  output_ref text,
  attachment text CHECK (attachment IN ('attached', 'node_removed', 'node_changed')),
  lease_token uuid,
  lease_expires_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, request_key)
);
CREATE INDEX IF NOT EXISTS mcp_jobs_pending ON public.mcp_jobs(updated_at)
  WHERE status IN ('queued', 'processing', 'submitting', 'submission_unknown');
CREATE UNIQUE INDEX IF NOT EXISTS mcp_jobs_provider_request ON public.mcp_jobs(provider_request_id)
  WHERE provider_request_id IS NOT NULL;
ALTER TABLE public.mcp_jobs ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.mcp_jobs FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.mcp_jobs TO service_role;
