-- Add optional client_type on device_codes (cli vs desktop) and desktop version gating on app_settings.

ALTER TABLE public.device_codes
  ADD COLUMN IF NOT EXISTS client_type TEXT NOT NULL DEFAULT 'cli';

ALTER TABLE public.app_settings
  ADD COLUMN IF NOT EXISTS min_desktop_version TEXT NOT NULL DEFAULT '1.0.0',
  ADD COLUMN IF NOT EXISTS desktop_force_update BOOLEAN NOT NULL DEFAULT FALSE;
