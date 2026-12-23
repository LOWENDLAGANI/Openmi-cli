use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};

use openmi_platform::{atomic_write, AppPaths};
use reqwest::redirect::Policy;
use thiserror::Error;

/// Maximum allowed size of an installed skill file (64 KiB).
pub const MAX_SKILL_BYTES: usize = 64 * 1024;
/// Maximum allowed length of a skill description (200 chars).
pub const MAX_DESCRIPTION_CHARS: usize = 200;

/// Where a skill or Claude command was loaded from.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum SkillSource {
    ProjectOpenmi,
    ProjectClaude,
    GlobalOpenmi,
    GlobalClaude,
}

impl SkillSource {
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

impl std::fmt::Display for SkillSource {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.label())
    }
}

/// Target scope when installing or removing a skill.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SkillScope {
    Global,
    Project,
}

impl SkillScope {
    pub fn label(self) -> &'static str {
        match self {
            Self::Global => "global",
            Self::Project => "project",
        }
    }
}

#[derive(Debug, Error)]
pub enum SkillInstallError {
    #[error("only local `.md` files and `https://` links are allowed (got `{0}`)")]
    UnsupportedSource(String),
    #[error("skill file `{0}` does not exist or is not a regular file")]
    FileNotFound(String),
    #[error("skill file exceeds maximum size of {max} bytes (got {actual} bytes)")]
    TooLarge { actual: usize, max: usize },
    #[error("skill file is not valid UTF-8")]
    InvalidUtf8,
    #[error("invalid skill name `{0}` (use 1-48 lowercase letters, digits, `-`, or `_`, starting with a letter or digit)")]
    InvalidName(String),
    #[error("skill must include a non-empty `description` in YAML frontmatter (max {MAX_DESCRIPTION_CHARS} chars)")]
    InvalidDescription,
    #[error("skill markdown body cannot be empty")]
    EmptyBody,
    #[error("skill `{name}` already exists at {} (pass `--force` to overwrite)", path.display())]
    AlreadyExists { name: String, path: PathBuf },
    #[error("skill `{0}` was not found in {1} skills")]
    NotFound(String, String),
    #[error("HTTPS fetch failed: {0}")]
    Network(String),
    #[error("I/O error: {0}")]
    Io(#[from] std::io::Error),
}

/// A reusable slash-command skill loaded from Openmi or Claude directories.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SkillDef {
    /// Slash command name without leading `/` (e.g. `"review"`, `"debug"`, `"git:commit"`).
    pub name: String,
    /// One-line description shown in the `/` autocomplete palette.
    pub description: String,
    /// Optional tool allowlist restricting the turn when this skill runs.
    pub allowed_tools: Option<Vec<String>>,
    /// Markdown instruction body expanded into the user prompt.
    pub body: String,
    /// Source file path on disk.
    pub source: PathBuf,
    /// Origin bucket (`project/.openmi`, `project/.claude`, `global/openmi`, `global/claude`).
    pub origin: SkillSource,
}

/// Result of installing a skill.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InstalledSkill {
    pub skill: SkillDef,
    pub path: PathBuf,
    pub scope: SkillScope,
    pub overwritten: bool,
}

impl SkillDef {
    /// Expand this skill with optional user-supplied trailing arguments.
    /// If the body contains `$ARGUMENTS`, it is replaced in-place; otherwise trailing args are appended.
    pub fn expand_prompt(&self, user_args: Option<&str>) -> String {
        let trimmed_args = user_args.map(str::trim).filter(|s| !s.is_empty());
        let body = self.body.trim();
        if body.contains("$ARGUMENTS") {
            let replaced = body.replace("$ARGUMENTS", trimmed_args.unwrap_or(""));
            return format!("[Skill: /{}]\n\n{}", self.name, replaced.trim());
        }
        match trimmed_args {
            Some(args) => format!(
                "[Skill: /{}]\n\n{}\n\nUser request / arguments:\n{}",
                self.name, body, args
            ),
            None => format!("[Skill: /{}]\n\n{}", self.name, body),
        }
    }
}

/// Validate a skill name for installation (`[a-z0-9][a-z0-9_-]{0,47}`).
pub fn is_valid_install_skill_name(name: &str) -> bool {
    let bytes = name.as_bytes();
    if bytes.is_empty() || bytes.len() > 48 {
        return false;
    }
    if !bytes[0].is_ascii_lowercase() && !bytes[0].is_ascii_digit() {
        return false;
    }
    bytes[1..].iter().all(|b| {
        b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'-' || *b == b'_'
    })
}

