-- Ultra 30-day tier (RM 199 / 30 days — 10x daily quota, 10x turns, +30 upfront Wallet Coins).
-- Adds `ultra-30` plan support across user_credits, payment_requests, payment_intents,
-- sociabuzz webhook auto-grant, manual receipt approval, and daily credit/quota sync.

-- 1. Track Ultra expiry window on user_credits alongside paid_until.
alter table public.user_credits
    add column if not exists ultra_until timestamptz;

-- 2. Allow 'ultra-30' in payment_requests and payment_intents plan_id checks.
alter table public.payment_requests
    drop constraint if exists payment_requests_plan_id_check;

alter table public.payment_requests
    add constraint payment_requests_plan_id_check
    check (plan_id in ('pass-15', 'pass-30', 'ultra-30', 'wallet-topup'));

alter table public.payment_intents
    drop constraint if exists payment_intents_plan_id_check;

alter table public.payment_intents
    add constraint payment_intents_plan_id_check
    check (plan_id in ('pass-15', 'pass-30', 'ultra-30', 'wallet-topup'));

-- 3. Update submit_payment_request to accept 'ultra-30' (RM 199, 95% floor = RM 189.05).
create or replace function public.submit_payment_request(
    p_user_id uuid,
    p_plan_id text,
    p_amount_myr numeric,
    p_reference text,
    p_note text,
    p_receipt_path text
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
    v_ref text := trim(coalesce(p_reference, ''));
    v_note text := left(trim(coalesce(p_note, '')), 500);
    v_path text := trim(coalesce(p_receipt_path, ''));
    v_min_amount numeric(10, 2);
    v_pending_count integer;
    v_existing_id uuid;
    v_inserted public.payment_requests%rowtype;
begin
    if p_user_id is null then
        raise exception 'Authentication required';
    end if;

    if p_plan_id = 'pass-15' then
        v_min_amount := 14.24;
    elsif p_plan_id = 'pass-30' then
        v_min_amount := 27.55;
    elsif p_plan_id = 'ultra-30' then
        v_min_amount := 189.05;
    elsif p_plan_id = 'wallet-topup' then
        v_min_amount := 0.01;
    else
        raise exception 'Invalid plan. Choose pass-15, pass-30, ultra-30, or wallet-topup.';
    end if;

    if char_length(v_ref) < 1 or char_length(v_ref) > 120 then
        raise exception 'Payment reference is required (1-120 characters).';
    end if;

    if p_amount_myr is null or p_amount_myr < v_min_amount or p_amount_myr > 100000 then
        if p_plan_id = 'wallet-topup' then
            raise exception 'Amount must be greater than 0.';
        else
            raise exception 'Amount must be at least RM % for %.', v_min_amount, p_plan_id;
        end if;
    end if;

    if position(p_user_id::text || '/' in v_path) <> 1 then
        raise exception 'Invalid receipt path.';
    end if;

    perform pg_advisory_xact_lock(hashtext(lower(v_ref)));

    select id into v_existing_id
    from public.payment_requests
    where lower(trim(reference)) = lower(v_ref)
      and status <> 'rejected'
    limit 1;

    if v_existing_id is not null then
        raise exception 'This payment reference has already been submitted.';
    end if;

    select count(*) into v_pending_count
    from public.payment_requests
    where user_id = p_user_id
      and status = 'pending';

    if v_pending_count >= 5 then
        raise exception 'You already have 5 pending receipts awaiting review.';
    end if;

    insert into public.payment_requests (
        user_id, plan_id, amount_myr, reference, note, receipt_path
    )
    values (
        p_user_id, p_plan_id, round(p_amount_myr, 2), v_ref, v_note, v_path
    )
    returning * into v_inserted;

    return to_jsonb(v_inserted);
end;
$$;

-- 4. Update create_or_get_payment_intent to accept 'ultra-30' (expected RM 199.00).
create or replace function public.create_or_get_payment_intent(
    p_user_id uuid,
    p_plan_id text
)
returns public.payment_intents
language plpgsql
security definer
set search_path = public
as $$
declare
    v_now timestamptz := now();
    v_expected numeric(10, 2);
    v_existing public.payment_intents%rowtype;
    v_chars text := 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    v_code text;
    v_i integer;
    v_attempt integer := 0;
begin
    if p_plan_id = 'pass-15' then
        v_expected := 14.99;
    elsif p_plan_id = 'pass-30' then
        v_expected := 29.00;
    elsif p_plan_id = 'ultra-30' then
        v_expected := 199.00;
    elsif p_plan_id = 'wallet-topup' then
        v_expected := 1.00;
    else
        raise exception 'Unsupported plan_id for payment intent: %', p_plan_id;
    end if;

    select * into v_existing
    from public.payment_intents
    where user_id = p_user_id
      and plan_id = p_plan_id
      and status = 'pending'
      and expires_at > v_now + interval '30 minutes'
    order by created_at desc
    limit 1;

    if found then
        return v_existing;
    end if;

    loop
        v_attempt := v_attempt + 1;
        if v_attempt > 20 then
            raise exception 'Failed to generate unique payment intent code.';
        end if;
        v_code := 'OM-';
        for v_i in 1..6 loop
            v_code := v_code || substr(v_chars, 1 + floor(random() * length(v_chars))::integer, 1);
        end loop;

        begin
            insert into public.payment_intents (code, user_id, plan_id, expected_myr, status, expires_at)
            values (v_code, p_user_id, p_plan_id, v_expected, 'pending', v_now + interval '24 hours')
            returning * into v_existing;
            return v_existing;
        exception when unique_violation then
            -- retry with another random code
        end;
    end loop;
end;
$$;

-- 5. Update review_payment_request to support 'ultra-30' (30 days Ultra, +30 Wallet Coins, 10x daily).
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
    v_default_credit bigint := 0;
    v_credit bigint := 0;
    v_paid_daily integer := 15;
    v_free_daily integer := 6;
    v_user public.user_credits%rowtype;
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

    v_effective_plan := v_req.plan_id;
    if p_decision = 'approved' and p_override_plan_id is not null and trim(p_override_plan_id) <> '' then
        if trim(p_override_plan_id) not in ('pass-15', 'pass-30', 'ultra-30') then
            raise exception 'Override plan must be pass-15, pass-30, or ultra-30.';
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
        v_default_credit := 2;
    elsif v_effective_plan = 'pass-30' then
        v_days := 30;
        v_default_credit := 3;
    elsif v_effective_plan = 'ultra-30' then
        v_days := 30;
        v_default_credit := 30;
    elsif v_effective_plan = 'wallet-topup' then
        v_days := 0;
        v_default_credit := greatest(1, floor(v_req.amount_myr)::bigint);
    else
        raise exception 'Unsupported plan_id: %', v_effective_plan;
    end if;

    if p_decision = 'converted' or (p_decision = 'approved' and v_effective_plan = 'wallet-topup') then
        v_credit := least(100000, greatest(0, coalesce(p_credit, 0)));
        if p_decision = 'approved' and v_effective_plan = 'wallet-topup' and p_credit is null then
            v_credit := v_default_credit;
        end if;
        if v_credit <= 0 then
            raise exception 'Please enter a positive number of coins to credit.';
        end if;

        select coalesce(free_daily_credits, 6) into v_free_daily
        from public.app_settings where id = 1;

        insert into public.user_credits (user_id, plan, balance, wallet_credit, last_reset_date, updated_at)
        values (v_req.user_id, 'free', v_free_daily, 0, v_today, v_now)
        on conflict (user_id) do nothing;

        select * into v_user
        from public.user_credits
        where user_id = v_req.user_id
        for update;

        update public.user_credits
        set wallet_credit = wallet_credit + v_credit,
            updated_at = v_now
        where user_id = v_req.user_id;

        v_new_paid_until := v_user.paid_until;

        insert into public.credit_ledger (user_id, kind, daily_delta, wallet_delta, reference, note)
        values (
            v_req.user_id,
            'payment_convert',
            0,
            v_credit,
            'receipt:' || v_req.id::text,
            case
                when v_clean_note <> '' then format('Converted payment (%s) to +%s wallet coins: %s', v_effective_plan, v_credit, v_clean_note)
                else format('Converted payment (%s) to +%s wallet coins', v_effective_plan, v_credit)
            end
        );
    elsif p_decision = 'approved' then
        v_credit := least(100000, greatest(0, coalesce(p_credit, v_default_credit)));

        select coalesce(free_daily_credits, 6), coalesce(paid_daily_credits, 15)
        into v_free_daily, v_paid_daily
        from public.app_settings
        where id = 1;

        insert into public.user_credits (user_id, plan, balance, wallet_credit, last_reset_date, updated_at)
        values (v_req.user_id, 'free', v_free_daily, 0, v_today, v_now)
        on conflict (user_id) do nothing;

        select * into v_user
        from public.user_credits
        where user_id = v_req.user_id
        for update;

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
                balance = v_new_balance,
                last_reset_date = v_today,
                updated_at = v_now
            where user_id = v_req.user_id;
        end if;

        insert into public.credit_ledger (user_id, kind, daily_delta, wallet_delta, reference, note)
        values (
            v_req.user_id,
            'topup',
            v_new_balance - v_user.balance,
            v_credit,
            'receipt:' || v_req.id::text,
            format('Approved %s (+%s days, +%s wallet credit)', v_effective_plan, v_days, v_credit)
        );
    end if;

    update public.payment_requests
    set status = p_decision,
        plan_id = v_effective_plan,
        credit_granted = v_credit,
        decision_note = v_clean_note,
        decided_by = left(coalesce(p_decided_by, 'admin'), 120),
        decided_at = v_now
    where id = p_id;

    return jsonb_build_object(
        'id', p_id,
        'status', p_decision,
        'plan_id', v_effective_plan,
        'credit_granted', v_credit,
        'paid_until', v_new_paid_until
    );
end;
$$;

-- 6. Update sync_user_daily_credits to recognize active Ultra tier (10x daily quota, tokens, and turns).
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
    v_free_daily_quota bigint := 150000;
    v_paid_daily_quota bigint := 500000;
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
    v_daily_quota_limit bigint := 150000;
    v_max_steps integer := 40;
begin
    select
        coalesce(free_daily_credits, 6),
        coalesce(paid_daily_credits, 15),
        coalesce(free_daily_token_cap, 100000),
        coalesce(paid_daily_token_cap, 400000),
        coalesce(free_daily_quota_units, 150000),
        coalesce(paid_daily_quota_units, 500000),
        coalesce(coin_quota_units, 500000),
        coalesce(free_max_steps_per_prompt, 40),
        coalesce(paid_max_steps_per_prompt, 70),
        coalesce(payment_link, 'https://sociabuzz.com/minetallestmc/tribe'),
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

    v_is_ultra := (v_row.ultra_until is not null and v_row.ultra_until > v_now);
    v_is_paid := v_is_ultra or (v_row.paid_until is not null and v_row.paid_until > v_now);
    v_effective_plan := case when v_is_ultra then 'ultra' when v_is_paid then 'paid' else 'free' end;
    v_daily_limit := case when v_is_ultra then v_paid_daily * 10 when v_is_paid then v_paid_daily else v_free_daily end;
    v_daily_token_limit := case when v_is_ultra then v_paid_daily_tokens * 10 when v_is_paid then v_paid_daily_tokens else v_free_daily_tokens end;
    v_daily_quota_limit := case when v_is_ultra then v_paid_daily_quota * 10 when v_is_paid then v_paid_daily_quota else v_free_daily_quota end;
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
