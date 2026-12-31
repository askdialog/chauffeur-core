//! Setup scripts that fail, which the clients say in the Inbox
//! (docs/adr/run-button-replaces-processes.md): each worktree's last failure is kept with its output,
//! until a setup of the same repo passes, in any workspace. Once the user has seen how it fails, it
//! is said no more as long as it fails that way. One of a folder that an agent opened for itself is
//! its agent's business (docs/adr/an-agents-folder-is-its-own-to-set-up.md): `chauffeur worktree`
//! tells it.

use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock};

use chauffeur_protocol::client::{ProcessInfo, SetupSeenParams};
use chauffeur_protocol::events::ProcessKind;
use chauffeur_protocol::model::{FailedSetup, WorktreeOrigin};
use regex::Regex;
use rusqlite::{Row, params};

use crate::store::WorktreeRow;
use crate::{Daemon, Result};

/// `kv` key prefix, by repo: the ways its setup fails that the user has seen, until it passes.
const SEEN: &str = "setup_seen:";
/// How many of its last lines tell why a setup failed.
const TAIL: usize = 3;
const LINE_CHARS: usize = 500;

/// A failure kept, and the worktree whose setup it is.
struct Kept {
    setup: ProcessInfo,
    worktree: PathBuf,
}

const COLUMNS: &str = "process_id, workspace_id, worktree, repo, name, command, exit_code, \
    started_at, ended_at, output";

fn kept(row: &Row) -> rusqlite::Result<Kept> {
    let output: String = row.get(9)?;
    Ok(Kept {
        setup: ProcessInfo {
            id: row.get(0)?,
            workspace_id: row.get(1)?,
            kind: ProcessKind::Setup,
            repo: Some(row.get(3)?),
            name: row.get(4)?,
            command: row.get(5)?,
            running: false,
            exit_code: row.get(6)?,
            tail: output.lines().map(String::from).collect(),
            started_at: Some(row.get(7)?),
            ended_at: Some(row.get(8)?),
            stopped: false,
            port_offset: None,
        },
        worktree: PathBuf::from(row.get::<_, String>(2)?),
    })
}

fn kept_of(d: &Daemon, column: &str, value: &str) -> Result<Vec<Kept>> {
    d.store.with(|c| {
        c.prepare_cached(&format!(
            "SELECT {COLUMNS} FROM failed_setups WHERE {column} = ?1 ORDER BY process_id"
        ))?
        .query_map([value], kept)?
        .collect()
    })
}

/// Keeps how a setup started in `worktree` ends, once it does.
pub fn follow(d: &Arc<Daemon>, setup: &ProcessInfo, worktree: &Path) {
    let (d, id, worktree) = (d.clone(), setup.id.clone(), worktree.to_path_buf());
    tokio::spawn(async move {
        let Some(setup) = d.procs.wait(&id).await else {
            return;
        };
        if let Err(error) = ended(&d, &setup, &worktree) {
            tracing::warn!(%error, setup = setup.name, "could not keep how a setup ended");
        }
    });
}

fn ended(d: &Daemon, setup: &ProcessInfo, worktree: &Path) -> Result<()> {
    let Some(repo) = setup.repo.as_deref() else {
        return Ok(());
    };
    let told: Vec<String> = if setup.exit_code == Some(0) {
        d.store.kv_delete(&format!("{SEEN}{repo}"))?;
        d.store.with(|c| {
            c.prepare("DELETE FROM failed_setups WHERE repo = ?1 RETURNING workspace_id")?
                .query_map([repo], |r| r.get(0))?
                .collect()
        })?
    } else {
        // One stopped by hand, or by an archive, failed at nothing: what was known of it stands.
        if !setup.stopped {
            keep(d, setup, repo, worktree)?;
        }
        vec![setup.workspace_id.clone()]
    };
    for workspace in told {
        d.workspaces.publish(&workspace);
    }
    Ok(())
}

fn keep(d: &Daemon, setup: &ProcessInfo, repo: &str, worktree: &Path) -> Result<()> {
    let worktree = worktree.to_string_lossy();
    d.store.with(|c| {
        c.execute("DELETE FROM failed_setups WHERE worktree = ?1", [&worktree])?;
        c.execute(
            &format!("INSERT INTO failed_setups ({COLUMNS}) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)"),
            params![
                setup.id,
                setup.workspace_id,
                worktree,
                repo,
                setup.name,
                setup.command,
                setup.exit_code,
                setup.started_at,
                setup.ended_at,
                setup.tail.join("\n"),
            ],
        )
    })?;
    Ok(())
}

