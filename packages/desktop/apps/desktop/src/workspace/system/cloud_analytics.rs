//! Lightweight best-effort launch analytics ping for Openmi Rune Desktop.
//! Respects `OPENMI_TELEMETRY=0` and `DO_NOT_TRACK=1`; skips `--fixture`, `--story`, and headless runs.

use std::time::{Duration, SystemTime, UNIX_EPOCH};

const DEFAULT_API_URL: &str = "https://umjlmqeghfrfpduhkits.supabase.co";

fn telemetry_disabled() -> bool {
    if std::env::args().any(|a| a == "--fixture" || a == "--story" || a == "--headless") {
        return true;
    }
    if let Ok(v) = std::env::var("OPENMI_TELEMETRY") {
        let s = v.trim();
        if s.eq_ignore_ascii_case("0")
            || s.eq_ignore_ascii_case("false")
            || s.eq_ignore_ascii_case("off")
            || s.eq_ignore_ascii_case("no")
        {
            return true;
        }
    }
    if let Ok(v) = std::env::var("DO_NOT_TRACK") {
        let s = v.trim();
        if s == "1" || s.eq_ignore_ascii_case("true") {
            return true;
        }
    }
    let mut cfg_paths = Vec::new();
    if let Ok(cfg_dir) = std::env::var("OPENMI_CONFIG_DIR") {
        let s = cfg_dir.trim();
        if !s.is_empty() {
            cfg_paths.push(std::path::PathBuf::from(s).join("telemetry.json"));
        }
    }
    if let Some(home) = rune::dirs::home_from(|k| std::env::var_os(k)) {
        cfg_paths.push(home.join(".config").join("openmi").join("telemetry.json"));
    }
    if let Some(d) = crate::workspace::system::dirs::config() {
        cfg_paths.push(d.join("telemetry.json"));
    }
    for p in cfg_paths {
        if let Ok(raw) = std::fs::read_to_string(p)
            && let Ok(val) = serde_json::from_str::<serde_json::Value>(&raw)
            && val.get("enabled").and_then(|v| v.as_bool()) == Some(false)
        {
            return true;
        }
    }
    false
}

fn normalized_os() -> &'static str {
    match std::env::consts::OS {
        "windows" => "windows",
        "macos" => "macos",
        "linux" => "linux",
        _ => "unknown",
    }
}

fn read_or_create_visitor_id() -> String {
    let dir = crate::workspace::system::dirs::config();
    if let Some(ref d) = dir {
        let file = d.join("analytics-id");
        if let Ok(existing) = std::fs::read_to_string(&file) {
            let trimmed = existing.trim();
            if trimmed.len() >= 8 {
                return trimmed.chars().take(64).collect();
            }
        }
    }
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0u128, |d| d.as_nanos());
    let pid = u128::from(std::process::id());
    let id = format!("{:016x}{:08x}", nanos as u64, (pid ^ (nanos >> 64)) as u32);
    if let Some(d) = dir {
        let _ = std::fs::create_dir_all(&d);
        let _ = std::fs::write(d.join("analytics-id"), format!("{id}\n"));
    }
    id
}

fn read_optional_access_token() -> Option<String> {
    let mut candidates = Vec::new();
    if let Ok(explicit) = std::env::var("OPENMI_CREDENTIALS_FILE") {
        let s = explicit.trim();
        if !s.is_empty() {
            candidates.push(std::path::PathBuf::from(s));
        }
    }
    if let Ok(cfg_dir) = std::env::var("OPENMI_CONFIG_DIR") {
        let s = cfg_dir.trim();
        if !s.is_empty() {
            candidates.push(std::path::PathBuf::from(s).join("credentials.json"));
        }
    }
    if let Some(home) = rune::dirs::home_from(|k| std::env::var_os(k)) {
        candidates.push(home.join(".config").join("openmi").join("credentials.json"));
    }
    if let Some(d) = crate::workspace::system::dirs::config() {
        candidates.push(d.join("credentials.json"));
    }
    let raw = candidates
        .into_iter()
        .find_map(|p| std::fs::read_to_string(p).ok())?;
    let val: serde_json::Value = serde_json::from_str(&raw).ok()?;
    let token = val.get("access_token")?.as_str()?.trim();
    if token.split('.').count() != 3 {
        return None;
    }
    if let Some(exp) = val.get("expires_at").and_then(|v| v.as_u64()) {
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |d| d.as_secs());
        if exp > 0 && exp <= now.saturating_add(30) {
            return None;
        }
    }
    Some(token.to_owned())
}

pub(crate) fn emit_app_open() {
    if telemetry_disabled() {
        return;
    }
    let _ = std::thread::Builder::new()
        .name("openmi-telemetry".into())
        .spawn(|| {
            let base = std::env::var("OPENMI_API_URL")
                .ok()
                .map(|s| s.trim().trim_end_matches('/').to_owned())
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| DEFAULT_API_URL.to_owned());
            let url = format!("{base}/functions/v1/track");
            let visitor_id = read_or_create_visitor_id();
            let session_id = format!(
                "{:016x}",
                SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .map_or(0u64, |d| d.as_nanos() as u64)
            );
            let payload = serde_json::json!({
                "event": "app_open",
                "path": "/desktop",
                "session_id": session_id,
                "visitor_id": visitor_id,
                "platform": "desktop",
                "os": normalized_os(),
                "device_type": "desktop",
                "browser": "app",
                "arch": std::env::consts::ARCH,
                "app_version": env!("CARGO_PKG_VERSION"),
                "props": {
                    "client": "rune_desktop"
                }
            });
            let Ok(body) = serde_json::to_string(&payload) else {
                return;
            };
            let agent = net_trust::build_agent(
                net_trust::with_external_buffers(net_trust::agent_config())
                    .timeout_global(Some(Duration::from_secs(6)))
                    .http_status_as_error(false)
                    .build(),
            );
            let mut req = agent.post(&url).header("Content-Type", "application/json");
            if let Some(token) = read_optional_access_token() {
                req = req.header("Authorization", &format!("Bearer {token}"));
            }
            let _ = req.send(body.as_str());
        });
}
