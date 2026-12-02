-- Coin email notification daily rate limiting (max 5 coin emails per user per UTC day)
-- and referral reward email tracking so every coin-receiving event notifies the user cleanly.

-- 1. Daily per-user counter table for coin notification emails (shared across Edge Functions & Admin Panel)
create table if not exists public.coin_email_daily_counts (
  user_id uuid not null references auth.users(id) on delete cascade,
  day_utc date not null default (now() at time zone 'utc')::date,
  sent_count integer not null default 0 check (sent_count >= 0),
  last_sent_at timestamptz not null default now(),
  primary key (user_id, day_utc)
);

create index if not exists idx_coin_email_daily_counts_day_utc
  on public.coin_email_daily_counts (day_utc);

alter table public.coin_email_daily_counts enable row level security;

-- 2. Track whether a rewarded referral has already had its coin notification emails dispatched
alter table public.referrals
  add column if not exists reward_email_sent_at timestamptz;

-- Mark already-rewarded historical referrals so we do not retroactively email old rewards
update public.referrals
set reward_email_sent_at = coalesce(rewarded_at, now())
where status = 'rewarded' and reward_email_sent_at is null;

-- 3. Atomically claim 1 coin-email slot for a user on the current UTC day (default cap: 5/day)
create or replace function public.claim_coin_email_slot(
  p_user_id uuid,
  p_daily_limit integer default 5
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_today date := (now() at time zone 'utc')::date;
  v_limit integer := greatest(1, coalesce(p_daily_limit, 5));
  v_count integer := 0;
begin
  if p_user_id is null then
    return jsonb_build_object(
      'allowed', false,
      'sent_count', 0,
      'daily_limit', v_limit,
      'remaining', 0,
      'day_utc', v_today::text
    );
  end if;

  insert into public.coin_email_daily_counts (user_id, day_utc, sent_count, last_sent_at)
  values (p_user_id, v_today, 0, now())
  on conflict (user_id, day_utc) do nothing;

  select sent_count into v_count
  from public.coin_email_daily_counts
  where user_id = p_user_id and day_utc = v_today
  for update;

  if v_count >= v_limit then
    return jsonb_build_object(
      'allowed', false,
      'sent_count', v_count,
      'daily_limit', v_limit,
      'remaining', 0,
      'day_utc', v_today::text
    );
  end if;

  update public.coin_email_daily_counts
  set sent_count = sent_count + 1,
      last_sent_at = now()
  where user_id = p_user_id and day_utc = v_today
  returning sent_count into v_count;

  return jsonb_build_object(
    'allowed', true,
    'sent_count', v_count,
    'daily_limit', v_limit,
    'remaining', greatest(0, v_limit - v_count),
    'day_utc', v_today::text
  );
end;
$$;

-- 4. Release a claimed slot if sending the email failed (so transient provider errors don't burn quota)
create or replace function public.release_coin_email_slot(
  p_user_id uuid,
  p_day_utc date default null
)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_day date := coalesce(p_day_utc, (now() at time zone 'utc')::date);
begin
  if p_user_id is null then
    return;
  end if;

  update public.coin_email_daily_counts
  set sent_count = greatest(0, sent_count - 1)
  where user_id = p_user_id and day_utc = v_day;
end;
$$;

-- 5. Atomically claim unnotified referral coin rewards for an invitee after their Paid pass activates
create or replace function public.claim_referral_coin_notifications(
  p_invitee_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_ref public.referrals%rowtype;
  v_inviter_wallet integer := 0;
  v_invitee_wallet integer := 0;
begin
  if p_invitee_id is null then
    return jsonb_build_object('found', false);
  end if;

  select * into v_ref
  from public.referrals
  where invitee_id = p_invitee_id
    and status = 'rewarded'
    and reward_email_sent_at is null
  for update;

  if not found then
    return jsonb_build_object('found', false);
  end if;

  update public.referrals
  set reward_email_sent_at = now()
  where id = v_ref.id;

  select coalesce(wallet_credit, 0) into v_inviter_wallet
  from public.user_credits
  where user_id = v_ref.inviter_id;

  select coalesce(wallet_credit, 0) into v_invitee_wallet
  from public.user_credits
  where user_id = v_ref.invitee_id;

  return jsonb_build_object(
    'found', true,
    'code', v_ref.code,
    'inviter_id', v_ref.inviter_id,
    'inviter_coins', coalesce(v_ref.inviter_coins_granted, 0),
    'inviter_wallet_balance', coalesce(v_inviter_wallet, 0),
    'invitee_id', v_ref.invitee_id,
    'invitee_coins', coalesce(v_ref.invitee_coins_granted, 0),
    'invitee_wallet_balance', coalesce(v_invitee_wallet, 0),
    'rewarded_at', v_ref.rewarded_at
  );
end;
$$;

revoke all on function public.claim_coin_email_slot(uuid, integer) from public, anon, authenticated;
grant execute on function public.claim_coin_email_slot(uuid, integer) to service_role;

revoke all on function public.release_coin_email_slot(uuid, date) from public, anon, authenticated;
grant execute on function public.release_coin_email_slot(uuid, date) to service_role;

revoke all on function public.claim_referral_coin_notifications(uuid) from public, anon, authenticated;
grant execute on function public.claim_referral_coin_notifications(uuid) to service_role;
