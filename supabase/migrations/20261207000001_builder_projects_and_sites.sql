-- Openmi Prompt-to-Live-App Builder: projects, version checkpoints, published sites, and Remix lineage.
-- Targets shared Supabase project: umjlmqeghfrfpduhkits

-- 1. Reserved subdomain slugs that users may never claim on *.openmi.space
CREATE OR REPLACE FUNCTION public.is_reserved_openmi_slug(candidate text)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT lower(trim(candidate)) = ANY (ARRAY[
    'www', 'api', 'app', 'admin', 'auth', 'billing', 'blog', 'build', 'builder',
    'cdn', 'cli', 'cloud', 'console', 'dashboard', 'db', 'dev', 'docs', 'download',
    'edge', 'email', 'ftp', 'help', 'home', 'imap', 'internal', 'login', 'mail',
    'manage', 'mcp', 'metrics', 'ns1', 'ns2', 'oauth', 'openmi', 'pay', 'payments',
    'pop', 'portal', 'preview', 'pricing', 'privacy', 'provider', 'receipt', 'remix',
    'root', 'security', 'settings', 'shop', 'signup', 'smtp', 'staging', 'static',
    'status', 'storage', 'studio', 'supabase', 'support', 'terms', 'test', 'try',
    'verify', 'waitlist', 'web', 'webhook', 'webhooks', 'ws', 'wss'
  ]);
$$;