/// The setups that failed in a workspace's own folders, but those the user has seen; `moved` gives
/// those of a workspace that runs on another machine, as it says them.
pub fn failed(
    d: &Daemon,
    workspace_id: &str,
    moved: Option<&[FailedSetup]>,
) -> Result<Vec<FailedSetup>> {
    let mut failed = match moved {
        Some(there) => there.to_vec(),
        None => {
            let mut here = kept_of(d, "workspace_id", workspace_id)?;
            // Most workspaces have none.
            if !here.is_empty() {
                let mut own = d.store.worktrees_of(workspace_id)?;
                own.retain(|w| !w.removed && w.origin == WorktreeOrigin::Workspace);
                here.retain(|kept| own.iter().any(|w| Path::new(&w.path) == kept.worktree));
            }
            here.into_iter().map(|kept| told(d, kept)).collect()
        }
    };
    if !failed.is_empty() {
        let mut unseen = Vec::new();
        for setup in failed {
            if !seen_ways(d, &setup.repo)?.contains(&way(&setup.command, setup.exit_code)) {
                unseen.push(setup);
            }
        }
        failed = unseen;
    }
    Ok(failed)
}

fn told(d: &Daemon, Kept { setup, worktree }: Kept) -> FailedSetup {
    FailedSetup {
        retrying: d
            .procs
            .running_setup(&setup.workspace_id, &worktree)
            .is_some(),
        process_id: setup.id,
        repo: setup.repo.unwrap_or_default(),
        command: setup.command,
        exit_code: setup.exit_code,
        started_at: setup.started_at.unwrap_or_default(),
        ended_at: setup.ended_at.unwrap_or_default(),
        tail: last_lines(&setup.tail),
    }
}

/// How a setup fails: what tells a failure the user has seen from another.
fn way(command: &str, exit_code: Option<i32>) -> String {
    let code = exit_code.map_or_else(|| "killed".into(), |code| code.to_string());
    format!("{code} {command}")
}

fn seen_ways(d: &Daemon, repo: &str) -> Result<Vec<String>> {
    let seen = d.store.kv_get(&format!("{SEEN}{repo}"))?;
    Ok(seen
        .and_then(|seen| serde_json::from_str(&seen).ok())
        .unwrap_or_default())
}

/// The user has seen how a repo's setup fails. Two workspaces may each fail their own way: this one
/// joins those seen before.
pub fn seen(d: &Daemon, params: &SetupSeenParams) -> Result<()> {
    let mut ways = seen_ways(d, &params.repo)?;
    let way = way(&params.command, params.exit_code);
    if !ways.contains(&way) {
        ways.push(way);
        let key = format!("{SEEN}{}", params.repo);
        d.store.kv_set(&key, &serde_json::to_string(&ways)?)?;
    }
    let mut told: Vec<String> = kept_of(d, "repo", &params.repo)?
        .into_iter()
        .map(|kept| kept.setup.workspace_id)
        .collect();
    told.extend(d.relay.remote_workspaces().into_iter().filter(|id| {
        let there = d.relay.remote_state(id);
        there.is_some_and(|state| state.failed_setups.iter().any(|s| s.repo == params.repo))
    }));
    told.sort();
    told.dedup();
    for workspace in told {
        d.workspaces.publish(&workspace);
    }
    Ok(())
}

/// A workspace's processes with the setups that failed before the daemon started again, whose
/// output it kept.
pub fn processes(d: &Daemon, workspace_id: &str) -> Result<Vec<ProcessInfo>> {
    let mut processes = d.procs.list(workspace_id);
    for Kept { setup, .. } in kept_of(d, "workspace_id", workspace_id)? {
        if !processes.iter().any(|process| process.id == setup.id) {
            processes.push(setup);
        }
    }
    processes.sort_by(|a, b| a.id.cmp(&b.id));
    Ok(processes)
}

