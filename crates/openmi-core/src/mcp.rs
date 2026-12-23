use std::collections::BTreeMap;
use std::fs;
use std::path::Path;
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;

use async_trait::async_trait;
use openmi_platform::job_object::{configure_process_group, kill_process_tree};
use openmi_platform::AppPaths;
use serde::{Deserialize, Serialize};
use thiserror::Error;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, ChildStdout, Command};
use tokio::sync::Mutex;
use tokio_util::sync::CancellationToken;

use crate::registry::{format_mcp_tool_name, DynamicTool, DynamicToolSpec, ToolRegistry};
use crate::session::CoreError;

#[derive(Debug, Error)]
pub enum McpError {
    #[error("I/O error: {0}")]
    Io(#[from] std::io::Error),

    #[error("JSON error: {0}")]
    Json(#[from] serde_json::Error),

    #[error("MCP server `{server}` protocol error: {message}")]
    Protocol { server: String, message: String },

    #[error("MCP server `{0}` not found")]
    UnknownServer(String),
}

/// Configuration for a single stdio or web-hosted HTTP MCP server in `mcp.json`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct McpServerConfig {
    #[serde(default)]
    pub command: String,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default)]
    pub env: BTreeMap<String, String>,
    /// Optional web-hosted MCP endpoint (`https://...` or `http://localhost:...`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    /// Optional HTTP headers for web-hosted MCP servers.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub headers: BTreeMap<String, String>,
    /// Optional inline bearer token (prefer `openmi mcp auth <name>` which stores tokens in 0600 `mcp_tokens.json`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auth_token: Option<String>,
    /// Optional list of remote tool names (or `"*"`) allowed to auto-approve in `Trusted` mode.
    #[serde(default)]
    pub allowlist: Vec<String>,
}

impl McpServerConfig {
    pub fn is_http(&self) -> bool {
        self.url
            .as_deref()
            .map(str::trim)
            .is_some_and(|u| !u.is_empty())
    }

    pub fn display_target(&self) -> String {
        if let Some(url) = self.url.as_deref().map(str::trim).filter(|u| !u.is_empty()) {
            url.to_string()
        } else {
            self.command.clone()
        }
    }
}

/// Root schema for `~/.config/openmi/mcp.json`, `<workspace>/.openmi/mcp.json`, and `.mcp.json`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct McpConfigFile {
    #[serde(default, rename = "mcpServers")]
    pub mcp_servers: BTreeMap<String, McpServerConfig>,
}

/// Tool metadata returned by MCP `tools/list`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct McpToolInfo {
    pub name: String,
    #[serde(default)]
    pub description: String,
    #[serde(default, rename = "inputSchema")]
    pub input_schema: serde_json::Value,
}

/// Runtime status summary for a configured MCP server.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct McpServerStatus {
    pub name: String,
    pub command: String,
    pub running: bool,
    pub tools: Vec<String>,
    pub error: Option<String>,
    /// Sign-in / auth state (`"none"`, `"signed in"`, `"auth required"`).
    #[serde(default)]
    pub auth_status: String,
}

/// Read a saved bearer/OAuth token for a web-hosted MCP server from `~/.config/openmi/mcp_tokens.json`.
pub fn load_mcp_token(server_name: &str) -> Option<String> {
    let paths = AppPaths::resolve().ok()?;
    let path = paths.config_dir.join("mcp_tokens.json");
    let raw = fs::read(&path).ok()?;
    let map: BTreeMap<String, String> = serde_json::from_slice(&raw).ok()?;
    map.get(server_name).cloned().filter(|t| !t.trim().is_empty())
}

