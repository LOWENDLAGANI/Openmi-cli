use std::env;
use std::io;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use crossterm::event::{
    DisableBracketedPaste, EnableBracketedPaste, Event, EventStream, KeyCode, KeyEvent,
    KeyEventKind, KeyModifiers,
};
use crossterm::execute;
use crossterm::terminal::{
    disable_raw_mode, enable_raw_mode, EnterAlternateScreen, LeaveAlternateScreen,
};
use futures_util::StreamExt;
use openmi_checkpoints::CheckpointStore;
use openmi_core::{
    accept_model_data_consent, fetch_credit_status, fetch_models_with_fallback, AgentEvent,
    ApprovalDecision, CreditStatus, ModelInfo, PermissionMode, ProxyConfig, ReasoningEffort,
};
use openmi_platform::AppPaths;
use ratatui::backend::CrosstermBackend;
use ratatui::Terminal;
use tokio::sync::mpsc;
use tokio::time::interval;
use tokio_util::sync::CancellationToken;

use crate::auth::{force_refresh_signed_in, require_signed_in};
use crate::exit_codes::CliError;
use crate::session::{build_session_with_options, generate_starter_openmi_md};
use crate::session_store::{SavedSession, SessionStore};
use crate::settings::UserSettings;
use crate::tui::app::{
    resolve_folder_input, AskUserModalState, DataConsentModalState, EffortSelectorState,
    FolderPickerState, FullAccessModalState, ModelSelectorState, ResumePickerState,
    SettingsModalState, TuiApp,
};
use crate::tui::approval::{
    PendingApproval, PendingAskUser, TuiApprovalHandler, TuiAskUserHandler,
};
use crate::tui::render;
use crate::tui::slash::{execute_slash, parse_slash, SlashOutcome, FULL_ACCESS_CONFIRM_PHRASE};

#[derive(Debug, Clone)]
pub struct TuiOptions {
    pub model: Option<String>,
    pub permission: Option<String>,
    pub cwd: Option<PathBuf>,
    pub api_url: Option<String>,
    /// `None` = new session; `Some(None)` = resume latest; `Some(Some(id))` = resume specific ID.
    pub resume: Option<Option<String>>,
}

struct TerminalGuard;

impl Drop for TerminalGuard {
    fn drop(&mut self) {
        restore_terminal();
    }
}

fn restore_terminal() {
    let _ = disable_raw_mode();
    let _ = execute!(io::stdout(), DisableBracketedPaste, LeaveAlternateScreen);
}

fn install_panic_hook() {
    let prev = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        restore_terminal();
        prev(info);
    }));
}

