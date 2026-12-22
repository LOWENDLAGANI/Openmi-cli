use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;

use crate::events::AgentEvent;
use crate::registry::DynamicToolSpec;
use crate::session::{CoreError, Message};

/// AI reasoning effort level sent to reasoning-capable models.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ReasoningEffort {
    #[default]
    Off,
    Low,
    Medium,
    High,
}

impl ReasoningEffort {
    pub const ALL: [Self; 4] = [Self::Off, Self::Low, Self::Medium, Self::High];

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Off => "off",
            Self::Low => "low",
            Self::Medium => "medium",
            Self::High => "high",
        }
    }

    pub fn label(self) -> &'static str {
        match self {
            Self::Off => "Off (default)",
            Self::Low => "Low",
            Self::Medium => "Medium",
            Self::High => "High",
        }
    }

    pub fn description(self) -> &'static str {
        match self {
            Self::Off => "Fastest responses — omit reasoning_effort parameter",
            Self::Low => "Light reasoning — quick answers with minimal thinking",
            Self::Medium => "Balanced reasoning — good for most coding tasks",
            Self::High => "Deep reasoning — thorough analysis for hard problems",
        }
    }

    /// Value sent in the JSON `reasoning_effort` field (`None` when `Off`).
    pub fn api_value(self) -> Option<&'static str> {
        match self {
            Self::Off => None,
            Self::Low => Some("low"),
            Self::Medium => Some("medium"),
            Self::High => Some("high"),
        }
    }

    pub fn parse(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "off" | "none" | "0" | "false" => Some(Self::Off),
            "low" | "l" | "1" => Some(Self::Low),
            "medium" | "med" | "m" | "2" => Some(Self::Medium),
            "high" | "h" | "3" => Some(Self::High),
            _ => None,
        }
    }
}

impl std::fmt::Display for ReasoningEffort {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.as_str())
    }
}

/// Configuration for the managed Openmi Supabase LLM proxy.
#[derive(Debug, Clone)]
pub struct ProxyConfig {
    pub endpoint: String,
    pub bearer_token: String,
}

/// A tool invocation requested by the model during an SSE stream.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ToolCall {
    pub call_id: String,
    pub tool_name: String,
    pub arguments_json: String,
}

/// Result of a single streaming LLM step.
#[derive(Debug, Clone)]
pub struct StepResponse {
    pub text: String,
    pub tool_calls: Vec<ToolCall>,
    pub finish_reason: String,
}

#[derive(Debug, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum SseChunk {
    ThinkingDelta {
        text: String,
    },
    TextDelta {
        text: String,
    },
    Failover {
        #[serde(default)]
        from_provider: String,
        #[serde(default)]
        to_provider: String,
        #[serde(default)]
        to_model: String,
        #[serde(default)]
        message: String,
    },
    Queue {
        #[serde(default)]
        status: String,
        #[serde(default)]
        position: u32,
        #[serde(default)]
        estimated_wait_sec: u32,
        #[serde(default)]
        tier: String,
        #[serde(default)]
        pool: String,
        #[serde(default)]
        ticket_id: String,
    },
    QueueHandoff {
        #[serde(default)]
        ticket_id: String,
        #[serde(default)]
        position: u32,
        #[serde(default)]
        estimated_wait_sec: u32,
        #[serde(default)]
        tier: String,
        #[serde(default)]
        pool: String,
        #[serde(default)]
        retry_after: u64,
    },
    ToolCall {
        call_id: String,
        tool_name: String,
        arguments: serde_json::Value,
    },
    Done {
        #[serde(default = "default_stop")]
        finish_reason: String,
    },
    Error {
        #[serde(default = "default_err_code")]
        code: String,
        message: String,
    },
}

fn default_stop() -> String {
    "stop".to_string()
}

fn default_err_code() -> String {
    "llm_error".to_string()
}

fn shared_http_client() -> Result<&'static reqwest::Client, CoreError> {
    static CLIENT: std::sync::OnceLock<Result<reqwest::Client, String>> =
        std::sync::OnceLock::new();
    CLIENT
        .get_or_init(|| {
            reqwest::Client::builder()
                .connect_timeout(std::time::Duration::from_secs(15))
                .build()
                .map_err(|e| e.to_string())
        })
        .as_ref()
        .map_err(|e| CoreError::Llm(e.clone()))
}

