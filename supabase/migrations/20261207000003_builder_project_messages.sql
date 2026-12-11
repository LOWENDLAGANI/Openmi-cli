-- Add cloud-synced chat history to builder_projects
ALTER TABLE public.builder_projects
  ADD COLUMN IF NOT EXISTS messages jsonb NOT NULL DEFAULT '[]'::jsonb;
