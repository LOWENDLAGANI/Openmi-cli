-- Global CAPTCHA (Cloudflare Turnstile) toggle controlled via the Openmi Admin Panel.
-- Defaults to true so production users remain protected; admins can temporarily
-- disable CAPTCHA across the website for automated / AI testing and re-enable it afterward.

alter table public.app_settings
  add column if not exists captcha_enabled boolean not null default true;

comment on column public.app_settings.captcha_enabled is
  'Global Cloudflare Turnstile CAPTCHA toggle controlled via the Admin Panel.';
