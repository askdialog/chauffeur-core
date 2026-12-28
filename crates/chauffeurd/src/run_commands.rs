//! The commands that run a workspace's repos, behind its header's Run button
//! (docs/adr/run-button-replaces-processes.md): each repo's run scripts, its own and the user's, and
//! how one more is kept, typed by the user or proposed by an agent, for them or for the team.

use std::path::{Path, PathBuf};

use chauffeur_protocol::client::{KeepFor, RunCommand, SaveRunCommandParams};
use chauffeur_protocol::model::WorkspaceState;
use toml_edit::{DocumentMut, Item, Table, value};

use crate::conductor::implicit_table;
use crate::settings::{RepoSettings, RunScript};
use crate::workspaces::read_only;
use crate::{Daemon, Error, Result};

const COMMAND_MAX: usize = 4_000;
const NAME_MAX: usize = 40;

/// The run commands a repo's settings give.
pub fn of(repo: &str, settings: &RepoSettings) -> Vec<RunCommand> {
    let default = settings.default_run().map(|script| &script.name);
    let commands = settings.run.iter().map(|script| RunCommand {
        repo: repo.to_string(),
        name: script.name.clone(),
        command: script.command.clone(),
        default: default == Some(&script.name),
        keep: if script.own {
            KeepFor::Me
        } else {
            KeepFor::Team
        },
    });
    commands.collect()
}

/// Keeps a run command in the user's `settings.toml` or in the repo's, in the workspace's worktree,
/// for the user to commit with the rest.
pub fn save(d: &Daemon, params: &SaveRunCommandParams) -> Result<RunCommand> {
    let row = d.workspaces.row(&params.workspace)?;
    read_only(&row, "it runs no script")?;
    if row.state != WorkspaceState::Ready {
        return Err(Error::Conflict(format!(
            "{} is {}",
            row.slug,
            row.state.as_str()
        )));
    }
    let worktree = d.workspaces.worktree_of(&row, &params.repo)?;
    let (clone, folder) = (Path::new(&worktree.clone_path), Path::new(&worktree.path));
    let read = || d.workspaces.repo_settings(&worktree.repo, clone, folder);
    let settings = read()?;
    let command = checked_command(&params.command)?;
    let name = match params.name.as_deref().map(str::trim) {
        Some(name) if !name.is_empty() => checked_name(name)?,
        _ => name_for(command, &settings.run),
    };
    let first = settings.default_run();
    match params.keep {
        KeepFor::Me => d
            .settings
            .update(|doc| {
                let repos = implicit_table(doc.as_table_mut(), "repos");
                let own = implicit_table(repos, &worktree.repo);
                put(implicit_table(own, "scripts"), &name, command, first);
            })
            .map_err(|error| Error::BadRequest(format!("{error:#}")))?,
        KeepFor::Team => {
            let (team, _) = RepoSettings::committed(clone, folder)?;
            put_in_repo(folder, &name, command, &team)?;
        }
    }
    let saved = of(&worktree.repo, &read()?);
    let saved = saved.into_iter().find(|saved| saved.name == name);
    // Another layer may win over the one written.
    saved
        .filter(|saved| saved.command == command)
        .ok_or_else(|| {
            Error::Conflict(format!(
                "{name} was saved, but another setting of {} says otherwise and wins: look for it in \
                 {} and in {}",
                worktree.repo,
                d.settings.path().display(),
                clone.join(".chauffeur/settings.local.toml").display()
            ))
        })
}

/// The settings file of a worktree's repo, from the workspace's folder.
pub fn file_in(worktree: &str) -> String {
    // A repo renamed since keeps its folder.
    let folder = Path::new(worktree).file_name().unwrap_or_default();
    format!("{}/.chauffeur/settings.toml", folder.to_string_lossy())
}

fn checked_command(command: &str) -> Result<&str> {
    let command = command.trim();
    if command.is_empty() {
        return Err(Error::BadRequest("the run command is empty".into()));
    }
    let odd = |c: char| c.is_control() && c != '\n' && c != '\t';
    if command.len() > COMMAND_MAX || command.contains(odd) {
        return Err(Error::BadRequest(format!(
            "a run command is plain text of at most {COMMAND_MAX} characters"
        )));
    }
    Ok(command)
}

fn checked_name(name: &str) -> Result<String> {
    let plain = |c: char| c.is_ascii_alphanumeric() || "-_.".contains(c);
    if name.len() > NAME_MAX || !name.chars().all(plain) {
        return Err(Error::BadRequest(format!(
            "“{name}” cannot name a run command: letters, digits, `-`, `_` and `.` only, {NAME_MAX} at most"
        )));
    }
    Ok(name.to_string())
}

