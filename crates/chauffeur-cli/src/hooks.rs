//! Commands Chauffeur's generated workspace settings call from Claude Code hooks.

use std::collections::BTreeMap;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, SystemTime};

/// `chauffeur hook-run --repo <path> --shell <command>`: runs one repo's hook command from the
/// workspace root, as if the session had started in the repo. Tool hooks about files outside the
/// repo are skipped, so web's eslint never runs on an api file.
pub fn hook_run(repo: &Path, command: &str) -> anyhow::Result<i32> {
    let mut input = String::new();
    std::io::stdin().read_to_string(&mut input)?;
    let payload: serde_json::Value = serde_json::from_str(&input).unwrap_or_default();
    let is_tool_event = payload.get("tool_name").is_some();
    let paths = touched_paths(&payload);
    let inside: Vec<&PathBuf> = paths.iter().filter(|p| p.starts_with(repo)).collect();
    if is_tool_event && !paths.is_empty() && inside.is_empty() {
        return Ok(0);
    }
    let mut child = Command::new("/bin/bash")
        .arg("-c")
        .arg(command)
        .current_dir(repo)
        .env("CLAUDE_PROJECT_DIR", repo)
        .envs(if inside.is_empty() {
            None
        } else {
            Some((
                "CLAUDE_FILE_PATHS",
                inside
                    .iter()
                    .map(|p| p.to_string_lossy().into_owned())
                    .collect::<Vec<_>>()
                    .join(" "),
            ))
        })
        .stdin(Stdio::piped())
        .spawn()?;
    if let Some(mut stdin) = child.stdin.take() {
        use std::io::Write;
        let _ = stdin.write_all(input.as_bytes());
    }
    Ok(child.wait()?.code().unwrap_or(1))
}

/// File paths a tool call touches, made absolute against the hook's cwd.
fn touched_paths(payload: &serde_json::Value) -> Vec<PathBuf> {
    let cwd = payload
        .get("cwd")
        .and_then(|v| v.as_str())
        .map(PathBuf::from)
        .unwrap_or_default();
    let input = payload.get("tool_input");
    let mut paths = Vec::new();
    for key in ["file_path", "notebook_path", "path"] {
        if let Some(path) = input.and_then(|i| i.get(key)).and_then(|v| v.as_str()) {
            paths.push(absolute(&cwd, path));
        }
    }
    if let Some(edits) = input
        .and_then(|i| i.get("edits"))
        .and_then(|v| v.as_array())
    {
        for edit in edits {
            if let Some(path) = edit.get("file_path").and_then(|v| v.as_str()) {
                paths.push(absolute(&cwd, path));
            }
        }
    }
    paths
}

fn absolute(cwd: &Path, path: &str) -> PathBuf {
    let path = Path::new(path);
    if path.is_absolute() {
        path.to_path_buf()
    } else {
        cwd.join(path)
    }
}

/// `chauffeur git-context`: the git state of the workspace's repos, printed for the SessionStart hook
/// of Claude and of Codex (its output joins the agent's context). It runs outside an exploration's
/// sandbox, whose commands write in the workspace's folders: a repo is one the daemon named, in the
/// hook's command or, configured by an older daemon, in the session's environment, never a folder
/// found with a `.git` in it.
pub fn git_context(named: &[PathBuf]) -> anyhow::Result<()> {
    let mut repos = named.to_vec();
    if repos.is_empty() {
        repos = std::env::vars_os()
            .filter(|(name, _)| name.to_string_lossy().starts_with(REPO_PATH))
            .map(|(_, path)| PathBuf::from(path))
            .collect();
    }
    repos.retain(|repo| repo.join(".git").exists());
    repos.sort();
    // A repo renamed since the workspace was made has its path under each of its names.
    repos.dedup();
    if repos.is_empty() {
        return Ok(());
    }
    let bases = bases();
    println!("Git state of this workspace's repos (each folder is its own repository):");
    let mut late = false;
    for repo in repos {
        let name = repo.file_name().unwrap().to_string_lossy().into_owned();
        let read = git(&repo, &["branch", "--show-current"])
            .and_then(|branch| Ok((branch, git(&repo, &["status", "--short"])?)));
        let (branch, status) = match read {
            Ok(read) => read,
            Err(error) => {
                println!("\n## {name}\ngit could not read it: {error}");
                continue;
            }
        };
        println!("\n## {name} (branch {})", branch.trim());
        if let Some(behind) = bases.get(&repo).and_then(|base| behind(&repo, base)) {
            println!("{behind}");
            late = true;
        }
        let lines: Vec<&str> = status.lines().collect();
        if lines.is_empty() {
            println!("clean");
        } else {
            for line in lines.iter().take(20) {
                println!("{line}");
            }
            if lines.len() > 20 {
                println!("… {} more changed files", lines.len() - 20);
            }
        }
        let log = git(&repo, &["log", "--oneline", "-5"]).unwrap_or_default();
        if !log.trim().is_empty() {
            println!("recent commits:\n{}", log.trim_end());
        }
    }
    if late {
        // An exploration's agent may not fetch.
        let look = match std::env::var_os("CHAUFFEUR_EXPLORE") {
            None => {
                "run `git fetch <remote> <branch>` in it and look at that branch too (`git grep <text> <remote>/<branch>`)"
            }
            Some(_) => {
                "read that branch where the repo is hosted (`gh`, `glab`), or say how old this copy is"
            }
        };
        println!(
            "\nA repo behind the branch it starts from lacks what was merged since. Before you say that \
             something does not exist there, or was not done, {look}. Being behind is no reason to rebase \
             by itself."
        );
    }
    Ok(())
}

