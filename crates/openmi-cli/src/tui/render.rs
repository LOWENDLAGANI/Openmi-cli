use openmi_core::{PermissionMode, ReasoningEffort, Role, TodoStatus};
use ratatui::layout::{Alignment, Constraint, Direction, Layout, Rect};
use ratatui::style::{Color, Modifier, Style};
use ratatui::text::{Line, Span};
use ratatui::widgets::{Block, BorderType, Borders, Clear, Padding, Paragraph, Wrap};
use ratatui::Frame;

use crate::auth::store::now_unix_secs;
use crate::tui::app::{
    format_friendly_path, friendly_tool_title, AskUserModalState, DataConsentModalState,
    EffortSelectorState, FolderEntry, FolderPickerState, FullAccessModalState, ModelSelectorState,
    ResumePickerState, SettingsModalState, TranscriptKind, TuiApp,
};
use crate::tui::markdown::{render_markdown_lines, MarkdownTheme};
use crate::tui::slash::FULL_ACCESS_MODAL_WARNING;

// Openmi brand palette: Candy Pink (#FFB5D8), Lime Burst (#C6FF4D), Sky Cyan (#7DD3FC), Crisp Silver (#EEF0F5).
const ACCENT: Color = Color::Rgb(255, 181, 216); // Candy Pink (#FFB5D8)
const USER_COLOR: Color = Color::Rgb(198, 255, 77); // Lime Burst (#C6FF4D)
const SUCCESS: Color = Color::Rgb(198, 255, 77); // Lime Burst (#C6FF4D)
const INFO: Color = Color::Rgb(125, 211, 252); // Sky Cyan (#7DD3FC) (Models, tools, info highlights)
const CHROME: Color = Color::Rgb(238, 240, 245); // Crisp Silver (#EEF0F5) (Clear readable text)
const WARNING: Color = Color::Rgb(245, 194, 107); // Warm amber (Credits, permissions, notices)
const DANGER: Color = Color::Rgb(242, 139, 130); // Soft coral (Errors, removals)
const PRO_BADGE: Color = Color::Rgb(255, 181, 216); // Candy Pink (Pro models)
const MUTED: Color = Color::Rgb(176, 178, 190); // Clear silver-slate (Secondary labels, hints)
const THINKING_COLOR: Color = Color::Rgb(140, 142, 156); // Subtle slate (Non-important AI thinking)
const BORDER_SUBTLE: Color = Color::Rgb(128, 130, 144); // Crisp border / divider

/// Render the full TUI layout safely at any terminal size (including 80x24, Termux, and SSH).
pub fn draw(frame: &mut Frame<'_>, app: &TuiApp) {
    let area = frame.area();
    if area.width < 10 || area.height < 6 {
        let msg = Paragraph::new("Terminal too small (min 10x6)").style(Style::default().fg(MUTED));
        frame.render_widget(msg, area);
        return;
    }

    let header_height: u16 = if area.height >= 10 { 2 } else { 1 };
    let activity_height: u16 = if app.is_busy() { 1 } else { 0 };
    let todo_height: u16 = if app.todos.is_empty() || area.height < 14 {
        0
    } else {
        (app.todos.len() as u16 + 2).min(6)
    };
    let popup_height: u16 = if !app.slash_suggestions.is_empty() {
        (app.slash_suggestions.len() as u16 + 2).min(8)
    } else if !app.mention_suggestions.is_empty() {
        (app.mention_suggestions.len() as u16 + 2).min(6)
    } else {
        0
    };
    let input_inner_width = area.width.saturating_sub(4).max(1);
    let wrapped_input_lines = if app.input.text().is_empty() {
        1
    } else {
        wrap_input_lines(app.input.text(), app.input.cursor_byte(), input_inner_width)
            .0
            .len()
            .clamp(1, 5) as u16
    };
    let max_input_height = area
        .height
        .saturating_sub(header_height + activity_height + todo_height + popup_height + 3)
        .max(3);
    let input_height = (wrapped_input_lines + 2).min(max_input_height);

    let root = Layout::default()
        .direction(Direction::Vertical)
        .constraints([
            Constraint::Length(header_height),
            Constraint::Min(2),
            Constraint::Length(activity_height),
            Constraint::Length(todo_height),
            Constraint::Length(popup_height),
            Constraint::Length(input_height),
            Constraint::Length(1),
        ])
        .split(area);

    render_header(frame, app, root[0]);
    render_chat(frame, app, root[1]);
    if activity_height > 0 {
        render_activity_line(frame, app, root[2]);
    }
    if todo_height > 0 {
        render_todo_panel(frame, app, root[3]);
    }
    if popup_height > 0 {
        if !app.slash_suggestions.is_empty() {
            render_slash_suggestions(frame, app, root[4]);
        } else {
            render_mention_suggestions(frame, app, root[4]);
        }
    }
    render_input(frame, app, root[5]);
    render_footer(frame, app, root[6]);

    if let Some(pending) = &app.pending_approval {
        render_approval_popup(
            frame,
            app,
            &pending.request.tool_name,
            &pending.request.summary,
        );
    } else if let Some(ask_modal) = &app.ask_user_modal {
        render_ask_user_modal(frame, ask_modal);
    } else if let Some(modal) = &app.full_access_modal {
        render_full_access_modal(frame, modal);
    } else if let Some(modal) = &app.data_consent_modal {
        render_data_consent_modal(frame, modal);
    } else if let Some(selector) = &app.model_selector {
        render_model_selector_modal(frame, app, selector);
    } else if let Some(selector) = &app.effort_selector {
        render_effort_selector_modal(frame, app, selector);
    } else if let Some(picker) = &app.folder_picker {
        render_folder_picker_modal(frame, picker);
    } else if let Some(resume) = &app.resume_picker {
        render_resume_picker_modal(frame, app, resume);
    } else if let Some(settings) = &app.settings_modal {
        render_settings_modal(frame, app, settings);
    }
}

fn render_data_consent_modal(frame: &mut Frame<'_>, modal: &DataConsentModalState) {
    let area = frame.area();
    let width = area.width.saturating_sub(6).clamp(40, 74);
    let height = if modal.error.is_some() { 14 } else { 12 }.min(area.height.saturating_sub(2));
    let popup = Rect {
        x: area.x + (area.width.saturating_sub(width)) / 2,
        y: area.y + (area.height.saturating_sub(height)) / 2,
        width,
        height,
    };
    frame.render_widget(Clear, popup);

    let checkbox = if modal.checked { "[x]" } else { "[ ]" };
    let checkbox_style = if modal.checked {
        Style::default().fg(SUCCESS).add_modifier(Modifier::BOLD)
    } else {
        Style::default().fg(WARNING).add_modifier(Modifier::BOLD)
    };

    let mut lines = vec![
        Line::from(Span::styled(
            "Providers of this model MAY keep or train on your inputs. Do not enter personal data of others or sensitive data. If you object, this model is not available to you.",
            Style::default().fg(CHROME),
        )),
        Line::from(""),
        Line::from(vec![
            Span::styled(checkbox, checkbox_style),
            Span::styled(
                " I understand my prompts and code may be used by providers.",
                Style::default().fg(CHROME).add_modifier(Modifier::BOLD),
            ),
        ]),
    ];

    if let Some(err) = &modal.error {
        lines.push(Line::from(""));
        lines.push(Line::from(Span::styled(
            err.clone(),
            Style::default().fg(DANGER),
        )));
    }

    lines.push(Line::from(""));
    lines.push(Line::from(vec![
        Span::styled("Space", Style::default().fg(INFO).add_modifier(Modifier::BOLD)),
        Span::styled(" toggle checkbox · ", Style::default().fg(MUTED)),
        Span::styled("Enter", Style::default().fg(SUCCESS).add_modifier(Modifier::BOLD)),
        Span::styled(" continue · ", Style::default().fg(MUTED)),
        Span::styled("Esc", Style::default().fg(WARNING).add_modifier(Modifier::BOLD)),
        Span::styled(" cancel", Style::default().fg(MUTED)),
    ]));

    let title = format!(" Data usage notice · {} ", modal.model.name());
    let widget = Paragraph::new(lines)
        .wrap(Wrap { trim: false })
        .block(
            Block::default()
                .borders(Borders::ALL)
                .border_type(BorderType::Rounded)
                .border_style(Style::default().fg(WARNING))
                .padding(Padding::new(2, 2, 1, 1))
                .title(Span::styled(
                    title,
                    Style::default().fg(WARNING).add_modifier(Modifier::BOLD),
                )),
        );
    frame.render_widget(widget, popup);
}

