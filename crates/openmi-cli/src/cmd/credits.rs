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
                "Converted {} Coins into {} weighted tokens of overage quota.",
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
        if plan_id != "pass-15" && plan_id != "pass-30" {
            return Err(CliError::Other(anyhow::anyhow!(
                "Invalid plan '{}'. Choose 'pass-15' or 'pass-30'.",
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
        if status.is_paid {
            if let Some(ref until) = status.paid_until {
                println!(
                    "Plan:          {tier} (until {})",
                    until.get(..10).unwrap_or(until)
                );
            } else {
                println!("Plan:          {tier}");
            }
        } else {
            println!("Plan:          {tier}");
        }
        let quota_cap = status.effective_daily_quota_limit();
        if quota_cap > 0 {
            println!(
                "Daily Quota:   {} / {} weighted tokens (resets 00:00 UTC)",
                openmi_core::format_token_count(status.daily_quota_used),
                openmi_core::format_token_count(quota_cap)
            );
        } else {
            println!(
                "Daily Quota:   {} (unlimited)",
                openmi_core::format_token_count(status.daily_quota_used)
            );
        }
        println!(
            "Quota Wallet:  {} weighted tokens (overage, never expires)",
            openmi_core::format_token_count(status.quota_wallet)
        );
        println!(
            "Max Turns:     {} steps/prompt",
            status.effective_max_steps()
        );
        println!(
            "Wallet Coins:  {} (1 Coin = {} tokens via `openmi credits --convert-quota N`)",
            status.wallet_credit,
            openmi_core::format_token_count(status.effective_coin_quota_units())
        );
        let cost_15 = status.pass_15_coin_cost.unwrap_or(15);
        let cost_30 = status.pass_30_coin_cost.unwrap_or(29);
        let short_15 = (cost_15 - status.wallet_credit).max(0);
        let short_30 = (cost_30 - status.wallet_credit).max(0);
        println!(
            "Convert Plan:  pass-15: {} coins ({}) · pass-30: {} coins ({})",
            cost_15,
            if short_15 == 0 {
                "ready: openmi credits --convert pass-15".to_string()
            } else {
                format!("need {} more", short_15)
            },
            cost_30,
            if short_30 == 0 {
                "ready: openmi credits --convert pass-30".to_string()
            } else {
                format!("need {} more", short_30)
            },
        );
        if !status.is_paid {
            println!("Upgrade:       {}", status.effective_upgrade_url());
        }
    }
    Ok(())
}
