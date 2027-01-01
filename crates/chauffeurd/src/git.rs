//! Thin async wrapper over the `git` CLI. The CLI, not a library, so that the user's credentials,
//! SSH config, hooks and repo features (sparse checkout, LFS) behave exactly as in a terminal. Their
//! hooks run on what is done for them, a checkout or a fetch; what Chauffeur reads by itself starts
//! no program of theirs nor of the repo's (`Git::command`).

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use anyhow::{Context, bail};
use tokio::io::AsyncReadExt;
use tokio::process::Command;

use crate::shellenv::ShellEnv;

/// What a git command may take: one that stalls (a fetch whose connection the machine's sleep
/// cut) never ends by itself, and the per-clone lock it holds would keep every other workspace of
/// that repo waiting for good.
const GIT_TIMEOUT: Duration = Duration::from_secs(600);

/// A fetch moves little data: past this it is stalled, and the caller goes on with the local state.
const FETCH_TIMEOUT: Duration = Duration::from_secs(120);

/// Once a command has exited, what is left in its pipes is read within this.
const DRAIN_TIMEOUT: Duration = Duration::from_secs(1);

#[derive(Clone)]
pub struct Git {
    env: ShellEnv,
}

#[derive(Debug, Clone, PartialEq)]
pub struct WorktreeEntry {
    pub path: PathBuf,
    pub branch: Option<String>,
    pub prunable: bool,
}

impl Git {
    pub fn new(env: ShellEnv) -> Git {
        Git { env }
    }

    /// git in `dir`. The programs it is set to start (a file system monitor, hooks, an external diff,
    /// a converter, a pager) would run outside every agent's sandbox, and may be files of the
    /// worktree, which agents write: none starts, but for the hooks of a checkout or a fetch made
    /// for the user.
    fn command(&self, dir: &Path, args: &[&str]) -> Command {
        let mut command = Command::new("git");
        command
            .arg("-C")
            .arg(dir)
            .args(["--no-pager", "-c", "core.fsmonitor=false"]);
        let (options, asked) = args.split_at(subcommand(args));
        if !matches!(
            asked,
            ["checkout" | "switch" | "fetch", ..] | ["worktree", "add", ..]
        ) {
            command.args(["-c", "core.hooksPath=/dev/null"]);
        }
        command.args(options);
        match asked {
            [diffs @ ("diff" | "show" | "log"), rest @ ..] => command
                .args([diffs, "--no-ext-diff", "--no-textconv"])
                .args(rest),
            _ => command.args(asked),
        };
        command
            .env_clear()
            .envs(self.env.vars())
            .env("GIT_TERMINAL_PROMPT", "0")
            .stdin(Stdio::null())
            .kill_on_drop(true);
        command
    }

    /// Runs git and returns trimmed stdout; fails with stderr on a non-zero exit.
    pub async fn run(&self, dir: &Path, args: &[&str]) -> anyhow::Result<String> {
        self.run_with(dir, args, &[]).await
    }

    pub async fn run_with(
        &self,
        dir: &Path,
        args: &[&str],
        envs: &[(&str, &str)],
    ) -> anyhow::Result<String> {
        self.run_within(dir, args, envs, GIT_TIMEOUT).await
    }

    async fn run_within(
        &self,
        dir: &Path,
        args: &[&str],
        envs: &[(&str, &str)],
        limit: Duration,
    ) -> anyhow::Result<String> {
        let mut command = self.command(dir, args);
        for (key, value) in envs {
            command.env(key, value);
        }
        let output = output_within(command, args, limit).await?;
        if !output.status.success() {
            bail!(
                "git {} failed in {}: {}",
                args.join(" "),
                dir.display(),
                String::from_utf8_lossy(&output.stderr).trim()
            );
        }
        Ok(String::from_utf8_lossy(&output.stdout)
            .trim_end()
            .to_string())
    }

    /// Binary-safe output for Git bundles, NUL-delimited paths and index patches.
    pub async fn run_bytes(&self, dir: &Path, args: &[&str]) -> anyhow::Result<Vec<u8>> {
        let output = output(&mut self.command(dir, args)).await?;
        if !output.status.success() {
            bail!(
                "git {} failed: {}",
                args.join(" "),
                String::from_utf8_lossy(&output.stderr).trim()
            );
        }
        Ok(output.stdout)
    }

    /// Like [`Git::run`], but also accepts the given non-zero exit codes.
    pub async fn run_allowing(
        &self,
        dir: &Path,
        args: &[&str],
        ok_codes: &[i32],
    ) -> anyhow::Result<String> {
        let output = output_within(self.command(dir, args), args, GIT_TIMEOUT).await?;
        let code = output.status.code().unwrap_or(-1);
        if code != 0 && !ok_codes.contains(&code) {
            bail!(
                "git {} failed in {}: {}",
                args.join(" "),
                dir.display(),
                String::from_utf8_lossy(&output.stderr).trim()
            );
        }
        Ok(String::from_utf8_lossy(&output.stdout).into_owned())
    }