fn render_ask_user_modal(frame: &mut Frame<'_>, modal: &AskUserModalState) {
    let area = frame.area();
    let width = area.width.saturating_sub(6).clamp(36, 72);
    let rows = modal.total_rows() as u16;
    let height = (rows + 8).min(area.height.saturating_sub(2)).max(9);
    let popup = Rect {
        x: area.x + area.width.saturating_sub(width) / 2,
        y: area.y + area.height.saturating_sub(height) / 2,
        width,
        height,
    };

    let mut lines: Vec<Line<'_>> = vec![
        Line::from(Span::styled(
            modal.pending.request.question.as_str(),
            Style::default()
                .fg(Color::Reset)
                .add_modifier(Modifier::BOLD),
        )),
        Line::from(""),
    ];

    for (idx, opt) in modal.pending.request.options.iter().enumerate() {
        let is_sel = idx == modal.selected;
        let prefix = if is_sel { "▸ " } else { "  " };
        let style = if is_sel {
            Style::default().fg(USER_COLOR).add_modifier(Modifier::BOLD)
        } else {
            Style::default().fg(CHROME)
        };
        lines.push(Line::from(Span::styled(format!("{prefix}{opt}"), style)));
    }

    if modal.pending.request.allow_custom {
        let is_sel = modal.is_custom_row();
        let prefix = if is_sel { "▸ " } else { "  " };
        let display = if modal.custom_input.is_empty() {
            "Other (type custom answer...)".to_string()
        } else {
            format!("Other: {}_", modal.custom_input)
        };
        let style = if is_sel {
            Style::default().fg(ACCENT).add_modifier(Modifier::BOLD)
        } else {
            Style::default().fg(MUTED)
        };
        lines.push(Line::from(Span::styled(
            format!("{prefix}{display}"),
            style,
        )));
    }

    lines.push(Line::from(""));
    lines.push(Line::from(Span::styled(
        "↑/↓ Select  ·  Enter Confirm  ·  Esc Dismiss",
        Style::default().fg(MUTED),
    )));

    let block = Block::default()
        .borders(Borders::ALL)
        .border_type(BorderType::Rounded)
        .border_style(Style::default().fg(ACCENT))
        .title(Span::styled(
            " Question from Openmi ",
            Style::default().fg(ACCENT).add_modifier(Modifier::BOLD),
        ))
        .padding(Padding::uniform(1));

    frame.render_widget(Clear, popup);
    frame.render_widget(
        Paragraph::new(lines)
            .block(block)
            .wrap(Wrap { trim: false }),
        popup,
    );
}

fn render_todo_panel(frame: &mut Frame<'_>, app: &TuiApp, area: Rect) {
    let completed = app
        .todos
        .iter()
        .filter(|t| t.status == TodoStatus::Completed)
        .count();
    let title = format!(" Tasks ({completed}/{}) ", app.todos.len());
    let block = Block::default()
        .borders(Borders::ALL)
        .border_type(BorderType::Rounded)
        .border_style(Style::default().fg(BORDER_SUBTLE))
        .title(Span::styled(
            title,
            Style::default().fg(ACCENT).add_modifier(Modifier::BOLD),
        ))
        .padding(Padding::horizontal(1));

    let max_rows = area.height.saturating_sub(2) as usize;
    let mut lines: Vec<Line<'_>> = Vec::new();
    for item in app.todos.iter().take(max_rows) {
        let (icon, style) = match item.status {
            TodoStatus::Completed => ("✓ ", Style::default().fg(SUCCESS)),
            TodoStatus::InProgress => (
                "◐ ",
                Style::default().fg(WARNING).add_modifier(Modifier::BOLD),
            ),
            TodoStatus::Pending => ("○ ", Style::default().fg(MUTED)),
        };
        let text_style = match item.status {
            TodoStatus::Completed => Style::default().fg(MUTED),
            TodoStatus::InProgress => Style::default().fg(Color::Reset),
            TodoStatus::Pending => Style::default().fg(CHROME),
        };
        lines.push(Line::from(vec![
            Span::styled(icon, style),
            Span::styled(item.content.as_str(), text_style),
        ]));
    }

    let widget = Paragraph::new(lines).block(block);
    frame.render_widget(widget, area);
}

fn render_header(frame: &mut Frame<'_>, app: &TuiApp, area: Rect) {
    let narrow = area.width < 60;

    let mut right_spans: Vec<Span<'_>> = Vec::new();
    let mut right_len: usize = 0;
    if let Some(cs) = &app.credit_status {
        let rem = cs.quota_remaining();
        let s = if narrow {
            format!(" {} tok ", openmi_core::format_token_count(rem))
        } else {
            format!(" {} tokens ", openmi_core::format_token_count(rem))
        };
        let span = Span::styled(
            s,
            Style::default()
                .fg(if rem > 0 { SUCCESS } else { DANGER })
                .add_modifier(Modifier::BOLD),
        );
        right_len += span.width();
        right_spans.push(span);
        if cs.wallet_credit > 0 {
            let prefix = if right_spans.is_empty() { " " } else { "· " };
            let s = if narrow {
                format!("{prefix}{}c ", cs.wallet_credit)
            } else {
                let label = if cs.wallet_credit == 1 {
                    "coin"
                } else {
                    "coins"
                };
                format!("{prefix}{} {label} ", cs.wallet_credit)
            };
            let span = Span::styled(s, Style::default().fg(WARNING));
            right_len += span.width();
            right_spans.push(span);
        }
    }

    let right_width = (right_len as u16).min(area.width / 2);
    let cols = Layout::default()
        .direction(Direction::Horizontal)
        .constraints([Constraint::Min(10), Constraint::Length(right_width)])
        .split(Rect {
            x: area.x,
            y: area.y,
            width: area.width,
            height: 1,
        });

    let mut left_spans = vec![
        Span::styled(
            " ✦ Openmi ",
            Style::default().fg(ACCENT).add_modifier(Modifier::BOLD),
        ),
        Span::styled("· ", Style::default().fg(MUTED)),
        Span::styled(
            app.model_display(),
            Style::default().fg(INFO).add_modifier(Modifier::BOLD),
        ),
    ];
    if app.settings.reasoning_effort != ReasoningEffort::Off {
        left_spans.push(Span::styled(
            format!(" · effort:{}", app.settings.reasoning_effort.as_str()),
            Style::default().fg(ACCENT).add_modifier(Modifier::BOLD),
        ));
    }
    if !narrow {
        left_spans.push(Span::styled(" · ", Style::default().fg(MUTED)));
        left_spans.push(Span::styled(
            app.short_cwd(),
            Style::default().fg(USER_COLOR),
        ));
    }

    // Show PLAN badge when Plan Mode is active, or permission mode when changed from default Trusted.
    if app.plan_mode {
        left_spans.push(Span::styled(
            "  PLAN",
            Style::default().fg(ACCENT).add_modifier(Modifier::BOLD),
        ));
    } else {
        match app.mode {
            PermissionMode::Trusted => {}
            PermissionMode::Ask => {
                left_spans.push(Span::styled(
                    "  Ask",
                    Style::default().fg(WARNING).add_modifier(Modifier::BOLD),
                ));
            }
            PermissionMode::ReadOnly => {
                left_spans.push(Span::styled(
                    "  Read-only",
                    Style::default().fg(INFO).add_modifier(Modifier::BOLD),
                ));
            }
            PermissionMode::FullAccess => {
                left_spans.push(Span::styled(
                    "  Full access",
                    Style::default().fg(DANGER).add_modifier(Modifier::BOLD),
                ));
            }
        }
    }

    let left = Paragraph::new(Line::from(left_spans));
    frame.render_widget(left, cols[0]);

    let right = Paragraph::new(Line::from(right_spans)).alignment(Alignment::Right);
    frame.render_widget(right, cols[1]);

    if area.height >= 2 {
        let rule = "─".repeat(area.width as usize);
        let divider = Paragraph::new(rule).style(Style::default().fg(BORDER_SUBTLE));
        frame.render_widget(
            divider,
            Rect {
                x: area.x,
                y: area.y + 1,
                width: area.width,
                height: 1,
            },
        );
    }
}

fn sanitize_display_line(line: &str) -> String {
    line.replace('\r', "").replace('\t', "  ")
}

