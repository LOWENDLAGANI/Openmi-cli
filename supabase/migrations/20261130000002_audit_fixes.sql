-- Audit fixes:
-- 1. Respect p_allow_wallet in record_token_usage so quota_wallet is never drained without consent.
-- 2. Record -v_from_wallet in credit_ledger.wallet_delta for token_charge rows so overage is visible.
-- 3. Allow 'wallet-topup' in payment_intents, auto-credit coins for wallet-topup intents, and
--    require an active payment_intent before auto-granting passes on email fallback.

-- 1 & 2. Update record_token_usage to require p_allow_wallet and log non-zero wallet_delta.
drop function if exists public.record_token_usage(uuid, bigint, numeric);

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

revoke all on function public.record_token_usage(uuid, bigint, numeric, boolean) from public;
grant execute on function public.record_token_usage(uuid, bigint, numeric, boolean) to service_role;

-- 3. Allow wallet-topup in payment_intents and prevent email fallback from mis-granting passes.
alter table public.payment_intents
    drop constraint if exists payment_intents_plan_id_check;

alter table public.payment_intents
    add constraint payment_intents_plan_id_check
    check (plan_id in ('pass-15', 'pass-30', 'wallet-topup'));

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

revoke all on function public.create_or_get_payment_intent(uuid, text) from public;
grant execute on function public.create_or_get_payment_intent(uuid, text) to service_role;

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
    v_intent public.payment_intents%rowtype;
    v_has_intent boolean := false;
    v_user_id uuid := null;
    v_plan_id text := null;
    v_expected_myr numeric(10, 2) := null;
    v_days integer := 0;
    v_upfront_credit bigint := 0;
    v_existing_req public.payment_requests%rowtype;
    v_req public.payment_requests%rowtype;
    v_user public.user_credits%rowtype;
    v_new_paid_until timestamptz;
    v_new_balance bigint;
    v_flag_reason text := null;
    v_event_status text := 'unmatched';
