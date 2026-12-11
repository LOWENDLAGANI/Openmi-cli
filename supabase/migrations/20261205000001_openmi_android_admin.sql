-- Additive migration for Openmi-Android on top of the existing Openmi-cli Supabase schema.
-- Safe to apply directly to the existing Openmi-cli project (non-destructive, backward-compatible).

-- 1. Extend app_settings with remote system prompt override & admin email allowlist
alter table public.app_settings
    add column if not exists system_prompt text not null default '',
    add column if not exists admin_emails text[] not null default '{}';

-- 2. Live announcements/notices table readable by signed-in users
create table if not exists public.app_announcements (
    id uuid primary key default gen_random_uuid(),
    title text not null check (char_length(trim(title)) between 1 and 140),
    body text not null default '' check (char_length(body) <= 2000),
    severity text not null default 'info' check (severity in ('info', 'warning', 'critical')),
    is_active boolean not null default true,
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now()
);

create index if not exists idx_app_announcements_active_created
    on public.app_announcements (is_active, created_at desc);

alter table public.app_announcements enable row level security;
revoke all on public.app_announcements from public, anon, authenticated;
grant select on public.app_announcements to authenticated;
grant select, insert, update, delete on public.app_announcements to service_role;

drop policy if exists "authenticated_read_active_announcements" on public.app_announcements;
create policy "authenticated_read_active_announcements"
    on public.app_announcements
    for select
    to authenticated
    using (is_active = true);

-- 3. Atomic RPC: Grant or deduct non-expiring quota_wallet units directly from Admin Panel
create or replace function public.admin_adjust_quota_wallet(
    p_user_id uuid,
    p_units_delta bigint,
    p_note text default 'Admin manual token adjustment'
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
    v_now timestamptz := now();
    v_new_wallet bigint;
begin
    perform public.sync_user_daily_credits(p_user_id);

    update public.user_credits
    set quota_wallet = greatest(0, quota_wallet + p_units_delta),
        has_paid = case when p_units_delta > 0 then true else has_paid end,
        updated_at = v_now
    where user_id = p_user_id
    returning quota_wallet into v_new_wallet;

    insert into public.credit_ledger (
        user_id, kind, daily_delta, wallet_delta, coin_delta, unit_delta, reference, note
    )
    values (
        p_user_id,
        'admin_grant',
        0,
        0,
        0,
        p_units_delta,
        'mobile-admin:quota',
        coalesce(nullif(trim(p_note), ''), 'Admin manual token adjustment')
    );

    return jsonb_build_object(
        'ok', true,
        'user_id', p_user_id,
        'quota_wallet', coalesce(v_new_wallet, 0)
    );
end;
$$;

revoke all on function public.admin_adjust_quota_wallet(uuid, bigint, text) from public, anon, authenticated;
grant execute on function public.admin_adjust_quota_wallet(uuid, bigint, text) to service_role;

-- 4. Atomic RPC: Grant/stack custom 30-day bundle pass or revoke pass from Admin Panel
create or replace function public.admin_grant_custom_bundle(
    p_user_id uuid,
    p_tier text, -- 'paid' | 'ultra' | 'revoke'
    p_days integer default 30,
    p_bundle_units bigint default 5000000,
    p_note text default 'Admin manual bundle grant'
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
    v_now timestamptz := now();
    v_row public.user_credits%rowtype;
    v_days integer := greatest(1, coalesce(p_days, 30));
    v_units bigint := greatest(0, coalesce(p_bundle_units, 5000000));
    v_new_until timestamptz;
    v_stacked_remaining bigint;
    v_stacked_total bigint;
begin
    perform public.sync_user_daily_credits(p_user_id);

    select * into v_row from public.user_credits where user_id = p_user_id for update;

    if lower(trim(p_tier)) = 'revoke' then
        update public.user_credits
        set plan = 'free',
            paid_until = null,
            ultra_until = null,
            pass_quota_remaining = 0,
            pass_quota_total = 0,
            updated_at = v_now
        where user_id = p_user_id;

        insert into public.credit_ledger (
            user_id, kind, daily_delta, wallet_delta, coin_delta, unit_delta, reference, note
        )
        values (
            p_user_id, 'admin_pass', 0, 0, 0, 0, 'mobile-admin:revoke',
            coalesce(nullif(trim(p_note), ''), 'Pass revoked by admin')
        );

        return public.sync_user_daily_credits(p_user_id);
    end if;

    v_new_until := greatest(coalesce(v_row.paid_until, v_now), v_now) + make_interval(days => v_days);
    v_stacked_remaining := coalesce(v_row.pass_quota_remaining, 0) + v_units;
    v_stacked_total := coalesce(v_row.pass_quota_total, 0) + v_units;

    if lower(trim(p_tier)) = 'ultra' then
        v_new_until := greatest(coalesce(v_row.ultra_until, v_row.paid_until, v_now), v_now) + make_interval(days => v_days);
        update public.user_credits
        set plan = 'ultra',
            has_paid = true,
            paid_until = v_new_until,
            ultra_until = v_new_until,
            pass_quota_remaining = v_stacked_remaining,
            pass_quota_total = v_stacked_total,
            updated_at = v_now
        where user_id = p_user_id;
    else
        update public.user_credits
        set plan = case when ultra_until is not null and ultra_until > v_now then 'ultra' else 'paid' end,
            has_paid = true,
            paid_until = v_new_until,
            pass_quota_remaining = v_stacked_remaining,
            pass_quota_total = v_stacked_total,
            updated_at = v_now
        where user_id = p_user_id;
    end if;

    insert into public.credit_ledger (
        user_id, kind, daily_delta, wallet_delta, coin_delta, unit_delta, reference, note
    )
    values (
        p_user_id, 'admin_pass', 0, 0, 0, v_units, 'mobile-admin:bundle',
        coalesce(nullif(trim(p_note), ''), format('Admin granted %s (%s days)', p_tier, v_days))
    );

    return public.sync_user_daily_credits(p_user_id);
end;
$$;

revoke all on function public.admin_grant_custom_bundle(uuid, text, integer, bigint, text) from public, anon, authenticated;
grant execute on function public.admin_grant_custom_bundle(uuid, text, integer, bigint, text) to service_role;
