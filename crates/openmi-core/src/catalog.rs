use serde::{Deserialize, Serialize};
use std::fs;
use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};
use thiserror::Error;

#[derive(Debug, Error)]
pub enum CatalogError {
    #[error("HTTP request failed: {0}")]
    Http(#[from] reqwest::Error),

    #[error("unauthorized or expired token")]
    Unauthorized,

    #[error("unexpected status code: {0}")]
    UnexpectedStatus(u16),

    #[error("I/O error: {0}")]
    Io(#[from] std::io::Error),

    #[error("JSON error: {0}")]
    Json(#[from] serde_json::Error),

    #[error("{0}")]
    ApiMessage(String),
}

fn default_credit_cost() -> u32 {
    3
}

fn default_token_multiplier() -> f64 {
    1.0
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ModelInfo {
    pub id: String,
    pub label: String,
    pub context_window: u32,
    #[serde(default = "default_credit_cost")]
    pub credit_cost: u32,
    /// Token cost multiplier applied to (input + output) tokens per turn.
    /// `1.0` is the base rate, `0.0` means unmetered (BYOK), higher costs more quota.
    #[serde(default = "default_token_multiplier")]
    pub token_multiplier: f64,
    #[serde(default)]
    pub paid_only: bool,
    #[serde(default)]
    pub ultra_only: bool,
    /// User-facing name configured in the Admin Panel (falls back to `label`, then `id`).
    #[serde(default)]
    pub display_name: Option<String>,
    /// Optional short description shown in the `/model` selector.
    #[serde(default)]
    pub description: Option<String>,
    /// True when this model comes from the user's own BYOK provider configured at `/provider`.
    #[serde(default)]
    pub is_byok: bool,
    /// Optional provider display name for BYOK models (e.g. `OpenRouter`, `OpenAI`).
    #[serde(default)]
    pub provider_name: Option<String>,
    /// True when the admin requires a one-time data-collection consent prompt before using this model.
    #[serde(default)]
    pub requires_data_consent: bool,
    /// True when the authenticated user has already accepted the data-collection consent for this model.
    #[serde(default)]
    pub data_consent_accepted: bool,
}

impl ModelInfo {
    /// Name to show users: `display_name`, else `label`, else `id`.
    pub fn name(&self) -> &str {
        self.display_name
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .or_else(|| Some(self.label.trim()).filter(|s| !s.is_empty()))
            .unwrap_or(&self.id)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CreditStatus {
    pub balance: i64,
    pub plan: String,
    #[serde(default)]
    pub wallet_credit: i64,
    /// Legacy field retained for wire compatibility with older servers.
    #[serde(default)]
    pub daily_limit: Option<i64>,
    #[serde(default)]
    pub daily_tokens_used: i64,
    #[serde(default)]
    pub daily_token_limit: Option<i64>,
    /// Legacy bundle units consumed alias: ceil((input + output) * model multiplier).
    #[serde(default)]
    pub daily_quota_used: i64,
    #[serde(default)]
    pub daily_quota_limit: Option<i64>,
    /// One-time free starter quota granted into `quota_wallet` on signup (default 1,000,000).
    #[serde(default)]
    pub free_starter_quota: Option<i64>,
    #[serde(default)]
    pub starter_quota_granted: bool,
    /// Non-expiring PAYG/starter units, charged automatically after pass bundle is exhausted.
    #[serde(default)]
    pub quota_wallet: i64,
    /// Remaining units in the active duration-based pass bundle.
    #[serde(default)]
    pub pass_quota_remaining: i64,
    /// Total units granted for the active pass window.
    #[serde(default)]
    pub pass_quota_total: i64,
    /// Post-stream overshoot debt in units, auto-deducted on next top-up or pass.
    #[serde(default)]
    pub debt_units: i64,
    #[serde(default)]
    pub payg_mode: bool,
    /// Units granted per Reward/Coin / RM 1 (centralized default: 250,000).
    #[serde(default)]
    pub coin_quota_units: Option<i64>,
    #[serde(default)]
    pub is_paid: bool,
    #[serde(default)]
    pub has_paid: bool,
    #[serde(default)]
    pub paid_until: Option<String>,
    #[serde(default)]
    pub ultra_until: Option<String>,
    #[serde(default)]
    pub next_reset_at: Option<String>,
    #[serde(default)]
    pub active_model: Option<String>,
    #[serde(default)]
    pub pass_expires_at: Option<String>,
    #[serde(default)]
    pub payment_link: Option<String>,
    #[serde(default)]
    pub pay_url: Option<String>,
    #[serde(default)]
    pub provider_url: Option<String>,
    #[serde(default)]
    pub topup_paused: bool,
    #[serde(default)]
    pub pass_15_coin_cost: Option<i64>,
    #[serde(default)]
    pub pass_30_coin_cost: Option<i64>,
    #[serde(default)]
    pub ultra_30_coin_cost: Option<i64>,
}

impl CreditStatus {
    /// True when the user is on the Ultra tier.
    pub fn is_ultra(&self) -> bool {
        self.plan.eq_ignore_ascii_case("ultra")
    }

    /// True when the user can prompt `paid_only` models (active Paid or Ultra pass).
    pub fn can_use_paid_models(&self) -> bool {
        self.is_paid
    }

    /// True when the user can prompt `ultra_only` models (active Ultra pass).
    pub fn can_use_ultra_models(&self) -> bool {
        self.is_ultra()
    }

    /// Uppercase plan tier label (`ULTRA`, `PAID`, `PAYG`, or `FREE`).
    pub fn plan_label(&self) -> &'static str {
        if self.is_ultra() {
            "ULTRA"
        } else if self.is_paid {
            "PAID"
        } else if self.has_paid && self.quota_wallet > 0 {
            "QUOTA"
        } else {
            "FREE"
        }
    }

    /// Effective one-time free starter quota (default: 1,000,000 units).
    pub fn effective_free_starter_quota(&self) -> i64 {
        self.free_starter_quota
            .filter(|&v| v >= 0)
            .unwrap_or(1_000_000)
    }

    /// Effective total units in the active pass bundle (0 when no active pass).
    pub fn effective_pass_quota_total(&self) -> i64 {
        if self.pass_quota_total > 0 {
            self.pass_quota_total
        } else if self.is_paid {
            self.effective_daily_quota_limit()
        } else {
            0
        }
    }

    /// Effective remaining units in the active pass bundle (0 when no active pass).
    pub fn effective_pass_quota_remaining(&self) -> i64 {
        if self.pass_quota_total > 0 {
            self.pass_quota_remaining.max(0)
        } else if self.is_paid {
            let total = self.effective_daily_quota_limit();
            if total <= 0 {
                0
            } else {
                (total - self.daily_quota_used).max(0)
            }
        } else {
            0
        }
    }

    /// Legacy alias: effective bundle token cap (defaults: 0 Free, 50M Paid bundle, 200M Ultra bundle).
    pub fn effective_daily_token_limit(&self) -> i64 {
        self.daily_token_limit.unwrap_or(if self.is_ultra() {
            200_000_000
        } else if self.is_paid {
            50_000_000
        } else {
            0
        })
    }

    /// Legacy alias: effective bundle quota cap (defaults: 0 Free, 50M Paid bundle, 200M Ultra bundle).
    pub fn effective_daily_quota_limit(&self) -> i64 {
        self.daily_quota_limit.unwrap_or(if self.is_ultra() {
            200_000_000
        } else if self.is_paid {
            50_000_000
        } else {
            0
        })
    }

    /// Billable units still available (active pass bundle + unified starter/PAYG wallet).
    pub fn quota_remaining(&self) -> i64 {
        self.effective_pass_quota_remaining() + self.quota_wallet.max(0)
    }

    /// Units granted per Coin / RM 1 (default 250,000).
    pub fn effective_coin_quota_units(&self) -> i64 {
        self.coin_quota_units.filter(|&v| v > 0).unwrap_or(250_000)
    }

    pub fn effective_upgrade_url(&self) -> &str {
        self.pay_url
            .as_deref()
            .or(self.payment_link.as_deref())
            .unwrap_or("https://www.openmi.space/pay")
    }

    /// Resolve the web console `/provider` URL for managing BYOK API keys.
    pub fn effective_provider_url(&self) -> Option<String> {
        if let Some(u) = self
            .provider_url
            .as_deref()
            .map(str::trim)
            .filter(|s| s.starts_with("http://") || s.starts_with("https://"))
        {
            return Some(u.to_string());
        }
        // Derive `/provider` from `pay_url` when it points to the Openmi web console (`/pay`).
        if let Some(pay) = self.pay_url.as_deref().map(str::trim) {
            if let Some(prefix) = pay.strip_suffix("/pay") {
                return Some(format!("{prefix}/provider"));
            }
        }
        None
    }
}

/// Format a token count concisely (e.g. `2.00M`, `450.0k`, `850`).
pub fn format_token_count(tokens: i64) -> String {
    if tokens >= 1_000_000 {
        format!("{:.2}M", tokens as f64 / 1_000_000.0)
    } else if tokens >= 1_000 {
        format!("{:.1}k", tokens as f64 / 1_000.0)
    } else {
        tokens.to_string()
    }
}

/// Parse an RFC3339 UTC timestamp (e.g. `2026-11-26T09:30:00Z` or `+00:00`) into Unix seconds.
pub fn parse_rfc3339_utc_secs(iso: &str) -> Option<i64> {
    let s = iso.trim();
    if s.len() < 19 {
        return None;
    }
    let year: i64 = s.get(0..4)?.parse().ok()?;
    let month: u32 = s.get(5..7)?.parse().ok()?;
    let day: u32 = s.get(8..10)?.parse().ok()?;
    let hour: i64 = s.get(11..13)?.parse().ok()?;
    let min: i64 = s.get(14..16)?.parse().ok()?;
    let sec: i64 = s.get(17..19)?.parse().ok()?;
    if !(1..=12).contains(&month) || !(1..=31).contains(&day) {
        return None;
    }
    // Howard Hinnant's days_from_civil algorithm (UTC proleptic Gregorian calendar).
    let y = year - if month <= 2 { 1 } else { 0 };
    let era = y.div_euclid(400);
    let yoe = y.rem_euclid(400);
    let m = month as i64;
    let doy = (153 * (m + if m > 2 { -3 } else { 9 }) + 2) / 5 + day as i64 - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + doe - 719_468;
    Some(days * 86_400 + hour * 3_600 + min * 60 + sec)
}

/// Return remaining minutes (rounded up, min 1) until `iso`, or `None` if already expired.
pub fn remaining_minutes_from_rfc3339(iso: &str) -> Option<u64> {
    let target = parse_rfc3339_utc_secs(iso)?;
    let now = SystemTime::now().duration_since(UNIX_EPOCH).ok()?.as_secs() as i64;
    let diff = target - now;
    if diff <= 0 {
        None
    } else {
        Some((diff as u64).div_ceil(60))
    }
}

/// Static fallback model list used when the remote catalog and local cache are unavailable.
pub fn fallback_models() -> Vec<ModelInfo> {
    vec![ModelInfo {
        id: "openmi-default".to_string(),
        label: "Openmi Default".to_string(),
        context_window: 128_000,
        credit_cost: 3,
        token_multiplier: 1.0,
        paid_only: false,
        ultra_only: false,
        display_name: None,
        description: None,
        is_byok: false,
        provider_name: None,
        requires_data_consent: false,
        data_consent_accepted: false,
    }]
}

/// Fetch models from `endpoint` (via rustls), updating `cache_path` on success, or falling back
/// to the cached file / static defaults on network failure.
pub async fn fetch_models_with_fallback(
    endpoint: Option<&str>,
    bearer_token: Option<&str>,
    cache_path: Option<&Path>,
) -> Vec<ModelInfo> {
    if let Some(url) = endpoint {
        if let Ok(models) = fetch_models_remote(url, bearer_token).await {
            if let Some(path) = cache_path {
                if let Ok(bytes) = serde_json::to_vec_pretty(&models) {
                    let _ = openmi_platform::atomic_write(path, &bytes);
                }
            }
            return models;
        }
    }

    if let Some(path) = cache_path {
        if let Ok(bytes) = fs::read(path) {
            if let Ok(cached) = serde_json::from_slice::<Vec<ModelInfo>>(&bytes) {
                if !cached.is_empty() {
                    return cached;
                }
            }
        }
    }

    fallback_models()
}

async fn fetch_models_remote(
    url: &str,
    bearer_token: Option<&str>,
) -> Result<Vec<ModelInfo>, CatalogError> {
    let client = reqwest::Client::builder().build()?;
    let mut req = client.get(url);
    if let Some(tok) = bearer_token {
        req = req.bearer_auth(tok);
    }
    let resp = req.send().await?;
    if resp.status().as_u16() == 401 {
        return Err(CatalogError::Unauthorized);
    }
    if !resp.status().is_success() {
        return Err(CatalogError::UnexpectedStatus(resp.status().as_u16()));
    }
    Ok(resp.json::<Vec<ModelInfo>>().await?)
}

/// Record the authenticated user's one-time data-collection consent for `model_id`
/// against the `/functions/v1/models` endpoint.
pub async fn accept_model_data_consent(
    endpoint: &str,
    bearer_token: &str,
    model_id: &str,
) -> Result<(), CatalogError> {
    let client = reqwest::Client::builder().build()?;
    let resp = client
        .post(endpoint)
        .bearer_auth(bearer_token)
        .json(&serde_json::json!({
            "action": "accept_data_consent",
            "model_id": model_id,
        }))
        .send()
        .await?;
    if resp.status().as_u16() == 401 {
        return Err(CatalogError::Unauthorized);
    }
    if !resp.status().is_success() {
        let status = resp.status().as_u16();
        let body = resp.text().await.unwrap_or_default();
        if let Ok(val) = serde_json::from_str::<serde_json::Value>(&body) {
            if let Some(msg) = val
                .get("message")
                .or_else(|| val.get("error"))
                .and_then(|v| v.as_str())
            {
                return Err(CatalogError::ApiMessage(msg.to_string()));
            }
        }
        return Err(CatalogError::UnexpectedStatus(status));
    }
    Ok(())
}

/// Fetch credit balance from the managed proxy endpoint (rustls-only).
pub async fn fetch_credit_status(
    endpoint: &str,
    bearer_token: &str,
) -> Result<CreditStatus, CatalogError> {
    let client = reqwest::Client::builder().build()?;
    let resp = client
        .get(endpoint)
        .bearer_auth(bearer_token)
        .send()
        .await?;
    if resp.status().as_u16() == 401 {
        return Err(CatalogError::Unauthorized);
    }
    if !resp.status().is_success() {
        return Err(CatalogError::UnexpectedStatus(resp.status().as_u16()));
    }
    Ok(resp.json::<CreditStatus>().await?)
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ConvertCoinsResult {
    pub ok: bool,
    pub plan_id: String,
    pub days_added: i64,
    pub coins_spent: i64,
    pub wallet_credit: i64,
    pub balance: i64,
    pub paid_until: Option<String>,
    pub plan: String,
}

/// Convert wallet coins into a paid pass (`pass-15` or `pass-30`) via `POST /functions/v1/credits`.
pub async fn convert_wallet_coins_to_pass(
    endpoint: &str,
    bearer_token: &str,
    plan_id: &str,
) -> Result<ConvertCoinsResult, CatalogError> {
    let client = reqwest::Client::builder().build()?;
    let resp = client
        .post(endpoint)
        .bearer_auth(bearer_token)
        .json(&serde_json::json!({ "plan_id": plan_id }))
        .send()
        .await?;
    let status = resp.status();
    if status.as_u16() == 401 {
        return Err(CatalogError::Unauthorized);
    }
    if !status.is_success() {
        let body = resp.text().await.unwrap_or_default();
        if let Ok(v) = serde_json::from_str::<serde_json::Value>(&body) {
            if let Some(msg) = v.get("message").and_then(|m| m.as_str()) {
                return Err(CatalogError::ApiMessage(msg.to_string()));
            }
        }
        return Err(CatalogError::UnexpectedStatus(status.as_u16()));
    }
    Ok(resp.json::<ConvertCoinsResult>().await?)
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ConvertQuotaResult {
    pub ok: bool,
    pub coins_spent: i64,
    pub units_granted: i64,
    pub wallet_credit: i64,
    pub quota_wallet: i64,
}

/// Convert Wallet Coins into non-expiring overage quota via `POST /functions/v1/credits`.
pub async fn convert_coins_to_quota(
    endpoint: &str,
    bearer_token: &str,
    coins: i64,
) -> Result<ConvertQuotaResult, CatalogError> {
    let client = reqwest::Client::builder().build()?;
    let resp = client
        .post(endpoint)
        .bearer_auth(bearer_token)
        .json(&serde_json::json!({ "action": "convert_quota", "coins": coins }))
        .send()
        .await?;
    let status = resp.status();
    if status.as_u16() == 401 {
        return Err(CatalogError::Unauthorized);
    }
    if !status.is_success() {
        let body = resp.text().await.unwrap_or_default();
        if let Ok(v) = serde_json::from_str::<serde_json::Value>(&body) {
            if let Some(msg) = v.get("message").and_then(|m| m.as_str()) {
                return Err(CatalogError::ApiMessage(msg.to_string()));
            }
        }
        return Err(CatalogError::UnexpectedStatus(status.as_u16()));
    }
    Ok(resp.json::<ConvertQuotaResult>().await?)
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SponsorAd {
    pub id: String,
    pub brand_name: String,
    pub tagline: String,
    pub url: String,
}

#[derive(Debug, Deserialize)]
struct SponsorsEnvelope {
    #[serde(default)]
    sponsors: Vec<SponsorAd>,
}

/// Fetch active operator-approved CLI sponsors (short timeout, non-fatal on failure).
pub async fn fetch_active_sponsors(endpoint: &str) -> Result<Vec<SponsorAd>, CatalogError> {
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(4))
        .build()?;
    let resp = client.get(endpoint).send().await?;
    if !resp.status().is_success() {
        return Err(CatalogError::UnexpectedStatus(resp.status().as_u16()));
    }
    let env = resp.json::<SponsorsEnvelope>().await?;
    Ok(env.sponsors)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn fetch_models_uses_cache_when_offline() {
        let tmp = tempfile::tempdir().unwrap();
        let cache = tmp.path().join("models.json");
        let cached = vec![ModelInfo {
            id: "cached-model".to_string(),
            label: "Cached Model".to_string(),
            context_window: 64_000,
            credit_cost: 3,
            token_multiplier: 1.0,
            paid_only: true,
            ultra_only: false,
            display_name: None,
            description: None,
            is_byok: false,
            provider_name: None,
            requires_data_consent: false,
            data_consent_accepted: false,
        }];
        fs::write(&cache, serde_json::to_vec(&cached).unwrap()).unwrap();

        let models = fetch_models_with_fallback(None, None, Some(&cache)).await;
        assert_eq!(models, cached);
    }

    #[test]
    fn model_name_prefers_display_name_then_label_then_id() {
        let mut m = ModelInfo {
            id: "deepseek-chat".into(),
            label: "DS".into(),
            context_window: 64_000,
            credit_cost: 2,
            token_multiplier: 1.0,
            paid_only: false,
            ultra_only: false,
            display_name: Some("  DeepSeek Fast ".into()),
            description: None,
            is_byok: false,
            provider_name: None,
            requires_data_consent: false,
            data_consent_accepted: false,
        };
        assert_eq!(m.name(), "DeepSeek Fast");
        m.display_name = None;
        assert_eq!(m.name(), "DS");
        m.label.clear();
        assert_eq!(m.name(), "deepseek-chat");
    }

    #[tokio::test]
    async fn fetch_models_uses_static_fallback_without_cache() {
        let models = fetch_models_with_fallback(None, None, None).await;
        assert_eq!(models, fallback_models());
    }

    #[test]
    fn deserializes_legacy_and_extended_payloads() {
        let legacy_model: ModelInfo =
            serde_json::from_str(r#"{"id":"m1","label":"M1","context_window":128000}"#).unwrap();
        assert_eq!(legacy_model.credit_cost, 3);
        assert_eq!(legacy_model.token_multiplier, 1.0);
        assert!(!legacy_model.paid_only);
        assert!(!legacy_model.is_byok);
        assert_eq!(legacy_model.provider_name, None);

        let byok_model: ModelInfo = serde_json::from_str(
            r#"{"id":"byok:11111111-1111-1111-1111-111111111111:gpt-4o","label":"GPT-4o","context_window":128000,"credit_cost":0,"paid_only":false,"is_byok":true,"provider_name":"OpenAI"}"#,
        )
        .unwrap();
        assert!(byok_model.is_byok);
        assert_eq!(byok_model.credit_cost, 0);
        assert_eq!(byok_model.provider_name.as_deref(), Some("OpenAI"));

        let legacy_credit: CreditStatus = serde_json::from_str(
            r#"{"balance":6,"plan":"free","quota_wallet":1000000,"pay_url":"https://www.openmi.space/pay"}"#,
        )
        .unwrap();
        assert_eq!(legacy_credit.wallet_credit, 0);
        assert!(!legacy_credit.is_paid);
        assert!(!legacy_credit.can_use_paid_models());
        assert_eq!(legacy_credit.plan_label(), "FREE");
        assert_eq!(legacy_credit.quota_remaining(), 1_000_000);
        assert_eq!(legacy_credit.effective_daily_token_limit(), 0);
        assert_eq!(
            legacy_credit.effective_provider_url().as_deref(),
            Some("https://www.openmi.space/provider")
        );

        assert_eq!(legacy_credit.effective_daily_quota_limit(), 0);
        assert_eq!(legacy_credit.effective_coin_quota_units(), 250_000);

        let paid_credit: CreditStatus = serde_json::from_str(
            r#"{"balance":15,"plan":"paid","is_paid":true,"daily_tokens_used":1250000,"daily_token_limit":7000000,"daily_quota_used":275000,"daily_quota_limit":5000000,"quota_wallet":80000,"provider_url":"https://www.openmi.space/provider"}"#,
        )
        .unwrap();
        assert_eq!(paid_credit.daily_tokens_used, 1_250_000);
        assert_eq!(paid_credit.effective_daily_token_limit(), 7_000_000);
        assert_eq!(paid_credit.effective_daily_quota_limit(), 5_000_000);
        assert_eq!(paid_credit.quota_remaining(), 4_725_000 + 80_000);
        assert_eq!(
            paid_credit.effective_provider_url().as_deref(),
            Some("https://www.openmi.space/provider")
        );

        let ultra_credit: CreditStatus = serde_json::from_str(
            r#"{"balance":150,"plan":"ultra","is_ultra":true,"is_paid":true}"#,
        )
        .unwrap();
        assert_eq!(ultra_credit.effective_daily_quota_limit(), 200_000_000);
        assert_eq!(ultra_credit.effective_pass_quota_total(), 200_000_000);

        let bundle_credit: CreditStatus = serde_json::from_str(
            r#"{"balance":0,"plan":"paid","is_paid":true,"has_paid":true,"pass_quota_total":2500000,"pass_quota_remaining":1800000,"quota_wallet":500000,"free_starter_quota":1000000,"starter_quota_granted":true}"#,
        )
        .unwrap();
        assert_eq!(bundle_credit.effective_pass_quota_total(), 2_500_000);
        assert_eq!(bundle_credit.effective_pass_quota_remaining(), 1_800_000);
        assert_eq!(bundle_credit.quota_remaining(), 2_300_000);
        assert_eq!(bundle_credit.effective_free_starter_quota(), 1_000_000);
        assert!(bundle_credit.can_use_paid_models());

        let payg_credit: CreditStatus = serde_json::from_str(
            r#"{"balance":0,"plan":"free","is_paid":false,"has_paid":true,"quota_wallet":1250000,"payg_mode":true}"#,
        )
        .unwrap();
        assert_eq!(payg_credit.plan_label(), "QUOTA");
        assert!(!payg_credit.can_use_paid_models());
        assert_eq!(payg_credit.effective_pass_quota_total(), 0);
        assert_eq!(payg_credit.quota_remaining(), 1_250_000);

        assert_eq!(format_token_count(500), "500");
        assert_eq!(format_token_count(12_500), "12.5k");
        assert_eq!(format_token_count(2_000_000), "2.00M");
        assert_eq!(format_token_count(7_000_000), "7.00M");

        assert_eq!(parse_rfc3339_utc_secs("1970-01-01T00:00:00Z"), Some(0));
        assert_eq!(
            parse_rfc3339_utc_secs("2026-11-26T00:00:00+00:00"),
            Some(1_795_651_200)
        );
    }
}
