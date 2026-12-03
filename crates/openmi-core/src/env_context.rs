use std::env;
use std::path::Path;

use crate::permissions::PermissionMode;

/// Detected host operating system / runtime environment.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RuntimePlatform {
    AndroidTermux {
        tmpdir: Option<String>,
        prefix: Option<String>,
    },
    Windows,
    Wsl {
        distro: String,
    },
    MacOs,
    Linux,
    Other(String),
}

impl RuntimePlatform {
    /// Detect the current host platform from compile-time target and runtime env vars.
    pub fn detect() -> Self {
        Self::detect_with(env::consts::OS, |k| env::var(k).ok())
    }

    /// Testable platform detection using an explicit OS string and env lookup.
    pub fn detect_with<F>(target_os: &str, get_env: F) -> Self
    where
        F: Fn(&str) -> Option<String>,
    {
        if target_os == "windows" {
            return Self::Windows;
        }

        let termux_version = get_env("TERMUX_VERSION").filter(|s| !s.is_empty());
        let prefix = get_env("PREFIX").filter(|s| !s.is_empty());
        let android_root = get_env("ANDROID_ROOT").filter(|s| !s.is_empty());
        let is_termux_prefix = prefix
            .as_deref()
            .is_some_and(|p| p.contains("com.termux") || p.contains("/data/user/"));

        if target_os == "android"
            || termux_version.is_some()
            || is_termux_prefix
            || android_root.is_some()
        {
            let tmpdir = get_env("TMPDIR").filter(|s| !s.is_empty());
            return Self::AndroidTermux { tmpdir, prefix };
        }

        if target_os == "macos" {
            return Self::MacOs;
        }

        if target_os == "linux" {
            if let Some(distro) = get_env("WSL_DISTRO_NAME").filter(|s| !s.is_empty()) {
                return Self::Wsl { distro };
            }
            if get_env("WSL_INTEROP").filter(|s| !s.is_empty()).is_some() {
                return Self::Wsl {
                    distro: "WSL".to_string(),
                };
            }
            return Self::Linux;
        }

        Self::Other(target_os.to_string())
    }

    pub fn display_name(&self) -> String {
        let arch = env::consts::ARCH;
        match self {
            Self::AndroidTermux { .. } => format!("Android / Termux ({arch})"),
            Self::Windows => format!("Windows ({arch})"),
            Self::Wsl { distro } => format!("Linux / WSL ({distro}, {arch})"),
            Self::MacOs => format!("macOS ({arch})"),
            Self::Linux => format!("Linux ({arch})"),
            Self::Other(os) => format!("{os} ({arch})"),
        }
    }

    pub fn shell_name(&self) -> &'static str {
        match self {
            Self::Windows => "cmd /C (Windows Command Prompt)",
            _ => "sh -c (POSIX sh)",
        }
    }

    pub fn limitations_and_notes(&self) -> Vec<String> {
        match self {
            Self::AndroidTermux { tmpdir, prefix } => {
                let mut notes = vec![
                    "No `sudo` or root access by default; do not invoke `sudo`.".to_string(),
                    "Standard Linux paths `/tmp`, `/usr`, and `/etc` are not writable or non-standard."
                        .to_string(),
                ];
                if let Some(tmp) = tmpdir {
                    notes.push(format!("Use `$TMPDIR` (`{tmp}`) for temporary files, never `/tmp`."));
                } else {
                    notes.push("Use `$TMPDIR` for temporary files, never `/tmp`.".to_string());
                }
                if let Some(pref) = prefix {
                    notes.push(format!(
                        "System packages live under `$PREFIX` (`{pref}`); install packages with `pkg install <name>` if needed."
                    ));
                } else {
                    notes.push("Install Termux packages with `pkg install <name>` (not `apt` with `sudo`).".to_string());
                }
                notes.push(
                    "`run_command` executes via POSIX `sh -c`; invoke `bash -c` if bash-specific syntax is needed."
                        .to_string(),
                );
                notes
            }
            Self::Windows => vec![
                "`run_command` executes via `cmd /C` (NOT bash). Avoid POSIX-only syntax (`export`, `rm -rf`, `cat`, `ls`, `grep`, `<<EOF` heredocs).".to_string(),
                "Prefer built-in file tools (`read_file`, `edit_file`, `write_file`, `delete_file`, `move_file`, `grep`, `glob`, `list_dir`) over shell utilities; use `powershell -NoProfile -Command \"...\"` only when scripting is needed.".to_string(),
                "Filesystem paths are case-insensitive; built-in file tools accept forward slashes `/`.".to_string(),
            ],
            Self::Wsl { .. } => vec![
                "`run_command` executes via POSIX `sh -c` inside WSL (invoke `bash -c` if bash-specific syntax is needed).".to_string(),
                "Do not assume passwordless `sudo`. Native Linux paths are much faster for I/O than `/mnt/c/...`.".to_string(),
            ],
            Self::MacOs => vec![
                "`run_command` executes via POSIX `sh -c` (invoke `bash -c` or `zsh -c` if needed).".to_string(),
                "macOS ships BSD userland tools (e.g., `sed -i ''` differs from GNU `sed`); prefer built-in `edit_file`/`grep`/`glob`.".to_string(),
                "Do not assume passwordless `sudo`.".to_string(),
            ],
            Self::Linux => vec![
                "`run_command` executes via POSIX `sh -c` (invoke `bash -c` if bash-specific syntax is needed).".to_string(),
                "Do not assume passwordless `sudo`.".to_string(),
            ],
            Self::Other(_) => vec![
                "`run_command` executes via POSIX `sh -c`.".to_string(),
            ],
        }
    }
}

