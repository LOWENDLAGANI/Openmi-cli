mod browser;
mod cmd;
mod exit_codes;
mod output;
mod tui;

pub use openmi_client::{agents, auth, session, session_store, settings, skills, trust};

use std::path::PathBuf;
use std::process::ExitCode;

use clap::{Parser, Subcommand};

use crate::cmd::run::RunOptions;
use crate::cmd::tui::TuiOptions;
use crate::exit_codes::{CliError, EXIT_OK, EXIT_USAGE};

const AFTER_HELP: &str = "\
PERMISSION MODES:
  read-only    Allow read-only tools only (read_file, list_dir, grep, glob, web_search, web_fetch, ask_user, todo_write, read_task_output); block all mutating tools.
  ask          Prompt for approval before writes/commands (denies without TTY unless --yes) (default).
  trusted      Auto-approve workspace tools and commands within PathGuard boundaries.
  full-access  Unrestricted tool execution (requires typed confirmation in TUI).

EXIT CODES:
  0    Success
  1    General error
  2    CLI usage / invalid arguments
  3    Authentication required, expired, or revoked
  4    Out of token quota (HTTP 402 / 429)
  130  Cancelled (Ctrl-C / SIGINT)

FILES:
  ~/.config/openmi/credentials.json   Auth tokens (0600 permissions on Unix/Termux)
  ~/.config/openmi/settings.json      Saved TUI preferences (/settings)
  ~/.config/openmi/mcp.json           Global stdio MCP server configuration
  .openmi/mcp.json                    Project-level stdio MCP server overrides
  ~/.local/share/openmi/sessions/     Saved interactive sessions (--resume)
  ~/.cache/openmi/models.json         Cached model catalog
  OPENMI.md                           Project instructions in workspace root (or CLAUDE.md / AGENTS.md)

EXAMPLES:
  openmi login
  openmi
  openmi --resume
  openmi mcp list
  openmi run \"explain src/main.rs\" --permission read-only
  openmi run \"add unit tests\" --json --yes
  openmi update --check";

#[derive(Debug, Parser)]
#[command(
    name = "openmi",
    version,
    about = "Openmi CLI — interactive TUI and headless coding agent",
    long_about = "Openmi CLI is a cross-platform coding agent for Windows, Linux, macOS, and Termux (Android aarch64).\nRun `openmi` with no subcommand to launch the interactive ratatui TUI, or `openmi run` for headless scripting.",
    after_help = AFTER_HELP
)]
struct Cli {
    /// Execute a single non-interactive prompt turn (headless mode, equivalent to `openmi exec`).
    #[arg(short = 'p', long = "prompt")]
    prompt: Option<String>,

    /// Headless output format when using `-p/--prompt`: text, json, or stream-json.
    #[arg(long = "output-format")]
    output_format: Option<String>,

    /// Auto-approve tool prompts in headless `-p/--prompt` mode.
    #[arg(long = "auto-approve", short = 'y', alias = "yes")]
    auto_approve: bool,

    /// Model identifier override (when launching the default TUI or `-p` headless mode).
    #[arg(long)]
    model: Option<String>,

    /// Permission mode override (default comes from `/settings`, initially `ask`): read-only, ask, trusted, full-access.
    #[arg(long)]
    permission: Option<String>,

    /// Working directory for the workspace root.
    #[arg(long)]
    cwd: Option<PathBuf>,

    /// Override the managed Openmi API base URL.
    #[arg(long)]
    api_url: Option<String>,

    /// Resume the latest saved session (or pass a specific session ID).
    #[arg(long, num_args = 0..=1, value_name = "SESSION_ID")]
    resume: Option<Option<String>>,

    #[command(subcommand)]
    command: Option<Commands>,
}

#[derive(Debug, Subcommand)]
enum Commands {
    /// Launch the interactive ratatui TUI (also the default when no subcommand is given).
    Tui {
        /// Model identifier override.
        #[arg(long)]
        model: Option<String>,

        /// Permission mode override: read-only, ask, trusted, full-access.
        #[arg(long)]
        permission: Option<String>,

        /// Working directory for the workspace root.
        #[arg(long)]
        cwd: Option<PathBuf>,

        /// Override the managed Openmi API base URL.
        #[arg(long)]
        api_url: Option<String>,

        /// Resume the latest saved session (or pass a specific session ID).
        #[arg(long, num_args = 0..=1, value_name = "SESSION_ID")]
        resume: Option<Option<String>>,
    },

