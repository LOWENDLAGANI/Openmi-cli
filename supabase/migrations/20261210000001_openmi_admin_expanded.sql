-- Expanded Admin Controls, Per-User & Global Notifications, and Audit Logging
-- Additive & idempotent migration on top of 20261205000001_openmi_android_admin.sql.

-- 1. Expand app_settings with remote maintenance, version gating, feature flags, step limits & pay_url
alter table public.app_settings
    add column if not exists maintenance_mode boolean not null default false,
    add column if not exists maintenance_message text not null default '',
    add column if not exists min_app_version text not null default '',
    add column if not exists force_update boolean not null default false,
    add column if not exists signups_enabled boolean not null default true,
    add column if not exists byok_enabled boolean not null default true,
    add column if not exists linux_terminal_enabled boolean not null default true,
    add column if not exists pay_url text not null default 'https://www.openmi.space/pay',
    add column if not exists free_max_steps integer not null default 40,
    add column if not exists paid_max_steps integer not null default 70;

-- 2. Global & Per-User Notifications table
create table if not exists public.app_notifications (
    id uuid primary key default gen_random_uuid(),
    target_user_id uuid null references auth.users(id) on delete cascade,
    target_email text not null default '',
    title text not null check (char_length(trim(title)) between 1 and 140),
    body text not null default '' check (char_length(body) <= 2000),
    severity text not null default 'info' check (severity in ('info', 'success', 'warning', 'critical')),
    action_url text not null default '' check (char_length(action_url) <= 500),
    created_by text not null default '',
    expires_at timestamptz null,
    created_at timestamptz not null default now()
);

create index if not exists idx_app_notifications_target_created
    on public.app_notifications (target_user_id, created_at desc);

create index if not exists idx_app_notifications_created
    on public.app_notifications (created_at desc);

alter table public.app_notifications enable row level security;
revoke all on public.app_notifications from public, anon, authenticated;
grant select on public.app_notifications to authenticated;
grant select, insert, update, delete on public.app_notifications to service_role;

drop policy if exists "authenticated_read_own_or_global_notifications" on public.app_notifications;
create policy "authenticated_read_own_or_global_notifications"
    on public.app_notifications
    for select
    to authenticated
    using (
        (target_user_id is null or target_user_id = auth.uid())
        and (expires_at is null or expires_at > now())
    );

-- 3. Per-user read receipts for notifications
create table if not exists public.user_notification_reads (
    user_id uuid not null references auth.users(id) on delete cascade,
    notification_id uuid not null references public.app_notifications(id) on delete cascade,
    read_at timestamptz not null default now(),
    primary key (user_id, notification_id)
);

alter table public.user_notification_reads enable row level security;
revoke all on public.user_notification_reads from public, anon, authenticated;
grant select, insert, delete on public.user_notification_reads to authenticated;
grant select, insert, update, delete on public.user_notification_reads to service_role;

drop policy if exists "users_manage_own_notification_reads" on public.user_notification_reads;
create policy "users_manage_own_notification_reads"
    on public.user_notification_reads
    for all
    to authenticated
    using (user_id = auth.uid())
    with check (user_id = auth.uid());

-- 4. Admin Audit Logs table (service_role only)
create table if not exists public.admin_audit_logs (
    id uuid primary key default gen_random_uuid(),
    actor_id uuid null,
    actor_email text not null default '',
    action text not null,
    target text not null default '',
    details jsonb not null default '{}'::jsonb,
    created_at timestamptz not null default now()
);

create index if not exists idx_admin_audit_logs_created
    on public.admin_audit_logs (created_at desc);

alter table public.admin_audit_logs enable row level security;
revoke all on public.admin_audit_logs from public, anon, authenticated;
grant select, insert, delete on public.admin_audit_logs to service_role;

-- 5. Atomic RPC: Adjust user's coin wallet (wallet_credit) from Admin Panel
create or replace function public.admin_adjust_wallet_coins(
    p_user_id uuid,
    p_coin_delta bigint,
    p_note text default 'Admin coin adjustment'
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
    v_now timestamptz := now();
    v_new_coins bigint;
begin
    perform public.sync_user_daily_credits(p_user_id);

    update public.user_credits
    set wallet_credit = greatest(0, coalesce(wallet_credit, 0) + p_coin_delta),
        updated_at = v_now
    where user_id = p_user_id
    returning wallet_credit into v_new_coins;

    insert into public.credit_ledger (
        user_id, kind, daily_delta, wallet_delta, coin_delta, unit_delta, reference, note
    )
    values (
        p_user_id,
        'admin_grant',
        0,
        0,
        p_coin_delta,
        0,
        'mobile-admin:coins',
        coalesce(nullif(trim(p_note), ''), 'Admin coin adjustment')
    );

    return jsonb_build_object(
        'ok', true,
        'user_id', p_user_id,
        'wallet_credit', coalesce(v_new_coins, 0)
    );
end;
$$;

revoke all on function public.admin_adjust_wallet_coins(uuid, bigint, text) from public, anon, authenticated;
grant execute on function public.admin_adjust_wallet_coins(uuid, bigint, text) to service_role;

-- 6. Atomic RPC: Reset daily usage and/or clear debt units for a user
create or replace function public.admin_reset_user_usage(
    p_user_id uuid,
    p_clear_debt boolean default true,
    p_note text default 'Admin reset usage'
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
    v_now timestamptz := now();
begin
    perform public.sync_user_daily_credits(p_user_id);

    update public.user_credits
    set daily_tokens_used = 0,
        debt_units = case when p_clear_debt then 0 else debt_units end,
        updated_at = v_now
    where user_id = p_user_id;

    insert into public.credit_ledger (
        user_id, kind, daily_delta, wallet_delta, coin_delta, unit_delta, reference, note
    )
    values (
        p_user_id,
        'admin_grant',
        0,
        0,
        0,
        0,
        'mobile-admin:reset',
        coalesce(nullif(trim(p_note), ''), 'Admin reset usage')
    );

    return public.sync_user_daily_credits(p_user_id);
end;
$$;

revoke all on function public.admin_reset_user_usage(uuid, boolean, text) from public, anon, authenticated;
grant execute on function public.admin_reset_user_usage(uuid, boolean, text) to service_role;