/// Detect the current git branch by reading `.git/HEAD` (no subprocess spawned).
pub fn detect_git_branch(workspace_root: &Path) -> Option<String> {
    let mut dir = Some(workspace_root);
    while let Some(current) = dir {
        let dot_git = current.join(".git");
        let head_path = if dot_git.is_dir() {
            Some(dot_git.join("HEAD"))
        } else if dot_git.is_file() {
            // Git worktree or submodule: `.git` file contains `gitdir: <path>`
            std::fs::read_to_string(&dot_git).ok().and_then(|raw| {
                raw.trim().strip_prefix("gitdir:").map(|p| {
                    let p = Path::new(p.trim());
                    if p.is_absolute() {
                        p.join("HEAD")
                    } else {
                        current.join(p).join("HEAD")
                    }
                })
            })
        } else {
            None
        };

        if let Some(head) = head_path {
            if let Ok(content) = std::fs::read_to_string(head) {
                let trimmed = content.trim();
                if let Some(branch) = trimmed.strip_prefix("ref: refs/heads/") {
                    return Some(branch.to_string());
                }
                if trimmed.len() >= 7 {
                    return Some(format!("detached@{}", &trimmed[..7]));
                }
            }
            return None;
        }
        dir = current.parent();
    }
    None
}

/// Detect common project stacks in `workspace_root` using fast file existence checks.
pub fn detect_project_stack(workspace_root: &Path) -> Vec<&'static str> {
    let mut stack = Vec::new();
    if workspace_root.join("Cargo.toml").exists() {
        stack.push("Rust (Cargo)");
    }
    if workspace_root.join("package.json").exists() {
        if workspace_root.join("pnpm-lock.yaml").exists() {
            stack.push("Node.js (pnpm)");
        } else if workspace_root.join("yarn.lock").exists() {
            stack.push("Node.js (yarn)");
        } else if workspace_root.join("bun.lockb").exists()
            || workspace_root.join("bun.lock").exists()
        {
            stack.push("Node.js / Bun");
        } else {
            stack.push("Node.js (npm)");
        }
    }
    if workspace_root.join("pyproject.toml").exists()
        || workspace_root.join("requirements.txt").exists()
    {
        stack.push("Python");
    }
    if workspace_root.join("go.mod").exists() {
        stack.push("Go");
    }
    if workspace_root.join("pom.xml").exists()
        || workspace_root.join("build.gradle").exists()
        || workspace_root.join("build.gradle.kts").exists()
    {
        stack.push("Java / JVM");
    }
    if workspace_root.join("CMakeLists.txt").exists() || workspace_root.join("Makefile").exists() {
        stack.push("C/C++ / Make");
    }
    stack
}

/// Build a concise, structured runtime environment system message for the agent.
pub fn build_runtime_environment_prompt(
    workspace_root: &Path,
    permission_mode: PermissionMode,
    plan_mode: bool,
    mcp_tool_names: &[String],
) -> String {
    let platform = RuntimePlatform::detect();
    build_runtime_environment_prompt_with(
        &platform,
        workspace_root,
        permission_mode,
        plan_mode,
        mcp_tool_names,
    )
}

