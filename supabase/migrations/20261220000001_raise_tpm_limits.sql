-- Raise Free and Paid tokens-per-minute (TPM) throughput limits so long
-- agentic tool loops and /swarm sessions don't prematurely hit the old 400k TPM cap.

alter table public.app_settings
    alter column free_tpm set default 1000000,
    alter column paid_tpm set default 2000000;

update public.app_settings
set free_tpm = greatest(coalesce(free_tpm, 0), 1000000),
    paid_tpm = greatest(coalesce(paid_tpm, 0), 2000000)
where id = 1;
