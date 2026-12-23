use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use anyhow::Result;
use openmi_core::{HookRule, HooksConfig, McpConfigFile, PermissionRules};
use openmi_platform::atomic_write;
use serde_json::Value;

use crate::agents::{load_agents_from_dir, AgentSource};
use crate::skills::{
    load_claude_commands_from_dir, load_claude_skills_from_dir, SkillSource,
};

/// Category of an item discovered in a Claude Code project.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ImportKind {
    Command,
    Skill,
    Agent,
    Permissions,
    Hooks,
    McpServer,
}

impl ImportKind {
    pub fn label(self) -> &'static str {
        match self {
            Self::Command => "command",
            Self::Skill => "skill",
            Self::Agent => "agent",
            Self::Permissions => "permissions",
            Self::Hooks => "hooks",
            Self::McpServer => "mcp",
        }
    }
}

/// One planned copy/merge operation for `openmi import-claude`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ImportPlanItem {
    pub kind: ImportKind,
    pub name: String,
    pub source_label: String,
    pub target_path: PathBuf,
    pub target_exists: bool,
}

/// Full import plan before any disk modifications occur.
#[derive(Debug, Clone, Default)]
pub struct ClaudeImportPlan {
    pub items: Vec<ImportPlanItem>,
    pub file_copies: Vec<(PathBuf, PathBuf, ImportKind, String)>,
    pub permissions: PermissionRules,
    pub hooks: HooksConfig,
    pub mcp_servers: BTreeMap<String, Value>,
}

impl ClaudeImportPlan {
    pub fn is_empty(&self) -> bool {
        self.items.is_empty()
    }
}

/// Summary returned after executing `openmi import-claude`.
#[derive(Debug, Clone)]
pub struct ClaudeImportReport {
    pub plan: ClaudeImportPlan,
    pub backup_dir: Option<PathBuf>,
    pub copied: Vec<String>,
    pub skipped: Vec<String>,
    pub dry_run: bool,
}

