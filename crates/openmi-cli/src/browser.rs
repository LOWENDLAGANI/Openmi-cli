use std::env;
use std::process::{Command, Stdio};

/// Best-effort cross-platform browser launcher (Android/Termux, macOS, Windows, Linux/WSL).
/// Uses `opener` on desktop OSes (including Windows ShellExecuteW, which safely supports `&` in
/// query strings without `cmd.exe` shell escaping) and Termux launchers on Android.
/// Returns `true` if a launcher command was spawned successfully.
pub fn open_url(url: &str) -> bool {
    let trimmed = url.trim();
    if !(trimmed.starts_with("https://") || trimmed.starts_with("http://")) {
        return false;
    }
    // Reject control characters, whitespace, and shell metacharacters.
    if trimmed.chars().any(|c| {
        c.is_control()
            || c.is_whitespace()
            || matches!(c, '"' | '\'' | '`' | '|' | '^' | '<' | '>' | ';')
    }) {
        return false;
    }

    // Termux / Android: prefer `termux-open-url`, falling back to `am start`.
    if cfg!(target_os = "android") || env::var_os("TERMUX_VERSION").is_some() {
        if spawn_silent("termux-open-url", &[trimmed]) {
            return true;
        }
        return spawn_silent(
            "am",
            &["start", "-a", "android.intent.action.VIEW", "-d", trimmed],
        );
    }

    // On WSL, `wslview` opens the Windows host browser directly.
    #[cfg(all(unix, not(target_os = "macos")))]
    if env::var_os("WSL_DISTRO_NAME").is_some() && spawn_silent("wslview", &[trimmed]) {
        return true;
    }

    opener::open(trimmed).is_ok()
}

fn spawn_silent(program: &str, args: &[&str]) -> bool {
    Command::new(program)
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .is_ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_non_http_urls() {
        assert!(!open_url("javascript:alert(1)"));
        assert!(!open_url("file:///etc/passwd"));
        assert!(!open_url(""));
        assert!(!open_url("https://example.com/|calc.exe"));
        assert!(!open_url("https://example.com/\nwhoami"));
    }
}