fn render_chat(frame: &mut Frame<'_>, app: &TuiApp, area: Rect) {
    if app.transcript.is_empty() {
        app.last_max_scroll.set(Some(0));
        render_welcome(frame, app, area);
        return;
    }

    let md_theme = MarkdownTheme {
        accent: ACCENT,
        code: USER_COLOR,
        muted: MUTED,
        border: BORDER_SUBTLE,
    };

    let mut lines: Vec<Line<'_>> = Vec::new();
    for (idx_entry, entry) in app.transcript.iter().enumerate() {
        let next_is_tool = app
            .transcript
            .get(idx_entry + 1)
            .map(|e| matches!(e.kind, TranscriptKind::ToolOk | TranscriptKind::ToolErr))
            .unwrap_or(false);

        match entry.kind {
            TranscriptKind::User => {
                lines.push(Line::from(Span::styled(
                    "You",
                    Style::default().fg(USER_COLOR).add_modifier(Modifier::BOLD),
                )));
                for line_text in entry.text.lines() {
                    let clean = sanitize_display_line(line_text);
                    lines.push(Line::from(Span::raw(format!("  {clean}"))));
                }
            }
            TranscriptKind::Thinking => {
                let trimmed = entry.text.trim_matches(['\r', '\n']);
                if trimmed.trim().is_empty() {
                    continue;
                }
                lines.push(Line::from(Span::styled(
                    "Thinking",
                    Style::default()
                        .fg(THINKING_COLOR)
                        .add_modifier(Modifier::ITALIC | Modifier::BOLD),
                )));
                for line_text in trimmed.lines() {
                    let clean = sanitize_display_line(line_text);
                    lines.push(Line::from(vec![
                        Span::styled("  │ ", Style::default().fg(THINKING_COLOR)),
                        Span::styled(
                            clean,
                            Style::default()
                                .fg(THINKING_COLOR)
                                .add_modifier(Modifier::ITALIC),
                        ),
                    ]));
                }
            }
            TranscriptKind::Assistant => {
                lines.push(Line::from(Span::styled(
                    "Openmi",
                    Style::default().fg(ACCENT).add_modifier(Modifier::BOLD),
                )));
                lines.extend(render_markdown_lines(&entry.text, "  ", md_theme));
            }
            TranscriptKind::ToolOk => {
                lines.push(Line::from(vec![
                    Span::styled(
                        "  ✓ ",
                        Style::default().fg(SUCCESS).add_modifier(Modifier::BOLD),
                    ),
                    Span::styled(
                        sanitize_display_line(&entry.text),
                        Style::default().fg(INFO),
                    ),
                ]));
            }
            TranscriptKind::ToolErr => {
                lines.push(Line::from(vec![
                    Span::styled(
                        "  ✗ ",
                        Style::default().fg(DANGER).add_modifier(Modifier::BOLD),
                    ),
                    Span::styled(
                        sanitize_display_line(&entry.text),
                        Style::default().fg(DANGER).add_modifier(Modifier::BOLD),
                    ),
                ]));
            }
            TranscriptKind::System => {
                for (idx, line_text) in entry.text.lines().enumerate() {
                    let prefix = if idx == 0 { "• " } else { "  " };
                    let clean = sanitize_display_line(line_text);
                    lines.push(style_system_line(prefix, &clean));
                }
            }
            TranscriptKind::Error => {
                for (idx, line_text) in entry.text.lines().enumerate() {
                    let prefix = if idx == 0 { "! " } else { "  " };
                    let clean = sanitize_display_line(line_text);
                    lines.push(Line::from(Span::styled(
                        format!("{prefix}{clean}"),
                        Style::default().fg(DANGER).add_modifier(Modifier::BOLD),
                    )));
                }
            }
            TranscriptKind::Diff => {
                for line_text in entry.text.lines() {
                    let clean = sanitize_display_line(line_text);
                    let diff_style = if clean.starts_with('+') && !clean.starts_with("+++") {
                        Style::default().fg(SUCCESS)
                    } else if clean.starts_with('-') && !clean.starts_with("---") {
                        Style::default().fg(DANGER)
                    } else if clean.starts_with("@@") {
                        Style::default().fg(INFO).add_modifier(Modifier::BOLD)
                    } else {
                        Style::default().fg(CHROME)
                    };
                    lines.push(Line::from(Span::styled(clean, diff_style)));
                }
            }
        }
        let is_tool = matches!(entry.kind, TranscriptKind::ToolOk | TranscriptKind::ToolErr);
        if !(is_tool && next_is_tool) {
            lines.push(Line::from(""));
        }
    }

    let h_pad = if area.width < 60 { 1 } else { 2 };
    let block = Block::default().padding(Padding::new(h_pad, h_pad, 1, 0));
    let inner = block.inner(area);
    let paragraph = Paragraph::new(lines).wrap(Wrap { trim: false });
    // Measure line_count on the inner width (excluding horizontal block padding), because
    // ratatui's Paragraph::line_count(width) does not subtract horizontal block padding.
    let total_visual_lines = paragraph.line_count(inner.width);
    let max_scroll = total_visual_lines
        .saturating_sub(inner.height as usize)
        .min(u16::MAX as usize) as u16;
    app.last_max_scroll.set(Some(max_scroll));
    let scroll_y = max_scroll.saturating_sub(app.scroll_from_bottom.min(max_scroll));

    frame.render_widget(block, area);
    frame.render_widget(paragraph.scroll((scroll_y, 0)), inner);
}

/// Style a `TranscriptKind::System` line (including `/help` output) with high-contrast Openmi
/// brand colors so headings, slash commands, keybindings, and descriptions are easy to read.
fn style_system_line(prefix: &str, line_text: &str) -> Line<'static> {
    let trimmed = line_text.trim();
    if trimmed.is_empty() {
        return Line::from("");
    }

    let bullet_span = Span::styled(
        prefix.to_string(),
        Style::default().fg(ACCENT).add_modifier(Modifier::BOLD),
    );

    // Section heading (e.g. "Slash commands:", "Keybindings:", "Permission modes:")
    if !line_text.starts_with(' ') && trimmed.ends_with(':') {
        return Line::from(vec![
            bullet_span,
            Span::styled(
                line_text.to_string(),
                Style::default().fg(ACCENT).add_modifier(Modifier::BOLD),
            ),
        ]);
    }

    // Footer tip line (e.g. "More info: /help steps | /help modes | ...")
    if let Some(rest) = line_text.strip_prefix("More info:") {
        let mut spans = vec![
            bullet_span,
            Span::styled(
                "More info:".to_string(),
                Style::default().fg(WARNING).add_modifier(Modifier::BOLD),
            ),
        ];
        for (i, part) in rest.split('|').enumerate() {
            if i > 0 {
                spans.push(Span::styled(" |", Style::default().fg(MUTED)));
            }
            spans.push(Span::styled(
                part.to_string(),
                Style::default().fg(ACCENT).add_modifier(Modifier::BOLD),
            ));
        }
        return Line::from(spans);
    }

    // Indented two-column help row: "  /cmd <arg>    Description" or "  Ctrl+C    Cancel"
    if let Some(after_indent) = line_text.strip_prefix("  ") {
        if let Some(split_idx) = after_indent.find("  ") {
            let left = &after_indent[..split_idx];
            let right = &after_indent[split_idx..];
            let left_trimmed = left.trim();
            if !left_trimmed.is_empty() && !right.trim().is_empty() {
                let left_color =
                    if left_trimmed.starts_with('/') || left_trimmed.starts_with("openmi") {
                        SUCCESS
                    } else {
                        WARNING
                    };
                return Line::from(vec![
                    Span::styled(format!("{prefix}  "), Style::default().fg(MUTED)),
                    Span::styled(
                        left.to_string(),
                        Style::default().fg(left_color).add_modifier(Modifier::BOLD),
                    ),
                    Span::styled(right.to_string(), Style::default().fg(CHROME)),
                ]);
            }
        }
    }

    // Default system line: bright Chrome Silver for readability.
    Line::from(vec![
        bullet_span,
        Span::styled(line_text.to_string(), Style::default().fg(CHROME)),
    ])
}

fn render_welcome(frame: &mut Frame<'_>, app: &TuiApp, area: Rect) {
    let pink = Style::default().fg(ACCENT);
    let lime = Style::default().fg(SUCCESS).add_modifier(Modifier::BOLD);
    let eye = Style::default().fg(Color::Rgb(20, 20, 23)).bg(ACCENT);
    let chrome = Style::default().fg(CHROME);
    let muted = Style::default().fg(MUTED);

    let plan_label = match app.credit_status.as_ref() {
        Some(cs) if cs.is_ultra() => "Openmi Ultra",
        Some(cs) if cs.is_paid => "Openmi Paid",
        Some(_) => "Openmi Free",
        None => "Openmi CLI",
    };

    let version = env!("CARGO_PKG_VERSION");
    let compact = area.height < 14 || area.width < 46;

    let mut lines: Vec<Line<'_>> = Vec::new();
    if !compact {
        lines.push(Line::from(""));
    }

    // Openmi pixel mascot (Candy Pink body + Lime Burst sparks)
    lines.push(Line::from(vec![
        Span::styled("✦", lime),
        Span::raw("   "),
        Span::styled("✦", lime),
    ]));
    lines.push(Line::from(Span::styled("█████████", pink)));
    lines.push(Line::from(vec![
        Span::styled("████", pink),
        Span::styled("█", eye),
        Span::styled("███", pink),
        Span::styled("█", eye),
        Span::styled("████", pink),
    ]));
    lines.push(Line::from(Span::styled("█████████", pink)));
    lines.push(Line::from(Span::styled("█ █ █ █", pink)));

    lines.push(Line::from(""));
    lines.push(Line::from(Span::styled("Making for everyone", muted)));
    lines.push(Line::from(vec![
        Span::styled(app.model_display(), chrome.add_modifier(Modifier::BOLD)),
        Span::styled(" · ", muted),
        Span::styled(plan_label, lime),
    ]));
    lines.push(Line::from(Span::styled(app.friendly_cwd(), muted)));

    if !compact {
        lines.push(Line::from(""));
        lines.push(Line::from(vec![
            Span::styled("/plan", pink),
            Span::styled(" · ", muted),
            Span::styled("/compact", pink),
            Span::styled(" · ", muted),
            Span::styled("/model", pink),
            Span::styled(" · ", muted),
            Span::styled("/folder", pink),
            Span::styled(" · ", muted),
            Span::styled("/help", pink),
        ]));
    }

    let box_width = area.width.saturating_sub(4).clamp(28, 66).min(area.width);
    let inner_width = box_width.saturating_sub(6).max(1);
    let widget = Paragraph::new(lines)
        .alignment(Alignment::Center)
        .wrap(Wrap { trim: false });
    let content_rows = widget.line_count(inner_width) as u16;
    let box_height = (content_rows + 2)
        .min(area.height.saturating_sub(1).max(6))
        .min(area.height);
    let x = area.x + area.width.saturating_sub(box_width) / 2;
    let y = area.y + area.height.saturating_sub(box_height) / 2;
    let card_area = Rect {
        x,
        y,
        width: box_width,
        height: box_height,
    };

    let title = format!(" Openmi v{version} ");
    let block = Block::default()
        .title(Span::styled(
            title,
            Style::default().fg(ACCENT).add_modifier(Modifier::BOLD),
        ))
        .borders(Borders::ALL)
        .border_type(BorderType::Rounded)
        .border_style(Style::default().fg(ACCENT))
        .padding(Padding::new(2, 2, 0, 0));

    frame.render_widget(widget.block(block), card_area);
}

