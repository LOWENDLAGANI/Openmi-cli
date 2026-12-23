use std::path::PathBuf;

use openmi_client::skills::{
    install_skill_from_source, load_merged_skills, remove_skill, SkillInstallError, SkillScope,
};

use crate::exit_codes::CliError;

fn resolve_cwd(cwd: Option<PathBuf>) -> Result<PathBuf, CliError> {
    match cwd {
        Some(p) => Ok(p),
        None => std::env::current_dir().map_err(|e| CliError::Other(e.into())),
    }
}

fn map_skill_error(err: SkillInstallError) -> CliError {
    match err {
        SkillInstallError::UnsupportedSource(_)
        | SkillInstallError::InvalidName(_)
        | SkillInstallError::InvalidDescription
        | SkillInstallError::EmptyBody
        | SkillInstallError::TooLarge { .. }
        | SkillInstallError::InvalidUtf8 => CliError::Usage(err.to_string()),
        other => CliError::Other(other.into()),
    }
}

/// `openmi skills list`
pub fn list(cwd: Option<PathBuf>, json: bool) -> Result<(), CliError> {
    let workdir = resolve_cwd(cwd)?;
    let skills = load_merged_skills(&workdir);

    if json {
        let payload: Vec<serde_json::Value> = skills
            .iter()
            .map(|s| {
                serde_json::json!({
                    "name": s.name,
                    "description": s.description,
                    "origin": s.origin.label(),
                    "source": s.source,
                    "allowed_tools": s.allowed_tools,
                })
            })
            .collect();
        println!(
            "{}",
            serde_json::to_string_pretty(&payload).map_err(|e| CliError::Other(e.into()))?
        );
        return Ok(());
    }

    if skills.is_empty() {
        println!("No skills loaded.");
        println!("Install one with: openmi skills install <file-or-https-url> [--project]");
        return Ok(());
    }

    for s in &skills {
        println!("/{:<20} [{}]  {}", s.name, s.origin.label(), s.description);
    }
    Ok(())
}

/// `openmi skills install <file-or-url> [--project] [--force]`
pub async fn install(
    source: String,
    project: bool,
    force: bool,
    cwd: Option<PathBuf>,
) -> Result<(), CliError> {
    let workdir = resolve_cwd(cwd)?;
    let scope = if project {
        SkillScope::Project
    } else {
        SkillScope::Global
    };
    let installed = install_skill_from_source(&source, scope, &workdir, force)
        .await
        .map_err(map_skill_error)?;
    let verb = if installed.overwritten {
        "Updated"
    } else {
        "Installed"
    };
    println!(
        "{verb} {} skill `/{}` -> {}",
        installed.scope.label(),
        installed.skill.name,
        installed.path.display()
    );
    println!("  Description: {}", installed.skill.description);
    Ok(())
}

/// `openmi skills remove <name> [--project]`
pub fn remove(name: String, project: bool, cwd: Option<PathBuf>) -> Result<(), CliError> {
    let workdir = resolve_cwd(cwd)?;
    let scope = if project {
        SkillScope::Project
    } else {
        SkillScope::Global
    };
    let removed = remove_skill(&name, scope, &workdir).map_err(map_skill_error)?;
    println!(
        "Removed {} skill `{}` ({})",
        scope.label(),
        name.trim_start_matches('/'),
        removed.display()
    );
    Ok(())
}
