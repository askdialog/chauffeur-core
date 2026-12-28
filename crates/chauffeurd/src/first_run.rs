//! The first launch (docs/adr/first-launch-in-three-steps.md): where someone new to Chauffeur is in
//! its three steps, kept here so that every window and restart agrees on it, and what their computer
//! already holds: clones of code, and conversations of Claude Code. Only an empty Chauffeur has one.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, SystemTime};

use chauffeur_protocol::first_run::{
    CodeFolder, FirstRunFolderParams, FirstRunFolderResult, FirstRunFound, FirstRunPhase,
    FirstRunReposParams, FirstRunSetParams, FirstRunState, FirstRunStep,
};
use serde::{Deserialize, Serialize};
use tokio::process::Command;

use crate::claudecode::{self, Conversation};
use crate::conductor::same_folder;
use crate::repos::{clone_holding, clones_under};
use crate::settings::expand_home;
use crate::{Daemon, Error, Result};

/// Where the store keeps it, from the making of its database on.
pub(crate) const KEY: &str = "first_run";

/// The system's own window to choose a folder: the first of these the PATH has. Each prints the
/// folder chosen, and fails when the user closes it.
const WINDOWS: &[(&str, &[&str])] = &[
    (
        "osascript",
        &[
            "-e",
            "activate",
            "-e",
            "POSIX path of (choose folder with prompt \"Choose a repo's folder\")",
        ],
    ),
    (
        "zenity",
        &[
            "--file-selection",
            "--directory",
            "--title=Choose a repo's folder",
        ],
    ),
    ("kdialog", &["--getexistingdirectory"]),
];
/// How long that window waits for the user.
const WINDOW_LIMIT: Duration = Duration::from_secs(600);

#[derive(Serialize, Deserialize, Default)]
#[serde(default)]
struct Record {
    step: FirstRunStep,
    later: bool,
    tips_closed: bool,
    /// This Chauffeur was in use before it was asked: nothing of a first launch ever shows. None
    /// until it is.
    in_use: Option<bool>,
}

/// Where the user is, decided for good the first time it is asked: only an empty Chauffeur (no
/// workspace, archived ones included, and no default repo) starts at the first step.
fn record(d: &Daemon) -> Result<Record> {
    let Some(kept) = d.store.kv_get(KEY)? else {
        // Its database is older than the first launch.
        return Ok(Record {
            in_use: Some(true),
            ..Record::default()
        });
    };
    let mut record: Record = serde_json::from_str(&kept)?;
    if record.in_use.is_none() {
        let used = d.store.has_workspaces()? || !d.settings.get().default_repos.is_empty();
        record.in_use = Some(used);
        keep(d, &record)?;
    }
    Ok(record)
}

fn keep(d: &Daemon, record: &Record) -> Result<()> {
    d.store.kv_set(KEY, &serde_json::to_string(record)?)
}

fn state(d: &Daemon, record: &Record) -> Result<FirstRunState> {
    let phase = if record.in_use == Some(true) {
        FirstRunPhase::Over
    } else if d.store.has_workspaces()? {
        match record.tips_closed {
            true => FirstRunPhase::Over,
            false => FirstRunPhase::Tips,
        }
    } else if record.later {
        FirstRunPhase::Later
    } else {
        FirstRunPhase::Steps
    };
    Ok(FirstRunState {
        phase,
        step: record.step,
        phone_paired: phase == FirstRunPhase::Tips && !d.remote.devices()?.devices.is_empty(),
    })
}

pub fn get(d: &Daemon) -> Result<FirstRunState> {
    // Even a read can write the initial decision.
    let _guard = d.first_run_lock.lock().unwrap();
    state(d, &record(d)?)
}

pub fn set(d: &Daemon, params: FirstRunSetParams) -> Result<FirstRunState> {
    let _guard = d.first_run_lock.lock().unwrap();
    let mut record = record(d)?;
    record.step = params.step.unwrap_or(record.step);
    record.later = params.later.unwrap_or(record.later);
    record.tips_closed |= params.tips_closed;
    keep(d, &record)?;
    state(d, &record)
}

pub async fn look(d: &Arc<Daemon>) -> Result<FirstRunFound> {
    let d = d.clone();
    // It opens thousands of folders.
    tokio::task::spawn_blocking(move || found(&d))
        .await
        .map_err(|error| Error::Internal(error.into()))?
}

