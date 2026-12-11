-- Grant required CRUD privileges on builder tables to authenticated, anon (public sites), and service_role.
-- RLS policies already enforce per-owner isolation for authenticated/anon users.

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.builder_projects TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.builder_versions TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.published_sites TO authenticated;
GRANT SELECT ON TABLE public.published_sites TO anon;
GRANT SELECT ON TABLE public.site_remixes TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.user_supabase_connections TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.builder_project_backends TO authenticated;
GRANT SELECT ON TABLE public.builder_migrations_log TO authenticated;

GRANT ALL PRIVILEGES ON TABLE
  public.builder_projects,
  public.builder_versions,
  public.published_sites,
  public.site_remixes,
  public.user_supabase_connections,
  public.builder_project_backends,
  public.builder_migrations_log
TO service_role;
