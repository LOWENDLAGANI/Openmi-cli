use openmi_core::catalog::CatalogError;
use openmi_core::{convert_wallet_coins_to_pass, fetch_credit_status};

use crate::auth::device_flow::{resolve_api_base_url, DeviceAuthClient};
use crate::auth::{default_token_store, AuthError, TokenStore};
use crate::exit_codes::CliError;

pub async fn execute(
    json: bool,
    api_url: Option<String>,
    convert: Option<String>,
) -> Result<(), CliError> {
    let store = default_token_store()?;
    let stored = store.load()?.ok_or(AuthError::NotLoggedIn)?;
    let base_url = resolve_api_base_url(api_url.as_deref(), Some(&stored));
    let client = DeviceAuthClient::new(&base_url)?;
    let valid = client.ensure_valid_tokens(&store).await?;

    let endpoint = format!("{base_url}/functions/v1/credits");

    if let Some(plan_id) = convert {
        let plan_id = plan_id.trim();
        if plan_id != "pass-15" && plan_id != "pass-30" {
            return Err(CliError::Other(anyhow::anyhow!(
                "Invalid plan '{}'. Choose 'pass-15' or 'pass-30'.",
                plan_id
            )));
        }
        let res = match convert_wallet_coins_to_pass(&endpoint, &valid.access_token, plan_id).await {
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
                println!(
                    "Paid Until:    {}",
                    until.get(..10).unwrap_or(until)
                );
            }
            println!("Wallet Coins:  {} remaining", res.wallet_credit);
            println!("Daily Credits: {}", res.balance);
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
        let daily_cap = status
            .daily_limit
            .unwrap_or(if status.is_paid { 15 } else { 6 });
        if status.is_paid {
            if let Some(ref until) = status.paid_until {
                println!(
                    "Plan:          PAID (until {})",
                    until.get(..10).unwrap_or(until)
                );
            } else {
                println!("Plan:          PAID");
            }
        } else {
            println!("Plan:          FREE");
        }
        println!(
            "Daily Credits: {} / {} (resets 00:00 UTC)",
            status.balance, daily_cap
        );
        let token_cap = status.effective_daily_token_limit();
        if token_cap > 0 {
            println!(
                "Daily Tokens:  {} / {} (in + out, resets 00:00 UTC)",
                openmi_core::format_token_count(status.daily_tokens_used),
                openmi_core::format_token_count(token_cap)
            );
        } else {
            println!(
                "Daily Tokens:  {} (unlimited)",
                openmi_core::format_token_count(status.daily_tokens_used)
            );
        }
        println!(
            "Max Turns:     {} steps/prompt",
            status.effective_max_steps()
        );
        println!(
            "Wallet Coins:  {} (never expires · 1 Coin = 1 Credit)",
            status.wallet_credit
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
        if let Some((model, mins)) = status.active_pass_remaining() {
            println!("Active Pass:   {} ({}m remaining)", model, mins);
        } else {
            println!("Active Pass:   none (1-hr pass starts on your first prompt)");
        }
        if !status.is_paid {
            println!("Upgrade:       {}", status.effective_upgrade_url());
        }
    }
    Ok(())
}