fn render_activity_line(frame: &mut Frame<'_>, app: &TuiApp, area: Rect) {
    let frames = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
    let spinner = frames[(app.tick as usize) % frames.len()];
    let label = app
        .active_activity_label()
        .unwrap_or_else(|| "Thinking...".to_string());

    let is_thinking = label.starts_with("Thinking");
    let label_style = if is_thinking {
        Style::default()
            .fg(THINKING_COLOR)
            .add_modifier(Modifier::ITALIC)
    } else {
        Style::default().fg(INFO).add_modifier(Modifier::BOLD)
    };
    let spans = vec![
        Span::styled(
            format!("  {spinner} "),
            Style::default().fg(ACCENT).add_modifier(Modifier::BOLD),
        ),
        Span::styled(label, label_style),
    ];
    let line = Line::from(spans);
    frame.render_widget(Paragraph::new(line), area);
}

fn render_slash_suggestions(frame: &mut Frame<'_>, app: &TuiApp, area: Rect) {
    let inner_rows = area.height.saturating_sub(2).max(1) as usize;
    let total = app.slash_suggestions.len();
    let start = if app.slash_selected >= inner_rows {
        (app.slash_selected + 1).saturating_sub(inner_rows)
    } else {
        0
    };
    let end = (start + inner_rows).min(total);

    let lines: Vec<Line<'_>> = (start..end)
        .map(|i| {
            let item = &app.slash_suggestions[i];
            let is_sel = i == app.slash_selected;
            let prefix = if is_sel { "▸ " } else { "  " };
            Line::from(vec![
                Span::styled(
                    format!("{prefix}{:<10}", item.command),
                    if is_sel {
                        Style::default().fg(ACCENT).add_modifier(Modifier::BOLD)
                    } else {
                        Style::default().fg(Color::Reset)
                    },
                ),
                Span::styled(
                    item.description.as_str(),
                    if is_sel {
                        Style::default().fg(Color::Reset)
                    } else {
                        Style::default().fg(MUTED)
                    },
                ),
            ])
        })
        .collect();

    let widget = Paragraph::new(lines).block(
        Block::default()
            .borders(Borders::ALL)
            .border_type(BorderType::Rounded)
            .border_style(Style::default().fg(BORDER_SUBTLE))
            .padding(Padding::horizontal(1))
            .title(Span::styled(
                " Commands (↑/↓ · Enter to run) ",
                Style::default().fg(MUTED),
            )),
    );
    frame.render_widget(widget, area);
}

fn render_mention_suggestions(frame: &mut Frame<'_>, app: &TuiApp, area: Rect) {
    let lines: Vec<Line<'_>> = app
        .mention_suggestions
        .iter()
        .enumerate()
        .map(|(i, path)| {
            if i == 0 {
                Line::from(vec![
                    Span::styled(
                        format!("▸ @{path}"),
                        Style::default().fg(ACCENT).add_modifier(Modifier::BOLD),
                    ),
                    Span::styled("  (Tab to pick)", Style::default().fg(MUTED)),
                ])
            } else {
                Line::from(Span::styled(
                    format!("  @{path}"),
                    Style::default().fg(MUTED),
                ))
            }
        })
        .collect();

    let widget = Paragraph::new(lines).block(
        Block::default()
            .borders(Borders::ALL)
            .border_type(BorderType::Rounded)
            .border_style(Style::default().fg(BORDER_SUBTLE))
            .padding(Padding::horizontal(1))
            .title(Span::styled(" Files ", Style::default().fg(MUTED))),
    );
    frame.render_widget(widget, area);
}

fn render_input(frame: &mut Frame<'_>, app: &TuiApp, area: Rect) {
    let is_empty = app.input.text().is_empty();
    let border_color = if app.is_busy() { BORDER_SUBTLE } else { ACCENT };
    let title_text = if app.is_busy() {
        " Working... "
    } else {
        " Message "
    };

    let inner_width = area.width.saturating_sub(4).max(1);
    let visible_rows = area.height.saturating_sub(2).max(1);
    let (wrapped_lines, vis_row, vis_col) =
        wrap_input_lines(app.input.text(), app.input.cursor_byte(), inner_width);
    let input_scroll_y = vis_row.saturating_sub(visible_rows.saturating_sub(1));

    let content = if is_empty && !app.is_busy() {
        Paragraph::new(Span::styled(
            "Type a message and press Enter...",
            Style::default().fg(MUTED),
        ))
    } else {
        Paragraph::new(wrapped_lines)
    };

    let image_mentions = crate::tui::mention::detect_image_mentions(app.input.text(), &app.cwd);
    let mut title_spans = vec![Span::styled(
        title_text,
        Style::default().fg(if app.is_busy() { MUTED } else { ACCENT }),
    )];
    for (idx, _path) in image_mentions.iter().enumerate() {
        title_spans.push(Span::styled(
            format!(" [Image #{}] ", idx + 1),
            Style::default().fg(USER_COLOR).add_modifier(Modifier::BOLD),
        ));
    }

    let widget = content
        .block(
            Block::default()
                .borders(Borders::ALL)
                .border_type(BorderType::Rounded)
                .border_style(Style::default().fg(border_color))
                .padding(Padding::horizontal(1))
                .title(Line::from(title_spans)),
        )
        .scroll((input_scroll_y, 0));
    frame.render_widget(widget, area);

    if app.pending_approval.is_none()
        && app.ask_user_modal.is_none()
        && app.full_access_modal.is_none()
        && app.data_consent_modal.is_none()
        && app.model_selector.is_none()
        && app.effort_selector.is_none()
        && app.folder_picker.is_none()
        && app.resume_picker.is_none()
        && app.settings_modal.is_none()
    {
        let max_x = area.x + area.width.saturating_sub(2);
        let max_y = area.y + area.height.saturating_sub(2);
        let cx = (area.x + 2 + vis_col).min(max_x);
        let cy = (area.y + 1 + vis_row.saturating_sub(input_scroll_y)).min(max_y);
        frame.set_cursor_position((cx, cy));
    }
}

/// Display width of a single character in terminal cells (using ratatui's unicode-width).
fn char_display_width(ch: char) -> usize {
    if ch.is_ascii() {
        1
    } else {
        let mut buf = [0u8; 4];
        let s: &str = ch.encode_utf8(&mut buf);
        Span::raw(s).width().max(1)
    }
}

/// Pre-wrap `text` into visual lines of width `inner_width` and compute the exact `(row, col)`
/// of `cursor_byte` in the same pass so rendered text and terminal cursor never diverge.
fn wrap_input_lines(
    text: &str,
    cursor_byte: usize,
    inner_width: u16,
) -> (Vec<Line<'static>>, u16, u16) {
    let w = inner_width.max(1) as usize;
    let clamped = cursor_byte.min(text.len());
    let mut lines: Vec<Line<'static>> = Vec::new();
    let mut current = String::new();
    let mut col: usize = 0;
    let mut cursor_pos: Option<(usize, usize)> = None;

    for (byte_idx, ch) in text.char_indices() {
        if byte_idx == clamped && cursor_pos.is_none() {
            cursor_pos = Some((lines.len(), col));
        }
        if ch == '\n' {
            lines.push(Line::from(std::mem::take(&mut current)));
            col = 0;
        } else {
            let rendered_ch = if ch == '\t' { ' ' } else { ch };
            let ch_w = char_display_width(rendered_ch);
            if col > 0 && col + ch_w > w {
                lines.push(Line::from(std::mem::take(&mut current)));
                col = 0;
            }
            current.push(rendered_ch);
            col += ch_w;
            if col >= w {
                lines.push(Line::from(std::mem::take(&mut current)));
                col = 0;
            }
        }
    }

    let (vis_row, vis_col) = cursor_pos.unwrap_or((lines.len(), col));
    lines.push(Line::from(current));
    (lines, vis_row as u16, vis_col as u16)
}

fn render_footer(frame: &mut Frame<'_>, app: &TuiApp, area: Rect) {
    let line = if app.armed_quit {
        Line::from(Span::styled(
            " Press Esc again to quit",
            Style::default().fg(WARNING).add_modifier(Modifier::BOLD),
        ))
    } else if app.scroll_from_bottom > 0 && app.last_max_scroll.get().unwrap_or(1) > 0 {
        Line::from(Span::styled(
            " ↑ Scrolled up  ·  PageDown to return",
            Style::default().fg(ACCENT),
        ))
    } else if app.is_busy() {
        Line::from(Span::styled(
            " Esc to stop  ·  Esc twice to quit",
            Style::default().fg(MUTED),
        ))
    } else if !app.status_hint.is_empty() {
        Line::from(Span::styled(
            format!(" {}", app.status_hint),
            Style::default().fg(MUTED),
        ))
    } else {
        Line::from(vec![
            Span::styled(" /", Style::default().fg(ACCENT)),
            Span::styled(" commands  ·  ", Style::default().fg(MUTED)),
            Span::styled("Shift+Tab", Style::default().fg(ACCENT)),
            Span::styled(" mode  ·  ", Style::default().fg(MUTED)),
            Span::styled("/folder", Style::default().fg(ACCENT)),
            Span::styled(" project  ·  ", Style::default().fg(MUTED)),
            Span::styled("Esc ×2", Style::default().fg(ACCENT)),
            Span::styled(" quit", Style::default().fg(MUTED)),
        ])
    };

    frame.render_widget(Paragraph::new(line), area);
}

