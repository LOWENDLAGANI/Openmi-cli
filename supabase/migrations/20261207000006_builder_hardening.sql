-- Builder hardening migration:
-- 1. Rate-limit & restrict increment_site_views() to service_role only (revokes anon/authenticated abuse)
-- 2. Redact storage_path / is_published / remix_enabled on flagged rows in get_published_site_for_routing()

ALTER TABLE public.published_sites
  ADD COLUMN IF NOT EXISTS last_view_counted_at timestamptz;

CREATE OR REPLACE FUNCTION public.increment_site_views(target_slug text)
RETURNS void
LANGUAGE sql
SECURITY DEFINER
SET search_path = public
AS $$
  UPDATE public.published_sites
  SET views_count = views_count + 1,
      last_view_counted_at = now()
  WHERE slug = lower(trim(target_slug))
    AND is_published = true
    AND is_flagged = false
    AND (last_view_counted_at IS NULL OR last_view_counted_at <= now() - interval '5 seconds');
$$;

REVOKE ALL ON FUNCTION public.increment_site_views(text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.increment_site_views(text) FROM anon, authenticated;
GRANT EXECUTE ON FUNCTION public.increment_site_views(text) TO service_role;

CREATE OR REPLACE FUNCTION public.get_published_site_for_routing(target_slug text)
RETURNS TABLE (
  slug text,
  storage_path text,
  is_published boolean,
  is_flagged boolean,
  remix_enabled boolean
)
LANGUAGE sql
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT
    ps.slug,
    CASE WHEN ps.is_flagged THEN NULL ELSE ps.storage_path END AS storage_path,
    CASE WHEN ps.is_flagged THEN false ELSE ps.is_published END AS is_published,
    ps.is_flagged,
    CASE WHEN ps.is_flagged THEN false ELSE ps.remix_enabled END AS remix_enabled
  FROM public.published_sites ps
  WHERE ps.slug = lower(trim(target_slug))
    AND (ps.is_published = true OR ps.is_flagged = true)
  ORDER BY ps.is_flagged DESC, ps.updated_at DESC
  LIMIT 1;
$$;

REVOKE ALL ON FUNCTION public.get_published_site_for_routing(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.get_published_site_for_routing(text) TO anon, authenticated, service_role;
