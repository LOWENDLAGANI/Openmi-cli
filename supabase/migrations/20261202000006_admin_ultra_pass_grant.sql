-- Support granting Ultra passes directly from the Admin Panel via admin_set_pass.
-- Adds an optional `p_tier text default 'paid'` parameter ('paid' | 'ultra').

drop function if exists public.admin_set_pass(uuid, integer, text, text, timestamptz);

create or replace function public.admin_set_pass(
    p_user_id uuid,
    p_days integer default 0,
    p_note text default null,
    p_actor text default 'admin',
    p_paid_until timestamptz default null,
    p_tier text default 'paid'
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
    v_now timestamptz := now();
    v_today date := (v_now at time zone 'utc')::date;
    v_free_daily integer := 6;
    v_paid_daily integer := 15;
    v_pass_15_quota bigint := 2500000;
    v_pass_30_quota bigint := 5000000;
    v_ultra_30_quota bigint := 15000000;
    v_row public.user_credits%rowtype;
    v_new_paid_until timestamptz;
    v_new_ultra_until timestamptz;
    v_new_balance integer;
    v_is_grant boolean;
    v_is_ultra_grant boolean;
    v_is_active_pass boolean;
    v_current_remaining bigint := 0;
    v_grant_units bigint := 0;
begin
    select
        coalesce(free_daily_credits, 6),
        coalesce(paid_daily_credits, 15),
        coalesce(pass_15_quota, 2500000),
        coalesce(pass_30_quota, 5000000),
        coalesce(ultra_30_quota, 15000000)
    into v_free_daily, v_paid_daily, v_pass_15_quota, v_pass_30_quota, v_ultra_30_quota
    from public.app_settings where id = 1;

    insert into public.user_credits (user_id, plan, balance, wallet_credit, last_reset_date, updated_at)
    values (p_user_id, 'free', v_free_daily, 0, v_today, v_now)
    on conflict (user_id) do nothing;

    select * into v_row
    from public.user_credits
    where user_id = p_user_id
    for update;

    v_is_grant := (p_paid_until is not null) or (coalesce(p_days, 0) > 0);
    v_is_ultra_grant := lower(trim(coalesce(p_tier, 'paid'))) = 'ultra';
    v_is_active_pass := (v_row.ultra_until is not null and v_row.ultra_until > v_now)
        or (v_row.paid_until is not null and v_row.paid_until > v_now);
    v_current_remaining := case when v_is_active_pass then greatest(0, v_row.pass_quota_remaining) else 0 end;

    if v_is_grant then
        if v_is_ultra_grant then
            if p_paid_until is not null then
                if p_paid_until <= v_now then
                    raise exception 'p_paid_until must be in the future';
                end if;
                v_new_ultra_until := p_paid_until;
            else
                v_new_ultra_until := greatest(coalesce(v_row.ultra_until, v_now), v_now) + make_interval(days => p_days);
            end if;
            v_new_paid_until := greatest(coalesce(v_row.paid_until, v_new_ultra_until), v_new_ultra_until);
            v_grant_units := v_ultra_30_quota;
            v_new_balance := greatest(v_row.balance, v_paid_daily * 10);

            update public.user_credits
            set plan = 'ultra',
                paid_until = v_new_paid_until,
                ultra_until = v_new_ultra_until,
                has_paid = true,
                balance = v_new_balance,
                pass_quota_remaining = v_current_remaining + v_grant_units,
                pass_quota_total = v_current_remaining + v_grant_units,
                last_reset_date = v_today,
                updated_at = v_now
            where user_id = p_user_id;
        else
            if p_paid_until is not null then
                if p_paid_until <= v_now then
                    raise exception 'p_paid_until must be in the future';
                end if;
                v_new_paid_until := p_paid_until;
                v_grant_units := case when (p_paid_until - v_now) <= interval '16 days' then v_pass_15_quota else v_pass_30_quota end;
            else
                v_new_paid_until := greatest(coalesce(v_row.paid_until, v_now), v_now) + make_interval(days => p_days);
                v_grant_units := case when p_days <= 15 then v_pass_15_quota else v_pass_30_quota end;
            end if;
            v_new_balance := greatest(v_row.balance, v_paid_daily);

            update public.user_credits
            set plan = case when v_row.ultra_until is not null and v_row.ultra_until > v_now then 'ultra' else 'paid' end,
                paid_until = v_new_paid_until,
                has_paid = true,
                balance = v_new_balance,
                pass_quota_remaining = v_current_remaining + v_grant_units,
                pass_quota_total = v_current_remaining + v_grant_units,
                last_reset_date = v_today,
                updated_at = v_now
            where user_id = p_user_id;
        end if;
    else
        update public.user_credits
        set plan = 'free',
            paid_until = null,
            ultra_until = null,
            has_paid = false,
            balance = least(v_row.balance, v_free_daily),
            pass_quota_remaining = 0,
            pass_quota_total = 0,
            last_reset_date = v_today,
            updated_at = v_now
        where user_id = p_user_id;
    end if;

    perform public.sync_user_daily_credits(p_user_id);

    select * into v_row
    from public.user_credits
    where user_id = p_user_id;

    insert into public.credit_ledger (
        user_id, kind, daily_delta, wallet_delta, coin_delta, unit_delta, reference, note
    )
    values (
        p_user_id,
        'admin_pass',
        0,
        0,
        0,
        v_grant_units,
        'admin:' || coalesce(nullif(trim(p_actor), ''), 'admin'),
        left(trim(coalesce(
            nullif(trim(p_note), ''),
            case
                when v_is_grant and v_is_ultra_grant and p_paid_until is not null then format('Granted Ultra pass until %s (+%s units)', to_char(p_paid_until at time zone 'utc', 'YYYY-MM-DD HH24:MI UTC'), v_grant_units)
                when v_is_grant and v_is_ultra_grant then format('Granted +%s Ultra pass days (+%s units)', p_days, v_grant_units)
                when p_paid_until is not null then format('Granted paid pass until %s (+%s units)', to_char(p_paid_until at time zone 'utc', 'YYYY-MM-DD HH24:MI UTC'), v_grant_units)
                when coalesce(p_days, 0) > 0 then format('Granted +%s pass days (+%s units)', p_days, v_grant_units)
                else 'Revoked pass'
            end
        )), 500)
    );

    return to_jsonb(v_row);
end;
$$;

revoke all on function public.admin_set_pass(uuid, integer, text, text, timestamptz, text) from public;
grant execute on function public.admin_set_pass(uuid, integer, text, text, timestamptz, text) to service_role;
