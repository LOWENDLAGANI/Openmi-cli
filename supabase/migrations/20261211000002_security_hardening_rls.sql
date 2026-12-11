-- Security hardening migration (2026-12-11):
-- Prevent authenticated site owners from bypassing admin moderation takedowns
-- or tampering with view/remix counters via direct PostgREST UPDATE calls
-- permitted by published_sites_owner_all.

CREATE OR REPLACE FUNCTION public.guard_published_sites_moderation_columns()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  jwt_role text := coalesce(current_setting('request.jwt.claim.role', true), '');
BEGIN
  -- Edge Functions and Admin Panel using service_role (or direct SQL migrations) bypass this guard.
  IF jwt_role = 'service_role' OR current_user IN ('postgres', 'supabase_admin', 'service_role') THEN
    RETURN NEW;
  END IF;

  IF NEW.is_flagged IS DISTINCT FROM OLD.is_flagged
     OR NEW.flag_reason IS DISTINCT FROM OLD.flag_reason THEN
    RAISE EXCEPTION 'Moderation flags on published_sites can only be modified by service_role.'
      USING ERRCODE = '42501';
  END IF;

  IF OLD.is_flagged = true AND NEW.is_published = true THEN
    RAISE EXCEPTION 'Flagged sites cannot be re-published by the owner.'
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

DROP TRIGGER IF EXISTS trg_guard_published_sites_moderation ON public.published_sites;
CREATE TRIGGER trg_guard_published_sites_moderation
  BEFORE UPDATE ON public.published_sites
  FOR EACH ROW
  EXECUTE FUNCTION public.guard_published_sites_moderation_columns();
