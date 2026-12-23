use std::collections::BTreeMap;
use std::env;
use std::fs;
use std::path::{Path, PathBuf};

use openmi_core::{
    load_merged_mcp_config_with_trust, remove_mcp_token, save_mcp_token, McpConfigFile, McpManager,
    McpServerConfig, ToolRegistry,
};
use openmi_platform::{atomic_write, AppPaths};

use crate::auth::require_signed_in;
use crate::exit_codes::CliError;

pub async fn list(cwd: Option<PathBuf>, json: bool) -> Result<(), CliError> {
    let _ = require_signed_in(None).await?;

    let workdir = match cwd {
        Some(dir) => dir,
        None => env::current_dir().map_err(anyhow::Error::from)?,
    };

    let trusted = crate::trust::ensure_workspace_trust(&workdir, !json);
    let cfg =
        load_merged_mcp_config_with_trust(None, &workdir, trusted).map_err(anyhow::Error::from)?;
    if cfg.mcp_servers.is_empty() {
        if json {
            println!("[]");
        } else {
            println!("No MCP servers configured.");
            println!("Add one with: openmi mcp add <name> <https-url-or-command> [--project]");
        }
        return Ok(());
    }

    let mut manager = McpManager::from_config(&workdir, cfg);
    let mut registry = ToolRegistry::new();
    manager.start_all(&mut registry).await;
    let statuses = manager.statuses();
    manager.shutdown_all().await;

    if json {
        println!(
            "{}",
            serde_json::to_string_pretty(&statuses).map_err(anyhow::Error::from)?
        );
    } else {
        for s in statuses {
            let state = if s.running { "ok" } else { "error" };
            let auth = if s.auth_status.is_empty() {
                String::new()
            } else {
                format!(", auth: {}", s.auth_status)
            };
            println!("{} [{state}{auth}] ({})", s.name, s.command);
            if let Some(err) = s.error {
                println!("  error: {err}");
            } else if s.tools.is_empty() {
                println!("  (no tools)");
            } else {
                for tool in s.tools {
                    println!("  - {tool}");
                }
            }
        }
    }

    Ok(())
}

/// Persist a stdio or web-hosted HTTP MCP server entry to global or project `mcp.json`.
pub fn save_server_config(
    name: &str,
    target: &str,
    extra_args: Vec<String>,
    headers: Vec<String>,
    token: Option<String>,
    project: bool,
    workdir: &Path,
) -> Result<(PathBuf, McpServerConfig), CliError> {
    let trimmed_name = name.trim();
    if trimmed_name.is_empty() || trimmed_name.contains(char::is_whitespace) {
        return Err(CliError::Usage("MCP server name cannot be empty or contain spaces.".to_string()));
    }
    let trimmed_target = target.trim();
    if trimmed_target.is_empty() {
        return Err(CliError::Usage("MCP server URL or command cannot be empty.".to_string()));
    }

    let mut parsed_headers = BTreeMap::new();
    for h in headers {
        let Some((k, v)) = h.split_once('=').or_else(|| h.split_once(':')) else {
            return Err(CliError::Usage(format!(
                "Invalid header `{h}` (expected `Key=Value` or `Key: Value`)."
            )));
        };
        parsed_headers.insert(k.trim().to_string(), v.trim().to_string());
    }

    let cfg = if trimmed_target.starts_with("https://") || trimmed_target.starts_with("http://") {
        McpServerConfig {
            url: Some(trimmed_target.to_string()),
            headers: parsed_headers,
            ..Default::default()
        }
    } else {
        McpServerConfig {
            command: trimmed_target.to_string(),
            args: extra_args,
            ..Default::default()
        }
    };

    let config_path = if project {
        workdir.join(".openmi").join("mcp.json")
    } else {
        AppPaths::resolve()
            .map_err(anyhow::Error::from)?
            .mcp_config_file()
    };

    let mut file_cfg: McpConfigFile = fs::read(&config_path)
        .ok()
        .and_then(|b| serde_json::from_slice(&b).ok())
        .unwrap_or_default();
    file_cfg.mcp_servers.insert(trimmed_name.to_string(), cfg.clone());

    if let Some(parent) = config_path.parent() {
        fs::create_dir_all(parent).map_err(anyhow::Error::from)?;
    }
    let bytes = serde_json::to_vec_pretty(&file_cfg).map_err(anyhow::Error::from)?;
    atomic_write(&config_path, &bytes).map_err(anyhow::Error::from)?;

    if let Some(tok) = token.filter(|t| !t.trim().is_empty()) {
        save_mcp_token(trimmed_name, &tok).map_err(anyhow::Error::from)?;
    }

    Ok((config_path, cfg))
}

pub fn add(
    name: String,
    target: String,
    args: Vec<String>,
    headers: Vec<String>,
    token: Option<String>,
    project: bool,
    cwd: Option<PathBuf>,
) -> Result<(), CliError> {
    let workdir = match cwd {
        Some(dir) => dir,
        None => env::current_dir().map_err(anyhow::Error::from)?,
    };
    let (path, cfg) = save_server_config(&name, &target, args, headers, token.clone(), project, &workdir)?;
    let kind = if cfg.is_http() { "HTTP" } else { "stdio" };
    println!(
        "Added {kind} MCP server `{name}` ({}) -> {}",
        cfg.display_target(),
        path.display()
    );
    if token.is_some() {
        println!("  Saved bearer token securely in ~/.config/openmi/mcp_tokens.json (0600).");
    }
    Ok(())
}

pub fn auth(name: String, token: String) -> Result<(), CliError> {
    if token.trim().is_empty() {
        return Err(CliError::Usage("Token cannot be empty.".to_string()));
    }
    save_mcp_token(name.trim(), &token).map_err(anyhow::Error::from)?;
    println!("Saved sign-in token for MCP server `{}` in ~/.config/openmi/mcp_tokens.json.", name.trim());
    Ok(())
}

pub fn remove(name: String, project: bool, cwd: Option<PathBuf>) -> Result<(), CliError> {
    let workdir = match cwd {
        Some(dir) => dir,
        None => env::current_dir().map_err(anyhow::Error::from)?,
    };
    let config_path = if project {
        workdir.join(".openmi").join("mcp.json")
    } else {
        AppPaths::resolve()
            .map_err(anyhow::Error::from)?
            .mcp_config_file()
    };
    let mut file_cfg: McpConfigFile = fs::read(&config_path)
        .ok()
        .and_then(|b| serde_json::from_slice(&b).ok())
        .unwrap_or_default();
    if file_cfg.mcp_servers.remove(name.trim()).is_none() {
        return Err(CliError::Usage(format!(
            "MCP server `{}` not found in {}",
            name.trim(),
            config_path.display()
        )));
    }
    let bytes = serde_json::to_vec_pretty(&file_cfg).map_err(anyhow::Error::from)?;
    atomic_write(&config_path, &bytes).map_err(anyhow::Error::from)?;
    let _ = remove_mcp_token(name.trim());
    println!("Removed MCP server `{}` from {}", name.trim(), config_path.display());
    Ok(())
}
