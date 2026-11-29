-- Single weighted token quota meter.
--
-- Replaces the hourly model pass (and the old unweighted daily token cap) with:
--   weighted_units = ceil((input_tokens + output_tokens) * model_token_multiplier)
-- charged once per completed/cancelled turn against:
--   1. the tier's daily quota (Free 150k, Paid 500k units, resets 00:00 UTC)
--   2. the non-expiring `quota_wallet` (overage units, bought with Coins)
--
-- 1 Coin = coin_quota_units weighted tokens (default 100,000).
-- Paid passes (pass-15 / pass-30) still exist; they raise the daily quota + model access.

-- 1. Per-user meter columns.
alter table public.user_credits
    add column if not exists daily_quota_used bigint not null default 0 check (daily_quota_used >= 0),
    add column if not exists quota_wallet bigint not null default 0 check (quota_wallet >= 0);

-- 2. Tier quotas, model weighting, and coin->quota exchange rate.
alter table public.app_settings
    add column if not exists free_daily_quota bigint not null default 150000 check (free_daily_quota >= 0),
    add column if not exists paid_daily_quota bigint not null default 500000 check (paid_daily_quota >= 0),
    add column if not exists coin_quota_units bigint not null default 100000 check (coin_quota_units > 0),
    add column if not exists default_token_multiplier numeric(8, 2) not null default 1.0
        check (default_token_multiplier >= 0);

-- 3. Backfill `token_multiplier` onto every model in the live catalog.
update public.app_settings
set models = (
    select coalesce(
        jsonb_agg(
            elem || jsonb_build_object(
                'token_multiplier',
                coalesce(
                    case
                        when elem->>'id' = 'openai/gpt-4o-mini' then 0.8
                        when elem->>'id' = 'openai/gpt-4o' then 8.0
                        when elem->>'id' = 'anthropic/claude-3.5-sonnet' then 10.0
                        else 1.0
                    end,
                    1.0
                )
            )
        ),
        '[]'::jsonb
    )
    from jsonb_array_elements(models) as elem
)
where jsonb_typeof(models) = 'array';

-- 4. Seed the meter from today's already-consumed raw tokens so the deploy day
--    does not hand out a second full allowance.
update public.user_credits
set daily_quota_used = daily_tokens_used
where daily_quota_used = 0
  and daily_tokens_used > 0;

-- 5. Ledger kinds: wallet-quota charges and quota top-ups.
alter table public.credit_ledger
    drop constraint if exists credit_ledger_kind_check;

alter table public.credit_ledger
    add constraint credit_ledger_kind_check
    check (kind in (
        'topup',
        'hour_charge',
        'hour_refund',
        'admin_grant',
        'admin_pass',
        'redeem_code',
        'referral_bonus',
        'coin_convert',
        'payment_convert',
        'token_charge',
        'quota_topup'
    ));

-- 6. sync_user_daily_credits: settle the UTC day and report quota state.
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
    v_free_daily_tokens bigint := 2000000;
    v_paid_daily_tokens bigint := 7000000;
    v_free_daily_quota bigint := 150000;
    v_paid_daily_quota bigint := 500000;
    v_coin_quota_units bigint := 100000;
    v_free_max_steps integer := 40;
    v_paid_max_steps integer := 70;
    v_payment_link text := 'https://sociabuzz.com/minetallestmc/tribe';
    v_topup_paused boolean := false;
    v_row public.user_credits%rowtype;
    v_is_paid boolean;
    v_daily_limit integer;
    v_daily_token_limit bigint;
    v_daily_quota_limit bigint;
    v_max_steps integer;
    v_effective_plan text;