begin
    if v_ext_id = '' then
        raise exception 'external_id is required.';
    end if;

    -- 1. Idempotency check
    if exists (select 1 from public.sociabuzz_webhook_events where external_id = v_ext_id) then
        return jsonb_build_object(
            'status', 'duplicate_event',
            'external_id', v_ext_id
        );
    end if;

    select
        coalesce(sociabuzz_tolerance_myr, 2.00),
        coalesce(free_daily_credits, 6),
        coalesce(paid_daily_credits, 15)
    into v_tolerance, v_free_daily, v_paid_daily
    from public.app_settings
    where id = 1;

    -- 2. Primary match: OM-XXXXXX payment intent code.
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

    -- 3. Fallback match: supporter email -> auth.users.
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
            else
                -- Without an explicit payment intent, do not guess pass vs wallet-topup;
                -- flag for manual admin review so wallet top-ups are never mis-granted as passes.
                v_plan_id := 'wallet-topup';
                v_flag_reason := format(
                    'No active payment intent for %s (paid %s %s) — manual review required to grant pass or wallet coins',
                    v_email,
                    coalesce(nullif(v_currency, ''), 'UNKNOWN'),
                    coalesce(to_char(p_amount, 'FM999999990.00'), '?')
                );
                v_event_status := 'flagged_no_intent';
            end if;
        end if;
    end if;

    -- If still unmatched, log for auditing and return.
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

    -- 4. Dedup against already-approved/converted manual payment_requests for the same reference.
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

    -- 5. Validate currency & amount (with configurable tolerance for passes).
    if v_flag_reason is null then
        if v_currency <> 'MYR' then
            v_flag_reason := format('Non-MYR payment (%s %s) for %s — manual review required', coalesce(p_amount::text, '?'), coalesce(nullif(v_currency, ''), 'UNKNOWN'), v_plan_id);
            v_event_status := 'flagged_currency';
        elsif v_plan_id = 'wallet-topup' then
            if p_amount is null or p_amount < 1.00 then
                v_flag_reason := format('Wallet top-up amount too small (MYR %s) — manual review required', coalesce(to_char(p_amount, 'FM999999990.00'), '0.00'));
                v_event_status := 'flagged_underpaid';
            end if;
        elsif p_amount is null or p_amount < (v_expected_myr - v_tolerance) then
            v_flag_reason := format(
                'Underpaid for %s: paid MYR %s (expected MYR %s, tolerance RM %s) — approve as pass-15 or reject',
                v_plan_id,
                coalesce(to_char(p_amount, 'FM999999990.00'), '0.00'),
                to_char(v_expected_myr, 'FM999999990.00'),
                to_char(v_tolerance, 'FM999999990.00')
            );
            v_event_status := 'flagged_underpaid';
        end if;
    end if;

    -- If flagged, create/update a pending payment_request for admin review.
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

    -- 6. Valid payment! Handle wallet-topup vs pass-15/pass-30.
    insert into public.user_credits (user_id, plan, balance, wallet_credit, last_reset_date, updated_at)
    values (v_user_id, 'free', v_free_daily, 0, v_today, v_now)
    on conflict (user_id) do nothing;

    select * into v_user
    from public.user_credits
    where user_id = v_user_id
    for update;

    if v_plan_id = 'wallet-topup' then
        v_days := 0;
        v_upfront_credit := least(100000, greatest(1, floor(p_amount)::bigint));
        v_new_paid_until := v_user.paid_until;
        v_new_balance := v_user.balance;

        update public.user_credits
        set wallet_credit = wallet_credit + v_upfront_credit,
            updated_at = v_now
        where user_id = v_user_id;
    else
        if v_plan_id = 'pass-30' then
            v_days := 30;
            v_upfront_credit := 3;
        else
            v_plan_id := 'pass-15';
            v_days := 15;
            v_upfront_credit := 2;
        end if;

        v_new_paid_until := greatest(coalesce(v_user.paid_until, v_now), v_now) + make_interval(days => v_days);
        v_new_balance := greatest(v_user.balance, v_paid_daily);

        update public.user_credits
        set plan = 'paid',
            paid_until = v_new_paid_until,
            has_paid = true,
            wallet_credit = wallet_credit + v_upfront_credit,
            balance = v_new_balance,
            last_reset_date = v_today,
            updated_at = v_now
        where user_id = v_user_id;
    end if;

    -- Check if the user already submitted a pending manual receipt in the last 6 hours for this plan.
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

    if v_existing_req.id is not null and v_existing_req.status = 'pending' then
        update public.payment_requests
        set status = 'approved',
            credit_granted = v_upfront_credit,
            decided_by = 'sociabuzz_webhook',
            decided_at = v_now,
            decision_note = format('Auto-approved via SociaBuzz webhook (%s, MYR %s)', v_ext_id, to_char(p_amount, 'FM999999990.00')),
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
            '', 'approved', v_upfront_credit, 'sociabuzz_webhook', v_now,
            format('Auto-approved via SociaBuzz webhook (MYR %s)', to_char(p_amount, 'FM999999990.00')),
            'sociabuzz_webhook', nullif(v_code, '')
        )
        returning * into v_req;
    end if;

    insert into public.credit_ledger (user_id, kind, daily_delta, wallet_delta, reference, note)
    values (
        v_user_id,
        case when v_plan_id = 'wallet-topup' then 'payment_convert' else 'topup' end,
        v_new_balance - v_user.balance,
        v_upfront_credit,
        'sociabuzz:' || v_ext_id,
        case
            when v_plan_id = 'wallet-topup' then format('Auto-approved wallet-topup via SociaBuzz (+%s wallet coins)', v_upfront_credit)
            else format('Auto-approved %s via SociaBuzz (+%s days, +%s wallet credit)', v_plan_id, v_days, v_upfront_credit)
        end
    );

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
        'payment_request_id', v_req.id
    );
end;
$$;

revoke all on function public.process_sociabuzz_webhook(text, numeric, text, text, text, text, text, jsonb) from public;
grant execute on function public.process_sociabuzz_webhook(text, numeric, text, text, text, text, text, jsonb) to service_role;
