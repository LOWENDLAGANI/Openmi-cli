-- Lightweight privacy-friendly funnel analytics events table (ingested via `track` Edge Function).
create table if not exists public.analytics_events (
  id bigserial primary key,
  event text not null,
  path text,
  referrer text,
  session_id text,
  props jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

create index if not exists idx_analytics_events_created_at
  on public.analytics_events (created_at desc);

alter table public.analytics_events enable row level security;

revoke all on table public.analytics_events from public, anon, authenticated;
grant insert, select on table public.analytics_events to service_role;
grant usage, select on sequence public.analytics_events_id_seq to service_role;