/// `dev` for a repo's first command, else after what it runs, `admin` for `npm run admin` as for
/// `PORT=3000 yarn admin`: one that no other command has.
fn name_for(command: &str, taken: &[RunScript]) -> String {
    if let Some(same) = taken.iter().find(|script| script.command == command) {
        return same.name.clone();
    }
    // What comes before says where and how it runs, not what.
    let last = command.rsplit("&&").next().unwrap_or(command);
    let mut words = last
        .split_whitespace()
        .skip_while(|word| word.contains('=') || *word == "exec");
    let program = words.next();
    let rest: Vec<&str> = words.collect();
    let script = rest
        .iter()
        .skip_while(|word| **word != "run")
        .skip(1)
        .find(|word| !word.starts_with('-'));
    let plain = |word: &&&str| {
        word.starts_with(|c: char| c.is_ascii_alphanumeric())
            && !word.contains(|c: char| !(c.is_ascii_alphanumeric() || "-_:".contains(c)))
            && **word != "run"
    };
    let runs = match script.or(rest.first().filter(plain)).copied().or(program) {
        Some(runs) if !taken.is_empty() => runs.rsplit('/').next().unwrap_or(runs),
        _ => "dev",
    };
    let plain: String = runs
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '_' {
                c
            } else {
                '-'
            }
        })
        .take(NAME_MAX - 4)
        .collect();
    let name = match plain.trim_matches('-') {
        "" => "dev",
        name => name,
    };
    let is_free = |name: &String| !taken.iter().any(|script| &script.name == name);
    std::iter::once(name.to_string())
        .chain((2..).map(|n| format!("{name}-{n}")))
        .find(is_free)
        .expect("a number not taken")
}

/// Sets `[scripts.run.<name>]`, given `[scripts]`. `first` is the one that runs when none is named: it
/// stays so whatever the new one is called, for they are read in alphabetical order.
fn put(scripts: &mut Table, name: &str, command: &str, first: Option<&RunScript>) {
    // `run = "…"` is the one script `run`: it stays the first beside the new one.
    if let Some(alone) = scripts.get("run").and_then(Item::as_str).map(String::from) {
        scripts.remove("run");
        let only = implicit_table(implicit_table(scripts, "run"), "run");
        only.insert("command", value(alone));
        only.insert("default", value(true));
    }
    let run = implicit_table(scripts, "run");
    implicit_table(run, name).insert("command", value(command));
    let first = match first {
        Some(first) if first.name == name => return,
        Some(first) => first.name.as_str(),
        None => name,
    };
    // One of another file is left as it is.
    if let Some(script) = run.get_mut(first).and_then(Item::as_table_like_mut)
        && script.get("default").and_then(Item::as_bool) != Some(true)
    {
        script.insert("default", value(true));
    }
}