const STREAM_IDLE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(180);

/// Stream a single model step over Server-Sent Events (`text/event-stream`).
#[allow(clippy::too_many_arguments)]
pub async fn stream_step(
    config: &ProxyConfig,
    model: &str,
    reasoning_effort: ReasoningEffort,
    messages: &[Message],
    extra_tools: &[DynamicToolSpec],
    allowed_tools: Option<&[String]>,
    event_tx: &mpsc::Sender<AgentEvent>,
    cancel: &CancellationToken,
) -> Result<StepResponse, CoreError> {
    let client = shared_http_client()?;

    let wire_messages: Vec<serde_json::Value> = messages
        .iter()
        .map(|m| {
            if m.attachments.is_empty() {
                serde_json::json!({
                    "role": m.role,
                    "content": m.content,
                })
            } else {
                let mut parts = vec![serde_json::json!({
                    "type": "text",
                    "text": m.content,
                })];
                for att in &m.attachments {
                    parts.push(serde_json::json!({
                        "type": "image_url",
                        "image_url": {
                            "url": format!("data:{};base64,{}", att.mime_type, att.data_base64),
                        }
                    }));
                }
                serde_json::json!({
                    "role": m.role,
                    "content": parts,
                })
            }
        })
        .collect();

    let mut payload = serde_json::json!({
        "model": model,
        "stream": true,
        "messages": wire_messages,
    });
    if let Some(effort) = reasoning_effort.api_value() {
        payload["reasoning_effort"] = serde_json::json!(effort);
    }
    if let Some(allowed) = allowed_tools {
        payload["allowed_tools"] = serde_json::json!(allowed);
    }
    if !extra_tools.is_empty() {
        let tools_json: Vec<serde_json::Value> = extra_tools
            .iter()
            .map(|spec| {
                let params = if spec.input_schema.is_object() {
                    spec.input_schema.clone()
                } else {
                    serde_json::json!({ "type": "object", "properties": {} })
                };
                serde_json::json!({
                    "type": "function",
                    "function": {
                        "name": spec.name,
                        "description": spec.description,
                        "parameters": params,
                    }
                })
            })
            .collect();
        payload["tools"] = serde_json::Value::Array(tools_json);
    }

    const MAX_RATE_LIMIT_RETRIES: u8 = 3;
    const MAX_TRANSIENT_RETRIES: u8 = 3;
    const MAX_QUEUE_HANDOFFS: u8 = 24;
    let mut rate_limit_attempt: u8 = 0;
    let mut transient_attempt: u8 = 0;
    let mut queue_handoff_count: u8 = 0;
    let mut queue_ticket: Option<String> = None;

    'outer: loop {
        let resp = loop {
            let mut req_builder = client
                .post(&config.endpoint)
                .bearer_auth(&config.bearer_token)
                .header("Accept", "text/event-stream");
            if let Some(ref ticket) = queue_ticket {
                req_builder = req_builder.header("X-Openmi-Queue-Ticket", ticket);
            }
            let send_fut = req_builder.json(&payload).send();

            let resp = tokio::select! {
                _ = cancel.cancelled() => return Err(CoreError::Cancelled),
                res = send_fut => res.map_err(|_| {
                    CoreError::Llm(
                        "Could not reach the Openmi server. Please check your internet connection and try again."
                            .to_string(),
                    )
                })?,
            };

            let status = resp.status().as_u16();
            if status == 401 {
                let body_text = resp.text().await.unwrap_or_default();
                if let Ok(v) = serde_json::from_str::<serde_json::Value>(&body_text) {
                    let err_code = v.get("error").and_then(|e| e.as_str()).unwrap_or("");
                    if matches!(err_code, "upstream_error" | "byok_upstream_error") {
                        let msg = v
                            .get("message")
                            .and_then(|m| m.as_str())
                            .filter(|m| !m.trim().is_empty())
                            .unwrap_or("Upstream AI provider returned HTTP 401.");
                        return Err(CoreError::Llm(format!(
                            "The AI provider returned an authentication error: {msg}"
                        )));
                    }
                }
                return Err(CoreError::Unauthorized);
            }
            if status == 403 {
                let body_text = resp.text().await.unwrap_or_default();
                if let Ok(v) = serde_json::from_str::<serde_json::Value>(&body_text) {
                    let err_code = v.get("error").and_then(|e| e.as_str()).unwrap_or("");
                    if matches!(err_code, "upstream_error" | "byok_upstream_error") {
                        let msg = v
                            .get("message")
                            .and_then(|m| m.as_str())
                            .filter(|m| !m.trim().is_empty())
                            .unwrap_or("Upstream AI provider returned HTTP 403.");
                        return Err(CoreError::Llm(format!(
                            "The AI provider rejected the request: {msg}"
                        )));
                    }
                    if err_code == "plan_required" {
                        let msg = v
                            .get("message")
                            .and_then(|m| m.as_str())
                            .unwrap_or("This model or feature requires a paid Openmi plan.");
                        return Err(CoreError::Llm(append_upgrade_hint(msg)));
                    }
                    if err_code == "account_banned"
                        || err_code == "email_not_verified"
                        || err_code == "data_consent_required"
                    {
                        let msg = v
                            .get("message")
                            .and_then(|m| m.as_str())
                            .unwrap_or("Account action required before using Openmi.");
                        return Err(CoreError::Llm(msg.to_string()));
                    }
                }
                return Err(CoreError::Unauthorized);
            }
            if status == 402 {
                let body_text = resp.text().await.unwrap_or_default();
                if let Ok(v) = serde_json::from_str::<serde_json::Value>(&body_text) {
                    let err_code = v.get("error").and_then(|e| e.as_str()).unwrap_or("");
                    if matches!(err_code, "upstream_error" | "byok_upstream_error") {
                        let msg = v
                            .get("message")
                            .and_then(|m| m.as_str())
                            .filter(|m| !m.trim().is_empty())
                            .unwrap_or("Upstream AI provider returned HTTP 402.");
                        return Err(CoreError::Llm(format!(
                            "The AI provider returned a billing error: {msg}"
                        )));
                    }
                }
                return Err(CoreError::OutOfCredits(
                    crate::session::DEFAULT_OUT_OF_CREDITS_MSG.to_string(),
                ));
            }
            if status == 429 {
                let retry_after_hdr = resp
                    .headers()
                    .get("retry-after")
                    .and_then(|v| v.to_str().ok())
                    .and_then(|s| s.trim().parse::<u64>().ok());
                let body = resp.text().await.unwrap_or_default();
                let parsed_json = serde_json::from_str::<serde_json::Value>(&body).ok();
                let err_code = parsed_json
                    .as_ref()
                    .and_then(|v| v.get("error").and_then(|e| e.as_str()))
                    .unwrap_or("rate_limited");
                let err_msg = parsed_json
                    .as_ref()
                    .and_then(|v| v.get("message").and_then(|m| m.as_str()))
                    .map(str::to_string)
                    .unwrap_or_else(|| {
                        "You've hit a usage or rate limit. Please wait a moment and try again."
                            .to_string()
                    });
                let retry_after_body = parsed_json
                    .as_ref()
                    .and_then(|v| v.get("retry_after").and_then(|r| r.as_u64()));

                if matches!(err_code, "quota_exhausted" | "debt_owed" | "out_of_credits") {
                    return Err(CoreError::OutOfCredits(append_upgrade_hint(&err_msg)));
                }

                let is_transient = matches!(
                    err_code,
                    "rate_limited_burst"
                        | "rate_limited_rpm"
                        | "rate_limited_tpm"
                        | "concurrency_limit"
                        | "rate_limited_ip"
                        | "global_rate_limited"
                        | "queue_full"
                );

                if is_transient && rate_limit_attempt < MAX_RATE_LIMIT_RETRIES {
                    rate_limit_attempt += 1;
                    let wait_secs = retry_after_hdr
                        .or(retry_after_body)
                        .unwrap_or(3)
                        .clamp(1, 15);
                    tokio::select! {
                        _ = cancel.cancelled() => return Err(CoreError::Cancelled),
                        _ = tokio::time::sleep(std::time::Duration::from_secs(wait_secs)) => {}
                    }
                    continue;
                }
                return Err(CoreError::Llm(append_upgrade_hint(&err_msg)));
            }
            if matches!(status, 502..=504) && transient_attempt < MAX_TRANSIENT_RETRIES {
                transient_attempt += 1;
                let wait_secs = u64::from(transient_attempt) * 2;
                tokio::select! {
                    _ = cancel.cancelled() => return Err(CoreError::Cancelled),
                    _ = tokio::time::sleep(std::time::Duration::from_secs(wait_secs)) => {}
                }
                continue;
            }
            if !(200..300).contains(&status) {
                let body = resp.text().await.unwrap_or_default();
                if let Ok(parsed) = serde_json::from_str::<serde_json::Value>(&body) {
                    if let Some(msg) = parsed.get("message").and_then(|m| m.as_str()) {
                        let friendly = if status >= 500 {
                            format!(
                                "The AI service ran into a temporary issue ({msg}). Please try again in a moment."
                            )
                        } else {
                            msg.to_string()
                        };
                        return Err(CoreError::Llm(friendly));
                    }
                }
                if status >= 500 {
                    return Err(CoreError::Llm(format!(
                        "The AI service is temporarily unavailable (HTTP {status}). Please try again in a moment."
                    )));
                }
                return Err(CoreError::Llm(format!(
                    "Request failed (HTTP {status}). Please try again."
                )));
            }
            break resp;
        };

        let mut stream = resp.bytes_stream();
        let mut buffer = String::new();
        let mut text = String::new();
        let mut tool_calls = Vec::new();
        let mut finish_reason = "stop".to_string();
        let mut saw_done = false;

        loop {
            let next_chunk = tokio::select! {
                _ = cancel.cancelled() => return Err(CoreError::Cancelled),
                item = tokio::time::timeout(STREAM_IDLE_TIMEOUT, stream.next()) => {
                    match item {
                        Ok(chunk) => chunk,
                        Err(_) => {
                            return Err(CoreError::Llm(format!(
                                "upstream stream stalled (no data received for {}s)",
                                STREAM_IDLE_TIMEOUT.as_secs()
                            )));
                        }
                    }
                }
            };

            let Some(chunk_res) = next_chunk else {
                break;
            };

            let bytes = chunk_res.map_err(|e| CoreError::Llm(e.to_string()))?;
            buffer.push_str(&String::from_utf8_lossy(&bytes));

            while let Some(newline_idx) = buffer.find('\n') {
                let line = buffer[..newline_idx].trim_end_matches('\r').to_string();
                buffer.drain(..=newline_idx);

                let Some(data) = line.strip_prefix("data:") else {
                    continue;
                };
                let data = data.trim();
                if data.is_empty() || data == "[DONE]" {
                    continue;
                }

                let Ok(parsed) = serde_json::from_str::<SseChunk>(data) else {
                    // Skip unknown or malformed SSE frames instead of aborting the step.
                    continue;
                };

                match parsed {
                    SseChunk::ThinkingDelta { text: delta } => {
                        let _ = event_tx
                            .send(AgentEvent::ThinkingDelta { text: delta })
                            .await;
                    }
                    SseChunk::TextDelta { text: delta } => {
                        text.push_str(&delta);
                        let _ = event_tx.send(AgentEvent::TextDelta { text: delta }).await;
                    }
                    SseChunk::Failover {
                        from_provider,
                        to_provider,
                        to_model,
                        message,
                    } => {
                        let msg = if message.trim().is_empty() {
                            format!("Switched to {to_provider} ({to_model})")
                        } else {
                            message
                        };
                        let _ = event_tx
                            .send(AgentEvent::Failover {
                                from_provider,
                                to_provider,
                                to_model,
                                message: msg,
                            })
                            .await;
                    }
                    SseChunk::Queue {
                        status,
                        position,
                        estimated_wait_sec,
                        tier,
                        pool,
                        ticket_id,
                    } => {
                        if !ticket_id.trim().is_empty() {
                            queue_ticket = Some(ticket_id);
                        }
                        let _ = event_tx
                            .send(AgentEvent::QueueStatus {
                                status,
                                position,
                                estimated_wait_sec,
                                tier,
                                pool,
                            })
                            .await;
                    }
                    SseChunk::QueueHandoff {
                        ticket_id,
                        position,
                        estimated_wait_sec,
                        tier,
                        pool,
                        retry_after,
                    } => {
                        if !ticket_id.trim().is_empty() {
                            queue_ticket = Some(ticket_id);
                        }
                        let _ = event_tx
                            .send(AgentEvent::QueueStatus {
                                status: "waiting".to_string(),
                                position,
                                estimated_wait_sec,
                                tier,
                                pool,
                            })
                            .await;
                        if queue_handoff_count >= MAX_QUEUE_HANDOFFS {
                            return Err(CoreError::Llm(
                                "Queue wait timed out during high traffic. Please try again."
                                    .to_string(),
                            ));
                        }
                        queue_handoff_count += 1;
                        let wait_secs = retry_after.clamp(1, 5);
                        tokio::select! {
                            _ = cancel.cancelled() => return Err(CoreError::Cancelled),
                            _ = tokio::time::sleep(std::time::Duration::from_secs(wait_secs)) => {}
                        }
                        continue 'outer;
                    }
                    SseChunk::ToolCall {
                        call_id,
                        tool_name,
                        arguments,
                    } => {
                        let arguments_json = arguments.to_string();
                        let _ = event_tx
                            .send(AgentEvent::ToolCallRequested {
                                call_id: call_id.clone(),
                                tool_name: tool_name.clone(),
                                arguments_json: arguments_json.clone(),
                            })
                            .await;
                        tool_calls.push(ToolCall {
                            call_id,
                            tool_name,
                            arguments_json,
                        });
                    }
                    SseChunk::Done {
                        finish_reason: reason,
                    } => {
                        finish_reason = reason;
                        saw_done = true;
                    }
                    SseChunk::Error { code, message } => {
                        let lower_msg = message.to_ascii_lowercase();
                        let is_transient_sse = matches!(
                            code.as_str(),
                            "502"
                                | "503"
                                | "504"
                                | "upstream_error"
                                | "upstream_timeout"
                                | "upstream_unreachable"
                                | "stream_truncated"
                                | "stream_error"
                                | "overloaded"
                        ) || lower_msg.contains("timed out")
                            || lower_msg.contains("timeout")
                            || lower_msg.contains("stalled")
                            || lower_msg.contains("closed the stream")
                            || lower_msg.contains("edge time limit")
                            || lower_msg.contains("temporarily unavailable")
                            || lower_msg.contains("overloaded")
                            || lower_msg.contains("bad gateway")
                            || lower_msg.contains("retry your request");

                        if is_transient_sse
                            && text.is_empty()
                            && tool_calls.is_empty()
                            && transient_attempt < MAX_TRANSIENT_RETRIES
                        {
                            transient_attempt += 1;
                            let wait_secs = (u64::from(transient_attempt) * 2).min(8);
                            tokio::select! {
                                _ = cancel.cancelled() => return Err(CoreError::Cancelled),
                                _ = tokio::time::sleep(std::time::Duration::from_secs(wait_secs)) => {}
                            }
                            continue 'outer;
                        }
                        return Err(CoreError::Llm(format!("{code}: {message}")));
                    }
                }
            }
        }

        if !saw_done && tool_calls.is_empty() {
            if !text.is_empty() {
                // Partial text was already streamed before an abrupt EOF (e.g. slow provider / edge wall-clock).
                // Let the agent loop auto-continue seamlessly instead of dropping the turn.
                return Ok(StepResponse {
                    text,
                    tool_calls,
                    finish_reason: "interrupted".to_string(),
                });
            }
            if transient_attempt < MAX_TRANSIENT_RETRIES {
                transient_attempt += 1;
                let wait_secs = (u64::from(transient_attempt) * 2).min(8);
                tokio::select! {
                    _ = cancel.cancelled() => return Err(CoreError::Cancelled),
                    _ = tokio::time::sleep(std::time::Duration::from_secs(wait_secs)) => {}
                }
                continue 'outer;
            }
            return Err(CoreError::Llm(
                "upstream stream closed unexpectedly before completion".to_string(),
            ));
        }

        return Ok(StepResponse {
            text,
            tool_calls,
            finish_reason,
        });
    }
}

fn append_upgrade_hint(msg: &str) -> String {
    let trimmed = msg.trim();
    if trimmed.to_ascii_lowercase().contains("upgrade") {
        return trimmed.to_string();
    }
    let sep = if trimmed.ends_with(['.', '!', '?']) {
        " "
    } else {
        ". "
    };
    format!(
        "{trimmed}{sep}Upgrade your Openmi pass (`/upgrade` or `openmi upgrade`) for higher limits."
    )
}