fn found(d: &Daemon) -> Result<FirstRunFound> {
    let Some(home) = home(d) else {
        return Ok(FirstRunFound::default());
    };
    let conversations = claudecode::recent_conversations(d)?;
    let own = [d.paths.workspaces_dir.clone(), d.paths.repos_dir.clone()];
    let mut clones: BTreeMap<PathBuf, Option<SystemTime>> = clones_under(&home, &own)
        .into_iter()
        .map(|clone| (clone, None))
        .collect();
    for Conversation { clone, at, .. } in &conversations {
        // A home folder kept in git (dotfiles) is no code to work on.
        if !same_folder(clone, &home) {
            let talked = clones.entry(clone.clone()).or_default();
            *talked = (*talked).max(Some(*at));
        }
    }
    let mut folders: Vec<CodeFolder> = clones
        .iter()
        .filter_map(|(clone, talked)| d.repos.code_folder(clone, *talked))
        .collect();
    folders.sort_by(|a, b| b.worked_at.cmp(&a.worked_at).then(a.path.cmp(&b.path)));
    // Of several clones of a repo, the one last worked in.
    let mut seen = std::collections::HashSet::new();
    folders.retain(|folder| {
        let repo = folder.repo.as_ref().map(|repo| repo.to_lowercase());
        repo.is_none_or(|repo| seen.insert(repo))
    });
    Ok(FirstRunFound {
        folders,
        conversations: conversations.iter().filter(|c| c.importable).count() as u32,
    })
}

fn home(d: &Daemon) -> Option<PathBuf> {
    let home = d.shell_env.vars().get("HOME").map(PathBuf::from);
    home.filter(|home| home.is_absolute())
}

/// The repo in the folder the user names, or chooses in the system's own window.
pub async fn folder(d: &Arc<Daemon>, params: FirstRunFolderParams) -> Result<FirstRunFolderResult> {
    let chosen = match params.path.as_deref().map(str::trim) {
        Some(path) if !path.is_empty() => Some(expand_home(path)),
        _ => ask_for_a_folder(d).await?,
    };
    let Some(chosen) = chosen else {
        return Ok(FirstRunFolderResult { folder: None });
    };
    let named = chosen.display();
    if !chosen.is_dir() {
        return Err(Error::BadRequest(format!("There is no folder {named}")));
    }
    // By the path `look` gives it: no link, no `/` at the end.
    let chosen = chosen.canonicalize()?;
    let clone = clone_holding(&chosen).ok_or_else(|| {
        Error::BadRequest(format!(
            "{named} is not a git repo: choose the folder of one"
        ))
    })?;
    let folder = d.repos.code_folder(&clone, None).ok_or_else(|| {
        Error::BadRequest(format!(
            "{} has no commit yet: commit something there first",
            clone.display()
        ))
    })?;
    Ok(FirstRunFolderResult {
        folder: Some(folder),
    })
}

/// None when the user closed the window.
async fn ask_for_a_folder(d: &Daemon) -> Result<Option<PathBuf>> {
    let env = d.shell_env.vars();
    let window = WINDOWS
        .iter()
        .find_map(|(name, args)| Some((crate::github::find(&env, name)?, args)));
    let Some((window, args)) = window else {
        return Err(Error::Unavailable(
            "Chauffeur has no way to open a folder window here: paste the folder's path instead"
                .into(),
        ));
    };
    let mut command = Command::new(window);
    let command = command.args(*args).env_clear().envs(&env);
    let output = crate::github::output_within(command, WINDOW_LIMIT)
        .await
        .map_err(|error| {
            Error::Unavailable(format!(
                "The folder window did not open ({error}): paste the folder's path instead"
            ))
        })?;
    let chosen = String::from_utf8_lossy(&output.stdout).trim().to_string();
    if output.status.success() && !chosen.is_empty() {
        return Ok(Some(Path::new(&chosen).to_path_buf()));
    }
    // AppleScript's own "the user cancelled"; the others say nothing.
    let error = String::from_utf8_lossy(&output.stderr).trim().to_string();
    if error.is_empty() || error.contains("-128") {
        return Ok(None);
    }
    Err(Error::Unavailable(format!(
        "The folder window did not open ({error}): paste the folder's path instead"
    )))
}

pub async fn choose_repos(d: &Arc<Daemon>, params: FirstRunReposParams) -> Result<FirstRunState> {
    let account = d.github.status().await.account;
    let _guard = d.first_run_lock.lock().unwrap();
    let mut record = record(d)?;
    // Only the Code step sends this request. A second window may have moved on meanwhile.
    if record.step != FirstRunStep::Code || state(d, &record)?.phase != FirstRunPhase::Steps {
        return Err(Error::Conflict(
            "Setup changed in another window: return to “Your code” to choose repos again".into(),
        ));
    }
    d.repos.choose(&params.repos, account.as_deref())?;
    record.step = FirstRunStep::Start;
    keep(d, &record)?;
    state(d, &record)
}