    /// The text of a file as `commit` has it, whatever a checkout holds; none when the commit has no
    /// such file, or a link in its place.
    pub async fn committed(
        &self,
        clone: &Path,
        commit: &str,
        file: &str,
    ) -> anyhow::Result<Option<String>> {
        // `100644 blob <id>\t<file>`; a link's mode is `120000`.
        let entry = self.run(clone, &["ls-tree", commit, "--", file]).await?;
        let Some(id) = entry
            .strip_prefix("100")
            .and_then(|entry| entry.split_whitespace().nth(2))
        else {
            return Ok(None);
        };
        self.run(clone, &["cat-file", "blob", id]).await.map(Some)
    }

    /// The branch checked out in `dir`, by its short name; none when HEAD is detached.
    pub async fn current_branch(&self, dir: &Path) -> anyhow::Result<Option<String>> {
        let branch = self
            .run_allowing(dir, &["symbolic-ref", "--quiet", "--short", "HEAD"], &[1])
            .await?;
        let branch = branch.trim_end();
        Ok((!branch.is_empty()).then(|| branch.to_owned()))
    }

    /// The repo's shared git folder (the main worktree's `.git`), as an absolute path.
    pub async fn common_dir(&self, dir: &Path) -> anyhow::Result<PathBuf> {
        self.run(
            dir,
            &["rev-parse", "--path-format=absolute", "--git-common-dir"],
        )
        .await
        .map(PathBuf::from)
    }

    pub async fn ok(&self, dir: &Path, args: &[&str]) -> bool {
        self.run(dir, args).await.is_ok()
    }

    /// Fetches `branch` from `remote` into `<remote>/<branch>`. Names come from clients: after
    /// `--end-of-options` git reads them as refs only, never as options (`--depth=1`,
    /// `--upload-pack=...`).
    pub async fn fetch(&self, clone: &Path, remote: &str, branch: &str) -> anyhow::Result<()> {
        self.run_within(
            clone,
            &["fetch", "--quiet", "--end-of-options", remote, branch],
            &[],
            FETCH_TIMEOUT,
        )
        .await
        .map(|_| ())
    }

    /// The remote a repo's base branches are read from: the one `gh` takes the repo's pull
    /// requests from (`remote.<name>.gh-resolved = base`, which `gh repo clone` sets on a fork's
    /// parent, and `gh repo set-default` on the remote picked), else `origin`. Branches are still
    /// pushed to the remote they track, the fork's `origin` for a fork.
    pub async fn base_remote(&self, dir: &Path) -> String {
        let listing = self
            .run(
                dir,
                &["config", "--get-regexp", r"^remote\..*\.gh-resolved$"],
            )
            .await
            .unwrap_or_default();
        gh_base_remote(&listing).unwrap_or("origin").to_string()
    }

    pub async fn rev_parse(&self, dir: &Path, rev: &str) -> anyhow::Result<String> {
        self.run(
            dir,
            &["rev-parse", "--verify", "--quiet", "--end-of-options", rev],
        )
        .await
    }

    pub async fn branch_exists(&self, clone: &Path, branch: &str) -> bool {
        self.ok(
            clone,
            &[
                "show-ref",
                "--verify",
                "--quiet",
                &format!("refs/heads/{branch}"),
            ],
        )
        .await
    }

    /// The remote's default branch (`origin/HEAD`), if known locally.
    pub async fn remote_default_branch(&self, clone: &Path) -> Option<String> {
        self.remote_head(clone, "origin").await
    }

    /// The default branch as a clone says it: its remote's, else `main` or `master`, whichever it
    /// has, else the one checked out (a repo with no remote names it as it likes).
    pub async fn default_branch(&self, clone: &Path) -> String {
        if let Some(branch) = self.remote_default_branch(clone).await {
            return branch;
        }
        for branch in ["main", "master"] {
            let known = self
                .run(
                    clone,
                    &[
                        "for-each-ref",
                        "--format=%(refname)",
                        &format!("refs/heads/{branch}"),
                        &format!("refs/remotes/origin/{branch}"),
                    ],
                )
                .await;
            if known.is_ok_and(|refs| !refs.is_empty()) {
                return branch.into();
            }
        }
        let checked_out = self.current_branch(clone).await.ok().flatten();
        checked_out.unwrap_or_else(|| "main".into())
    }

    pub async fn has_remote(&self, clone: &Path, remote: &str) -> bool {
        self.ok(clone, &["remote", "get-url", remote]).await
    }

    /// The default branch of `remote` as the clone last fetched it (`refs/remotes/<remote>/HEAD`).
    async fn remote_head(&self, clone: &Path, remote: &str) -> Option<String> {
        let head = self
            .run(
                clone,
                &[
                    "symbolic-ref",
                    "--quiet",
                    &format!("refs/remotes/{remote}/HEAD"),
                ],
            )
            .await
            .ok()?;
        head.strip_prefix(&format!("refs/remotes/{remote}/"))
            .map(String::from)
    }

    /// The default branch of the clone's base remote ([`Git::base_remote`]) when it is not
    /// `origin` (a fork's parent): as last fetched, else as the remote says. `None` for a clone
    /// whose base is `origin`, or when neither knows.
    pub async fn parent_default_branch(&self, clone: &Path) -> Option<String> {
        let remote = self.base_remote(clone).await;
        if remote == "origin" {
            return None;
        }
        if let Some(branch) = self.remote_head(clone, &remote).await {
            return Some(branch);
        }
        let listing = self
            .run_within(
                clone,
                &["ls-remote", "--symref", "--end-of-options", &remote, "HEAD"],
                &[],
                FETCH_TIMEOUT,
            )
            .await
            .ok()?;
        listing.lines().find_map(|line| {
            let (head, name) = line.strip_prefix("ref: refs/heads/")?.split_once('\t')?;
            (name == "HEAD").then(|| head.to_string())
        })
    }

