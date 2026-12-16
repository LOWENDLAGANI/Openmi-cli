-- Free API Auto-Failover support on user_providers.
-- Extends existing BYOK providers with priority ordering, enable/disable toggle,
-- per-provider model & context window budget for smart middle-trimming,
-- and 1-minute cooldown tracking when a free provider hits rate limits or errors.

alter table public.user_providers
  add column if not exists is_free_api boolean not null default false,
  add column if not exists free_api_enabled boolean not null default true,
  add column if not exists free_api_priority integer not null default 100,
  add column if not exists free_api_model text,
  add column if not exists free_api_context_window integer not null default 32768,
  add column if not exists cooldown_until timestamptz,
  add column if not exists last_error text;

create index if not exists idx_user_providers_free_api
  on public.user_providers (user_id, is_free_api, free_api_priority asc, created_at asc);