pub async fn execute(opts: TuiOptions) -> Result<(), CliError> {
    let api_url_override = opts.api_url.clone();
    let (valid, base_url_for_credits) = require_signed_in(api_url_override.as_deref()).await?;
    let mut bearer_for_credits = valid.access_token;
    let proxy_config = Some(ProxyConfig {
        endpoint: format!("{base_url_for_credits}/functions/v1/chat"),
        bearer_token: bearer_for_credits.clone(),
    });

    let user_settings = UserSettings::load_default();
    let mode: PermissionMode = match opts.permission {
        Some(raw) => raw.parse().map_err(CliError::Usage)?,
        None => user_settings.effective_permission_mode(),
    };
    let mut workdir = match opts.cwd {
        Some(dir) => dir,
        None => env::current_dir().map_err(anyhow::Error::from)?,
    };

    let session_store = SessionStore::default_store()?;
    let resumed = match &opts.resume {
        None => None,
        Some(None) => session_store.load_latest(Some(&workdir))?,
        Some(Some(id)) => Some(session_store.load_by_id(id)?),
    };

    let mut session_id = resumed
        .as_ref()
        .map(|s| s.id.clone())
        .unwrap_or_else(SessionStore::new_session_id);
    let (initial_model, mut prompt_model_on_start) = if let Some(explicit) = opts.model {
        (explicit, false)
    } else if let Some(saved) = resumed.as_ref() {
        (saved.model.clone(), false)
    } else if let Some(remembered) = user_settings.last_model.clone() {
        (remembered, false)
    } else {
        ("openmi-default".to_string(), true)
    };

    let checkpoints = Arc::new(Mutex::new(CheckpointStore::new()));
    let (approval_tx, mut approval_rx) = mpsc::channel::<PendingApproval>(8);
    let approval_handler = Arc::new(TuiApprovalHandler::new(approval_tx));
    let (ask_user_tx, mut ask_user_rx) = mpsc::channel::<PendingAskUser>(8);
    let ask_user_handler = Arc::new(TuiAskUserHandler::new(ask_user_tx));

    // Check workspace trust BEFORE entering TUI raw mode so the user can approve/deny
    // any project-level `.openmi/settings.json` hooks/allow rules or `.openmi/mcp.json` servers.
    let workspace_trusted = crate::trust::ensure_workspace_trust(&workdir, true);

    let mut raw_session = build_session_with_options(
        &workdir,
        &initial_model,
        mode,
        Arc::clone(&checkpoints),
        Arc::clone(&approval_handler) as Arc<dyn openmi_core::ApprovalHandler>,
        proxy_config.clone(),
    )?;
    raw_session.set_ask_user_handler(Arc::clone(&ask_user_handler) as Arc<dyn openmi_core::AskUserHandler>);
    if let Some(ref saved) = resumed {
        raw_session.set_history(saved.messages.clone());
    }

    let mut mcp_manager =
        openmi_core::load_merged_mcp_config_with_trust(None, &workdir, workspace_trusted)
            .ok()
            .map(|cfg| openmi_core::McpManager::from_config(&workdir, cfg));
    if let Some(mgr) = mcp_manager.as_mut() {
        mgr.start_all(raw_session.tool_registry_mut()).await;
    }

    raw_session.set_reasoning_effort(user_settings.reasoning_effort);
    let mut session: Option<openmi_core::AgentSession> = Some(raw_session);
    let mut pending_updates = PendingSessionUpdates::default();

    install_panic_hook();
    enable_raw_mode().map_err(anyhow::Error::from)?;
    let mut stdout = io::stdout();
    execute!(stdout, EnterAlternateScreen, EnableBracketedPaste).map_err(anyhow::Error::from)?;
    let _guard = TerminalGuard;

    let backend = CrosstermBackend::new(stdout);
    let mut terminal = Terminal::new(backend).map_err(anyhow::Error::from)?;
    terminal.clear().map_err(anyhow::Error::from)?;

    let mut app = TuiApp::new(initial_model, mode, workdir.clone());
    app.settings = user_settings;
    if let Some(ref saved) = resumed {
        app.hydrate_from_history(&saved.messages);
        app.push_system("Resumed your previous chat. (Note: /undo and /diff checkpoints are per-process and unavailable for turns from earlier sessions.)");
    }

    let (agent_tx, mut agent_rx) = mpsc::channel::<AgentEvent>(128);
    let (turn_done_tx, mut turn_done_rx) = mpsc::channel::<openmi_core::AgentSession>(1);
    let (credit_tx, mut credit_rx) = mpsc::channel::<CreditStatus>(8);
    let (model_tx, mut model_rx) = mpsc::channel::<Vec<ModelInfo>>(2);
    let mut active_cancel: Option<CancellationToken> = None;

    // Load the model catalog in the background so display names show up right away.
    {
        let tx = model_tx.clone();
        let endpoint = format!("{base_url_for_credits}/functions/v1/models");
        let token = bearer_for_credits.clone();
        let cache_path = AppPaths::resolve().ok().map(|p| p.models_cache_file());
        tokio::spawn(async move {
            let models = fetch_models_with_fallback(
                Some(endpoint.as_str()),
                Some(token.as_str()),
                cache_path.as_deref(),
            )
            .await;
            let _ = tx.send(models).await;
        });
    }

    // Fetch initial credit/pass status in background so status bar populates right away.
    {
        let base = base_url_for_credits.clone();
        let tok = bearer_for_credits.clone();
        let tx = credit_tx.clone();
        tokio::spawn(async move {
            let ep = format!("{base}/functions/v1/credits");
            if let Ok(status) = fetch_credit_status(&ep, &tok).await {
                let _ = tx.send(status).await;
            }
        });
    }

    struct TurnSnapshot {
        turn: usize,
        checkpoint_id: String,
        prompt_preview: String,
        history: Vec<openmi_core::Message>,
        transcript_len: usize,
    }
    let mut turn_snapshots: Vec<TurnSnapshot> = Vec::new();

    if let Some(sess) = session.as_ref() {
        sess.fire_session_start_hooks(&CancellationToken::new()).await;
    }

    let mut events = EventStream::new();
    let mut ticker = interval(Duration::from_millis(120));
    let mut dirty = true;

    while !app.should_quit {
        if dirty {
            terminal
                .draw(|f| render::draw(f, &app))
                .map_err(anyhow::Error::from)?;
            dirty = false;
        }

        tokio::select! {
            maybe_ev = events.next() => {
                let Some(Ok(ev)) = maybe_ev else {
                    break;
                };
                match ev {
                    Event::Resize(_, _) => {
                        dirty = true;
                    }
                    Event::Paste(text) => {
                        let normalized = text.replace("\r\n", "\n").replace('\r', "\n");
                        if let Some(modal) = app.full_access_modal.as_mut() {
                            modal.typed.push_str(normalized.trim());
                            modal.error = None;
                        } else if app.pending_approval.is_none()
                            && app.data_consent_modal.is_none()
                            && app.model_selector.is_none()
                            && app.effort_selector.is_none()
                            && app.folder_picker.is_none()
                            && app.resume_picker.is_none()
                            && app.settings_modal.is_none()
                        {
                            for ch in normalized.chars() {
                                if ch == '\n' {
                                    app.input.insert_newline();
                                } else {
                                    app.input.insert_char(ch);
                                }
                            }
                            app.refresh_slash_suggestions();
                            app.refresh_mention_suggestions();
                        }
                        dirty = true;
                    }
                    Event::Key(key) if key.kind != KeyEventKind::Release => {
                        dirty = true;
                        match handle_key_event(&mut app, key, &mut active_cancel) {
                            KeyAction::None => {}
                            KeyAction::ConfirmedFullAccess => {
                                app.mode = PermissionMode::FullAccess;
                                if let Some(s) = session.as_mut() {
                                    s.set_permission_mode(PermissionMode::FullAccess);
                                } else {
                                    pending_updates.permission_mode =
                                        Some(PermissionMode::FullAccess);
                                }
                                app.status_hint = "Mode: Full access".to_string();
                                app.push_system("Permission mode switched to FullAccess.");
                            }
                            KeyAction::SelectedModel(chosen) => {
                                let can_use_ultra = app
                                    .credit_status
                                    .as_ref()
                                    .map(|cs| cs.can_use_ultra_models())
                                    .unwrap_or(false);
                                let can_use_paid = app
                                    .credit_status
                                    .as_ref()
                                    .map(|cs| cs.can_use_paid_models())
                                    .unwrap_or(false);
                                let locked = !chosen.is_byok
                                    && ((chosen.ultra_only && !can_use_ultra)
                                        || (chosen.paid_only && !can_use_paid));
                                if locked {
                                    app.push_system(format_model_switch_message(&app, &chosen));
                                } else if !chosen.is_byok
                                    && (app.needs_data_consent(&chosen.id)
                                        || (chosen.requires_data_consent
                                            && !chosen.data_consent_accepted
                                            && !app.data_consent_accepted_models.contains(&chosen.id)))
                                {
                                    app.data_consent_modal = Some(DataConsentModalState {
                                        model: chosen,
                                        checked: false,
                                        pending_prompt: None,
                                        error: None,
                                    });
                                } else {
                                    app.model = chosen.id.clone();
                                    app.settings.last_model = Some(chosen.id.clone());
                                    let _ = app.settings.save_default();
                                    if let Some(s) = session.as_mut() {
                                        s.set_model(chosen.id.clone());
                                    } else {
                                        pending_updates.model = Some(chosen.id.clone());
                                    }
                                    app.push_system(format_model_switch_message(&app, &chosen));
                                }
                            }
                            KeyAction::AcceptDataConsent(chosen, pending_prompt) => {
                                let ep = format!("{base_url_for_credits}/functions/v1/models");
                                let mut consent_res =
                                    accept_model_data_consent(&ep, &bearer_for_credits, &chosen.id)
                                        .await;
                                if matches!(consent_res, Err(openmi_core::catalog::CatalogError::Unauthorized)) {
                                    if let Ok((refreshed, _)) = force_refresh_signed_in(
                                        api_url_override.as_deref(),
                                        Some(&bearer_for_credits),
                                    )
                                    .await
                                    {
                                        bearer_for_credits = refreshed.access_token;
                                        consent_res = accept_model_data_consent(
                                            &ep,
                                            &bearer_for_credits,
                                            &chosen.id,
                                        )
                                        .await;
                                    }
                                }
                                match consent_res {
                                    Ok(()) => {
                                        app.data_consent_accepted_models.insert(chosen.id.clone());
                                        app.model = chosen.id.clone();
                                        app.settings.last_model = Some(chosen.id.clone());
                                        let _ = app.settings.save_default();
                                        if let Some(s) = session.as_mut() {
                                            s.set_model(chosen.id.clone());
                                        } else {
                                            pending_updates.model = Some(chosen.id.clone());
                                        }
                                        if let Some(prompt_text) = pending_prompt {
                                            if let Some(mut sess) = session.take() {
                                                pending_updates.apply_to(&mut sess);
                                                let attachments = crate::tui::mention::load_image_attachments(
                                                    &prompt_text,
                                                    &workdir,
                                                );
                                                checkpoints
                                                    .lock()
                                                    .unwrap_or_else(|e| {
                                                        eprintln!("Warning: checkpoint mutex poisoned; recovering");
                                                        e.into_inner()
                                                    })
                                                    .begin_run();
                                                app.push_user(prompt_text.clone());
                                                let cancel = CancellationToken::new();
                                                active_cancel = Some(cancel.clone());
                                                let tx = agent_tx.clone();
                                                let done_tx = turn_done_tx.clone();
                                                let api_url = api_url_override.clone();
                                                tokio::spawn(async move {
                                                    if let Err(err) = run_tui_turn_with_auth_retry(
                                                        &mut sess,
                                                        &prompt_text,
                                                        attachments,
                                                        tx.clone(),
                                                        cancel,
                                                        api_url.as_deref(),
                                                    )
                                                    .await
                                                    {
                                                        if let Some((code, message)) =
                                                            format_tui_turn_error(&err)
                                                        {
                                                            let _ = tx
                                                                .send(AgentEvent::Error { code, message })
                                                                .await;
                                                        }
                                                    }
                                                    let _ = done_tx.send(sess).await;
                                                });
                                            }
                                        } else {
                                            app.push_system(format_model_switch_message(&app, &chosen));
                                        }
                                    }
                                    Err(err) => {
                                        app.data_consent_modal = Some(DataConsentModalState {
                                            model: chosen,
                                            checked: true,
                                            pending_prompt,
                                            error: Some(format!("Failed to save consent: {err}")),
                                        });
                                    }
                                }
                            }
                            KeyAction::SelectedEffort(effort) => {
                                app.settings.reasoning_effort = effort;
                                let _ = app.settings.save_default();
                                if let Some(s) = session.as_mut() {
                                    s.set_reasoning_effort(effort);
                                } else {
                                    pending_updates.reasoning_effort = Some(effort);
                                }
                                app.push_system(format!(
                                    "Reasoning effort set to `{}` ({}).",
                                    effort.as_str(),
                                    effort.description()
                                ));
                            }
                            KeyAction::OpenByokProvider => {
                                let mut url = app
                                    .credit_status
                                    .as_ref()
                                    .and_then(|cs| cs.effective_provider_url());
                                if url.is_none() {
                                    let ep = format!("{base_url_for_credits}/functions/v1/credits");
                                    if let Ok(status) =
                                        fetch_credit_status(&ep, &bearer_for_credits).await
                                    {
                                        url = status.effective_provider_url();
                                        app.credit_status = Some(status);
                                    }
                                }
                                let provider_url = url
                                    .or_else(|| {
                                        std::env::var("OPENMI_PROVIDER_URL")
                                            .ok()
                                            .filter(|s| !s.trim().is_empty())
                                    })
                                    .unwrap_or_else(|| "https://www.openmi.space/provider".to_string());
                                if crate::browser::open_url(&provider_url) {
                                    app.push_system(format!(
                                        "Opened your BYOK provider settings in the browser:\n  {provider_url}\nAdd your API key & models there, then run `/model` to see them here."
                                    ));
                                } else {
                                    app.push_system(format!(
                                        "Open this URL in your browser to add your own API key:\n  {provider_url}\nOnce saved, run `/model` to see your custom models here."
                                    ));
                                }
                            }
                            KeyAction::SelectedFolder(chosen) => {
                                if session.is_some() {
                                    switch_project_folder(
                                        chosen,
                                        &mut workdir,
                                        &mut app,
                                        &mut session,
                                        &checkpoints,
                                        &approval_handler,
                                        &ask_user_handler,
                                        &proxy_config,
                                        &mut mcp_manager,
                                    )
                                    .await;
                                } else {
                                    app.push_system("Wait for the current turn to finish before switching folders.");
                                }
                            }
                            KeyAction::SettingsChanged(new_mode) => {
                                if let Some(m) = new_mode {
                                    if let Some(s) = session.as_mut() {
                                        s.set_permission_mode(m);
                                    } else {
                                        pending_updates.permission_mode = Some(m);
                                    }
                                }
                                let _ = app.settings.save_default();
                                app.status_hint = "Settings saved".to_string();
                            }
                            KeyAction::CycleMode(next_mode) => {
                                if let Some(s) = session.as_mut() {
                                    s.set_permission_mode(next_mode);
                                } else {
                                    pending_updates.permission_mode = Some(next_mode);
                                }
                                let label = match next_mode {
                                    PermissionMode::Ask => "Ask (confirm edits)",
                                    PermissionMode::Trusted => "Trusted (auto-approve workspace)",
                                    PermissionMode::ReadOnly => "Read-only (no edits)",
                                    PermissionMode::FullAccess => "Full access",
                                };
                                app.status_hint = format!("Mode: {label}");
                            }
                            KeyAction::SelectedSession(saved) => {
                                if session.is_none() {
                                    app.push_system("Wait for the current turn to finish before resuming a session.");
                                } else {
                                    session_id = saved.id.clone();
                                    app.model = saved.model.clone();
                                    app.transcript.clear();
                                    app.tools.clear();
                                    app.hydrate_from_history(&saved.messages);
                                    if saved.cwd.is_dir() && saved.cwd != workdir {
                                        switch_project_folder(
                                            saved.cwd.clone(),
                                            &mut workdir,
                                            &mut app,
                                            &mut session,
                                            &checkpoints,
                                            &approval_handler,
                                            &ask_user_handler,
                                            &proxy_config,
                                            &mut mcp_manager,
                                        )
                                        .await;
                                    }
                                    if let Some(s) = session.as_mut() {
                                        s.set_model(saved.model);
                                        s.set_history(saved.messages);
                                    }
                                    app.push_system("Resumed your previous chat. (Note: /undo and /diff checkpoints are per-process and unavailable for turns from earlier sessions.)");
                                }
                            }
                            KeyAction::Submit(input_text) => {
                                // Check if the user invoked a loaded slash-command skill (`/name [args]`).
                                let matched_skill = input_text.trim().strip_prefix('/').and_then(|rest| {
                                    let mut parts = rest.splitn(2, char::is_whitespace);
                                    let name = parts.next()?.to_ascii_lowercase();
                                    let trailing = parts.next().map(str::trim);
                                    app.skills
                                        .iter()
                                        .find(|s| s.name.eq_ignore_ascii_case(&name))
                                        .map(|s| (s.clone(), trailing.map(str::to_string)))
                                });

                                if let Some((skill, trailing_args)) = matched_skill {
                                    if let Some(mut sess) = session.take() {
                                        pending_updates.apply_to(&mut sess);
                                        let expanded = skill.expand_prompt(trailing_args.as_deref());
                                        let skill_allowed = skill.allowed_tools.clone();
                                        let cp_id = checkpoints.lock().unwrap_or_else(|e| { eprintln!("Warning: checkpoint mutex poisoned; recovering"); e.into_inner() }).begin_run();
                                        turn_snapshots.push(TurnSnapshot {
                                            turn: turn_snapshots.len() + 1,
                                            checkpoint_id: cp_id,
                                            prompt_preview: input_text.chars().take(60).collect(),
                                            history: sess.history().to_vec(),
                                            transcript_len: app.transcript.len(),
                                        });
                                        app.push_user(input_text.clone());
                                        let cancel = CancellationToken::new();
                                        active_cancel = Some(cancel.clone());
                                        let tx = agent_tx.clone();
                                        let done_tx = turn_done_tx.clone();
                                        let api_url = api_url_override.clone();
                                        tokio::spawn(async move {
                                            sess.set_allowed_tools(skill_allowed);
                                            let res = run_tui_turn_with_auth_retry(
                                                &mut sess,
                                                &expanded,
                                                Vec::new(),
                                                tx.clone(),
                                                cancel,
                                                api_url.as_deref(),
                                            )
                                            .await;
                                            sess.set_allowed_tools(None);
                                            if let Err(err) = res {
                                                if let Some((code, message)) =
                                                    format_tui_turn_error(&err)
                                                {
                                                    let _ = tx
                                                        .send(AgentEvent::Error { code, message })
                                                        .await;
                                                }
                                            }
                                            let _ = done_tx.send(sess).await;
                                        });
                                    }
                                } else if let Some(slash_cmd) = parse_slash(&input_text) {
                                    let outcome = {
                                        let cp = checkpoints.lock().unwrap_or_else(|e| { eprintln!("Warning: checkpoint mutex poisoned; recovering"); e.into_inner() });
                                        execute_slash(slash_cmd, &app.model, app.mode, &cp, &workdir)
                                    };
                                    match outcome {
                                        SlashOutcome::Message(msg) => app.push_system(msg),
                                        SlashOutcome::Diff(diff_txt) => app.push_diff(diff_txt),
                                        SlashOutcome::Error(err) => app.push_error(err),
                                        SlashOutcome::OpenSettings => {
                                            app.settings_modal =
                                                Some(SettingsModalState::default());
                                        }
                                        SlashOutcome::OpenResumePicker => {
                                            match session_store.list_recent(Some(&workdir), 20) {
                                                Ok(sessions) => {
                                                    app.resume_picker =
                                                        Some(ResumePickerState::new(sessions));
                                                }
                                                Err(err) => app.push_error(format!(
                                                    "Could not load saved chats: {err}"
                                                )),
                                            }
                                        }
                                        SlashOutcome::InitProjectGuide => {
                                            let target = workdir.join("OPENMI.md");
                                            if target.exists() {
                                                app.push_system(
                                                    "OPENMI.md already exists in this folder.",
                                                );
                                            } else {
                                                let content = generate_starter_openmi_md(&workdir);
                                                match openmi_platform::atomic_write(
                                                    &target,
                                                    content.as_bytes(),
                                                ) {
                                                    Ok(()) => {
                                                        if let Some(s) = session.as_mut() {
                                                            s.set_system_prompt(Some(content));
                                                        }
                                                        app.push_system(
                                                            "Created OPENMI.md in your project folder and loaded it.",
                                                        );
                                                    }
                                                    Err(err) => app.push_error(format!(
                                                        "Could not create OPENMI.md: {err}"
                                                    )),
                                                }
                                            }
                                        }
                                        SlashOutcome::OpenFolderPicker => {
                                            app.folder_picker =
                                                Some(FolderPickerState::new(workdir.clone()));
                                        }
                                        SlashOutcome::SetFolder(raw) => {
                                            if session.is_some() {
                                                let target = resolve_folder_input(&raw, &workdir);
                                                switch_project_folder(
                                                    target,
                                                    &mut workdir,
                                                    &mut app,
                                                    &mut session,
                                                    &checkpoints,
                                                    &approval_handler,
                                                    &ask_user_handler,
                                                    &proxy_config,
                                                    &mut mcp_manager,
                                                )
                                                .await;
                                            } else {
                                                app.push_system("Wait for the current turn to finish before switching folders.");
                                            }
                                        }
                                        SlashOutcome::OpenModelSelector => {
                                            let endpoint =
                                                format!("{base_url_for_credits}/functions/v1/models");
                                            let cache_path = AppPaths::resolve()
                                                .ok()
                                                .map(|p| p.models_cache_file());
                                            let models = fetch_models_with_fallback(
                                                Some(endpoint.as_str()),
                                                Some(bearer_for_credits.as_str()),
                                                cache_path.as_deref(),
                                            )
                                            .await;
                                            app.apply_model_catalog(&models);
                                            app.model_selector =
                                                Some(ModelSelectorState::new(models, &app.model));
                                        }
                                        SlashOutcome::SetModel(m) => {
                                            // Accept either the model ID or its display name.
                                            let m = app
                                                .model_names
                                                .iter()
                                                .find(|(id, name)| {
                                                    id.eq_ignore_ascii_case(&m) || name.eq_ignore_ascii_case(&m)
                                                })
                                                .map(|(id, _)| id.clone())
                                                .unwrap_or(m);
                                            let can_use_ultra = app
                                                .credit_status
                                                .as_ref()
                                                .map(|cs| cs.can_use_ultra_models())
                                                .unwrap_or(false);
                                            let can_use_paid = app
                                                .credit_status
                                                .as_ref()
                                                .map(|cs| cs.can_use_paid_models())
                                                .unwrap_or(false);
                                            let shown = app.display_name_for(&m).to_string();
                                            if app.is_model_ultra_only(&m) && !can_use_ultra {
                                                let url = app
                                                    .credit_status
                                                    .as_ref()
                                                    .map(|cs| cs.effective_upgrade_url())
                                                    .unwrap_or("https://www.openmi.space/pay");
                                                app.push_system(format!(
                                                    "Locked: {shown} requires an active Ultra pass. Upgrade: {url}"
                                                ));
                                            } else if app.is_model_paid_only(&m) && !can_use_paid {
                                                let url = app
                                                    .credit_status
                                                    .as_ref()
                                                    .map(|cs| cs.effective_upgrade_url())
                                                    .unwrap_or("https://www.openmi.space/pay");
                                                app.push_system(format!(
                                                    "Locked: {shown} requires an active Paid or Ultra pass. Upgrade: {url}"
                                                ));
                                            } else if app.needs_data_consent(&m) {
                                                app.data_consent_modal = Some(DataConsentModalState {
                                                    model: ModelInfo {
                                                        id: m.clone(),
                                                        label: shown.clone(),
                                                        context_window: 128_000,
                                                        credit_cost: 3,
                                                        token_multiplier: 1.0,
                                                        paid_only: app.is_model_paid_only(&m),
                                                        ultra_only: app.is_model_ultra_only(&m),
                                                        display_name: Some(shown),
                                                        description: None,
                                                        is_byok: false,
                                                        provider_name: None,
                                                        requires_data_consent: true,
                                                        data_consent_accepted: false,
                                                    },
                                                    checked: false,
                                                    pending_prompt: None,
                                                    error: None,
                                                });
                                            } else {
                                                app.model = m.clone();
                                                app.settings.last_model = Some(m.clone());
                                                let _ = app.settings.save_default();
                                                if let Some(s) = session.as_mut() {
                                                    s.set_model(m.clone());
                                                } else {
                                                    pending_updates.model = Some(m.clone());
                                                }
                                                let active_note = app
                                                    .credit_status
                                                    .as_ref()
                                                    .map(|cs| {
                                                        format!(
                                                            " Charged per turn from your quota balance ({} tokens left).",
                                                            openmi_core::format_token_count(cs.quota_remaining())
                                                        )
                                                    })
                                                    .unwrap_or_default();
                                                app.push_system(format!("Switched to {shown}.{active_note}"));
                                            }
                                        }
                                        SlashOutcome::OpenEffortSelector => {
                                            app.effort_selector = Some(EffortSelectorState::new(
                                                app.settings.reasoning_effort,
                                            ));
                                        }
                                        SlashOutcome::SetEffort(effort) => {
                                            app.settings.reasoning_effort = effort;
                                            let _ = app.settings.save_default();
                                            if let Some(s) = session.as_mut() {
                                                s.set_reasoning_effort(effort);
                                            } else {
                                                pending_updates.reasoning_effort = Some(effort);
                                            }
                                            app.push_system(format!(
                                                "Reasoning effort set to `{}` ({}).",
                                                effort.as_str(),
                                                effort.description()
                                            ));
                                        }
                                        SlashOutcome::TogglePlan(desired) => {
                                            if let Some(sess) = session.as_mut() {
                                                let next = desired.unwrap_or(!sess.plan_mode());
                                                let effective_mode = sess.set_plan_mode(next);
                                                app.plan_mode = sess.plan_mode();
                                                app.mode = effective_mode;
                                                if app.plan_mode {
                                                    app.push_system("Entered Plan Mode (read-only). Openmi will explore and propose a plan without modifying files. Run `/plan off` when ready to implement.");
                                                } else {
                                                    app.push_system(format!("Exited Plan Mode (restored {effective_mode:?} mode)."));
                                                }
                                            } else {
                                                app.push_system("Wait for the current turn to finish before toggling Plan Mode.");
                                            }
                                        }
                                        SlashOutcome::Compact(focus) => {
                                            if let Some(sess) = session.as_mut() {
                                                app.push_system("Compacting conversation history…");
                                                if let Ok((valid, base_url)) =
                                                    require_signed_in(api_url_override.as_deref())
                                                        .await
                                                {
                                                    sess.set_proxy_config(Some(ProxyConfig {
                                                        endpoint: format!(
                                                            "{base_url}/functions/v1/chat"
                                                        ),
                                                        bearer_token: valid.access_token,
                                                    }));
                                                }
                                                let cancel = CancellationToken::new();
                                                match sess.compact_history(focus.as_deref(), &cancel).await {
                                                    Ok(report) => {
                                                        if report.messages_before == report.messages_after {
                                                            app.push_system(report.summary);
                                                        } else {
                                                            app.transcript.clear();
                                                            app.tools.clear();
                                                            app.push_system(format!(
                                                                "Compacted {} -> {} messages (~{} -> ~{} chars).\n\n{}",
                                                                report.messages_before,
                                                                report.messages_after,
                                                                report.chars_before,
                                                                report.chars_after,
                                                                report.summary
                                                            ));
                                                        }
                                                    }
                                                    Err(err) => app.push_error(format!("Compaction failed: {err}")),
                                                }
                                            } else {
                                                app.push_system("Wait for the current turn to finish before compacting history.");
                                            }
                                        }
                                        SlashOutcome::SetMode(new_mode) => {
                                            app.mode = new_mode;
                                            if let Some(sess) = session.as_mut() {
                                                sess.set_permission_mode(new_mode);
                                                app.plan_mode = sess.plan_mode();
                                            } else {
                                                pending_updates.permission_mode = Some(new_mode);
                                            }
                                            app.push_system(format!("Switched permission mode to {new_mode:?}."));
                                        }
                                        SlashOutcome::RequireFullAccessConfirm => {
                                            app.full_access_modal = Some(FullAccessModalState::default());
                                        }
                                        SlashOutcome::ClearHistory => {
                                            if let Some(sess) = session.as_mut() {
                                                sess.clear_history();
                                                app.transcript.clear();
                                                app.tools.clear();
                                                app.todos.clear();
                                                app.status_hint.clear();
                                            } else {
                                                app.push_system("Wait for the current turn to finish before clearing history.");
                                            }
                                        }
                                        SlashOutcome::RefreshCredits => {
                                            let ep =
                                                format!("{base_url_for_credits}/functions/v1/credits");
                                            match fetch_credit_status(&ep, &bearer_for_credits)
                                                .await
                                            {
                                                Ok(status) => {
                                                    let summary = format_credit_summary(&status);
                                                    app.apply_credit_status(status);
                                                    app.push_system(summary);
                                                }
                                                Err(err) => app.push_error(format!(
                                                    "Failed to fetch credits: {err}"
                                                )),
                                            }
                                        }
                                        SlashOutcome::OpenUpgrade => {
                                            let mut url = app
                                                .credit_status
                                                .as_ref()
                                                .map(|cs| cs.effective_upgrade_url().to_string());
                                            if url.is_none() {
                                                let ep = format!(
                                                    "{base_url_for_credits}/functions/v1/credits"
                                                );
                                                if let Ok(status) =
                                                    fetch_credit_status(&ep, &bearer_for_credits)
                                                        .await
                                                {
                                                    url = Some(
                                                        status.effective_upgrade_url().to_string(),
                                                    );
                                                    app.apply_credit_status(status);
                                                }
                                            }
                                            let target = url.unwrap_or_else(|| "https://www.openmi.space/pay".to_string());
                                            if crate::browser::open_url(&target) {
                                                app.push_system(format!("Opened upgrade page in your browser: {target}"));
                                            } else {
                                                app.push_system(format!("Open this URL in your browser to upgrade: {target}"));
                                            }
                                        }
                                        SlashOutcome::McpStatus => {
                                            if let Some(mgr) = mcp_manager.as_ref() {
                                                let statuses = mgr.statuses();
                                                if statuses.is_empty() {
                                                    app.push_system("No MCP servers configured. Use `/mcp add <name> <https-url-or-command> [--project] [--token <tok>]`.");
                                                } else {
                                                    let summary = statuses
                                                        .iter()
                                                        .map(|s| {
                                                            let st = if s.running { "running" } else { "stopped" };
                                                            let auth = if s.auth_status.is_empty() {
                                                                String::new()
                                                            } else {
                                                                format!(", auth: {}", s.auth_status)
                                                            };
                                                            if let Some(err) = &s.error {
                                                                format!("{} [{st}{auth}] ({}): error: {}", s.name, s.command, err)
                                                            } else {
                                                                format!("{} [{st}{auth}] ({}): {} tool(s)", s.name, s.command, s.tools.len())
                                                            }
                                                        })
                                                        .collect::<Vec<_>>()
                                                        .join("\n");
                                                    app.push_system(summary);
                                                }
                                            } else {
                                                app.push_system("No MCP servers configured. Use `/mcp add <name> <https-url-or-command>`.");
                                            }
                                        }
                                        SlashOutcome::McpRestart(target) => {
                                            if let Some(mgr) = mcp_manager.as_mut() {
                                                if let Some(sess) = session.as_mut() {
                                                    match mgr.restart(target.as_deref(), sess.tool_registry_mut()).await {
                                                        Ok(()) => app.push_system(format!(
                                                            "Restarted MCP server(s): {}",
                                                            target.as_deref().unwrap_or("all")
                                                        )),
                                                        Err(err) => app.push_error(format!("MCP restart failed: {err}")),
                                                    }
                                                } else {
                                                    app.push_system("Wait for the current turn to finish before restarting MCP servers.");
                                                }
                                            } else {
                                                app.push_system("No MCP servers configured.");
                                            }
                                        }
                                        SlashOutcome::McpAdd {
                                            name,
                                            target,
                                            args,
                                            project,
                                            token,
                                        } => {
                                            match crate::cmd::mcp::save_server_config(
                                                &name,
                                                &target,
                                                args,
                                                Vec::new(),
                                                token,
                                                project,
                                                &workdir,
                                            ) {
                                                Ok((path, cfg)) => {
                                                    if let Some(sess) = session.as_mut() {
                                                        let mgr = mcp_manager.get_or_insert_with(|| {
                                                            openmi_core::McpManager::from_config(
                                                                &workdir,
                                                                openmi_core::McpConfigFile::default(),
                                                            )
                                                        });
                                                        match mgr
                                                            .add_and_start_server(
                                                                name.clone(),
                                                                cfg,
                                                                sess.tool_registry_mut(),
                                                            )
                                                            .await
                                                        {
                                                            Ok(()) => app.push_system(format!(
                                                                "Added and connected MCP server `{name}` ({}).",
                                                                path.display()
                                                            )),
                                                            Err(err) => app.push_error(format!(
                                                                "Saved MCP server `{name}` to {}, but connection failed: {err}",
                                                                path.display()
                                                            )),
                                                        }
                                                    } else {
                                                        app.push_system(format!(
                                                            "Saved MCP server `{name}` to {}. Run `/mcp restart` after the turn finishes.",
                                                            path.display()
                                                        ));
                                                    }
                                                }
                                                Err(err) => app.push_error(format!("`/mcp add` failed: {err}")),
                                            }
                                        }
                                        SlashOutcome::McpAuth { name, token } => {
                                            match openmi_core::save_mcp_token(&name, &token) {
                                                Ok(()) => {
                                                    if let (Some(mgr), Some(sess)) =
                                                        (mcp_manager.as_mut(), session.as_mut())
                                                    {
                                                        let _ = mgr
                                                            .restart(Some(&name), sess.tool_registry_mut())
                                                            .await;
                                                    }
                                                    app.push_system(format!(
                                                        "Saved sign-in token for MCP server `{name}` and refreshed connection."
                                                    ));
                                                }
                                                Err(err) => app.push_error(format!(
                                                    "Failed to save MCP token: {err}"
                                                )),
                                            }
                                        }
                                        SlashOutcome::SkillsList => {
                                            if app.skills.is_empty() {
                                                app.push_system("No skills loaded. Use `/skills install <file-or-https-url> [--project]` or add `.md` files in `~/.config/openmi/skills/` or `.openmi/skills/`.");
                                            } else {
                                                let lines = app
                                                    .skills
                                                    .iter()
                                                    .map(|s| {
                                                        format!(
                                                            "/{:<18} [{}]  {}",
                                                            s.name,
                                                            s.origin.label(),
                                                            s.description
                                                        )
                                                    })
                                                    .collect::<Vec<_>>()
                                                    .join("\n");
                                                app.push_system(format!(
                                                    "Loaded skills ({}):\n{}",
                                                    app.skills.len(),
                                                    lines
                                                ));
                                            }
                                        }
                                        SlashOutcome::SkillsInstall {
                                            source,
                                            project,
                                            force,
                                        } => {
                                            let scope = if project {
                                                crate::skills::SkillScope::Project
                                            } else {
                                                crate::skills::SkillScope::Global
                                            };
                                            match crate::skills::install_skill_from_source(
                                                &source,
                                                scope,
                                                &workdir,
                                                force,
                                            )
                                            .await
                                            {
                                                Ok(installed) => {
                                                    app.skills =
                                                        crate::skills::load_merged_skills(&workdir);
                                                    let verb = if installed.overwritten {
                                                        "Updated"
                                                    } else {
                                                        "Installed"
                                                    };
                                                    let mut msg = format!(
                                                        "{verb} {} skill `/{}` ({}) — available immediately under `/`.",
                                                        installed.scope.label(),
                                                        installed.skill.name,
                                                        installed.path.display()
                                                    );
                                                    if project
                                                        && !crate::trust::is_workspace_trusted(&workdir)
                                                    {
                                                        msg.push_str(" Note: trust this folder to load project skills.");
                                                    }
                                                    app.push_system(msg);
                                                }
                                                Err(err) => {
                                                    app.push_error(format!(
                                                        "Skill install failed: {err}"
                                                    ));
                                                }
                                            }
                                        }
                                        SlashOutcome::SkillsRemove { name, project } => {
                                            let scope = if project {
                                                crate::skills::SkillScope::Project
                                            } else {
                                                crate::skills::SkillScope::Global
                                            };
                                            match crate::skills::remove_skill(&name, scope, &workdir)
                                            {
                                                Ok(removed) => {
                                                    app.skills =
                                                        crate::skills::load_merged_skills(&workdir);
                                                    app.push_system(format!(
                                                        "Removed {} skill `{}` ({}).",
                                                        scope.label(),
                                                        name.trim_start_matches('/'),
                                                        removed.display()
                                                    ));
                                                }
                                                Err(err) => {
                                                    app.push_error(format!(
                                                        "Skill remove failed: {err}"
                                                    ));
                                                }
                                            }
                                        }
                                        SlashOutcome::SkillsReload => {
                                            app.skills = crate::skills::load_merged_skills(&workdir);
                                            app.push_system(format!(
                                                "Reloaded {} skill(s).",
                                                app.skills.len()
                                            ));
                                        }
                                        SlashOutcome::AgentsList(inspect_name) => {
                                            let custom = crate::agents::load_merged_agents(&workdir);
                                            if let Some(target) = inspect_name {
                                                let q = target.trim().to_ascii_lowercase();
                                                match q.as_str() {
                                                    "explore" => app.push_system("Agent `explore` [built-in]\nDescription: Read-only codebase explorer\nTools: read_file, list_dir, grep, glob, web_search, web_fetch"),
                                                    "researcher" => app.push_system("Agent `researcher` [built-in]\nDescription: Read-only web & codebase researcher\nTools: web_search, web_fetch, read_file, grep, glob"),
                                                    "worker" => app.push_system("Agent `worker` [built-in]\nDescription: Full workspace implementation helper\nTools: read_file, write_file, edit_file, delete_file, move_file, list_dir, grep, glob, run_command, web_search, web_fetch"),
                                                    _ => {
                                                        if let Some(a) = custom.iter().find(|a| a.name.eq_ignore_ascii_case(&q)) {
                                                            let tools = a.allowed_tools.as_ref().map(|t| t.join(", ")).unwrap_or_else(|| "default".to_string());
                                                            let model = a.model.as_deref().unwrap_or("inherit");
                                                            let preview: String = a.system_prompt.chars().take(400).collect();
                                                            app.push_system(format!(
                                                                "Agent `{}` [{}]\nSource: {}\nDescription: {}\nModel: {}\nTools: {}\n\nPrompt:\n{}",
                                                                a.name,
                                                                a.origin.label(),
                                                                a.source.display(),
                                                                a.description,
                                                                model,
                                                                tools,
                                                                preview
                                                            ));
                                                        } else {
                                                            app.push_error(format!("Helper agent `{target}` not found. Run `/agents` to list all."));
                                                        }
                                                    }
                                                }
                                            } else {
                                                let mut lines = vec![
                                                    "explore             [built-in]         Read-only codebase exploration".to_string(),
                                                    "researcher          [built-in]         Read-only web & source research".to_string(),
                                                    "worker              [built-in]         Workspace implementation helper".to_string(),
                                                ];
                                                for a in &custom {
                                                    lines.push(format!(
                                                        "{:<19} [{:<14}]  {}",
                                                        a.name,
                                                        a.origin.label(),
                                                        a.description
                                                    ));
                                                }
                                                app.push_system(format!(
                                                    "Available helper agents ({}) — use `/agents <name>` to inspect:\n{}",
                                                    lines.len(),
                                                    lines.join("\n")
                                                ));
                                            }
                                        }
                                        SlashOutcome::RewindList => {
                                            if turn_snapshots.is_empty() {
                                                app.push_system("No turns recorded yet to rewind.");
                                            } else {
                                                let cp_guard = checkpoints.lock().unwrap_or_else(|e| e.into_inner());
                                                let lines = turn_snapshots
                                                    .iter()
                                                    .map(|snap| {
                                                        let files_changed = cp_guard
                                                            .checkpoints()
                                                            .iter()
                                                            .find(|c| c.id == snap.checkpoint_id)
                                                            .map(|c| c.originals.len())
                                                            .unwrap_or(0);
                                                        format!(
                                                            "  #{:<2} ({files_changed} file(s))  {}",
                                                            snap.turn, snap.prompt_preview
                                                        )
                                                    })
                                                    .collect::<Vec<_>>()
                                                    .join("\n");
                                                app.push_system(format!(
                                                    "Recorded turns — run `/rewind <turn> [chat|files|both]`:\n{lines}"
                                                ));
                                            }
                                        }
                                        SlashOutcome::RewindTo { turn, target } => {
                                            let Some(idx) = turn_snapshots.iter().position(|s| s.turn == turn) else {
                                                app.push_error(format!("Turn #{turn} not found. Run `/rewind` to see available turns."));
                                                continue;
                                            };
                                            let snap_cp_id = turn_snapshots[idx].checkpoint_id.clone();
                                            let snap_history = turn_snapshots[idx].history.clone();
                                            let snap_transcript_len = turn_snapshots[idx].transcript_len;

                                            let mut summary_parts = Vec::new();
                                            if matches!(
                                                target,
                                                crate::tui::slash::RewindTarget::Files
                                                    | crate::tui::slash::RewindTarget::Both
                                            ) {
                                                let mut cp_guard = checkpoints.lock().unwrap_or_else(|e| e.into_inner());
                                                match cp_guard.rewind_files_to(&snap_cp_id) {
                                                    Ok(n) => summary_parts.push(format!("restored {n} file(s) byte-for-byte")),
                                                    Err(err) => summary_parts.push(format!("file rewind warning: {err}")),
                                                }
                                            }
                                            if matches!(
                                                target,
                                                crate::tui::slash::RewindTarget::Chat
                                                    | crate::tui::slash::RewindTarget::Both
                                            ) {
                                                if let Some(sess) = session.as_mut() {
                                                    sess.set_history(snap_history);
                                                }
                                                app.transcript.truncate(snap_transcript_len);
                                                turn_snapshots.truncate(idx);
                                                summary_parts.push(format!("restored chat to before turn #{turn}"));
                                            }
                                            app.push_system(format!(
                                                "Rewind complete: {}.",
                                                summary_parts.join("; ")
                                            ));
                                        }
                                        SlashOutcome::ShowContext => {
                                            let (msg_count, est_chars, rule_files, custom_agents_count, mcp_tools_count, extra_dirs) =
                                                if let Some(sess) = session.as_ref() {
                                                    (
                                                        sess.history().len(),
                                                        sess.estimated_context_chars(),
                                                        sess.loaded_rule_files().len(),
                                                        sess.custom_agents().len(),
                                                        sess.tool_registry().specs().len(),
                                                        sess.extra_dirs().len(),
                                                    )
                                                } else {
                                                    (0, 0, 0, 0, 0, 0)
                                                };
                                            let est_tokens = est_chars / 4;
                                            let ctx_window = 128_000usize;
                                            let pct = if ctx_window > 0 {
                                                (est_tokens as f64 / ctx_window as f64) * 100.0
                                            } else {
                                                0.0
                                            };
                                            app.push_system(format!(
                                                "Context usage:\n  Messages: {msg_count} (~{est_tokens} tokens / {ctx_window} window, {pct:.1}%)\n  Rule files loaded: {rule_files}\n  Skills loaded: {}\n  Custom helper agents: {custom_agents_count} (+ 3 built-in)\n  MCP tools loaded: {mcp_tools_count}\n  Extra directories: {extra_dirs}",
                                                app.skills.len()
                                            ));
                                        }
                                        SlashOutcome::ShowStatus => {
                                            let trusted = crate::trust::is_workspace_trusted(&workdir);
                                            let logged_in = !bearer_for_credits.is_empty();
                                            let mcp_tools = session
                                                .as_ref()
                                                .map(|s| s.tool_registry().specs().len())
                                                .unwrap_or(0);
                                            let extra_dirs = session
                                                .as_ref()
                                                .map(|s| s.extra_dirs().len())
                                                .unwrap_or(0);
                                            app.push_system(format!(
                                                "Openmi Status:\n  Version: v{}\n  Model: {}\n  Folder: {} ({})\n  Extra folders: {extra_dirs}\n  Login: {}\n  Permission mode: {:?}{}\n  Skills: {} | MCP tools: {}",
                                                env!("CARGO_PKG_VERSION"),
                                                app.model,
                                                workdir.display(),
                                                if trusted { "trusted" } else { "untrusted" },
                                                if logged_in { "signed in" } else { "not signed in" },
                                                app.mode,
                                                if app.plan_mode { " (plan mode)" } else { "" },
                                                app.skills.len(),
                                                mcp_tools,
                                            ));
                                        }
                                        SlashOutcome::RunDoctor => {
                                            let mut checks = Vec::new();
                                            checks.push(format!("[ok] Binary: openmi v{}", env!("CARGO_PKG_VERSION")));
                                            match openmi_platform::AppPaths::resolve() {
                                                Ok(p) => checks.push(format!("[ok] Config dir: {}", p.config_dir.display())),
                                                Err(e) => checks.push(format!("[err] Config dir: {e}")),
                                            }
                                            if !bearer_for_credits.is_empty() {
                                                checks.push("[ok] Login: credentials present".to_string());
                                            } else {
                                                checks.push("[warn] Login: not signed in (run `openmi login`)".to_string());
                                            }
                                            let rw_ok = std::fs::read_dir(&workdir).is_ok();
                                            let trusted = crate::trust::is_workspace_trusted(&workdir);
                                            checks.push(format!(
                                                "[{}] Folder access: {} ({})",
                                                if rw_ok { "ok" } else { "err" },
                                                workdir.display(),
                                                if trusted { "trusted" } else { "untrusted" }
                                            ));
                                            let api_check = reqwest::Client::builder()
                                                .timeout(Duration::from_secs(5))
                                                .build()
                                                .ok();
                                            if let Some(client) = api_check {
                                                let health_url = format!("{base_url_for_credits}/functions/v1/models");
                                                match client.get(&health_url).send().await {
                                                    Ok(r) => checks.push(format!("[ok] Network: API reachable (HTTP {})", r.status().as_u16())),
                                                    Err(e) => checks.push(format!("[warn] Network: API unreachable ({e})")),
                                                }
                                            }
                                            app.push_system(format!("Doctor report:\n{}", checks.join("\n")));
                                        }
                                        SlashOutcome::ExportChat { format, path } => {
                                            let ts = std::time::SystemTime::now()
                                                .duration_since(std::time::UNIX_EPOCH)
                                                .map(|d| d.as_secs())
                                                .unwrap_or(0);
                                            let ext = match format {
                                                crate::tui::slash::ExportFormat::Markdown => "md",
                                                crate::tui::slash::ExportFormat::Json => "json",
                                            };
                                            let out_path = match path {
                                                Some(p) => {
                                                    let pb = PathBuf::from(&p);
                                                    if pb.is_absolute() { pb } else { workdir.join(pb) }
                                                }
                                                None => workdir.join(format!("openmi-chat-{ts}.{ext}")),
                                            };
                                            let history: Vec<openmi_core::Message> = session
                                                .as_ref()
                                                .map(|s| s.history().to_vec())
                                                .unwrap_or_default();
                                            let content_res: Result<String, String> = match format {
                                                crate::tui::slash::ExportFormat::Json => {
                                                    serde_json::to_string_pretty(&history).map_err(|e| e.to_string())
                                                }
                                                crate::tui::slash::ExportFormat::Markdown => {
                                                    let mut md = format!("# Openmi Chat Export\n\n- Model: `{}`\n- Folder: `{}`\n\n", app.model, workdir.display());
                                                    for m in &history {
                                                        let role = match m.role {
                                                            openmi_core::Role::System => "System",
                                                            openmi_core::Role::User => "User",
                                                            openmi_core::Role::Assistant => "Assistant",
                                                            openmi_core::Role::Tool => "Tool",
                                                        };
                                                        md.push_str(&format!("## {role}\n\n{}\n\n", m.content.trim()));
                                                    }
                                                    Ok(md)
                                                }
                                            };
                                            match content_res.and_then(|body| {
                                                openmi_platform::atomic_write(&out_path, body.as_bytes())
                                                    .map_err(|e| e.to_string())
                                            }) {
                                                Ok(()) => app.push_system(format!("Exported chat to {}", out_path.display())),
                                                Err(e) => app.push_error(format!("Export failed: {e}")),
                                            }
                                        }
                                        SlashOutcome::AddDir(dir_str) => {
                                            let target = {
                                                let pb = PathBuf::from(&dir_str);
                                                if pb.is_absolute() { pb } else { workdir.join(pb) }
                                            };
                                            if let Some(sess) = session.as_mut() {
                                                match sess.add_extra_dir(target) {
                                                    Ok(canon) => app.push_system(format!("Added folder to session: {}", canon.display())),
                                                    Err(err) => app.push_error(format!("`/add-dir` failed: {err}")),
                                                }
                                            } else {
                                                app.push_system("Wait for the current turn to finish before running `/add-dir`.");
                                            }
                                        }
                                        SlashOutcome::PermissionsView => {
                                            let s = crate::settings::UserSettings::load_merged_with_trust(
                                                &workdir,
                                                crate::trust::is_workspace_trusted(&workdir),
                                            );
                                            let fmt_list = |items: &[String]| {
                                                if items.is_empty() {
                                                    "  (none)".to_string()
                                                } else {
                                                    items.iter().map(|r| format!("  - {r}")).collect::<Vec<_>>().join("\n")
                                                }
                                            };
                                            app.push_system(format!(
                                                "Permission rules (use `/permissions <allow|ask|deny|remove> <rule>`):\nAllow:\n{}\nAsk:\n{}\nDeny:\n{}",
                                                fmt_list(&s.permissions.allow),
                                                fmt_list(&s.permissions.ask),
                                                fmt_list(&s.permissions.deny),
                                            ));
                                        }
                                        SlashOutcome::PermissionsEdit { action, rule } => {
                                            let mut user_cfg = crate::settings::UserSettings::load_default();
                                            match action.as_str() {
                                                "allow" => {
                                                    if !user_cfg.permissions.allow.contains(&rule) {
                                                        user_cfg.permissions.allow.push(rule.clone());
                                                    }
                                                }
                                                "ask" => {
                                                    if !user_cfg.permissions.ask.contains(&rule) {
                                                        user_cfg.permissions.ask.push(rule.clone());
                                                    }
                                                }
                                                "deny" | "block" => {
                                                    if !user_cfg.permissions.deny.contains(&rule) {
                                                        user_cfg.permissions.deny.push(rule.clone());
                                                    }
                                                }
                                                "remove" | "rm" => {
                                                    user_cfg.permissions.allow.retain(|r| r != &rule);
                                                    user_cfg.permissions.ask.retain(|r| r != &rule);
                                                    user_cfg.permissions.deny.retain(|r| r != &rule);
                                                }
                                                _ => {}
                                            }
                                            match user_cfg.save_default() {
                                                Ok(()) => {
                                                    let merged = crate::settings::UserSettings::load_merged_with_trust(
                                                        &workdir,
                                                        crate::trust::is_workspace_trusted(&workdir),
                                                    );
                                                    if let Some(sess) = session.as_mut() {
                                                        sess.set_permission_rules(merged.permissions);
                                                    }
                                                    app.push_system(format!(
                                                        "Updated permission rules ({action}: `{rule}`)."
                                                    ));
                                                }
                                                Err(err) => app.push_error(format!(
                                                    "Failed to save permissions: {err}"
                                                )),
                                            }
                                        }
                                        SlashOutcome::Quit => {
                                            app.should_quit = true;
                                        }
                                    }
                                } else if app.needs_data_consent(&app.model) {
                                    let shown = app.model_display().to_string();
                                    let id = app.model.clone();
                                    app.data_consent_modal = Some(DataConsentModalState {
                                        model: ModelInfo {
                                            id: id.clone(),
                                            label: shown.clone(),
                                            context_window: 128_000,
                                            credit_cost: 3,
                                            token_multiplier: 1.0,
                                            paid_only: app.is_model_paid_only(&id),
                                            ultra_only: app.is_model_ultra_only(&id),
                                            display_name: Some(shown),
                                            description: None,
                                            is_byok: false,
                                            provider_name: None,
                                            requires_data_consent: true,
                                            data_consent_accepted: false,
                                        },
                                        checked: false,
                                        pending_prompt: Some(input_text),
                                        error: None,
                                    });
                                } else if let Some(mut sess) = session.take() {
                                    pending_updates.apply_to(&mut sess);
                                    let attachments = crate::tui::mention::load_image_attachments(
                                        &input_text,
                                        &workdir,
                                    );
                                    let cp_id = checkpoints.lock().unwrap_or_else(|e| { eprintln!("Warning: checkpoint mutex poisoned; recovering"); e.into_inner() }).begin_run();
                                    turn_snapshots.push(TurnSnapshot {
                                        turn: turn_snapshots.len() + 1,
                                        checkpoint_id: cp_id,
                                        prompt_preview: input_text.chars().take(60).collect(),
                                        history: sess.history().to_vec(),
                                        transcript_len: app.transcript.len(),
                                    });
                                    app.push_user(input_text.clone());
                                    let cancel = CancellationToken::new();
                                    active_cancel = Some(cancel.clone());
                                    let tx = agent_tx.clone();
                                    let done_tx = turn_done_tx.clone();
                                    let api_url = api_url_override.clone();
                                    tokio::spawn(async move {
                                        if let Err(err) = run_tui_turn_with_auth_retry(
                                            &mut sess,
                                            &input_text,
                                            attachments,
                                            tx.clone(),
                                            cancel,
                                            api_url.as_deref(),
                                        )
                                        .await
                                        {
                                            if let Some((code, message)) =
                                                format_tui_turn_error(&err)
                                            {
                                                let _ = tx
                                                    .send(AgentEvent::Error { code, message })
                                                    .await;
                                            }
                                        }
                                        let _ = done_tx.send(sess).await;
                                    });
                                }
                            }
                        }
                    }
                    _ => {}
                }
            }
            Some(mut returned_sess) = turn_done_rx.recv() => {
                pending_updates.apply_to(&mut returned_sess);
                let msgs = returned_sess.history().to_vec();
                session = Some(returned_sess);
                active_cancel = None;
                // Persist session snapshot after each completed turn.
                let snap = SessionStore::make_snapshot(
                    session_id.clone(),
                    app.model.clone(),
                    workdir.clone(),
                    msgs,
                );
                let _ = session_store.save(&snap);
                // Refresh credit/pass status in background so status bar updates live.
                {
                    let base = base_url_for_credits.clone();
                    let tok = bearer_for_credits.clone();
                    let tx = credit_tx.clone();
                    tokio::spawn(async move {
                        let ep = format!("{base}/functions/v1/credits");
                        if let Ok(status) = fetch_credit_status(&ep, &tok).await {
                            let _ = tx.send(status).await;
                        }
                    });
                }
                dirty = true;
            }
            Some(agent_ev) = agent_rx.recv() => {
                app.apply_agent_event(agent_ev);
                dirty = true;
            }
            Some(models) = model_rx.recv() => {
                app.apply_model_catalog(&models);
                if prompt_model_on_start && app.model_selector.is_none() && !models.is_empty() {
                    prompt_model_on_start = false;
                    app.model_selector = Some(ModelSelectorState::new(models, &app.model));
                }
                dirty = true;
            }
            Some(status) = credit_rx.recv() => {
                app.apply_credit_status(status);
                dirty = true;
            }
            Some(pending) = approval_rx.recv() => {
                app.pending_approval = Some(pending);
                dirty = true;
            }
            Some(pending_ask) = ask_user_rx.recv() => {
                app.ask_user_modal = Some(AskUserModalState::new(pending_ask));
                dirty = true;
            }
            _ = ticker.tick() => {
                if app.is_busy() {
                    app.tick = app.tick.wrapping_add(1);
                    dirty = true;
                }
            }
        }
    }

    if let Some(cancel) = active_cancel.take() {
        cancel.cancel();
    }

    if session.is_none() {
        if let Ok(Some(returned)) =
            tokio::time::timeout(Duration::from_secs(2), turn_done_rx.recv()).await
        {
            session = Some(returned);
        }
    }
    if let Some(sess) = session.as_ref() {
        sess.fire_session_end_hooks("exit", &CancellationToken::new())
            .await;
    }

    if let Some(mgr) = mcp_manager.as_mut() {
        mgr.shutdown_all().await;
    }

    // Final session save on clean exit if any history exists.
    if let Some(sess) = session.as_ref() {
        let final_msgs = sess.history().to_vec();
        if !final_msgs.is_empty() {
            let snap = SessionStore::make_snapshot(session_id, app.model, workdir, final_msgs);
            let _ = session_store.save(&snap);
        }
    }

    Ok(())
}

