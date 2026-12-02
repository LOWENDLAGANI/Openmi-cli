-- Update daily token quota limits:
--   Free:  1,000,000 tokens/day (1M)
--   Paid:  5,000,000 tokens/day (5M)
--   Ultra: 10,000,000 tokens/day (10M, configurable via app_settings.ultra_daily_quota)
-- Also adds Ultra tier support to check_turn_quota and record_token_usage.

-- 1. Update app_settings defaults and add ultra_daily_quota column.
alter table public.app_settings
    alter column free_daily_quota set default 1000000,
    alter column paid_daily_quota set default 5000000,
    add column if not exists ultra_daily_quota bigint not null default 10000000 check (ultra_daily_quota >= 0);

update public.app_settings
set free_daily_quota = 1000000,
    paid_daily_quota = 5000000,
    ultra_daily_quota = 10000000,
    updated_at = now()
where id = 1;

-- 2. Update sync_user_daily_credits to use free/paid/ultra daily quota limits.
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
    v_free_daily_tokens bigint := 100000;
    v_paid_daily_tokens bigint := 400000;
    v_free_daily_quota bigint := 1000000;
    v_paid_daily_quota bigint := 5000000;
    v_ultra_daily_quota bigint := 10000000;
    v_coin_quota_units bigint := 500000;
    v_free_max_steps integer := 40;
    v_paid_max_steps integer := 70;
    v_payment_link text := 'https://sociabuzz.com/minetallestmc/tribe';
    v_topup_paused boolean := false;
    v_row public.user_credits%rowtype;
    v_is_ultra boolean := false;
    v_is_paid boolean := false;
    v_effective_plan text := 'free';
    v_daily_limit integer := 6;
    v_daily_token_limit bigint := 100000;
    v_daily_quota_limit bigint := 1000000;
    v_max_steps integer := 40;
begin
    select
        coalesce(free_daily_credits, 6),
        coalesce(paid_daily_credits, 15),
        coalesce(free_daily_token_limit, 100000),
        coalesce(paid_daily_token_limit, 400000),
        coalesce(free_daily_quota, 1000000),
        coalesce(paid_daily_quota, 5000000),
        coalesce(ultra_daily_quota, 10000000),
        coalesce(coin_quota_units, 500000),
        coalesce(free_max_steps, 40),
        coalesce(paid_max_steps, 70),
        coalesce(payment_link, 'https://sociabuzz.com/minetallestmc/tribe'),
        coalesce(topup_paused, false)
    into
        v_free_daily,
        v_paid_daily,
        v_free_daily_tokens,
        v_paid_daily_tokens,
        v_free_daily_quota,
        v_paid_daily_quota,
        v_ultra_daily_quota,
        v_coin_quota_units,
        v_free_max_steps,
        v_paid_max_steps,
        v_payment_link,
        v_topup_paused
    from public.app_settings
    where id = 1;

    insert into public.user_credits (user_id, plan, balance, wallet_credit, daily_tokens_used, daily_quota_used, last_reset_date, updated_at)
    values (p_user_id, 'free', v_free_daily, 0, 0, 0, v_today, v_now)
    on conflict (user_id) do nothing;

    select * into v_row
    from public.user_credits
    where user_id = p_user_id
    for update;

    v_is_ultra := (v_row.ultra_until is not null and v_row.ultra_until > v_now);
    v_is_paid := v_is_ultra or (v_row.paid_until is not null and v_row.paid_until > v_now);
    v_effective_plan := case when v_is_ultra then 'ultra' when v_is_paid then 'paid' else 'free' end;
    v_daily_limit := case when v_is_ultra then v_paid_daily * 10 when v_is_paid then v_paid_daily else v_free_daily end;
    v_daily_token_limit := case when v_is_ultra then v_paid_daily_tokens * 10 when v_is_paid then v_paid_daily_tokens else v_free_daily_tokens end;
    v_daily_quota_limit := case when v_is_ultra then v_ultra_daily_quota when v_is_paid then v_paid_daily_quota else v_free_daily_quota end;
    v_max_steps := case when v_is_ultra then v_paid_max_steps * 10 when v_is_paid then v_paid_max_steps else v_free_max_steps end;

    if v_row.last_reset_date < v_today then
        v_row.balance := v_daily_limit;
        v_row.daily_tokens_used := 0;
        v_row.daily_quota_used := 0;
        v_row.last_reset_date := v_today;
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
        last_reset_date = v_row.last_reset_date,
        active_model = v_row.active_model,
        pass_started_at = v_row.pass_started_at,
        pass_expires_at = v_row.pass_expires_at,
        pass_daily_spent = v_row.pass_daily_spent,
        pass_wallet_spent = v_row.pass_wallet_spent,
        pass_session_id = v_row.pass_session_id,
        updated_at = v_now
    where user_id = p_user_id;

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
        'daily_quota_used', v_row.daily_quota_used,
        'daily_quota_limit', v_daily_quota_limit,
        'quota_wallet', v_row.quota_wallet,
        'coin_quota_units', v_coin_quota_units,
        'max_steps', v_max_steps,
        'next_reset_at', v_next_reset,
        'payment_link', v_payment_link,
        'topup_paused', v_topup_paused
    );