-- 2. Builder projects (one per user app workspace)
CREATE TABLE IF NOT EXISTS public.builder_projects (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  title text NOT NULL DEFAULT 'Untitled App',
  description text NOT NULL DEFAULT '',
  files jsonb NOT NULL DEFAULT '{}'::jsonb,
  active_version_number integer NOT NULL DEFAULT 1,
  template_id text,
  remixed_from_slug text,
  remixed_from_site_id uuid,
  is_fullstack boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_builder_projects_user_updated
  ON public.builder_projects (user_id, updated_at DESC);

-- 3. Version checkpoints (supports /undo-style instant revert)
CREATE TABLE IF NOT EXISTS public.builder_versions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL REFERENCES public.builder_projects(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  version_number integer NOT NULL,
  prompt text NOT NULL DEFAULT '',
  summary text NOT NULL DEFAULT '',
  files jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (project_id, version_number)
);

CREATE INDEX IF NOT EXISTS idx_builder_versions_project
  ON public.builder_versions (project_id, version_number DESC);

-- 4. Published wildcard subdomain sites (<slug>.openmi.space)
CREATE TABLE IF NOT EXISTS public.published_sites (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL UNIQUE REFERENCES public.builder_projects(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  slug text NOT NULL UNIQUE,
  title text NOT NULL DEFAULT 'Openmi App',
  description text NOT NULL DEFAULT '',
  files jsonb NOT NULL DEFAULT '{}'::jsonb,
  storage_path text NOT NULL,
  bundle_bytes integer NOT NULL DEFAULT 0,
  is_published boolean NOT NULL DEFAULT true,
  is_flagged boolean NOT NULL DEFAULT false,
  flag_reason text,
  remix_enabled boolean NOT NULL DEFAULT true,
  remix_count integer NOT NULL DEFAULT 0,
  views_count integer NOT NULL DEFAULT 0,
  published_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT published_sites_slug_format CHECK (
    slug ~ '^[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$'
    AND NOT public.is_reserved_openmi_slug(slug)
  )
);

CREATE INDEX IF NOT EXISTS idx_published_sites_slug_active
  ON public.published_sites (slug)
  WHERE is_published = true AND is_flagged = false;

CREATE INDEX IF NOT EXISTS idx_published_sites_user
  ON public.published_sites (user_id, updated_at DESC);

-- Add FK from builder_projects.remixed_from_site_id now that published_sites exists
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'builder_projects_remixed_from_site_fk'
  ) THEN
    ALTER TABLE public.builder_projects
      ADD CONSTRAINT builder_projects_remixed_from_site_fk
      FOREIGN KEY (remixed_from_site_id) REFERENCES public.published_sites(id)
      ON DELETE SET NULL;
  END IF;
END $$;

-- 5. Remix lineage log
CREATE TABLE IF NOT EXISTS public.site_remixes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  source_site_id uuid NOT NULL REFERENCES public.published_sites(id) ON DELETE CASCADE,
  source_slug text NOT NULL,
  remixed_project_id uuid NOT NULL REFERENCES public.builder_projects(id) ON DELETE CASCADE,
  remixed_by_user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_site_remixes_source
  ON public.site_remixes (source_site_id, created_at DESC);

-- 6. Row-Level Security
ALTER TABLE public.builder_projects ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.builder_versions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.published_sites ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.site_remixes ENABLE ROW LEVEL SECURITY;

-- builder_projects: owner-only CRUD
DROP POLICY IF EXISTS "builder_projects_owner_all" ON public.builder_projects;
CREATE POLICY "builder_projects_owner_all"
  ON public.builder_projects
  FOR ALL
  TO authenticated
  USING (auth.uid() = user_id)
  WITH CHECK (auth.uid() = user_id);

-- builder_versions: owner-only CRUD
DROP POLICY IF EXISTS "builder_versions_owner_all" ON public.builder_versions;
CREATE POLICY "builder_versions_owner_all"
  ON public.builder_versions
  FOR ALL
  TO authenticated
  USING (auth.uid() = user_id)
  WITH CHECK (auth.uid() = user_id);

-- published_sites: owner can manage; public/anon can read active non-flagged metadata
DROP POLICY IF EXISTS "published_sites_owner_all" ON public.published_sites;
CREATE POLICY "published_sites_owner_all"
  ON public.published_sites
  FOR ALL
  TO authenticated
  USING (auth.uid() = user_id)
  WITH CHECK (auth.uid() = user_id);

DROP POLICY IF EXISTS "published_sites_public_read" ON public.published_sites;
CREATE POLICY "published_sites_public_read"
  ON public.published_sites
  FOR SELECT
  TO anon, authenticated
  USING (is_published = true AND is_flagged = false);

-- site_remixes: users can view their own remixes
DROP POLICY IF EXISTS "site_remixes_owner_read" ON public.site_remixes;
CREATE POLICY "site_remixes_owner_read"
  ON public.site_remixes
  FOR SELECT
  TO authenticated
  USING (auth.uid() = remixed_by_user_id);

-- 7. Helper RPCs (called via service role from Edge Functions / Edge Middleware)
CREATE OR REPLACE FUNCTION public.increment_site_remix_count(target_site_id uuid)
RETURNS void
LANGUAGE sql
SECURITY DEFINER
SET search_path = public
AS $$
  UPDATE public.published_sites
  SET remix_count = remix_count + 1, updated_at = now()
  WHERE id = target_site_id;
$$;

CREATE OR REPLACE FUNCTION public.increment_site_views(target_slug text)
RETURNS void
LANGUAGE sql
SECURITY DEFINER
SET search_path = public
AS $$
  UPDATE public.published_sites
  SET views_count = views_count + 1
  WHERE slug = lower(trim(target_slug)) AND is_published = true AND is_flagged = false;
$$;

REVOKE ALL ON FUNCTION public.increment_site_remix_count(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.increment_site_remix_count(uuid) TO service_role;

REVOKE ALL ON FUNCTION public.increment_site_views(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.increment_site_views(text) TO service_role;

-- 8. Public read-only Storage bucket for pre-bundled static sites
INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES (
  'published-sites',
  'published-sites',
  true,
  2097152, -- 2 MB max bundle size per file
  ARRAY['text/html', 'text/css', 'application/javascript', 'text/javascript', 'application/json', 'image/svg+xml']
)
ON CONFLICT (id) DO NOTHING;

DROP POLICY IF EXISTS "published_sites_storage_public_read" ON storage.objects;
CREATE POLICY "published_sites_storage_public_read"
  ON storage.objects
  FOR SELECT
  TO anon, authenticated
  USING (bucket_id = 'published-sites');