fn format_credit_summary(status: &CreditStatus) -> String {
    let tier = status.plan_label();
    let plan_line = if status.is_paid {
        let until = if status.is_ultra() {
            status
                .ultra_until
                .as_deref()
                .or(status.paid_until.as_deref())
        } else {
            status.paid_until.as_deref()
        };
        match until {
            Some(u) => format!("{tier} (until {})", u.get(..10).unwrap_or(u)),
            None => tier.to_string(),
        }
    } else {
        tier.to_string()
    };
    let mut out = if status.is_paid {
        let total = status.effective_pass_quota_total();
        let remaining = status.effective_pass_quota_remaining();
        format!(
            "Plan: {plan_line} | Pass bundle: {}/{} tokens | Quota wallet: {} | Rewards: {}",
            openmi_core::format_token_count(remaining),
            openmi_core::format_token_count(total),
            openmi_core::format_token_count(status.quota_wallet),
            status.wallet_credit
        )
    } else {
        format!(
            "Plan: {plan_line} | Quota wallet: {} tokens | Rewards: {}",
            openmi_core::format_token_count(status.quota_wallet),
            status.wallet_credit
        )
    };
    if !status.is_paid {
        out.push_str(&format!(
            "\nTop up Quota (250k tokens/RM 1) or upgrade to Paid (25M–50M bundle) / Ultra (200M bundle): {}",
            status.effective_upgrade_url()
        ));
    }
    out
}

