-- Update Paid & Ultra plan token quotas for new purchases & renewals:
--   - Paid 15-day pass (pass_15_quota): 25,000,000 (25M)
--   - Paid 30-day pass (pass_30_quota): 50,000,000 (50M)
--   - Ultra 30-day pass (ultra_30_quota): 200,000,000 (200M)
-- Existing active users' current balances are intentionally left untouched.

alter table public.app_settings
    alter column pass_15_quota set default 25000000,
    alter column pass_30_quota set default 50000000,
    alter column ultra_30_quota set default 200000000;

update public.app_settings
set pass_15_quota = 25000000,
    pass_30_quota = 50000000,
    ultra_30_quota = 200000000
where id = 1;

-- Update admin_grant_custom_bundle default bundle size to match Paid 30-day pass (50M) / Ultra (200M)
create or replace function public.admin_grant_custom_bundle(
    p_user_id uuid,
    p_tier text, -- 'paid' | 'ultra' | 'revoke'
    p_days integer default 30,
    p_bundle_units bigint default 50000000,
    p_note text default 'Admin manual bundle grant'
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
    v_now timestamptz := now();
    v_row public.user_credits%rowtype;
    v_days integer := greatest(1, coalesce(p_days, 30));
    v_default_units bigint := case when lower(trim(p_tier)) = 'ultra' then 200000000 else 50000000 end;
    v_units bigint := greatest(0, coalesce(p_bundle_units, v_default_units));
    v_new_until timestamptz;
    v_stacked_remaining bigint;
    v_stacked_total bigint;
begin
    perform public.sync_user_daily_credits(p_user_id);

    select * into v_row from public.user_credits where user_id = p_user_id for update;

    if lower(trim(p_tier)) = 'revoke' then
        update public.user_credits
        set plan = 'free',
            paid_until = null,
            ultra_until = null,
            pass_quota_remaining = 0,
            pass_quota_total = 0,
            updated_at = v_now
        where user_id = p_user_id;

        insert into public.credit_ledger (
            user_id, kind, daily_delta, wallet_delta, coin_delta, unit_delta, reference, note
        )
        values (
            p_user_id, 'admin_pass', 0, 0, 0, 0, 'mobile-admin:revoke',
            coalesce(nullif(trim(p_note), ''), 'Pass revoked by admin')
        );

        return public.sync_user_daily_credits(p_user_id);
    end if;

    v_new_until := greatest(coalesce(v_row.paid_until, v_now), v_now) + make_interval(days => v_days);
    v_stacked_remaining := coalesce(v_row.pass_quota_remaining, 0) + v_units;
    v_stacked_total := coalesce(v_row.pass_quota_total, 0) + v_units;

    if lower(trim(p_tier)) = 'ultra' then
        v_new_until := greatest(coalesce(v_row.ultra_until, v_row.paid_until, v_now), v_now) + make_interval(days => v_days);
        update public.user_credits
        set plan = 'ultra',
            has_paid = true,
            paid_until = v_new_until,
            ultra_until = v_new_until,
            pass_quota_remaining = v_stacked_remaining,
            pass_quota_total = v_stacked_total,
            updated_at = v_now
        where user_id = p_user_id;
    else
        update public.user_credits
        set plan = case when ultra_until is not null and ultra_until > v_now then 'ultra' else 'paid' end,
            has_paid = true,
            paid_until = v_new_until,
            pass_quota_remaining = v_stacked_remaining,
            pass_quota_total = v_stacked_total,
            updated_at = v_now
        where user_id = p_user_id;
    end if;

    insert into public.credit_ledger (
        user_id, kind, daily_delta, wallet_delta, coin_delta, unit_delta, reference, note
    )
    values (
        p_user_id, 'admin_pass', 0, 0, 0, v_units, 'mobile-admin:bundle',
        coalesce(nullif(trim(p_note), ''), format('Admin granted %s (%s days)', p_tier, v_days))
    );

    return public.sync_user_daily_credits(p_user_id);
end;
$$;

revoke all on function public.admin_grant_custom_bundle(uuid, text, integer, bigint, text) from public, anon, authenticated;
grant execute on function public.admin_grant_custom_bundle(uuid, text, integer, bigint, text) to service_role;