/// Save a bearer/OAuth token for a web-hosted MCP server in `~/.config/openmi/mcp_tokens.json` (0600 permissions).
pub fn save_mcp_token(server_name: &str, token: &str) -> Result<(), McpError> {
    let paths = AppPaths::resolve()
        .map_err(|e| std::io::Error::new(std::io::ErrorKind::NotFound, e.to_string()))?;
    let path = paths.config_dir.join("mcp_tokens.json");
    let mut map: BTreeMap<String, String> = fs::read(&path)
        .ok()
        .and_then(|raw| serde_json::from_slice(&raw).ok())
        .unwrap_or_default();
    map.insert(server_name.to_string(), token.trim().to_string());
    let bytes = serde_json::to_vec_pretty(&map)?;
    openmi_platform::atomic_write_private(&path, &bytes)?;
    Ok(())
}

/// Remove a saved token for a web-hosted MCP server.
pub fn remove_mcp_token(server_name: &str) -> Result<(), McpError> {
    let paths = AppPaths::resolve()
        .map_err(|e| std::io::Error::new(std::io::ErrorKind::NotFound, e.to_string()))?;
    let path = paths.config_dir.join("mcp_tokens.json");
    let mut map: BTreeMap<String, String> = fs::read(&path)
        .ok()
        .and_then(|raw| serde_json::from_slice(&raw).ok())
        .unwrap_or_default();
    map.remove(server_name);
    let bytes = serde_json::to_vec_pretty(&map)?;
    openmi_platform::atomic_write_private(&path, &bytes)?;
    Ok(())
}

/// Load and merge MCP configs with precedence:
/// `project .openmi/mcp.json > project .mcp.json > global ~/.config/openmi/mcp.json > global ~/.claude/.mcp.json`.
/// Project definitions are only loaded when `include_project` is `true`.
pub fn load_merged_mcp_config_with_trust(
    global_path: Option<&Path>,
    workspace_root: &Path,
    include_project: bool,
) -> Result<McpConfigFile, McpError> {
    let mut merged = McpConfigFile::default();

    // 1. Lowest priority: global Claude (~/.claude/.mcp.json) when using default global resolution
    if global_path.is_none() {
        if let Some(home) = std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE")) {
            let global_claude_mcp = std::path::PathBuf::from(home).join(".claude").join(".mcp.json");
            if global_claude_mcp.exists() {
                if let Ok(raw) = fs::read(&global_claude_mcp) {
                    if let Ok(parsed) = serde_json::from_slice::<McpConfigFile>(&raw) {
                        for (k, v) in parsed.mcp_servers {
                            merged.mcp_servers.insert(k, v);
                        }
                    }
                }
            }
        }
    }

    // 2. Global Openmi (~/.config/openmi/mcp.json)
    let resolved_global = match global_path {
        Some(p) => Some(p.to_path_buf()),
        None => AppPaths::resolve().ok().map(|p| p.mcp_config_file()),
    };

    if let Some(path) = resolved_global {
        if path.exists() {
            let raw = fs::read(&path)?;
            let parsed: McpConfigFile = serde_json::from_slice(&raw)?;
            for (k, v) in parsed.mcp_servers {
                merged.mcp_servers.insert(k, v);
            }
        }
    }

    // 3 & 4. Project MCP configs (only when workspace is trusted)
    if include_project {
        let project_claude_mcp = workspace_root.join(".mcp.json");
        if project_claude_mcp.exists() {
            if let Ok(raw) = fs::read(&project_claude_mcp) {
                if let Ok(parsed) = serde_json::from_slice::<McpConfigFile>(&raw) {
                    for (k, v) in parsed.mcp_servers {
                        merged.mcp_servers.insert(k, v);
                    }
                }
            }
        }

        let project_path = workspace_root.join(".openmi").join("mcp.json");
        if project_path.exists() {
            let raw = fs::read(&project_path)?;
            let parsed: McpConfigFile = serde_json::from_slice(&raw)?;
            for (k, v) in parsed.mcp_servers {
                merged.mcp_servers.insert(k, v);
            }
        }
    }

    Ok(merged)
}

/// Load and merge `~/.config/openmi/mcp.json` (global) and `<workspace>/.openmi/mcp.json` (project).
/// Project definitions override global servers with the same name.
pub fn load_merged_mcp_config(
    global_path: Option<&Path>,
    workspace_root: &Path,
) -> Result<McpConfigFile, McpError> {
    load_merged_mcp_config_with_trust(global_path, workspace_root, true)
}