/// Resolve the target skills directory for the given scope.
pub fn skill_target_dir(scope: SkillScope, workspace_root: &Path) -> Result<PathBuf, SkillInstallError> {
    match scope {
        SkillScope::Global => {
            let paths = AppPaths::resolve()
                .map_err(|e| std::io::Error::new(std::io::ErrorKind::NotFound, e.to_string()))?;
            Ok(paths.config_dir.join("skills"))
        }
        SkillScope::Project => Ok(workspace_root.join(".openmi").join("skills")),
    }
}

/// Resolve the user's global `~/.claude` directory if available.
pub fn global_claude_dir() -> Option<PathBuf> {
    let home = std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(PathBuf::from)?;
    Some(home.join(".claude"))
}

/// Load global and project skills (respecting workspace trust).
/// Precedence on name clash: `project .openmi > project .claude > global Openmi > global Claude`.
pub fn load_merged_skills(workspace_root: &Path) -> Vec<SkillDef> {
    let trusted = crate::trust::is_workspace_trusted(workspace_root);
    load_merged_skills_with_trust(workspace_root, trusted)
}

/// Load global and (when `trusted == true`) project skills from Openmi and Claude locations.
/// Precedence on name clash: `project .openmi > project .claude > global Openmi > global Claude`.
pub fn load_merged_skills_with_trust(workspace_root: &Path, trusted: bool) -> Vec<SkillDef> {
    let global_openmi = AppPaths::resolve()
        .ok()
        .map(|p| p.config_dir.join("skills"));
    let global_claude = global_claude_dir();
    load_merged_skills_from_dirs(
        workspace_root,
        trusted,
        global_openmi.as_deref(),
        global_claude.as_deref(),
    )
}

/// Testable core loader taking explicit global directories.
/// Precedence: `project .openmi > project .claude > global Openmi > global Claude`.
pub fn load_merged_skills_from_dirs(
    workspace_root: &Path,
    trusted: bool,
    global_openmi_skills: Option<&Path>,
    global_claude_root: Option<&Path>,
) -> Vec<SkillDef> {
    let mut by_name: BTreeMap<String, SkillDef> = BTreeMap::new();

    // 1. Lowest priority: global Claude (~/.claude/commands & ~/.claude/skills)
    if let Some(gc) = global_claude_root {
        for skill in load_claude_commands_from_dir(&gc.join("commands"), SkillSource::GlobalClaude) {
            by_name.insert(skill.name.to_ascii_lowercase(), skill);
        }
        for skill in load_claude_skills_from_dir(&gc.join("skills"), SkillSource::GlobalClaude) {
            by_name.insert(skill.name.to_ascii_lowercase(), skill);
        }
    }

    // 2. Global Openmi (~/.config/openmi/skills)
    if let Some(go) = global_openmi_skills {
        for skill in load_skills_from_dir_with_origin(go, SkillSource::GlobalOpenmi) {
            by_name.insert(skill.name.to_ascii_lowercase(), skill);
        }
    }

    // 3 & 4. Project-level skills/commands are ONLY loaded when the workspace is trusted.
    if trusted {
        let project_claude = workspace_root.join(".claude");
        for skill in
            load_claude_commands_from_dir(&project_claude.join("commands"), SkillSource::ProjectClaude)
        {
            by_name.insert(skill.name.to_ascii_lowercase(), skill);
        }
        for skill in
            load_claude_skills_from_dir(&project_claude.join("skills"), SkillSource::ProjectClaude)
        {
            by_name.insert(skill.name.to_ascii_lowercase(), skill);
        }

        let project_openmi = workspace_root.join(".openmi").join("skills");
        for skill in load_skills_from_dir_with_origin(&project_openmi, SkillSource::ProjectOpenmi) {
            by_name.insert(skill.name.to_ascii_lowercase(), skill);
        }
    }

    by_name.into_values().collect()
}

/// Load all `*.md` skill files from `dir` (silently skips missing directories).
pub fn load_skills_from_dir(dir: &Path) -> Vec<SkillDef> {
    load_skills_from_dir_with_origin(dir, SkillSource::ProjectOpenmi)
}

