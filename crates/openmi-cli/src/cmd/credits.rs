use openmi_core::catalog::CatalogError;
use openmi_core::{convert_coins_to_quota, convert_wallet_coins_to_pass, fetch_credit_status};

use crate::auth::device_flow::{resolve_api_base_url, DeviceAuthClient};
use crate::auth::{default_token_store, AuthError, TokenStore};
use crate::exit_codes::CliError;

pub async fn execute(
    json: bool,
    api_url: Option<String>,
    convert: Option<String>,
    convert_quota: Option<i64>,
) -> Result<(), CliError> {
    let store = default_token_store()?;
    let stored = store.load()?.ok_or(AuthError::NotLoggedIn)?;
    let base_url = resolve_api_base_url(api_url.as_deref(), Some(&stored));
    let client = DeviceAuthClient::new(&base_url)?;
    let valid = client.ensure_valid_tokens(&store).await?;

    let endpoint = format!("{base_url}/functions/v1/credits");

    if let Some(coins) = convert_quota {
        if coins <= 0 {
            return Err(CliError::Other(anyhow::anyhow!(
                "Enter a positive number of Coins to convert."
            )));
        }
        let res = match convert_coins_to_quota(&endpoint, &valid.access_token, coins).await {
            Ok(r) => r,
            Err(CatalogError::Unauthorized) => return Err(CliError::Auth(AuthError::Revoked)),
            Err(err) => return Err(CliError::Other(err.into())),
        };
        if json {
            println!(
                "{}",
                serde_json::to_string_pretty(&res).map_err(anyhow::Error::from)?
            );
        } else {
            println!(
                "Converted {} Coins into {} tokens of overage quota.",
                res.coins_spent,
                openmi_core::format_token_count(res.units_granted)
            );
            println!(
                "Quota Wallet:  {}",
                openmi_core::format_token_count(res.quota_wallet)
            );
            println!("Wallet Coins:  {} remaining", res.wallet_credit);
        }
        return Ok(());
    }

    if let Some(plan_id) = convert {
        let plan_id = plan_id.trim();
        if plan_id != "pass-15" && plan_id != "pass-30" && plan_id != "ultra-30" {
            return Err(CliError::Other(anyhow::anyhow!(
                "Invalid plan '{}'. Choose 'pass-15', 'pass-30', or 'ultra-30'.",
                plan_id
            )));
        }
        let res = match convert_wallet_coins_to_pass(&endpoint, &valid.access_token, plan_id).await
        {
            Ok(r) => r,
            Err(CatalogError::Unauthorized) => return Err(CliError::Auth(AuthError::Revoked)),
            Err(err) => return Err(CliError::Other(err.into())),
        };
        if json {
            println!(
                "{}",
                serde_json::to_string_pretty(&res).map_err(anyhow::Error::from)?
            );
        } else {
            println!(
                "Converted {} Wallet Coins into {} (+{} days)!",
                res.coins_spent, res.plan_id, res.days_added
            );
            if let Some(ref until) = res.paid_until {
                println!("Paid Until:    {}", until.get(..10).unwrap_or(until));
            }
            println!("Wallet Coins:  {} remaining", res.wallet_credit);
        }
        return Ok(());
    }

    let status = match fetch_credit_status(&endpoint, &valid.access_token).await {
        Ok(s) => s,
        Err(CatalogError::Unauthorized) => return Err(CliError::Auth(AuthError::Revoked)),
        Err(err) => return Err(CliError::Other(err.into())),
    };

    if json {
        println!(
            "{}",
            serde_json::to_string_pretty(&status).map_err(anyhow::Error::from)?
        );
    } else {
        let tier = status.plan_label();
        let active_until = if status.is_ultra() {
            status
                .ultra_until
                .as_deref()
                .or(status.paid_until.as_deref())
        } else {
            status.paid_until.as_deref()
        };
        if status.is_paid {
            if let Some(until) = active_until {
                println!(
                    "Plan:          {tier} (until {})",
                    until.get(..10).unwrap_or(until)
                );
            } else {
                println!("Plan:          {tier}");
            }
            let total = status
                .pass_quota_total
                .max(status.effective_daily_quota_limit());
            let remaining = if status.pass_quota_total > 0 {
                status.pass_quota_remaining.max(0)
            } else {
                (total - status.daily_quota_used).max(0)
            };
            println!(
                "Pass Bundle:   {} / {} units remaining",
                openmi_core::format_token_count(remaining),
                openmi_core::format_token_count(total)
            );
        } else {
            println!("Plan:          {tier}");
            let quota_cap = status.effective_daily_quota_limit();
            if quota_cap > 0 {
                println!(
                    "Free Daily:    {} / {} units used (resets 00:00 UTC)",
                    openmi_core::format_token_count(status.daily_quota_used),
                    openmi_core::format_token_count(quota_cap)
                );
            } else {
                println!("Free Daily:    0 units (PAYG mode)");
            }
        }
        println!(
            "PAYG Wallet:   {} units (never expires · 250k units / RM 1)",
            openmi_core::format_token_count(status.quota_wallet)
        );
        if status.debt_units > 0 {
            println!(
                "Overage Debt:  {} units (auto-settled on next top-up or pass)",
                openmi_core::format_token_count(status.debt_units)
            );
        }
        println!(
            "Max Turns:     {} steps/prompt",
            status.effective_max_steps()
        );
        println!(
            "Promo Coins:   {} (1 Coin = {} units via `openmi credits --convert-quota N`)",
            status.wallet_credit,
            openmi_core::format_token_count(status.effective_coin_quota_units())
        );
        let cost_15 = status.pass_15_coin_cost.unwrap_or(15);
        let cost_30 = status.pass_30_coin_cost.unwrap_or(29);
        let cost_ultra = status.ultra_30_coin_cost.unwrap_or(89);
        let short_15 = (cost_15 - status.wallet_credit).max(0);
        let short_30 = (cost_30 - status.wallet_credit).max(0);
        let short_ultra = (cost_ultra - status.wallet_credit).max(0);
        println!(
            "Convert Plan:  pass-15: {}c ({}) · pass-30: {}c ({}) · ultra-30: {}c ({})",
            cost_15,
            if short_15 == 0 {
                "ready".to_string()
            } else {
                format!("need {}", short_15)
            },
            cost_30,
            if short_30 == 0 {
                "ready".to_string()
            } else {
                format!("need {}", short_30)
            },
            cost_ultra,
            if short_ultra == 0 {
                "ready".to_string()
            } else {
                format!("need {}", short_ultra)
            },
        );
        println!(
            "Top Up / Pass: {} (RM 5 = 1.25M never-expiring PAYG units)",
            status.effective_upgrade_url()
        );
    }
    Ok(())
}
