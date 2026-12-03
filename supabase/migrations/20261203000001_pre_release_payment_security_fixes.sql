-- Pre-release payment, quota, referral, and security fixes:
--
-- 1. redeem_coin_code: grant pass bundle units when bonus_pass_days > 0, lock user_credits
--    with FOR UPDATE, preserve active Ultra plan, settle debt_units, and log coin_delta/unit_delta.
-- 2. trg_user_credits_settle_referral & settle_referral_on_paid: settle referrals for BOTH
--    'paid' and 'ultra' first-time pass activations and log coin_delta in credit_ledger.
-- 3. create_or_get_payment_intent: generate OM-XXXXXX intent codes with CSPRNG bytes
--    (gen_random_bytes) instead of non-cryptographic random().
-- 4. process_sociabuzz_webhook:
--    - Restore flagged_no_intent for MYR >= (14.99 - tolerance) without an active intent so
--      PAYG top-ups are never mis-granted as passes (sub-RM 14.99 still auto-credits PAYG).
--    - Guard against double-crediting when a manual receipt for the same user & amount was
--      already approved/converted within 2 hours under a different reference.
-- 5. convert_coin_to_quota: do NOT set has_paid = true from Wallet Coin conversion so free
--    promo/referral Coins cannot unlock paid_only models for the 1M free starter balance.
-- 6. admin_set_pass: when revoking a pass, preserve has_paid = true if the user has any
--    approved/converted payment_requests (standalone PAYG customers stay unlocked).