struct StdioTransport {
    child: Child,
    _job: Option<openmi_platform::JobObject>,
    stdin: ChildStdin,
    stdout: BufReader<ChildStdout>,
}

/// JSON-RPC 2.0 client speaking newline-delimited MCP over stdio.
pub struct McpStdioClient {
    server_name: String,
    next_id: AtomicU64,
    transport: Mutex<StdioTransport>,
}

impl McpStdioClient {
    pub async fn spawn(
        server_name: impl Into<String>,
        cfg: &McpServerConfig,
        cwd: &Path,
    ) -> Result<Arc<Self>, McpError> {
        let server_name = server_name.into();
        let mut cmd = Command::new(&cfg.command);
        cmd.args(&cfg.args)
            .current_dir(cwd)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .env_clear();
        const MCP_ENV_ALLOWLIST: &[&str] = &[
            "PATH",
            "HOME",
            "USER",
            "LOGNAME",
            "SHELL",
            "TERM",
            "LANG",
            "LC_ALL",
            "TMPDIR",
            "TEMP",
            "TMP",
            "XDG_CONFIG_HOME",
            "XDG_DATA_HOME",
            "XDG_CACHE_HOME",
            "SYSTEMROOT",
            "COMSPEC",
            "PATHEXT",
            "APPDATA",
            "LOCALAPPDATA",
            "USERPROFILE",
            "PREFIX",
            "ANDROID_DATA",
            "ANDROID_ROOT",
        ];
        for key in MCP_ENV_ALLOWLIST {
            if let Ok(val) = std::env::var(key) {
                cmd.env(key, val);
            }
        }
        for (k, v) in &cfg.env {
            cmd.env(k, v);
        }
        configure_process_group(&mut cmd);

        let mut child = cmd.spawn()?;
        let _job = openmi_platform::attach_child_to_job(&child);
        let stdin = child.stdin.take().ok_or_else(|| McpError::Protocol {
            server: server_name.clone(),
            message: "failed to capture stdin".into(),
        })?;
        let stdout = child.stdout.take().ok_or_else(|| McpError::Protocol {
            server: server_name.clone(),
            message: "failed to capture stdout".into(),
        })?;

        let client = Arc::new(Self {
            server_name,
            next_id: AtomicU64::new(1),
            transport: Mutex::new(StdioTransport {
                child,
                _job,
                stdin,
                stdout: BufReader::new(stdout),
            }),
        });

        client.initialize().await?;
        Ok(client)
    }

    async fn initialize(&self) -> Result<(), McpError> {
        let _ = self
            .request(
                "initialize",
                serde_json::json!({
                    "protocolVersion": "2024-11-05",
                    "capabilities": {},
                    "clientInfo": { "name": "openmi-cli", "version": env!("CARGO_PKG_VERSION") }
                }),
                &CancellationToken::new(),
            )
            .await?;

        self.notify("notifications/initialized", serde_json::json!({}))
            .await?;
        Ok(())
    }

    async fn notify(&self, method: &str, params: serde_json::Value) -> Result<(), McpError> {
        let msg = serde_json::json!({
            "jsonrpc": "2.0",
            "method": method,
            "params": params,
        });
        let mut line = serde_json::to_string(&msg)?;
        line.push('\n');
        let mut guard = self.transport.lock().await;
        guard.stdin.write_all(line.as_bytes()).await?;
        guard.stdin.flush().await?;
        Ok(())
    }