begin
    select
        coalesce(free_daily_credits, 6),
        coalesce(paid_daily_credits, 15),
        coalesce(free_daily_token_limit, 2000000),
        coalesce(paid_daily_token_limit, 7000000),
        coalesce(free_daily_quota, 150000),
        coalesce(paid_daily_quota, 500000),
        coalesce(coin_quota_units, 100000),
        coalesce(free_max_steps, 40),
        coalesce(paid_max_steps, 70),
        coalesce(nullif(trim(payment_link), ''), 'https://sociabuzz.com/minetallestmc/tribe'),
        coalesce(topup_paused, false)
    into
        v_free_daily,
        v_paid_daily,
        v_free_daily_tokens,
        v_paid_daily_tokens,
        v_free_daily_quota,
        v_paid_daily_quota,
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

    v_is_paid := (v_row.paid_until is not null and v_row.paid_until > v_now);
    v_effective_plan := case when v_is_paid then 'paid' else 'free' end;
    v_daily_limit := case when v_is_paid then v_paid_daily else v_free_daily end;
    v_daily_token_limit := case when v_is_paid then v_paid_daily_tokens else v_free_daily_tokens end;
    v_daily_quota_limit := case when v_is_paid then v_paid_daily_quota else v_free_daily_quota end;
    v_max_steps := case when v_is_paid then v_paid_max_steps else v_free_max_steps end;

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
        'is_paid', v_is_paid,
        'has_paid', v_row.has_paid,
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

revoke all on function public.sync_user_daily_credits(uuid) from public;
grant execute on function public.sync_user_daily_credits(uuid) to service_role;

-- 7. check_turn_quota: gate a chat turn before any upstream call.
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
    v_free_daily_tokens bigint := 2000000;
    v_paid_daily_tokens bigint := 7000000;
    v_free_daily_quota bigint := 150000;
    v_paid_daily_quota bigint := 500000;
    v_free_max_steps integer := 40;
    v_paid_max_steps integer := 70;
    v_payment_link text := 'https://sociabuzz.com/minetallestmc/tribe';
    v_row public.user_credits%rowtype;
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
        coalesce(free_daily_token_limit, 2000000),
        coalesce(paid_daily_token_limit, 7000000),
        coalesce(free_daily_quota, 150000),
        coalesce(paid_daily_quota, 500000),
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

    v_is_paid := (v_row.paid_until is not null and v_row.paid_until > v_now);
    v_plan := case when v_is_paid then 'paid' else 'free' end;
    v_daily_limit := case when v_is_paid then v_paid_daily else v_free_daily end;
    v_daily_token_limit := case when v_is_paid then v_paid_daily_tokens else v_free_daily_tokens end;
    v_daily_quota_limit := case when v_is_paid then v_paid_daily_quota else v_free_daily_quota end;
    v_max_steps := case when v_is_paid then v_paid_max_steps else v_free_max_steps end;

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

-- 8. record_token_usage: charge weighted units once per turn (completed or cancelled).
drop function if exists public.record_token_usage(uuid, bigint);