pub fn build_runtime_environment_prompt_with(
    platform: &RuntimePlatform,
    workspace_root: &Path,
    permission_mode: PermissionMode,
    plan_mode: bool,
    mcp_tool_names: &[String],
) -> String {
    let mut lines = Vec::new();
    lines.push("## Runtime Environment".to_string());
    lines.push(format!("- OS: {}", platform.display_name()));
    lines.push(format!(
        "- Shell (`run_command`): {}",
        platform.shell_name()
    ));
    lines.push(format!(
        "- Workspace root: `{}` (file tools are sandboxed inside this directory)",
        workspace_root.display()
    ));

    let mode_desc = if plan_mode {
        "ReadOnly (Plan Mode active — inspect & plan only, mutating tools blocked)"
    } else {
        match permission_mode {
            PermissionMode::ReadOnly => "ReadOnly (mutating tools & shell commands are blocked)",
            PermissionMode::Ask => "Ask (mutating tools & shell commands require user approval)",
            PermissionMode::Trusted => {
                "Trusted (workspace file edits & shell commands auto-approved)"
            }
            PermissionMode::FullAccess => "FullAccess (all tools auto-approved)",
        }
    };
    lines.push(format!("- Permission mode: {mode_desc}"));

    if let Some(branch) = detect_git_branch(workspace_root) {
        lines.push(format!("- Git branch: `{branch}`"));
    }

    let stack = detect_project_stack(workspace_root);
    if !stack.is_empty() {
        lines.push(format!("- Detected project stack: {}", stack.join(", ")));
    }

    if !mcp_tool_names.is_empty() {
        let preview = if mcp_tool_names.len() <= 12 {
            mcp_tool_names.join(", ")
        } else {
            format!(
                "{}, ... (+{} more)",
                mcp_tool_names[..12].join(", "),
                mcp_tool_names.len() - 12
            )
        };
        lines.push(format!("- Connected MCP tools: {preview}"));
    }

    lines.push("- Platform constraints & tips:".to_string());
    for note in platform.limitations_and_notes() {
        lines.push(format!("  - {note}"));
    }

    lines.join("\n")
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    #[test]
    fn detects_android_termux_from_env() {
        let mut env_map = HashMap::new();
        env_map.insert("TERMUX_VERSION", "0.118.1");
        env_map.insert("TMPDIR", "/data/data/com.termux/files/usr/tmp");
        env_map.insert("PREFIX", "/data/data/com.termux/files/usr");

        let platform =
            RuntimePlatform::detect_with("linux", |k| env_map.get(k).map(|v| (*v).to_string()));
        assert_eq!(
            platform,
            RuntimePlatform::AndroidTermux {
                tmpdir: Some("/data/data/com.termux/files/usr/tmp".to_string()),
                prefix: Some("/data/data/com.termux/files/usr".to_string()),
            }
        );
        let notes = platform.limitations_and_notes().join("\n");
        assert!(notes.contains("No `sudo`"));
        assert!(notes.contains("$TMPDIR"));
        assert!(notes.contains("pkg install"));
    }

    #[test]
    fn detects_windows_and_wsl_and_macos() {
        let win = RuntimePlatform::detect_with("windows", |_| None);
        assert_eq!(win, RuntimePlatform::Windows);
        assert!(win.shell_name().contains("cmd /C"));

        let wsl = RuntimePlatform::detect_with("linux", |k| {
            (k == "WSL_DISTRO_NAME").then(|| "Ubuntu".to_string())
        });
        assert_eq!(
            wsl,
            RuntimePlatform::Wsl {
                distro: "Ubuntu".to_string()
            }
        );

        let mac = RuntimePlatform::detect_with("macos", |_| None);
        assert_eq!(mac, RuntimePlatform::MacOs);
        assert!(mac
            .limitations_and_notes()
            .join("\n")
            .contains("BSD userland"));
    }

    #[test]
    fn builds_runtime_prompt_with_git_stack_and_mcp_tools() {
        let tmp = tempfile::tempdir().unwrap();
        std::fs::write(
            tmp.path().join("Cargo.toml"),
            "[package]\nname = \"demo\"\n",
        )
        .unwrap();
        std::fs::create_dir_all(tmp.path().join(".git")).unwrap();
        std::fs::write(tmp.path().join(".git/HEAD"), "ref: refs/heads/feat/env\n").unwrap();

        let prompt = build_runtime_environment_prompt_with(
            &RuntimePlatform::Linux,
            tmp.path(),
            PermissionMode::Trusted,
            false,
            &["mcp__github__list_prs".to_string()],
        );
        assert!(prompt.contains("## Runtime Environment"));
        assert!(prompt.contains("Linux"));
        assert!(prompt.contains("sh -c"));
        assert!(prompt.contains("Git branch: `feat/env`"));
        assert!(prompt.contains("Rust (Cargo)"));
        assert!(prompt.contains("mcp__github__list_prs"));
        assert!(prompt.contains("Trusted"));
    }
}
