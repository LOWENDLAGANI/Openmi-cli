-- Secret per-user daily usage tracking for Free / Unmetered models.
-- Users perceive these models as unlimited (0 token deduction from user_credits),
-- while the backend silently enforces per-model daily token and/or request caps.
-- Access is restricted strictly to service_role (never readable by clients).

create table if not exists public.free_model_daily_usage (
    user_id uuid not null references auth.users(id) on delete cascade,
    model_id text not null,
    usage_date date not null default (now() at time zone 'utc')::date,
    requests_used integer not null default 0 check (requests_used >= 0),
    tokens_used bigint not null default 0 check (tokens_used >= 0),
    updated_at timestamptz not null default now(),
    primary key (user_id, model_id, usage_date)
);

create index if not exists idx_free_model_daily_usage_date
    on public.free_model_daily_usage (usage_date desc);

alter table public.free_model_daily_usage enable row level security;
revoke all on public.free_model_daily_usage from public, anon, authenticated;
grant select, insert, update, delete on public.free_model_daily_usage to service_role;

-- Atomically checks whether a user is under the secret daily request & token caps
-- for a given free/unmetered model today (UTC), and reserves 1 request slot if allowed.
-- A limit <= 0 disables that cap dimension.
create or replace function public.check_and_reserve_free_model_quota(
    p_user_id uuid,
    p_model_id text,
    p_daily_token_limit bigint default 0,
    p_daily_request_limit integer default 0
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
    v_now timestamptz := now();
    v_today date := (v_now at time zone 'utc')::date;
    v_model text := coalesce(nullif(trim(p_model_id), ''), 'free-default');
    v_requests integer := 0;
    v_tokens bigint := 0;
begin
    insert into public.free_model_daily_usage (user_id, model_id, usage_date, requests_used, tokens_used, updated_at)
    values (p_user_id, v_model, v_today, 0, 0, v_now)
    on conflict (user_id, model_id, usage_date) do nothing;

    select requests_used, tokens_used
      into v_requests, v_tokens
      from public.free_model_daily_usage
     where user_id = p_user_id
       and model_id = v_model
       and usage_date = v_today
     for update;

    if coalesce(p_daily_request_limit, 0) > 0 and v_requests >= p_daily_request_limit then
        return jsonb_build_object('allowed', false, 'reason', 'request_limit');
    end if;

    if coalesce(p_daily_token_limit, 0) > 0 and v_tokens >= p_daily_token_limit then
        return jsonb_build_object('allowed', false, 'reason', 'token_limit');
    end if;

    update public.free_model_daily_usage
       set requests_used = requests_used + 1,
           updated_at = v_now
     where user_id = p_user_id
       and model_id = v_model
       and usage_date = v_today;

    return jsonb_build_object('allowed', true, 'reason', 'ok');
end;
$$;

revoke all on function public.check_and_reserve_free_model_quota(uuid, text, bigint, integer) from public, anon, authenticated;
grant execute on function public.check_and_reserve_free_model_quota(uuid, text, bigint, integer) to service_role;

-- Releases a reserved request slot if the turn is rejected before streaming starts
-- (e.g. payload validation, Upstash rate limit, or upstream error).
create or replace function public.release_free_model_request(
    p_user_id uuid,
    p_model_id text
)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
    v_now timestamptz := now();
    v_today date := (v_now at time zone 'utc')::date;
    v_model text := coalesce(nullif(trim(p_model_id), ''), 'free-default');
begin
    update public.free_model_daily_usage
       set requests_used = greatest(0, requests_used - 1),
           updated_at = v_now
     where user_id = p_user_id
       and model_id = v_model
       and usage_date = v_today;
end;
$$;

revoke all on function public.release_free_model_request(uuid, text) from public, anon, authenticated;
grant execute on function public.release_free_model_request(uuid, text) to service_role;

-- Records actual input+output tokens consumed on a free/unmetered model without
-- touching user_credits or the user's token balance.
create or replace function public.record_free_model_tokens(
    p_user_id uuid,
    p_model_id text,
    p_tokens bigint
)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
    v_now timestamptz := now();
    v_today date := (v_now at time zone 'utc')::date;
    v_model text := coalesce(nullif(trim(p_model_id), ''), 'free-default');
    v_tokens bigint := greatest(0, coalesce(p_tokens, 0));
begin
    if v_tokens <= 0 then
        return;
    end if;

    insert into public.free_model_daily_usage (user_id, model_id, usage_date, requests_used, tokens_used, updated_at)
    values (p_user_id, v_model, v_today, 0, v_tokens, v_now)
    on conflict (user_id, model_id, usage_date)
    do update set
        tokens_used = public.free_model_daily_usage.tokens_used + excluded.tokens_used,
        updated_at = excluded.updated_at;
end;
$$;

revoke all on function public.record_free_model_tokens(uuid, text, bigint) from public, anon, authenticated;
grant execute on function public.record_free_model_tokens(uuid, text, bigint) to service_role;
