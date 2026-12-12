-- Global website Ad Blocker Gate toggle controlled via the Openmi Admin Panel.
-- Defaults to true so the adblock popup remains active unless disabled by an admin.

alter table public.app_settings
  add column if not exists adblock_guard_enabled boolean not null default true;

comment on column public.app_settings.adblock_guard_enabled is
  'Global website ad blocker popup gate toggle controlled via the Admin Panel.';