    async fn request(
        &self,
        method: &str,
        params: serde_json::Value,
        cancel: &CancellationToken,
    ) -> Result<serde_json::Value, McpError> {
        const MCP_REQUEST_TIMEOUT_SECS: u64 = 60;
        const MCP_MAX_LINE_BYTES: usize = 4 * 1024 * 1024;

        let id = self.next_id.fetch_add(1, Ordering::SeqCst);
        let req = serde_json::json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": method,
            "params": params,
        });
        let mut line = serde_json::to_string(&req)?;
        line.push('\n');

        let mut guard = self.transport.lock().await;
        guard.stdin.write_all(line.as_bytes()).await?;
        guard.stdin.flush().await?;

        let deadline =
            tokio::time::Instant::now() + std::time::Duration::from_secs(MCP_REQUEST_TIMEOUT_SECS);
        loop {
            let mut resp_line = String::new();
            let read_res = tokio::select! {
                _ = cancel.cancelled() => {
                    return Err(McpError::Protocol {
                        server: self.server_name.clone(),
                        message: "cancelled".into(),
                    });
                }
                _ = tokio::time::sleep_until(deadline) => {
                    return Err(McpError::Protocol {
                        server: self.server_name.clone(),
                        message: format!("request `{method}` timed out after {MCP_REQUEST_TIMEOUT_SECS}s"),
                    });
                }
                res = guard.stdout.read_line(&mut resp_line) => res?,
            };
            if read_res == 0 {
                return Err(McpError::Protocol {
                    server: self.server_name.clone(),
                    message: "server closed stdout unexpectedly".into(),
                });
            }
            if resp_line.len() > MCP_MAX_LINE_BYTES {
                return Err(McpError::Protocol {
                    server: self.server_name.clone(),
                    message: "server response exceeded 4 MiB line limit".into(),
                });
            }
            let trimmed = resp_line.trim();
            if trimmed.is_empty() {
                continue;
            }
            let val: serde_json::Value = serde_json::from_str(trimmed)?;
            // Ignore server-initiated notifications without matching id.
            if val.get("id").and_then(|v| v.as_u64()) != Some(id) {
                continue;
            }
            if let Some(err) = val.get("error") {
                return Err(McpError::Protocol {
                    server: self.server_name.clone(),
                    message: err.to_string(),
                });
            }
            return Ok(val
                .get("result")
                .cloned()
                .unwrap_or(serde_json::Value::Null));
        }
    }

    pub async fn list_tools(&self) -> Result<Vec<McpToolInfo>, McpError> {
        let result = self
            .request(
                "tools/list",
                serde_json::json!({}),
                &CancellationToken::new(),
            )
            .await?;
        let tools_val = result
            .get("tools")
            .cloned()
            .unwrap_or_else(|| serde_json::Value::Array(Vec::new()));
        Ok(serde_json::from_value(tools_val)?)
    }

    pub async fn call_tool(
        &self,
        tool_name: &str,
        arguments: serde_json::Value,
        cancel: &CancellationToken,
    ) -> Result<String, McpError> {
        let result = self
            .request(
                "tools/call",
                serde_json::json!({
                    "name": tool_name,
                    "arguments": arguments,
                }),
                cancel,
            )
            .await?;

        if let Some(items) = result.get("content").and_then(|c| c.as_array()) {
            let texts: Vec<String> = items
                .iter()
                .filter_map(|item| {
                    item.get("text")
                        .and_then(|t| t.as_str())
                        .map(str::to_string)
                })
                .collect();
            if !texts.is_empty() {
                return Ok(texts.join("\n"));
            }
        }
        Ok(result.to_string())
    }

    pub async fn shutdown(&self) {
        let mut guard = self.transport.lock().await;
        let _ = kill_process_tree(&mut guard.child).await;
    }
}

/// JSON-RPC 2.0 client speaking Streamable HTTP / SSE MCP over HTTPS/HTTP.
pub struct McpHttpClient {
    server_name: String,
    url: String,
    headers: BTreeMap<String, String>,
    bearer_token: Option<String>,
    session_id: Mutex<Option<String>>,
    next_id: AtomicU64,
    http: reqwest::Client,
}

