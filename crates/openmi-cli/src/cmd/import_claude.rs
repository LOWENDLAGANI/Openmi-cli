use std::path::PathBuf;

use openmi_client::claude_import::execute_claude_import;

use crate::exit_codes::CliError;

/// `openmi import-claude [--force] [--dry-run] [--cwd <dir>]`
pub fn execute(force: bool, dry_run: bool, cwd: Option<PathBuf>) -> Result<(), CliError> {
    let workdir = match cwd {
        Some(p) => p,
        None => std::env::current_dir().map_err(|e| CliError::Other(e.into()))?,
    };

    let report = execute_claude_import(&workdir, force, dry_run).map_err(CliError::Other)?;

    if report.plan.is_empty() {
        println!(
            "No Claude Code commands, skills, agents, settings, or .mcp.json found in {}.",
            workdir.display()
        );
        return Ok(());
    }

    println!("Claude Code items found in {}:", workdir.display());
    for item in &report.plan.items {
        let status = if item.target_exists {
            if force {
                "overwrite (--force)"
            } else {
                "skip (exists; use --force)"
            }
        } else {
            "copy"
        };
        println!(
            "  [{:<11}] {:<24} {} -> {} ({})",
            item.kind.label(),
            item.name,
            item.source_label,
            item.target_path
                .strip_prefix(&workdir)
                .unwrap_or(&item.target_path)
                .display(),
            status
        );
    }

    if dry_run {
        println!("\nDry run complete. No files were modified.");
        return Ok(());
    }

    if let Some(backup) = &report.backup_dir {
        println!("\nBackup created: {}", backup.display());
    }
    if !report.copied.is_empty() {
        println!("Copied/merged {} item(s):", report.copied.len());
        for line in &report.copied {
            println!("  + {line}");
        }
    }
    if !report.skipped.is_empty() {
        println!("Skipped {} existing item(s) (pass --force to overwrite):", report.skipped.len());
        for line in &report.skipped {
            println!("  - {line}");
        }
    }

    Ok(())
}