    /// Authenticate with Openmi using device-code pairing (or --token fallback).
    Login {
        /// Paste a Supabase JWT directly instead of running device-code pairing.
        #[arg(long)]
        token: Option<String>,

        /// Optional refresh token when using --token.
        #[arg(long)]
        refresh_token: Option<String>,

        /// Override the managed Openmi API base URL.
        #[arg(long)]
        api_url: Option<String>,

        /// Print the sign-in URL instead of automatically opening a browser.
        #[arg(long)]
        no_browser: bool,
    },

    /// Clear locally stored authentication credentials.
    Logout,

    /// Display the currently authenticated Openmi user.
    Whoami {
        /// Override the managed Openmi API base URL.
        #[arg(long)]
        api_url: Option<String>,
    },

    /// List available Openmi models (with local cache and offline fallback).
    Models {
        /// Emit raw JSON instead of a formatted table.
        #[arg(long)]
        json: bool,

        /// Override the managed Openmi API base URL.
        #[arg(long)]
        api_url: Option<String>,
    },

    /// Show current Openmi quota balance, active pass bundle, Quota wallet, Rewards, and plan.
    #[command(aliases = ["quota", "balance"])]
    Credits {
        /// Emit raw JSON instead of human-readable text.
        #[arg(long)]
        json: bool,

        /// Override the managed Openmi API base URL.
        #[arg(long)]
        api_url: Option<String>,

        /// Convert Rewards into a pass bundle (pass-15, pass-30, or ultra-30).
        #[arg(long, value_name = "PLAN")]
        convert: Option<String>,

        /// Convert Rewards into non-expiring Quota (1 Reward = 250k tokens).
        #[arg(long, value_name = "REWARDS")]
        convert_quota: Option<i64>,
    },

    /// Open the Openmi Paid Pass upgrade page (/pay) in your browser.
    Upgrade {
        /// Override the managed Openmi API base URL.
        #[arg(long)]
        api_url: Option<String>,

        /// Print the upgrade URL instead of automatically opening a browser.
        #[arg(long)]
        no_browser: bool,
    },

    /// Manage and inspect configured MCP servers.
    Mcp {
        #[command(subcommand)]
        command: McpCommands,
    },

    /// List, install, or remove slash-command skills.
    Skills {
        #[command(subcommand)]
        command: SkillsCommands,
    },

    /// Copy Claude Code commands, skills, agents, permissions, hooks, and .mcp.json into `.openmi/`.
    #[command(name = "import-claude")]
    ImportClaude {
        /// Overwrite existing files/entries in `.openmi/`.
        #[arg(long)]
        force: bool,

        /// Preview what would be copied without modifying any files.
        #[arg(long)]
        dry_run: bool,

        /// Working directory for the project root.
        #[arg(long)]
        cwd: Option<PathBuf>,
    },

    /// Check for updates and replace the `openmi` binary from GitHub Releases.
    Update {
        /// Check for a newer version without modifying the installed binary.
        #[arg(long)]
        check: bool,

        /// Override the GitHub Releases JSON endpoint (useful for testing/mirrors).
        #[arg(long)]
        release_url: Option<String>,
    },

    /// Run a built-in portability and core-wiring smoke test.
    SmokeTest,

    /// Execute a single non-interactive prompt turn (also aliased as `openmi exec`).
    #[command(visible_alias = "exec")]
    Run {
        /// Prompt to send to the agent.
        prompt: String,

        /// Model identifier override (defaults to remembered `/model` choice, or `openmi-default`).
        #[arg(long)]
        model: Option<String>,

        /// Permission mode override: read-only, ask, trusted, full-access.
        #[arg(long)]
        permission: Option<String>,

        /// Working directory for the workspace root.
        #[arg(long)]
        cwd: Option<PathBuf>,

        /// Stream versioned JSONL events (shorthand for `--output-format stream-json`).
        #[arg(long)]
        json: bool,

        /// Output format: text, json, or stream-json.
        #[arg(long = "output-format")]
        output_format: Option<String>,

        /// Auto-approve tool prompts in Ask mode (useful in non-interactive pipelines).
        #[arg(long, short = 'y', alias = "auto-approve")]
        yes: bool,

        /// Override the managed Openmi API base URL.
        #[arg(long)]
        api_url: Option<String>,
    },
}