    /// Creates a worktree at `path`: on a new `branch` cut from `start`, or on the existing
    /// `branch` when it already exists. Returns whether it made `branch`.
    pub async fn worktree_add(
        &self,
        clone: &Path,
        path: &Path,
        branch: &str,
        start: &str,
    ) -> anyhow::Result<bool> {
        let path_str = path.to_string_lossy();
        let existed = path.exists();
        let had_branch = self.branch_exists(clone, branch).await;
        let added = if had_branch {
            self.run(
                clone,
                &[
                    "worktree",
                    "add",
                    "--quiet",
                    "--end-of-options",
                    &path_str,
                    branch,
                ],
            )
            .await
        } else {
            self.run(
                clone,
                &[
                    "worktree",
                    "add",
                    "--quiet",
                    "--no-track",
                    "-b",
                    branch,
                    "--end-of-options",
                    &path_str,
                    start,
                ],
            )
            .await
        };
        if let Err(error) = added {
            // An add that failed past its registration (a hook of the clone's) is taken back, or
            // the next add at that path is refused; and the branch it made. Never a folder or a
            // branch that was there before.
            if !existed {
                let _ = self
                    .run(
                        clone,
                        &["worktree", "remove", "--force", "--force", &path_str],
                    )
                    .await;
            }
            if !had_branch && self.branch_exists(clone, branch).await {
                let _ = self.delete_branch(clone, branch).await;
            }
            return Err(error);
        }
        Ok(!had_branch)
    }

    /// A worktree with no branch, checked out at `start` (an exploration's).
    pub async fn worktree_add_detached(
        &self,
        clone: &Path,
        path: &Path,
        start: &str,
    ) -> anyhow::Result<()> {
        let path_str = path.to_string_lossy();
        self.run(
            clone,
            &[
                "worktree",
                "add",
                "--quiet",
                "--detach",
                "--end-of-options",
                &path_str,
                start,
            ],
        )
        .await?;
        Ok(())
    }

    pub async fn worktree_remove(&self, clone: &Path, path: &Path) -> anyhow::Result<()> {
        let path_str = path.to_string_lossy();
        let removed = self
            .run(
                clone,
                &["worktree", "remove", "--force", "--force", &path_str],
            )
            .await;
        if removed.is_err() && path.exists() {
            // A worktree git no longer recognises (moved, half-created): delete the folder.
            std::fs::remove_dir_all(path)
                .with_context(|| format!("removing {}", path.display()))?;
        }
        self.run(clone, &["worktree", "prune"]).await?;
        Ok(())
    }

    pub async fn worktree_list(&self, clone: &Path) -> anyhow::Result<Vec<WorktreeEntry>> {
        let out = self
            .run(clone, &["worktree", "list", "--porcelain"])
            .await?;
        let mut entries = Vec::new();
        for block in out.split("\n\n") {
            let mut entry = WorktreeEntry {
                path: PathBuf::new(),
                branch: None,
                prunable: false,
            };
            for line in block.lines() {
                if let Some(path) = line.strip_prefix("worktree ") {
                    entry.path = PathBuf::from(path);
                } else if let Some(branch) = line.strip_prefix("branch refs/heads/") {
                    entry.branch = Some(branch.to_string());
                } else if line.starts_with("prunable") {
                    entry.prunable = true;
                }
            }
            if !entry.path.as_os_str().is_empty() {
                entries.push(entry);
            }
        }
        Ok(entries)
    }

    /// Commits ahead of every remote branch: work that exists nowhere else.
    pub async fn unpushed_commits(&self, worktree: &Path) -> anyhow::Result<usize> {
        let out = self
            .run(
                worktree,
                &["rev-list", "--count", "HEAD", "--not", "--remotes"],
            )
            .await?;
        Ok(out.trim().parse().unwrap_or(0))
    }

    /// Records HEAD, the index and the working tree (untracked files included, ignored ones
    /// excluded) in a commit stored under `ref_name`. The worktree itself is not modified.
    pub async fn snapshot(&self, worktree: &Path, ref_name: &str) -> anyhow::Result<String> {
        let head = self.rev_parse(worktree, "HEAD").await?;
        let index_tree = self.run(worktree, &["write-tree"]).await?;
        let tree = self.files_tree(worktree).await?;
        let message = format!("chauffeur snapshot\n\nhead {head}\nindex-tree {index_tree}\n");
        let commit = self
            .run(
                worktree,
                &["commit-tree", &tree, "-p", &head, "-m", &message],
            )
            .await?;
        self.run(worktree, &["update-ref", ref_name, &commit])
            .await?;
        Ok(commit)
    }

