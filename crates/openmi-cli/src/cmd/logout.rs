use std::time::Duration;

use anyhow::Result;

use openmi_client::auth::device_flow::{resolve_anon_key, DEFAULT_API_BASE_URL};

use crate::auth::{default_token_store, TokenStore};

pub async fn execute() -> Result<()> {
    let store = default_token_store()?;
    if let Ok(Some(tokens)) = store.load() {
        let access = tokens.access_token.trim();
        if !access.is_empty() {
            let base = tokens
                .api_base_url
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or(DEFAULT_API_BASE_URL);
            let url = format!("{}/auth/v1/logout?scope=local", base.trim_end_matches('/'));
            if let Ok(client) = reqwest::Client::builder()
                .timeout(Duration::from_secs(5))
                .build()
            {
                let mut req = client
                    .post(&url)
                    .header("Authorization", format!("Bearer {access}"))
                    .header("Content-Type", "application/json")
                    .body("{}");
                if let Some(anon) = resolve_anon_key(&base) {
                    req = req.header("apikey", anon);
                }
                let _ = req.send().await;
            }
        }
    }
    store.clear()?;
    println!("Logged out (revoked session and cleared stored credentials).");
    Ok(())
}
