-- Per-user, per-model one-time data collection consent acknowledgments.
-- When an admin enables `requires_data_consent` on a catalog model in `app_settings.models`,
-- users must acknowledge once before the `chat` Edge Function allows requests to that model.

create table if not exists public.user_model_consents (
  user_id uuid not null references auth.users(id) on delete cascade,
  model_id text not null,
  accepted_at timestamptz not null default now(),
  primary key (user_id, model_id)
);

alter table public.user_model_consents enable row level security;

drop policy if exists "user_model_consents_select_own" on public.user_model_consents;
create policy "user_model_consents_select_own"
  on public.user_model_consents
  for select
  to authenticated
  using (auth.uid() = user_id);

drop policy if exists "user_model_consents_insert_own" on public.user_model_consents;
create policy "user_model_consents_insert_own"
  on public.user_model_consents
  for insert
  to authenticated
  with check (auth.uid() = user_id);

drop policy if exists "user_model_consents_update_own" on public.user_model_consents;
create policy "user_model_consents_update_own"
  on public.user_model_consents
  for update
  to authenticated
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id);

grant select, insert, update on public.user_model_consents to authenticated;
grant all on public.user_model_consents to service_role;