    /// The tree of a worktree's files as they stand, untracked ones included, ignored ones not.
    /// Its index is left as it is.
    async fn files_tree(&self, worktree: &Path) -> anyhow::Result<String> {
        let scratch = tempfile_path("chauffeur-index");
        let scratch_str = scratch.to_string_lossy().to_string();
        let git_dir = self.run(worktree, &["rev-parse", "--git-dir"]).await?;
        let index = absolutize(worktree, Path::new(&git_dir)).join("index");
        if index.exists() {
            std::fs::copy(&index, &scratch)?;
        }
        let envs = [("GIT_INDEX_FILE", scratch_str.as_str())];
        let result = async {
            self.run_with(worktree, &["add", "--all"], &envs).await?;
            self.run_with(worktree, &["write-tree"], &envs).await
        }
        .await;
        let _ = std::fs::remove_file(&scratch);
        result
    }

    /// What a worktree is at: its files, and the last move of its HEAD (a commit, a checkout, even
    /// one it came back from). The same twice: nothing was changed there in between.
    pub async fn state(&self, worktree: &Path) -> anyhow::Result<String> {
        let files = self.files_tree(worktree).await?;
        let moved = ["reflog", "-1", "--date=unix", "--format=%gd %gs"];
        let moved = self.run(worktree, &moved).await?;
        Ok(format!("{files} {moved}"))
    }

    /// The local branches of a clone, each with its commit.
    pub async fn local_branches(&self, clone: &Path) -> anyhow::Result<BTreeMap<String, String>> {
        let format = "--format=%(objectname) %(refname)";
        let listed = self
            .run(clone, &["for-each-ref", format, "refs/heads"])
            .await?;
        let named = |line: &str| {
            let (commit, name) = line.split_once(" refs/heads/")?;
            Some((name.to_string(), commit.to_string()))
        };
        Ok(listed.lines().filter_map(named).collect())
    }

    /// The branches a worktree left or came to since `since`, in Unix seconds.
    pub async fn branches_since(&self, worktree: &Path, since: i64) -> anyhow::Result<Vec<String>> {
        let since = format!("--since={since}");
        let moves = ["reflog", "show", "HEAD", &since, "--format=%gs"];
        let moves = self.run(worktree, &moves).await?;
        let ends = |line: &str| {
            let moved = line
                .strip_prefix("checkout: moving from ")
                .or_else(|| line.strip_prefix("Branch: renamed "))?;
            let (from, to) = moved.split_once(" to ")?;
            Some([from, to].map(|name| name.trim_start_matches("refs/heads/").to_string()))
        };
        Ok(moves.lines().filter_map(ends).flatten().collect())
    }

    /// Recreates a snapshot's working tree and index in `worktree`, whose HEAD must be the
    /// snapshot's HEAD.
    pub async fn restore_snapshot(&self, worktree: &Path, snapshot: &str) -> anyhow::Result<()> {
        let message = self
            .run(worktree, &["log", "-1", "--format=%B", snapshot])
            .await?;
        let index_tree = message
            .lines()
            .find_map(|line| line.strip_prefix("index-tree "))
            .map(str::to_string);
        // Files of HEAD the snapshot no longer has were deleted in the working tree.
        let deleted = self
            .run(
                worktree,
                &["diff", "--name-only", "--diff-filter=D", "HEAD", snapshot],
            )
            .await?;
        self.run(worktree, &["checkout", snapshot, "--", "."])
            .await?;
        for file in deleted.lines().filter(|l| !l.is_empty()) {
            let _ = std::fs::remove_file(worktree.join(file));
        }
        match index_tree {
            Some(tree) => self.run(worktree, &["read-tree", &tree]).await?,
            None => self.run(worktree, &["reset", "--quiet"]).await?,
        };
        Ok(())
    }

    pub async fn delete_ref(&self, clone: &Path, ref_name: &str) -> anyhow::Result<()> {
        self.run(clone, &["update-ref", "-d", ref_name])
            .await
            .map(|_| ())
    }

    pub async fn delete_branch(&self, clone: &Path, branch: &str) -> anyhow::Result<()> {
        self.run(clone, &["branch", "-D", "--end-of-options", branch])
            .await
            .map(|_| ())
    }

    /// Gitignored entries of a checkout; fully ignored folders appear once, with a trailing `/`.
    pub async fn ignored_entries(&self, dir: &Path) -> anyhow::Result<Vec<String>> {
        let out = self
            .run(
                dir,
                &[
                    "ls-files",
                    "--others",
                    "--ignored",
                    "--exclude-standard",
                    "--directory",
                    "-z",
                ],
            )
            .await?;
        Ok(out
            .split('\0')
            .filter(|entry| !entry.is_empty())
            .map(String::from)
            .collect())
    }

    /// What a checkout holds beyond its commit: changed, deleted, new and ignored files. A folder
    /// git does not track (or ignores) whole appears once, with a trailing `/`.
    pub async fn leftovers(&self, worktree: &Path) -> anyhow::Result<Vec<String>> {
        let out = self
            .run_allowing(
                worktree,
                &[
                    "status",
                    "--porcelain=v1",
                    "-z",
                    "--ignored",
                    "--untracked-files=normal",
                ],
                &[],
            )
            .await?;
        let mut files = Vec::new();
        let mut entries = out.split('\0').filter(|entry| !entry.is_empty());
        while let Some(entry) = entries.next() {
            let (status, path) = entry.split_at(entry.len().min(3));
            // A rename or copy is followed by the path it came from.
            if status.starts_with('R') || status.starts_with('C') {
                entries.next();
            }
            files.push(path.to_string());
        }
        Ok(files)
    }