/// The last setup of a worktree: none from before it was made, for one of its name was there.
pub fn last_of(d: &Daemon, worktree: &WorktreeRow) -> Result<Option<ProcessInfo>> {
    let path = Path::new(&worktree.path);
    let since =
        |setup: &ProcessInfo| setup.started_at.as_deref() >= Some(worktree.created_at.as_str());
    let here = |setup: &ProcessInfo| {
        setup.kind == ProcessKind::Setup
            && d.procs.directory(&setup.id).as_deref() == Some(path)
            && since(setup)
    };
    let ran = d.procs.list(&worktree.workspace_id);
    if let Some(setup) = ran.into_iter().filter(here).max_by(|a, b| a.id.cmp(&b.id)) {
        return Ok(Some(setup));
    }
    // From before the daemon started again.
    let kept = kept_of(d, "worktree", &worktree.path)?.pop();
    Ok(kept.map(|kept| kept.setup).filter(since))
}

/// A setup that ran, or runs, and its worktree.
pub fn find(d: &Daemon, process_id: &str) -> Result<Option<(ProcessInfo, PathBuf)>> {
    if let (Some(setup), Some(worktree)) = (d.procs.get(process_id), d.procs.directory(process_id))
    {
        return Ok(Some((setup, worktree)).filter(|(setup, _)| setup.kind == ProcessKind::Setup));
    }
    let kept = kept_of(d, "process_id", process_id)?.pop();
    Ok(kept.map(|kept| (kept.setup, kept.worktree)))
}

/// Nothing is left to set up in a folder that was removed.
pub fn forget_folder(d: &Daemon, worktree: &str) -> Result<()> {
    d.store
        .with(|c| c.execute("DELETE FROM failed_setups WHERE worktree = ?1", [worktree]))?;
    Ok(())
}

/// Nor in an archived workspace.
pub fn forget(d: &Daemon, workspace_id: &str) -> Result<()> {
    d.store.with(|c| {
        c.execute(
            "DELETE FROM failed_setups WHERE workspace_id = ?1",
            [workspace_id],
        )
    })?;
    Ok(())
}

/// The last lines that say something, as they read without a terminal's colours; without what a
/// package manager adds after them, unless it says all there is.
fn last_lines(output: &[String]) -> Vec<String> {
    static CODES: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)?|.)")
            .expect("valid regex")
    });
    // As `plainLine` and `AFTERWORD` of the app's `runCommands.ts`, for what a run command says last.
    static AFTERWORD: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(
            r"^\s*(npm (notice|warn)\b|npm (error|ERR!)\s*$|npm (error|ERR!) A complete log of this run|ELIFECYCLE\b|error Command failed with exit code|info Visit https://yarnpkg|error: script .* exited with code)",
        )
        .expect("valid regex")
    });
    let mut lines: Vec<String> = output
        .iter()
        .filter_map(|line| {
            let line = CODES.replace_all(line, "");
            // A progress bar writes over its line: what is left is the last it wrote.
            let line = line.trim_end().rsplit('\r').next().unwrap_or_default();
            let line: String = line
                .chars()
                .filter(|c| !c.is_control() || *c == '\t')
                .collect();
            (!line.trim().is_empty()).then(|| line.chars().take(LINE_CHARS).collect())
        })
        .collect();
    if lines.iter().any(|line| !AFTERWORD.is_match(line)) {
        lines.retain(|line| !AFTERWORD.is_match(line));
    }
    lines.split_off(lines.len().saturating_sub(TAIL))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_last_lines_read_without_colours_blanks_nor_progress() {
        let output = [
            "Using CPython 3.12.7",
            "\x1b[2K 10%\r 60%\r\x1b[32mResolved\x1b[0m 41 packages  ",
            "\x1b[31;1merror\x1b[0m: The requested interpreter is too old",
            "",
            "  \x1b[0m",
            "\x1b]8;;https://example.com\x07hint\x1b]8;;\x07: >=3.13",
        ]
        .map(String::from);
        assert_eq!(
            last_lines(&output),
            [
                "Resolved 41 packages",
                "error: The requested interpreter is too old",
                "hint: >=3.13"
            ]
        );
        assert!(last_lines(&[]).is_empty());
        let npm = [
            "npm error code ERESOLVE",
            "npm error While resolving: shop-web@1.0.0",
            "npm error",
            "npm error A complete log of this run can be found in: /tmp/debug.log",
            "npm notice New major version of npm available!",
        ]
        .map(String::from);
        assert_eq!(last_lines(&npm), npm[..2]);
        assert_eq!(last_lines(&npm[3..]), npm[3..]);
        assert_eq!(last_lines(&["x".repeat(900)])[0].len(), LINE_CHARS);
    }
}