/// Load all `*.md` skill files from `dir` with an explicit `SkillSource`.
pub fn load_skills_from_dir_with_origin(dir: &Path, origin: SkillSource) -> Vec<SkillDef> {
    let Ok(entries) = fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut skills = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        if !is_markdown_path(&path) {
            continue;
        }
        if fs::metadata(&path).map(|m| m.len() as usize).unwrap_or(usize::MAX) > MAX_SKILL_BYTES {
            continue;
        }
        if let Ok(raw) = fs::read_to_string(&path) {
            if let Some(mut skill) = parse_skill_markdown(&raw, &path) {
                skill.origin = origin;
                skills.push(skill);
            }
        }
    }
    skills.sort_by(|a, b| a.name.cmp(&b.name));
    skills
}

/// Load Claude skills from `<dir>/*.md` AND `<dir>/<name>/SKILL.md`.
pub fn load_claude_skills_from_dir(dir: &Path, origin: SkillSource) -> Vec<SkillDef> {
    let Ok(entries) = fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut skills = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_file() && is_markdown_path(&path) {
            if fs::metadata(&path).map(|m| m.len() as usize).unwrap_or(usize::MAX) > MAX_SKILL_BYTES
            {
                continue;
            }
            if let Ok(raw) = fs::read_to_string(&path) {
                if let Some(mut skill) = parse_skill_markdown(&raw, &path) {
                    skill.origin = origin;
                    skills.push(skill);
                }
            }
        } else if path.is_dir() {
            let skill_md = path.join("SKILL.md");
            if skill_md.is_file()
                && fs::metadata(&skill_md)
                    .map(|m| m.len() as usize)
                    .unwrap_or(usize::MAX)
                    <= MAX_SKILL_BYTES
            {
                if let Ok(raw) = fs::read_to_string(&skill_md) {
                    let folder_name = path
                        .file_name()
                        .and_then(|s| s.to_str())
                        .map(|s| s.trim().to_ascii_lowercase());
                    if let Some(mut skill) =
                        parse_skill_markdown_with_default_name(&raw, &skill_md, folder_name.as_deref())
                    {
                        skill.origin = origin;
                        skills.push(skill);
                    }
                }
            }
        }
    }
    skills.sort_by(|a, b| a.name.cmp(&b.name));
    skills
}

/// Recursively load Claude commands from `.claude/commands/**/*.md`.
/// Nested subdirectories become colon-separated names (e.g. `git/commit.md` -> `git:commit`).
pub fn load_claude_commands_from_dir(dir: &Path, origin: SkillSource) -> Vec<SkillDef> {
    let mut out = Vec::new();
    collect_claude_commands(dir, dir, origin, &mut out);
    out.sort_by(|a, b| a.name.cmp(&b.name));
    out
}

fn collect_claude_commands(
    root: &Path,
    current: &Path,
    origin: SkillSource,
    out: &mut Vec<SkillDef>,
) {
    let Ok(entries) = fs::read_dir(current) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            collect_claude_commands(root, &path, origin, out);
        } else if path.is_file() && is_markdown_path(&path) {
            if fs::metadata(&path).map(|m| m.len() as usize).unwrap_or(usize::MAX) > MAX_SKILL_BYTES
            {
                continue;
            }
            let Ok(raw) = fs::read_to_string(&path) else {
                continue;
            };
            let rel = path.strip_prefix(root).unwrap_or(&path);
            let default_name = derive_claude_command_name(rel);
            if let Some(mut skill) =
                parse_skill_markdown_with_default_name(&raw, &path, default_name.as_deref())
            {
                // For Claude commands without explicit frontmatter description, use first meaningful line.
                if skill.description == format!("Run custom skill /{}", skill.name) {
                    if let Some(first) = first_meaningful_line(&skill.body) {
                        skill.description = first;
                    }
                }
                skill.origin = origin;
                out.push(skill);
            }
        }
    }
}

fn derive_claude_command_name(rel: &Path) -> Option<String> {
    let mut parts: Vec<String> = Vec::new();
    for comp in rel.components() {
        let s = comp.as_os_str().to_str()?;
        parts.push(s.to_string());
    }
    let last = parts.pop()?;
    let stem = Path::new(&last).file_stem()?.to_str()?;
    parts.push(stem.to_string());
    let joined = parts
        .into_iter()
        .map(|p| p.trim().to_ascii_lowercase())
        .filter(|p| !p.is_empty())
        .collect::<Vec<_>>()
        .join(":");
    if joined.is_empty() {
        None
    } else {
        Some(joined)
    }
}