end;
$$;

-- 3. Update check_turn_quota to use updated defaults and recognize Ultra tier.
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
    v_free_daily_tokens bigint := 100000;
    v_paid_daily_tokens bigint := 400000;
    v_free_daily_quota bigint := 1000000;
    v_paid_daily_quota bigint := 5000000;
    v_ultra_daily_quota bigint := 10000000;
    v_free_max_steps integer := 40;
    v_paid_max_steps integer := 70;
    v_payment_link text := 'https://sociabuzz.com/minetallestmc/tribe';
    v_row public.user_credits%rowtype;
    v_is_ultra boolean;
    v_is_paid boolean;
    v_plan text;
    v_daily_limit integer;
    v_daily_token_limit bigint;
    v_daily_quota_limit bigint;
    v_max_steps integer;
begin
    select
        coalesce(free_daily_credits, 6),
        coalesce(paid_daily_credits, 15),
        coalesce(free_daily_token_limit, 100000),
        coalesce(paid_daily_token_limit, 400000),
        coalesce(free_daily_quota, 1000000),
        coalesce(paid_daily_quota, 5000000),
        coalesce(ultra_daily_quota, 10000000),
        coalesce(free_max_steps, 40),
        coalesce(paid_max_steps, 70),
        coalesce(nullif(trim(payment_link), ''), 'https://sociabuzz.com/minetallestmc/tribe')
    into
        v_free_daily,
        v_paid_daily,
        v_free_daily_tokens,
        v_paid_daily_tokens,
        v_free_daily_quota,
        v_paid_daily_quota,
        v_ultra_daily_quota,
        v_free_max_steps,
        v_paid_max_steps,
        v_payment_link
    from public.app_settings
    where id = 1;

    insert into public.user_credits (user_id, plan, balance, wallet_credit, daily_tokens_used, daily_quota_used, last_reset_date, updated_at)
    values (p_user_id, 'free', v_free_daily, 0, 0, 0, v_today, v_now)
    on conflict (user_id) do nothing;

    select * into v_row
    from public.user_credits
    where user_id = p_user_id
    for update;

    v_is_ultra := (v_row.ultra_until is not null and v_row.ultra_until > v_now);
    v_is_paid := v_is_ultra or (v_row.paid_until is not null and v_row.paid_until > v_now);
    v_plan := case when v_is_ultra then 'ultra' when v_is_paid then 'paid' else 'free' end;
    v_daily_limit := case when v_is_ultra then v_paid_daily * 10 when v_is_paid then v_paid_daily else v_free_daily end;
    v_daily_token_limit := case when v_is_ultra then v_paid_daily_tokens * 10 when v_is_paid then v_paid_daily_tokens else v_free_daily_tokens end;
    v_daily_quota_limit := case when v_is_ultra then v_ultra_daily_quota when v_is_paid then v_paid_daily_quota else v_free_daily_quota end;
    v_max_steps := case when v_is_ultra then v_paid_max_steps * 10 when v_is_paid then v_paid_max_steps else v_free_max_steps end;

    if v_row.last_reset_date < v_today then
        v_row.balance := v_daily_limit;
        v_row.daily_tokens_used := 0;
        v_row.daily_quota_used := 0;
        v_row.last_reset_date := v_today;

        update public.user_credits
        set plan = v_plan,
            balance = v_row.balance,
            daily_tokens_used = 0,
            daily_quota_used = 0,
            last_reset_date = v_today,
            updated_at = v_now
        where user_id = p_user_id;
    end if;

    if coalesce(p_paid_only, false) and not v_is_paid then
        return jsonb_build_object(
            'status', 'plan_required',
            'plan', v_plan,
            'is_ultra', v_is_ultra,
            'is_paid', v_is_paid,
            'balance', v_row.balance,
            'wallet_credit', v_row.wallet_credit,
            'daily_limit', v_daily_limit,
            'daily_tokens_used', v_row.daily_tokens_used,
            'daily_token_limit', v_daily_token_limit,
            'daily_quota_used', v_row.daily_quota_used,
            'daily_quota_limit', v_daily_quota_limit,
            'quota_wallet', v_row.quota_wallet,
            'max_steps', v_max_steps,
            'next_reset_at', v_next_reset,
            'payment_link', v_payment_link
        );
    end if;

    -- Daily quota spent but overage tokens are banked: spend them only when the client opted in.
    if v_daily_quota_limit > 0
       and v_row.daily_quota_used >= v_daily_quota_limit
       and v_row.quota_wallet > 0
       and not coalesce(p_allow_wallet, false) then
        return jsonb_build_object(
            'status', 'wallet_confirmation_required',
            'plan', v_plan,
            'is_ultra', v_is_ultra,
            'is_paid', v_is_paid,
            'balance', v_row.balance,
            'wallet_credit', v_row.wallet_credit,
            'daily_limit', v_daily_limit,
            'daily_tokens_used', v_row.daily_tokens_used,
            'daily_token_limit', v_daily_token_limit,
            'daily_quota_used', v_row.daily_quota_used,
            'daily_quota_limit', v_daily_quota_limit,
            'quota_wallet', v_row.quota_wallet,
            'max_steps', v_max_steps,
            'next_reset_at', v_next_reset,
            'payment_link', v_payment_link
        );
    end if;

    -- A limit of 0 disables the daily quota gate.
    if v_daily_quota_limit > 0
       and v_row.daily_quota_used >= v_daily_quota_limit
       and v_row.quota_wallet <= 0 then
        return jsonb_build_object(
            'status', 'quota_exhausted',
            'plan', v_plan,
            'is_ultra', v_is_ultra,
            'is_paid', v_is_paid,
            'balance', v_row.balance,
            'wallet_credit', v_row.wallet_credit,
            'daily_limit', v_daily_limit,
            'daily_tokens_used', v_row.daily_tokens_used,
            'daily_token_limit', v_daily_token_limit,
            'daily_quota_used', v_row.daily_quota_used,
            'daily_quota_limit', v_daily_quota_limit,
            'quota_wallet', v_row.quota_wallet,
            'max_steps', v_max_steps,
            'next_reset_at', v_next_reset,
            'payment_link', v_payment_link
        );
    end if;

    return jsonb_build_object(
        'status', 'ok',
        'plan', v_plan,
        'is_ultra', v_is_ultra,
        'is_paid', v_is_paid,
        'balance', v_row.balance,
        'wallet_credit', v_row.wallet_credit,
        'daily_limit', v_daily_limit,
        'daily_tokens_used', v_row.daily_tokens_used,
        'daily_token_limit', v_daily_token_limit,
        'daily_quota_used', v_row.daily_quota_used,
        'daily_quota_limit', v_daily_quota_limit,
        'quota_wallet', v_row.quota_wallet,
        'max_steps', v_max_steps,
        'next_reset_at', v_next_reset,
        'payment_link', v_payment_link
    );