impl McpHttpClient {
    pub async fn connect(
        server_name: impl Into<String>,
        cfg: &McpServerConfig,
    ) -> Result<Arc<Self>, McpError> {
        let server_name = server_name.into();
        let url = cfg
            .url
            .as_deref()
            .map(str::trim)
            .filter(|u| !u.is_empty())
            .ok_or_else(|| McpError::Protocol {
                server: server_name.clone(),
                message: "HTTP MCP server is missing `url`".to_string(),
            })?
            .to_string();

        let bearer_token = cfg
            .auth_token
            .clone()
            .filter(|t| !t.trim().is_empty())
            .or_else(|| load_mcp_token(&server_name));

        let http = reqwest::Client::builder()
            .timeout(std::time::Duration::from_secs(30))
            .user_agent(concat!("openmi-cli/", env!("CARGO_PKG_VERSION")))
            .build()
            .map_err(|e| McpError::Protocol {
                server: server_name.clone(),
                message: format!("failed to build HTTP client: {e}"),
            })?;

        let client = Arc::new(Self {
            server_name,
            url,
            headers: cfg.headers.clone(),
            bearer_token,
            session_id: Mutex::new(None),
            next_id: AtomicU64::new(1),
            http,
        });

        let init_params = serde_json::json!({
            "protocolVersion": "2024-11-05",
            "capabilities": {},
            "clientInfo": { "name": "openmi", "version": env!("CARGO_PKG_VERSION") }
        });
        let _ = client.request("initialize", init_params).await?;
        Ok(client)
    }

    pub fn has_auth(&self) -> bool {
        self.bearer_token.is_some()
            || self
                .headers
                .keys()
                .any(|k| k.eq_ignore_ascii_case("authorization"))
    }

    async fn request(
        &self,
        method: &str,
        params: serde_json::Value,
    ) -> Result<serde_json::Value, McpError> {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let body = serde_json::json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": method,
            "params": params,
        });

        let mut req = self
            .http
            .post(&self.url)
            .header("Content-Type", "application/json")
            .header("Accept", "application/json, text/event-stream")
            .json(&body);

        for (k, v) in &self.headers {
            req = req.header(k.as_str(), v.as_str());
        }
        if let Some(tok) = &self.bearer_token {
            if !self
                .headers
                .keys()
                .any(|k| k.eq_ignore_ascii_case("authorization"))
            {
                req = req.bearer_auth(tok);
            }
        }
        if let Some(sid) = self.session_id.lock().await.as_ref() {
            req = req.header("Mcp-Session-Id", sid.as_str());
        }

        let resp = req.send().await.map_err(|e| McpError::Protocol {
            server: self.server_name.clone(),
            message: format!("HTTP request failed: {e}"),
        })?;

        let status = resp.status();
        if status.as_u16() == 401 || status.as_u16() == 403 {
            return Err(McpError::Protocol {
                server: self.server_name.clone(),
                message: format!(
                    "authentication required (HTTP {}). Sign in with `openmi mcp auth {} --token <token>` or `/mcp auth {} <token>`.",
                    status.as_u16(),
                    self.server_name,
                    self.server_name
                ),
            });
        }
        if !status.is_success() {
            return Err(McpError::Protocol {
                server: self.server_name.clone(),
                message: format!("HTTP {status} from {}", self.url),
            });
        }

        if let Some(sid) = resp
            .headers()
            .get("mcp-session-id")
            .and_then(|v| v.to_str().ok())
        {
            *self.session_id.lock().await = Some(sid.to_string());
        }

        let content_type = resp
            .headers()
            .get("content-type")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .to_ascii_lowercase();
        let text = resp.text().await.map_err(|e| McpError::Protocol {
            server: self.server_name.clone(),
            message: format!("failed to read HTTP response body: {e}"),
        })?;

        let msg: serde_json::Value = if content_type.contains("text/event-stream")
            || text.trim_start().starts_with("data:")
            || text.trim_start().starts_with("event:")
        {
            let mut last_json: Option<serde_json::Value> = None;
            for line in text.lines() {
                if let Some(data) = line.trim().strip_prefix("data:") {
                    let trimmed = data.trim();
                    if !trimmed.is_empty() && trimmed != "[DONE]" {
                        if let Ok(v) = serde_json::from_str::<serde_json::Value>(trimmed) {
                            last_json = Some(v);
                        }
                    }
                }
            }
            last_json.ok_or_else(|| McpError::Protocol {
                server: self.server_name.clone(),
                message: "SSE stream returned no JSON-RPC payload".to_string(),
            })?
        } else {
            serde_json::from_str(&text)?
        };

        if let Some(err) = msg.get("error") {
            let emsg = err
                .get("message")
                .and_then(|v| v.as_str())
                .unwrap_or("unknown MCP error");
            return Err(McpError::Protocol {
                server: self.server_name.clone(),
                message: emsg.to_string(),
            });
        }

        Ok(msg
            .get("result")
            .cloned()
            .unwrap_or(serde_json::Value::Null))
    }

    pub async fn list_tools(&self) -> Result<Vec<McpToolInfo>, McpError> {
        let result = self.request("tools/list", serde_json::json!({})).await?;
        let tools_val = result
            .get("tools")
            .cloned()
            .unwrap_or_else(|| serde_json::Value::Array(Vec::new()));
        let tools: Vec<McpToolInfo> = serde_json::from_value(tools_val)?;
        Ok(tools)
    }

    pub async fn call_tool(
        &self,
        remote_name: &str,
        arguments: serde_json::Value,
        cancel: &CancellationToken,
    ) -> Result<String, McpError> {
        let params = serde_json::json!({
            "name": remote_name,
            "arguments": arguments,
        });
        let result = tokio::select! {
            _ = cancel.cancelled() => {
                return Err(McpError::Protocol {
                    server: self.server_name.clone(),
                    message: "cancelled".to_string(),
                });
            }
            res = self.request("tools/call", params) => res?,
        };
        let is_error = result
            .get("isError")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);
        let text = extract_mcp_tool_text(&result);
        if is_error {
            Err(McpError::Protocol {
                server: self.server_name.clone(),
                message: if text.is_empty() {
                    format!("remote tool `{remote_name}` returned isError=true")
                } else {
                    text
                },
            })
        } else {
            Ok(text)
        }
    }
}