-- ============================================================================
-- 1. redeem_coin_code: grant bundle units on bonus_pass_days + lock row + ledger deltas
-- ============================================================================
create or replace function public.redeem_coin_code(
  p_user_id uuid,
  p_code text
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_now timestamptz := now();
  v_today date := (v_now at time zone 'utc')::date;
  v_norm text := upper(trim(coalesce(p_code, '')));
  v_code public.redeem_codes%rowtype;
  v_user_claims integer := 0;
  v_synced jsonb;
  v_is_paid boolean := false;
  v_paid_daily integer := 15;
  v_pass_15_quota bigint := 2500000;
  v_pass_30_quota bigint := 5000000;
  v_user public.user_credits%rowtype;
  v_is_active_pass boolean := false;
  v_current_remaining bigint := 0;
  v_bonus_units bigint := 0;
  v_debt_paid bigint := 0;
  v_net_units bigint := 0;
  v_new_wallet bigint := 0;
  v_new_paid_until timestamptz := null;
  v_new_plan text := 'free';
  v_base_until timestamptz;
begin
  if v_norm = '' then
    return jsonb_build_object('status', 'error', 'error', 'invalid_code', 'message', 'Please enter a redeem code.');
  end if;

  select * into v_code
  from public.redeem_codes
  where upper(code) = v_norm
  for update;

  if not found then
    return jsonb_build_object('status', 'error', 'error', 'not_found', 'message', 'Invalid redeem code.');
  end if;

  if not v_code.is_active then
    return jsonb_build_object('status', 'error', 'error', 'inactive', 'message', 'This code is currently paused.');
  end if;

  if v_code.expires_at is not null and v_code.expires_at <= v_now then
    return jsonb_build_object('status', 'error', 'error', 'expired', 'message', 'This code has expired.');
  end if;

  if v_code.max_uses is not null and v_code.uses_count >= v_code.max_uses then
    return jsonb_build_object('status', 'error', 'error', 'depleted', 'message', 'This code has reached its maximum number of redemptions.');
  end if;

  select count(*)::integer into v_user_claims
  from public.redeem_code_claims
  where code_id = v_code.id and user_id = p_user_id;

  if v_user_claims >= v_code.per_user_limit then
    return jsonb_build_object('status', 'error', 'error', 'already_claimed', 'message', 'You have already claimed this code.');
  end if;

  -- Ensure user_credits row exists and get current tier
  v_synced := public.sync_user_daily_credits(p_user_id);
  v_is_paid := coalesce((v_synced ->> 'is_paid')::boolean, false);

  if v_code.eligible_tier = 'free' and v_is_paid then
    return jsonb_build_object('status', 'error', 'error', 'tier_ineligible', 'message', 'This code is only eligible for Free tier accounts.');
  end if;

  if v_code.eligible_tier = 'paid' and not v_is_paid then
    return jsonb_build_object('status', 'error', 'error', 'tier_ineligible', 'message', 'This code is only eligible for Paid pass accounts.');
  end if;

  select
    coalesce(paid_daily_credits, 15),
    coalesce(pass_15_quota, 2500000),
    coalesce(pass_30_quota, 5000000)
  into v_paid_daily, v_pass_15_quota, v_pass_30_quota
  from public.app_settings
  where id = 1;

  -- Lock user_credits row before applying coins / bonus pass
  select * into v_user
  from public.user_credits
  where user_id = p_user_id
  for update;

  if v_code.bonus_pass_days > 0 then
    v_is_active_pass := (v_user.ultra_until is not null and v_user.ultra_until > v_now)
      or (v_user.paid_until is not null and v_user.paid_until > v_now);
    v_current_remaining := case when v_is_active_pass then greatest(0, v_user.pass_quota_remaining) else 0 end;

    if v_code.bonus_pass_days >= 30 then
      v_bonus_units := v_pass_30_quota;
    elsif v_code.bonus_pass_days >= 15 then
      v_bonus_units := v_pass_15_quota;
    else
      v_bonus_units := greatest(1, round(v_pass_15_quota * (v_code.bonus_pass_days::numeric / 15.0))::bigint);
    end if;

    v_debt_paid := least(v_user.debt_units, v_bonus_units);
    v_net_units := v_bonus_units - v_debt_paid;

    v_base_until := case
      when v_user.paid_until is not null and v_user.paid_until > v_now then v_user.paid_until
      else v_now
    end;
    v_new_paid_until := v_base_until + make_interval(days => v_code.bonus_pass_days);
    v_new_plan := case when v_user.ultra_until is not null and v_user.ultra_until > v_now then 'ultra' else 'paid' end;

    update public.user_credits
    set wallet_credit = wallet_credit + v_code.coins,
        plan = v_new_plan,
        has_paid = true,
        paid_until = v_new_paid_until,
        pass_quota_remaining = v_current_remaining + v_net_units,
        pass_quota_total = v_current_remaining + v_bonus_units,
        debt_units = debt_units - v_debt_paid,
        balance = greatest(balance, v_paid_daily),
        last_reset_date = v_today,
        updated_at = v_now
    where user_id = p_user_id
    returning wallet_credit, paid_until into v_new_wallet, v_new_paid_until;

    perform public.sync_user_daily_credits(p_user_id);
  else
    update public.user_credits
    set wallet_credit = wallet_credit + v_code.coins,
        updated_at = v_now
    where user_id = p_user_id
    returning wallet_credit, paid_until into v_new_wallet, v_new_paid_until;
  end if;

  update public.redeem_codes
  set uses_count = uses_count + 1,
      updated_at = v_now
  where id = v_code.id;

  insert into public.redeem_code_claims (code_id, user_id, coins_granted, bonus_pass_days)
  values (v_code.id, p_user_id, v_code.coins, v_code.bonus_pass_days);

  insert into public.credit_ledger (
    user_id, kind, daily_delta, wallet_delta, coin_delta, unit_delta, reference, note
  )
  values (
    p_user_id,
    'redeem_code',
    0,
    v_code.coins,
    v_code.coins,
    v_bonus_units,
    v_code.code,
    case
      when v_code.note <> '' then 'Redeemed ' || v_code.code || ' (' || v_code.note || ')'
      else 'Redeemed code ' || v_code.code
    end
  );

  return jsonb_build_object(
    'status', 'ok',
    'code', v_code.code,
    'coins_granted', v_code.coins,
    'bonus_pass_days', v_code.bonus_pass_days,
    'units_granted', v_bonus_units,
    'debt_settled', v_debt_paid,
    'wallet_credit', v_new_wallet,
    'paid_until', v_new_paid_until
  );
end;
$$;

revoke all on function public.redeem_coin_code(uuid, text) from public;
grant execute on function public.redeem_coin_code(uuid, text) to service_role;

-- ============================================================================
-- 2. Referral settlement: support 'ultra' first-time pass & write coin_delta
-- ============================================================================
create or replace function public.settle_referral_on_paid(
  p_invitee_id uuid,
  p_trigger text default 'paid_pass'
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_ref public.referrals%rowtype;
  v_enabled boolean := true;
  v_inviter_coins integer := 3;
  v_invitee_coins integer := 3;
begin
  select * into v_ref
  from public.referrals
  where invitee_id = p_invitee_id and status = 'pending'
  for update;

  if not found then
    return jsonb_build_object('settled', false);
  end if;

  select
    coalesce(referral_enabled, true),
    coalesce(referral_inviter_coins, 3),
    coalesce(referral_invitee_coins, 3)
  into v_enabled, v_inviter_coins, v_invitee_coins
  from public.app_settings
  where id = 1;

  if not v_enabled then
    return jsonb_build_object('settled', false, 'reason', 'disabled');
  end if;

  -- Ensure inviter has a user_credits row
  perform public.sync_user_daily_credits(v_ref.inviter_id);

  if v_inviter_coins > 0 then
    update public.user_credits
    set wallet_credit = wallet_credit + v_inviter_coins,
        updated_at = now()
    where user_id = v_ref.inviter_id;

    insert into public.credit_ledger (
      user_id, kind, daily_delta, wallet_delta, coin_delta, unit_delta, reference, note
    )
    values (
      v_ref.inviter_id,
      'referral_bonus',
      0,
      v_inviter_coins,
      v_inviter_coins,
      0,
      v_ref.code,
      'Invite commission: your invited friend upgraded to Paid (+' || v_inviter_coins || ' Coins)'
    );
  end if;

  if v_invitee_coins > 0 then
    update public.user_credits
    set wallet_credit = wallet_credit + v_invitee_coins,
        updated_at = now()
    where user_id = v_ref.invitee_id;

    insert into public.credit_ledger (
      user_id, kind, daily_delta, wallet_delta, coin_delta, unit_delta, reference, note
    )
    values (
      v_ref.invitee_id,
      'referral_bonus',
      0,
      v_invitee_coins,
      v_invitee_coins,
      0,
      v_ref.code,
      'Invite welcome bonus: upgraded to Paid via ' || v_ref.code || ' (+' || v_invitee_coins || ' Coins)'
    );
  end if;

  update public.referrals
  set status = 'rewarded',
      inviter_coins_granted = v_inviter_coins,
      invitee_coins_granted = v_invitee_coins,
      rewarded_at = now()
  where id = v_ref.id;

  return jsonb_build_object(
    'settled', true,
    'inviter_coins', v_inviter_coins,
    'invitee_coins', v_invitee_coins,
    'trigger', p_trigger
  );
end;
$$;

revoke all on function public.settle_referral_on_paid(uuid, text) from public;
grant execute on function public.settle_referral_on_paid(uuid, text) to service_role;

create or replace function public.trg_user_credits_settle_referral()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if NEW.plan in ('paid', 'ultra') and (
    (NEW.paid_until is not null and NEW.paid_until > now())
    or (NEW.ultra_until is not null and NEW.ultra_until > now())
  ) then
    perform public.settle_referral_on_paid(NEW.user_id, 'user_credits_' || NEW.plan);
  end if;
  return NEW;
end;
$$;

drop trigger if exists trg_settle_referral_on_paid on public.user_credits;
create trigger trg_settle_referral_on_paid
  after insert or update of plan, paid_until, ultra_until on public.user_credits
  for each row
  execute function public.trg_user_credits_settle_referral();

-- ============================================================================
-- 3. create_or_get_payment_intent: CSPRNG code generation via gen_random_bytes
-- ============================================================================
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
    v_rand bytea;
    v_code text;
    v_i integer;
    v_attempt integer := 0;
begin
    if p_plan_id = 'pass-15' then
        v_expected := 14.99;
    elsif p_plan_id = 'pass-30' then
        v_expected := 29.00;
    elsif p_plan_id = 'ultra-30' then
        v_expected := 89.00;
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
        v_rand := extensions.gen_random_bytes(6);
        v_code := 'OM-';
        for v_i in 0..5 loop
            v_code := v_code || substr(v_chars, 1 + (get_byte(v_rand, v_i) % length(v_chars)), 1);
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

-- ============================================================================
-- 4. process_sociabuzz_webhook: safe email fallback + duplicate-approval guard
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
    v_recent_manual public.payment_requests%rowtype;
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
            elsif v_currency = 'MYR' and p_amount is not null and p_amount >= 1.00 and p_amount < (14.99 - v_tolerance) then
                -- Unambiguously below the cheapest pass: safe to auto-credit as PAYG wallet-topup.
                v_plan_id := 'wallet-topup';
                v_expected_myr := 1.00;
            else
                -- Do not guess pass vs PAYG top-up for amounts >= pass-15 price without an active intent.
                v_plan_id := 'wallet-topup';
                v_expected_myr := 1.00;
                v_flag_reason := format(
                    'No active payment intent for %s (paid %s %s) — manual review required to grant pass or PAYG units',
                    v_email,
                    coalesce(nullif(v_currency, ''), 'UNKNOWN'),
                    coalesce(to_char(p_amount, 'FM999999990.00'), '?')
                );
                v_event_status := 'flagged_no_intent';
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

    -- 3b. Guard against double-crediting if a manual receipt for the exact same user & amount
    --     was already approved/converted in the last 2 hours under a different reference string.
    if v_flag_reason is null and p_amount is not null then
        select * into v_recent_manual
        from public.payment_requests
        where user_id = v_user_id
          and source = 'manual'
          and status in ('approved', 'converted')
          and abs(amount_myr - p_amount) <= 0.50
          and decided_at >= v_now - interval '2 hours'
        order by decided_at desc
        limit 1;

        if found then
            v_flag_reason := format(
                'Possible duplicate of recently approved manual receipt %s (MYR %s) — verify before approving',
                v_recent_manual.reference,
                to_char(v_recent_manual.amount_myr, 'FM999999990.00')
            );
            v_event_status := 'flagged_possible_duplicate';
        end if;
    end if;

    -- 4. Validate currency & amount.
    if v_flag_reason is null then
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
-- 5. convert_coin_to_quota: do not flip has_paid from free promo/referral Coins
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
    v_free_starter_quota bigint := 1000000;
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
        coalesce(coin_quota_units, 250000),
        coalesce(free_starter_quota, 1000000)
    into v_free_daily, v_units, v_free_starter_quota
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
    end if;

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
        starter_quota_granted = v_row.starter_quota_granted,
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
-- 6. admin_set_pass: preserve has_paid on revoke if user has approved payments
-- ============================================================================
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
    v_has_approved_payment boolean := false;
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
        select exists (
            select 1 from public.payment_requests
            where user_id = p_user_id and status in ('approved', 'converted')
        ) into v_has_approved_payment;

        update public.user_credits
        set plan = 'free',
            paid_until = null,
            ultra_until = null,
            has_paid = v_has_approved_payment,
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
