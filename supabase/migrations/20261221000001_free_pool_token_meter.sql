-- Live Openmi Free Pool token meter backed by app_settings.
-- Public endpoints (/functions/v1/models) expose only the calculated percentage
-- (free_pool_availability_pct), never raw token totals.
-- Real user usage on Free / Unmetered models automatically deducts from
-- free_pool_remaining_tokens (clamped at 0, display-only, persistent).
-- Admins can atomically add, deduct, set, or refill the pool via adjust_free_pool_tokens.

alter table public.app_settings
    add column if not exists free_pool_total_tokens bigint not null default 100000000
        check (free_pool_total_tokens >= 0),
    add column if not exists free_pool_remaining_tokens bigint not null default 100000000
        check (free_pool_remaining_tokens >= 0);

-- Update record_free_model_tokens so every Free / Unmetered turn also atomically
-- deducts consumed tokens from the shared Free Pool remaining balance (clamped at 0).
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

    update public.app_settings
       set free_pool_remaining_tokens = greatest(0, free_pool_remaining_tokens - v_tokens),
           updated_at = v_now
     where id = 1;
end;
$$;

revoke all on function public.record_free_model_tokens(uuid, text, bigint) from public, anon, authenticated;
grant execute on function public.record_free_model_tokens(uuid, text, bigint) to service_role;

-- Atomically adjust the shared Free Pool token balance from the Admin Panel.
-- Supports:
--   - p_refill = true: sets remaining = total (after applying p_set_total if provided)
--   - p_set_total: sets free_pool_total_tokens (clamping remaining to total if p_set_remaining is null)
--   - p_set_remaining: sets free_pool_remaining_tokens directly (auto-raising total if remaining > total and p_set_total is null)
--   - p_delta: signed delta added to / deducted from free_pool_remaining_tokens (clamped >= 0; auto-raises total if positive delta exceeds total)
create or replace function public.adjust_free_pool_tokens(
    p_delta bigint default 0,
    p_set_remaining bigint default null,
    p_set_total bigint default null,
    p_refill boolean default false
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
    v_now timestamptz := now();
    v_total bigint;
    v_remaining bigint;
    v_pct integer;
begin
    insert into public.app_settings (id)
    values (1)
    on conflict (id) do nothing;

    select free_pool_total_tokens, free_pool_remaining_tokens
      into v_total, v_remaining
      from public.app_settings
     where id = 1
     for update;

    v_total := greatest(0, coalesce(v_total, 0));
    v_remaining := greatest(0, coalesce(v_remaining, 0));

    if p_set_total is not null then
        v_total := greatest(0, p_set_total);
    end if;

    if coalesce(p_refill, false) then
        v_remaining := v_total;
    elsif p_set_remaining is not null then
        v_remaining := greatest(0, p_set_remaining);
        if p_set_total is null and v_remaining > v_total then
            v_total := v_remaining;
        elsif p_set_total is not null and v_remaining > v_total then
            v_remaining := v_total;
        end if;
    else
        v_remaining := greatest(0, v_remaining + coalesce(p_delta, 0));
        if p_set_total is null and v_remaining > v_total then
            v_total := v_remaining;
        elsif p_set_total is not null and v_remaining > v_total then
            v_remaining := v_total;
        end if;
    end if;

    update public.app_settings
       set free_pool_total_tokens = v_total,
           free_pool_remaining_tokens = v_remaining,
           updated_at = v_now
     where id = 1;

    if v_total <= 0 or v_remaining <= 0 then
        v_pct := 0;
    else
        v_pct := least(100, greatest(0, round((v_remaining::numeric / v_total::numeric) * 100)::integer));
    end if;

    return jsonb_build_object(
        'free_pool_total_tokens', v_total,
        'free_pool_remaining_tokens', v_remaining,
        'free_pool_availability_pct', v_pct,
        'updated_at', v_now
    );
end;
$$;

revoke all on function public.adjust_free_pool_tokens(bigint, bigint, bigint, boolean) from public, anon, authenticated;
grant execute on function public.adjust_free_pool_tokens(bigint, bigint, bigint, boolean) to service_role;