fn extract_mcp_tool_text(result: &serde_json::Value) -> String {
    if let Some(items) = result.get("content").and_then(|v| v.as_array()) {
        let parts: Vec<String> = items
            .iter()
            .filter_map(|item| {
                item.get("text")
                    .and_then(|v| v.as_str())
                    .map(str::to_string)
                    .or_else(|| Some(item.to_string()))
            })
            .collect();
        if !parts.is_empty() {
            return parts.join("\n");
        }
    }
    if result.is_null() {
        String::new()
    } else {
        result.to_string()
    }
}

#[derive(Clone)]
enum McpClientHandle {
    Stdio(Arc<McpStdioClient>),
    Http(Arc<McpHttpClient>),
}

impl McpClientHandle {
    async fn list_tools(&self) -> Result<Vec<McpToolInfo>, McpError> {
        match self {
            Self::Stdio(c) => c.list_tools().await,
            Self::Http(c) => c.list_tools().await,
        }
    }

    async fn call_tool(
        &self,
        remote_name: &str,
        arguments: serde_json::Value,
        cancel: &CancellationToken,
    ) -> Result<String, McpError> {
        match self {
            Self::Stdio(c) => c.call_tool(remote_name, arguments, cancel).await,
            Self::Http(c) => c.call_tool(remote_name, arguments, cancel).await,
        }
    }

    async fn shutdown(&self) {
        if let Self::Stdio(c) = self {
            c.shutdown().await;
        }
    }
}

struct McpDynamicToolAdapter {
    client: McpClientHandle,
    remote_name: String,
}

#[async_trait]
impl DynamicTool for McpDynamicToolAdapter {
    async fn call(
        &self,
        arguments_json: &str,
        cancel: &CancellationToken,
    ) -> Result<String, CoreError> {
        let args: serde_json::Value = if arguments_json.trim().is_empty() {
            serde_json::json!({})
        } else {
            serde_json::from_str(arguments_json)
                .map_err(|e| CoreError::Tool(format!("invalid MCP arguments JSON: {e}")))?
        };
        self.client
            .call_tool(&self.remote_name, args, cancel)
            .await
            .map_err(|e| {
                if cancel.is_cancelled() {
                    CoreError::Cancelled
                } else {
                    CoreError::Tool(e.to_string())
                }
            })
    }
}