/// Inspect `<workspace>/.claude/` and `<workspace>/.mcp.json` and build an import plan.
pub fn build_claude_import_plan(workspace_root: &Path) -> Result<ClaudeImportPlan> {
    let mut plan = ClaudeImportPlan::default();
    let claude_dir = workspace_root.join(".claude");
    let openmi_dir = workspace_root.join(".openmi");

    // 1. Commands (.claude/commands/**/*.md -> .openmi/skills/<name>.md)
    for cmd in load_claude_commands_from_dir(&claude_dir.join("commands"), SkillSource::ProjectClaude)
    {
        let safe_file = format!("{}.md", cmd.name.replace(':', "-"));
        let target = openmi_dir.join("skills").join(&safe_file);
        let exists = target.exists();
        plan.items.push(ImportPlanItem {
            kind: ImportKind::Command,
            name: cmd.name.clone(),
            source_label: display_rel(workspace_root, &cmd.source),
            target_path: target.clone(),
            target_exists: exists,
        });
        plan.file_copies
            .push((cmd.source, target, ImportKind::Command, cmd.name));
    }

    // 2. Skills (.claude/skills/*.md & <name>/SKILL.md -> .openmi/skills/<name>.md)
    for skill in load_claude_skills_from_dir(&claude_dir.join("skills"), SkillSource::ProjectClaude)
    {
        let safe_file = format!("{}.md", skill.name.replace(':', "-"));
        let target = openmi_dir.join("skills").join(&safe_file);
        let exists = target.exists();
        plan.items.push(ImportPlanItem {
            kind: ImportKind::Skill,
            name: skill.name.clone(),
            source_label: display_rel(workspace_root, &skill.source),
            target_path: target.clone(),
            target_exists: exists,
        });
        plan.file_copies
            .push((skill.source, target, ImportKind::Skill, skill.name));
    }

    // 3. Agents (.claude/agents/*.md -> .openmi/agents/<name>.md)
    for agent in load_agents_from_dir(&claude_dir.join("agents"), AgentSource::ProjectClaude) {
        let target = openmi_dir.join("agents").join(format!("{}.md", agent.name));
        let exists = target.exists();
        plan.items.push(ImportPlanItem {
            kind: ImportKind::Agent,
            name: agent.name.clone(),
            source_label: display_rel(workspace_root, &agent.source),
            target_path: target.clone(),
            target_exists: exists,
        });
        plan.file_copies
            .push((agent.source, target, ImportKind::Agent, agent.name));
    }

    // 4. Permissions & Hooks from .claude/settings.json and .claude/settings.local.json
    let settings_target = openmi_dir.join("settings.json");
    let settings_exists = settings_target.exists();
    for filename in ["settings.json", "settings.local.json"] {
        let path = claude_dir.join(filename);
        let Ok(raw) = fs::read(&path) else {
            continue;
        };
        let Ok(json) = serde_json::from_slice::<Value>(&raw) else {
            continue;
        };
        if let Some(perms) = parse_claude_permissions(&json) {
            let count = perms.allow.len() + perms.ask.len() + perms.deny.len();
            if count > 0 {
                plan.permissions = plan.permissions.merge(&perms);
                plan.items.push(ImportPlanItem {
                    kind: ImportKind::Permissions,
                    name: format!("{count} rule(s) from {filename}"),
                    source_label: format!(".claude/{filename}"),
                    target_path: settings_target.clone(),
                    target_exists: settings_exists,
                });
            }
        }
        if let Some(hooks) = parse_claude_hooks(&json) {
            let count = hooks.total_count();
            if count > 0 {
                plan.hooks = plan.hooks.merge(&hooks);
                plan.items.push(ImportPlanItem {
                    kind: ImportKind::Hooks,
                    name: format!("{count} hook(s) from {filename}"),
                    source_label: format!(".claude/{filename}"),
                    target_path: settings_target.clone(),
                    target_exists: settings_exists,
                });
            }
        }
    }

    // 5. MCP tool servers from project root `.mcp.json`
    let root_mcp = workspace_root.join(".mcp.json");
    let openmi_mcp = openmi_dir.join("mcp.json");
    if let Ok(raw) = fs::read(&root_mcp) {
        if let Ok(json) = serde_json::from_slice::<Value>(&raw) {
            if let Some(servers) = json.get("mcpServers").and_then(|v| v.as_object()) {
                let existing_mcp: BTreeMap<String, Value> = fs::read(&openmi_mcp)
                    .ok()
                    .and_then(|b| serde_json::from_slice::<Value>(&b).ok())
                    .and_then(|v| v.get("mcpServers").and_then(|m| m.as_object()).cloned())
                    .map(|m| m.into_iter().collect())
                    .unwrap_or_default();

                for (name, cfg) in servers {
                    let exists = existing_mcp.contains_key(name);
                    plan.mcp_servers.insert(name.clone(), cfg.clone());
                    plan.items.push(ImportPlanItem {
                        kind: ImportKind::McpServer,
                        name: name.clone(),
                        source_label: ".mcp.json".to_string(),
                        target_path: openmi_mcp.clone(),
                        target_exists: exists,
                    });
                }
            }
        }
    }

    Ok(plan)
}