fn render_approval_popup(frame: &mut Frame<'_>, app: &TuiApp, tool_name: &str, summary: &str) {
    let preview = app.approval_preview_diff();
    let height_pct = if preview.is_some() { 68 } else { 44 };
    let popup_area = centered_rect(78, height_pct, frame.area());
    frame.render_widget(Clear, popup_area);

    let action_title = friendly_tool_title(tool_name);
    let mut lines = vec![
        Line::from(Span::styled(
            format!("Openmi wants to: {action_title}"),
            Style::default().fg(WARNING).add_modifier(Modifier::BOLD),
        )),
        Line::from(Span::styled(
            summary.to_string(),
            Style::default().fg(MUTED),
        )),
        Line::from(""),
    ];

    if let Some(diff_txt) = preview {
        // Reserve room for border/padding (4), header (3), choices (3), and preview heading + gap (2).
        let max_diff_rows = (popup_area.height as usize).saturating_sub(12);
        if max_diff_rows > 0 {
            lines.push(Line::from(Span::styled(
                "Preview of changes:",
                Style::default().fg(MUTED),
            )));
            let all_diff_lines: Vec<&str> = diff_txt.lines().collect();
            let truncated = all_diff_lines.len() > max_diff_rows;
            let take_count = if truncated {
                max_diff_rows.saturating_sub(1)
            } else {
                all_diff_lines.len()
            };
            for dline in all_diff_lines.into_iter().take(take_count) {
                let clean = sanitize_display_line(dline);
                let style = if clean.starts_with('+') {
                    Style::default().fg(SUCCESS)
                } else if clean.starts_with('-') {
                    Style::default().fg(DANGER)
                } else {
                    Style::default().fg(MUTED)
                };
                lines.push(Line::from(Span::styled(format!("  {clean}"), style)));
            }
            if truncated {
                lines.push(Line::from(Span::styled(
                    "  … (more changes)",
                    Style::default().fg(MUTED),
                )));
            }
            lines.push(Line::from(""));
        }
    }

    let choices = [
        ("[y]", "Allow once", SUCCESS),
        ("[a]", "Always allow this session", ACCENT),
        ("[n]", "Cancel", DANGER),
    ];
    for (idx, (key_lbl, text_lbl, color)) in choices.iter().enumerate() {
        let is_sel = idx == app.approval_selected;
        let prefix = if is_sel { "▸ " } else { "  " };
        lines.push(Line::from(vec![
            Span::styled(
                format!("{prefix}{key_lbl} "),
                Style::default().fg(*color).add_modifier(Modifier::BOLD),
            ),
            Span::styled(
                *text_lbl,
                if is_sel {
                    Style::default()
                        .fg(Color::Reset)
                        .add_modifier(Modifier::BOLD)
                } else {
                    Style::default().fg(MUTED)
                },
            ),
        ]));
    }

    let modal = Paragraph::new(lines)
        .block(
            Block::default()
                .borders(Borders::ALL)
                .border_type(BorderType::Rounded)
                .border_style(Style::default().fg(WARNING))
                .padding(Padding::uniform(1))
                .title(Span::styled(
                    " Permission needed (↑/↓ · Enter · y/a/n) ",
                    Style::default().fg(WARNING).add_modifier(Modifier::BOLD),
                )),
        )
        .wrap(Wrap { trim: true });
    frame.render_widget(modal, popup_area);
}

fn render_full_access_modal(frame: &mut Frame<'_>, modal: &FullAccessModalState) {
    let popup_area = centered_rect(76, 52, frame.area());
    frame.render_widget(Clear, popup_area);

    let mut lines: Vec<Line<'_>> = FULL_ACCESS_MODAL_WARNING
        .lines()
        .map(|l| Line::from(l.to_string()))
        .collect();
    lines.push(Line::from(""));
    lines.push(Line::from(Span::styled(
        format!("> {}", modal.typed),
        Style::default().fg(WARNING).add_modifier(Modifier::BOLD),
    )));
    if let Some(err) = &modal.error {
        lines.push(Line::from(Span::styled(
            err.clone(),
            Style::default().fg(DANGER),
        )));
    }

    let widget = Paragraph::new(lines)
        .block(
            Block::default()
                .borders(Borders::ALL)
                .border_type(BorderType::Rounded)
                .border_style(Style::default().fg(DANGER))
                .padding(Padding::uniform(1))
                .title(Span::styled(
                    " Confirm Full Access ",
                    Style::default().fg(DANGER).add_modifier(Modifier::BOLD),
                )),
        )
        .wrap(Wrap { trim: true });
    frame.render_widget(widget, popup_area);
}

fn render_effort_selector_modal(
    frame: &mut Frame<'_>,
    app: &TuiApp,
    selector: &EffortSelectorState,
) {
    let area = frame.area();
    let width = if area.width < 60 {
        area.width.saturating_sub(2).max(20)
    } else {
        area.width.saturating_sub(8).clamp(58, 72)
    }
    .min(area.width);
    let inner_width = width.saturating_sub(6).max(1);

    let mut lines: Vec<Line<'_>> = Vec::new();
    lines.push(Line::from(Span::styled(
        "Choose AI reasoning effort (saved across sessions):",
        Style::default().fg(MUTED),
    )));
    lines.push(Line::from(""));

    for (idx, effort) in ReasoningEffort::ALL.iter().copied().enumerate() {
        let is_sel = idx == selector.selected;
        let is_current = effort == app.settings.reasoning_effort;
        let prefix = if is_sel { "▸ " } else { "  " };
        let mut spans = vec![Span::styled(
            format!("{prefix}{}", effort.label()),
            if is_sel {
                Style::default().fg(ACCENT).add_modifier(Modifier::BOLD)
            } else {
                Style::default().fg(Color::Reset)
            },
        )];
        if is_current {
            spans.push(Span::styled(
                "  (current)",
                Style::default().fg(SUCCESS).add_modifier(Modifier::BOLD),
            ));
        }
        lines.push(Line::from(spans));
        lines.push(Line::from(Span::styled(
            format!("    {}", effort.description()),
            Style::default().fg(MUTED),
        )));
    }

    lines.push(Line::from(""));
    lines.push(Line::from(Span::styled(
        "Up/Down or j/k to move  ·  Enter to select  ·  Esc to cancel",
        Style::default().fg(MUTED),
    )));

    let content = Paragraph::new(lines).wrap(Wrap { trim: false });
    let content_rows = content.line_count(inner_width) as u16;
    let height = (content_rows + 4)
        .min(area.height.saturating_sub(2).max(8))
        .min(area.height);
    let popup_area = Rect {
        x: area.x + area.width.saturating_sub(width) / 2,
        y: area.y + area.height.saturating_sub(height) / 2,
        width,
        height,
    };
    frame.render_widget(Clear, popup_area);

    let modal = content.block(
        Block::default()
            .borders(Borders::ALL)
            .border_type(BorderType::Rounded)
            .border_style(Style::default().fg(ACCENT))
            .padding(Padding::new(2, 2, 1, 1))
            .title(Span::styled(
                " Reasoning Effort ",
                Style::default().fg(ACCENT).add_modifier(Modifier::BOLD),
            )),
    );

    frame.render_widget(modal, popup_area);
}