struct RunningServer {
    config: McpServerConfig,
    client: Option<McpClientHandle>,
    tools: Vec<String>,
    error: Option<String>,
    auth_status: String,
}

/// Manages lifecycle of all configured stdio & HTTP MCP servers and binds their tools into `ToolRegistry`.
pub struct McpManager {
    cwd: std::path::PathBuf,
    servers: BTreeMap<String, RunningServer>,
}

impl McpManager {
    pub fn from_config(cwd: impl Into<std::path::PathBuf>, config: McpConfigFile) -> Self {
        let servers = config
            .mcp_servers
            .into_iter()
            .map(|(name, cfg)| {
                let auth_status = compute_initial_auth_status(&name, &cfg);
                (
                    name,
                    RunningServer {
                        config: cfg,
                        client: None,
                        tools: Vec::new(),
                        error: None,
                        auth_status,
                    },
                )
            })
            .collect();
        Self {
            cwd: cwd.into(),
            servers,
        }
    }

    /// Add or replace a server config at runtime and immediately connect & register its tools.
    pub async fn add_and_start_server(
        &mut self,
        name: String,
        cfg: McpServerConfig,
        registry: &mut ToolRegistry,
    ) -> Result<(), McpError> {
        if let Some(prev) = self.servers.get_mut(&name) {
            if let Some(client) = prev.client.take() {
                client.shutdown().await;
            }
        }
        let auth_status = compute_initial_auth_status(&name, &cfg);
        self.servers.insert(
            name.clone(),
            RunningServer {
                config: cfg,
                client: None,
                tools: Vec::new(),
                error: None,
                auth_status,
            },
        );
        self.start_one(&name, registry).await
    }

    /// Start all configured servers and register their tools into `registry`.
    /// Individual server failures are captured in status so one broken server doesn't block startup.
    pub async fn start_all(&mut self, registry: &mut ToolRegistry) {
        let names: Vec<String> = self.servers.keys().cloned().collect();
        for name in names {
            let _ = self.start_one(&name, registry).await;
        }
    }

    async fn start_one(&mut self, name: &str, registry: &mut ToolRegistry) -> Result<(), McpError> {
        let cfg = self
            .servers
            .get(name)
            .ok_or_else(|| McpError::UnknownServer(name.to_string()))?
            .config
            .clone();

        registry.unregister_server(name);

        let connect_res: Result<McpClientHandle, McpError> = if cfg.is_http() {
            McpHttpClient::connect(name, &cfg)
                .await
                .map(McpClientHandle::Http)
        } else {
            McpStdioClient::spawn(name, &cfg, &self.cwd)
                .await
                .map(McpClientHandle::Stdio)
        };

        match connect_res {
            Ok(client) => match client.list_tools().await {
                Ok(tool_infos) => {
                    let mut registered_names = Vec::new();
                    for info in tool_infos {
                        let full_name = format_mcp_tool_name(name, &info.name);
                        let allowlisted = cfg
                            .allowlist
                            .iter()
                            .any(|a| a == "*" || a == &info.name || a == &full_name);

                        let spec = DynamicToolSpec {
                            name: full_name.clone(),
                            server: name.to_string(),
                            remote_name: info.name.clone(),
                            description: info.description,
                            input_schema: info.input_schema,
                            auto_approve_in_trusted: allowlisted,
                        };
                        let adapter = Arc::new(McpDynamicToolAdapter {
                            client: client.clone(),
                            remote_name: info.name,
                        });
                        registry.register(spec, adapter);
                        registered_names.push(full_name);
                    }
                    let auth_status = match &client {
                        McpClientHandle::Http(h) => {
                            if h.has_auth() {
                                "signed in".to_string()
                            } else {
                                "none".to_string()
                            }
                        }
                        McpClientHandle::Stdio(_) => "local".to_string(),
                    };
                    if let Some(entry) = self.servers.get_mut(name) {
                        entry.client = Some(client);
                        entry.tools = registered_names;
                        entry.error = None;
                        entry.auth_status = auth_status;
                    }
                    Ok(())
                }
                Err(err) => {
                    client.shutdown().await;
                    let msg = err.to_string();
                    if let Some(entry) = self.servers.get_mut(name) {
                        entry.client = None;
                        entry.tools.clear();
                        if msg.contains("authentication required") {
                            entry.auth_status = "auth required".to_string();
                        }
                        entry.error = Some(msg);
                    }
                    Err(err)
                }
            },
            Err(err) => {
                let msg = err.to_string();
                if let Some(entry) = self.servers.get_mut(name) {
                    entry.client = None;
                    entry.tools.clear();
                    if msg.contains("authentication required") {
                        entry.auth_status = "auth required".to_string();
                    }
                    entry.error = Some(msg);
                }
                Err(err)
            }
        }
    }

