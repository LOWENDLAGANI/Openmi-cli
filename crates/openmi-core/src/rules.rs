use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};

/// Priority-ordered rule filenames checked in workspace roots and subfolders.
pub const RULE_FILENAMES: &[&str] = &["OPENMI.md", "CLAUDE.md", "AGENTS.md"];

const MAX_INCLUDE_DEPTH: usize = 5;
const MAX_EXPANDED_BYTES: usize = 128 * 1024;

/// Load a rule file and recursively expand `@path` include lines.
///
/// An include directive is a line (outside fenced code blocks) whose trimmed content starts
/// with `@` followed by a relative file path (for example `@docs/style.md` or `@./rules.md`).
/// Expansion is cycle-safe, depth-limited, size-capped, and (when `root_boundary` is `Some`)
/// confined to files inside `root_boundary`.
pub fn load_rule_file_with_includes(path: &Path, root_boundary: Option<&Path>) -> Option<String> {
    let canonical = fs::canonicalize(path).ok()?;
    let boundary = root_boundary.and_then(|b| fs::canonicalize(b).ok());
    if let Some(ref b) = boundary {
        if !canonical.starts_with(b) {
            return None;
        }
    }
    let mut visited = HashSet::new();
    let mut total_bytes = 0usize;
    let expanded = expand_file_recursive(&canonical, boundary.as_deref(), 0, &mut visited, &mut total_bytes)?;
    let trimmed = expanded.trim().to_string();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed)
    }
}

/// Find and load the highest-priority rule file (`OPENMI.md`, `CLAUDE.md`, `AGENTS.md`) in `dir`.
pub fn load_rules_in_dir(dir: &Path, root_boundary: Option<&Path>) -> Option<(PathBuf, String)> {
    for filename in RULE_FILENAMES {
        let candidate = dir.join(filename);
        if candidate.is_file() {
            if let Some(content) = load_rule_file_with_includes(&candidate, root_boundary) {
                return Some((candidate, content));
            }
        }
    }
    None
}

/// Discover unseen subfolder rule files along the directory chain from `workspace_root` down to
/// `target_path` (excluding `workspace_root` itself, which is loaded at session start).
pub fn discover_subfolder_rules(
    workspace_root: &Path,
    target_path: &Path,
    already_loaded: &mut HashSet<PathBuf>,
) -> Vec<(PathBuf, String)> {
    let Ok(canon_root) = fs::canonicalize(workspace_root) else {
        return Vec::new();
    };
    let target_dir = if target_path.is_dir() {
        target_path.to_path_buf()
    } else {
        target_path.parent().unwrap_or(target_path).to_path_buf()
    };
    let Ok(canon_target) = fs::canonicalize(&target_dir) else {
        return Vec::new();
    };
    if !canon_target.starts_with(&canon_root) || canon_target == canon_root {
        return Vec::new();
    }

    // Collect ancestor directories strictly below workspace_root, outermost first.
    let mut dirs = Vec::new();
    let mut cur = canon_target.as_path();
    while cur != canon_root && cur.starts_with(&canon_root) {
        dirs.push(cur.to_path_buf());
        match cur.parent() {
            Some(p) => cur = p,
            None => break,
        }
    }
    dirs.reverse();

    let mut found = Vec::new();
    for dir in dirs {
        if let Some((rule_path, content)) = load_rules_in_dir(&dir, Some(&canon_root)) {
            let key = fs::canonicalize(&rule_path).unwrap_or(rule_path.clone());
            if already_loaded.insert(key) {
                found.push((rule_path, content));
            }
        }
    }
    found
}