fn first_meaningful_line(body: &str) -> Option<String> {
    for line in body.lines() {
        let trimmed = line.trim().trim_start_matches('#').trim();
        if !trimmed.is_empty() {
            let truncated: String = trimmed.chars().take(120).collect();
            return Some(truncated);
        }
    }
    None
}

fn is_markdown_path(path: &Path) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| e.eq_ignore_ascii_case("md"))
}

/// Parse a Markdown skill file with optional YAML frontmatter (`--- ... ---`).
pub fn parse_skill_markdown(raw: &str, source: &Path) -> Option<SkillDef> {
    let default_name = source
        .file_stem()
        .and_then(|s| s.to_str())
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty());
    parse_skill_markdown_with_default_name(raw, source, default_name.as_deref())
}

fn parse_skill_markdown_with_default_name(
    raw: &str,
    source: &Path,
    default_name: Option<&str>,
) -> Option<SkillDef> {
    let (parsed, _had_explicit_description) = parse_skill_parts(raw, source, default_name)?;
    Some(parsed)
}

fn parse_skill_parts(
    raw: &str,
    source: &Path,
    default_name: Option<&str>,
) -> Option<(SkillDef, bool)> {
    let mut name = default_name
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty())
        .unwrap_or_default();
    let mut description = String::new();
    let mut allowed_tools: Option<Vec<String>> = None;
    let body: &str;

    let normalized = raw.trim_start_matches('\u{feff}').replace("\r\n", "\n");
    if let Some(rest) = normalized.strip_prefix("---\n") {
        if let Some(end_idx) = rest.find("\n---\n").or_else(|| rest.find("\n---")) {
            let fm = &rest[..end_idx];
            let after_delim = &rest[end_idx + 4..];
            body = after_delim.strip_prefix('\n').unwrap_or(after_delim);

            let mut in_allowed_list = false;
            for line in fm.lines() {
                let trimmed = line.trim();
                if trimmed.is_empty() || trimmed.starts_with('#') {
                    continue;
                }
                if in_allowed_list {
                    if let Some(item) = trimmed.strip_prefix("- ") {
                        let tool = unquote(item.trim());
                        if !tool.is_empty() {
                            allowed_tools.get_or_insert_with(Vec::new).push(tool);
                        }
                        continue;
                    } else {
                        in_allowed_list = false;
                    }
                }
                if let Some((k, v)) = trimmed.split_once(':') {
                    let key = k.trim().to_ascii_lowercase();
                    let val = v.trim();
                    match key.as_str() {
                        "name" => {
                            let cleaned = unquote(val).trim_start_matches('/').to_ascii_lowercase();
                            if !cleaned.is_empty() {
                                name = cleaned;
                            }
                        }
                        "description" => {
                            description = unquote(val);
                        }
                        "allowed_tools" | "allowed-tools" | "tools" => {
                            if val.is_empty() {
                                in_allowed_list = true;
                            } else if val.starts_with('[') && val.ends_with(']') {
                                let inner = &val[1..val.len() - 1];
                                let list: Vec<String> = inner
                                    .split(',')
                                    .map(|s| unquote(s.trim()))
                                    .filter(|s| !s.is_empty())
                                    .collect();
                                if !list.is_empty() {
                                    allowed_tools = Some(list);
                                }
                            } else {
                                let list: Vec<String> = val
                                    .split(',')
                                    .map(|s| unquote(s.trim()))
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

    if name.is_empty() {
        return None;
    }
    let trimmed_body = body.trim().to_string();
    if trimmed_body.is_empty() {
        return None;
    }
    let had_explicit_description = !description.trim().is_empty();
    if !had_explicit_description {
        description = format!("Run custom skill /{name}");
    }

    Some((
        SkillDef {
            name,
            description,
            allowed_tools,
            body: trimmed_body,
            source: source.to_path_buf(),
            origin: SkillSource::ProjectOpenmi,
        },
        had_explicit_description,
    ))
}

/// Strictly validate raw bytes of a skill before installing it.
/// Never executes any code or commands.
pub fn validate_skill_for_install(
    raw: &[u8],
    fallback_name: Option<&str>,
) -> Result<SkillDef, SkillInstallError> {
    if raw.len() > MAX_SKILL_BYTES {
        return Err(SkillInstallError::TooLarge {
            actual: raw.len(),
            max: MAX_SKILL_BYTES,
        });
    }
    let text = std::str::from_utf8(raw).map_err(|_| SkillInstallError::InvalidUtf8)?;
    let synthetic_path = PathBuf::from(format!("{}.md", fallback_name.unwrap_or("skill")));
    let (skill, had_explicit_desc) =
        parse_skill_parts(text, &synthetic_path, fallback_name).ok_or(SkillInstallError::EmptyBody)?;

    if !is_valid_install_skill_name(&skill.name) {
        return Err(SkillInstallError::InvalidName(skill.name));
    }
    let desc_len = skill.description.trim().chars().count();
    if !had_explicit_desc || desc_len == 0 || desc_len > MAX_DESCRIPTION_CHARS {
        return Err(SkillInstallError::InvalidDescription);
    }
    if skill.body.trim().is_empty() {
        return Err(SkillInstallError::EmptyBody);
    }
    Ok(skill)
}

/// Validate and install a skill from raw bytes into `target_dir`.
pub fn install_skill_bytes_to_dir(
    raw: &[u8],
    fallback_name: Option<&str>,
    target_dir: &Path,
    scope: SkillScope,
    force: bool,
) -> Result<InstalledSkill, SkillInstallError> {
    let mut skill = validate_skill_for_install(raw, fallback_name)?;
    fs::create_dir_all(target_dir)?;
    let target_path = target_dir.join(format!("{}.md", skill.name));
    let existed = target_path.exists();
    if existed && !force {
        return Err(SkillInstallError::AlreadyExists {
            name: skill.name,
            path: target_path,
        });
    }
    atomic_write(&target_path, raw)?;
    skill.source = target_path.clone();
    skill.origin = match scope {
        SkillScope::Global => SkillSource::GlobalOpenmi,
        SkillScope::Project => SkillSource::ProjectOpenmi,
    };
    Ok(InstalledSkill {
        skill,
        path: target_path,
        scope,
        overwritten: existed,
    })
}

/// Install a skill from either a local `.md` file path or an `https://` URL.
/// Rejects `http://` and non-`.md` local files. Never executes anything during install.
pub async fn install_skill_from_source(
    source: &str,
    scope: SkillScope,
    workspace_root: &Path,
    force: bool,
) -> Result<InstalledSkill, SkillInstallError> {
    let target_dir = skill_target_dir(scope, workspace_root)?;
    install_skill_from_source_to_dir(source, &target_dir, scope, force).await
}

/// Testable variant of `install_skill_from_source` writing into an explicit directory.
pub async fn install_skill_from_source_to_dir(
    source: &str,
    target_dir: &Path,
    scope: SkillScope,
    force: bool,
) -> Result<InstalledSkill, SkillInstallError> {
    let trimmed = source.trim();
    if trimmed.is_empty() {
        return Err(SkillInstallError::UnsupportedSource(source.to_string()));
    }

    if let Some(rest) = trimmed.strip_prefix("https://") {
        if rest.is_empty() {
            return Err(SkillInstallError::UnsupportedSource(source.to_string()));
        }
        let fallback_name = fallback_name_from_url(trimmed);
        let bytes = fetch_https_skill_bytes(trimmed).await?;
        return install_skill_bytes_to_dir(&bytes, fallback_name.as_deref(), target_dir, scope, force);
    }

    // Reject http:// or any other URL scheme.
    if trimmed.contains("://") || trimmed.to_ascii_lowercase().starts_with("http:") {
        return Err(SkillInstallError::UnsupportedSource(source.to_string()));
    }

    // Local `.md` file only.
    let local_path = Path::new(trimmed);
    if !is_markdown_path(local_path) {
        return Err(SkillInstallError::UnsupportedSource(source.to_string()));
    }
    let meta = fs::metadata(local_path)
        .map_err(|_| SkillInstallError::FileNotFound(trimmed.to_string()))?;
    if !meta.is_file() {
        return Err(SkillInstallError::FileNotFound(trimmed.to_string()));
    }
    if meta.len() as usize > MAX_SKILL_BYTES {
        return Err(SkillInstallError::TooLarge {
            actual: meta.len() as usize,
            max: MAX_SKILL_BYTES,
        });
    }
    let bytes = fs::read(local_path)?;
    let fallback_name = local_path
        .file_stem()
        .and_then(|s| s.to_str())
        .map(|s| s.to_ascii_lowercase());
    install_skill_bytes_to_dir(&bytes, fallback_name.as_deref(), target_dir, scope, force)
}

fn fallback_name_from_url(url: &str) -> Option<String> {
    let without_query = url.split(['?', '#']).next()?;
    let last_seg = without_query.rsplit('/').next()?;
    if last_seg.to_ascii_lowercase().ends_with(".md") {
        let stem = &last_seg[..last_seg.len() - 3];
        let cleaned = stem.trim().to_ascii_lowercase();
        if !cleaned.is_empty() {
            return Some(cleaned);
        }
    }
    None
}

async fn fetch_https_skill_bytes(url: &str) -> Result<Vec<u8>, SkillInstallError> {
    let policy = Policy::custom(|attempt| {
        if attempt.previous().len() >= 5 {
            attempt.error("too many redirects")
        } else if attempt.url().scheme() != "https" {
            attempt.error("redirect to non-HTTPS URL is blocked")
        } else {
            attempt.follow()
        }
    });

    let client = reqwest::Client::builder()
        .redirect(policy)
        .timeout(std::time::Duration::from_secs(20))
        .user_agent(concat!("openmi-cli/", env!("CARGO_PKG_VERSION")))
        .build()
        .map_err(|e| SkillInstallError::Network(e.to_string()))?;

    let mut resp = client
        .get(url)
        .send()
        .await
        .map_err(|e| SkillInstallError::Network(e.to_string()))?;

    if !resp.status().is_success() {
        return Err(SkillInstallError::Network(format!(
            "HTTP {} from {url}",
            resp.status()
        )));
    }
    if resp.url().scheme() != "https" {
        return Err(SkillInstallError::UnsupportedSource(
            resp.url().to_string(),
        ));
    }
    if let Some(len) = resp.content_length() {
        if len as usize > MAX_SKILL_BYTES {
            return Err(SkillInstallError::TooLarge {
                actual: len as usize,
                max: MAX_SKILL_BYTES,
            });
        }
    }

    let mut buf = Vec::new();
    while let Some(chunk) = resp
        .chunk()
        .await
        .map_err(|e| SkillInstallError::Network(e.to_string()))?
    {
        if buf.len() + chunk.len() > MAX_SKILL_BYTES {
            return Err(SkillInstallError::TooLarge {
                actual: buf.len() + chunk.len(),
                max: MAX_SKILL_BYTES,
            });
        }
        buf.extend_from_slice(&chunk);
    }
    Ok(buf)
}

/// Remove an installed skill by name from the given scope.
pub fn remove_skill(
    name: &str,
    scope: SkillScope,
    workspace_root: &Path,
) -> Result<PathBuf, SkillInstallError> {
    let target_dir = skill_target_dir(scope, workspace_root)?;
    remove_skill_from_dir(name, &target_dir, scope)
}

/// Testable variant removing a skill file from an explicit directory.
pub fn remove_skill_from_dir(
    name: &str,
    target_dir: &Path,
    scope: SkillScope,
) -> Result<PathBuf, SkillInstallError> {
    let cleaned = name.trim().trim_start_matches('/').to_ascii_lowercase();
    if !is_valid_install_skill_name(&cleaned) {
        return Err(SkillInstallError::InvalidName(name.to_string()));
    }
    let direct = target_dir.join(format!("{cleaned}.md"));
    if direct.is_file() {
        fs::remove_file(&direct)?;
        return Ok(direct);
    }
    // Also check if another .md file in target_dir declares `name: <cleaned>` in frontmatter.
    if let Ok(entries) = fs::read_dir(target_dir) {
        for entry in entries.flatten() {
            let p = entry.path();
            if p.is_file() && is_markdown_path(&p) {
                if let Ok(raw) = fs::read_to_string(&p) {
                    if let Some(skill) = parse_skill_markdown(&raw, &p) {
                        if skill.name.eq_ignore_ascii_case(&cleaned) {
                            fs::remove_file(&p)?;
                            return Ok(p);
                        }
                    }
                }
            }
        }
    }
    Err(SkillInstallError::NotFound(
        cleaned,
        scope.label().to_string(),
    ))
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
    fn parses_yaml_frontmatter_and_expands_skill() {
        let md = r#"---
name: review
description: "Review recent git changes for bugs"
allowed_tools: [read_file, grep, glob]
---
Inspect the diff and report any correctness or security issues.
"#;
        let skill = parse_skill_markdown(md, Path::new("review.md")).unwrap();
        assert_eq!(skill.name, "review");
        assert_eq!(skill.description, "Review recent git changes for bugs");
        assert_eq!(
            skill.allowed_tools,
            Some(vec!["read_file".into(), "grep".into(), "glob".into()])
        );
        let expanded = skill.expand_prompt(Some("focus on auth"));
        assert!(expanded.contains("[Skill: /review]"));
        assert!(expanded.contains("focus on auth"));
    }

    #[test]
    fn expands_arguments_placeholder_in_place() {
        let md = "---\nname: fix\ndescription: Fix an issue\n---\nFix $ARGUMENTS carefully.\n";
        let skill = parse_skill_markdown(md, Path::new("fix.md")).unwrap();
        let expanded = skill.expand_prompt(Some("login bug"));
        assert_eq!(expanded, "[Skill: /fix]\n\nFix login bug carefully.");
    }

    #[test]
    fn parses_yaml_list_allowed_tools_from_directory() {
        let tmp = tempfile::tempdir().unwrap();
        let skills_dir = tmp.path().join(".openmi/skills");
        fs::create_dir_all(&skills_dir).unwrap();
        fs::write(
            skills_dir.join("debug.md"),
            "---\ndescription: Debug failing tests\nallowed_tools:\n  - read_file\n  - run_command\n---\nReproduce and fix the failing test.\n",
        )
        .unwrap();

        let loaded = load_skills_from_dir(&skills_dir);
        assert_eq!(loaded.len(), 1);
        assert_eq!(loaded[0].name, "debug");
        assert_eq!(
            loaded[0].allowed_tools,
            Some(vec!["read_file".into(), "run_command".into()])
        );
    }

    #[test]
    fn precedence_and_trust_gating_for_openmi_and_claude_skills() {
        let tmp = tempfile::tempdir().unwrap();
        let ws = tmp.path().join("ws");
        let global_openmi = tmp.path().join("global_openmi_skills");
        let global_claude = tmp.path().join("global_claude");

        fs::create_dir_all(ws.join(".openmi/skills")).unwrap();
        fs::create_dir_all(ws.join(".claude/commands/git")).unwrap();
        fs::create_dir_all(ws.join(".claude/skills/deploy")).unwrap();
        fs::create_dir_all(&global_openmi).unwrap();
        fs::create_dir_all(global_claude.join("commands")).unwrap();
        fs::create_dir_all(global_claude.join("skills")).unwrap();

        // Same name `shared` in all four places -> project .openmi must win when trusted.
        fs::write(
            global_claude.join("commands/shared.md"),
            "---\ndescription: global claude\n---\nGC\n",
        )
        .unwrap();
        fs::write(
            global_openmi.join("shared.md"),
            "---\ndescription: global openmi\n---\nGO\n",
        )
        .unwrap();
        fs::write(
            ws.join(".claude/skills/shared.md"),
            "---\ndescription: project claude\n---\nPC\n",
        )
        .unwrap();
        fs::write(
            ws.join(".openmi/skills/shared.md"),
            "---\ndescription: project openmi\n---\nPO\n",
        )
        .unwrap();

        // Nested Claude command + SKILL.md directory skill
        fs::write(
            ws.join(".claude/commands/git/commit.md"),
            "Write a conventional commit for $ARGUMENTS\n",
        )
        .unwrap();
        fs::write(
            ws.join(".claude/skills/deploy/SKILL.md"),
            "---\ndescription: Deploy app\n---\nDeploy steps\n",
        )
        .unwrap();

        // Global-only Claude skill
        fs::write(
            global_claude.join("skills/gc-only.md"),
            "---\ndescription: Global claude only\n---\nGC only\n",
        )
        .unwrap();

        // Trusted: all 4 sources merged with project .openmi > project .claude > global Openmi > global Claude
        let trusted = load_merged_skills_from_dirs(
            &ws,
            true,
            Some(&global_openmi),
            Some(&global_claude),
        );
        let shared = trusted.iter().find(|s| s.name == "shared").unwrap();
        assert_eq!(shared.origin, SkillSource::ProjectOpenmi);
        assert_eq!(shared.body, "PO");

        let commit = trusted.iter().find(|s| s.name == "git:commit").unwrap();
        assert_eq!(commit.origin, SkillSource::ProjectClaude);
        assert!(commit.description.contains("conventional commit"));

        let deploy = trusted.iter().find(|s| s.name == "deploy").unwrap();
        assert_eq!(deploy.origin, SkillSource::ProjectClaude);

        // Untrusted: ZERO project skills/commands loaded, global Openmi beats global Claude
        let untrusted = load_merged_skills_from_dirs(
            &ws,
            false,
            Some(&global_openmi),
            Some(&global_claude),
        );
        assert!(untrusted.iter().all(|s| !s.origin.is_project()));
        let shared_untrusted = untrusted.iter().find(|s| s.name == "shared").unwrap();
        assert_eq!(shared_untrusted.origin, SkillSource::GlobalOpenmi);
        assert_eq!(shared_untrusted.body, "GO");
        assert!(untrusted.iter().any(|s| s.name == "gc-only" && s.origin == SkillSource::GlobalClaude));
        assert!(untrusted.iter().all(|s| s.name != "git:commit" && s.name != "deploy"));
    }

    #[tokio::test]
    async fn install_local_md_validates_force_and_rejects_http_and_non_md() {
        let tmp = tempfile::tempdir().unwrap();
        let src_dir = tmp.path().join("src");
        let dst_dir = tmp.path().join("dst");
        fs::create_dir_all(&src_dir).unwrap();

        let good = src_dir.join("lint.md");
        fs::write(
            &good,
            "---\nname: lint\ndescription: Run linter checks\n---\nRun cargo clippy.\n",
        )
        .unwrap();

        // Local install succeeds
        let installed = install_skill_from_source_to_dir(
            good.to_str().unwrap(),
            &dst_dir,
            SkillScope::Project,
            false,
        )
        .await
        .unwrap();
        assert_eq!(installed.skill.name, "lint");
        assert!(!installed.overwritten);
        assert!(dst_dir.join("lint.md").is_file());

        // Second install without --force fails
        let err = install_skill_from_source_to_dir(
            good.to_str().unwrap(),
            &dst_dir,
            SkillScope::Project,
            false,
        )
        .await
        .unwrap_err();
        assert!(matches!(err, SkillInstallError::AlreadyExists { .. }));

        // With --force succeeds
        let overwritten = install_skill_from_source_to_dir(
            good.to_str().unwrap(),
            &dst_dir,
            SkillScope::Project,
            true,
        )
        .await
        .unwrap();
        assert!(overwritten.overwritten);

        // Reject http:// URLs
        let http_err = install_skill_from_source_to_dir(
            "http://example.com/skill.md",
            &dst_dir,
            SkillScope::Global,
            false,
        )
        .await
        .unwrap_err();
        assert!(matches!(http_err, SkillInstallError::UnsupportedSource(_)));

        // Reject non-.md local file
        let bad_ext = src_dir.join("script.sh");
        fs::write(&bad_ext, "#!/bin/sh\necho hi\n").unwrap();
        let ext_err = install_skill_from_source_to_dir(
            bad_ext.to_str().unwrap(),
            &dst_dir,
            SkillScope::Global,
            false,
        )
        .await
        .unwrap_err();
        assert!(matches!(ext_err, SkillInstallError::UnsupportedSource(_)));

        // Reject missing description
        let no_desc = src_dir.join("nodesc.md");
        fs::write(&no_desc, "Just a body without frontmatter.\n").unwrap();
        let desc_err = install_skill_from_source_to_dir(
            no_desc.to_str().unwrap(),
            &dst_dir,
            SkillScope::Global,
            false,
        )
        .await
        .unwrap_err();
        assert!(matches!(desc_err, SkillInstallError::InvalidDescription));

        // Reject oversized file (> 64 KiB)
        let huge = vec![b'a'; MAX_SKILL_BYTES + 1];
        let size_err = validate_skill_for_install(&huge, Some("huge")).unwrap_err();
        assert!(matches!(size_err, SkillInstallError::TooLarge { .. }));

        // Remove works
        let removed = remove_skill_from_dir("lint", &dst_dir, SkillScope::Project).unwrap();
        assert!(!removed.exists());
    }
}