fn format_model_switch_message(app: &TuiApp, chosen: &ModelInfo) -> String {
    if chosen.is_byok {
        let prov = chosen.provider_name.as_deref().unwrap_or("BYOK");
        return format!(
            "Switched to {} (BYOK · {prov} — unmetered, no quota charged).",
            chosen.name()
        );
    }
    let can_use_ultra = app
        .credit_status
        .as_ref()
        .map(|cs| cs.can_use_ultra_models())
        .unwrap_or(false);
    let can_use_paid = app
        .credit_status
        .as_ref()
        .map(|cs| cs.can_use_paid_models())
        .unwrap_or(false);
    if chosen.ultra_only && !can_use_ultra {
        let url = app
            .credit_status
            .as_ref()
            .map(|cs| cs.effective_upgrade_url())
            .unwrap_or("https://www.openmi.space/pay");
        return format!(
            "Locked: {} requires an active Ultra pass. Upgrade: {url}",
            chosen.name(),
        );
    }
    if chosen.paid_only && !can_use_paid {
        let url = app
            .credit_status
            .as_ref()
            .map(|cs| cs.effective_upgrade_url())
            .unwrap_or("https://www.openmi.space/pay");
        return format!(
            "Locked: {} requires an active Paid or Ultra pass. Upgrade: {url}",
            chosen.name(),
        );
    }
    format!(
        "Switched to {}. Charged from your quota balance when the turn finishes.",
        chosen.name(),
    )
}

