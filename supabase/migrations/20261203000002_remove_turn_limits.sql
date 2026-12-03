-- Remove per-prompt turn/step limits completely.
--
-- 1. Update `sync_user_daily_credits` and `check_turn_quota` to stop reading
--    `free_max_steps` / `paid_max_steps` and omit `max_steps` from their JSON responses.
-- 2. Drop `free_max_steps` and `paid_max_steps` from `public.app_settings`.

-- ============================================================================
-- 1. sync_user_daily_credits: remove max_steps calculation & output field
-- ============================================================================
create or replace function public.sync_user_daily_credits(p_user_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
    v_now timestamptz := now();
    v_today date := (v_now at time zone 'utc')::date;
    v_next_reset timestamptz := ((v_today + 1)::timestamp at time zone 'utc');
    v_free_daily integer := 6;
    v_paid_daily integer := 15;
    v_free_starter_quota bigint := 1000000;
    v_pass_15_quota bigint := 2500000;
    v_pass_30_quota bigint := 5000000;
    v_ultra_30_quota bigint := 15000000;
    v_coin_quota_units bigint := 250000;
    v_ultra_30_coin_cost integer := 89;
    v_payment_link text := 'https://sociabuzz.com/minetallestmc/tribe';
    v_topup_paused boolean := false;
    v_row public.user_credits%rowtype;
    v_is_ultra boolean := false;
    v_is_paid boolean := false;
    v_effective_plan text := 'free';
    v_daily_limit integer := 6;
    v_daily_token_limit bigint := 0;
    v_legacy_quota_used bigint := 0;
    v_legacy_quota_limit bigint := 0;
    v_payg_mode boolean := true;
begin
    select
        coalesce(free_daily_credits, 6),
        coalesce(paid_daily_credits, 15),
        coalesce(free_starter_quota, 1000000),
        coalesce(pass_15_quota, 2500000),
        coalesce(pass_30_quota, 5000000),
        coalesce(ultra_30_quota, 15000000),
        coalesce(coin_quota_units, 250000),
        coalesce(ultra_30_coin_cost, 89),
        coalesce(nullif(trim(payment_link), ''), 'https://sociabuzz.com/minetallestmc/tribe'),
        coalesce(topup_paused, false)
    into
        v_free_daily,
        v_paid_daily,
        v_free_starter_quota,
        v_pass_15_quota,
        v_pass_30_quota,
        v_ultra_30_quota,
        v_coin_quota_units,
        v_ultra_30_coin_cost,
        v_payment_link,
        v_topup_paused
    from public.app_settings
    where id = 1;

    insert into public.user_credits (
        user_id, plan, balance, wallet_credit, daily_tokens_used, daily_quota_used,
        quota_wallet, starter_quota_granted, last_reset_date, updated_at
    )
    values (p_user_id, 'free', v_free_daily, 0, 0, 0, 0, false, v_today, v_now)
    on conflict (user_id) do nothing;

    select * into v_row
    from public.user_credits
    where user_id = p_user_id
    for update;

    -- One-time welcome starter grant into quota_wallet for new sign-ups.
    if not v_row.starter_quota_granted then
        v_row.quota_wallet := v_row.quota_wallet + v_free_starter_quota;
        v_row.starter_quota_granted := true;
        if v_free_starter_quota > 0 then
            insert into public.credit_ledger (
                user_id, kind, daily_delta, wallet_delta, coin_delta, unit_delta, reference, note
            )
            values (
                p_user_id,
                'starter_bonus',
                0,
                0,
                0,
                v_free_starter_quota,
                'starter:signup',
                format('One-time %s welcome starter units', v_free_starter_quota)
            );
        end if;
    end if;

    v_is_ultra := (v_row.ultra_until is not null and v_row.ultra_until > v_now);
    v_is_paid := v_is_ultra or (v_row.paid_until is not null and v_row.paid_until > v_now);
    v_effective_plan := case when v_is_ultra then 'ultra' when v_is_paid then 'paid' else 'free' end;
    v_daily_limit := case when v_is_ultra then v_paid_daily * 10 when v_is_paid then v_paid_daily else v_free_daily end;
    v_daily_token_limit := case when v_is_ultra then v_ultra_30_quota when v_is_paid then v_pass_30_quota else 0 end;

    -- Keep raw daily telemetry counters tidy on UTC day rollover (no free quota reset).
    if v_row.last_reset_date < v_today then
        v_row.balance := v_daily_limit;
        v_row.daily_tokens_used := 0;
        v_row.daily_quota_used := 0;
        v_row.last_reset_date := v_today;
    end if;

    -- Expire unused pass bundle units when the pass window has ended.
    if not v_is_paid and (v_row.pass_quota_remaining > 0 or v_row.pass_quota_total > 0) then
        v_row.pass_quota_remaining := 0;
        v_row.pass_quota_total := 0;
    end if;

    if v_row.pass_expires_at is not null and v_row.pass_expires_at <= v_now then
        v_row.active_model := null;
        v_row.pass_started_at := null;
        v_row.pass_expires_at := null;
        v_row.pass_daily_spent := 0;
        v_row.pass_wallet_spent := 0;
        v_row.pass_session_id := null;
    end if;

    update public.user_credits
    set plan = v_effective_plan,
        balance = v_row.balance,
        daily_tokens_used = v_row.daily_tokens_used,
        daily_quota_used = v_row.daily_quota_used,
        pass_quota_remaining = v_row.pass_quota_remaining,
        pass_quota_total = v_row.pass_quota_total,
        quota_wallet = v_row.quota_wallet,
        starter_quota_granted = v_row.starter_quota_granted,
        last_reset_date = v_row.last_reset_date,
        active_model = v_row.active_model,
        pass_started_at = v_row.pass_started_at,
        pass_expires_at = v_row.pass_expires_at,
        pass_daily_spent = v_row.pass_daily_spent,
        pass_wallet_spent = v_row.pass_wallet_spent,
        pass_session_id = v_row.pass_session_id,
        updated_at = v_now
    where user_id = p_user_id;

    -- Populate legacy daily_quota_* fields for backwards compatibility with older CLI binaries.
    if v_is_paid then
        v_legacy_quota_limit := greatest(v_row.pass_quota_total, v_row.pass_quota_remaining);
        v_legacy_quota_used := greatest(0, v_legacy_quota_limit - v_row.pass_quota_remaining);
        v_payg_mode := (v_row.pass_quota_remaining <= 0);
    else
        v_legacy_quota_limit := 0;
        v_legacy_quota_used := 0;
        v_payg_mode := true;
    end if;

    return jsonb_build_object(
        'plan', v_effective_plan,
        'is_ultra', v_is_ultra,
        'is_paid', v_is_paid,
        'has_paid', v_row.has_paid,
        'ultra_until', v_row.ultra_until,
        'paid_until', v_row.paid_until,
        'balance', v_row.balance,
        'wallet_credit', v_row.wallet_credit,
        'daily_limit', v_daily_limit,
        'daily_tokens_used', v_row.daily_tokens_used,
        'daily_token_limit', v_daily_token_limit,
        'total_tokens_used', v_row.total_tokens_used,
        'daily_quota_used', v_legacy_quota_used,
        'daily_quota_limit', v_legacy_quota_limit,
        'free_daily_quota_used', 0,
        'free_daily_quota_limit', 0,
        'free_starter_quota', v_free_starter_quota,
        'starter_quota_granted', v_row.starter_quota_granted,
        'pass_quota_remaining', v_row.pass_quota_remaining,
        'pass_quota_total', v_row.pass_quota_total,
        'quota_wallet', v_row.quota_wallet,
        'debt_units', v_row.debt_units,
        'payg_mode', v_payg_mode,
        'coin_quota_units', v_coin_quota_units,
        'pass_15_quota', v_pass_15_quota,
        'pass_30_quota', v_pass_30_quota,
        'ultra_30_quota', v_ultra_30_quota,
        'ultra_30_coin_cost', v_ultra_30_coin_cost,
        'next_reset_at', v_next_reset,
        'payment_link', v_payment_link,
        'topup_paused', v_topup_paused
    );
end;
$$;

revoke all on function public.sync_user_daily_credits(uuid) from public;
grant execute on function public.sync_user_daily_credits(uuid) to service_role;

-- ============================================================================
-- 2. check_turn_quota: remove max_steps calculation & output field
-- ============================================================================
create or replace function public.check_turn_quota(
    p_user_id uuid,
    p_paid_only boolean default false,
    p_allow_wallet boolean default true
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
    v_now timestamptz := now();
    v_today date := (v_now at time zone 'utc')::date;
    v_next_reset timestamptz := ((v_today + 1)::timestamp at time zone 'utc');
    v_free_daily integer := 6;
    v_paid_daily integer := 15;
    v_free_starter_quota bigint := 1000000;
    v_coin_quota_units bigint := 250000;
    v_payment_link text := 'https://sociabuzz.com/minetallestmc/tribe';
    v_row public.user_credits%rowtype;
    v_is_ultra boolean;
    v_is_paid boolean;
    v_plan text;
    v_daily_limit integer;
    v_daily_token_limit bigint;
    v_legacy_quota_used bigint;
    v_legacy_quota_limit bigint;
    v_payg_mode boolean := true;
    v_dirty boolean := false;
begin
    select
        coalesce(free_daily_credits, 6),
        coalesce(paid_daily_credits, 15),
        coalesce(free_starter_quota, 1000000),
        coalesce(coin_quota_units, 250000),
        coalesce(nullif(trim(payment_link), ''), 'https://sociabuzz.com/minetallestmc/tribe')
    into
        v_free_daily,
        v_paid_daily,
        v_free_starter_quota,
        v_coin_quota_units,
        v_payment_link
    from public.app_settings
    where id = 1;

    insert into public.user_credits (
        user_id, plan, balance, wallet_credit, daily_tokens_used, daily_quota_used,
        quota_wallet, starter_quota_granted, last_reset_date, updated_at
    )
    values (p_user_id, 'free', v_free_daily, 0, 0, 0, 0, false, v_today, v_now)
    on conflict (user_id) do nothing;

    select * into v_row
    from public.user_credits
    where user_id = p_user_id
    for update;

    if not v_row.starter_quota_granted then
        v_row.quota_wallet := v_row.quota_wallet + v_free_starter_quota;
        v_row.starter_quota_granted := true;
        v_dirty := true;
        if v_free_starter_quota > 0 then
            insert into public.credit_ledger (
                user_id, kind, daily_delta, wallet_delta, coin_delta, unit_delta, reference, note
            )
            values (
                p_user_id,
                'starter_bonus',
                0,
                0,
                0,
                v_free_starter_quota,
                'starter:signup',
                format('One-time %s welcome starter units', v_free_starter_quota)
            );
        end if;
    end if;

    v_is_ultra := (v_row.ultra_until is not null and v_row.ultra_until > v_now);
    v_is_paid := v_is_ultra or (v_row.paid_until is not null and v_row.paid_until > v_now);
    v_plan := case when v_is_ultra then 'ultra' when v_is_paid then 'paid' else 'free' end;
    v_daily_limit := case when v_is_ultra then v_paid_daily * 10 when v_is_paid then v_paid_daily else v_free_daily end;
    v_daily_token_limit := case when v_is_ultra then 15000000 when v_is_paid then 5000000 else 0 end;

    if v_row.last_reset_date < v_today then
        v_row.balance := v_daily_limit;
        v_row.daily_tokens_used := 0;
        v_row.daily_quota_used := 0;
        v_row.last_reset_date := v_today;
        v_dirty := true;
    end if;

    if not v_is_paid and (v_row.pass_quota_remaining > 0 or v_row.pass_quota_total > 0) then
        v_row.pass_quota_remaining := 0;
        v_row.pass_quota_total := 0;
        v_dirty := true;
    end if;

    if v_dirty then
        update public.user_credits
        set plan = v_plan,
            balance = v_row.balance,
            daily_tokens_used = v_row.daily_tokens_used,
            daily_quota_used = v_row.daily_quota_used,
            pass_quota_remaining = v_row.pass_quota_remaining,
            pass_quota_total = v_row.pass_quota_total,
            quota_wallet = v_row.quota_wallet,
            starter_quota_granted = v_row.starter_quota_granted,
            last_reset_date = v_row.last_reset_date,
            updated_at = v_now
        where user_id = p_user_id;
    end if;

    if v_is_paid then
        v_legacy_quota_limit := greatest(v_row.pass_quota_total, v_row.pass_quota_remaining);
        v_legacy_quota_used := greatest(0, v_legacy_quota_limit - v_row.pass_quota_remaining);
    else
        v_legacy_quota_limit := 0;
        v_legacy_quota_used := 0;
    end if;

    -- 1. Block turns while overshoot debt is unpaid.
    if v_row.debt_units > 0 then
        return jsonb_build_object(
            'status', 'debt_owed',
            'plan', v_plan,
            'is_ultra', v_is_ultra,
            'is_paid', v_is_paid,
            'has_paid', v_row.has_paid,
            'balance', v_row.balance,
            'wallet_credit', v_row.wallet_credit,
            'daily_limit', v_daily_limit,
            'daily_tokens_used', v_row.daily_tokens_used,
            'daily_token_limit', v_daily_token_limit,
            'daily_quota_used', v_legacy_quota_used,
            'daily_quota_limit', v_legacy_quota_limit,
            'pass_quota_remaining', v_row.pass_quota_remaining,
            'pass_quota_total', v_row.pass_quota_total,
            'quota_wallet', v_row.quota_wallet,
            'debt_units', v_row.debt_units,
            'coin_quota_units', v_coin_quota_units,
            'payg_mode', true,
            'next_reset_at', v_next_reset,
            'payment_link', v_payment_link
        );
    end if;

    -- 2. Model gating: paid_only models require an active pass OR a paid PAYG balance.
    --    Unpaid users (has_paid = false) with the 1M starter grant can only use free models.
    if coalesce(p_paid_only, false) and not v_is_paid and not (v_row.has_paid and v_row.quota_wallet > 0) then
        return jsonb_build_object(
            'status', 'plan_required',
            'plan', v_plan,
            'is_ultra', v_is_ultra,
            'is_paid', v_is_paid,
            'has_paid', v_row.has_paid,
            'balance', v_row.balance,
            'wallet_credit', v_row.wallet_credit,
            'daily_limit', v_daily_limit,
            'daily_tokens_used', v_row.daily_tokens_used,
            'daily_token_limit', v_daily_token_limit,
            'daily_quota_used', v_legacy_quota_used,
            'daily_quota_limit', v_legacy_quota_limit,
            'pass_quota_remaining', v_row.pass_quota_remaining,
            'pass_quota_total', v_row.pass_quota_total,
            'quota_wallet', v_row.quota_wallet,
            'debt_units', v_row.debt_units,
            'coin_quota_units', v_coin_quota_units,
            'payg_mode', true,
            'next_reset_at', v_next_reset,
            'payment_link', v_payment_link
        );
    end if;

    -- 3. Quota gating: active pass draws from pass bundle -> wallet; free/PAYG draws from wallet.
    if v_is_paid then
        v_payg_mode := (v_row.pass_quota_remaining <= 0);
        if v_row.pass_quota_remaining <= 0 and v_row.quota_wallet <= 0 then
            return jsonb_build_object(
                'status', 'quota_exhausted',
                'plan', v_plan,
                'is_ultra', v_is_ultra,
                'is_paid', v_is_paid,
                'has_paid', v_row.has_paid,
                'balance', v_row.balance,
                'wallet_credit', v_row.wallet_credit,
                'daily_limit', v_daily_limit,
                'daily_tokens_used', v_row.daily_tokens_used,
                'daily_token_limit', v_daily_token_limit,
                'daily_quota_used', v_legacy_quota_used,
                'daily_quota_limit', v_legacy_quota_limit,
                'pass_quota_remaining', v_row.pass_quota_remaining,
                'pass_quota_total', v_row.pass_quota_total,
                'quota_wallet', v_row.quota_wallet,
                'debt_units', v_row.debt_units,
                'coin_quota_units', v_coin_quota_units,
                'payg_mode', true,
                'next_reset_at', v_next_reset,
                'payment_link', v_payment_link
            );
        end if;
    else
        v_payg_mode := true;
        if v_row.quota_wallet <= 0 then
            return jsonb_build_object(
                'status', 'quota_exhausted',
                'plan', v_plan,
                'is_ultra', v_is_ultra,
                'is_paid', v_is_paid,
                'has_paid', v_row.has_paid,
                'balance', v_row.balance,
                'wallet_credit', v_row.wallet_credit,
                'daily_limit', v_daily_limit,
                'daily_tokens_used', v_row.daily_tokens_used,
                'daily_token_limit', v_daily_token_limit,
                'daily_quota_used', v_legacy_quota_used,
                'daily_quota_limit', v_legacy_quota_limit,
                'pass_quota_remaining', 0,
                'pass_quota_total', 0,
                'quota_wallet', v_row.quota_wallet,
                'debt_units', v_row.debt_units,
                'coin_quota_units', v_coin_quota_units,
                'payg_mode', true,
                'next_reset_at', v_next_reset,
                'payment_link', v_payment_link
            );
        end if;
    end if;

    return jsonb_build_object(
        'status', 'ok',
        'plan', v_plan,
        'is_ultra', v_is_ultra,
        'is_paid', v_is_paid,
        'has_paid', v_row.has_paid,
        'balance', v_row.balance,
        'wallet_credit', v_row.wallet_credit,
        'daily_limit', v_daily_limit,
        'daily_tokens_used', v_row.daily_tokens_used,
        'daily_token_limit', v_daily_token_limit,
        'daily_quota_used', v_legacy_quota_used,
        'daily_quota_limit', v_legacy_quota_limit,
        'pass_quota_remaining', v_row.pass_quota_remaining,
        'pass_quota_total', v_row.pass_quota_total,
        'quota_wallet', v_row.quota_wallet,
        'debt_units', v_row.debt_units,
        'coin_quota_units', v_coin_quota_units,
        'payg_mode', v_payg_mode,
        'next_reset_at', v_next_reset,
        'payment_link', v_payment_link
    );
end;
$$;

revoke all on function public.check_turn_quota(uuid, boolean, boolean) from public;
grant execute on function public.check_turn_quota(uuid, boolean, boolean) to service_role;

-- ============================================================================
-- 3. Drop free_max_steps and paid_max_steps columns from app_settings
-- ============================================================================
alter table public.app_settings
    drop column if exists free_max_steps,
    drop column if exists paid_max_steps;