    /// Puts a checkout back at its commit: changes undone, new and ignored files deleted (nested
    /// repos too). Only on the user's say-so: nothing it deletes can be recovered.
    pub async fn discard_leftovers(&self, worktree: &Path) -> anyhow::Result<()> {
        self.run(worktree, &["reset", "--hard", "-q", "HEAD"])
            .await?;
        self.run(worktree, &["clean", "-ffdxq"]).await?;
        Ok(())
    }

    /// Whether the checkout tracks a docker compose file, at any depth. Reads the index only
    /// (`git ls-files` with pathspecs), never the working tree: fast however big `node_modules`.
    pub async fn tracks_compose_file(&self, worktree: &Path) -> anyhow::Result<bool> {
        let mut args = vec!["ls-files", "-z", "--"];
        args.extend(COMPOSE_PATHSPECS);
        Ok(!self.run(worktree, &args).await?.is_empty())
    }
}

/// Where the subcommand is in git's arguments, past the options before it.
fn subcommand(args: &[&str]) -> usize {
    let mut at = 0;
    while let Some(option) = args.get(at).filter(|arg| arg.starts_with('-')) {
        at += if *option == "-c" { 2 } else { 1 };
    }
    at.min(args.len())
}

/// The file names `docker compose` reads by default, and their variants (`compose.prod.yml`,
/// `docker-compose.override.yaml`), anywhere in a repo.
const COMPOSE_PATHSPECS: [&str; 8] = [
    ":(glob)**/compose.yml",
    ":(glob)**/compose.yaml",
    ":(glob)**/compose.*.yml",
    ":(glob)**/compose.*.yaml",
    ":(glob)**/docker-compose.yml",
    ":(glob)**/docker-compose.yaml",
    ":(glob)**/docker-compose.*.yml",
    ":(glob)**/docker-compose.*.yaml",
];

/// Refuses a branch name git would refuse (`git check-ref-format --branch`), before it reaches any
/// git command: a client-chosen name is otherwise an argument to `fetch` in the user's clone.
pub fn validate_branch_name(branch: &str) -> crate::Result<()> {
    let bad =
        |why: &str| crate::Error::BadRequest(format!("branch name {branch:?} is not valid: {why}"));
    if branch.is_empty() {
        return Err(bad("it is empty"));
    }
    if branch.starts_with('-') {
        return Err(bad("it starts with -"));
    }
    if branch == "@" || branch == "HEAD" {
        return Err(bad("it is reserved"));
    }
    if branch.contains("..") || branch.contains("@{") || branch.contains("//") {
        return Err(bad("it contains .., @{ or //"));
    }
    if let Some(c) = branch
        .chars()
        .find(|c| c.is_control() || " ~^:?*[\\".contains(*c))
    {
        return Err(bad(&format!("it contains {c:?}")));
    }
    if branch.starts_with('/') || branch.ends_with('/') {
        return Err(bad("it starts or ends with /"));
    }
    for part in branch.split('/') {
        if part.starts_with('.') || part.ends_with('.') {
            return Err(bad("a component starts or ends with ."));
        }
        if part.ends_with(".lock") {
            return Err(bad("a component ends with .lock"));
        }
    }
    Ok(())
}

/// The remote `git config --get-regexp` lines name `gh-resolved = base`, when one is a plain
/// remote name (never an option).
fn gh_base_remote(listing: &str) -> Option<&str> {
    listing.lines().find_map(|line| {
        let (key, value) = line.split_once(' ')?;
        let name = key.strip_prefix("remote.")?.strip_suffix(".gh-resolved")?;
        (value.trim() == "base" && !name.is_empty() && !name.starts_with('-')).then_some(name)
    })
}

fn tempfile_path(prefix: &str) -> PathBuf {
    std::env::temp_dir().join(format!("{prefix}-{}", uuid::Uuid::now_v7()))
}

fn absolutize(base: &Path, path: &Path) -> PathBuf {
    if path.is_absolute() {
        path.to_path_buf()
    } else {
        base.join(path)
    }
}

/// Runs `command` to its end, or kills it (the command is `kill_on_drop`) once `limit` passes.
async fn output_within(
    mut command: Command,
    args: &[&str],
    limit: Duration,
) -> anyhow::Result<std::process::Output> {
    match tokio::time::timeout(limit, output(&mut command)).await {
        Ok(output) => output.with_context(|| format!("running git {}", args.join(" "))),
        Err(_) => bail!(
            "git {} did not finish within {} seconds and was stopped",
            args.join(" "),
            limit.as_secs()
        ),
    }
}