#[derive(Debug, Subcommand)]
enum McpCommands {
    /// List configured MCP servers, their sign-in status, and discovered `mcp__<server>__<tool>` tools.
    List {
        /// Working directory for project `.openmi/mcp.json` / `.mcp.json` discovery.
        #[arg(long)]
        cwd: Option<PathBuf>,

        /// Emit raw JSON instead of human-readable text.
        #[arg(long)]
        json: bool,
    },

    /// Add a stdio or web-hosted HTTP MCP server.
    Add {
        /// Server name (e.g. `github`, `docs`).
        name: String,

        /// HTTPS/HTTP server URL or local executable command.
        target: String,

        /// Extra command-line arguments (for local stdio servers).
        #[arg(trailing_var_arg = true)]
        args: Vec<String>,

        /// Extra HTTP headers (`Key=Value`), repeatable.
        #[arg(long = "header")]
        headers: Vec<String>,

        /// Optional bearer token for web-hosted MCP server sign-in.
        #[arg(long)]
        token: Option<String>,

        /// Save to project `.openmi/mcp.json` instead of global `~/.config/openmi/mcp.json`.
        #[arg(long)]
        project: bool,

        /// Working directory when using `--project`.
        #[arg(long)]
        cwd: Option<PathBuf>,
    },

    /// Save a sign-in bearer token for a web-hosted MCP server.
    Auth {
        /// Server name.
        name: String,

        /// Bearer / API token (saved with 0600 permissions in `~/.config/openmi/mcp_tokens.json`).
        #[arg(long)]
        token: String,
    },

    /// Remove a configured MCP server.
    Remove {
        /// Server name.
        name: String,

        /// Remove from project `.openmi/mcp.json` instead of global `~/.config/openmi/mcp.json`.
        #[arg(long)]
        project: bool,

        /// Working directory when using `--project`.
        #[arg(long)]
        cwd: Option<PathBuf>,
    },
}

#[derive(Debug, Subcommand)]
enum SkillsCommands {
    /// List loaded skills and where each came from.
    List {
        /// Working directory for project skill discovery.
        #[arg(long)]
        cwd: Option<PathBuf>,

        /// Emit raw JSON instead of human-readable text.
        #[arg(long)]
        json: bool,
    },

    /// Install a skill from a local `.md` file or an `https://` URL.
    Install {
        /// Local `.md` file path or `https://` URL.
        source: String,

        /// Install into project `.openmi/skills/` instead of global `~/.config/openmi/skills/`.
        #[arg(long)]
        project: bool,

        /// Overwrite an existing skill with the same name.
        #[arg(long)]
        force: bool,

        /// Working directory when using `--project`.
        #[arg(long)]
        cwd: Option<PathBuf>,
    },

    /// Remove an installed skill by name.
    Remove {
        /// Skill name (without leading `/`).
        name: String,

        /// Remove from project `.openmi/skills/` instead of global `~/.config/openmi/skills/`.
        #[arg(long)]
        project: bool,

        /// Working directory when using `--project`.
        #[arg(long)]
        cwd: Option<PathBuf>,
    },
}

