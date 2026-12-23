use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};

use openmi_platform::AppPaths;

use crate::skills::{global_claude_dir, MAX_SKILL_BYTES};

/// Built-in helper agent names that cannot be accidentally shadowed.
pub const BUILTIN_AGENT_NAMES: &[&str] = &["explore", "researcher", "worker"];

/// Where a custom helper agent definition was loaded from.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum AgentSource {
    ProjectOpenmi,
    ProjectClaude,
    GlobalOpenmi,
    GlobalClaude,
}

impl AgentSource {
    pub fn label(self) -> &'static str {
        match self {
            Self::ProjectOpenmi => "project/.openmi",
            Self::ProjectClaude => "project/.claude",
            Self::GlobalOpenmi => "global/openmi",
            Self::GlobalClaude => "global/claude",
        }
    }

    pub fn is_project(self) -> bool {
        matches!(self, Self::ProjectOpenmi | Self::ProjectClaude)
    }
}

impl std::fmt::Display for AgentSource {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.label())
    }
}

/// Custom helper agent parsed from `.openmi/agents/*.md`, `.claude/agents/*.md`,
/// `~/.config/openmi/agents/*.md`, or `~/.claude/agents/*.md`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CustomAgentDef {
    pub name: String,
    pub description: String,
    pub allowed_tools: Option<Vec<String>>,
    pub model: Option<String>,
    pub system_prompt: String,
    pub source: PathBuf,
    pub origin: AgentSource,
}

/// Load global and (when `trusted`) project custom agents.
/// Precedence: `project .openmi > project .claude > global Openmi > global Claude`.
pub fn load_merged_agents_with_trust(workspace_root: &Path, trusted: bool) -> Vec<CustomAgentDef> {
    let global_openmi = AppPaths::resolve()
        .ok()
        .map(|p| p.config_dir.join("agents"));
    let global_claude = global_claude_dir().map(|p| p.join("agents"));
    load_merged_agents_from_dirs(
        workspace_root,
        trusted,
        global_openmi.as_deref(),
        global_claude.as_deref(),
    )
}

/// Load global and project custom agents using the persisted workspace trust state.
pub fn load_merged_agents(workspace_root: &Path) -> Vec<CustomAgentDef> {
    let trusted = crate::trust::is_workspace_trusted(workspace_root);
    load_merged_agents_with_trust(workspace_root, trusted)
}

/// Testable core loader taking explicit global directories.
pub fn load_merged_agents_from_dirs(
    workspace_root: &Path,
    trusted: bool,
    global_openmi_agents: Option<&Path>,
    global_claude_agents: Option<&Path>,
) -> Vec<CustomAgentDef> {
    let mut by_name: BTreeMap<String, CustomAgentDef> = BTreeMap::new();

    if let Some(gc) = global_claude_agents {
        for agent in load_agents_from_dir(gc, AgentSource::GlobalClaude) {
            by_name.insert(agent.name.to_ascii_lowercase(), agent);
        }
    }
    if let Some(go) = global_openmi_agents {
        for agent in load_agents_from_dir(go, AgentSource::GlobalOpenmi) {
            by_name.insert(agent.name.to_ascii_lowercase(), agent);
        }
    }
    if trusted {
        let project_claude = workspace_root.join(".claude").join("agents");
        for agent in load_agents_from_dir(&project_claude, AgentSource::ProjectClaude) {
            by_name.insert(agent.name.to_ascii_lowercase(), agent);
        }
        let project_openmi = workspace_root.join(".openmi").join("agents");
        for agent in load_agents_from_dir(&project_openmi, AgentSource::ProjectOpenmi) {
            by_name.insert(agent.name.to_ascii_lowercase(), agent);
        }
    }

    by_name.into_values().collect()
}