create or replace function public.record_token_usage(
    p_user_id uuid,
    p_tokens bigint,
    p_multiplier numeric default 1.0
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
    v_free_daily_quota bigint := 150000;
    v_paid_daily_quota bigint := 500000;
    v_row public.user_credits%rowtype;
    v_is_paid boolean;
    v_daily_quota_limit bigint;
begin
    select
        coalesce(free_daily_credits, 6),
        coalesce(paid_daily_credits, 15),
        coalesce(free_daily_quota, 150000),
        coalesce(paid_daily_quota, 500000)
    into v_free_daily, v_paid_daily, v_free_daily_quota, v_paid_daily_quota
    from public.app_settings
    where id = 1;

    insert into public.user_credits (user_id, plan, balance, wallet_credit, daily_tokens_used, daily_quota_used, last_reset_date, updated_at)
    values (p_user_id, 'free', v_free_daily, 0, 0, 0, v_today, v_now)
    on conflict (user_id) do nothing;

    select * into v_row
    from public.user_credits
    where user_id = p_user_id
    for update;

    v_is_paid := (v_row.paid_until is not null and v_row.paid_until > v_now);
    v_daily_quota_limit := case when v_is_paid then v_paid_daily_quota else v_free_daily_quota end;

    if v_row.last_reset_date < v_today then
        v_row.balance := case when v_is_paid then v_paid_daily else v_free_daily end;
        v_row.daily_tokens_used := 0;
        v_row.daily_quota_used := 0;
        v_row.last_reset_date := v_today;
    end if;

    v_weighted := ceil(v_raw * v_mult)::bigint;

    if v_weighted > 0 then
        v_daily_remaining := greatest(0, v_daily_quota_limit - v_row.daily_quota_used);
        v_from_daily := least(v_daily_remaining, v_weighted);
        v_from_wallet := least(v_weighted - v_from_daily, v_row.quota_wallet);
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
            0,
            'quota:' || to_char(v_today, 'YYYY-MM-DD'),
            format('Overage: %s weighted tokens from quota wallet (x%s)', v_from_wallet, v_mult)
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

revoke all on function public.record_token_usage(uuid, bigint, numeric) from public;
grant execute on function public.record_token_usage(uuid, bigint, numeric) to service_role;

-- 9. convert_coin_to_quota: turn wallet Coins into non-expiring overage units.
create or replace function public.convert_coin_to_quota(
    p_user_id uuid,
    p_coins bigint
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
    v_now timestamptz := now();
    v_today date := (v_now at time zone 'utc')::date;
    v_coins bigint := greatest(0, coalesce(p_coins, 0));
    v_units bigint := 100000;
    v_free_daily integer := 6;
    v_granted bigint;
    v_row public.user_credits%rowtype;
    v_new_wallet bigint;
begin
    if p_user_id is null then
        raise exception 'Authentication required.';
    end if;
    if v_coins <= 0 then
        raise exception 'Enter a positive number of Coins to convert.';
    end if;

    select
        coalesce(free_daily_credits, 6),
        coalesce(coin_quota_units, 100000)
    into v_free_daily, v_units
    from public.app_settings
    where id = 1;

    insert into public.user_credits (user_id, plan, balance, wallet_credit, daily_tokens_used, daily_quota_used, last_reset_date, updated_at)
    values (p_user_id, 'free', v_free_daily, 0, 0, 0, v_today, v_now)
    on conflict (user_id) do nothing;

    select * into v_row
    from public.user_credits
    where user_id = p_user_id
    for update;

    if v_row.wallet_credit < v_coins then
        raise exception 'Not enough Coins. Need %, you have %.', v_coins, v_row.wallet_credit;
    end if;

    v_granted := v_coins * v_units;
    v_new_wallet := v_row.wallet_credit - v_coins;
    v_row.quota_wallet := v_row.quota_wallet + v_granted;

    update public.user_credits
    set wallet_credit = v_new_wallet,
        quota_wallet = v_row.quota_wallet,
        updated_at = v_now
    where user_id = p_user_id;

    insert into public.credit_ledger (user_id, kind, daily_delta, wallet_delta, reference, note)
    values (
        p_user_id,
        'quota_topup',
        0,
        -v_coins,
        'quota:' || to_char(v_today, 'YYYY-MM-DD'),
        format('Converted %s Coins to %s weighted tokens', v_coins, v_granted)
    );

    return jsonb_build_object(
        'ok', true,
        'coins_spent', v_coins,
        'units_granted', v_granted,
        'wallet_credit', v_new_wallet,
        'quota_wallet', v_row.quota_wallet
    );
end;
$$;

revoke all on function public.convert_coin_to_quota(uuid, bigint) from public;
grant execute on function public.convert_coin_to_quota(uuid, bigint) to service_role;

-- 10. Legacy hourly-pass RPCs become no-ops so older clients cannot be charged twice.
--     Kept with their original signatures so stale deployments do not error.
create or replace function public.acquire_model_pass(
    p_user_id uuid,
    p_model_id text,
    p_credit_cost bigint,
    p_paid_only boolean,
    p_duration_minutes integer default 60
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
    v_synced jsonb;
begin
    v_synced := public.sync_user_daily_credits(p_user_id);
    return v_synced
        || jsonb_build_object(
            'status', 'active',
            'active_model', p_model_id,
            'session_id', null,
            'daily_spent', 0,
            'wallet_spent', 0,
            'deprecated', true
        );
end;
$$;

revoke all on function public.acquire_model_pass(uuid, text, bigint, boolean, integer) from public;
grant execute on function public.acquire_model_pass(uuid, text, bigint, boolean, integer) to service_role;

create or replace function public.refund_hour_session(p_user_id uuid, p_session_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
begin
    return jsonb_build_object('ok', true, 'refunded', false, 'deprecated', true);
end;
$$;

revoke all on function public.refund_hour_session(uuid, uuid) from public;
grant execute on function public.refund_hour_session(uuid, uuid) to service_role;

comment on column public.user_credits.daily_quota_used is
    'Weighted tokens consumed today: ceil((input+output) * model multiplier). Resets 00:00 UTC.';
comment on column public.user_credits.quota_wallet is
    'Non-expiring overage units, 1 Coin = coin_quota_units weighted tokens.';
