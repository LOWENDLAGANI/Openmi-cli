-- Update Paid & Ultra plan token quotas for new purchases & renewals:
--   - Paid 15-day pass (pass_15_quota): 25,000,000 (25M)
--   - Paid 30-day pass (pass_30_quota): 50,000,000 (50M)
--   - Ultra 30-day pass (ultra_30_quota): 200,000,000 (200M)
-- Existing active users' current balances are intentionally left untouched.

alter table public.app_settings
    alter column pass_15_quota set default 25000000,
    alter column pass_30_quota set default 50000000,
    alter column ultra_30_quota set default 200000000;

update public.app_settings
set pass_15_quota = 25000000,
    pass_30_quota = 50000000,
    ultra_30_quota = 200000000
where id = 1;
