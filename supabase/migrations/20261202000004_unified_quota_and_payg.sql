-- Unified Quota & PAYG Architecture Migration
--
-- 1. Duration-based pass bundles (pass-15: 2.5M, pass-30: 5M, ultra-30: 15M units)
--    instead of daily resetting pass caps. Free tier: 150,000 units/day (00:00 UTC).
-- 2. Single centralized coin conversion rate: coin_quota_units = 250,000 units/RM 1.
-- 3. Global daily spend circuit breaker lowered to 20,000,000 units.
-- 4. True PAYG wallet: strict zero-balance gating (payg_mode), automatic Coin-to-unit
--    conversion on wallet-topup, seamless overage fallback (no 402 prompt), and
--    overshoot debt tracking (debt_units) settled automatically on next top-up or pass.
-- 5. Model gating: only openmi-default and openai/gpt-4o-mini (1.0x) are free;
--    all other models (including gpt-4o and 8x+ models) are paid_only: true.
--    Standalone PAYG users (quota_wallet > 0) can access paid_only models.
-- 6. Full auditable credit_ledger history (drops 5-row trim trigger), split coin_delta
--    and unit_delta columns, model_id on every token_charge row, and COGS settings.

-- ============================================================================
-- 1. Remove 5-row ledger trimming trigger & extend credit_ledger schema
-- ============================================================================
drop trigger if exists trg_trim_credit_ledger_last_5 on public.credit_ledger;
drop function if exists public.trim_credit_ledger_to_last_5();

alter table public.credit_ledger
    add column if not exists coin_delta bigint not null default 0,
    add column if not exists unit_delta bigint not null default 0,
    add column if not exists model_id text;

-- Backfill existing rows cleanly without losing historical values.
update public.credit_ledger
set unit_delta = case when kind = 'token_charge' then wallet_delta else 0 end,
    coin_delta = case when kind <> 'token_charge' then wallet_delta else 0 end
where coin_delta = 0
  and unit_delta = 0
  and wallet_delta <> 0;

create index if not exists idx_credit_ledger_kind_created
    on public.credit_ledger (kind, created_at desc);

-- ============================================================================
-- 2. Update app_settings: unified quotas, circuit breaker, COGS rates, models
-- ============================================================================
alter table public.app_settings
    alter column free_daily_quota set default 150000,
    alter column coin_quota_units set default 250000,
    alter column global_daily_token_limit set default 20000000,
    add column if not exists pass_15_quota bigint not null default 2500000 check (pass_15_quota >= 0),
    add column if not exists pass_30_quota bigint not null default 5000000 check (pass_30_quota >= 0),
    add column if not exists ultra_30_quota bigint not null default 15000000 check (ultra_30_quota >= 0),
    add column if not exists ultra_30_coin_cost integer not null default 89 check (ultra_30_coin_cost > 0),
    add column if not exists cogs_usd_per_million_units numeric(10, 4) not null default 0.50 check (cogs_usd_per_million_units >= 0),
    add column if not exists myr_per_usd numeric(10, 4) not null default 4.45 check (myr_per_usd > 0);

update public.app_settings
set free_daily_quota = 150000,
    paid_daily_quota = 5000000,
    ultra_daily_quota = 15000000,
    pass_15_quota = 2500000,
    pass_30_quota = 5000000,
    ultra_30_quota = 15000000,
    ultra_30_coin_cost = 89,
    coin_quota_units = 250000,
    global_daily_token_limit = 20000000,
    cogs_usd_per_million_units = coalesce(cogs_usd_per_million_units, 0.50),
    myr_per_usd = coalesce(myr_per_usd, 4.45),
    updated_at = now()
where id = 1;

-- Gate all models except openmi-default and openai/gpt-4o-mini as paid_only: true,
-- and normalize openai/gpt-4o-mini multiplier to 1.0x for 150k units = 150k tokens parity.
update public.app_settings
set models = (
    select coalesce(
        jsonb_agg(
            case
                when elem->>'id' = 'openmi-default' then
                    elem || jsonb_build_object('paid_only', false)
                when elem->>'id' = 'openai/gpt-4o-mini' then
                    elem || jsonb_build_object('paid_only', false, 'token_multiplier', 1.0)
                else
                    elem || jsonb_build_object('paid_only', true)
            end
        ),
        '[]'::jsonb
    )
    from jsonb_array_elements(models) as elem
)
where id = 1
  and jsonb_typeof(models) = 'array';

-- ============================================================================
-- 3. Extend user_credits with duration-based pass bundle & overshoot debt
-- ============================================================================
alter table public.user_credits
    add column if not exists pass_quota_remaining bigint not null default 0 check (pass_quota_remaining >= 0),
    add column if not exists pass_quota_total bigint not null default 0 check (pass_quota_total >= 0),
    add column if not exists debt_units bigint not null default 0 check (debt_units >= 0);

comment on column public.user_credits.pass_quota_remaining is
    'Remaining weighted units in the active duration-based pass bundle. Resets to 0 when pass expires.';
comment on column public.user_credits.pass_quota_total is
    'Total weighted units granted in the current active pass window (for progress display).';
comment on column public.user_credits.debt_units is
    'Post-stream overshoot debt in weighted units; automatically deducted from next top-up or pass purchase.';

-- Migrate existing active pass holders to full fresh bundle allowances (5M Paid, 15M Ultra).
-- Existing wallet_credit Coins are left untouched.
update public.user_credits
set pass_quota_remaining = 15000000,
    pass_quota_total = 15000000,
    updated_at = now()
where ultra_until is not null
  and ultra_until > now()
  and pass_quota_total = 0;

update public.user_credits
set pass_quota_remaining = 5000000,
    pass_quota_total = 5000000,
    updated_at = now()
where (ultra_until is null or ultra_until <= now())
  and paid_until is not null
  and paid_until > now()
  and pass_quota_total = 0;

-- ============================================================================
-- 4. sync_user_daily_credits: settle UTC day, expire ended passes, return unified status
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
    v_free_daily_tokens bigint := 150000;
    v_paid_daily_tokens bigint := 5000000;
    v_free_daily_quota bigint := 150000;
    v_pass_15_quota bigint := 2500000;
    v_pass_30_quota bigint := 5000000;
    v_ultra_30_quota bigint := 15000000;
    v_coin_quota_units bigint := 250000;
    v_ultra_30_coin_cost integer := 89;
    v_free_max_steps integer := 40;
    v_paid_max_steps integer := 70;
    v_payment_link text := 'https://sociabuzz.com/minetallestmc/tribe';
    v_topup_paused boolean := false;
    v_row public.user_credits%rowtype;
    v_is_ultra boolean := false;
    v_is_paid boolean := false;
    v_effective_plan text := 'free';
    v_daily_limit integer := 6;
    v_daily_token_limit bigint := 150000;
    v_legacy_quota_used bigint := 0;
    v_legacy_quota_limit bigint := 150000;
    v_max_steps integer := 40;
    v_payg_mode boolean := false;