#[allow(clippy::too_many_arguments)]
async fn switch_project_folder(
    target: PathBuf,
    workdir: &mut PathBuf,
    app: &mut TuiApp,
    session: &mut Option<openmi_core::AgentSession>,
    checkpoints: &Arc<Mutex<CheckpointStore>>,
    approval_handler: &Arc<TuiApprovalHandler>,
    ask_user_handler: &Arc<TuiAskUserHandler>,
    proxy_config: &Option<ProxyConfig>,
    mcp_manager: &mut Option<openmi_core::McpManager>,
) {
    if !target.is_dir() {
        app.push_error(format!("Folder not found: {}", target.display()));
        return;
    }
    let canonical = std::fs::canonicalize(&target).unwrap_or(target);
    let mut new_session = match build_session_with_options(
        &canonical,
        &app.model,
        app.mode,
        Arc::clone(checkpoints),
        Arc::clone(approval_handler) as Arc<dyn openmi_core::ApprovalHandler>,
        proxy_config.clone(),
    ) {
        Ok(s) => s,
        Err(err) => {
            app.push_error(format!("Could not open folder: {err}"));
            return;
        }
    };
    new_session
        .set_ask_user_handler(Arc::clone(ask_user_handler) as Arc<dyn openmi_core::AskUserHandler>);

    if let Some(old_mgr) = mcp_manager.as_mut() {
        old_mgr.shutdown_all().await;
    }
    let switched_trusted = crate::trust::is_workspace_trusted(&canonical);
    let switched_risks = crate::trust::inspect_workspace_risks(&canonical);
    let mut next_mgr =
        openmi_core::load_merged_mcp_config_with_trust(None, &canonical, switched_trusted)
            .ok()
            .map(|cfg| openmi_core::McpManager::from_config(&canonical, cfg));
    if let Some(mgr) = next_mgr.as_mut() {
        mgr.start_all(new_session.tool_registry_mut()).await;
    }
    *mcp_manager = next_mgr;

    if let Some(prev) = session.as_ref() {
        let prev_history = prev.history().to_vec();
        new_session.set_history(prev_history);
    }
    *session = Some(new_session);

    *workdir = canonical.clone();
    app.skills = crate::skills::load_merged_skills(&canonical);
    app.set_cwd(canonical);
    if !switched_trusted && switched_risks.has_risks() {
        app.push_system(format!(
            "Untrusted workspace: skipped project .openmi/ config ({}). Re-open `openmi` in this folder to trust it.",
            switched_risks.describe().join("; ")
        ));
    } else if app.transcript.is_empty() {
        app.status_hint = format!("Project folder: {}", app.friendly_cwd());
    } else {
        app.push_system(format!(
            "Switched project folder to {}.",
            app.friendly_cwd()
        ));
    }
}