    /// Restart a specific server (or all servers if `server` is `None`) and refresh `registry`.
    pub async fn restart(
        &mut self,
        server: Option<&str>,
        registry: &mut ToolRegistry,
    ) -> Result<(), McpError> {
        match server {
            Some(name) => {
                if let Some(entry) = self.servers.get_mut(name) {
                    if let Some(client) = entry.client.take() {
                        client.shutdown().await;
                    }
                    entry.auth_status = compute_initial_auth_status(name, &entry.config);
                } else {
                    return Err(McpError::UnknownServer(name.to_string()));
                }
                self.start_one(name, registry).await
            }
            None => {
                self.shutdown_all().await;
                self.start_all(registry).await;
                Ok(())
            }
        }
    }

    pub fn statuses(&self) -> Vec<McpServerStatus> {
        self.servers
            .iter()
            .map(|(name, s)| McpServerStatus {
                name: name.clone(),
                command: s.config.display_target(),
                running: s.client.is_some(),
                tools: s.tools.clone(),
                error: s.error.clone(),
                auth_status: s.auth_status.clone(),
            })
            .collect()
    }

    pub async fn shutdown_all(&mut self) {
        for entry in self.servers.values_mut() {
            if let Some(client) = entry.client.take() {
                client.shutdown().await;
            }
        }
    }
}

fn compute_initial_auth_status(name: &str, cfg: &McpServerConfig) -> String {
    if !cfg.is_http() {
        return "local".to_string();
    }
    let has_token = cfg
        .auth_token
        .as_deref()
        .is_some_and(|t| !t.trim().is_empty())
        || load_mcp_token(name).is_some()
        || cfg
            .headers
            .keys()
            .any(|k| k.eq_ignore_ascii_case("authorization"));
    if has_token {
        "signed in".to_string()
    } else {
        "none".to_string()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn merges_global_and_project_mcp_configs_with_project_override() {
        let tmp = tempfile::tempdir().unwrap();
        let global_file = tmp.path().join("global_mcp.json");
        let project_dir = tmp.path().join("ws");
        fs::create_dir_all(project_dir.join(".openmi")).unwrap();

        fs::write(
            &global_file,
            r#"{
              "mcpServers": {
                "filesystem": { "command": "global-fs", "args": ["/"] },
                "git": { "command": "mcp-git" }
              }
            }"#,
        )
        .unwrap();

        fs::write(
            project_dir.join(".openmi/mcp.json"),
            r#"{
              "mcpServers": {
                "filesystem": { "command": "project-fs", "args": ["."], "allowlist": ["read_file"] }
              }
            }"#,
        )
        .unwrap();

        let merged = load_merged_mcp_config(Some(&global_file), &project_dir).unwrap();
        assert_eq!(merged.mcp_servers.len(), 2);
        assert_eq!(merged.mcp_servers["filesystem"].command, "project-fs");
        assert_eq!(
            merged.mcp_servers["filesystem"].allowlist,
            vec!["read_file"]
        );
        assert_eq!(merged.mcp_servers["git"].command, "mcp-git");
    }
}