fn expand_file_recursive(
    canonical_file: &Path,
    boundary: Option<&Path>,
    depth: usize,
    visited: &mut HashSet<PathBuf>,
    total_bytes: &mut usize,
) -> Option<String> {
    if depth > MAX_INCLUDE_DEPTH || !visited.insert(canonical_file.to_path_buf()) {
        return None;
    }
    let raw = fs::read_to_string(canonical_file).ok()?;
    let parent_dir = canonical_file.parent().unwrap_or(canonical_file);

    let mut out = String::new();
    let mut in_code_fence = false;

    for line in raw.lines() {
        let trimmed = line.trim();
        if trimmed.starts_with("```") {
            in_code_fence = !in_code_fence;
            append_capped(&mut out, line, total_bytes);
            append_capped(&mut out, "\n", total_bytes);
            continue;
        }

        if !in_code_fence {
            if let Some(include_rel) = parse_include_directive(trimmed) {
                let candidate = parent_dir.join(include_rel);
                if let Ok(canon_inc) = fs::canonicalize(&candidate) {
                    let allowed = boundary.map_or(true, |b| canon_inc.starts_with(b));
                    if allowed && canon_inc.is_file() {
                        if let Some(included) = expand_file_recursive(
                            &canon_inc,
                            boundary,
                            depth + 1,
                            visited,
                            total_bytes,
                        ) {
                            append_capped(&mut out, &included, total_bytes);
                            if !included.ends_with('\n') {
                                append_capped(&mut out, "\n", total_bytes);
                            }
                            continue;
                        }
                    }
                }
            }
        }

        append_capped(&mut out, line, total_bytes);
        append_capped(&mut out, "\n", total_bytes);
        if *total_bytes >= MAX_EXPANDED_BYTES {
            break;
        }
    }

    visited.remove(canonical_file);
    Some(out)
}

fn parse_include_directive(trimmed_line: &str) -> Option<&str> {
    let rest = trimmed_line.strip_prefix('@')?;
    let path = rest.trim();
    if path.is_empty() || path.contains(char::is_whitespace) || path.contains('@') {
        return None;
    }
    // Avoid mistaking plain handle mentions like `@alice` without path separator or extension
    if !path.contains('/') && !path.contains('\\') && !path.contains('.') {
        return None;
    }
    Some(path)
}

fn append_capped(out: &mut String, s: &str, total_bytes: &mut usize) {
    if *total_bytes >= MAX_EXPANDED_BYTES {
        return;
    }
    let remaining = MAX_EXPANDED_BYTES - *total_bytes;
    if s.len() <= remaining {
        out.push_str(s);
        *total_bytes += s.len();
    } else {
        let mut end = remaining;
        while end > 0 && !s.is_char_boundary(end) {
            end -= 1;
        }
        out.push_str(&s[..end]);
        *total_bytes += end;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn expands_at_path_includes_and_prevents_cycles() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        fs::create_dir_all(root.join("docs")).unwrap();
        fs::write(
            root.join("OPENMI.md"),
            "# Main Rules\n@docs/style.md\n```\n@docs/not_expanded.md\n```\nDone.\n",
        )
        .unwrap();
        fs::write(
            root.join("docs/style.md"),
            "Use rustfmt.\n@../OPENMI.md\n",
        )
        .unwrap();
        fs::write(root.join("docs/not_expanded.md"), "SHOULD NOT APPEAR").unwrap();

        let content = load_rule_file_with_includes(&root.join("OPENMI.md"), Some(root)).unwrap();
        assert!(content.contains("# Main Rules"));
        assert!(content.contains("Use rustfmt."));
        assert!(content.contains("@docs/not_expanded.md"));
        assert!(!content.contains("SHOULD NOT APPEAR"));
        assert!(content.contains("Done."));
    }

    #[test]
    fn discovers_subfolder_rules_once_per_session() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        fs::create_dir_all(root.join("packages/api/src")).unwrap();
        fs::write(root.join("OPENMI.md"), "Root rules").unwrap();
        fs::write(root.join("packages/CLAUDE.md"), "Packages rules").unwrap();
        fs::write(root.join("packages/api/AGENTS.md"), "API rules").unwrap();
        fs::write(root.join("packages/api/src/lib.rs"), "pub fn f() {}").unwrap();

        let mut loaded = HashSet::new();
        let first = discover_subfolder_rules(
            root,
            &root.join("packages/api/src/lib.rs"),
            &mut loaded,
        );
        assert_eq!(first.len(), 2);
        assert!(first[0].1.contains("Packages rules"));
        assert!(first[1].1.contains("API rules"));

        // Second call returns nothing (already loaded)
        let second = discover_subfolder_rules(
            root,
            &root.join("packages/api/src/lib.rs"),
            &mut loaded,
        );
        assert!(second.is_empty());
    }
}