/// Load all `*.md` custom helper agents from `dir`, skipping built-in name collisions.
pub fn load_agents_from_dir(dir: &Path, origin: AgentSource) -> Vec<CustomAgentDef> {
    let Ok(entries) = fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        let is_md = path
            .extension()
            .and_then(|e| e.to_str())
            .is_some_and(|e| e.eq_ignore_ascii_case("md"));
        if !is_md {
            continue;
        }
        if fs::metadata(&path).map(|m| m.len() as usize).unwrap_or(usize::MAX) > MAX_SKILL_BYTES {
            continue;
        }
        if let Ok(raw) = fs::read_to_string(&path) {
            if let Some(mut agent) = parse_agent_markdown(&raw, &path) {
                if BUILTIN_AGENT_NAMES
                    .iter()
                    .any(|b| b.eq_ignore_ascii_case(&agent.name))
                {
                    continue;
                }
                agent.origin = origin;
                out.push(agent);
            }
        }
    }
    out.sort_by(|a, b| a.name.cmp(&b.name));
    out
}

/// Parse a Markdown helper agent file with YAML frontmatter.
pub fn parse_agent_markdown(raw: &str, source: &Path) -> Option<CustomAgentDef> {
    let default_name = source
        .file_stem()
        .and_then(|s| s.to_str())
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty())?;

    let mut name = default_name;
    let mut description = String::new();
    let mut allowed_tools: Option<Vec<String>> = None;
    let mut model: Option<String> = None;
    let body: &str;

    let normalized = raw.trim_start_matches('\u{feff}').replace("\r\n", "\n");
    if let Some(rest) = normalized.strip_prefix("---\n") {
        if let Some(end_idx) = rest.find("\n---\n").or_else(|| rest.find("\n---")) {
            let fm = &rest[..end_idx];
            let after_delim = &rest[end_idx + 4..];
            body = after_delim.strip_prefix('\n').unwrap_or(after_delim);

            let mut in_tools_list = false;
            for line in fm.lines() {
                let trimmed = line.trim();
                if trimmed.is_empty() || trimmed.starts_with('#') {
                    continue;
                }
                if in_tools_list {
                    if let Some(item) = trimmed.strip_prefix("- ") {
                        let tool = unquote(item.trim());
                        if !tool.is_empty() {
                            allowed_tools.get_or_insert_with(Vec::new).push(tool);
                        }
                        continue;
                    } else {
                        in_tools_list = false;
                    }
                }
                if let Some((k, v)) = trimmed.split_once(':') {
                    let key = k.trim().to_ascii_lowercase();
                    let val = v.trim();
                    match key.as_str() {
                        "name" => {
                            let cleaned = unquote(val).to_ascii_lowercase();
                            if !cleaned.is_empty() {
                                name = cleaned;
                            }
                        }
                        "description" => {
                            description = unquote(val);
                        }
                        "model" => {
                            let cleaned = unquote(val);
                            if !cleaned.is_empty() && cleaned != "inherit" {
                                model = Some(cleaned);
                            }
                        }
                        "tools" | "allowed_tools" | "allowed-tools" => {
                            if val.is_empty() {
                                in_tools_list = true;
                            } else if val.starts_with('[') && val.ends_with(']') {
                                let inner = &val[1..val.len() - 1];
                                let list: Vec<String> = inner
                                    .split(',')
                                    .map(|s| normalize_tool_name(&unquote(s.trim())))
                                    .filter(|s| !s.is_empty())
                                    .collect();
                                if !list.is_empty() {
                                    allowed_tools = Some(list);
                                }
                            } else {
                                let list: Vec<String> = val
                                    .split(',')
                                    .map(|s| normalize_tool_name(&unquote(s.trim())))
                                    .filter(|s| !s.is_empty())
                                    .collect();
                                if !list.is_empty() {
                                    allowed_tools = Some(list);
                                }
                            }
                        }
                        _ => {}
                    }
                }
            }
        } else {
            body = normalized.as_str();
        }
    } else {
        body = normalized.as_str();
    }

    let trimmed_body = body.trim().to_string();
    if trimmed_body.is_empty() {
        return None;
    }
    if description.is_empty() {
        description = format!("Custom helper agent `{name}`");
    }

    Some(CustomAgentDef {
        name,
        description,
        allowed_tools,
        model,
        system_prompt: trimmed_body,
        source: source.to_path_buf(),
        origin: AgentSource::ProjectOpenmi,
    })
}

