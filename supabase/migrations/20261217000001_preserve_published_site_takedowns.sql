BEGIN;

-- Keep deleted or renamed takedowns independent of projects and accounts.
-- An administrator can release an archived slug by deleting its reservation.
CREATE TABLE public.archived_site_takedowns (
  slug text PRIMARY KEY
);

ALTER TABLE public.archived_site_takedowns ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.archived_site_takedowns FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, DELETE ON TABLE public.archived_site_takedowns TO service_role;

-- Use the caller's database role, not the owner of a SECURITY DEFINER function.
CREATE OR REPLACE FUNCTION public.guard_published_sites_moderation_columns()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
BEGIN
  IF current_user IN ('postgres', 'supabase_admin', 'service_role') THEN
    RETURN NEW;
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF NEW.is_flagged OR NEW.flag_reason IS NOT NULL
       OR NEW.views_count <> 0 OR NEW.remix_count <> 0
       OR NEW.last_view_counted_at IS NOT NULL THEN
      RAISE EXCEPTION 'Only service_role can initialize moderation flags or site counters.'
        USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END IF;

  IF NEW.is_flagged IS DISTINCT FROM OLD.is_flagged
     OR NEW.flag_reason IS DISTINCT FROM OLD.flag_reason
     OR (OLD.is_flagged AND (NEW.is_published OR NEW.slug IS DISTINCT FROM OLD.slug)) THEN
    RAISE EXCEPTION 'Only service_role can change moderation flags, move or republish flagged sites.'
      USING ERRCODE = '42501';
  END IF;

  IF NEW.views_count IS DISTINCT FROM OLD.views_count
     OR NEW.remix_count IS DISTINCT FROM OLD.remix_count
     OR NEW.last_view_counted_at IS DISTINCT FROM OLD.last_view_counted_at THEN
    RAISE EXCEPTION 'Site counters can only be modified by service_role.'
      USING ERRCODE = '42501';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER trg_guard_published_sites_moderation ON public.published_sites;
CREATE TRIGGER trg_guard_published_sites_moderation
  BEFORE INSERT OR UPDATE ON public.published_sites
  FOR EACH ROW
  EXECUTE FUNCTION public.guard_published_sites_moderation_columns();

CREATE FUNCTION public.enforce_archived_site_takedowns()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.is_flagged THEN
      INSERT INTO public.archived_site_takedowns (slug) VALUES (OLD.slug)
        ON CONFLICT DO NOTHING;
    END IF;
    RETURN NULL;
  END IF;

  IF TG_OP = 'UPDATE' AND OLD.is_flagged AND OLD.slug IS DISTINCT FROM NEW.slug THEN
    INSERT INTO public.archived_site_takedowns (slug) VALUES (OLD.slug)
      ON CONFLICT DO NOTHING;
  END IF;

  IF EXISTS (SELECT 1 FROM public.archived_site_takedowns WHERE slug = NEW.slug) THEN
    RAISE EXCEPTION 'This publication slug is reserved by moderation.'
      USING ERRCODE = '42501';
  END IF;
  RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION public.enforce_archived_site_takedowns() FROM PUBLIC, anon, authenticated;

-- Check after the claimed-slug unique index has resolved any concurrent deletion.
-- The routing RPC also checks the archive independently of publication writes.
CREATE TRIGGER trg_enforce_archived_site_takedowns
  AFTER INSERT OR UPDATE OF slug, is_published, is_flagged OR DELETE ON public.published_sites
  FOR EACH ROW
  EXECUTE FUNCTION public.enforce_archived_site_takedowns();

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
SET search_path = ''
AS $$
  SELECT candidates.slug, candidates.storage_path, candidates.is_published,
         candidates.is_flagged, candidates.remix_enabled
  FROM (
    SELECT t.slug, NULL::text AS storage_path, false AS is_published,
           true AS is_flagged, false AS remix_enabled, NULL::timestamptz AS updated_at,
           true AS archived
    FROM public.archived_site_takedowns t
    WHERE t.slug = lower(trim(target_slug))

    UNION ALL

    SELECT ps.slug,
           CASE WHEN ps.is_flagged THEN NULL ELSE ps.storage_path END,
           ps.is_published AND NOT ps.is_flagged,
           ps.is_flagged,
           ps.remix_enabled AND NOT ps.is_flagged,
           ps.updated_at,
           false
    FROM public.published_sites ps
    WHERE ps.slug = lower(trim(target_slug))
      AND (ps.is_published OR ps.is_flagged)
  ) AS candidates
  ORDER BY candidates.archived DESC, candidates.is_flagged DESC, candidates.updated_at DESC
  LIMIT 1;
$$;

COMMIT;
