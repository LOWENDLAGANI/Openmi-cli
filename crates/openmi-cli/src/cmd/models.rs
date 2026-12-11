use openmi_core::fetch_models_with_fallback;
use openmi_platform::AppPaths;

use crate::auth::require_signed_in;
use crate::exit_codes::CliError;

pub async fn execute(json: bool, api_url: Option<String>) -> Result<(), CliError> {
    let (valid, base_url) = require_signed_in(api_url.as_deref()).await?;

    let endpoint = format!("{base_url}/functions/v1/models");
    let cache_path = AppPaths::resolve().ok().map(|p| p.models_cache_file());
    let models = fetch_models_with_fallback(
        Some(&endpoint),
        Some(valid.access_token.as_str()),
        cache_path.as_deref(),
    )
    .await;

    if json {
        println!(
            "{}",
            serde_json::to_string_pretty(&models).map_err(anyhow::Error::from)?
        );
    } else {
        for m in models {
            if m.is_byok {
                let prov = m.provider_name.as_deref().unwrap_or("BYOK");
                println!(
                    "{:<28} {:<24}  [BYOK · unmetered · {}]  {}k ctx",
                    m.id,
                    m.name(),
                    prov,
                    m.context_window / 1000
                );
            } else {
                let tier = if m.ultra_only {
                    "[Ultra]"
                } else if m.paid_only {
                    "[Paid]"
                } else {
                    "Free"
                };
                println!(
                    "{:<28} {:<24} x{:<4.1}      {:<7}  {}k ctx",
                    m.id,
                    m.name(),
                    m.token_multiplier,
                    tier,
                    m.context_window / 1000
                );
            }
        }
    }

    Ok(())
}
