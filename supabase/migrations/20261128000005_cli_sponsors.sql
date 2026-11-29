-- Self-serve operator-approved CLI Sponsor / Ad placements.

-- 1. Configurable sponsor package prices in app_settings (MYR).
alter table public.app_settings
    add column if not exists sponsor_7d_price_myr numeric(10, 2) not null default 25.00 check (sponsor_7d_price_myr > 0),
    add column if not exists sponsor_14d_price_myr numeric(10, 2) not null default 45.00 check (sponsor_14d_price_myr > 0),
    add column if not exists sponsor_30d_price_myr numeric(10, 2) not null default 80.00 check (sponsor_30d_price_myr > 0);

-- 2. CLI Sponsors table (operator-reviewed before going live).
create table if not exists public.cli_sponsors (
    id uuid primary key default gen_random_uuid(),
    brand_name text not null check (char_length(trim(brand_name)) between 1 and 40),
    tagline text not null check (char_length(trim(tagline)) between 1 and 100),
    url text not null check (url ~* '^https?://'),
    contact_email text not null default '',
    package_id text not null check (package_id in ('7d', '14d', '30d', 'house')),
    days integer not null default 7 check (days >= 1 and days <= 3650),
    amount_myr numeric(10, 2) not null default 0 check (amount_myr >= 0),
    reference text not null default '',
    receipt_path text not null default '',
    status text not null default 'pending' check (status in ('pending', 'active', 'paused', 'rejected', 'expired')),
    starts_at timestamptz,
    ends_at timestamptz,
    impressions bigint not null default 0 check (impressions >= 0),
    decision_note text not null default '',
    decided_at timestamptz,
    created_at timestamptz not null default now()
);

create index if not exists idx_cli_sponsors_status_ends
    on public.cli_sponsors (status, ends_at desc);

create index if not exists idx_cli_sponsors_created
    on public.cli_sponsors (created_at desc);

alter table public.cli_sponsors enable row level security;
revoke all on public.cli_sponsors from public, anon, authenticated;
grant select, insert, update, delete on public.cli_sponsors to service_role;

-- 3. Lightweight impression counter RPC.
create or replace function public.increment_sponsor_impression(p_id uuid)
returns void
language sql
security definer
set search_path = public
as $$
    update public.cli_sponsors
    set impressions = impressions + 1
    where id = p_id
      and status = 'active';
$$;

revoke all on function public.increment_sponsor_impression(uuid) from public;
grant execute on function public.increment_sponsor_impression(uuid) to service_role;
