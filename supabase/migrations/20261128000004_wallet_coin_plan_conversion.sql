-- Wallet coin to paid plan conversion, admin payment-to-coin conversion,
-- and flexible wallet coin top-up receipts.

-- 1. Configurable coin costs for subscription passes in app_settings.
alter table public.app_settings
    add column if not exists pass_15_coin_cost integer not null default 15 check (pass_15_coin_cost > 0),
    add column if not exists pass_30_coin_cost integer not null default 29 check (pass_30_coin_cost > 0);

-- 2. Extend payment_requests constraints to support 'wallet-topup' plan and 'converted' status.
alter table public.payment_requests
    drop constraint if exists payment_requests_plan_id_check;

alter table public.payment_requests
    add constraint payment_requests_plan_id_check
    check (plan_id in ('pass-15', 'pass-30', 'wallet-topup'));

alter table public.payment_requests
    drop constraint if exists payment_requests_status_check;

alter table public.payment_requests
    add constraint payment_requests_status_check
    check (status in ('pending', 'approved', 'rejected', 'converted'));

-- 3. Extend credit_ledger.kind check constraint for coin conversions.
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
        'payment_convert'
    ));

-- 4. Update submit_payment_request to allow 'wallet-topup' with any positive amount (> 0).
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
        v_min_amount := 14.99;
    elsif p_plan_id = 'pass-30' then
        v_min_amount := 29.00;
    elsif p_plan_id = 'wallet-topup' then
        v_min_amount := 0.01;
    else
        raise exception 'Invalid plan. Choose pass-15, pass-30, or wallet-topup.';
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

    -- Serialize concurrent submissions for the same reference string.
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

revoke all on function public.submit_payment_request(uuid, text, numeric, text, text, text) from public;
grant execute on function public.submit_payment_request(uuid, text, numeric, text, text, text) to service_role;

-- 5. Update review_payment_request to support 'converted' decision and 'wallet-topup' plan.
create or replace function public.review_payment_request(
    p_id uuid,
    p_decision text,
    p_note text default '',
    p_credit bigint default null,
    p_decided_by text default 'admin'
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
    v_days integer := 0;
    v_default_credit bigint := 0;
    v_credit bigint := 0;
    v_paid_daily integer := 15;
    v_free_daily integer := 6;
    v_user public.user_credits%rowtype;
    v_new_paid_until timestamptz;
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

    if v_req.plan_id = 'pass-15' then
        v_days := 15;
        v_default_credit := 2;
    elsif v_req.plan_id = 'pass-30' then
        v_days := 30;
        v_default_credit := 3;
    elsif v_req.plan_id = 'wallet-topup' then
        v_days := 0;
        v_default_credit := greatest(1, floor(v_req.amount_myr)::bigint);
    else
        raise exception 'Unsupported plan_id: %', v_req.plan_id;
    end if;

    if p_decision = 'converted' or (p_decision = 'approved' and v_req.plan_id = 'wallet-topup') then
        v_credit := least(100000, greatest(0, coalesce(p_credit, 0)));
        if p_decision = 'approved' and v_req.plan_id = 'wallet-topup' and p_credit is null then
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
                when v_clean_note <> '' then format('Converted payment (%s) to +%s wallet coins: %s', v_req.plan_id, v_credit, v_clean_note)
                else format('Converted payment (%s) to +%s wallet coins', v_req.plan_id, v_credit)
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

        v_new_paid_until := greatest(coalesce(v_user.paid_until, v_now), v_now) + make_interval(days => v_days);
        -- Same-day top-up: immediately raise daily balance to paid_daily_credits if below it.
        v_new_balance := greatest(v_user.balance, v_paid_daily);

        update public.user_credits
        set plan = 'paid',
            paid_until = v_new_paid_until,
            has_paid = true,
            wallet_credit = wallet_credit + v_credit,
            balance = v_new_balance,
            last_reset_date = v_today,
            updated_at = v_now
        where user_id = v_req.user_id;

        insert into public.credit_ledger (user_id, kind, daily_delta, wallet_delta, reference, note)
        values (
            v_req.user_id,
            'topup',
            v_new_balance - v_user.balance,
            v_credit,
            'receipt:' || v_req.id::text,
            format('Approved %s (+%s days, +%s wallet credit)', v_req.plan_id, v_days, v_credit)
        );
    else
        v_credit := 0;
    end if;

    update public.payment_requests
    set status = p_decision,
        credit_granted = v_credit,
        decided_by = coalesce(nullif(trim(p_decided_by), ''), 'admin'),
        decided_at = v_now,
        decision_note = v_clean_note
    where id = p_id
    returning * into v_req;

    return jsonb_build_object(
        'request', to_jsonb(v_req),
        'paid_until', v_new_paid_until,
        'credit_granted', v_credit
    );
end;
$$;

revoke all on function public.review_payment_request(uuid, text, text, bigint, text) from public;
grant execute on function public.review_payment_request(uuid, text, text, bigint, text) to service_role;

-- 6. Atomic RPC for users to convert wallet coins into a paid pass (pass-15 or pass-30).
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
    v_cost integer;
    v_days integer;
    v_user public.user_credits%rowtype;
    v_new_paid_until timestamptz;
    v_new_balance bigint;
    v_new_wallet bigint;
begin
    if p_user_id is null then
        raise exception 'Authentication required.';
    end if;

    select
        coalesce(free_daily_credits, 6),
        coalesce(paid_daily_credits, 15),
        coalesce(pass_15_coin_cost, 15),
        coalesce(pass_30_coin_cost, 29)
    into v_free_daily, v_paid_daily, v_pass_15_cost, v_pass_30_cost
    from public.app_settings
    where id = 1;

    if p_plan_id = 'pass-15' then
        v_cost := v_pass_15_cost;
        v_days := 15;
    elsif p_plan_id = 'pass-30' then
        v_cost := v_pass_30_cost;
        v_days := 30;
    else
        raise exception 'Invalid plan. Choose pass-15 or pass-30.';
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

    v_new_wallet := v_user.wallet_credit - v_cost;
    v_new_paid_until := greatest(coalesce(v_user.paid_until, v_now), v_now) + make_interval(days => v_days);
    v_new_balance := greatest(v_user.balance, v_paid_daily);

    update public.user_credits
    set plan = 'paid',
        paid_until = v_new_paid_until,
        has_paid = true,
        wallet_credit = v_new_wallet,
        balance = v_new_balance,
        last_reset_date = v_today,
        updated_at = v_now
    where user_id = p_user_id;

    insert into public.credit_ledger (user_id, kind, daily_delta, wallet_delta, reference, note)
    values (
        p_user_id,
        'coin_convert',
        v_new_balance - v_user.balance,
        -v_cost,
        'convert:' || p_plan_id,
        format('Converted %s wallet coins to %s (+%s days)', v_cost, p_plan_id, v_days)
    );

    return jsonb_build_object(
        'ok', true,
        'plan_id', p_plan_id,
        'days_added', v_days,
        'coins_spent', v_cost,
        'wallet_credit', v_new_wallet,
        'balance', v_new_balance,
        'paid_until', v_new_paid_until,
        'plan', 'paid'
    );
end;
$$;

revoke all on function public.convert_wallet_coins_to_pass(uuid, text) from public;
grant execute on function public.convert_wallet_coins_to_pass(uuid, text) to service_role;