fn render_model_selector_modal(frame: &mut Frame<'_>, app: &TuiApp, selector: &ModelSelectorState) {
    let area = frame.area();
    let popup_area = if area.height < 26 {
        centered_rect(86, 86, area)
    } else {
        centered_rect(78, 66, area)
    };
    frame.render_widget(Clear, popup_area);

    let is_ultra_user = app
        .credit_status
        .as_ref()
        .map(|cs| cs.can_use_ultra_models())
        .unwrap_or(false);
    let is_paid_user = app
        .credit_status
        .as_ref()
        .map(|cs| cs.can_use_paid_models())
        .unwrap_or(false);

    let inner_width = popup_area.width.saturating_sub(4).max(1);
    let inner_height = popup_area.height.saturating_sub(4) as usize;
    let header_line = Line::from(Span::styled(
        "Pick an AI model (cost is charged per turn from your quota balance):",
        Style::default().fg(MUTED),
    ));
    let header_rows = Paragraph::new(header_line.clone())
        .wrap(Wrap { trim: true })
        .line_count(inner_width);

    let mut lines: Vec<Line<'_>> = vec![header_line, Line::from("")];

    if selector.models.is_empty() {
        lines.push(Line::from("No models available."));
    } else {
        // Reserve rows for header + blank, selected description (1), scroll hint (1),
        // divider + BYOK row (2), blank + footer (2).
        let reserved = header_rows + 1 + 1 + 1 + 2 + 2;
        let max_visible = inner_height.saturating_sub(reserved).max(2);
        let total = selector.models.len();
        let focus = selector.selected.min(total.saturating_sub(1));
        let start = if focus >= max_visible {
            (focus + 1).saturating_sub(max_visible)
        } else {
            0
        };
        let end = (start + max_visible).min(total);

        for idx in start..end {
            let m = &selector.models[idx];
            let is_sel = idx == selector.selected;
            let prefix = if is_sel { "▸ " } else { "  " };
            let mut spans = vec![Span::styled(
                format!("{prefix}{}", m.name()),
                if is_sel {
                    Style::default().fg(ACCENT).add_modifier(Modifier::BOLD)
                } else {
                    Style::default().fg(Color::Reset)
                },
            )];
            if m.is_byok {
                let prov = m.provider_name.as_deref().unwrap_or("Custom");
                spans.push(Span::styled(
                    format!("  ·  unmetered ({prov})"),
                    Style::default().fg(MUTED),
                ));
                spans.push(Span::styled(
                    "  [BYOK]",
                    Style::default().fg(SUCCESS).add_modifier(Modifier::BOLD),
                ));
            } else {
                let meter_label = if m.token_multiplier == 1.0 {
                    "x1 tokens".to_string()
                } else {
                    format!("x{:.1} tokens", m.token_multiplier)
                };
                spans.push(Span::styled(
                    format!("  ·  {meter_label}"),
                    Style::default().fg(MUTED),
                ));
                if m.ultra_only {
                    let (badge, badge_color) = if is_ultra_user {
                        ("  [Ultra]", ACCENT)
                    } else {
                        ("  [Ultra · Locked]", WARNING)
                    };
                    spans.push(Span::styled(
                        badge,
                        Style::default()
                            .fg(badge_color)
                            .add_modifier(Modifier::BOLD),
                    ));
                } else if m.paid_only {
                    let (badge, badge_color) = if is_paid_user {
                        ("  [Pro]", PRO_BADGE)
                    } else {
                        ("  [Pro · Locked]", WARNING)
                    };
                    spans.push(Span::styled(
                        badge,
                        Style::default()
                            .fg(badge_color)
                            .add_modifier(Modifier::BOLD),
                    ));
                }
            }
            lines.push(Line::from(spans));
            if is_sel {
                if let Some(desc) = m.description.as_deref().filter(|d| !d.trim().is_empty()) {
                    lines.push(Line::from(Span::styled(
                        format!("    {}", desc.trim()),
                        Style::default().fg(MUTED),
                    )));
                }
            }
        }
        if total > max_visible {
            lines.push(Line::from(Span::styled(
                format!("  ({}/{} models — use ↑/↓ to scroll)", focus + 1, total),
                Style::default().fg(MUTED),
            )));
        }
    }

    let div_len = (inner_width as usize).saturating_sub(4).clamp(10, 40);
    lines.push(Line::from(Span::styled(
        format!("  {}", "─".repeat(div_len)),
        Style::default().fg(BORDER_SUBTLE),
    )));
    let add_sel = selector.is_add_byok_selected();
    let add_prefix = if add_sel { "▸ " } else { "  " };
    lines.push(Line::from(vec![
        Span::styled(
            format!("{add_prefix}+ Add your own API key"),
            if add_sel {
                Style::default().fg(USER_COLOR).add_modifier(Modifier::BOLD)
            } else {
                Style::default().fg(ACCENT)
            },
        ),
        Span::styled(
            "  ·  opens /provider in browser",
            Style::default().fg(MUTED),
        ),
    ]));

    lines.push(Line::from(""));
    lines.push(Line::from(vec![
        Span::styled("↑/↓", Style::default().fg(ACCENT)),
        Span::styled(" Move  ·  ", Style::default().fg(MUTED)),
        Span::styled("Enter", Style::default().fg(ACCENT)),
        Span::styled(" Select  ·  ", Style::default().fg(MUTED)),
        Span::styled("Esc", Style::default().fg(ACCENT)),
        Span::styled(" Close", Style::default().fg(MUTED)),
    ]));

    let widget = Paragraph::new(lines)
        .block(
            Block::default()
                .borders(Borders::ALL)
                .border_type(BorderType::Rounded)
                .border_style(Style::default().fg(ACCENT))
                .padding(Padding::uniform(1))
                .title(Span::styled(
                    " Choose AI Model ",
                    Style::default().fg(ACCENT).add_modifier(Modifier::BOLD),
                )),
        )
        .wrap(Wrap { trim: true });
    frame.render_widget(widget, popup_area);
}

fn render_folder_picker_modal(frame: &mut Frame<'_>, picker: &FolderPickerState) {
    let popup_area = centered_rect(80, 66, frame.area());
    frame.render_widget(Clear, popup_area);

    let mut lines: Vec<Line<'_>> = Vec::new();
    lines.push(Line::from(vec![
        Span::styled("Current: ", Style::default().fg(MUTED)),
        Span::styled(
            format_friendly_path(&picker.current_dir),
            Style::default().fg(USER_COLOR).add_modifier(Modifier::BOLD),
        ),
    ]));
    lines.push(Line::from(""));

    if let Some(err) = &picker.error {
        lines.push(Line::from(Span::styled(
            err.clone(),
            Style::default().fg(DANGER),
        )));
    }

    // Keep the highlighted entry visible even in folders with many subfolders.
    let inner_rows = popup_area.height.saturating_sub(8) as usize;
    let max_visible = inner_rows.max(3);
    let total = picker.entries.len();
    let start = if picker.selected >= max_visible {
        (picker.selected + 1).saturating_sub(max_visible)
    } else {
        0
    };
    let end = (start + max_visible).min(total);

    for idx in start..end {
        let is_sel = idx == picker.selected;
        let prefix = if is_sel { "▸ " } else { "  " };
        let line = match &picker.entries[idx] {
            FolderEntry::UseCurrent => Line::from(Span::styled(
                format!("{prefix}✓ Use this folder"),
                if is_sel {
                    Style::default().fg(SUCCESS).add_modifier(Modifier::BOLD)
                } else {
                    Style::default().fg(SUCCESS)
                },
            )),
            FolderEntry::Parent(_) => Line::from(Span::styled(
                format!("{prefix}↩ ..  (go up a folder)"),
                if is_sel {
                    Style::default().fg(ACCENT).add_modifier(Modifier::BOLD)
                } else {
                    Style::default().fg(MUTED)
                },
            )),
            FolderEntry::Child { name, .. } => Line::from(Span::styled(
                format!("{prefix}{name}/"),
                if is_sel {
                    Style::default().fg(ACCENT).add_modifier(Modifier::BOLD)
                } else {
                    Style::default().fg(Color::Reset)
                },
            )),
        };
        lines.push(line);
    }

    if total > max_visible {
        lines.push(Line::from(Span::styled(
            format!(
                "  ({} folders — use ↑/↓ to scroll)",
                total.saturating_sub(2)
            ),
            Style::default().fg(MUTED),
        )));
    }

    lines.push(Line::from(""));
    lines.push(Line::from(vec![
        Span::styled("↑/↓", Style::default().fg(ACCENT)),
        Span::styled(" Move  ·  ", Style::default().fg(MUTED)),
        Span::styled("Enter", Style::default().fg(ACCENT)),
        Span::styled(" Open/Use  ·  ", Style::default().fg(MUTED)),
        Span::styled("Space", Style::default().fg(ACCENT)),
        Span::styled(" Pick  ·  ", Style::default().fg(MUTED)),
        Span::styled("Backspace", Style::default().fg(ACCENT)),
        Span::styled(" Up  ·  ", Style::default().fg(MUTED)),
        Span::styled("Esc", Style::default().fg(ACCENT)),
        Span::styled(" Close", Style::default().fg(MUTED)),
    ]));

    let widget = Paragraph::new(lines)
        .block(
            Block::default()
                .borders(Borders::ALL)
                .border_type(BorderType::Rounded)
                .border_style(Style::default().fg(ACCENT))
                .padding(Padding::uniform(1))
                .title(Span::styled(
                    " Choose Project Folder ",
                    Style::default().fg(ACCENT).add_modifier(Modifier::BOLD),
                )),
        )
        .wrap(Wrap { trim: true });
    frame.render_widget(widget, popup_area);
}

fn render_resume_picker_modal(frame: &mut Frame<'_>, app: &TuiApp, picker: &ResumePickerState) {
    let popup_area = centered_rect(82, 62, frame.area());
    frame.render_widget(Clear, popup_area);

    let now = now_unix_secs();
    let mut lines: Vec<Line<'_>> = Vec::new();
    lines.push(Line::from(Span::styled(
        "Pick a previous conversation to continue:",
        Style::default().fg(MUTED),
    )));
    lines.push(Line::from(""));

    if picker.sessions.is_empty() {
        lines.push(Line::from(Span::styled(
            "No saved chats yet. Your chats are saved automatically as you talk.",
            Style::default().fg(MUTED),
        )));
    } else {
        let max_visible = (popup_area.height.saturating_sub(8) / 2).max(2) as usize;
        let total = picker.sessions.len();
        let start = if picker.selected >= max_visible {
            (picker.selected + 1).saturating_sub(max_visible)
        } else {
            0
        };
        let end = (start + max_visible).min(total);

        for idx in start..end {
            let sess = &picker.sessions[idx];
            let is_sel = idx == picker.selected;
            let prefix = if is_sel { "▸ " } else { "  " };
            let preview_raw = sess
                .messages
                .iter()
                .find(|m| m.role == Role::User)
                .map(|m| m.content.lines().next().unwrap_or("").trim())
                .filter(|s| !s.is_empty())
                .unwrap_or("(empty chat)");
            let preview: String = preview_raw.chars().take(52).collect();
            let ellipsis = if preview_raw.chars().count() > 52 {
                "…"
            } else {
                ""
            };
            let age = format_relative_age(now, sess.updated_at);
            let folder_note = if sess.cwd == app.cwd {
                "this folder".to_string()
            } else {
                format_friendly_path(&sess.cwd)
            };

            lines.push(Line::from(vec![Span::styled(
                format!("{prefix}{preview}{ellipsis}"),
                if is_sel {
                    Style::default().fg(ACCENT).add_modifier(Modifier::BOLD)
                } else {
                    Style::default().fg(Color::Reset)
                },
            )]));
            lines.push(Line::from(Span::styled(
                format!(
                    "    {age}  ·  {} msgs  ·  {folder_note}",
                    sess.messages.len()
                ),
                Style::default().fg(MUTED),
            )));
        }
    }

    lines.push(Line::from(""));
    lines.push(Line::from(vec![
        Span::styled("↑/↓", Style::default().fg(ACCENT)),
        Span::styled(" Move  ·  ", Style::default().fg(MUTED)),
        Span::styled("Enter", Style::default().fg(ACCENT)),
        Span::styled(" Resume  ·  ", Style::default().fg(MUTED)),
        Span::styled("Esc", Style::default().fg(ACCENT)),
        Span::styled(" Close", Style::default().fg(MUTED)),
    ]));

    let widget = Paragraph::new(lines)
        .block(
            Block::default()
                .borders(Borders::ALL)
                .border_type(BorderType::Rounded)
                .border_style(Style::default().fg(ACCENT))
                .padding(Padding::uniform(1))
                .title(Span::styled(
                    " Resume a Previous Chat ",
                    Style::default().fg(ACCENT).add_modifier(Modifier::BOLD),
                )),
        )
        .wrap(Wrap { trim: true });
    frame.render_widget(widget, popup_area);
}

