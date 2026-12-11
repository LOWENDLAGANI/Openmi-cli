-- Openmi Full-Stack Mode: Composio Supabase OAuth connections, per-project backend bindings, and SQL migration logs.
-- Targets shared Supabase project: umjlmqeghfrfpduhkits

-- 1. User-level Composio <-> Supabase OAuth connection
CREATE TABLE IF NOT EXISTS public.user_supabase_connections (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL UNIQUE REFERENCES auth.users(id) ON DELETE CASCADE,
  composio_entity_id text NOT NULL,
  composio_connected_account_id text,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'connected', 'disconnected', 'error')),
  is_mock boolean NOT NULL DEFAULT false,
  selected_project_ref text,
  selected_project_name text,
  selected_project_url text,
  selected_project_anon_key text,
  connected_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_user_supabase_connections_user
  ON public.user_supabase_connections (user_id);

-- 2. Per-builder-project Supabase backend binding
CREATE TABLE IF NOT EXISTS public.builder_project_backends (
  project_id uuid PRIMARY KEY REFERENCES public.builder_projects(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  connection_id uuid REFERENCES public.user_supabase_connections(id) ON DELETE SET NULL,
  supabase_project_ref text NOT NULL,
  supabase_project_name text NOT NULL DEFAULT '',
  supabase_url text NOT NULL,
  supabase_anon_key text NOT NULL,
  schema_snapshot jsonb NOT NULL DEFAULT '[]'::jsonb,
  is_mock boolean NOT NULL DEFAULT false,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_builder_project_backends_user
  ON public.builder_project_backends (user_id);

-- 3. Audit log of SQL migrations executed against the user's Supabase project
CREATE TABLE IF NOT EXISTS public.builder_migrations_log (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL REFERENCES public.builder_projects(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  supabase_project_ref text NOT NULL,
  sql_text text NOT NULL,
  warnings jsonb NOT NULL DEFAULT '[]'::jsonb,
  status text NOT NULL CHECK (status IN ('pending', 'applied', 'failed', 'blocked')),
  error_message text,
  is_mock boolean NOT NULL DEFAULT false,
  executed_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_builder_migrations_log_project
  ON public.builder_migrations_log (project_id, executed_at DESC);

-- 4. Row-Level Security
ALTER TABLE public.user_supabase_connections ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.builder_project_backends ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.builder_migrations_log ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "user_supabase_connections_owner_all" ON public.user_supabase_connections;
CREATE POLICY "user_supabase_connections_owner_all"
  ON public.user_supabase_connections
  FOR ALL
  TO authenticated
  USING (auth.uid() = user_id)
  WITH CHECK (auth.uid() = user_id);

DROP POLICY IF EXISTS "builder_project_backends_owner_all" ON public.builder_project_backends;
CREATE POLICY "builder_project_backends_owner_all"
  ON public.builder_project_backends
  FOR ALL
  TO authenticated
  USING (auth.uid() = user_id)
  WITH CHECK (auth.uid() = user_id);

DROP POLICY IF EXISTS "builder_migrations_log_owner_read" ON public.builder_migrations_log;
CREATE POLICY "builder_migrations_log_owner_read"
  ON public.builder_migrations_log
  FOR SELECT
  TO authenticated
  USING (auth.uid() = user_id);