enum KeyAction {
    None,
    Submit(String),
    ConfirmedFullAccess,
    SelectedModel(ModelInfo),
    AcceptDataConsent(ModelInfo, Option<String>),
    SelectedEffort(ReasoningEffort),
    OpenByokProvider,
    SelectedFolder(PathBuf),
    SettingsChanged(Option<PermissionMode>),
    CycleMode(PermissionMode),
    SelectedSession(SavedSession),
}

fn handle_key_event(
    app: &mut TuiApp,
    key: KeyEvent,
    active_cancel: &mut Option<CancellationToken>,
) -> KeyAction {
    if key.code == KeyCode::Esc
        || (key.code == KeyCode::Char('c') && key.modifiers.contains(KeyModifiers::CONTROL))
    {
        let should_cancel = app.handle_interrupt();
        if should_cancel {
            if let Some(tok) = active_cancel.as_ref() {
                tok.cancel();
            }
        }
        return KeyAction::None;
    }

    app.armed_quit = false;

    // 0. Interactive `/settings` modal.
    if app.settings_modal.is_some() {
        match key.code {
            KeyCode::Up | KeyCode::Char('k') => {
                if let Some(m) = app.settings_modal.as_mut() {
                    m.move_up();
                }
            }
            KeyCode::Down | KeyCode::Char('j') => {
                if let Some(m) = app.settings_modal.as_mut() {
                    m.move_down();
                }
            }
            KeyCode::Enter | KeyCode::Char(' ') => {
                let changed_mode = app.toggle_selected_setting();
                return KeyAction::SettingsChanged(changed_mode);
            }
            _ => {}
        }
        return KeyAction::None;
    }

    // 1. Approval popup intercepts ↑/↓/Enter as well as y / a / n.
    if app.pending_approval.is_some() {
        match key.code {
            KeyCode::Up | KeyCode::Char('k') => app.approval_move_up(),
            KeyCode::Down | KeyCode::Char('j') => app.approval_move_down(),
            KeyCode::Enter => {
                let decision = app.approval_selected_decision();
                app.resolve_approval(decision);
            }
            KeyCode::Char('y') | KeyCode::Char('Y') => {
                app.resolve_approval(ApprovalDecision::Approve);
            }
            KeyCode::Char('a') | KeyCode::Char('A') => {
                app.resolve_approval(ApprovalDecision::ApproveAlways);
            }
            KeyCode::Char('n') | KeyCode::Char('N') => {
                app.resolve_approval(ApprovalDecision::Deny);
            }
            _ => {}
        }
        return KeyAction::None;
    }

    // 1.5. Interactive `ask_user` clarification modal.
    if let Some(modal) = app.ask_user_modal.as_mut() {
        match key.code {
            KeyCode::Up => modal.move_up(),
            KeyCode::Down => modal.move_down(),
            KeyCode::Enter => {
                let answer = modal.current_answer();
                if answer.is_some() {
                    app.resolve_ask_user(answer);
                }
            }
            KeyCode::Backspace if modal.editing_custom => {
                modal.custom_input.pop();
            }
            KeyCode::Char(c) if modal.editing_custom => {
                modal.custom_input.push(c);
            }
            KeyCode::Char('k') if !modal.editing_custom => modal.move_up(),
            KeyCode::Char('j') if !modal.editing_custom => modal.move_down(),
            _ => {}
        }
        return KeyAction::None;
    }

    // 2. FullAccess typed confirmation modal intercepts all input until confirmed or Esc.
    if let Some(modal) = app.full_access_modal.as_mut() {
        match key.code {
            KeyCode::Enter => {
                if modal.typed.trim() == FULL_ACCESS_CONFIRM_PHRASE {
                    app.full_access_modal = None;
                    return KeyAction::ConfirmedFullAccess;
                }
                modal.error = Some(format!(
                    "Confirmation phrase does not match `{FULL_ACCESS_CONFIRM_PHRASE}`."
                ));
            }
            KeyCode::Backspace => {
                modal.typed.pop();
                modal.error = None;
            }
            KeyCode::Char(c) => {
                modal.typed.push(c);
                modal.error = None;
            }
            _ => {}
        }
        return KeyAction::None;
    }

    // 2c. One-time data-collection consent modal intercepts Space (toggle checkbox) and Enter.
    if let Some(modal) = app.data_consent_modal.as_mut() {
        match key.code {
            KeyCode::Char(' ') => {
                modal.checked = !modal.checked;
                modal.error = None;
            }
            KeyCode::Enter => {
                if modal.checked {
                    if let Some(done) = app.data_consent_modal.take() {
                        return KeyAction::AcceptDataConsent(done.model, done.pending_prompt);
                    }
                } else {
                    modal.error = Some("Press Space to check the box before continuing.".to_string());
                }
            }
            _ => {}
        }
        return KeyAction::None;
    }

    // 3. Interactive `/model` selector modal intercepts Up/Down/j/k/Enter until selected or Esc.
    if let Some(selector) = app.model_selector.as_mut() {
        match key.code {
            KeyCode::Up | KeyCode::Char('k') => selector.move_up(),
            KeyCode::Down | KeyCode::Char('j') => selector.move_down(),
            KeyCode::Enter => {
                if selector.is_add_byok_selected() {
                    app.model_selector = None;
                    return KeyAction::OpenByokProvider;
                }
                if let Some(chosen) = selector.current().cloned() {
                    app.model_selector = None;
                    return KeyAction::SelectedModel(chosen);
                }
                app.model_selector = None;
            }
            _ => {}
        }
        return KeyAction::None;
    }

    // 3b. Interactive `/effort` selector modal intercepts Up/Down/j/k/Enter until selected or Esc.
    if let Some(selector) = app.effort_selector.as_mut() {
        match key.code {
            KeyCode::Up | KeyCode::Char('k') => selector.move_up(),
            KeyCode::Down | KeyCode::Char('j') => selector.move_down(),
            KeyCode::Enter => {
                let chosen = selector.current();
                app.effort_selector = None;
                return KeyAction::SelectedEffort(chosen);
            }
            _ => {}
        }
        return KeyAction::None;
    }

    // 4. Interactive `/folder` picker modal.
    if let Some(picker) = app.folder_picker.as_mut() {
        match key.code {
            KeyCode::Up | KeyCode::Char('k') => picker.move_up(),
            KeyCode::Down | KeyCode::Char('j') => picker.move_down(),
            KeyCode::Backspace | KeyCode::Left => picker.go_up(),
            KeyCode::Enter | KeyCode::Right => {
                if let Some(chosen) = picker.enter() {
                    app.folder_picker = None;
                    return KeyAction::SelectedFolder(chosen);
                }
            }
            KeyCode::Char(' ') => {
                let chosen = picker.select_highlighted();
                app.folder_picker = None;
                return KeyAction::SelectedFolder(chosen);
            }
            _ => {}
        }
        return KeyAction::None;
    }

    // 5. Interactive `/resume` session picker modal.
    if let Some(resume) = app.resume_picker.as_mut() {
        match key.code {
            KeyCode::Up | KeyCode::Char('k') => resume.move_up(),
            KeyCode::Down | KeyCode::Char('j') => resume.move_down(),
            KeyCode::Enter => {
                if let Some(chosen) = resume.current().cloned() {
                    app.resume_picker = None;
                    return KeyAction::SelectedSession(chosen);
                }
                app.resume_picker = None;
            }
            _ => {}
        }
        return KeyAction::None;
    }

    // 6. Shift+Tab cycles safe permission modes (Ask -> Trusted -> Read-only -> Ask).
    if key.code == KeyCode::BackTab
        || (key.code == KeyCode::Tab && key.modifiers.contains(KeyModifiers::SHIFT))
    {
        let next = app.cycle_permission_mode();
        return KeyAction::CycleMode(next);
    }

    // 7. Normal prompt input + live `/` command palette + `@path` Tab completion.
    let action = match key.code {
        KeyCode::Tab => {
            if !app.slash_suggestions.is_empty() {
                app.apply_selected_slash_completion();
            } else {
                app.apply_top_mention_completion();
            }
            KeyAction::None
        }
        KeyCode::Enter => {
            if key
                .modifiers
                .intersects(KeyModifiers::SHIFT | KeyModifiers::ALT)
            {
                app.input.insert_newline();
                KeyAction::None
            } else if !app.is_busy() {
                app.mention_suggestions.clear();
                if let Some(cmd) = app.take_selected_slash_command() {
                    KeyAction::Submit(cmd)
                } else {
                    app.input
                        .take_submission()
                        .map(KeyAction::Submit)
                        .unwrap_or(KeyAction::None)
                }
            } else {
                KeyAction::None
            }
        }
        KeyCode::Backspace => {
            app.input.backspace();
            KeyAction::None
        }
        KeyCode::Delete => {
            app.input.delete();
            KeyAction::None
        }
        KeyCode::Left => {
            app.input.move_left();
            KeyAction::None
        }
        KeyCode::Right => {
            app.input.move_right();
            KeyAction::None
        }
        KeyCode::Home => {
            app.input.move_home();
            KeyAction::None
        }
        KeyCode::End => {
            app.input.move_end();
            KeyAction::None
        }
        KeyCode::Up => {
            if key
                .modifiers
                .intersects(KeyModifiers::CONTROL | KeyModifiers::ALT)
            {
                app.scroll_up(3);
            } else if !app.slash_suggestions.is_empty() {
                app.slash_move_up();
            } else {
                app.input.history_prev();
            }
            KeyAction::None
        }
        KeyCode::Down => {
            if key
                .modifiers
                .intersects(KeyModifiers::CONTROL | KeyModifiers::ALT)
            {
                app.scroll_down(3);
            } else if !app.slash_suggestions.is_empty() {
                app.slash_move_down();
            } else {
                app.input.history_next();
            }
            KeyAction::None
        }
        KeyCode::PageUp => {
            app.scroll_up(5);
            KeyAction::None
        }
        KeyCode::PageDown => {
            app.scroll_down(5);
            KeyAction::None
        }
        KeyCode::Char(c) => {
            app.input.insert_char(c);
            KeyAction::None
        }
        _ => KeyAction::None,
    };

    app.refresh_slash_suggestions();
    app.refresh_mention_suggestions();
    action
}