end;
$$;

revoke all on function public.check_turn_quota(uuid, boolean, boolean) from public;
grant execute on function public.check_turn_quota(uuid, boolean, boolean) to service_role;

-- 4. Update record_token_usage to use updated defaults and recognize Ultra tier.
create or replace function public.record_token_usage(
    p_user_id uuid,
    p_tokens bigint,
    p_multiplier numeric default 1.0,
    p_allow_wallet boolean default false
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
    v_now timestamptz := now();
    v_today date := (v_now at time zone 'utc')::date;
    v_raw bigint := greatest(0, coalesce(p_tokens, 0));
    v_mult numeric := greatest(0, coalesce(p_multiplier, 1.0));
    v_weighted bigint := 0;
    v_from_daily bigint := 0;
    v_from_wallet bigint := 0;
    v_daily_remaining bigint := 0;
    v_free_daily integer := 6;
    v_paid_daily integer := 15;
    v_free_daily_quota bigint := 1000000;
    v_paid_daily_quota bigint := 5000000;
    v_ultra_daily_quota bigint := 10000000;
    v_row public.user_credits%rowtype;
    v_is_ultra boolean;
    v_is_paid boolean;
    v_daily_quota_limit bigint;
begin
    select
        coalesce(free_daily_credits, 6),
        coalesce(paid_daily_credits, 15),
        coalesce(free_daily_quota, 1000000),
        coalesce(paid_daily_quota, 5000000),
        coalesce(ultra_daily_quota, 10000000)
    into v_free_daily, v_paid_daily, v_free_daily_quota, v_paid_daily_quota, v_ultra_daily_quota
    from public.app_settings
    where id = 1;

    insert into public.user_credits (user_id, plan, balance, wallet_credit, daily_tokens_used, daily_quota_used, last_reset_date, updated_at)
    values (p_user_id, 'free', v_free_daily, 0, 0, 0, v_today, v_now)
    on conflict (user_id) do nothing;

    select * into v_row
    from public.user_credits
    where user_id = p_user_id
    for update;

    v_is_ultra := (v_row.ultra_until is not null and v_row.ultra_until > v_now);
    v_is_paid := v_is_ultra or (v_row.paid_until is not null and v_row.paid_until > v_now);
    v_daily_quota_limit := case when v_is_ultra then v_ultra_daily_quota when v_is_paid then v_paid_daily_quota else v_free_daily_quota end;

    if v_row.last_reset_date < v_today then
        v_row.balance := case when v_is_ultra then v_paid_daily * 10 when v_is_paid then v_paid_daily else v_free_daily end;
        v_row.daily_tokens_used := 0;
        v_row.daily_quota_used := 0;
        v_row.last_reset_date := v_today;
    end if;

    v_weighted := ceil(v_raw * v_mult)::bigint;

    if v_weighted > 0 then
        v_daily_remaining := greatest(0, v_daily_quota_limit - v_row.daily_quota_used);
        v_from_daily := least(v_daily_remaining, v_weighted);
        if coalesce(p_allow_wallet, false) then
            v_from_wallet := least(v_weighted - v_from_daily, v_row.quota_wallet);
        else
            v_from_wallet := 0;
        end if;
    end if;

    v_row.daily_tokens_used := v_row.daily_tokens_used + v_raw;
    v_row.daily_quota_used := v_row.daily_quota_used + v_from_daily;
    v_row.quota_wallet := v_row.quota_wallet - v_from_wallet;

    update public.user_credits
    set balance = v_row.balance,
        daily_tokens_used = v_row.daily_tokens_used,
        daily_quota_used = v_row.daily_quota_used,
        quota_wallet = v_row.quota_wallet,
        total_tokens_used = v_row.total_tokens_used + v_raw,
        last_reset_date = v_row.last_reset_date,
        updated_at = v_now
    where user_id = p_user_id;

    if v_from_wallet > 0 then
        insert into public.credit_ledger (user_id, kind, daily_delta, wallet_delta, reference, note)
        values (
            p_user_id,
            'token_charge',
            0,
            -v_from_wallet,
            'quota:' || to_char(v_today, 'YYYY-MM-DD'),
            format('Overage: %s tokens from quota wallet (x%s)', v_from_wallet, v_mult)
        );
    end if;

    return jsonb_build_object(
        'tokens', v_raw,
        'multiplier', v_mult,
        'weighted_tokens', v_weighted,
        'from_daily_quota', v_from_daily,
        'from_quota_wallet', v_from_wallet,
        'daily_quota_used', v_row.daily_quota_used,
        'daily_quota_limit', v_daily_quota_limit,
        'quota_wallet', v_row.quota_wallet
    );
end;
$$;

revoke all on function public.record_token_usage(uuid, bigint, numeric, boolean) from public;
grant execute on function public.record_token_usage(uuid, bigint, numeric, boolean) to service_role;
