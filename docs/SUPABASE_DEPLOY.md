# Deploying the Openmi Supabase Backend

Project ref: `umjlmqeghfrfpduhkits` (`https://umjlmqeghfrfpduhkits.supabase.co`).

## 1. Apply database migrations

Run all migrations in order (via `supabase db push` or the SQL editor / Management API):

1. `20261126000001_create_device_codes.sql` — device pairing table for `openmi login`
2. `20261126000002_create_user_credits.sql` — per-user plan and credit balance
3. `20261126000003_create_app_settings.sql` — singleton `app_settings` row (AI on/off, LLM base URL/key/default model, credit cost, model list) edited from the admin panel
4. `20261126000004_subscription_passes_and_payments.sql` — daily + wallet credit buckets, time-limited passes, hourly model passes, and the manual payment receipt review queue
5. `20261126000005_daily_token_cap_and_turn_limits.sql` — daily token cap and per-turn limits
6. `20261126000006_lifetime_token_usage.sql` — lifetime token usage tracking in `sync_user_daily_credits`
7. `20261126000007_update_pass_prices.sql` — pass price updates
8. `20261127000001_rate_limits.sql` — rate-limit settings
9. `20261127000002_user_byok_providers.sql` — BYOK `user_providers` table and RLS
10. `20261127000003_grant_user_providers_service_role.sql` — service-role grants for `user_providers`
11. `20261127000004_coin_redeem_codes.sql` — giveaway coin redeem codes and `redeem_coin_code` RPC
12. `20261127000005_referral_invites.sql` — referral invite codes and paid-upgrade settlement trigger
13. `20261128000001_windows_waitlist.sql` — Windows app waitlist table
14. `20261128000002_fix_credit_ledger_and_sync_alias.sql` — `credit_ledger.kind` constraint fix, `sync_user_credits` alias, and `windows_waitlist` privilege lockdown
15. `20261128000003_fix_admin_set_pass_and_redeem_sync.sql` — admin pass/redeem sync fixes
16. `20261128000004_wallet_coin_plan_conversion.sql` — wallet Coins → pass conversion and manual payment coin conversion
17. `20261128000005_cli_sponsors.sql` — CLI sponsor slots
18. `20261129000001_token_quota_meter.sql` — **replaces the hourly pass with one token meter** (`ceil((input + output) × model multiplier)`): historical daily quota (Free 150k / Paid 500k; superseded by migrations 25 & 26), non-expiring `quota_wallet` overage, `check_turn_quota`, `record_token_usage(p_user_id, p_tokens, p_multiplier)`, and `convert_coin_to_quota`
19. `20261130000001_sociabuzz_webhook_auto_grant.sql` — SociaBuzz webhook auto-grant, `payment_intents` (`OM-XXXXXX`), `sociabuzz_webhook_events` audit log, and admin plan-override support
20. `20261130000002_audit_fixes.sql` — adds `p_allow_wallet` consent guard and non-zero `wallet_delta` logging to `record_token_usage`, allows `wallet-topup` intents, and requires an active intent before auto-granting on email fallback
21. `20261201000001_ultra_plan_tier.sql` — adds the 30-day Ultra tier (`ultra-30`, `ultra_until`, 700 max steps)
22. `20261202000001_trim_credit_ledger_last_5.sql` — historical ledger trimming trigger (subsequently dropped in migration 25)
23. `20261202000002_update_daily_quota_limits.sql` — historical daily quota limit update (superseded by migrations 25 & 26)
24. `20261202000003_coin_email_notifications.sql` — per-user daily email cap tracking for reward/coin notifications
25. `20261202000004_unified_quota_and_payg.sql` — **unified quota & PAYG architecture**: duration-based pass bundles (`pass-15` 2.5M / `pass-30` 5M / `ultra-30` 15M), non-expiring PAYG `quota_wallet` (250k units / RM 1), seamless overage & `debt_units` settlement, full `credit_ledger` history, and COGS settings
26. `20261202000005_one_time_free_starter_quota.sql` — replaces daily resetting free quota with a one-time 1M `free_starter_quota` welcome grant into `quota_wallet`
27. `20261202000006_admin_ultra_pass_grant.sql` — adds Ultra pass grant support in `admin_set_pass`
28. `20261202000007_sync_user_quota_alias.sql` — adds `sync_user_quota(uuid)` alias wrapping `sync_user_daily_credits(uuid)`
29. `20261203000001_pre_release_payment_security_fixes.sql` — pre-release payment security fixes
30. `20261203000002_remove_turn_limits.sql` — removes `free_max_steps`/`paid_max_steps` columns and `max_steps` from `sync_user_daily_credits` and `check_turn_quota`

## 2. Configure Edge Function secrets

> [!IMPORTANT]
> `chat` reads `llm_api_key`, `llm_base_url` and `llm_default_model` from `app_settings` **first** and only falls back to `LLM_*` env vars when those columns are empty. Because migration 3 seeds `llm_base_url` and `llm_default_model` with non-empty defaults, change them in the admin panel (or clear them) rather than relying on the env vars. `OPENMI_PAY_URL`, by contrast, overrides `app_settings.payment_link`.