/// Mutations queued while an agent turn owns the `AgentSession`, applied
/// immediately when the turn returns control to the TUI event loop.
#[derive(Debug, Default, PartialEq, Eq)]
struct PendingSessionUpdates {
    permission_mode: Option<PermissionMode>,
    model: Option<String>,
    reasoning_effort: Option<ReasoningEffort>,
}

impl PendingSessionUpdates {
    fn apply_to(&mut self, session: &mut openmi_core::AgentSession) {
        if let Some(mode) = self.permission_mode.take() {
            session.set_permission_mode(mode);
        }
        if let Some(model) = self.model.take() {
            session.set_model(model);
        }
        if let Some(effort) = self.reasoning_effort.take() {
            session.set_reasoning_effort(effort);
        }
    }
}

async fn run_tui_turn_with_auth_retry(
    sess: &mut openmi_core::AgentSession,
    prompt: &str,
    attachments: Vec<openmi_core::ImageAttachment>,
    tx: mpsc::Sender<AgentEvent>,
    cancel: CancellationToken,
    api_url: Option<&str>,
) -> Result<(), openmi_core::CoreError> {
    let mut active_token: Option<String> = None;
    if let Ok((valid, base_url)) = require_signed_in(api_url).await {
        active_token = Some(valid.access_token.clone());
        sess.set_proxy_config(Some(ProxyConfig {
            endpoint: format!("{base_url}/functions/v1/chat"),
            bearer_token: valid.access_token,
        }));
    }

    let history_before = sess.history().len();
    let res = sess
        .run_turn_with_attachments(prompt, attachments.clone(), tx.clone(), cancel.clone())
        .await;

    if matches!(res, Err(openmi_core::CoreError::Unauthorized)) {
        if let Ok((refreshed, base_url)) =
            force_refresh_signed_in(api_url, active_token.as_deref()).await
        {
            sess.set_proxy_config(Some(ProxyConfig {
                endpoint: format!("{base_url}/functions/v1/chat"),
                bearer_token: refreshed.access_token,
            }));
            if sess.history().len() == history_before + 1 {
                let mut h = sess.history().to_vec();
                h.pop();
                sess.set_history(h);
            }
            return sess
                .run_turn_with_attachments(prompt, attachments, tx, cancel)
                .await;
        }
    }

    res
}