fn format_relative_age(now: u64, then: u64) -> String {
    let diff = now.saturating_sub(then);
    if diff < 60 {
        "just now".to_string()
    } else if diff < 3600 {
        format!("{}m ago", diff / 60)
    } else if diff < 86_400 {
        format!("{}h ago", diff / 3600)
    } else {
        format!("{}d ago", diff / 86_400)
    }
}

fn render_settings_modal(frame: &mut Frame<'_>, app: &TuiApp, modal: &SettingsModalState) {
    let popup_area = centered_rect(78, 54, frame.area());
    frame.render_widget(Clear, popup_area);

    let items = [
        (
            "Auto-approve edits & commands",
            app.settings.auto_approve && !app.settings.read_only,
            "Run file edits and commands automatically without asking",
        ),
        (
            "Read-only mode",
            app.settings.read_only,
            "Only read files; block all file edits and shell commands",
        ),
        (
            "Show tool activity in chat",
            app.settings.show_tool_activity,
            "Show short inline lines like '✓ Read main.rs' in the chat",
        ),
    ];

    let mut lines: Vec<Line<'_>> = vec![
        Line::from(Span::styled(
            "Preferences are saved automatically:",
            Style::default().fg(MUTED),
        )),
        Line::from(""),
    ];

    let inner_width = popup_area.width.saturating_sub(4) as usize;
    let label_width = inner_width.saturating_sub(10).clamp(18, 34);
    for (idx, (label, enabled, desc)) in items.iter().enumerate() {
        let is_sel = idx == modal.selected;
        let prefix = if is_sel { "▸ " } else { "  " };
        let (badge, badge_color) = if *enabled {
            ("[ ON ]", SUCCESS)
        } else {
            ("[ OFF ]", MUTED)
        };
        let label_text = if label.chars().count() > label_width {
            format!(
                "{}…",
                label
                    .chars()
                    .take(label_width.saturating_sub(1))
                    .collect::<String>()
            )
        } else {
            format!("{label:<label_width$}")
        };
        lines.push(Line::from(vec![
            Span::styled(
                format!("{prefix}{label_text} "),
                if is_sel {
                    Style::default().fg(ACCENT).add_modifier(Modifier::BOLD)
                } else {
                    Style::default().fg(Color::Reset)
                },
            ),
            Span::styled(
                badge,
                Style::default()
                    .fg(badge_color)
                    .add_modifier(Modifier::BOLD),
            ),
        ]));
        if is_sel {
            lines.push(Line::from(Span::styled(
                format!("    {desc}"),
                Style::default().fg(MUTED),
            )));
        }
    }

    lines.push(Line::from(""));
    lines.push(Line::from(vec![
        Span::styled("↑/↓", Style::default().fg(ACCENT)),
        Span::styled(" Move  ·  ", Style::default().fg(MUTED)),
        Span::styled("Enter / Space", Style::default().fg(ACCENT)),
        Span::styled(" Toggle  ·  ", Style::default().fg(MUTED)),
        Span::styled("Esc", Style::default().fg(ACCENT)),
        Span::styled(" Close", Style::default().fg(MUTED)),
    ]));

    let widget = Paragraph::new(lines)
        .block(
            Block::default()
                .borders(Borders::ALL)
                .border_type(BorderType::Rounded)
                .border_style(Style::default().fg(ACCENT))
                .padding(Padding::uniform(1))
                .title(Span::styled(
                    " Settings ",
                    Style::default().fg(ACCENT).add_modifier(Modifier::BOLD),
                )),
        )
        .wrap(Wrap { trim: true });
    frame.render_widget(widget, popup_area);
}

pub fn centered_rect(percent_x: u16, percent_y: u16, r: Rect) -> Rect {
    let px = if r.width < 60 {
        percent_x.clamp(94, 100)
    } else {
        percent_x.min(100)
    };
    let py = if r.height < 20 {
        percent_y.clamp(88, 100)
    } else {
        percent_y.min(100)
    };

    let vertical = Layout::default()
        .direction(Direction::Vertical)
        .constraints([
            Constraint::Percentage((100 - py) / 2),
            Constraint::Percentage(py),
            Constraint::Percentage((100 - py) / 2),
        ])
        .split(r);

    Layout::default()
        .direction(Direction::Horizontal)
        .constraints([
            Constraint::Percentage((100 - px) / 2),
            Constraint::Percentage(px),
            Constraint::Percentage((100 - px) / 2),
        ])
        .split(vertical[1])[1]
}

#[cfg(test)]
mod tests {
    use super::*;
    use openmi_core::{ApprovalRequest, ControlState, ModelInfo, PermissionMode};
    use ratatui::backend::TestBackend;
    use ratatui::Terminal;
    use std::path::PathBuf;
    use tokio::sync::oneshot;

    use crate::tui::approval::PendingApproval;

    #[test]
    fn renders_cleanly_at_80x24_and_120x40_with_modals_and_mentions() {
        let mut app = TuiApp::new(
            "openmi-default".into(),
            PermissionMode::Ask,
            PathBuf::from("."),
        );

        // Render empty welcome state first.
        for (w, h) in [(80, 24), (120, 40), (40, 12)] {
            let backend = TestBackend::new(w, h);
            let mut terminal = Terminal::new(backend).unwrap();
            terminal.draw(|f| draw(f, &app)).unwrap();
        }

        // Render active conversation + busy spinner + mentions + approval popup.
        app.push_user("hello");
        app.push_diff("--- a/foo.rs\n+++ b/foo.rs\n@@ -1 +1 @@\n-old\n+new\n");
        app.control_state = ControlState::Running;
        app.mention_suggestions = vec!["src/main.rs".into()];
        let (tx, _rx) = oneshot::channel();
        app.pending_approval = Some(PendingApproval {
            request: ApprovalRequest {
                call_id: "c1".into(),
                tool_name: "write_file".into(),
                summary: "write_file hello.txt".into(),
            },
            responder: tx,
        });

        for (w, h) in [(80, 24), (120, 40), (40, 12)] {
            let backend = TestBackend::new(w, h);
            let mut terminal = Terminal::new(backend).unwrap();
            terminal.draw(|f| draw(f, &app)).unwrap();
        }

        app.pending_approval = None;
        app.full_access_modal = Some(FullAccessModalState {
            typed: "I UNDERSTAND".into(),
            error: Some("Type exact phrase".into()),
        });
        let backend = TestBackend::new(80, 24);
        let mut terminal = Terminal::new(backend).unwrap();
        terminal.draw(|f| draw(f, &app)).unwrap();

        app.full_access_modal = None;
        app.model_selector = Some(ModelSelectorState::new(
            vec![
                ModelInfo {
                    id: "openmi-default".into(),
                    label: "Openmi Default".into(),
                    context_window: 128_000,
                    credit_cost: 3,
                    token_multiplier: 1.0,
                    paid_only: false,
                    ultra_only: false,
                    display_name: Some("Openmi".into()),
                    description: Some("Balanced everyday model".into()),
                    is_byok: false,
                    provider_name: None,
                    requires_data_consent: false,
                    data_consent_accepted: false,
                },
                ModelInfo {
                    id: "anthropic/claude-3.5-sonnet".into(),
                    label: "Claude 3.5 Sonnet".into(),
                    context_window: 200_000,
                    credit_cost: 3,
                    token_multiplier: 10.0,
                    paid_only: true,
                    ultra_only: false,
                    display_name: None,
                    description: None,
                    is_byok: false,
                    provider_name: None,
                    requires_data_consent: false,
                    data_consent_accepted: false,
                },
                ModelInfo {
                    id: "byok:11111111-1111-1111-1111-111111111111:gpt-4o".into(),
                    label: "GPT-4o".into(),
                    context_window: 128_000,
                    credit_cost: 0,
                    token_multiplier: 0.0,
                    paid_only: false,
                    ultra_only: false,
                    display_name: Some("My GPT-4o".into()),
                    description: Some("BYOK · OpenAI (gpt-4o)".into()),
                    is_byok: true,
                    provider_name: Some("OpenAI".into()),
                    requires_data_consent: false,
                    data_consent_accepted: false,
                },
            ],
            "openmi-default",
        ));
        let backend = TestBackend::new(80, 24);
        let mut terminal = Terminal::new(backend).unwrap();
        terminal.draw(|f| draw(f, &app)).unwrap();

        app.model_selector = None;
        app.folder_picker = Some(FolderPickerState::new(PathBuf::from(".")));
        let backend = TestBackend::new(80, 24);
        let mut terminal = Terminal::new(backend).unwrap();
        terminal.draw(|f| draw(f, &app)).unwrap();

        app.folder_picker = None;
        app.settings_modal = Some(SettingsModalState::default());
        let backend = TestBackend::new(80, 24);
        let mut terminal = Terminal::new(backend).unwrap();
        terminal.draw(|f| draw(f, &app)).unwrap();
    }