/// `Command::output`, over once the command exits rather than once its pipes close. On macOS std
/// creates a pipe, then marks it close-on-exec: a process another thread spawns in between inherits
/// its write end and keeps it open as long as it lives, so reading to the end would wait for that
/// process long after the command is gone. Those that stay start without it (`procs::Lasting`).
pub(crate) async fn output(command: &mut Command) -> std::io::Result<std::process::Output> {
    let mut child = command
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()?;
    let mut stdout = child.stdout.take().expect("its stdout is piped");
    let mut stderr = child.stderr.take().expect("its stderr is piped");
    let (mut out, mut err) = (Vec::new(), Vec::new());
    let exited = {
        let read =
            async { tokio::try_join!(stdout.read_to_end(&mut out), stderr.read_to_end(&mut err)) };
        tokio::pin!(read);
        let exited = tokio::select! {
            read = &mut read => {
                read?;
                None
            }
            status = child.wait() => Some(status?),
        };
        if exited.is_some() {
            // What it wrote is in the pipes already; past this, someone else holds them open.
            let _ = tokio::time::timeout(DRAIN_TIMEOUT, &mut read).await;
        }
        exited
    };
    let status = match exited {
        Some(status) => status,
        None => child.wait().await?,
    };
    Ok(std::process::Output {
        status,
        stdout: out,
        stderr: err,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A repo whose `post-checkout` hook fails: `git worktree add` registers, checks out, then fails.
    fn failing_clone(root: &Path) -> PathBuf {
        let clone = root.join("clone");
        let run = |args: &[&str]| {
            let status = std::process::Command::new("git")
                .args(args)
                .current_dir(&clone)
                .env("GIT_AUTHOR_NAME", "t")
                .env("GIT_AUTHOR_EMAIL", "t@t")
                .env("GIT_COMMITTER_NAME", "t")
                .env("GIT_COMMITTER_EMAIL", "t@t")
                .status()
                .unwrap();
            assert!(status.success(), "git {args:?}");
        };
        std::fs::create_dir_all(&clone).unwrap();
        run(&["init", "-q", "-b", "main"]);
        run(&["commit", "-q", "--allow-empty", "-m", "init"]);
        run(&["branch", "theirs"]);
        let hook = clone.join(".git/hooks/post-checkout");
        std::fs::write(&hook, "#!/bin/sh\nexit 1\n").unwrap();
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&hook, std::fs::Permissions::from_mode(0o755)).unwrap();
        clone
    }

    #[tokio::test]
    async fn a_worktree_s_state_tells_every_change_even_one_committed_on_another_branch() {
        let dir = tempfile::tempdir().unwrap();
        let clone = failing_clone(&dir.path().canonicalize().unwrap());
        std::fs::remove_file(clone.join(".git/hooks/post-checkout")).unwrap();
        std::fs::write(clone.join(".gitignore"), "ignored\n").unwrap();
        std::fs::write(clone.join("dirty"), "as it was").unwrap();
        let git = Git::new(ShellEnv::new());
        let state = async || git.state(&clone).await.unwrap();
        let start = state().await;
        std::fs::write(clone.join("ignored"), "built").unwrap();
        assert_eq!(state().await, start);
        let status = git.run(&clone, &["status", "--porcelain"]).await.unwrap();
        assert_eq!(
            status, "?? .gitignore\n?? dirty",
            "the index is left as it is"
        );
        std::fs::write(clone.join("dirty"), "changed again").unwrap();
        assert_ne!(state().await, start);
        std::fs::write(clone.join("dirty"), "as it was").unwrap();
        assert_eq!(state().await, start);
        let author = ["-c", "user.name=t", "-c", "user.email=t@t"];
        for args in [
            &["checkout", "-q", "-b", "side"][..],
            &["commit", "-q", "--allow-empty", "-m", "on the side"],
            &["checkout", "-q", "main"],
        ] {
            let args: Vec<&str> = author.iter().chain(args).copied().collect();
            git.run(&clone, &args).await.unwrap();
        }
        assert_ne!(state().await, start, "nothing shows but the way back");
    }

    #[tokio::test]
    async fn a_worktree_tells_the_branches_it_was_on_since_a_moment() {
        let dir = tempfile::tempdir().unwrap();
        let clone = failing_clone(&dir.path().canonicalize().unwrap());
        std::fs::remove_file(clone.join(".git/hooks/post-checkout")).unwrap();
        let git = Git::new(ShellEnv::new());
        let at = async |time: i64, args: &[&str]| {
            let time = format!("@{time} +0000");
            let envs = [
                ("GIT_COMMITTER_DATE", time.as_str()),
                ("GIT_COMMITTER_NAME", "t"),
                ("GIT_COMMITTER_EMAIL", "t@t"),
            ];
            git.run_with(&clone, args, &envs).await.unwrap();
        };
        at(1_000_000_100, &["checkout", "-q", "-b", "before"]).await;
        at(1_000_000_200, &["checkout", "-q", "-b", "team/docs"]).await;
        at(1_000_000_300, &["branch", "-m", "team/guide"]).await;
        at(1_000_000_400, &["branch", "never-on"]).await;
        at(1_000_000_500, &["checkout", "-q", "--detach"]).await;
        let since = async |time| {
            let told = git.branches_since(&clone, time).await.unwrap();
            ["before", "team/docs", "team/guide", "never-on"]
                .map(|name| told.iter().any(|one| one == name))
        };
        assert_eq!(since(1_000_000_200).await, [true, true, true, false]);
        assert_eq!(since(1_000_000_201).await, [false, true, true, false]);
        assert_eq!(since(1_000_000_501).await, [false; 4]);
        let branches = git.local_branches(&clone).await.unwrap();
        let names: Vec<&str> = branches.keys().map(String::as_str).collect();
        assert_eq!(
            names,
            ["before", "main", "never-on", "team/guide", "theirs"]
        );
        let head = git.rev_parse(&clone, "HEAD").await.unwrap();
        assert_eq!(branches["team/guide"], head);
    }

    #[tokio::test]
    async fn a_failed_worktree_add_takes_back_what_it_made_and_only_that() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        let clone = failing_clone(&root);
        let git = Git::new(ShellEnv::new());
        // A new branch and folder: both taken back.
        let path = root.join("new");
        assert!(
            git.worktree_add(&clone, &path, "made", "main")
                .await
                .is_err()
        );
        assert!(!git.branch_exists(&clone, "made").await);
        let listed = git.worktree_list(&clone).await.unwrap();
        assert!(listed.iter().all(|w| w.path != path), "{listed:?}");
        // A branch that was there before stays.
        assert!(
            git.worktree_add(&clone, &root.join("other"), "theirs", "main")
                .await
                .is_err()
        );
        assert!(git.branch_exists(&clone, "theirs").await);
        // A folder that was there before stays, with what it holds.
        let kept = root.join("kept");
        std::fs::create_dir_all(&kept).unwrap();
        std::fs::write(kept.join("mine.txt"), "mine").unwrap();
        let _ = git.worktree_add(&clone, &kept, "again", "main").await;
        assert_eq!(
            std::fs::read_to_string(kept.join("mine.txt")).unwrap(),
            "mine"
        );
        // A worktree of the user's at that path stays, registered, with what it holds.
        let theirs = root.join("theirs-wt");
        let status = std::process::Command::new("git")
            .args(["-c", "core.hooksPath=/dev/null", "worktree", "add", "-q"])
            .arg(&theirs)
            .arg("theirs")
            .current_dir(&clone)
            .status()
            .unwrap();
        assert!(status.success());
        std::fs::write(theirs.join("mine.txt"), "mine").unwrap();
        let _ = git.worktree_add(&clone, &theirs, "again", "main").await;
        assert_eq!(
            std::fs::read_to_string(theirs.join("mine.txt")).unwrap(),
            "mine"
        );
        let listed = git.worktree_list(&clone).await.unwrap();
        assert!(listed.iter().any(|w| w.path == theirs), "{listed:?}");
    }

    #[tokio::test]
    async fn a_file_is_read_as_a_commit_has_it_whatever_the_checkout_holds() {
        let dir = tempfile::tempdir().unwrap();
        let git = Git::new(ShellEnv::new());
        let clone = dir.path();
        git.run(clone, &["init", "-q"]).await.unwrap();
        std::fs::create_dir(clone.join("conf")).unwrap();
        let file = clone.join("conf/a.toml");
        std::fs::write(&file, "committed\n").unwrap();
        std::os::unix::fs::symlink("a.toml", clone.join("conf/link")).unwrap();
        git.run(clone, &["add", "-A"]).await.unwrap();
        let author = ["-c", "user.name=t", "-c", "user.email=t@t"];
        let commit = [&author[..], &["commit", "-q", "-m", "init"]].concat();
        git.run(clone, &commit).await.unwrap();
        std::fs::write(&file, "changed since\n").unwrap();
        std::fs::write(clone.join("conf/new.toml"), "new\n").unwrap();
        let read = async |file: &str| git.committed(clone, "HEAD", file).await.unwrap();
        assert_eq!(read("conf/a.toml").await.as_deref(), Some("committed"));
        assert_eq!(read("conf/new.toml").await, None);
        assert_eq!(read("conf/link").await, None);
        let unknown = git.committed(clone, &"1".repeat(40), "conf/a.toml").await;
        assert!(unknown.is_err(), "no answer is not a missing file");
    }

    #[tokio::test]
    async fn reading_a_repo_starts_none_of_the_programs_set_for_git_there() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        let clone = root.join("clone");
        std::fs::create_dir_all(&clone).unwrap();
        let git = Git::new(ShellEnv::new());
        let run = async |args: &[&str]| git.run(&clone, args).await.unwrap();
        run(&["init", "-q", "-b", "main"]).await;
        std::fs::write(clone.join("a.txt"), "first\n").unwrap();
        std::fs::write(clone.join(".gitattributes"), "*.txt diff=loud\n").unwrap();
        run(&["add", "-A"]).await;
        let author = ["-c", "user.name=t", "-c", "user.email=t@t"];
        run(&[&author[..], &["commit", "-q", "-m", "init"]].concat()).await;

        let started = root.join("started");
        let program = |file: PathBuf| {
            std::fs::create_dir_all(file.parent().unwrap()).unwrap();
            let script = format!("#!/bin/sh\necho \"$0\" >> '{}'\n", started.display());
            std::fs::write(&file, script).unwrap();
            std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o755)).unwrap();
            file.display().to_string()
        };
        // Hooks as husky has them: in a folder of the worktree, which an agent writes.
        for hook in [
            "post-index-change",
            "post-checkout",
            "reference-transaction",
        ] {
            program(clone.join(".hooks").join(hook));
        }
        run(&["config", "core.hooksPath", ".hooks"]).await;
        for key in [
            "core.fsmonitor",
            "core.pager",
            "diff.external",
            "diff.loud.textconv",
        ] {
            run(&["config", key, &program(root.join(key))]).await;
        }

        // Written again as it was, a file has git look at it, then write its index.
        let touched = || {
            std::thread::sleep(Duration::from_millis(1100));
            std::fs::write(clone.join(".gitattributes"), "*.txt diff=loud\n").unwrap();
        };
        std::fs::write(clone.join("a.txt"), "second\n").unwrap();
        std::fs::write(clone.join("new.txt"), "new\n").unwrap();
        touched();
        let leftovers = git.leftovers(&clone).await.unwrap();
        assert_eq!(leftovers, ["a.txt", ".hooks/", "new.txt"]);
        for diff in [
            &["diff", "-M", "HEAD"][..],
            &["-c", "core.quotePath=true", "diff", "HEAD"],
            &["--no-optional-locks", "diff", "HEAD"],
        ] {
            assert!(run(diff).await.contains("+second"), "{diff:?}");
        }
        let new = ["diff", "--no-index", "--", "/dev/null", "new.txt"];
        let new = git.run_allowing(&clone, &new, &[1]).await.unwrap();
        assert!(new.contains("+new"), "{new}");
        assert!(run(&["show", "HEAD"]).await.contains("+first"));
        assert!(run(&["log", "-p", "-1"]).await.contains("+first"));
        let kept = run(&[&author[..], &["stash", "create"]].concat()).await;
        run(&["update-ref", "refs/kept", &kept]).await;
        touched();
        run(&["reset", "--hard", "-q", "HEAD"]).await;
        let seen = || std::fs::read_to_string(&started).unwrap_or_default();
        assert_eq!(seen(), "");

        // A checkout made for the user runs their hooks, as in their terminal.
        run(&["switch", "-q", "-c", "side"]).await;
        assert!(seen().contains(".hooks/post-checkout"), "{}", seen());
        assert!(!seen().contains("core.fsmonitor"), "{}", seen());
    }

    #[test]
    fn the_base_remote_is_the_one_gh_resolved_as_base() {
        let fork = "remote.upstream.gh-resolved base\n";
        assert_eq!(gh_base_remote(fork), Some("upstream"));
        assert_eq!(
            gh_base_remote("remote.my.fork.gh-resolved base"),
            Some("my.fork")
        );
        // An old gh's resolved `owner/name`, or no remote resolved: none.
        assert_eq!(gh_base_remote("remote.origin.gh-resolved acme/web"), None);
        assert_eq!(gh_base_remote(""), None);
        assert_eq!(gh_base_remote("remote.-x.gh-resolved base"), None);
    }

    #[tokio::test]
    async fn a_clone_without_a_resolved_remote_reads_its_base_from_origin() {
        let dir = tempfile::tempdir().unwrap();
        let git = Git::new(ShellEnv::new());
        git.run(dir.path(), &["init", "-q"]).await.unwrap();
        assert_eq!(git.base_remote(dir.path()).await, "origin");
        git.run(
            dir.path(),
            &["config", "remote.upstream.gh-resolved", "base"],
        )
        .await
        .unwrap();
        assert_eq!(git.base_remote(dir.path()).await, "upstream");
    }

    #[tokio::test]
    async fn a_git_command_that_never_ends_is_stopped() {
        let dir = tempfile::tempdir().unwrap();
        let git = Git::new(ShellEnv::new());
        let started = std::time::Instant::now();
        let error = git
            .run_within(
                dir.path(),
                &["-c", "alias.hang=!sleep 30", "hang"],
                &[],
                Duration::from_millis(300),
            )
            .await
            .expect_err("the command outlives its limit");
        assert!(error.to_string().contains("did not finish"), "{error}");
        assert!(started.elapsed() < Duration::from_secs(10));
    }

    #[tokio::test]
    async fn a_git_command_ends_with_git_while_another_process_holds_its_output() {
        // The background sleep keeps git's stdout open after git exits, as a process spawned
        // meanwhile on another thread does when it inherits the pipe.
        let dir = tempfile::tempdir().unwrap();
        let git = Git::new(ShellEnv::new());
        let started = std::time::Instant::now();
        let out = git
            .run(
                dir.path(),
                &["-c", "alias.leak=!sleep 30 & echo done", "leak"],
            )
            .await
            .unwrap();
        assert_eq!(out, "done");
        assert!(started.elapsed() < Duration::from_secs(10));
    }

    #[test]
    fn branch_names_follow_check_ref_format() {
        for ok in [
            "main",
            "feature/ok-1.2",
            "ID-12/slug",
            "tester/xyz-1--sub-task",
            "a/-b",
            "a--b",
            "é",
        ] {
            assert!(validate_branch_name(ok).is_ok(), "{ok} should be accepted");
        }
        for bad in [
            "",
            "-x",
            "--depth=1",
            "--upload-pack=touch /tmp/pwned",
            "+refs/heads/x:refs/heads/staging",
            "a..b",
            "a@{b}",
            "@",
            "HEAD",
            "a/",
            "/a",
            "a.lock",
            "a.lock/b",
            "a//b",
            "a b",
            "a~",
            "a^",
            "a:",
            "a?",
            "a*",
            "a[",
            "a\\b",
            "a.",
            ".a",
            "a/.b",
            "a\u{7f}b",
            "a\nb",
        ] {
            let error = validate_branch_name(bad).expect_err(bad);
            assert!(matches!(error, crate::Error::BadRequest(_)), "{bad}");
        }
    }
}