fn format_tui_turn_error(err: &openmi_core::CoreError) -> Option<(String, String)> {
    match err {
        openmi_core::CoreError::OutOfCredits(msg) => {
            Some(("out_of_credits".to_string(), msg.clone()))
        }
        openmi_core::CoreError::Unauthorized => Some(("unauthorized".to_string(), err.to_string())),
        openmi_core::CoreError::Llm(msg) => Some(("llm_error".to_string(), msg.clone())),
        openmi_core::CoreError::Cancelled => Some(("cancelled".to_string(), err.to_string())),
        other => Some(("turn_error".to_string(), other.to_string())),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn format_tui_turn_error_strips_llm_prefix_and_formats_credits() {
        let (code, msg) =
            format_tui_turn_error(&openmi_core::CoreError::Llm("Rate limit hit.".into())).unwrap();
        assert_eq!(code, "llm_error");
        assert_eq!(msg, "Rate limit hit.");

        let (code, msg) = format_tui_turn_error(&openmi_core::CoreError::OutOfCredits(
            openmi_core::session::DEFAULT_OUT_OF_CREDITS_MSG.to_string(),
        ))
        .unwrap();
        assert_eq!(code, "out_of_credits");
        assert!(msg.contains("/upgrade"));
    }

    #[test]
    fn pending_session_updates_queues_and_clears_on_apply() {
        let mut updates = PendingSessionUpdates {
            permission_mode: Some(PermissionMode::Trusted),
            model: Some("openai/gpt-5".to_string()),
            reasoning_effort: Some(ReasoningEffort::High),
        };

        let tmp = std::env::temp_dir().join("openmi-tui-pending-updates-test");
        let _ = std::fs::create_dir_all(&tmp);
        let cp = Arc::new(Mutex::new(CheckpointStore::new()));
        let (tx, _rx) = mpsc::channel(1);
        let handler = Arc::new(TuiApprovalHandler::new(tx));
        let mut sess = build_session_with_options(
            &tmp,
            "initial-model",
            PermissionMode::Ask,
            cp,
            handler as Arc<dyn openmi_core::ApprovalHandler>,
            None,
        )
        .expect("build session");

        updates.apply_to(&mut sess);

        assert_eq!(updates, PendingSessionUpdates::default());
        assert_eq!(sess.model(), "openai/gpt-5");
        let _ = std::fs::remove_dir_all(&tmp);
    }
}