begin
    select
        coalesce(free_daily_credits, 6),
        coalesce(paid_daily_credits, 15),
        coalesce(free_daily_token_limit, 150000),
        coalesce(paid_daily_token_limit, 5000000),
        coalesce(free_daily_quota, 150000),
        coalesce(pass_15_quota, 2500000),
        coalesce(pass_30_quota, 5000000),
        coalesce(ultra_30_quota, 15000000),
        coalesce(coin_quota_units, 250000),
        coalesce(ultra_30_coin_cost, 89),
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
        v_pass_15_quota,
        v_pass_30_quota,
        v_ultra_30_quota,
        v_coin_quota_units,
        v_ultra_30_coin_cost,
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
    v_daily_token_limit := case when v_is_ultra then v_ultra_30_quota when v_is_paid then v_pass_30_quota else v_free_daily_quota end;
    v_max_steps := case when v_is_ultra then v_paid_max_steps * 10 when v_is_paid then v_paid_max_steps else v_free_max_steps end;

    -- Reset daily counters on UTC day rollover (for Free tier & raw daily tracking).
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
        last_reset_date = v_row.last_reset_date,
        active_model = v_row.active_model,
        pass_started_at = v_row.pass_started_at,
        pass_expires_at = v_row.pass_expires_at,
        pass_daily_spent = v_row.pass_daily_spent,
        pass_wallet_spent = v_row.pass_wallet_spent,
        pass_session_id = v_row.pass_session_id,
        updated_at = v_now
    where user_id = p_user_id;

    -- Populate legacy daily_quota_used / daily_quota_limit so older CLI binaries continue working.
    if v_is_paid then
        v_legacy_quota_limit := greatest(v_row.pass_quota_total, v_row.pass_quota_remaining);
        v_legacy_quota_used := greatest(0, v_legacy_quota_limit - v_row.pass_quota_remaining);
        v_payg_mode := (v_row.pass_quota_remaining <= 0);
    else
        v_legacy_quota_limit := v_free_daily_quota;
        v_legacy_quota_used := v_row.daily_quota_used;
        v_payg_mode := (v_free_daily_quota = 0) or (v_row.daily_quota_used >= v_free_daily_quota);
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
        'free_daily_quota_used', v_row.daily_quota_used,
        'free_daily_quota_limit', v_free_daily_quota,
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
        'max_steps', v_max_steps,
        'next_reset_at', v_next_reset,
        'payment_link', v_payment_link,
        'topup_paused', v_topup_paused
    );
end;
$$;

revoke all on function public.sync_user_daily_credits(uuid) from public;
grant execute on function public.sync_user_daily_credits(uuid) to service_role;

-- ============================================================================
-- 5. check_turn_quota: duration-based pass metering, strict PAYG gating, debt block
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
    v_free_daily_tokens bigint := 150000;
    v_paid_daily_tokens bigint := 5000000;
    v_free_daily_quota bigint := 150000;
    v_coin_quota_units bigint := 250000;
    v_free_max_steps integer := 40;
    v_paid_max_steps integer := 70;
    v_payment_link text := 'https://sociabuzz.com/minetallestmc/tribe';
    v_row public.user_credits%rowtype;
    v_is_ultra boolean;
    v_is_paid boolean;
    v_plan text;
    v_daily_limit integer;
    v_daily_token_limit bigint;
    v_legacy_quota_used bigint;
    v_legacy_quota_limit bigint;
    v_max_steps integer;
    v_payg_mode boolean := false;
    v_free_remaining bigint := 0;
begin
    select
        coalesce(free_daily_credits, 6),
        coalesce(paid_daily_credits, 15),
        coalesce(free_daily_token_limit, 150000),
        coalesce(paid_daily_token_limit, 5000000),
        coalesce(free_daily_quota, 150000),
        coalesce(coin_quota_units, 250000),
        coalesce(free_max_steps, 40),
        coalesce(paid_max_steps, 70),
        coalesce(nullif(trim(payment_link), ''), 'https://sociabuzz.com/minetallestmc/tribe')
    into
        v_free_daily,
        v_paid_daily,
        v_free_daily_tokens,
        v_paid_daily_tokens,
        v_free_daily_quota,
        v_coin_quota_units,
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
    v_daily_token_limit := case when v_is_ultra then 15000000 when v_is_paid then 5000000 else v_free_daily_quota end;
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

    -- Expire unused pass units once the pass window ends.
    if not v_is_paid and (v_row.pass_quota_remaining > 0 or v_row.pass_quota_total > 0) then
        v_row.pass_quota_remaining := 0;
        v_row.pass_quota_total := 0;
        update public.user_credits
        set plan = v_plan,
            pass_quota_remaining = 0,
            pass_quota_total = 0,
            updated_at = v_now
        where user_id = p_user_id;
    end if;

    if v_is_paid then
        v_legacy_quota_limit := greatest(v_row.pass_quota_total, v_row.pass_quota_remaining);
        v_legacy_quota_used := greatest(0, v_legacy_quota_limit - v_row.pass_quota_remaining);
    else
        v_legacy_quota_limit := v_free_daily_quota;
        v_legacy_quota_used := v_row.daily_quota_used;
    end if;

    -- 1. Block turns while overshoot debt is unpaid.
    if v_row.debt_units > 0 then
        return jsonb_build_object(
            'status', 'debt_owed',
            'plan', v_plan,
            'is_ultra', v_is_ultra,
            'is_paid', v_is_paid,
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
            'max_steps', v_max_steps,
            'next_reset_at', v_next_reset,
            'payment_link', v_payment_link
        );
    end if;

    -- 2. Model gating: paid_only models require an active pass OR a positive PAYG quota_wallet.
    if coalesce(p_paid_only, false) and not v_is_paid and v_row.quota_wallet <= 0 then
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
            'daily_quota_used', v_legacy_quota_used,
            'daily_quota_limit', v_legacy_quota_limit,
            'pass_quota_remaining', v_row.pass_quota_remaining,
            'pass_quota_total', v_row.pass_quota_total,
            'quota_wallet', v_row.quota_wallet,
            'debt_units', v_row.debt_units,
            'coin_quota_units', v_coin_quota_units,
            'payg_mode', true,
            'max_steps', v_max_steps,
            'next_reset_at', v_next_reset,
            'payment_link', v_payment_link
        );
    end if;

    -- 3. Quota gating (no 402 wallet_confirmation_required interruption — seamless PAYG fallback).
    if v_is_paid then
        -- Active pass draws from pass_quota_remaining first, then falls back seamlessly to quota_wallet.
        v_payg_mode := (v_row.pass_quota_remaining <= 0);
        if v_row.pass_quota_remaining <= 0 and v_row.quota_wallet <= 0 then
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
                'daily_quota_used', v_legacy_quota_used,
                'daily_quota_limit', v_legacy_quota_limit,
                'pass_quota_remaining', v_row.pass_quota_remaining,
                'pass_quota_total', v_row.pass_quota_total,
                'quota_wallet', v_row.quota_wallet,
                'debt_units', v_row.debt_units,
                'coin_quota_units', v_coin_quota_units,
                'payg_mode', true,
                'max_steps', v_max_steps,
                'next_reset_at', v_next_reset,
                'payment_link', v_payment_link
            );
        end if;
    else
        -- No active pass:
        --   - paid_only models strictly require PAYG wallet (payg_mode = true)
        --   - free_daily_quota = 0 explicitly triggers strict payg_mode (fixes zero-limit bypass bug)
        --   - otherwise free_daily_quota applies first, then seamlessly falls back to quota_wallet
        if coalesce(p_paid_only, false) or v_free_daily_quota <= 0 then
            v_payg_mode := true;
            if v_row.quota_wallet <= 0 then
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
                    'daily_quota_used', v_legacy_quota_used,
                    'daily_quota_limit', v_legacy_quota_limit,
                    'pass_quota_remaining', 0,
                    'pass_quota_total', 0,
                    'quota_wallet', v_row.quota_wallet,
                    'debt_units', v_row.debt_units,
                    'coin_quota_units', v_coin_quota_units,
                    'payg_mode', true,
                    'max_steps', v_max_steps,
                    'next_reset_at', v_next_reset,
                    'payment_link', v_payment_link
                );
            end if;
        else
            v_free_remaining := greatest(0, v_free_daily_quota - v_row.daily_quota_used);
            v_payg_mode := (v_free_remaining <= 0);
            if v_free_remaining <= 0 and v_row.quota_wallet <= 0 then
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
                    'daily_quota_used', v_legacy_quota_used,
                    'daily_quota_limit', v_legacy_quota_limit,
                    'pass_quota_remaining', 0,
                    'pass_quota_total', 0,
                    'quota_wallet', v_row.quota_wallet,
                    'debt_units', v_row.debt_units,
                    'coin_quota_units', v_coin_quota_units,
                    'payg_mode', true,
                    'max_steps', v_max_steps,
                    'next_reset_at', v_next_reset,
                    'payment_link', v_payment_link
                );
            end if;
        end if;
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
        'daily_quota_used', v_legacy_quota_used,
        'daily_quota_limit', v_legacy_quota_limit,
        'pass_quota_remaining', v_row.pass_quota_remaining,
        'pass_quota_total', v_row.pass_quota_total,
        'quota_wallet', v_row.quota_wallet,
        'debt_units', v_row.debt_units,
        'coin_quota_units', v_coin_quota_units,
        'payg_mode', v_payg_mode,
        'max_steps', v_max_steps,
        'next_reset_at', v_next_reset,
        'payment_link', v_payment_link
    );
