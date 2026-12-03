-- ============================================================================
-- Strict Paid-Only Model Gate
--
-- Previously `check_turn_quota` allowed `paid_only` models whenever
-- `v_row.has_paid and v_row.quota_wallet > 0`. Because `has_paid` is a sticky
-- historical flag (preserved on pass expiration or when approved payments
-- exist) and `quota_wallet` holds the 1M free starter quota, Free-plan
-- accounts with `has_paid = true` could bypass `paid_only` gating.
--
-- Fix: `paid_only` models strictly require an active Paid or Ultra pass
-- (`v_is_paid = true`).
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

    -- 2. Model gating: paid_only models strictly require an active Paid or Ultra pass.
    if coalesce(p_paid_only, false) and not v_is_paid then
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