/// Execute `openmi import-claude`, creating a backup of `.openmi/` first (unless `dry_run`).
/// Never overwrites existing files or MCP entries unless `force` is `true`.
pub fn execute_claude_import(
    workspace_root: &Path,
    force: bool,
    dry_run: bool,
) -> Result<ClaudeImportReport> {
    let plan = build_claude_import_plan(workspace_root)?;
    if dry_run || plan.is_empty() {
        return Ok(ClaudeImportReport {
            plan,
            backup_dir: None,
            copied: Vec::new(),
            skipped: Vec::new(),
            dry_run,
        });
    }

    let openmi_dir = workspace_root.join(".openmi");
    let backup_dir = create_openmi_backup(&openmi_dir)?;

    let mut copied = Vec::new();
    let mut skipped = Vec::new();

    // 1-3. Copy markdown files (commands, skills, agents)
    for (src, dst, kind, name) in &plan.file_copies {
        if dst.exists() && !force {
            skipped.push(format!("{}: {name} (already exists)", kind.label()));
            continue;
        }
        if let Some(parent) = dst.parent() {
            fs::create_dir_all(parent)?;
        }
        let bytes = fs::read(src)?;
        atomic_write(dst, &bytes)?;
        copied.push(format!("{}: {name}", kind.label()));
    }

    // 4. Merge permissions & hooks into .openmi/settings.json
    let has_settings_updates = !plan.permissions.is_empty() || !plan.hooks.is_empty();
    if has_settings_updates {
        let settings_path = openmi_dir.join("settings.json");
        if settings_path.exists() && !force {
            skipped.push("settings.json (already exists; pass --force to merge/overwrite)".to_string());
        } else {
            let mut root_obj = fs::read(&settings_path)
                .ok()
                .and_then(|b| serde_json::from_slice::<serde_json::Map<String, Value>>(&b).ok())
                .unwrap_or_default();

            if !plan.permissions.is_empty() {
                let existing_perms: PermissionRules = root_obj
                    .get("permissions")
                    .and_then(|v| serde_json::from_value(v.clone()).ok())
                    .unwrap_or_default();
                let merged_perms = existing_perms.merge(&plan.permissions);
                root_obj.insert(
                    "permissions".to_string(),
                    serde_json::to_value(merged_perms)?,
                );
                copied.push("permissions -> .openmi/settings.json".to_string());
            }

            if !plan.hooks.is_empty() {
                let existing_hooks: HooksConfig = root_obj
                    .get("hooks")
                    .and_then(|v| serde_json::from_value(v.clone()).ok())
                    .unwrap_or_default();
                let merged_hooks = existing_hooks.merge(&plan.hooks);
                root_obj.insert("hooks".to_string(), serde_json::to_value(merged_hooks)?);
                copied.push("hooks -> .openmi/settings.json".to_string());
            }

            fs::create_dir_all(&openmi_dir)?;
            let bytes = serde_json::to_vec_pretty(&Value::Object(root_obj))?;
            atomic_write(&settings_path, &bytes)?;
        }
    }

    // 5. Merge MCP servers into .openmi/mcp.json
    if !plan.mcp_servers.is_empty() {
        let mcp_path = openmi_dir.join("mcp.json");
        let mut root_obj = fs::read(&mcp_path)
            .ok()
            .and_then(|b| serde_json::from_slice::<serde_json::Map<String, Value>>(&b).ok())
            .unwrap_or_default();
        let mut servers_map = root_obj
            .get("mcpServers")
            .and_then(|v| v.as_object())
            .cloned()
            .unwrap_or_default();

        let mut any_mcp_written = false;
        for (name, cfg) in &plan.mcp_servers {
            if servers_map.contains_key(name) && !force {
                skipped.push(format!("mcp: {name} (already exists in .openmi/mcp.json)"));
                continue;
            }
            servers_map.insert(name.clone(), cfg.clone());
            copied.push(format!("mcp: {name} -> .openmi/mcp.json"));
            any_mcp_written = true;
        }
        if any_mcp_written {
            root_obj.insert("mcpServers".to_string(), Value::Object(servers_map));
            fs::create_dir_all(&openmi_dir)?;
            // Validate parseability if possible, then write pretty JSON.
            let _ = serde_json::from_value::<McpConfigFile>(Value::Object(root_obj.clone()));
            let bytes = serde_json::to_vec_pretty(&Value::Object(root_obj))?;
            atomic_write(&mcp_path, &bytes)?;
        }
    }

    Ok(ClaudeImportReport {
        plan,
        backup_dir,
        copied,
        skipped,
        dry_run: false,
    })
}

fn create_openmi_backup(openmi_dir: &Path) -> Result<Option<PathBuf>> {
    if !openmi_dir.exists() {
        return Ok(None);
    }
    let ts = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let backup_dir = openmi_dir.join("backups").join(format!("import-claude-{ts}"));
    copy_dir_skipping_backups(openmi_dir, &backup_dir)?;
    Ok(Some(backup_dir))
}