/// Sets a run script in the settings file of the repo checked out in `worktree`, made when missing;
/// `team` is what the repo's files say so far.
fn put_in_repo(worktree: &Path, name: &str, command: &str, team: &RepoSettings) -> Result<()> {
    let folder = worktree.join(".chauffeur");
    let file: PathBuf = folder.join("settings.toml");
    // An agent could have made one of them a link to a file of the user's.
    for path in [worktree, &folder, &file] {
        if path.symlink_metadata().is_ok_and(|meta| meta.is_symlink()) {
            return Err(Error::Conflict(format!(
                "{} is a symlink: refused",
                path.display()
            )));
        }
    }
    let text = match std::fs::read_to_string(&file) {
        Ok(text) => text,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => String::new(),
        Err(error) => return Err(error.into()),
    };
    let mut document: DocumentMut = text.parse().map_err(|error| {
        Error::BadRequest(format!(
            "{} is not valid TOML: fix it first ({error})",
            file.display()
        ))
    })?;
    let scripts = implicit_table(document.as_table_mut(), "scripts");
    let first = team.default_run();
    if !scripts.contains_key("run") {
        // The file now says every run script of the repo: those it had elsewhere (Conductor's file)
        // come along.
        for script in &team.run {
            put(scripts, &script.name, &script.command, first);
        }
    }
    put(scripts, name, command, first);
    std::fs::create_dir_all(&folder)?;
    std::fs::write(&file, document.to_string())?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn script(name: &str, command: &str, own: bool) -> RunScript {
        RunScript {
            name: name.into(),
            command: command.into(),
            default: false,
            own,
        }
    }

    #[test]
    fn a_command_is_named_after_what_it_runs_but_a_repos_first() {
        let taken = [script("dev", "npm run dev", false)];
        assert_eq!(name_for("npm run dev -- --port 1", &[]), "dev");
        for (command, name) in [
            ("npm run admin -- --port $CHAUFFEUR_PORT", "admin"),
            ("pnpm --filter web run --silent dev:web", "dev-web"),
            ("npm run dev -- --host", "dev-2"),
            // The same again is no other command.
            ("npm run dev", "dev"),
            ("./bin/server --watch", "server"),
            ("PORT=$CHAUFFEUR_PORT yarn storybook", "storybook"),
            ("cd web && npm start -- --open", "start"),
            ("exec python3 -m http.server $CHAUFFEUR_PORT", "python3"),
            ("node server.js", "node"),
            ("caddy run", "caddy"),
            ("run", "run"),
            ("%%%", "dev-2"),
        ] {
            assert_eq!(name_for(command, &taken), name, "{command}");
        }
    }

    #[test]
    fn a_name_or_a_command_that_settings_could_not_hold_is_refused() {
        assert_eq!(checked_name("dev.web-2").unwrap(), "dev.web-2");
        for name in ["dev web", "dev:web", "é", &"x".repeat(41)] {
            assert!(checked_name(name).is_err(), "{name}");
        }
        assert_eq!(checked_command("  npm start\n").unwrap(), "npm start");
        assert_eq!(
            checked_command("cd web\nnpm start").unwrap(),
            "cd web\nnpm start"
        );
        for command in ["  ", "npm\u{7} start", &"x".repeat(4_001)] {
            assert!(checked_command(command).is_err(), "{command:?}");
        }
    }

    #[test]
    fn a_command_joins_the_scripts_written_by_hand_which_stay_as_they_are() {
        let mut document: DocumentMut = r#"# Ours.
[scripts]
setup = "npm ci" # quick

[scripts.run.dev]
command = "npm run dev"
default = true
"#
        .parse()
        .unwrap();
        let scripts = implicit_table(document.as_table_mut(), "scripts");
        let dev = script("dev", "npm run dev", false);
        put(scripts, "admin", "npm run admin", Some(&dev));
        let changed = "npm run dev -- --port $CHAUFFEUR_PORT";
        put(scripts, "dev", changed, Some(&dev));
        assert_eq!(
            document.to_string(),
            r#"# Ours.
[scripts]
setup = "npm ci" # quick

[scripts.run.dev]
command = "npm run dev -- --port $CHAUFFEUR_PORT"
default = true

[scripts.run.admin]
command = "npm run admin"
"#
        );
        // One written alone, as Conductor's, stays the first.
        let worktree = tempfile::tempdir().unwrap();
        let folder = worktree.path().join(".chauffeur");
        std::fs::create_dir(&folder).unwrap();
        std::fs::write(
            folder.join("settings.toml"),
            "[scripts]\nrun = \"npm start\"\n",
        )
        .unwrap();
        let load = || RepoSettings::load(Path::new("/nowhere"), worktree.path(), None).unwrap();
        put_in_repo(worktree.path(), "admin", "npm run admin", &load()).unwrap();
        let settings = load();
        assert_eq!(settings.default_run().unwrap().command, "npm start");
        assert_eq!(settings.run.len(), 2);
    }

    #[test]
    fn the_command_a_repo_starts_with_stays_so_whatever_the_next_are_called() {
        let worktree = tempfile::tempdir().unwrap();
        let load = || RepoSettings::load(Path::new("/nowhere"), worktree.path(), None).unwrap();
        let put = |name: &str| put_in_repo(worktree.path(), name, "x", &load()).unwrap();
        put("dev");
        put("admin");
        assert_eq!(load().default_run().unwrap().name, "dev");
        // One written by hand, which does not say that it is the first.
        let file = worktree.path().join(".chauffeur/settings.toml");
        std::fs::write(&file, "[scripts.run]\nweb = { command = \"y\" }\n").unwrap();
        put("admin");
        assert_eq!(load().default_run().unwrap().name, "web");
        assert_eq!(load().run.len(), 2);
    }

    #[test]
    fn a_command_for_the_team_is_written_in_the_repos_own_file_and_nowhere_else() {
        let worktree = tempfile::tempdir().unwrap();
        let file = worktree.path().join(".chauffeur/settings.toml");
        let team = RepoSettings {
            run: vec![script("web", "npm run web", false)],
            ..Default::default()
        };
        put_in_repo(worktree.path(), "dev", "npm run dev", &team).unwrap();
        assert_eq!(
            std::fs::read_to_string(&file).unwrap(),
            "[scripts.run.web]\ncommand = \"npm run web\"\ndefault = true\n\n[scripts.run.dev]\ncommand = \"npm run dev\"\n"
        );
        std::fs::write(&file, "[scripts\n").unwrap();
        let refused = put_in_repo(worktree.path(), "dev", "x", &Default::default()).unwrap_err();
        assert!(refused.to_string().contains("not valid TOML"), "{refused}");

        // A link an agent put there is not followed.
        let elsewhere = worktree.path().join("elsewhere.toml");
        std::fs::write(&elsewhere, "").unwrap();
        std::fs::remove_file(&file).unwrap();
        std::os::unix::fs::symlink(&elsewhere, &file).unwrap();
        let refused = put_in_repo(worktree.path(), "dev", "x", &Default::default()).unwrap_err();
        assert!(refused.to_string().contains("symlink"), "{refused}");
        assert_eq!(std::fs::read_to_string(&elsewhere).unwrap(), "");
    }
}