    #[test]
    fn long_wrapped_output_and_prompt_stay_visible_on_narrow_screen() {
        let mut app = TuiApp::new(
            "openmi-default".into(),
            PermissionMode::Trusted,
            PathBuf::from("."),
        );
        // Long multi-paragraph assistant reply that wraps heavily at 42 cols.
        let mut long_reply = String::new();
        for i in 1..=15 {
            long_reply.push_str(&format!(
                "Paragraph {i}: This is a very long sentence designed to wrap across multiple lines on a phone screen.\n\n"
            ));
        }
        long_reply.push_str("FINAL_VISIBLE_MARKER");
        app.transcript.push(crate::tui::app::TranscriptEntry {
            kind: TranscriptKind::Assistant,
            text: long_reply,
        });

        // Long single-line prompt that wraps across > 5 rows at 42 cols.
        let long_prompt = format!("{}TAIL_PROMPT_OK", "word ".repeat(60));
        for ch in long_prompt.chars() {
            app.input.insert_char(ch);
        }

        let backend = TestBackend::new(42, 18);
        let mut terminal = Terminal::new(backend).unwrap();
        terminal.draw(|f| draw(f, &app)).unwrap();

        let rendered: String = terminal
            .backend()
            .buffer()
            .content()
            .iter()
            .map(|c| c.symbol())
            .collect();
        let rendered_no_borders: String = terminal
            .backend()
            .buffer()
            .content()
            .chunks(42)
            .map(|row| {
                row.iter()
                    .map(|c| c.symbol())
                    .collect::<String>()
                    .trim_matches(|ch| ch == '│' || ch == ' ')
                    .to_string()
            })
            .collect();
        assert!(
            rendered.contains("FINAL_VISIBLE_MARKER"),
            "Expected bottom of long wrapped output to be visible, got:\n{rendered}"
        );
        assert!(
            rendered_no_borders.contains("TAIL_PROMPT_OK"),
            "Expected tail of long wrapped prompt to be visible, got:\n{rendered}"
        );
    }

    #[test]
    fn rich_markdown_and_new_prompt_stay_visible_at_bottom() {
        let mut app = TuiApp::new(
            "openmi-default".into(),
            PermissionMode::Trusted,
            PathBuf::from("."),
        );
        let reply = "\
| Check | Details |
| --- | --- |
| functions | `models` returns a catalog; `credits` still correctly rejects unauthenticated calls (401) |
| cache | Upstash Redis `PING -> PONG` |
| email | Resend key valid + domain verification status |
| ai | AI provider `/models` reachable, key valid, and `llm_default_model` actually exists in the provider's list; live chat config sanity (AI not paused, catalog non-empty) |

`admin-panel/public/index.html` / `app.js` / `styles.css` - a \"Run All Checks\" panel with grouped rows, per-check ✓/⚠/✗/skip badges, latency in ms, and actionable hint text under each failure.

### Two design points worth noting

1. **Unsaved-credential testing.** An optional collapsible block lets you paste an LLM base URL/key, Redis URL/token, or Resend key to validate values *before* saving them. Nothing is persisted.

2. **Optional live email.** Entering a recipient sends one real Resend email, which is the only way to confirm the from-domain is verified rather than merely that the key parses.

### Verification

- Ran all unit tests and verified diagnostics endpoint.
- END_OF_ASSISTANT_REPLY";

        app.transcript.push(crate::tui::app::TranscriptEntry {
            kind: TranscriptKind::Assistant,
            text: reply.to_string(),
        });
        app.push_user("NEW_USER_PROMPT_VISIBLE".to_string());

        let backend = TestBackend::new(42, 24);
        let mut terminal = Terminal::new(backend).unwrap();
        terminal.draw(|f| draw(f, &app)).unwrap();

        let rendered: String = terminal
            .backend()
            .buffer()
            .content()
            .iter()
            .map(|c| c.symbol())
            .collect();
        assert!(
            rendered.contains("END_OF_ASSISTANT_REPLY"),
            "Expected end of assistant reply to be visible, got:\n{rendered}"
        );
        assert!(
            rendered.contains("NEW_USER_PROMPT_VISIBLE"),
            "Expected newly sent user prompt to be visible, got:\n{rendered}"
        );
    }

    #[test]
    fn long_thinking_and_final_reply_never_buried_on_mobile_or_desktop() {
        let mut app = TuiApp::new(
            "openmi-default".into(),
            PermissionMode::Trusted,
            PathBuf::from("."),
        );

        // Simulate a long multi-turn conversation with heavy wrapped thinking blocks
        // whose line counts differ between full area.width and inner block width.
        for turn in 1..=8 {
            app.push_user(format!("Turn {turn}: please inspect this long file path"));
            app.transcript.push(crate::tui::app::TranscriptEntry {
                kind: TranscriptKind::Thinking,
                text: format!(
                    "\nThe user asked to inspect turn {turn}. I should carefully verify the boot sector, NTFS structures, and file metadata before answering clearly without running extra commands.\n\nLet me double check the exact wording so the response stays concise and accurate.\n\n"
                ),
            });
            app.transcript.push(crate::tui::app::TranscriptEntry {
                kind: TranscriptKind::ToolOk,
                text: format!("Ran ls -la && file sample_{turn}.bin"),
            });
            app.transcript.push(crate::tui::app::TranscriptEntry {
                kind: TranscriptKind::Assistant,
                text: format!("Completed turn {turn} analysis successfully."),
            });
        }
        app.push_user("stop reading it");
        app.transcript.push(crate::tui::app::TranscriptEntry {
            kind: TranscriptKind::Thinking,
            text: "\nThe user asked to stop reading the file. Just confirm done.\n\n".into(),
        });
        app.transcript.push(crate::tui::app::TranscriptEntry {
            kind: TranscriptKind::Assistant,
            text: "FINAL_REPLY_MUST_NOT_BE_BURIED".into(),
        });

        for (w, h) in [(42, 24), (80, 24)] {
            let backend = TestBackend::new(w, h);
            let mut terminal = Terminal::new(backend).unwrap();
            terminal.draw(|f| draw(f, &app)).unwrap();

            let rendered: String = terminal
                .backend()
                .buffer()
                .content()
                .iter()
                .map(|c| c.symbol())
                .collect();
            assert!(
                rendered.contains("FINAL_REPLY_MUST_NOT_BE_BURIED"),
                "Final assistant reply was buried at {w}x{h}:\n{rendered}"
            );
        }
    }

    #[test]
    fn scroll_up_clamps_to_max_scroll_and_avoids_phantom_indicator() {
        let mut app = TuiApp::new(
            "openmi-default".into(),
            PermissionMode::Trusted,
            PathBuf::from("."),
        );
        app.push_user("short message");

        let backend = TestBackend::new(80, 24);
        let mut terminal = Terminal::new(backend).unwrap();
        terminal.draw(|f| draw(f, &app)).unwrap();

        // Content fits on screen (max_scroll == 0), so scroll_up must stay 0.
        app.scroll_up(5);
        assert_eq!(app.scroll_from_bottom, 0);

        terminal.draw(|f| draw(f, &app)).unwrap();
        let rendered: String = terminal
            .backend()
            .buffer()
            .content()
            .iter()
            .map(|c| c.symbol())
            .collect();
        assert!(
            !rendered.contains("Scrolled up"),
            "Should not show scrolled-up hint when transcript fits in viewport"
        );
    }

    #[test]
    fn model_selector_scrolls_long_catalog_and_effort_modal_fits_80x24() {
        let mut app = TuiApp::new("m-14".into(), PermissionMode::Trusted, PathBuf::from("."));
        let models: Vec<ModelInfo> = (0..15)
            .map(|i| ModelInfo {
                id: format!("m-{i}"),
                label: format!("Model {i}"),
                context_window: 128_000,
                credit_cost: 1,
                token_multiplier: 1.0,
                paid_only: false,
                ultra_only: false,
                display_name: Some(format!("ModelDisplay{i}")),
                description: Some(format!("Description for model {i}")),
                is_byok: false,
                provider_name: None,
                requires_data_consent: false,
                data_consent_accepted: false,
            })
            .collect();
        app.model_selector = Some(ModelSelectorState::new(models, "m-14"));

        let backend = TestBackend::new(42, 20);
        let mut terminal = Terminal::new(backend).unwrap();
        terminal.draw(|f| draw(f, &app)).unwrap();
        let rendered: String = terminal
            .backend()
            .buffer()
            .content()
            .iter()
            .map(|c| c.symbol())
            .collect();
        assert!(
            rendered.contains("ModelDisplay14"),
            "Selected model at bottom of long list should be visible:\n{rendered}"
        );
        assert!(
            rendered.contains("Add your own API key"),
            "BYOK footer action should remain visible:\n{rendered}"
        );

        app.model_selector = None;
        app.effort_selector = Some(EffortSelectorState::new(ReasoningEffort::High));
        let backend = TestBackend::new(80, 24);
        let mut terminal = Terminal::new(backend).unwrap();
        terminal.draw(|f| draw(f, &app)).unwrap();
        let rendered: String = terminal
            .backend()
            .buffer()
            .content()
            .iter()
            .map(|c| c.symbol())
            .collect();
        assert!(
            rendered.contains("High"),
            "All effort levels including High should be visible on 80x24:\n{rendered}"
        );
    }

    #[test]
    fn wide_char_input_wraps_without_cursor_drift() {
        // Each CJK char is 2 cells wide; width 5 fits 2 CJK chars (4 cells), wrapping the 3rd.
        let text = "你好世";
        let (lines, row, col) = wrap_input_lines(text, text.len(), 5);
        assert_eq!(lines.len(), 2);
        assert_eq!(row, 1);
        assert_eq!(col, 2);
    }
}
