-- Add clean `sync_user_quota` alias for `sync_user_daily_credits`.
-- Keeps `sync_user_daily_credits` intact for backward compatibility during rolling deploys.

create or replace function public.sync_user_quota(p_user_id uuid)
returns jsonb
language sql
security definer
set search_path = public
as $$
  select public.sync_user_daily_credits(p_user_id);
$$;

revoke all on function public.sync_user_quota(uuid) from public;
grant execute on function public.sync_user_quota(uuid) to service_role;