#[tokio::main]
async fn main() -> ExitCode {
    let cli = match Cli::try_parse() {
        Ok(c) => c,
        Err(err) => {
            let is_help_or_version = matches!(
                err.kind(),
                clap::error::ErrorKind::DisplayHelp | clap::error::ErrorKind::DisplayVersion
            );
            let _ = err.print();
            return if is_help_or_version {
                ExitCode::from(EXIT_OK)
            } else {
                ExitCode::from(EXIT_USAGE)
            };
        }
    };

    if !matches!(cli.command, Some(Commands::Update { .. })) {
        if let Some(exit_code) = cmd::update::auto_update_before_boot().await {
            return exit_code;
        }
    }

    let result: Result<(), CliError> = match cli.command {
        None => {
            if let Some(prompt) = cli.prompt {
                if cli.resume.is_some() {
                    Err(CliError::Usage(
                        "`--resume` is only supported in interactive TUI mode, not with `-p/--prompt`."
                            .to_string(),
                    ))
                } else {
                    match parse_output_format(cli.output_format.as_deref(), false) {
                        Ok(output_format) => {
                            let resolved_model = cli.model.unwrap_or_else(|| {
                                settings::UserSettings::load_default()
                                    .last_model
                                    .unwrap_or_else(|| "openmi-default".to_string())
                            });
                            cmd::run::execute(RunOptions {
                                prompt,
                                model: resolved_model,
                                permission: cli.permission,
                                cwd: cli.cwd,
                                output_format,
                                yes: cli.auto_approve,
                                api_url: cli.api_url,
                            })
                            .await
                        }
                        Err(e) => Err(e),
                    }
                }
            } else {
                cmd::tui::execute(TuiOptions {
                    model: cli.model,
                    permission: cli.permission,
                    cwd: cli.cwd,
                    api_url: cli.api_url,
                    resume: cli.resume,
                })
                .await
            }
        }
        Some(Commands::Tui {
            model,
            permission,
            cwd,
            api_url,
            resume,
        }) => {
            cmd::tui::execute(TuiOptions {
                model,
                permission,
                cwd,
                api_url,
                resume,
            })
            .await
        }
        Some(Commands::Login {
            token,
            refresh_token,
            api_url,
            no_browser,
        }) => cmd::login::execute(token, refresh_token, api_url, no_browser)
            .await
            .map_err(map_anyhow_auth),
        Some(Commands::Logout) => cmd::logout::execute().await.map_err(CliError::Other),
        Some(Commands::Whoami { api_url }) => {
            cmd::whoami::execute(api_url).await.map_err(map_anyhow_auth)
        }
        Some(Commands::Models { json, api_url }) => cmd::models::execute(json, api_url).await,
        Some(Commands::Credits {
            json,
            api_url,
            convert,
            convert_quota,
        }) => cmd::credits::execute(json, api_url, convert, convert_quota).await,
        Some(Commands::Upgrade {
            api_url,
            no_browser,
        }) => cmd::upgrade::execute(api_url, no_browser).await,
        Some(Commands::Mcp { command }) => match command {
            McpCommands::List { cwd, json } => cmd::mcp::list(cwd, json).await,
            McpCommands::Add {
                name,
                target,
                args,
                headers,
                token,
                project,
                cwd,
            } => cmd::mcp::add(name, target, args, headers, token, project, cwd),
            McpCommands::Auth { name, token } => cmd::mcp::auth(name, token),
            McpCommands::Remove { name, project, cwd } => cmd::mcp::remove(name, project, cwd),
        },
        Some(Commands::Skills { command }) => match command {
            SkillsCommands::List { cwd, json } => cmd::skills::list(cwd, json),
            SkillsCommands::Install {
                source,
                project,
                force,
                cwd,
            } => cmd::skills::install(source, project, force, cwd).await,
            SkillsCommands::Remove { name, project, cwd } => cmd::skills::remove(name, project, cwd),
        },
        Some(Commands::ImportClaude {
            force,
            dry_run,
            cwd,
        }) => cmd::import_claude::execute(force, dry_run, cwd),
        Some(Commands::Update { check, release_url }) => {
            cmd::update::execute(check, release_url).await
        }
        Some(Commands::SmokeTest) => cmd::smoke::execute().await.map_err(CliError::Other),
        Some(Commands::Run {
            prompt,
            model,
            permission,
            cwd,
            json,
            output_format,
            yes,
            api_url,
        }) => match parse_output_format(output_format.as_deref(), json) {
            Ok(fmt) => {
                let resolved_model = model
                    .or_else(|| settings::UserSettings::load_default().last_model)
                    .unwrap_or_else(|| "openmi-default".to_string());
                cmd::run::execute(RunOptions {
                    prompt,
                    model: resolved_model,
                    permission,
                    cwd,
                    output_format: fmt,
                    yes,
                    api_url,
                })
                .await
            }
            Err(e) => Err(e),
        },
    };

    match result {
        Ok(()) => ExitCode::from(EXIT_OK),
        Err(err) => {
            eprintln!("error: {err}");
            err.exit_code()
        }
    }
}

fn parse_output_format(
    explicit: Option<&str>,
    legacy_json: bool,
) -> Result<output::OutputFormat, CliError> {
    if let Some(raw) = explicit {
        raw.parse().map_err(CliError::Usage)
    } else if legacy_json {
        Ok(output::OutputFormat::StreamJson)
    } else {
        Ok(output::OutputFormat::Text)
    }
}

fn map_anyhow_auth(err: anyhow::Error) -> CliError {
    match err.downcast::<auth::AuthError>() {
        Ok(auth_err) => CliError::Auth(auth_err),
        Err(other) => CliError::Other(other),
    }
}