Set secrets in Supabase Dashboard → Edge Functions → Secrets (or `supabase secrets set`):

| Secret | Used by | Default | Purpose |
| --- | --- | --- | --- |
| `LLM_API_KEY` | `chat` | — | API key for your OpenAI-compatible provider (required unless `app_settings.llm_api_key` is set) |
| `LLM_BASE_URL` | `chat` | `https://openrouter.ai/api/v1` | OpenAI-compatible `/v1` base URL |
| `LLM_DEFAULT_MODEL` | `chat` | `openai/gpt-4o-mini` | Upstream model used for `openmi-default` |
| `OPENMI_MODELS_JSON` | `models` | built-in list | JSON array of models served by `models` |
| `OPENMI_PAY_URL` | `chat`, `credits` | `https://www.openmi.space/pay` | Top-up / pass link shown when quota runs out |
| `OPENMI_PROVIDER_URL` | `credits` | `https://www.openmi.space/provider` | Web console BYOK `/provider` URL opened from `/model` |
| `BYOK_ENCRYPTION_KEY` | `providers`, `chat` | — | High-entropy secret used to AES-256-GCM encrypt user BYOK API keys at rest (required for BYOK) |
| `OPENMI_CLI_VERIFY_URL` | `cli-auth` | `https://www.openmi.space/verify` | Custom web approval URL shown during `openmi login` |
| `PAYMENT_LINK` | `payments`, `sponsors` | built-in link | Payment page link |
| `TOPUP_PAUSED` | `payments` | off | Pause new top-up submissions |
| `SOCIABUZZ_WEBHOOK_TOKEN` | `sociabuzz-webhook` | — | Shared webhook token for SociaBuzz TRIBE/SHOP (required; webhook returns HTTP 500 if unset) |
| `TURNSTILE_SECRET_KEY` | `payments`, `redeem`, `referrals`, `waitlist` | — | Cloudflare Turnstile secret key (fails **open** if unset) |
| `UPSTASH_REDIS_REST_URL` | `chat` | — | Upstash Redis REST URL for rate limiting / concurrency slots (fails **open** if unset) |
| `UPSTASH_REDIS_REST_TOKEN` | `chat` | — | Upstash Redis REST token paired with `UPSTASH_REDIS_REST_URL` (fails **open** if unset) |
| `RESEND_API_KEY` | `payments`, `sociabuzz-webhook`, `waitlist` | — | Send receipt, auto-approval, and waitlist confirmation emails via Resend (optional) |
| `RECEIPT_FROM_EMAIL` | `payments`, `sociabuzz-webhook`, `waitlist` | `Openmi Billing <billing@openmi.space>` | Sender address for receipt emails (and fallback for waitlist) |
| `RECEIPT_NOTIFY_EMAIL` | `payments` | — | Admin address notified of new receipts |
| `WAITLIST_FROM_EMAIL` | `waitlist` | `Openmi <noreply@openmi.space>` | Sender address for Windows waitlist confirmation emails |

Billing is configured in `app_settings`, not via env vars: `free_starter_quota` (one-time welcome grant into `quota_wallet`, default `1000000` units, no daily reset), `pass_15_quota` / `pass_30_quota` / `ultra_30_quota` (duration-based bundles: defaults `25M` / `50M` / `200M` units), `global_daily_token_limit` (service-wide daily circuit breaker, default `20M`), `default_token_multiplier`, per-model `token_multiplier` in `models`, `coin_quota_units` (`250000` PAYG units per Reward / RM 1), plus `pass_15_coin_cost` / `pass_30_coin_cost` / `ultra_30_coin_cost`. Migration 18 hard-removes `acquire_model_pass` and `refund_hour_session`; clients must update to the token-quota CLI.

`SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` are injected automatically by Supabase.

## 3. Deploy Edge Functions

Deploy all eleven functions with `verify_jwt = false` (matching `supabase/config.toml`; protected endpoints validate the user's bearer token via `admin.auth.getUser`):

```sh
supabase functions deploy cli-auth          --no-verify-jwt
supabase functions deploy models            --no-verify-jwt
supabase functions deploy credits           --no-verify-jwt
supabase functions deploy chat              --no-verify-jwt
supabase functions deploy payments          --no-verify-jwt
supabase functions deploy providers         --no-verify-jwt
supabase functions deploy redeem            --no-verify-jwt
supabase functions deploy referrals         --no-verify-jwt
supabase functions deploy sociabuzz-webhook --no-verify-jwt
supabase functions deploy sponsors          --no-verify-jwt
supabase functions deploy waitlist          --no-verify-jwt
```

## 4. Smoke test

```sh
# Public model catalog
curl -fsS https://umjlmqeghfrfpduhkits.supabase.co/functions/v1/models

# Credits (expect 401 without token)
curl -i https://umjlmqeghfrfpduhkits.supabase.co/functions/v1/credits

# End-to-end CLI check
openmi models
openmi login
openmi whoami
openmi credits
openmi run "say hello in one sentence" --permission read-only
```
