-- Builder security & functional fixes:
-- 1. OAuth state nonce tracking on user_supabase_connections
-- 2. Enforce remix_enabled by revoking anonymous direct SELECT on published_sites
-- 3. Release unpublished slugs via partial unique index (only active or flagged sites hold slugs)
-- 4. Minimal SECURITY DEFINER routing RPC + anonymous/auth view counter grant

ALTER TABLE public.user_supabase_connections
  ADD COLUMN IF NOT EXISTS oauth_state_nonce text,
  ADD COLUMN IF NOT EXISTS oauth_state_expires_at timestamptz;

DROP POLICY IF EXISTS "published_sites_public_read" ON public.published_sites;
REVOKE SELECT ON TABLE public.published_sites FROM anon;

ALTER TABLE public.published_sites
  DROP CONSTRAINT IF EXISTS published_sites_slug_key;

CREATE UNIQUE INDEX IF NOT EXISTS idx_published_sites_slug_claimed
  ON public.published_sites (slug)
  WHERE is_published = true OR is_flagged = true;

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
  SELECT ps.slug, ps.storage_path, ps.is_published, ps.is_flagged, ps.remix_enabled
  FROM public.published_sites ps
  WHERE ps.slug = lower(trim(target_slug))
    AND (ps.is_published = true OR ps.is_flagged = true)
  ORDER BY ps.is_flagged DESC, ps.updated_at DESC
  LIMIT 1;
$$;

REVOKE ALL ON FUNCTION public.get_published_site_for_routing(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.get_published_site_for_routing(text) TO anon, authenticated, service_role;

GRANT EXECUTE ON FUNCTION public.increment_site_views(text) TO anon, authenticated, service_role;