fn copy_dir_skipping_backups(src: &Path, dst: &Path) -> Result<()> {
    let Ok(entries) = fs::read_dir(src) else {
        return Ok(());
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let name = entry.file_name();
        if name == "backups" {
            continue;
        }
        let target = dst.join(&name);
        if path.is_dir() {
            fs::create_dir_all(&target)?;
            copy_dir_skipping_backups(&path, &target)?;
        } else if path.is_file() {
            if let Some(parent) = target.parent() {
                fs::create_dir_all(parent)?;
            }
            fs::copy(&path, &target)?;
        }
    }
    Ok(())
}

fn parse_claude_permissions(json: &Value) -> Option<PermissionRules> {
    let perms = json.get("permissions")?.as_object()?;
    let read_list = |key: &str| -> Vec<String> {
        perms
            .get(key)
            .and_then(|v| v.as_array())
            .map(|arr| {
                arr.iter()
                    .filter_map(|v| v.as_str().map(translate_claude_permission_rule))
                    .collect()
            })
            .unwrap_or_default()
    };
    Some(PermissionRules {
        allow: read_list("allow"),
        ask: read_list("ask"),
        deny: read_list("deny"),
    })
}

fn translate_claude_permission_rule(rule: &str) -> String {
    let trimmed = rule.trim();
    if let Some((tool, rest)) = trimmed.split_once('(') {
        let mapped = match tool.trim().to_ascii_lowercase().as_str() {
            "bash" => "run_command",
            "read" => "read_file",
            "write" => "write_file",
            "edit" | "multiedit" => "edit_file",
            "webfetch" => "web_fetch",
            "websearch" => "web_search",
            _ => tool.trim(),
        };
        format!("{mapped}({rest}")
    } else {
        trimmed.to_string()
    }
}

/// Parse Claude Code's nested `hooks` JSON format into Openmi's `HooksConfig`.
/// Supports both Claude's `{ "PreToolUse": [{ "matcher": "...", "hooks": [{ "type": "command", "command": "..." }] }] }`
/// and Openmi's flat `{ "PreToolUse": [{ "matcher": "...", "command": "..." }] }`.
fn parse_claude_hooks(json: &Value) -> Option<HooksConfig> {
    let hooks_obj = json.get("hooks")?.as_object()?;
    let mut cfg = HooksConfig::default();

    let extract = |key: &str| -> Vec<HookRule> {
        let Some(entries) = hooks_obj.get(key).and_then(|v| v.as_array()) else {
            return Vec::new();
        };
        let mut rules = Vec::new();
        for entry in entries {
            let matcher = entry
                .get("matcher")
                .and_then(|v| v.as_str())
                .unwrap_or("*")
                .to_string();
            // Flat Openmi shape
            if let Some(cmd) = entry.get("command").and_then(|v| v.as_str()) {
                if !cmd.trim().is_empty() {
                    rules.push(HookRule {
                        matcher: matcher.clone(),
                        command: cmd.to_string(),
                        timeout_ms: entry.get("timeout_ms").and_then(|v| v.as_u64()),
                    });
                }
            }
            // Nested Claude Code shape
            if let Some(inner) = entry.get("hooks").and_then(|v| v.as_array()) {
                for h in inner {
                    if let Some(cmd) = h.get("command").and_then(|v| v.as_str()) {
                        if !cmd.trim().is_empty() {
                            let timeout_ms = h
                                .get("timeout")
                                .and_then(|v| v.as_u64())
                                .map(|s| s.saturating_mul(1000))
                                .or_else(|| h.get("timeout_ms").and_then(|v| v.as_u64()));
                            rules.push(HookRule {
                                matcher: matcher.clone(),
                                command: cmd.to_string(),
                                timeout_ms,
                            });
                        }
                    }
                }
            }
        }
        rules
    };

    cfg.pre_tool_use = extract("PreToolUse");
    cfg.post_tool_use = extract("PostToolUse");
    cfg.stop = extract("Stop");
    cfg.session_start = extract("SessionStart");
    cfg.session_end = extract("SessionEnd");
    cfg.user_prompt_submit = extract("UserPromptSubmit");
    cfg.permission_request = extract("PermissionRequest");
    cfg.pre_compact = extract("PreCompact");
    cfg.notification = extract("Notification");
    cfg.subagent_stop = extract("SubagentStop");
    Some(cfg)
}