end;
$$;

revoke all on function public.check_turn_quota(uuid, boolean, boolean) from public;
grant execute on function public.check_turn_quota(uuid, boolean, boolean) to service_role;

-- ============================================================================
-- 6. record_token_usage: duration bundle -> PAYG wallet -> overshoot debt + full ledger
-- ============================================================================
drop function if exists public.record_token_usage(uuid, bigint, numeric, boolean);

create or replace function public.record_token_usage(
    p_user_id uuid,
    p_tokens bigint,
    p_multiplier numeric default 1.0,
    p_allow_wallet boolean default true,
    p_model_id text default null,
    p_paid_only boolean default false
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
    v_from_pass bigint := 0;
    v_from_wallet bigint := 0;
    v_debt_added bigint := 0;
    v_daily_remaining bigint := 0;
    v_rem bigint := 0;
    v_free_daily integer := 6;
    v_paid_daily integer := 15;
    v_free_daily_quota bigint := 150000;
    v_row public.user_credits%rowtype;
    v_is_ultra boolean;
    v_is_paid boolean;
    v_legacy_quota_used bigint;
    v_legacy_quota_limit bigint;
    v_clean_model text := nullif(trim(coalesce(p_model_id, '')), '');
begin
    select
        coalesce(free_daily_credits, 6),
        coalesce(paid_daily_credits, 15),
        coalesce(free_daily_quota, 150000)
    into v_free_daily, v_paid_daily, v_free_daily_quota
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

    if v_row.last_reset_date < v_today then
        v_row.balance := case when v_is_ultra then v_paid_daily * 10 when v_is_paid then v_paid_daily else v_free_daily end;
        v_row.daily_tokens_used := 0;
        v_row.daily_quota_used := 0;
        v_row.last_reset_date := v_today;
    end if;

    if not v_is_paid and (v_row.pass_quota_remaining > 0 or v_row.pass_quota_total > 0) then
        v_row.pass_quota_remaining := 0;
        v_row.pass_quota_total := 0;
    end if;

    v_weighted := ceil(v_raw * v_mult)::bigint;

    if v_weighted > 0 then
        if v_is_paid then
            -- Active Pass/Ultra: draw from pass bundle first, then PAYG wallet, then overshoot debt.
            v_from_pass := least(v_row.pass_quota_remaining, v_weighted);
            v_rem := v_weighted - v_from_pass;
            if v_rem > 0 then
                v_from_wallet := least(v_row.quota_wallet, v_rem);
                v_debt_added := v_rem - v_from_wallet;
            end if;
        elsif coalesce(p_paid_only, false) or v_free_daily_quota <= 0 then
            -- Standalone PAYG on paid_only model (or pure payg_mode): draw directly from quota_wallet, overshoot -> debt.
            v_from_wallet := least(v_row.quota_wallet, v_weighted);
            v_debt_added := v_weighted - v_from_wallet;
        else
            -- Free model (openmi-default / gpt-4o-mini): draw from free daily quota first.
            v_daily_remaining := greatest(0, v_free_daily_quota - v_row.daily_quota_used);
            v_from_daily := least(v_daily_remaining, v_weighted);
            v_rem := v_weighted - v_from_daily;
            if v_rem > 0 and v_row.quota_wallet > 0 then
                -- Standalone PAYG user spilling into quota_wallet: track any wallet overshoot as debt.
                v_from_wallet := least(v_row.quota_wallet, v_rem);
                v_debt_added := v_rem - v_from_wallet;
            end if;
            -- Pure free user (quota_wallet = 0): ignore minor final-turn overshoot on free daily reset.
        end if;
    end if;

    v_row.daily_tokens_used := v_row.daily_tokens_used + v_raw;
    v_row.daily_quota_used := v_row.daily_quota_used + v_from_daily;
    v_row.pass_quota_remaining := greatest(0, v_row.pass_quota_remaining - v_from_pass);
    v_row.quota_wallet := greatest(0, v_row.quota_wallet - v_from_wallet);
    v_row.debt_units := v_row.debt_units + v_debt_added;

    update public.user_credits
    set balance = v_row.balance,
        daily_tokens_used = v_row.daily_tokens_used,
        daily_quota_used = v_row.daily_quota_used,
        pass_quota_remaining = v_row.pass_quota_remaining,
        pass_quota_total = v_row.pass_quota_total,
        quota_wallet = v_row.quota_wallet,
        debt_units = v_row.debt_units,
        total_tokens_used = v_row.total_tokens_used + v_raw,
        last_reset_date = v_row.last_reset_date,
        updated_at = v_now
    where user_id = p_user_id;

    -- Log every completed turn (Free, Pass, PAYG) for full COGS & audit visibility.
    if v_weighted > 0 then
        insert into public.credit_ledger (
            user_id, kind, daily_delta, wallet_delta, coin_delta, unit_delta, model_id, reference, note
        )
        values (
            p_user_id,
            'token_charge',
            0,
            -v_from_wallet,
            0,
            -v_weighted,
            v_clean_model,
            'quota:' || to_char(v_today, 'YYYY-MM-DD'),
            format(
                'Turn: %s units (raw %s x%s) [free:%s pass:%s wallet:%s debt:%s]',
                v_weighted, v_raw, v_mult, v_from_daily, v_from_pass, v_from_wallet, v_debt_added
            )
        );
    end if;

    if v_is_paid then
        v_legacy_quota_limit := greatest(v_row.pass_quota_total, v_row.pass_quota_remaining);
        v_legacy_quota_used := greatest(0, v_legacy_quota_limit - v_row.pass_quota_remaining);
    else
        v_legacy_quota_limit := v_free_daily_quota;
        v_legacy_quota_used := v_row.daily_quota_used;
    end if;

    return jsonb_build_object(
        'tokens', v_raw,
        'multiplier', v_mult,
        'weighted_tokens', v_weighted,
        'from_daily_quota', v_from_daily,
        'from_pass_quota', v_from_pass,
        'from_quota_wallet', v_from_wallet,
        'debt_added', v_debt_added,
        'debt_units', v_row.debt_units,
        'daily_quota_used', v_legacy_quota_used,
        'daily_quota_limit', v_legacy_quota_limit,
        'pass_quota_remaining', v_row.pass_quota_remaining,
        'pass_quota_total', v_row.pass_quota_total,
        'quota_wallet', v_row.quota_wallet
    );
end;
$$;

revoke all on function public.record_token_usage(uuid, bigint, numeric, boolean, text, boolean) from public;
grant execute on function public.record_token_usage(uuid, bigint, numeric, boolean, text, boolean) to service_role;

-- ============================================================================
-- 7. convert_coin_to_quota: 250k units/Coin + automatic debt settlement
-- ============================================================================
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
    v_units bigint := 250000;
    v_free_daily integer := 6;
    v_gross_units bigint;
    v_debt_paid bigint := 0;
    v_net_units bigint;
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
        coalesce(coin_quota_units, 250000)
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

    v_gross_units := v_coins * v_units;
    v_debt_paid := least(v_row.debt_units, v_gross_units);
    v_net_units := v_gross_units - v_debt_paid;
    v_new_wallet := v_row.wallet_credit - v_coins;
    v_row.quota_wallet := v_row.quota_wallet + v_net_units;
    v_row.debt_units := v_row.debt_units - v_debt_paid;

    update public.user_credits
    set wallet_credit = v_new_wallet,
        quota_wallet = v_row.quota_wallet,
        debt_units = v_row.debt_units,
        updated_at = v_now
    where user_id = p_user_id;

    insert into public.credit_ledger (
        user_id, kind, daily_delta, wallet_delta, coin_delta, unit_delta, reference, note
    )
    values (
        p_user_id,
        'quota_topup',
        0,
        -v_coins,
        -v_coins,
        v_gross_units,
        'quota:' || to_char(v_today, 'YYYY-MM-DD'),
        case
            when v_debt_paid > 0 then format('Converted %s Coins to %s units (%s settled debt, +%s wallet)', v_coins, v_gross_units, v_debt_paid, v_net_units)
            else format('Converted %s Coins to %s units', v_coins, v_gross_units)
        end
    );

    return jsonb_build_object(
        'ok', true,
        'coins_spent', v_coins,
        'units_granted', v_gross_units,
        'debt_settled', v_debt_paid,
        'net_units_added', v_net_units,
        'wallet_credit', v_new_wallet,
        'quota_wallet', v_row.quota_wallet,
        'debt_units', v_row.debt_units
    );
end;
$$;

revoke all on function public.convert_coin_to_quota(uuid, bigint) from public;
grant execute on function public.convert_coin_to_quota(uuid, bigint) to service_role;

-- ============================================================================
-- 8. convert_wallet_coins_to_pass: supports pass-15, pass-30, ultra-30 (89 Coins)
--    with bundle stacking + debt settlement
-- ============================================================================
create or replace function public.convert_wallet_coins_to_pass(
    p_user_id uuid,
    p_plan_id text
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
    v_pass_15_cost integer := 15;
    v_pass_30_cost integer := 29;
    v_ultra_30_cost integer := 89;
    v_pass_15_quota bigint := 2500000;
    v_pass_30_quota bigint := 5000000;
    v_ultra_30_quota bigint := 15000000;
    v_cost integer;
    v_days integer;
    v_bundle_units bigint;
    v_user public.user_credits%rowtype;
    v_is_active_pass boolean := false;
    v_current_remaining bigint := 0;
    v_debt_paid bigint := 0;
    v_net_bundle bigint := 0;
    v_new_paid_until timestamptz;
    v_new_ultra_until timestamptz;
    v_new_balance bigint;
    v_new_wallet bigint;
    v_new_plan text;
begin
    if p_user_id is null then
        raise exception 'Authentication required.';
    end if;

    select
        coalesce(free_daily_credits, 6),
        coalesce(paid_daily_credits, 15),
        coalesce(pass_15_coin_cost, 15),
        coalesce(pass_30_coin_cost, 29),
        coalesce(ultra_30_coin_cost, 89),
        coalesce(pass_15_quota, 2500000),
        coalesce(pass_30_quota, 5000000),
        coalesce(ultra_30_quota, 15000000)
    into
        v_free_daily,
        v_paid_daily,
        v_pass_15_cost,
        v_pass_30_cost,
        v_ultra_30_cost,
        v_pass_15_quota,
        v_pass_30_quota,
        v_ultra_30_quota
    from public.app_settings
    where id = 1;

    if p_plan_id = 'pass-15' then
        v_cost := v_pass_15_cost;
        v_days := 15;
        v_bundle_units := v_pass_15_quota;
    elsif p_plan_id = 'pass-30' then
        v_cost := v_pass_30_cost;
        v_days := 30;
        v_bundle_units := v_pass_30_quota;
    elsif p_plan_id = 'ultra-30' then
        v_cost := v_ultra_30_cost;
        v_days := 30;
        v_bundle_units := v_ultra_30_quota;
    else
        raise exception 'Invalid plan. Choose pass-15, pass-30, or ultra-30.';
    end if;

    insert into public.user_credits (user_id, plan, balance, wallet_credit, last_reset_date, updated_at)
    values (p_user_id, 'free', v_free_daily, 0, v_today, v_now)
    on conflict (user_id) do nothing;

    select * into v_user
    from public.user_credits
    where user_id = p_user_id
    for update;

    if v_user.wallet_credit < v_cost then
        raise exception 'Not enough wallet coins. Need % coins for %, you have %.', v_cost, p_plan_id, v_user.wallet_credit;
    end if;

    v_is_active_pass := (v_user.ultra_until is not null and v_user.ultra_until > v_now)
        or (v_user.paid_until is not null and v_user.paid_until > v_now);
    v_current_remaining := case when v_is_active_pass then greatest(0, v_user.pass_quota_remaining) else 0 end;

    v_debt_paid := least(v_user.debt_units, v_bundle_units);
    v_net_bundle := v_bundle_units - v_debt_paid;
    v_new_wallet := v_user.wallet_credit - v_cost;

    if p_plan_id = 'ultra-30' then
        v_new_ultra_until := greatest(coalesce(v_user.ultra_until, v_now), v_now) + make_interval(days => v_days);
        v_new_paid_until := greatest(coalesce(v_user.paid_until, v_now), v_new_ultra_until);
        v_new_balance := greatest(v_user.balance, v_paid_daily * 10);
        v_new_plan := 'ultra';
    else
        v_new_ultra_until := v_user.ultra_until;
        v_new_paid_until := greatest(coalesce(v_user.paid_until, v_now), v_now) + make_interval(days => v_days);
        v_new_balance := greatest(v_user.balance, v_paid_daily);
        v_new_plan := case when v_user.ultra_until is not null and v_user.ultra_until > v_now then 'ultra' else 'paid' end;
    end if;

    update public.user_credits
    set plan = v_new_plan,
        ultra_until = v_new_ultra_until,
        paid_until = v_new_paid_until,
        has_paid = true,
        wallet_credit = v_new_wallet,
        balance = v_new_balance,
        pass_quota_remaining = v_current_remaining + v_net_bundle,
        pass_quota_total = v_current_remaining + v_bundle_units,
        debt_units = v_user.debt_units - v_debt_paid,
        last_reset_date = v_today,
        updated_at = v_now
    where user_id = p_user_id;

    insert into public.credit_ledger (
        user_id, kind, daily_delta, wallet_delta, coin_delta, unit_delta, reference, note
    )
    values (
        p_user_id,
        'coin_convert',
        v_new_balance - v_user.balance,
        -v_cost,
        -v_cost,
        v_bundle_units,
        'convert:' || p_plan_id,
        case
            when v_debt_paid > 0 then format('Converted %s Coins to %s (+%s days, +%s units, %s debt settled)', v_cost, p_plan_id, v_days, v_net_bundle, v_debt_paid)
            else format('Converted %s Coins to %s (+%s days, +%s units)', v_cost, p_plan_id, v_days, v_bundle_units)
        end
    );

    return jsonb_build_object(
        'ok', true,
        'plan_id', p_plan_id,
        'days_added', v_days,
        'coins_spent', v_cost,
        'units_granted', v_bundle_units,
        'debt_settled', v_debt_paid,
        'pass_quota_remaining', v_current_remaining + v_net_bundle,
        'pass_quota_total', v_current_remaining + v_bundle_units,
        'wallet_credit', v_new_wallet,
        'balance', v_new_balance,
        'paid_until', v_new_paid_until,
        'ultra_until', v_new_ultra_until,
        'plan', v_new_plan
    );
end;
$$;

revoke all on function public.convert_wallet_coins_to_pass(uuid, text) from public;
grant execute on function public.convert_wallet_coins_to_pass(uuid, text) to service_role;

-- ============================================================================
-- 9. review_payment_request: auto-convert wallet-topups to units, stack pass bundles,
--    remove upfront bonus coins, settle debt_units
-- ============================================================================
create or replace function public.review_payment_request(
    p_id uuid,
    p_decision text,
    p_note text default '',
    p_credit bigint default null,
    p_decided_by text default 'admin',
    p_override_plan_id text default null
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
    v_now timestamptz := now();
    v_today date := (v_now at time zone 'utc')::date;
    v_req public.payment_requests%rowtype;
    v_effective_plan text;
    v_days integer := 0;
    v_bundle_units bigint := 0;
    v_credit bigint := 0;
    v_gross_units bigint := 0;
    v_debt_paid bigint := 0;
    v_net_units bigint := 0;
    v_paid_daily integer := 15;
    v_free_daily integer := 6;
    v_coin_quota_units bigint := 250000;
    v_pass_15_quota bigint := 2500000;
    v_pass_30_quota bigint := 5000000;
    v_ultra_30_quota bigint := 15000000;
    v_user public.user_credits%rowtype;
    v_is_active_pass boolean := false;
    v_current_remaining bigint := 0;
    v_new_paid_until timestamptz;
    v_new_ultra_until timestamptz;
    v_new_balance bigint;
    v_clean_note text := left(trim(coalesce(p_note, '')), 500);
begin
    if p_decision not in ('approved', 'rejected', 'converted') then
        raise exception 'Decision must be approved, rejected, or converted.';
    end if;

    select * into v_req
    from public.payment_requests
    where id = p_id
    for update;

    if not found then
        raise exception 'Payment request not found.';
    end if;

    if v_req.status <> 'pending' then
        raise exception 'Payment request has already been %.', v_req.status;
    end if;

    select
        coalesce(free_daily_credits, 6),
        coalesce(paid_daily_credits, 15),
        coalesce(coin_quota_units, 250000),
        coalesce(pass_15_quota, 2500000),
        coalesce(pass_30_quota, 5000000),
        coalesce(ultra_30_quota, 15000000)
    into
        v_free_daily,
        v_paid_daily,
        v_coin_quota_units,
        v_pass_15_quota,
        v_pass_30_quota,
        v_ultra_30_quota
    from public.app_settings
    where id = 1;

    v_effective_plan := v_req.plan_id;
    if p_decision = 'approved' and p_override_plan_id is not null and trim(p_override_plan_id) <> '' then
        if trim(p_override_plan_id) not in ('pass-15', 'pass-30', 'ultra-30', 'wallet-topup') then
            raise exception 'Override plan must be pass-15, pass-30, ultra-30, or wallet-topup.';
        end if;
        v_effective_plan := trim(p_override_plan_id);
        if v_effective_plan <> v_req.plan_id then
            v_clean_note := left(
                case
                    when v_clean_note <> '' then format('Adjusted from %s to %s. %s', v_req.plan_id, v_effective_plan, v_clean_note)
                    else format('Adjusted from %s to %s', v_req.plan_id, v_effective_plan)
                end,
                500
            );
        end if;
    end if;

    if v_effective_plan = 'pass-15' then
        v_days := 15;
        v_bundle_units := v_pass_15_quota;
    elsif v_effective_plan = 'pass-30' then
        v_days := 30;
        v_bundle_units := v_pass_30_quota;
    elsif v_effective_plan = 'ultra-30' then
        v_days := 30;
        v_bundle_units := v_ultra_30_quota;
    elsif v_effective_plan = 'wallet-topup' then
        v_days := 0;
        v_bundle_units := 0;
    else
        raise exception 'Unsupported plan_id: %', v_effective_plan;
    end if;

    if p_decision = 'converted' or (p_decision = 'approved' and v_effective_plan = 'wallet-topup') then
        -- Auto-convert directly into spendable quota_wallet units (250k units per RM 1).
        if p_credit is not null and p_credit > 0 then
            v_credit := least(100000, p_credit);
            v_gross_units := v_credit * v_coin_quota_units;
        else
            v_gross_units := greatest(0, floor(coalesce(v_req.amount_myr, 0) * v_coin_quota_units)::bigint);
            v_credit := greatest(1, floor(coalesce(v_req.amount_myr, 0))::bigint);
        end if;

        if v_gross_units <= 0 then
            raise exception 'Please enter a positive amount to credit.';
        end if;

        insert into public.user_credits (user_id, plan, balance, wallet_credit, last_reset_date, updated_at)
        values (v_req.user_id, 'free', v_free_daily, 0, v_today, v_now)
        on conflict (user_id) do nothing;

        select * into v_user
        from public.user_credits
        where user_id = v_req.user_id
        for update;

        v_debt_paid := least(v_user.debt_units, v_gross_units);
        v_net_units := v_gross_units - v_debt_paid;

        update public.user_credits
        set quota_wallet = quota_wallet + v_net_units,
            debt_units = debt_units - v_debt_paid,
            has_paid = true,
            updated_at = v_now
        where user_id = v_req.user_id;

        v_new_paid_until := v_user.paid_until;

        insert into public.credit_ledger (
            user_id, kind, daily_delta, wallet_delta, coin_delta, unit_delta, reference, note
        )
        values (
            v_req.user_id,
            'payment_convert',
            0,
            0,
            0,
            v_gross_units,
            'receipt:' || v_req.id::text,
            case
                when v_debt_paid > 0 then format('PAYG top-up (%s): +%s units (%s settled debt, +%s wallet)%s', v_effective_plan, v_gross_units, v_debt_paid, v_net_units, case when v_clean_note <> '' then ' — ' || v_clean_note else '' end)
                else format('PAYG top-up (%s): +%s units%s', v_effective_plan, v_gross_units, case when v_clean_note <> '' then ' — ' || v_clean_note else '' end)
            end
        );
    elsif p_decision = 'approved' then
        -- Paid passes grant duration-based unit bundles (no upfront bonus coins by default).
        v_credit := least(100000, greatest(0, coalesce(p_credit, 0)));

        insert into public.user_credits (user_id, plan, balance, wallet_credit, last_reset_date, updated_at)
        values (v_req.user_id, 'free', v_free_daily, 0, v_today, v_now)
        on conflict (user_id) do nothing;

        select * into v_user
        from public.user_credits
        where user_id = v_req.user_id
        for update;

        v_is_active_pass := (v_user.ultra_until is not null and v_user.ultra_until > v_now)
            or (v_user.paid_until is not null and v_user.paid_until > v_now);
        v_current_remaining := case when v_is_active_pass then greatest(0, v_user.pass_quota_remaining) else 0 end;

        v_debt_paid := least(v_user.debt_units, v_bundle_units);
        v_net_units := v_bundle_units - v_debt_paid;

        if v_effective_plan = 'ultra-30' then
            v_new_ultra_until := greatest(coalesce(v_user.ultra_until, v_now), v_now) + make_interval(days => v_days);
            v_new_paid_until := greatest(coalesce(v_user.paid_until, v_now), v_new_ultra_until);
            v_new_balance := greatest(v_user.balance, v_paid_daily * 10);

            update public.user_credits
            set plan = 'ultra',
                ultra_until = v_new_ultra_until,
                paid_until = v_new_paid_until,
                has_paid = true,
                wallet_credit = wallet_credit + v_credit,
                pass_quota_remaining = v_current_remaining + v_net_units,
                pass_quota_total = v_current_remaining + v_bundle_units,
                debt_units = debt_units - v_debt_paid,
                balance = v_new_balance,
                last_reset_date = v_today,
                updated_at = v_now
            where user_id = v_req.user_id;
        else
            v_new_paid_until := greatest(coalesce(v_user.paid_until, v_now), v_now) + make_interval(days => v_days);
            v_new_balance := greatest(v_user.balance, v_paid_daily);

            update public.user_credits
            set plan = case when ultra_until is not null and ultra_until > v_now then 'ultra' else 'paid' end,
                paid_until = v_new_paid_until,
                has_paid = true,
                wallet_credit = wallet_credit + v_credit,
                pass_quota_remaining = v_current_remaining + v_net_units,
                pass_quota_total = v_current_remaining + v_bundle_units,
                debt_units = debt_units - v_debt_paid,
                balance = v_new_balance,
                last_reset_date = v_today,
                updated_at = v_now
            where user_id = v_req.user_id;
        end if;

        insert into public.credit_ledger (
            user_id, kind, daily_delta, wallet_delta, coin_delta, unit_delta, reference, note
        )
        values (
            v_req.user_id,
            'topup',
            v_new_balance - v_user.balance,
            v_credit,
            v_credit,
            v_bundle_units,
            'receipt:' || v_req.id::text,
            case
                when v_debt_paid > 0 then format('Approved %s (+%s days, +%s units, %s debt settled)', v_effective_plan, v_days, v_net_units, v_debt_paid)
                else format('Approved %s (+%s days, +%s units)', v_effective_plan, v_days, v_bundle_units)
            end
        );
    else
        v_credit := 0;
    end if;

    update public.payment_requests
    set plan_id = v_effective_plan,
        status = p_decision,
        credit_granted = v_credit,
        decided_by = coalesce(nullif(trim(p_decided_by), ''), 'admin'),
        decided_at = v_now,
        decision_note = v_clean_note
    where id = p_id
    returning * into v_req;

    if p_decision in ('approved', 'converted') then
        update public.payment_intents
        set status = 'fulfilled',
            payment_request_id = coalesce(payment_request_id, v_req.id)
        where payment_request_id = v_req.id
           or (v_req.intent_code is not null and code = v_req.intent_code);
    end if;

    return jsonb_build_object(
        'request', to_jsonb(v_req),
        'id', p_id,
        'status', p_decision,
        'plan_id', v_effective_plan,
        'credit_granted', v_credit,
        'units_granted', case when v_effective_plan = 'wallet-topup' or p_decision = 'converted' then v_gross_units else v_bundle_units end,
        'debt_settled', v_debt_paid,
        'paid_until', v_new_paid_until
    );
end;
$$;

revoke all on function public.review_payment_request(uuid, text, text, bigint, text, text) from public;
grant execute on function public.review_payment_request(uuid, text, text, bigint, text, text) to service_role;

-- ============================================================================
-- 10. process_sociabuzz_webhook: supports pass-15, pass-30, ultra-30, wallet-topup,
--     proportional PAYG auto-conversion, email fallback < RM 14.99 -> wallet-topup,
--     bundle stacking & debt settlement
-- ============================================================================
create or replace function public.process_sociabuzz_webhook(
    p_external_id text,
    p_amount numeric,
    p_currency text,
    p_supporter_name text default '',
    p_supporter_email text default '',
    p_message text default '',
    p_intent_code text default null,
    p_raw_payload jsonb default '{}'::jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
    v_now timestamptz := now();
    v_today date := (v_now at time zone 'utc')::date;
    v_ext_id text := left(trim(coalesce(p_external_id, '')), 120);
    v_currency text := upper(trim(coalesce(p_currency, '')));
    v_email text := lower(trim(coalesce(p_supporter_email, '')));
    v_code text := upper(trim(coalesce(p_intent_code, '')));
    v_tolerance numeric(10, 2) := 2.00;
    v_free_daily integer := 6;
    v_paid_daily integer := 15;
    v_coin_quota_units bigint := 250000;
    v_pass_15_quota bigint := 2500000;
    v_pass_30_quota bigint := 5000000;
    v_ultra_30_quota bigint := 15000000;
    v_intent public.payment_intents%rowtype;
    v_has_intent boolean := false;
    v_user_id uuid := null;
    v_plan_id text := null;
    v_expected_myr numeric(10, 2) := null;
    v_days integer := 0;
    v_bundle_units bigint := 0;
    v_gross_units bigint := 0;
    v_debt_paid bigint := 0;
    v_net_units bigint := 0;
    v_existing_req public.payment_requests%rowtype;
    v_req public.payment_requests%rowtype;
    v_user public.user_credits%rowtype;
    v_is_active_pass boolean := false;
    v_current_remaining bigint := 0;
    v_new_paid_until timestamptz;
    v_new_ultra_until timestamptz;
    v_new_balance bigint;
    v_flag_reason text := null;
    v_event_status text := 'unmatched';
begin
    if v_ext_id = '' then
        raise exception 'external_id is required.';
    end if;

    if exists (select 1 from public.sociabuzz_webhook_events where external_id = v_ext_id) then
        return jsonb_build_object(
            'status', 'duplicate_event',
            'external_id', v_ext_id
        );
    end if;

    select
        coalesce(sociabuzz_tolerance_myr, 2.00),
        coalesce(free_daily_credits, 6),
        coalesce(paid_daily_credits, 15),
        coalesce(coin_quota_units, 250000),
        coalesce(pass_15_quota, 2500000),
        coalesce(pass_30_quota, 5000000),
        coalesce(ultra_30_quota, 15000000)
    into
        v_tolerance,
        v_free_daily,
        v_paid_daily,
        v_coin_quota_units,
        v_pass_15_quota,
        v_pass_30_quota,
        v_ultra_30_quota
    from public.app_settings
    where id = 1;

    -- 1. Primary match: OM-XXXXXX payment intent code.
    if v_code <> '' then
        select * into v_intent
        from public.payment_intents
        where code = v_code
        for update;

        if found then
            v_has_intent := true;
            v_user_id := v_intent.user_id;
            v_plan_id := v_intent.plan_id;
            v_expected_myr := v_intent.expected_myr;

            if v_intent.status = 'fulfilled' then
                insert into public.sociabuzz_webhook_events (
                    external_id, event_status, amount_raw, currency, supporter_name,
                    supporter_email, message, intent_code, matched_user_id,
                    payment_request_id, raw_payload
                ) values (
                    v_ext_id, 'duplicate_already_approved', p_amount, v_currency,
                    p_supporter_name, v_email, p_message, v_code, v_user_id,
                    v_intent.payment_request_id, p_raw_payload
                );
                return jsonb_build_object(
                    'status', 'duplicate_already_approved',
                    'external_id', v_ext_id,
                    'intent_code', v_code
                );
            end if;
        end if;
    end if;

    -- 2. Fallback match: supporter email -> auth.users.
    if v_user_id is null and v_email <> '' then
        select id into v_user_id
        from auth.users
        where lower(email) = v_email
        limit 1;

        if v_user_id is not null then
            select * into v_intent
            from public.payment_intents
            where user_id = v_user_id
              and status = 'pending'
              and expires_at > v_now
            order by created_at desc
            limit 1
            for update;

            if found then
                v_has_intent := true;
                v_code := v_intent.code;
                v_plan_id := v_intent.plan_id;
                v_expected_myr := v_intent.expected_myr;
            elsif v_currency = 'MYR' and p_amount is not null then
                if p_amount >= (89.00 - v_tolerance) then
                    v_plan_id := 'ultra-30';
                    v_expected_myr := 89.00;
                elsif p_amount >= (29.00 - v_tolerance) then
                    v_plan_id := 'pass-30';
                    v_expected_myr := 29.00;
                elsif p_amount >= (14.99 - v_tolerance) then
                    v_plan_id := 'pass-15';
                    v_expected_myr := 14.99;
                else
                    -- Payments below RM 14.99 without an intent code auto-credit as PAYG wallet-topup.
                    v_plan_id := 'wallet-topup';
                    v_expected_myr := 1.00;
                end if;
            else
                v_plan_id := 'wallet-topup';
                v_expected_myr := 1.00;
            end if;
        end if;
    end if;

    if v_user_id is null then
        insert into public.sociabuzz_webhook_events (
            external_id, event_status, amount_raw, currency, supporter_name,
            supporter_email, message, intent_code, raw_payload
        ) values (
            v_ext_id, 'unmatched', p_amount, v_currency, p_supporter_name,
            v_email, p_message, nullif(v_code, ''), p_raw_payload
        );
        return jsonb_build_object(
            'status', 'unmatched',
            'external_id', v_ext_id
        );
    end if;

    -- 3. Dedup against already-approved/converted manual payment_requests for the same reference.
    select * into v_existing_req
    from public.payment_requests
    where lower(trim(reference)) = lower(v_ext_id)
    for update;

    if found and v_existing_req.status in ('approved', 'converted') then
        if v_has_intent then
            update public.payment_intents
            set status = 'fulfilled', payment_request_id = v_existing_req.id
            where id = v_intent.id;
        end if;
        insert into public.sociabuzz_webhook_events (
            external_id, event_status, amount_raw, currency, supporter_name,
            supporter_email, message, intent_code, matched_user_id,
            payment_request_id, raw_payload
        ) values (
            v_ext_id, 'duplicate_already_approved', p_amount, v_currency,
            p_supporter_name, v_email, p_message, nullif(v_code, ''), v_user_id,
            v_existing_req.id, p_raw_payload
        );
        return jsonb_build_object(
            'status', 'duplicate_already_approved',
            'external_id', v_ext_id,
            'payment_request_id', v_existing_req.id
        );
    end if;

    -- 4. Validate currency & amount.
    if v_currency <> 'MYR' then
        v_flag_reason := format('Non-MYR payment (%s %s) for %s — manual review required', coalesce(p_amount::text, '?'), coalesce(nullif(v_currency, ''), 'UNKNOWN'), v_plan_id);
        v_event_status := 'flagged_currency';
    elsif v_plan_id = 'wallet-topup' then
        if p_amount is null or p_amount < 1.00 then
            v_flag_reason := format('PAYG top-up below RM 1.00: paid MYR %s — manual review required', coalesce(to_char(p_amount, 'FM999999990.00'), '0.00'));
            v_event_status := 'flagged_underpaid';
        end if;
    elsif p_amount is null or p_amount < (v_expected_myr - v_tolerance) then
        v_flag_reason := format(
            'Underpaid for %s: paid MYR %s (expected MYR %s, tolerance RM %s) — review or convert to PAYG',
            v_plan_id,
            coalesce(to_char(p_amount, 'FM999999990.00'), '0.00'),
            to_char(v_expected_myr, 'FM999999990.00'),
            to_char(v_tolerance, 'FM999999990.00')
        );
        v_event_status := 'flagged_underpaid';
    end if;

    if v_flag_reason is not null then
        if v_existing_req.id is not null and v_existing_req.status = 'pending' then
            update public.payment_requests
            set note = left(v_flag_reason, 500),
                intent_code = coalesce(intent_code, nullif(v_code, ''))
            where id = v_existing_req.id
            returning * into v_req;
        else
            insert into public.payment_requests (
                user_id, plan_id, amount_myr, reference, note, receipt_path,
                status, source, intent_code
            ) values (
                v_user_id, v_plan_id, greatest(0, coalesce(p_amount, 0)), v_ext_id,
                left(v_flag_reason, 500), '', 'pending', 'sociabuzz_webhook', nullif(v_code, '')
            )
            returning * into v_req;
        end if;

        insert into public.sociabuzz_webhook_events (
            external_id, event_status, amount_raw, currency, supporter_name,
            supporter_email, message, intent_code, matched_user_id,
            payment_request_id, raw_payload
        ) values (
            v_ext_id, v_event_status, p_amount, v_currency, p_supporter_name,
            v_email, p_message, nullif(v_code, ''), v_user_id, v_req.id, p_raw_payload
        );

        return jsonb_build_object(
            'status', v_event_status,
            'external_id', v_ext_id,
            'payment_request_id', v_req.id,
            'reason', v_flag_reason
        );
    end if;

    -- 5. Valid payment! Lock user_credits and grant units/pass atomically.
    insert into public.user_credits (user_id, plan, balance, wallet_credit, last_reset_date, updated_at)
    values (v_user_id, 'free', v_free_daily, 0, v_today, v_now)
    on conflict (user_id) do nothing;

    select * into v_user
    from public.user_credits
    where user_id = v_user_id
    for update;

    if v_existing_req.id is null then
        select * into v_existing_req
        from public.payment_requests
        where user_id = v_user_id
          and status = 'pending'
          and plan_id = v_plan_id
          and created_at >= v_now - interval '6 hours'
        order by created_at desc
        limit 1
        for update;
    end if;

    if v_plan_id = 'wallet-topup' then
        v_gross_units := floor(p_amount * v_coin_quota_units)::bigint;
        v_debt_paid := least(v_user.debt_units, v_gross_units);
        v_net_units := v_gross_units - v_debt_paid;
        v_new_paid_until := v_user.paid_until;

        update public.user_credits
        set quota_wallet = quota_wallet + v_net_units,
            debt_units = debt_units - v_debt_paid,
            has_paid = true,
            updated_at = v_now
        where user_id = v_user_id;

        if v_existing_req.id is not null and v_existing_req.status = 'pending' then
            update public.payment_requests
            set status = 'approved',
                credit_granted = greatest(1, floor(p_amount)::bigint),
                decided_by = 'sociabuzz_webhook',
                decided_at = v_now,
                decision_note = format('Auto-approved PAYG top-up via SociaBuzz (%s, MYR %s -> +%s units)', v_ext_id, to_char(p_amount, 'FM999999990.00'), v_gross_units),
                intent_code = coalesce(intent_code, nullif(v_code, ''))
            where id = v_existing_req.id
            returning * into v_req;
        else
            insert into public.payment_requests (
                user_id, plan_id, amount_myr, reference, note, receipt_path,
                status, credit_granted, decided_by, decided_at, decision_note,
                source, intent_code
            ) values (
                v_user_id, 'wallet-topup', p_amount, v_ext_id,
                left(coalesce(nullif(trim(p_message), ''), 'SociaBuzz PAYG top-up'), 500),
                '', 'approved', greatest(1, floor(p_amount)::bigint), 'sociabuzz_webhook', v_now,
                format('Auto-approved PAYG top-up via SociaBuzz (MYR %s -> +%s units)', to_char(p_amount, 'FM999999990.00'), v_gross_units),
                'sociabuzz_webhook', nullif(v_code, '')
            )
            returning * into v_req;
        end if;

        insert into public.credit_ledger (
            user_id, kind, daily_delta, wallet_delta, coin_delta, unit_delta, reference, note
        )
        values (
            v_user_id,
            'payment_convert',
            0,
            0,
            0,
            v_gross_units,
            'sociabuzz:' || v_ext_id,
            case
                when v_debt_paid > 0 then format('Auto PAYG top-up via SociaBuzz (MYR %s): +%s units (%s debt settled, +%s wallet)', to_char(p_amount, 'FM999999990.00'), v_gross_units, v_debt_paid, v_net_units)
                else format('Auto PAYG top-up via SociaBuzz (MYR %s): +%s units', to_char(p_amount, 'FM999999990.00'), v_gross_units)
            end
        );
    else
        if v_plan_id = 'ultra-30' then
            v_days := 30;
            v_bundle_units := v_ultra_30_quota;
        elsif v_plan_id = 'pass-30' then
            v_days := 30;
            v_bundle_units := v_pass_30_quota;
        else
            v_plan_id := 'pass-15';
            v_days := 15;
            v_bundle_units := v_pass_15_quota;
        end if;

        v_is_active_pass := (v_user.ultra_until is not null and v_user.ultra_until > v_now)
            or (v_user.paid_until is not null and v_user.paid_until > v_now);
        v_current_remaining := case when v_is_active_pass then greatest(0, v_user.pass_quota_remaining) else 0 end;

        v_debt_paid := least(v_user.debt_units, v_bundle_units);
        v_net_units := v_bundle_units - v_debt_paid;

        if v_plan_id = 'ultra-30' then
            v_new_ultra_until := greatest(coalesce(v_user.ultra_until, v_now), v_now) + make_interval(days => v_days);
            v_new_paid_until := greatest(coalesce(v_user.paid_until, v_now), v_new_ultra_until);
            v_new_balance := greatest(v_user.balance, v_paid_daily * 10);

            update public.user_credits
            set plan = 'ultra',
                ultra_until = v_new_ultra_until,
                paid_until = v_new_paid_until,
                has_paid = true,
                pass_quota_remaining = v_current_remaining + v_net_units,
                pass_quota_total = v_current_remaining + v_bundle_units,
                debt_units = debt_units - v_debt_paid,
                balance = v_new_balance,
                last_reset_date = v_today,
                updated_at = v_now
            where user_id = v_user_id;
        else
            v_new_paid_until := greatest(coalesce(v_user.paid_until, v_now), v_now) + make_interval(days => v_days);
            v_new_balance := greatest(v_user.balance, v_paid_daily);

            update public.user_credits
            set plan = case when ultra_until is not null and ultra_until > v_now then 'ultra' else 'paid' end,
                paid_until = v_new_paid_until,
                has_paid = true,
                pass_quota_remaining = v_current_remaining + v_net_units,
                pass_quota_total = v_current_remaining + v_bundle_units,
                debt_units = debt_units - v_debt_paid,
                balance = v_new_balance,
                last_reset_date = v_today,
                updated_at = v_now
            where user_id = v_user_id;
        end if;

        if v_existing_req.id is not null and v_existing_req.status = 'pending' then
            update public.payment_requests
            set status = 'approved',
                credit_granted = 0,
                decided_by = 'sociabuzz_webhook',
                decided_at = v_now,
                decision_note = format('Auto-approved %s via SociaBuzz (%s, MYR %s, +%s units)', v_plan_id, v_ext_id, to_char(p_amount, 'FM999999990.00'), v_bundle_units),
                intent_code = coalesce(intent_code, nullif(v_code, ''))
            where id = v_existing_req.id
            returning * into v_req;
        else
            insert into public.payment_requests (
                user_id, plan_id, amount_myr, reference, note, receipt_path,
                status, credit_granted, decided_by, decided_at, decision_note,
                source, intent_code
            ) values (
                v_user_id, v_plan_id, p_amount, v_ext_id,
                left(coalesce(nullif(trim(p_message), ''), 'SociaBuzz auto-payment'), 500),
                '', 'approved', 0, 'sociabuzz_webhook', v_now,
                format('Auto-approved %s via SociaBuzz (MYR %s, +%s units)', v_plan_id, to_char(p_amount, 'FM999999990.00'), v_bundle_units),
                'sociabuzz_webhook', nullif(v_code, '')
            )
            returning * into v_req;
        end if;

        insert into public.credit_ledger (
            user_id, kind, daily_delta, wallet_delta, coin_delta, unit_delta, reference, note
        )
        values (
            v_user_id,
            'topup',
            v_new_balance - v_user.balance,
            0,
            0,
            v_bundle_units,
            'sociabuzz:' || v_ext_id,
            case
                when v_debt_paid > 0 then format('Auto-approved %s via SociaBuzz (+%s days, +%s units, %s debt settled)', v_plan_id, v_days, v_net_units, v_debt_paid)
                else format('Auto-approved %s via SociaBuzz (+%s days, +%s units)', v_plan_id, v_days, v_bundle_units)
            end
        );
    end if;

    if v_has_intent then
        update public.payment_intents
        set status = 'fulfilled',
            payment_request_id = v_req.id
        where id = v_intent.id;
    end if;

    insert into public.sociabuzz_webhook_events (
        external_id, event_status, amount_raw, currency, supporter_name,
        supporter_email, message, intent_code, matched_user_id,
        payment_request_id, raw_payload
    ) values (
        v_ext_id, 'auto_approved', p_amount, v_currency, p_supporter_name,
        v_email, p_message, nullif(v_code, ''), v_user_id, v_req.id, p_raw_payload
    );

    return jsonb_build_object(
        'status', 'auto_approved',
        'external_id', v_ext_id,
        'user_id', v_user_id,
        'plan_id', v_plan_id,
        'paid_until', v_new_paid_until,
        'units_granted', case when v_plan_id = 'wallet-topup' then v_gross_units else v_bundle_units end,
        'debt_settled', v_debt_paid,
        'payment_request_id', v_req.id
    );
end;
$$;

revoke all on function public.process_sociabuzz_webhook(text, numeric, text, text, text, text, text, jsonb) from public;
grant execute on function public.process_sociabuzz_webhook(text, numeric, text, text, text, text, text, jsonb) to service_role;

-- ============================================================================
-- 11. admin_set_pass: grant/stack bundle units on admin pass grant, clear on revoke
-- ============================================================================
create or replace function public.admin_set_pass(
    p_user_id uuid,
    p_days integer default 0,
    p_note text default null,
    p_actor text default 'admin',
    p_paid_until timestamptz default null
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
    v_row public.user_credits%rowtype;
    v_new_paid_until timestamptz;
    v_new_balance integer;
    v_is_grant boolean;
    v_is_active_pass boolean;
    v_current_remaining bigint := 0;
    v_grant_units bigint := 0;
begin
    select
        coalesce(free_daily_credits, 6),
        coalesce(paid_daily_credits, 15),
        coalesce(pass_15_quota, 2500000),
        coalesce(pass_30_quota, 5000000)
    into v_free_daily, v_paid_daily, v_pass_15_quota, v_pass_30_quota
    from public.app_settings where id = 1;

    insert into public.user_credits (user_id, plan, balance, wallet_credit, last_reset_date, updated_at)
    values (p_user_id, 'free', v_free_daily, 0, v_today, v_now)
    on conflict (user_id) do nothing;

    select * into v_row
    from public.user_credits
    where user_id = p_user_id
    for update;

    v_is_grant := (p_paid_until is not null) or (coalesce(p_days, 0) > 0);
    v_is_active_pass := (v_row.ultra_until is not null and v_row.ultra_until > v_now)
        or (v_row.paid_until is not null and v_row.paid_until > v_now);
    v_current_remaining := case when v_is_active_pass then greatest(0, v_row.pass_quota_remaining) else 0 end;

    if v_is_grant then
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
        set plan = 'paid',
            paid_until = v_new_paid_until,
            has_paid = true,
            balance = v_new_balance,
            pass_quota_remaining = v_current_remaining + v_grant_units,
            pass_quota_total = v_current_remaining + v_grant_units,
            last_reset_date = v_today,
            updated_at = v_now
        where user_id = p_user_id;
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
            p_note,
            case
                when p_paid_until is not null then format('Granted paid pass until %s (+%s units)', to_char(p_paid_until at time zone 'utc', 'YYYY-MM-DD HH24:MI UTC'), v_grant_units)
                when coalesce(p_days, 0) > 0 then format('Granted +%s pass days (+%s units)', p_days, v_grant_units)
                else 'Revoked paid pass'
            end
        )), 500)
    );

    return to_jsonb(v_row);
end;
$$;

revoke all on function public.admin_set_pass(uuid, integer, text, text, timestamptz) from public;
grant execute on function public.admin_set_pass(uuid, integer, text, text, timestamptz) to service_role;
