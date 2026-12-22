-- One-time-use expiring quick login codes generated on the signed-in Dashboard
-- so users can log in on another device from /login without entering a password.
-- Codes are stored as SHA-256 hashes, single-use, and expire after 5 minutes.

create table if not exists public.quick_login_codes (
    id bigserial primary key,
    user_id uuid not null references auth.users (id) on delete cascade,
    code_hash text not null unique,
    expires_at timestamptz not null,
    used_at timestamptz,
    created_at timestamptz not null default now()
);

create index if not exists idx_quick_login_codes_user_created
    on public.quick_login_codes (user_id, created_at desc);

create index if not exists idx_quick_login_codes_expires_at
    on public.quick_login_codes (expires_at);

-- Lock down direct client access; only the quick-login Edge Function (service_role) accesses this table.
alter table public.quick_login_codes enable row level security;

revoke all on public.quick_login_codes from anon, authenticated;
grant select, insert, update, delete on public.quick_login_codes to service_role;
grant usage, select on sequence public.quick_login_codes_id_seq to service_role;

comment on table public.quick_login_codes is
    'One-time-use expiring (5 min) hashed quick-login codes for cross-device web sign-in.';
