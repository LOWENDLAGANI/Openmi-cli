-- SociaBuzz TRIBE/SHOP webhook auto-grant, payment intents, and admin plan-override support.

-- 1. Configurable underpayment tolerance (default RM 2.00) on app_settings.
alter table public.app_settings
    add column if not exists sociabuzz_tolerance_myr numeric(10, 2) not null default 2.00;

-- 2. Track source & intent_code on payment_requests so webhook & manual flows share one source of truth.
alter table public.payment_requests
    add column if not exists source text not null default 'manual',
    add column if not exists intent_code text;

alter table public.payment_requests
    drop constraint if exists payment_requests_source_check;

alter table public.payment_requests
    add constraint payment_requests_source_check
    check (source in ('manual', 'sociabuzz_webhook'));

-- 3. Short-lived payment intents (OM-XXXXXX) for unambiguous user + plan attribution.
create table if not exists public.payment_intents (
    id uuid primary key default gen_random_uuid(),
    code text not null unique,
    user_id uuid not null references auth.users(id) on delete cascade,
    plan_id text not null check (plan_id in ('pass-15', 'pass-30')),
    expected_myr numeric(10, 2) not null,
    status text not null default 'pending' check (status in ('pending', 'fulfilled', 'expired')),
    payment_request_id uuid references public.payment_requests(id) on delete set null,
    created_at timestamptz not null default now(),
    expires_at timestamptz not null default (now() + interval '24 hours')
);

create index if not exists idx_payment_intents_user_status
    on public.payment_intents (user_id, status, created_at desc);

alter table public.payment_intents enable row level security;
revoke all on public.payment_intents from public, anon, authenticated;
grant select on public.payment_intents to authenticated;
grant select, insert, update, delete on public.payment_intents to service_role;

drop policy if exists "users_read_own_payment_intents" on public.payment_intents;
create policy "users_read_own_payment_intents"
    on public.payment_intents
    for select
    to authenticated
    using (auth.uid() = user_id);

-- 4. Webhook event audit & idempotency log (unique on external_id).
create table if not exists public.sociabuzz_webhook_events (
    id uuid primary key default gen_random_uuid(),
    external_id text not null unique,
    event_status text not null,
    amount_raw numeric(12, 2),
    currency text,
    supporter_name text,
    supporter_email text,
    message text,
    intent_code text,
    matched_user_id uuid references auth.users(id) on delete set null,
    payment_request_id uuid references public.payment_requests(id) on delete set null,
    raw_payload jsonb not null default '{}'::jsonb,
    created_at timestamptz not null default now()
);

create index if not exists idx_sociabuzz_events_status_created
    on public.sociabuzz_webhook_events (event_status, created_at desc);

alter table public.sociabuzz_webhook_events enable row level security;
revoke all on public.sociabuzz_webhook_events from public, anon, authenticated;
grant select, insert, update, delete on public.sociabuzz_webhook_events to service_role;

-- 5. RPC: Create or reuse an active OM-XXXXXX payment intent for a user + plan.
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
    else
        raise exception 'Unsupported plan_id for payment intent: %', p_plan_id;
    end if;

    -- Reuse an active pending intent for the same user + plan if still valid.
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

    -- Generate a unique 6-character code prefixed with OM-.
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
            -- Retry on rare collision
        end;
    end loop;
end;
$$;

revoke all on function public.create_or_get_payment_intent(uuid, text) from public;
grant execute on function public.create_or_get_payment_intent(uuid, text) to service_role;

-- 6. Extend review_payment_request with optional p_override_plan_id (e.g. downgrade pass-30 -> pass-15).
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
        if trim(p_override_plan_id) not in ('pass-15', 'pass-30') then
            raise exception 'Override plan must be pass-15 or pass-30.';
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

        v_new_paid_until := greatest(coalesce(v_user.paid_until, v_now), v_now) + make_interval(days => v_days);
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
            format('Approved %s (+%s days, +%s wallet credit)', v_effective_plan, v_days, v_credit)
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

    -- Keep linked payment_intent in sync so delayed webhooks never re-grant.
    if p_decision in ('approved', 'converted') then
        update public.payment_intents
        set status = 'fulfilled',
            payment_request_id = coalesce(payment_request_id, v_req.id)
        where payment_request_id = v_req.id
           or (v_req.intent_code is not null and code = v_req.intent_code);
    end if;

    return jsonb_build_object(
        'request', to_jsonb(v_req),
        'paid_until', v_new_paid_until,
        'credit_granted', v_credit
    );
end;
$$;

revoke all on function public.review_payment_request(uuid, text, text, bigint, text, text) from public;
grant execute on function public.review_payment_request(uuid, text, text, bigint, text, text) to service_role;

-- 7. Atomic RPC: Process an incoming SociaBuzz webhook with full deduplication and tolerance checks.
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

    -- 1. Idempotency check: if we already processed this SociaBuzz transaction ID, exit cleanly.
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
            -- Prefer their most recent pending intent if any.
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
                if p_amount >= (29.00 - v_tolerance) then
                    v_plan_id := 'pass-30';
                    v_expected_myr := 29.00;
                elsif p_amount >= (14.99 - v_tolerance) then
                    v_plan_id := 'pass-15';
                    v_expected_myr := 14.99;
                else
                    v_plan_id := 'pass-15';
                    v_expected_myr := 14.99;
                end if;
            else
                v_plan_id := 'pass-15';
                v_expected_myr := 14.99;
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

    -- 5. Validate currency & amount (with configurable tolerance).
    if v_currency <> 'MYR' then
        v_flag_reason := format('Non-MYR payment (%s %s) for %s — manual review required', coalesce(p_amount::text, '?'), coalesce(nullif(v_currency, ''), 'UNKNOWN'), v_plan_id);
        v_event_status := 'flagged_currency';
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

    -- If flagged (underpaid or non-MYR), create/update a pending payment_request for admin review.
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

    -- 6. Valid payment! Determine pass days & upfront credit.
    if v_plan_id = 'pass-30' then
        v_days := 30;
        v_upfront_credit := 3;
    else
        v_plan_id := 'pass-15';
        v_days := 15;
        v_upfront_credit := 2;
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

    -- Grant the pass atomically on user_credits.
    insert into public.user_credits (user_id, plan, balance, wallet_credit, last_reset_date, updated_at)
    values (v_user_id, 'free', v_free_daily, 0, v_today, v_now)
    on conflict (user_id) do nothing;

    select * into v_user
    from public.user_credits
    where user_id = v_user_id
    for update;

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

    -- Upgrade existing pending receipt OR insert a new approved payment_request.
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
        'topup',
        v_new_balance - v_user.balance,
        v_upfront_credit,
        'sociabuzz:' || v_ext_id,
        format('Auto-approved %s via SociaBuzz (+%s days, +%s wallet credit)', v_plan_id, v_days, v_upfront_credit)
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