fn display_rel(root: &Path, path: &Path) -> String {
    path.strip_prefix(root)
        .unwrap_or(path)
        .to_string_lossy()
        .replace('\\', "/")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn import_claude_dry_run_backup_no_overwrite_and_force() {
        let tmp = tempfile::tempdir().unwrap();
        let ws = tmp.path();

        fs::create_dir_all(ws.join(".claude/commands")).unwrap();
        fs::create_dir_all(ws.join(".claude/skills/deploy")).unwrap();
        fs::create_dir_all(ws.join(".claude/agents")).unwrap();
        fs::create_dir_all(ws.join(".openmi/skills")).unwrap();

        fs::write(
            ws.join(".claude/commands/review.md"),
            "---\ndescription: Review diff\n---\nCheck bugs.\n",
        )
        .unwrap();
        fs::write(
            ws.join(".claude/skills/deploy/SKILL.md"),
            "---\ndescription: Deploy\n---\nShip it.\n",
        )
        .unwrap();
        fs::write(
            ws.join(".claude/agents/auditor.md"),
            "---\nname: auditor\ndescription: Security audit\ntools: Read, Grep\n---\nAudit code.\n",
        )
        .unwrap();
        fs::write(
            ws.join(".claude/settings.json"),
            r#"{
              "permissions": { "allow": ["Bash(cargo test*)"], "deny": ["Read(.env)"] },
              "hooks": {
                "PreToolUse": [{
                  "matcher": "edit_file",
                  "hooks": [{ "type": "command", "command": "echo checking" }]
                }]
              }
            }"#,
        )
        .unwrap();
        fs::write(
            ws.join(".mcp.json"),
            r#"{ "mcpServers": { "docs": { "command": "npx", "args": ["-y", "docs-mcp"] } } }"#,
        )
        .unwrap();

        // Pre-existing skill that must NOT be overwritten without --force
        fs::write(
            ws.join(".openmi/skills/review.md"),
            "---\ndescription: Existing openmi review\n---\nKeep me.\n",
        )
        .unwrap();

        // Dry run touches nothing
        let dry = execute_claude_import(ws, false, true).unwrap();
        assert!(dry.dry_run);
        assert!(dry.backup_dir.is_none());
        assert!(!ws.join(".openmi/agents/auditor.md").exists());

        // Normal import: creates backup, copies new items, skips existing review.md
        let report = execute_claude_import(ws, false, false).unwrap();
        assert!(report.backup_dir.as_ref().is_some_and(|p| p.exists()));
        assert!(ws.join(".openmi/skills/deploy.md").exists());
        assert!(ws.join(".openmi/agents/auditor.md").exists());
        assert!(ws.join(".openmi/settings.json").exists());
        assert!(ws.join(".openmi/mcp.json").exists());
        assert!(fs::read_to_string(ws.join(".openmi/skills/review.md"))
            .unwrap()
            .contains("Keep me."));
        assert!(report.skipped.iter().any(|s| s.contains("review")));

        // Verify translated permission and hook
        let settings_raw = fs::read_to_string(ws.join(".openmi/settings.json")).unwrap();
        assert!(settings_raw.contains("run_command(cargo test*)"));
        assert!(settings_raw.contains("echo checking"));

        // Force import overwrites review.md
        let forced = execute_claude_import(ws, true, false).unwrap();
        assert!(forced.copied.iter().any(|s| s.contains("review")));
        assert!(fs::read_to_string(ws.join(".openmi/skills/review.md"))
            .unwrap()
            .contains("Check bugs."));
    }
}