const REPO_PATH: &str = "CHAUFFEUR_REPO_PATH_";
const REPO_BASE: &str = "CHAUFFEUR_REPO_BASE_";

/// The branch each repo starts from (`origin/main`), by the repo's folder. The session's environment
/// says it: the hook's command was written when the workspace was made, and those made long ago are the
/// most behind.
fn bases() -> BTreeMap<PathBuf, String> {
    std::env::vars_os()
        .filter_map(|(name, path)| {
            let repo = name.to_str()?.strip_prefix(REPO_PATH)?;
            let base = std::env::var(format!("{REPO_BASE}{repo}")).ok()?;
            Some((PathBuf::from(path), base))
        })
        .collect()
}

const HOUR: u64 = 60 * 60;
const DAY: u64 = 24 * HOUR;

/// How far a repo is behind the branch it starts from, and when that branch was last fetched; None
/// when it has all of it as fetched within the day, or when it knows no such branch.
fn behind(repo: &Path, base: &str) -> Option<String> {
    let missing = format!("HEAD..refs/remotes/{base}");
    let count = git(repo, &["rev-list", "--count", &missing]).ok()?;
    let count: u64 = count.trim().parse().ok()?;
    let age = last_fetched(repo, base).and_then(|at| Some(at.elapsed().ok()?.as_secs()));
    if count == 0 {
        let fetched = match age {
            Some(age) if age < DAY => return None,
            Some(age) => ago(age),
            None => "at an unknown date".into(),
        };
        return Some(format!("up to date with {base} as last fetched, {fetched}"));
    }
    let commits = if count == 1 { "commit" } else { "commits" };
    let fetched = age.map(|age| format!(", last fetched {}", ago(age)));
    let fetched = fetched.unwrap_or_default();
    Some(format!("{count} {commits} behind {base}{fetched}"))
}

/// When a remote's branch was last fetched, in the repo's clone or any of its worktrees, which share
/// what they know of it: the last fetch that names it, the last time it moved, or the day of the clone.
/// A fetch of another branch forgets the ones before it: the answer may be older than the truth.
fn last_fetched(repo: &Path, base: &str) -> Option<SystemTime> {
    let (remote, branch) = base.split_once('/')?;
    let clone = git(
        repo,
        &["rev-parse", "--path-format=absolute", "--git-common-dir"],
    )
    .ok()?;
    let clone = PathBuf::from(clone.trim());
    let url = git(repo, &["remote", "get-url", remote]).ok()?;
    let url = url.trim().trim_end_matches('/').trim_end_matches(".git");
    // `<commit>\t<not-for-merge>\tbranch 'main' of github.com:acme/web`: the URL without its user.
    let named = format!("branch '{branch}' of ");
    let names = |heads: &str| {
        let mut from = heads.lines().filter_map(|line| line.split_once(&named));
        from.any(|(_, from)| url.ends_with(from.split("://").last().unwrap_or(from)))
    };
    let worktrees = std::fs::read_dir(clone.join("worktrees"));
    let worktrees = worktrees.into_iter().flatten().flatten();
    let logs = clone.join("logs/refs/remotes");
    let moved = [logs.join(base), logs.join(remote).join("HEAD")];
    worktrees
        .map(|worktree| worktree.path())
        .chain([clone])
        .map(|dir| dir.join("FETCH_HEAD"))
        .filter(|heads| std::fs::read_to_string(heads).is_ok_and(|heads| names(&heads)))
        .filter_map(|heads| heads.metadata().ok()?.modified().ok())
        .chain(moved.iter().filter_map(|log| last_moved(log)))
        .max()
}

/// When a ref last moved, by the last line of its log: `<from> <to> <who> <seconds> <zone>\t<why>`.
fn last_moved(log: &Path) -> Option<SystemTime> {
    let log = std::fs::read_to_string(log).ok()?;
    let entry = log.lines().last()?.split('\t').next()?;
    let seconds = entry.rsplit(' ').nth(1)?.parse().ok()?;
    Some(SystemTime::UNIX_EPOCH + Duration::from_secs(seconds))
}

fn ago(seconds: u64) -> String {
    match seconds {
        0..HOUR => "within the hour".into(),
        HOUR..DAY => format!("{} h ago", seconds / HOUR),
        _ if seconds < 2 * DAY => "1 day ago".into(),
        _ => format!("{} days ago", seconds / DAY),
    }
}

/// What git says in `dir`, or its error, as the daemon reads a repo by itself (its `Git::command`): it
/// starts none of the programs git is set to start there, which may be files of the worktree.
pub fn git(dir: &Path, args: &[&str]) -> Result<String, String> {
    let said = Command::new("git")
        .arg("-C")
        .arg(dir)
        .args(["--no-pager", "-c", "core.fsmonitor=false"])
        .args(["-c", "core.hooksPath=/dev/null"])
        .args(args)
        .output()
        .map_err(|error| error.to_string())?;
    let text = |bytes: &[u8]| String::from_utf8_lossy(bytes).into_owned();
    match said.status.success() {
        true => Ok(text(&said.stdout)),
        false => Err(text(&said.stderr).trim().into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn paths_are_read_from_the_tool_input() {
        let payload = serde_json::json!({
            "cwd": "/ws",
            "tool_name": "Edit",
            "tool_input": {"file_path": "web/src/a.ts"}
        });
        assert_eq!(
            touched_paths(&payload),
            vec![PathBuf::from("/ws/web/src/a.ts")]
        );
    }
}