/// Map common Claude Code tool names in agent frontmatter to Openmi tool names.
pub fn normalize_tool_name(raw: &str) -> String {
    let trimmed = raw.trim();
    match trimmed.to_ascii_lowercase().as_str() {
        "read" => "read_file".to_string(),
        "write" => "write_file".to_string(),
        "edit" | "multiedit" => "edit_file".to_string(),
        "bash" => "run_command".to_string(),
        "ls" => "list_dir".to_string(),
        "grep" => "grep".to_string(),
        "glob" => "glob".to_string(),
        "webfetch" => "web_fetch".to_string(),
        "websearch" => "web_search".to_string(),
        "todowrite" => "todo_write".to_string(),
        _ => trimmed.to_string(),
    }
}

fn unquote(s: &str) -> String {
    let t = s.trim();
    if (t.starts_with('"') && t.ends_with('"') && t.len() >= 2)
        || (t.starts_with('\'') && t.ends_with('\'') && t.len() >= 2)
    {
        t[1..t.len() - 1].to_string()
    } else {
        t.to_string()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_agent_with_claude_tool_mapping_and_model() {
        let md = r#"---
name: security-reviewer
description: Audits auth and crypto code
tools: Read, Grep, Glob, WebSearch
model: claude-sonnet-4-6
---
Focus on injection, auth bypass, and secret handling.
"#;
        let agent = parse_agent_markdown(md, Path::new("security-reviewer.md")).unwrap();
        assert_eq!(agent.name, "security-reviewer");
        assert_eq!(agent.description, "Audits auth and crypto code");
        assert_eq!(agent.model.as_deref(), Some("claude-sonnet-4-6"));
        assert_eq!(
            agent.allowed_tools,
            Some(vec![
                "read_file".into(),
                "grep".into(),
                "glob".into(),
                "web_search".into()
            ])
        );
    }

    #[test]
    fn precedence_and_trust_gating_for_custom_agents() {
        let tmp = tempfile::tempdir().unwrap();
        let ws = tmp.path().join("ws");
        let go = tmp.path().join("global_openmi_agents");
        let gc = tmp.path().join("global_claude_agents");

        fs::create_dir_all(ws.join(".openmi/agents")).unwrap();
        fs::create_dir_all(ws.join(".claude/agents")).unwrap();
        fs::create_dir_all(&go).unwrap();
        fs::create_dir_all(&gc).unwrap();

        fs::write(gc.join("reviewer.md"), "---\ndescription: gc\n---\nGC\n").unwrap();
        fs::write(go.join("reviewer.md"), "---\ndescription: go\n---\nGO\n").unwrap();
        fs::write(
            ws.join(".claude/agents/reviewer.md"),
            "---\ndescription: pc\n---\nPC\n",
        )
        .unwrap();
        fs::write(
            ws.join(".openmi/agents/reviewer.md"),
            "---\ndescription: po\n---\nPO\n",
        )
        .unwrap();
        // Built-in `explore` must not be shadowed
        fs::write(
            ws.join(".openmi/agents/explore.md"),
            "---\ndescription: fake explore\n---\nFake\n",
        )
        .unwrap();

        let trusted = load_merged_agents_from_dirs(&ws, true, Some(&go), Some(&gc));
        assert_eq!(trusted.len(), 1);
        assert_eq!(trusted[0].name, "reviewer");
        assert_eq!(trusted[0].origin, AgentSource::ProjectOpenmi);
        assert_eq!(trusted[0].system_prompt, "PO");

        let untrusted = load_merged_agents_from_dirs(&ws, false, Some(&go), Some(&gc));
        assert_eq!(untrusted.len(), 1);
        assert_eq!(untrusted[0].origin, AgentSource::GlobalOpenmi);
        assert_eq!(untrusted[0].system_prompt, "GO");
    }
}
