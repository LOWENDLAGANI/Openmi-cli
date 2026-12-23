pub mod background;
pub mod catalog;
pub mod env_context;
pub mod events;
pub mod hooks;
pub mod llm;
pub mod mcp;
pub mod permissions;
pub mod registry;
pub mod rules;
pub mod session;
pub mod tools;
pub mod web_fetch;
pub mod web_search;

pub use background::BackgroundTaskManager;
pub use catalog::{
    convert_coins_to_quota, convert_wallet_coins_to_pass, fetch_active_sponsors,
    accept_model_data_consent, fetch_credit_status, fetch_models_with_fallback, format_token_count,
    ConvertCoinsResult,
    ConvertQuotaResult, CreditStatus, ModelInfo, SponsorAd,
};
pub use env_context::{build_runtime_environment_prompt, RuntimePlatform};
pub use events::{AgentEvent, ControlState, TodoItem, TodoStatus};
pub use hooks::{
    run_notification_hooks, run_permission_request_hooks, run_pre_compact_hooks,
    run_session_end_hooks, run_session_start_hooks, run_subagent_stop_hooks,
    run_user_prompt_hooks, HookOutcome, HookRule, HooksConfig,
};
pub use llm::{ProxyConfig, ReasoningEffort};
pub use mcp::{
    load_mcp_token, load_merged_mcp_config, load_merged_mcp_config_with_trust, remove_mcp_token,
    save_mcp_token, McpConfigFile, McpError, McpHttpClient, McpManager, McpServerConfig,
    McpServerStatus, McpStdioClient, McpToolInfo,
};
pub use permissions::{
    evaluate_permission, is_sensitive_path, ApprovalDecision, ApprovalHandler, ApprovalRequest,
    AskUserHandler, AskUserRequest, NonInteractiveAskUserHandler, PermissionMode,
    PermissionOutcome, PermissionRules,
};
pub use registry::{format_mcp_tool_name, DynamicTool, DynamicToolSpec, ToolRegistry};
pub use session::{
    encode_base64, AgentSession, BeforeWriteHook, CompactReport, CoreError, CustomAgentSpec,
    ImageAttachment, Message, Role,
};
