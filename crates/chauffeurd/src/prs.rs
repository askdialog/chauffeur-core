//! Pull requests: one per repo of a workspace, read with `gh`, opened by the agent on request
//! (with `open-pr` and `shepherd-pr` skills when installed), merged by the user one repo after
//! the other.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};

use std::time::{Duration, Instant};

use chauffeur_protocol::client::{
    Forge, MergeMethod, MergeOutcome, MergePrsParams, PrInfo, PrRef, WorkspacePrs,
};
use chauffeur_protocol::model::{WorkspaceState, WorktreeOrigin};
use futures_util::StreamExt;
use serde_json::Value;

use crate::events::Activity;
use crate::git::Git;
use crate::shellenv::ShellEnv;
use crate::store::{Store, WorktreeRow};
use crate::{Daemon, Error, Result};

/// A workspace's `status` read lately, or being read.
type StatusCell = Arc<tokio::sync::OnceCell<Vec<PrInfo>>>;

fn status_cache() -> &'static Mutex<HashMap<String, (Instant, StatusCell)>> {
    static CACHE: OnceLock<Mutex<HashMap<String, (Instant, StatusCell)>>> = OnceLock::new();
    CACHE.get_or_init(Default::default)
}

/// `status` for `pr.status`: the Office and the workspace view ask for the same workspaces within
/// seconds of each other, and each read runs git and `gh` in every worktree. The calls that arrive
/// while one reads wait for its answer, which then serves for `STATUS_FRESH`, until a turn of the
/// workspace ends or a merge (`forget_status`).
pub async fn cached_status(daemon: &Arc<Daemon>, workspace: &str) -> Result<Vec<PrInfo>> {
    let id = daemon.workspaces.row(workspace)?.id;
    let cell = {
        let mut cache = status_cache().lock().unwrap();
        cache.retain(|_, (at, _)| at.elapsed() < STATUS_FRESH);
        cache
            .entry(id.clone())
            .or_insert_with(|| (Instant::now(), Default::default()))
            .1
            .clone()
    };
    cell.get_or_try_init(|| status(daemon, &id)).await.cloned()
}

/// The next `cached_status` of the workspace reads it again.
pub fn forget_status(workspace: &str) {
    status_cache().lock().unwrap().remove(workspace);
}

/// What `overview` last knew of a workspace: its PRs, when they were read, and the open PRs of its
/// repos they were read against (`open_signature`).
struct Known {
    prs: Vec<PrInfo>,
    open: String,
    at: Instant,
}

#[derive(Default)]
struct Overview {
    at: Option<Instant>,
    known: HashMap<String, Known>,
}

/// A workspace is read again after this even when its open PRs look the same: a PR found under the
/// name its branch was pushed under, or a merge GitHub lists late, may not show in them.
const OVERVIEW_FULL: Duration = Duration::from_secs(300);
/// Calls within this of the last one get its answer: several windows of the app ask together.
const OVERVIEW_FRESH: Duration = Duration::from_secs(10);
/// Workspaces read again in a round only because `OVERVIEW_FULL` passed: with a round every 20 s
/// or so, 45 workspaces are each read every five minutes, more a little less often.
const OVERVIEW_AGED: usize = 3;
/// Workspaces read at once, each running git and `gh` in every worktree.
const OVERVIEW_READS: usize = 4;

/// `pr.overview`: every ready workspace's PRs, for the sidebar every few seconds. Reading each
/// workspace every time would cost a `gh` or `glab` call per worktree and soon exhaust the user's
/// API quota, so the open PRs of each repo are listed in one call, and only the workspaces whose open
/// PRs changed (a PR opened, its checks, review or conflicts, a merge or a close) are read again.
pub async fn overview(daemon: &Arc<Daemon>) -> Result<Vec<WorkspacePrs>> {
    static STATE: OnceLock<tokio::sync::Mutex<Overview>> = OnceLock::new();
    let mut state = STATE.get_or_init(Default::default).lock().await;
    let rows: Vec<_> = daemon
        .store
        .list_workspaces()?
        .into_iter()
        .filter(|row| row.state == WorkspaceState::Ready && !row.explore)
        .filter(|row| crate::cloud_transfer_driver::moved_to(daemon, &row.id).is_none())
        .collect();
    if !state.at.is_some_and(|at| at.elapsed() < OVERVIEW_FRESH) {
        let mut worktrees = HashMap::new();
        for row in &rows {
            let mine: Vec<WorktreeRow> = daemon
                .store
                .worktrees_of(&row.id)?
                .into_iter()
                .filter(|w| !w.removed && !w.branch.is_empty())
                .collect();
            worktrees.insert(row.id.clone(), mine);
        }
        let clones: HashSet<&str> = worktrees
            .values()
            .flatten()
            .map(|w| w.clone_path.as_str())
            .collect();
        let forge = daemon.settings.get().forge;
        let listings: HashMap<String, Option<Vec<Value>>> =
            futures_util::future::join_all(clones.into_iter().map(|clone| async move {
                let prs = open_prs(
                    forge,
                    &daemon.shell_env,
                    Path::new(clone),
                    &format!("{STATUS_FIELDS},{IDENTITY_FIELDS}"),
                )
                .await;
                (clone.to_string(), prs)
            }))
            .await
            .into_iter()
            .collect();
        let signatures = rows.iter().map(|row| {
            let known = state.known.get(&row.id);
            let open = open_signature(&worktrees[&row.id], known, &listings);
            (row.id.clone(), open)
        });
        let due = due_reads(signatures.collect(), &state.known);
        let read: Vec<_> = futures_util::stream::iter(due)
            .map(|(id, open)| async move {
                // A read the header or the Office made seconds ago may predate the change the
                // signature shows: kept with it, it would stand until `OVERVIEW_FULL`.
                forget_status(&id);
                let prs = cached_status(daemon, &id).await;
                (id, open, prs)
            })
            .buffer_unordered(OVERVIEW_READS)
            .collect()
            .await;
        for (id, open, prs) in read {
            match prs {
                Ok(prs) => {
                    let open = open.unwrap_or_default();
                    let at = Instant::now();
                    state.known.insert(id, Known { prs, open, at });
                }
                Err(error) => {
                    tracing::warn!(%error, workspace = %id, "could not read the workspace's pull requests")
                }
            }
        }
        state.known.retain(|id, _| worktrees.contains_key(id));
        state.at = Some(Instant::now());
    }
    Ok(rows
        .iter()
        .filter_map(|row| {
            let known = state.known.get(&row.id)?;
            Some(WorkspacePrs {
                workspace: row.id.clone(),
                prs: known.prs.clone(),
            })
        })
        .collect())
}

/// The workspaces to read this round, with their open PRs' signature (none when a listing
/// failed): every one never read or whose open PRs changed and, of those past `OVERVIEW_FULL`,
/// only the `OVERVIEW_AGED` oldest. Workspaces first read in the same round would otherwise all be
/// read again together every five minutes.
fn due_reads(
    signatures: Vec<(String, Option<String>)>,
    known: &HashMap<String, Known>,
) -> Vec<(String, Option<String>)> {
    let mut due = Vec::new();
    let mut aged = Vec::new();
    for (id, open) in signatures {
        match known.get(&id) {
            None => due.push((id, open)),
            Some(known) if open.as_ref().is_some_and(|open| *open != known.open) => {
                due.push((id, open))
            }
            // A failed listing tells nothing: what was read stands until its time is up.
            Some(known) if known.at.elapsed() >= OVERVIEW_FULL => aged.push((known.at, id, open)),
            Some(_) => {}
        }
    }
    aged.sort_by_key(|(at, ..)| *at);
    due.extend(
        aged.into_iter()
            .take(OVERVIEW_AGED)
            .map(|(_, id, open)| (id, open)),
    );
    due
}

/// The open PRs of `listings` (each clone's, as `gh pr list` gives them) that are the workspace's:
/// on one of its branches, or a PR it was last read with; none when a clone's listing failed.
/// Any change in them (a PR opened, merged or closed, its checks, review or conflicts) changes it.
fn open_signature(
    worktrees: &[WorktreeRow],
    known: Option<&Known>,
    listings: &HashMap<String, Option<Vec<Value>>>,
) -> Option<String> {
    let mut ours = Vec::new();
    for worktree in worktrees {
        let listed = listings.get(&worktree.clone_path)?.as_ref()?;
        let numbers: Vec<u64> = known
            .map(|known| {
                known
                    .prs
                    .iter()
                    .filter(|pr| pr.repo == worktree.repo)
                    .filter_map(|pr| pr.number)
                    .collect()
            })
            .unwrap_or_default();
        for pr in listed {
            // A fork's PR too, whosever: the full read tells whether it is the branch's.
            let on_branch = pr["headRefName"].as_str() == Some(worktree.branch.as_str());
            let read_with = pr["number"].as_u64().is_some_and(|n| numbers.contains(&n));
            if on_branch || read_with {
                ours.push(format!("{}:{pr}", worktree.repo));
            }
        }
    }
    ours.sort();
    ours.dedup();
    Some(ours.join("\n"))
}

pub async fn status(daemon: &Arc<Daemon>, workspace: &str) -> Result<Vec<PrInfo>> {
    let row = daemon.workspaces.row(workspace)?;
    // The branch each worktree is on, and the worktrees made with plain git, before they are read.
    if let Err(error) = crate::worktree_sync::sync(daemon, &row.id).await {
        tracing::warn!(workspace = %row.id, "could not sync the worktrees: {error:#}");
    }
    let git = Git::new(daemon.shell_env.clone());
    let forge = daemon.settings.get().forge;
    // The workspace's own worktrees, then those its agents made on their own branches (one per
    // sub-ticket, say), whose PRs are the workspace's too.
    let mut worktrees: Vec<WorktreeRow> = daemon
        .store
        .worktrees_of(&row.id)?
        .into_iter()
        .filter(|w| match w.origin {
            WorktreeOrigin::Workspace => !w.removed || row.state == WorkspaceState::Archived,
            _ => !w.removed && !w.branch.is_empty(),
        })
        .collect();
    worktrees.sort_by(|a, b| {
        (a.origin != WorktreeOrigin::Workspace, &a.group, &a.repo).cmp(&(
            b.origin != WorktreeOrigin::Workspace,
            &b.group,
            &b.repo,
        ))
    });
    let futures = worktrees
        .iter()
        .map(|w| repo_status(forge, &daemon.store, &git, &daemon.shell_env, w));
    let read = futures_util::future::join_all(futures).await;
    // A gh call that failed reads as no PR: only a whole read is reported, or a hook would take
    // the workspace for one without PRs.
    let complete = read.iter().all(|(_, read)| *read);
    let prs: Vec<PrInfo> = read.into_iter().map(|(info, _)| info).collect();
    if complete {
        daemon.events.report(Activity::PrsRead {
            workspace: &row.id,
            prs: &prs,
        });
        daemon.search.record_pull_requests(&row.id, &prs);
        crate::merged_prs::on_read(daemon, &row.id, &prs);
    }
    Ok(prs)
}

/// The worktree's PR, and whether the forge answered (a failed `gh` or `glab` call reads as no PR).
async fn repo_status(
    forge: Forge,
    store: &Store,
    git: &Git,
    env: &ShellEnv,
    worktree: &WorktreeRow,
) -> (PrInfo, bool) {
    let dir = Path::new(&worktree.path);
    let mut info = PrInfo {
        repo: worktree.repo.clone(),
        group: (worktree.origin != WorktreeOrigin::Workspace)
            .then(|| worktree.group.clone())
            .flatten(),
        branch: worktree.branch.clone(),
        base_branch: worktree.base_branch.clone(),
        ahead: 0,
        dirty: false,
        number: None,
        pr_base_branch: None,
        url: None,
        state: None,
        title: None,
        is_draft: false,
        checks: None,
        review_decision: None,
        mergeable: None,
        merge_methods: Vec::new(),
        can_merge: None,
        merge_blocker: None,
    };
    if !worktree.removed && dir.exists() {
        let base = format!("{}/{}", git.base_remote(dir).await, worktree.base_branch);
        info.ahead = git
            .run(dir, &["rev-list", "--count", &format!("{base}..HEAD")])
            .await
            .ok()
            .and_then(|n| n.trim().parse().ok())
            .unwrap_or(0);
        info.dirty = git
            .run(dir, &["status", "--porcelain"])
            .await
            .is_ok_and(|s| !s.trim().is_empty());
    }
    // A detached checkout (an exploration's) has no branch, so no pull request.
    if worktree.branch.is_empty() {
        return (info, true);
    }
    let found = find_pr_checked(forge, store, git, env, worktree, "all", STATUS_FIELDS).await;
    let answered = found.is_ok();
    if let Ok(Some((mut pr, _))) = found {
        let clone = Path::new(&worktree.clone_path);
        if forge == Forge::Gitlab
            && pr["state"].as_str() == Some("OPEN")
            && let Some(number) = pr["number"].as_u64()
        {
            pr["statusCheckRollup"] = crate::mrs::checks(env, clone, number).await;
        }
        info.merge_blocker = pr["mergeBlocker"].as_str().map(String::from);
        info.number = pr["number"].as_u64();
        info.pr_base_branch = pr["baseRefName"].as_str().map(String::from);
        info.url = pr["url"].as_str().map(String::from);
        info.state = pr["state"].as_str().map(String::from);
        info.title = pr["title"].as_str().map(String::from);
        info.is_draft = pr["isDraft"].as_bool().unwrap_or(false);
        info.checks = combined_checks(&pr["statusCheckRollup"]);
        info.review_decision = pr["reviewDecision"]
            .as_str()
            .filter(|d| !d.is_empty())
            .map(String::from);
        info.mergeable = pr["mergeable"].as_str().map(String::from);
        if info.state.as_deref() == Some("OPEN") {
            let repo = merge_rights(forge, env, clone).await;
            info.merge_methods = repo.methods;
            info.can_merge = repo.can_merge;
        }
    }
    (info, answered)
}

/// What the header shows of a PR.
const STATUS_FIELDS: &str =
    "number,baseRefName,url,state,title,isDraft,statusCheckRollup,reviewDecision,mergeable";

/// What tells a worktree's PR from another's: its head branch and commit, and whether it comes
/// from a fork, which one.
const IDENTITY_FIELDS: &str =
    "headRefName,headRefOid,isCrossRepository,headRepository,headRepositoryOwner";

/// Branches shared by everyone, whatever the repo: a worktree tracking one of them (cut from
/// `origin/main`, say) has not been pushed there, and their PRs are nobody's in particular.
pub(crate) const SHARED_BRANCHES: &[&str] = &[
    "main",
    "master",
    "staging",
    "develop",
    "development",
    "dev",
    "trunk",
    "production",
    "prod",
    "release",
    "gh-pages",
];

/// How a worktree's PR was found.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Found {
    /// Under the worktree's branch name.
    LocalName,
    /// Under the name its branch was pushed under (`git push -u origin HEAD:<name>`).
    Upstream,
}

/// The PR of a worktree's branch in `state` (`all`, `merged`…), with `fields` (and
/// [`IDENTITY_FIELDS`]). First the PR GitHub has under the branch's name, as always (a workspace
/// resuming a PR checks its branch out under that name): the newest whose head is ours (see
/// [`head_is_ours`]). Without one, the PR under the name the branch was pushed under, only when
/// that name is nobody else's (see [`pushed_name`]), its head is ours and its head commit is in
/// the local branch (the PR head is the local tip, or behind it). A PR opened from another
/// workspace is never returned: when in doubt (a git or gh error, several PRs), none is.
pub async fn find_pr(
    forge: Forge,
    store: &Store,
    git: &Git,
    env: &ShellEnv,
    worktree: &WorktreeRow,
    state: &str,
    fields: &str,
) -> Option<(Value, Found)> {
    find_pr_checked(forge, store, git, env, worktree, state, fields)
        .await
        .ok()
        .flatten()
}

/// [`find_pr`], telling a `gh` call that failed (`Err`) from no PR (`Ok(None)`).
pub(crate) async fn find_pr_checked(
    forge: Forge,
    store: &Store,
    git: &Git,
    env: &ShellEnv,
    worktree: &WorktreeRow,
    state: &str,
    fields: &str,
) -> std::result::Result<Option<(Value, Found)>, ()> {
    let branch = worktree.branch.as_str();
    if branch.is_empty() {
        return Ok(None);
    }
    let clone = Path::new(&worktree.clone_path);
    let fields = format!("{fields},{IDENTITY_FIELDS}");
    let prs = pr_list(forge, env, clone, branch, state, &fields)
        .await
        .ok_or(())?;
    let push = push_target(git, clone, branch).await;
    if let Some(pr) = prs.into_iter().find(|pr| {
        head_is_ours(pr, &push) && pr["headRefName"].as_str().is_none_or(|head| head == branch)
    }) {
        return Ok(Some((pr, Found::LocalName)));
    }
    let Some(name) = pushed_name(store, git, clone, worktree).await else {
        return Ok(None);
    };
    let prs = pr_list(forge, env, clone, &name, state, &fields)
        .await
        .ok_or(())?;
    let local = format!("refs/heads/{branch}");
    let mut ours = Vec::new();
    for pr in prs {
        if pr["headRefName"].as_str() != Some(name.as_str())
            || pr["isCrossRepository"].is_null()
            || !head_is_ours(&pr, &push)
        {
            continue;
        }
        let Some(head) = pr["headRefOid"].as_str().filter(|oid| is_object_id(oid)) else {
            continue;
        };
        // Exits 0 only when the head is the local tip or behind it; 1 when not, 128 when git
        // does not know that commit: both mean not ours.
        if git
            .ok(clone, &["merge-base", "--is-ancestor", head, &local])
            .await
        {
            ours.push(pr);
        }
    }
    Ok(only_one(ours).map(|pr| (pr, Found::Upstream)))
}

/// Where a worktree's branch is pushed: whether to the remote the clone's PRs are read from (the
/// repo itself), and which GitHub repo that is, when it is one.
#[derive(Debug, Default, PartialEq)]
struct PushTarget {
    to_base: bool,
    repo: Option<(String, String)>,
}

/// Whether a PR's head is where the branch is pushed: a PR from the repo itself when the branch
/// is pushed to it, a fork's when the branch is pushed to that fork (a fork's clone, its PRs
/// going to the parent). A fork's clone never takes the parent's own PR from a branch of the
/// same name, nor anyone takes another fork's. A PR GitHub says nothing of forks for is the
/// repo's.
fn head_is_ours(pr: &Value, push: &PushTarget) -> bool {
    match pr["isCrossRepository"].as_bool() {
        Some(false) | None => push.to_base,
        Some(true) => push.repo.as_ref().is_some_and(|(owner, name)| {
            pr["headRepositoryOwner"]["login"]
                .as_str()
                .is_some_and(|o| o.eq_ignore_ascii_case(owner))
                && pr["headRepository"]["name"]
                    .as_str()
                    .is_some_and(|n| n.eq_ignore_ascii_case(name))
        }),
    }
}

/// [`PushTarget`] of a local branch, as git pushes it: to `branch.<name>.pushRemote`, else
/// `remote.pushDefault`, else the remote it tracks, else `origin`; at that remote's push URL,
/// else its URL, as configured (not as rewritten by `insteadOf`).
async fn push_target(git: &Git, clone: &Path, branch: &str) -> PushTarget {
    let config = |key: String| async move {
        git.run(clone, &["config", "--get", &key])
            .await
            .ok()
            .filter(|value| !value.is_empty())
    };
    let is_remote = |name: &String| name != "." && !name.starts_with('-');
    let mut remote = None;
    for key in [
        format!("branch.{branch}.pushRemote"),
        "remote.pushDefault".to_string(),
        format!("branch.{branch}.remote"),
    ] {
        if let Some(name) = config(key).await.filter(is_remote) {
            remote = Some(name);
            break;
        }
    }
    let remote = remote.unwrap_or_else(|| "origin".to_string());
    let url = match config(format!("remote.{remote}.pushurl")).await {
        Some(url) => Some(url),
        None => config(format!("remote.{remote}.url")).await,
    };
    let repo = url.as_deref().and_then(crate::github::github_repo);
    let base = git.base_remote(clone).await;
    let base_repo = config(format!("remote.{base}.url"))
        .await
        .as_deref()
        .and_then(crate::github::github_repo);
    let same_repo = |(a, b): &(String, String), (c, d): &(String, String)| {
        a.eq_ignore_ascii_case(c) && b.eq_ignore_ascii_case(d)
    };
    let to_base = repo
        .as_ref()
        .zip(base_repo.as_ref())
        .map_or(remote == base, |(r, b)| same_repo(r, b));
    PushTarget { to_base, repo }
}

/// One PR of several found through the pushed-under name: the only one, else the only open one
/// (a PR closed, then opened again from the same branch); anything else is ambiguous.
fn only_one(mut prs: Vec<Value>) -> Option<Value> {
    if prs.len() == 1 {
        return prs.pop();
    }
    let mut open = prs
        .into_iter()
        .filter(|pr| pr["state"].as_str() == Some("OPEN"));
    let pr = open.next()?;
    open.next().is_none().then_some(pr)
}

/// A full commit id, so never an option nor a ref name.
fn is_object_id(oid: &str) -> bool {
    matches!(oid.len(), 40 | 64) && oid.bytes().all(|b| b.is_ascii_hexdigit())
}

/// Every open PR of the clone's repo, as `pr_list` gives them; `None` when the forge's CLI fails.
/// A GitLab's carry no pipeline: a pipeline's end shows at the next full read.
pub(crate) async fn open_prs(
    forge: Forge,
    env: &ShellEnv,
    clone: &Path,
    fields: &str,
) -> Option<Vec<Value>> {
    match forge {
        Forge::Github => {
            let args = [
                "pr", "list", "--state", "open", "--limit", "200", "--json", fields,
            ];
            gh_json(env, clone, &args).await
        }
        Forge::Gitlab => crate::mrs::open(env, clone).await,
    }
}

/// A repo's merged PRs, (head commit, base branch) by branch name, the `limit` most recent: on
/// GitHub in one `gh pr list`; on a GitLab, its merge requests into `base`, read by pages. `None`
/// when the forge's CLI fails.
pub(crate) async fn merged_heads(
    forge: Forge,
    env: &ShellEnv,
    clone: &Path,
    base: &str,
    limit: u32,
) -> Option<HashMap<String, Vec<(String, String)>>> {
    let prs = match forge {
        Forge::Github => {
            let limit = limit.to_string();
            let args = [
                "pr",
                "list",
                "--state",
                "merged",
                "--limit",
                &limit,
                "--json",
                "headRefName,headRefOid,baseRefName",
            ];
            gh_json(env, clone, &args).await?
        }
        Forge::Gitlab => crate::mrs::merged_into(env, clone, base, limit).await?,
    };
    let mut heads: HashMap<String, Vec<(String, String)>> = HashMap::new();
    for pr in prs {
        if let (Some(name), Some(oid), Some(base)) = (
            pr["headRefName"].as_str(),
            pr["headRefOid"].as_str(),
            pr["baseRefName"].as_str(),
        ) {
            heads
                .entry(name.to_string())
                .or_default()
                .push((oid.to_string(), base.to_string()));
        }
    }
    Some(heads)
}

/// The PRs from the branch `head`: `gh pr list`, or a GitLab's merge requests in the same shape;
/// `None` when the forge's CLI fails.
pub(crate) async fn pr_list(
    forge: Forge,
    env: &ShellEnv,
    clone: &Path,
    head: &str,
    state: &str,
    fields: &str,
) -> Option<Vec<Value>> {
    match forge {
        Forge::Github => gh_pr_list(env, clone, head, state, fields).await,
        Forge::Gitlab => crate::mrs::list(env, clone, head, state).await,
    }
}

/// `gh pr list --head <head>`; `None` when gh fails or answers something else than a list.
async fn gh_pr_list(
    env: &ShellEnv,
    clone: &Path,
    head: &str,
    state: &str,
    fields: &str,
) -> Option<Vec<Value>> {
    let args = [
        "pr", "list", "--head", head, "--state", state, "--limit", "10", "--json", fields,
    ];
    gh_json(env, clone, &args).await
}

/// A `gh` call in `clone` whose answer is a JSON array; none when it fails.
async fn gh_json(env: &ShellEnv, clone: &Path, args: &[&str]) -> Option<Vec<Value>> {
    let _turn = crate::github::cli_turn().await;
    let output = tokio::process::Command::new("gh")
        .args(args)
        .current_dir(clone)
        .env_clear()
        .envs(env.vars())
        .stdin(std::process::Stdio::null())
        .output()
        .await
        .ok()
        .filter(|output| output.status.success())?;
    match serde_json::from_slice(&output.stdout) {
        Ok(Value::Array(prs)) => Some(prs),
        _ => None,
    }
}

/// A local branch of a clone and what it tracks: the remote and the branch there.
#[derive(Debug, Clone, PartialEq)]
struct LocalBranch {
    name: String,
    upstream: Option<(String, String)>,
}

/// The name a worktree's branch was pushed under, when its PR may be looked up by it: the
/// branch tracks a branch of `origin` of another name, which is no shared branch
/// ([`SHARED_BRANCHES`], the worktree's base, origin's default) and neither the name nor the
/// upstream of any other branch of the clone, nor the branch of any other worktree Chauffeur has
/// known in that repo (any workspace, archived ones included).
async fn pushed_name(
    store: &Store,
    git: &Git,
    clone: &Path,
    worktree: &WorktreeRow,
) -> Option<String> {
    let listing = git
        .run(
            clone,
            &[
                "for-each-ref",
                "--format=%(refname)%00%(upstream:remotename)%00%(upstream:remoteref)",
                "refs/heads/",
            ],
        )
        .await
        .ok()?;
    let branches = parse_branches(&listing);
    let others: Vec<String> = store
        .worktrees_of_repo(&worktree.clone_path, &worktree.repo)
        .ok()?
        .into_iter()
        .filter(|w| w.id != worktree.id && !w.branch.is_empty())
        .map(|w| w.branch)
        .collect();
    let default = git.remote_default_branch(clone).await;
    pushed_name_among(
        &branches,
        &worktree.branch,
        &others,
        &[worktree.base_branch.as_str()],
        default.as_deref(),
    )
}

/// `for-each-ref`'s lines: the ref, its upstream's remote and the branch there, NUL-separated.
fn parse_branches(listing: &str) -> Vec<LocalBranch> {
    listing
        .lines()
        .filter_map(|line| {
            let mut fields = line.split('\0');
            let name = fields.next()?.strip_prefix("refs/heads/")?.to_string();
            let remote = fields.next().unwrap_or("");
            let remote_ref = fields.next().unwrap_or("");
            let upstream = remote_ref
                .strip_prefix("refs/heads/")
                .filter(|_| !remote.is_empty())
                .map(|branch| (remote.to_string(), branch.to_string()));
            Some(LocalBranch { name, upstream })
        })
        .collect()
}

fn pushed_name_among(
    branches: &[LocalBranch],
    branch: &str,
    other_worktrees: &[String],
    bases: &[&str],
    default: Option<&str>,
) -> Option<String> {
    let ours = branches.iter().find(|b| b.name == branch)?;
    let (remote, name) = ours.upstream.as_ref()?;
    if remote != "origin" || name == branch || name.is_empty() || name.starts_with('-') {
        return None;
    }
    let shared = SHARED_BRANCHES.contains(&name.as_str())
        || name.starts_with("release/")
        || name.starts_with("releases/")
        || bases.contains(&name.as_str())
        || default == Some(name.as_str());
    let taken = other_worktrees.iter().any(|other| other == name)
        || branches.iter().filter(|b| b.name != branch).any(|b| {
            b.name == *name
                || b.upstream
                    .as_ref()
                    .is_some_and(|(_, upstream)| upstream == name)
        });
    (!shared && !taken).then(|| name.clone())
}

/// How long what a repo allows is trusted.
const RIGHTS_FRESH: Duration = Duration::from_secs(3600);
const STATUS_FRESH: Duration = Duration::from_secs(10);

/// What a repo allows: its merge methods, and whether the user may merge into it.
#[derive(Clone, Default)]
struct MergeRights {
    methods: Vec<MergeMethod>,
    can_merge: Option<bool>,
}

/// What each clone's repo allows, and when GitHub said so.
type RightsCache = Mutex<HashMap<PathBuf, (Instant, MergeRights)>>;

/// What a repo allows, asked of its forge at most once an hour.
async fn merge_rights(forge: Forge, env: &ShellEnv, clone: &Path) -> MergeRights {
    static CACHE: OnceLock<RightsCache> = OnceLock::new();
    let cache = CACHE.get_or_init(Default::default);
    if let Some((at, rights)) = cache.lock().unwrap().get(clone)
        && at.elapsed() < RIGHTS_FRESH
    {
        return rights.clone();
    }
    if forge == Forge::Gitlab {
        let Some((methods, can_merge)) = crate::mrs::merge_rights(env, clone).await else {
            return MergeRights::default();
        };
        let rights = MergeRights { methods, can_merge };
        cache
            .lock()
            .unwrap()
            .insert(clone.to_path_buf(), (Instant::now(), rights.clone()));
        return rights;
    }
    let _turn = crate::github::cli_turn().await;
    let output = tokio::process::Command::new("gh")
        .args([
            "repo",
            "view",
            "--json",
            "squashMergeAllowed,mergeCommitAllowed,rebaseMergeAllowed,viewerPermission",
        ])
        .current_dir(clone)
        .env_clear()
        .envs(env.vars())
        .output()
        .await;
    let Some(output) = output.ok().filter(|o| o.status.success()) else {
        return MergeRights::default();
    };
    let Ok(repo) = serde_json::from_slice::<Value>(&output.stdout) else {
        return MergeRights::default();
    };
    let rights = parse_merge_rights(&repo);
    cache
        .lock()
        .unwrap()
        .insert(clone.to_path_buf(), (Instant::now(), rights.clone()));
    rights
}

/// `gh repo view`'s answer: merging takes write access, so `WRITE`, `MAINTAIN` or `ADMIN`.
fn parse_merge_rights(repo: &Value) -> MergeRights {
    let methods = [
        ("squashMergeAllowed", MergeMethod::Squash),
        ("mergeCommitAllowed", MergeMethod::Merge),
        ("rebaseMergeAllowed", MergeMethod::Rebase),
    ]
    .into_iter()
    .filter(|(key, _)| repo[*key].as_bool() == Some(true))
    .map(|(_, method)| method)
    .collect();
    let can_merge = repo["viewerPermission"]
        .as_str()
        .filter(|p| !p.is_empty())
        .map(|p| matches!(p, "WRITE" | "MAINTAIN" | "ADMIN"));
    MergeRights { methods, can_merge }
}

/// Merges the open PRs of `params.prs`, in order, with `gh pr merge`; the first failure stops
/// the rest. GitHub decides what may be merged (checks, reviews, branch protection). A PR stacked
/// on one merged before is first pointed at where that one landed: GitHub retargets it only once
/// the merged branch is deleted, and it would otherwise merge into that branch.
pub async fn merge(daemon: &Arc<Daemon>, params: &MergePrsParams) -> Result<Vec<MergeOutcome>> {
    let row = daemon.workspaces.row(&params.workspace)?;
    crate::workspaces::read_only(&row, "it has no pull request")?;
    let statuses = status(daemon, &row.id).await?;
    let targets = if params.prs.is_empty() {
        merge_order(&statuses)
    } else {
        params.prs.clone()
    };
    if targets.is_empty() {
        return Err(Error::BadRequest(format!(
            "{} has no open pull request",
            row.slug
        )));
    }
    let worktrees = daemon.store.worktrees_of(&row.id)?;
    let forge = daemon.settings.get().forge;
    // Where each merged PR landed: its repo and head branch, the branch it merged into.
    let mut landed: HashMap<PrRef, String> = statuses
        .iter()
        .filter(|pr| pr.state.as_deref() == Some("MERGED"))
        .filter_map(|pr| Some((pr_ref(pr), pr.pr_base_branch.clone()?)))
        .collect();
    let mut outcomes = Vec::new();
    let mut failed = false;
    for target in &targets {
        let PrRef { repo, branch } = target.clone();
        if failed {
            outcomes.push(MergeOutcome {
                repo,
                branch: branch.clone(),
                merged: false,
                error: Some("not merged: an earlier pull request failed".into()),
            });
            continue;
        }
        let pr = statuses
            .iter()
            .find(|pr| pr_ref(pr) == *target && pr.state.as_deref() == Some("OPEN"));
        let clone = worktrees
            .iter()
            .find(|w| w.repo == repo && w.branch == branch && !w.removed)
            .map(|w| PathBuf::from(&w.clone_path));
        let (Some(pr), Some(clone)) = (pr, clone) else {
            failed = true;
            outcomes.push(MergeOutcome {
                error: Some(format!("{repo} has no open pull request on {branch}")),
                repo,
                branch,
                merged: false,
            });
            continue;
        };
        let number = pr.number.unwrap_or_default().to_string();
        let mut base = pr
            .pr_base_branch
            .clone()
            .unwrap_or_else(|| pr.base_branch.clone());
        let mut error = None;
        let mut retargeted = false;
        let below = PrRef {
            repo: repo.clone(),
            branch: base.clone(),
        };
        if let Some(onto) = landed.get(&below).cloned() {
            let retarget = match forge {
                Forge::Github => ["pr", "edit", &number, "--base", &onto]
                    .map(String::from)
                    .into(),
                Forge::Gitlab => crate::mrs::retarget_args(&number, &onto),
            };
            match forge_cli(daemon, forge, &clone, &retarget).await {
                Ok(()) => {
                    base = onto;
                    retargeted = true;
                }
                Err(e) => error = Some(format!("could not point it at {onto}: {e}")),
            }
        } else if let Some(below) = statuses
            .iter()
            .find(|other| pr_ref(other) == below && other.state.as_deref() == Some("OPEN"))
        {
            error = Some(format!(
                "stacked on #{}, which is not merged",
                below.number.unwrap_or_default()
            ));
        }
        if error.is_none() {
            // GitHub takes a moment to recompute a retargeted PR; until then it refuses it.
            let attempts = if retargeted { 4 } else { 1 };
            for attempt in 1..=attempts {
                let merge = match forge {
                    Forge::Github => ["pr", "merge", &number, params.method.flag()]
                        .map(String::from)
                        .into(),
                    Forge::Gitlab => crate::mrs::merge_args(&number, params.method),
                };
                error = forge_cli(daemon, forge, &clone, &merge).await.err();
                if error.is_none() || attempt == attempts {
                    break;
                }
                tokio::time::sleep(Duration::from_secs(3)).await;
            }
        }
        match &error {
            None => {
                landed.insert(target.clone(), base.clone());
                daemon.workspaces.progress(
                    &row.id,
                    format!(
                        "{repo} #{number} merged into {base} ({})",
                        method_name(params.method)
                    ),
                )
            }
            Some(error) => daemon
                .workspaces
                .warn(&row.id, format!("{repo} #{number} not merged: {error}")),
        }
        failed = error.is_some();
        outcomes.push(MergeOutcome {
            repo,
            branch: branch.clone(),
            merged: error.is_none(),
            error,
        });
    }
    forget_status(&row.id);
    Ok(outcomes)
}

/// Runs the forge's CLI (`gh` or `glab`) in a clone; its error is the last line it printed,
/// without its "X " or "! " mark.
pub(crate) async fn forge_cli(
    daemon: &Daemon,
    forge: Forge,
    clone: &Path,
    args: &[String],
) -> std::result::Result<(), String> {
    let (cli, not_connected) = match forge {
        Forge::Github => ("gh", crate::github::NOT_CONNECTED),
        Forge::Gitlab => ("glab", crate::mrs::NOT_CONNECTED),
    };
    let _turn = crate::github::cli_turn().await;
    let output = tokio::process::Command::new(cli)
        .args(args)
        .current_dir(clone)
        .env_clear()
        .envs(daemon.shell_env.vars())
        .stdin(std::process::Stdio::null())
        .output()
        .await
        .map_err(|error| match error.kind() {
            std::io::ErrorKind::NotFound => not_connected.to_string(),
            _ => format!("could not run {cli}: {error}"),
        })?;
    if output.status.success() {
        return Ok(());
    }
    let stderr = String::from_utf8_lossy(&output.stderr);
    let line = stderr.trim().lines().last().unwrap_or(match forge {
        Forge::Github => "gh failed",
        Forge::Gitlab => "glab failed",
    });
    let line = line
        .strip_prefix("X ")
        .or_else(|| line.strip_prefix("! "))
        .unwrap_or(line);
    Err(line.to_string())
}

fn pr_ref(pr: &PrInfo) -> PrRef {
    PrRef {
        repo: pr.repo.clone(),
        branch: pr.branch.clone(),
    }
}

/// The open PRs, in the order they are merged by default: APIs first (the front end may need what
/// they add), then the others as the status lists them (the workspace's own, then its agents' by
/// group); a PR stacked on another of its repo always after it.
pub fn merge_order(prs: &[PrInfo]) -> Vec<PrRef> {
    let open: Vec<&PrInfo> = prs
        .iter()
        .filter(|pr| pr.state.as_deref() == Some("OPEN"))
        .collect();
    let (apis, others): (Vec<&PrInfo>, Vec<&PrInfo>) = open
        .into_iter()
        .partition(|pr| pr.repo.to_lowercase().contains("api"));
    let mut order: Vec<&PrInfo> = apis.into_iter().chain(others).collect();
    let (mut i, mut moves) = (0, 0);
    while i < order.len() && moves < order.len() * order.len() {
        let below = order.iter().position(|pr| {
            pr.repo == order[i].repo && order[i].pr_base_branch.as_ref() == Some(&pr.branch)
        });
        match below {
            Some(below) if below > i => {
                let pr = order.remove(i);
                order.insert(below, pr);
                moves += 1;
            }
            _ => i += 1,
        }
    }
    order.into_iter().map(pr_ref).collect()
}

fn method_name(method: MergeMethod) -> &'static str {
    match method {
        MergeMethod::Squash => "squash",
        MergeMethod::Merge => "merge commit",
        MergeMethod::Rebase => "rebase",
    }
}

/// Folds GitHub's check runs and statuses into one state.
fn combined_checks(rollup: &Value) -> Option<String> {
    let checks = rollup.as_array()?;
    if checks.is_empty() {
        return None;
    }
    let mut pending = false;
    for check in checks {
        let state = check["conclusion"]
            .as_str()
            .filter(|c| !c.is_empty())
            .or(check["state"].as_str())
            .or(check["status"].as_str())
            .unwrap_or("")
            .to_uppercase();
        match state.as_str() {
            "FAILURE" | "ERROR" | "TIMED_OUT" | "CANCELLED" | "ACTION_REQUIRED"
            | "STARTUP_FAILURE" => {
                return Some("FAILURE".into());
            }
            "SUCCESS" | "NEUTRAL" | "SKIPPED" => {}
            _ => pending = true,
        }
    }
    Some(if pending { "PENDING" } else { "SUCCESS" }.into())
}

/// The request sent to the workspace's agent to open its PRs: with `open-pr` and `shepherd-pr`
/// skills when installed (the first opens each PR ready for review, the second drives it through
/// CI and the AI review, never merging), the repo's own conventions otherwise.
pub fn create_prompt(
    forge: Forge,
    prs: &[PrInfo],
    tickets: &[String],
    draft: bool,
    instructions: Option<&str>,
) -> String {
    // The words of the forge the installation goes through (docs/adr/gitlab-as-the-forge.md).
    let (requests, request, by_hand, short) = match forge {
        Forge::Github => ("pull requests", "pull request", "open it yourself", "PR"),
        Forge::Gitlab => (
            "merge requests",
            "merge request",
            "open it yourself with `glab mr create`",
            "MR",
        ),
    };
    let mut out = format!(
        "Open the {requests} of this workspace, one per repo below that has commits ahead of its base branch or uncommitted work that belongs to the task (skip the others).\n\n\
1. In each such repo's folder: commit that work and push the branch.\n\
2. Open its {request} with an `open-pr` skill when one is available",
    );
    out.push_str(if draft {
        ", as a draft"
    } else {
        ", ready for review"
    });
    out.push_str(&format!(
        "; without it, {by_hand} against the base branch, following the repo's own conventions.\n\
3. Once every {request} exists, edit each one's description to link the others of this workspace, and list their URLs.\n\
4. Then drive each {request} with a `shepherd-pr` skill when one is available: CI and the AI review, until it is ready for a human. Never merge: the user does.\n\n",
    ));
    for pr in prs {
        out.push_str(&format!(
            "- {}: branch `{}` → `{}`, {} commit(s) ahead{}{}\n",
            match &pr.group {
                Some(group) => format!(
                    "{} in `{}/{group}/{}`",
                    pr.repo,
                    crate::paths::AGENT_WORKTREES_DIR,
                    pr.repo
                ),
                None => pr.repo.clone(),
            },
            pr.branch,
            pr.base_branch,
            pr.ahead,
            if pr.dirty {
                ", uncommitted changes"
            } else {
                ""
            },
            pr.url
                .as_ref()
                .map(|u| format!(
                    ", existing {short} {u} ({})",
                    pr.state.clone().unwrap_or_default()
                ))
                .unwrap_or_default()
        ));
    }
    if !tickets.is_empty() {
        out.push_str(&format!("\nLinear tickets: {}\n", tickets.join(", ")));
    }
    if let Some(extra) = instructions.filter(|i| !i.trim().is_empty()) {
        out.push_str(&format!("\n{extra}\n"));
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn pr(repo: &str, state: &str) -> PrInfo {
        PrInfo {
            repo: repo.into(),
            group: None,
            branch: format!("{repo}-branch"),
            base_branch: "main".into(),
            ahead: 1,
            dirty: false,
            number: Some(1),
            pr_base_branch: Some("main".into()),
            url: None,
            state: Some(state.into()),
            title: None,
            is_draft: false,
            checks: None,
            review_decision: None,
            mergeable: None,
            merge_methods: Vec::new(),
            can_merge: None,
            merge_blocker: None,
        }
    }

    fn worktree(repo: &str, branch: &str) -> WorktreeRow {
        WorktreeRow {
            id: format!("{repo}-wt"),
            workspace_id: "ws".into(),
            repo: repo.into(),
            clone_path: format!("/clones/{repo}"),
            path: format!("/ws/{repo}"),
            branch: branch.into(),
            base_branch: "main".into(),
            base_commit: None,
            origin: WorktreeOrigin::Workspace,
            group: None,
            removed: false,
            snapshot_ref: None,
            created_at: String::new(),
            created_branch: true,
        }
    }

    #[test]
    fn a_workspace_is_read_again_only_when_its_open_prs_change() {
        let worktrees = [worktree("web", "jc/facets")];
        let listing =
            |prs: Value| HashMap::from([("/clones/web".to_string(), prs.as_array().cloned())]);
        let open = |number: u64, head: &str, checks: &str| {
            json!({"number": number, "headRefName": head, "isCrossRepository": false,
                   "statusCheckRollup": [{"conclusion": checks}]})
        };
        let signature = |prs: Value, known: Option<&Known>| {
            open_signature(&worktrees, known, &listing(prs)).expect("the clone was listed")
        };

        let running = signature(
            json!([open(7, "jc/facets", "PENDING"), open(8, "other", "SUCCESS")]),
            None,
        );
        assert_eq!(
            running,
            signature(
                json!([open(7, "jc/facets", "PENDING"), open(8, "other", "FAILURE")]),
                None
            ),
            "another branch's PR changes nothing"
        );
        assert_ne!(
            running,
            signature(json!([open(7, "jc/facets", "SUCCESS")]), None),
            "its checks changed"
        );
        assert_ne!(
            running,
            signature(json!([]), None),
            "it was merged or closed"
        );
        assert_ne!(
            signature(json!([]), None),
            signature(json!([open(9, "jc/facets", "PENDING")]), None),
            "one was opened"
        );
        let mut from_fork = open(10, "jc/facets", "PENDING");
        from_fork["isCrossRepository"] = json!(true);
        assert_ne!(
            signature(json!([]), None),
            signature(json!([from_fork]), None),
            "one was opened from a fork, maybe the branch's own"
        );

        // A PR found under the name the branch was pushed under is followed by its number.
        let mut found = pr("web", "OPEN");
        found.number = Some(12);
        let known = Known {
            prs: vec![found],
            open: String::new(),
            at: Instant::now(),
        };
        assert_ne!(
            signature(json!([open(12, "facets", "PENDING")]), Some(&known)),
            signature(json!([open(12, "facets", "SUCCESS")]), Some(&known))
        );

        let failed = HashMap::from([("/clones/web".to_string(), None)]);
        assert!(
            open_signature(&worktrees, None, &failed).is_none(),
            "a failed listing tells nothing"
        );
    }

    #[test]
    fn workspaces_read_together_are_read_again_a_few_at_a_time() {
        let ago = |seconds: u64| Instant::now() - Duration::from_secs(seconds);
        let known = |open: &str, at: Instant| Known {
            prs: Vec::new(),
            open: open.into(),
            at,
        };
        let mut read = HashMap::new();
        for (id, seconds) in [("a", 400), ("b", 360), ("c", 330), ("d", 320), ("e", 310)] {
            read.insert(id.to_string(), known("same", ago(seconds)));
        }
        read.insert("fresh".to_string(), known("same", ago(5)));
        read.insert("changed".to_string(), known("before", ago(5)));
        read.insert("unlisted".to_string(), known("same", ago(5)));
        let signatures = ["a", "b", "c", "d", "e", "fresh", "changed", "new"]
            .map(|id| {
                let open = if id == "changed" { "after" } else { "same" };
                (id.to_string(), Some(open.to_string()))
            })
            .into_iter()
            .chain([("unlisted".to_string(), None)])
            .collect();
        let due: Vec<String> = due_reads(signatures, &read)
            .into_iter()
            .map(|(id, _)| id)
            .collect();
        assert_eq!(due, ["changed", "new", "a", "b", "c"]);
    }

    #[test]
    fn merging_takes_write_access() {
        let rights = |permission: &str| {
            parse_merge_rights(&json!({
                "squashMergeAllowed": true,
                "mergeCommitAllowed": false,
                "rebaseMergeAllowed": true,
                "viewerPermission": permission,
            }))
        };
        assert_eq!(
            rights("WRITE").methods,
            [MergeMethod::Squash, MergeMethod::Rebase]
        );
        for permission in ["WRITE", "MAINTAIN", "ADMIN"] {
            assert_eq!(rights(permission).can_merge, Some(true), "{permission}");
        }
        for permission in ["TRIAGE", "READ"] {
            assert_eq!(rights(permission).can_merge, Some(false), "{permission}");
        }
        assert_eq!(rights("").can_merge, None);
    }

    #[test]
    fn apis_are_merged_first() {
        let prs = [pr("web", "OPEN"), pr("infra", "MERGED"), pr("api", "OPEN")];
        assert_eq!(branches(&merge_order(&prs)), ["api-branch", "web-branch"]);
    }

    fn branches(order: &[PrRef]) -> Vec<&str> {
        order.iter().map(|pr| pr.branch.as_str()).collect()
    }

    #[test]
    fn a_stacked_pr_is_merged_after_the_one_below_it() {
        let stacked = |group: &str, base: &str| PrInfo {
            group: Some(group.into()),
            branch: group.into(),
            pr_base_branch: Some(base.into()),
            ..pr("web", "OPEN")
        };
        // Listed top of the stack first, the API in the middle.
        let prs = [
            stacked("abc-3", "abc-2"),
            stacked("abc-2", "abc-1"),
            pr("api", "OPEN"),
            stacked("abc-1", "main"),
        ];
        assert_eq!(
            branches(&merge_order(&prs)),
            ["api-branch", "abc-1", "abc-2", "abc-3"]
        );
    }

    #[test]
    fn a_pr_is_stacked_only_on_one_of_its_repo() {
        // Both repos on the workspace's branch; an agent's PR in alpha targets it.
        let own = |repo: &str| PrInfo {
            branch: "jc/dec".into(),
            ..pr(repo, "OPEN")
        };
        let sub = PrInfo {
            group: Some("abc-1".into()),
            branch: "jc/dec--abc-1".into(),
            pr_base_branch: Some("jc/dec".into()),
            ..pr("alpha", "OPEN")
        };
        let order = merge_order(&[sub.clone(), own("beta"), own("alpha")]);
        let refs: Vec<(&str, &str)> = order
            .iter()
            .map(|pr| (pr.repo.as_str(), pr.branch.as_str()))
            .collect();
        assert_eq!(
            refs,
            [
                ("beta", "jc/dec"),
                ("alpha", "jc/dec"),
                ("alpha", "jc/dec--abc-1")
            ]
        );
    }

    #[test]
    fn the_prompt_speaks_of_merge_requests_on_gitlab() {
        let github = create_prompt(Forge::Github, &[pr("web", "OPEN")], &[], false, None);
        assert!(github.starts_with("Open the pull requests of this workspace"));
        assert!(!github.contains("merge request") && !github.contains("glab"));
        let existing = PrInfo {
            url: Some("https://gitlab.example.com/g/web/-/merge_requests/3".into()),
            ..pr("web", "OPEN")
        };
        let gitlab = create_prompt(Forge::Gitlab, &[existing], &[], false, None);
        assert!(gitlab.starts_with("Open the merge requests of this workspace"));
        assert!(gitlab.contains("open it yourself with `glab mr create`"));
        assert!(gitlab.contains("existing MR ") && !gitlab.contains("pull request"));
    }

    #[test]
    fn the_prompt_names_an_agent_worktree_s_folder() {
        let sub = PrInfo {
            group: Some("abc-3214".into()),
            branch: "abc-3214-runs".into(),
            ..pr("web", "OPEN")
        };
        let prompt = create_prompt(Forge::Github, &[pr("web", "OPEN"), sub], &[], false, None);
        assert!(prompt.contains("- web: branch `web-branch`"));
        assert!(prompt.contains("- web in `.worktrees/abc-3214/web`: branch `abc-3214-runs`"));
    }

    fn local(name: &str, upstream: Option<(&str, &str)>) -> LocalBranch {
        LocalBranch {
            name: name.into(),
            upstream: upstream.map(|(remote, branch)| (remote.into(), branch.into())),
        }
    }

    #[test]
    fn branches_are_read_with_what_they_track() {
        let listing = "refs/heads/jc/ws--menu\0origin\0refs/heads/jc/menu\n\
refs/heads/jc/ws\0\0\n\
refs/heads/local-only\0.\0refs/heads/main";
        assert_eq!(
            parse_branches(listing),
            [
                local("jc/ws--menu", Some(("origin", "jc/menu"))),
                local("jc/ws", None),
                local("local-only", Some((".", "main"))),
            ]
        );
    }

    #[test]
    fn a_pushed_under_name_is_used_only_when_it_is_nobody_else_s() {
        let ours = "jc/ws--menu";
        let with = |upstream: (&str, &str), more: &[LocalBranch]| {
            let mut branches = vec![local(ours, Some(upstream))];
            branches.extend_from_slice(more);
            branches
        };
        let name = |branches: &[LocalBranch], others: &[&str]| {
            let others: Vec<String> = others.iter().map(|o| o.to_string()).collect();
            pushed_name_among(branches, ours, &others, &["staging"], Some("trunk-ish"))
        };
        // Pushed as jc/menu: looked up under it.
        assert_eq!(
            name(&with(("origin", "jc/menu"), &[]), &[]).as_deref(),
            Some("jc/menu")
        );
        // Not pushed, pushed under its own name, or to another remote (a fork): no second name.
        assert_eq!(name(&[local(ours, None)], &[]), None);
        assert_eq!(name(&with(("origin", ours), &[]), &[]), None);
        assert_eq!(name(&with(("fork", "jc/menu"), &[]), &[]), None);
        // Tracking a shared branch: the base, origin's default, main and the like.
        for shared in [
            "main",
            "master",
            "develop",
            "staging",
            "trunk-ish",
            "release/1.2",
        ] {
            assert_eq!(name(&with(("origin", shared), &[]), &[]), None, "{shared}");
        }
        // The name is another worktree's branch (in the store, even with its branch deleted),
        // another branch of the clone, or what another branch tracks.
        assert_eq!(name(&with(("origin", "jc/menu"), &[]), &["jc/menu"]), None);
        assert_eq!(
            name(&with(("origin", "jc/menu"), &[local("jc/menu", None)]), &[]),
            None
        );
        assert_eq!(
            name(
                &with(
                    ("origin", "jc/menu"),
                    &[local("jc/other--menu", Some(("origin", "jc/menu")))]
                ),
                &[]
            ),
            None
        );
        // Unrelated branches and worktrees do not matter.
        assert_eq!(
            name(
                &with(
                    ("origin", "jc/menu"),
                    &[local("jc/other", Some(("origin", "jc/other")))]
                ),
                &["jc/ws", "jc/third"]
            )
            .as_deref(),
            Some("jc/menu")
        );
    }

    #[test]
    fn a_pr_is_ours_only_from_where_the_branch_is_pushed() {
        let pr = |cross: bool, owner: &str, name: &str| {
            json!({
                "isCrossRepository": cross,
                "headRepositoryOwner": {"login": owner},
                "headRepository": {"name": name},
            })
        };
        let parent = pr(false, "acme", "chauffeur-core");
        let fork_pr = pr(true, "stan", "Chauffeur-Core");
        // A clone of the repo itself, pushing to it: its own PRs, no fork's.
        let own = PushTarget {
            to_base: true,
            repo: Some(("acme".into(), "chauffeur-core".into())),
        };
        assert!(head_is_ours(&parent, &own));
        assert!(!head_is_ours(&fork_pr, &own));
        // A fork's clone, pushing to the fork: the fork's PR, never the parent's own one from a
        // branch of the same name, nor another fork's.
        let fork = PushTarget {
            to_base: false,
            repo: Some(("Stan".into(), "chauffeur-core".into())),
        };
        assert!(head_is_ours(&fork_pr, &fork));
        assert!(!head_is_ours(&parent, &fork));
        assert!(!head_is_ours(&pr(true, "someone", "chauffeur-core"), &fork));
        assert!(!head_is_ours(&pr(true, "stan", "other"), &fork));
        // Pushed to no GitHub repo we can name: no fork's PR. GitHub saying nothing of forks: the
        // repo's own.
        assert!(!head_is_ours(&fork_pr, &PushTarget::default()));
        assert!(head_is_ours(&json!({}), &own));
        assert!(!head_is_ours(&json!({}), &fork));
    }

    /// A `gh` that answers `[]` after a moment, logging how many copies of it run at its start.
    fn counting_gh(dir: &Path) -> ShellEnv {
        let script = dir.join("gh");
        std::fs::write(
            &script,
            "#!/bin/sh\nrunning=\"$(dirname \"$0\")/running\"\nmkdir -p \"$running\"\n\
             touch \"$running/$$\"\nls \"$running\" | wc -l >> \"$(dirname \"$0\")/counts\"\n\
             sleep 0.3\nrm \"$running/$$\"\necho '[]'\n",
        )
        .unwrap();
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();
        let env = ShellEnv::new();
        let path = format!("{}:/usr/bin:/bin", dir.display());
        env.set_vars([("PATH".to_string(), path)].into());
        env
    }

    #[tokio::test]
    async fn no_more_than_three_gh_run_at_once_however_many_reads_fall_due_together() {
        let dir = tempfile::tempdir().unwrap();
        let env = counting_gh(dir.path());
        let reads = (0..12).map(|_| gh_json(&env, dir.path(), &["pr", "list"]));
        let answers = futures_util::future::join_all(reads).await;
        assert!(
            answers
                .iter()
                .all(|answer| answer.as_deref() == Some(&[][..]))
        );
        let counts = std::fs::read_to_string(dir.path().join("counts")).unwrap();
        let most = counts
            .lines()
            .filter_map(|n| n.trim().parse::<usize>().ok())
            .max();
        assert_eq!(counts.lines().count(), 12);
        assert!(most.is_some_and(|most| most <= 3), "at once: {most:?}");
    }

    #[tokio::test]
    async fn a_push_url_to_a_fork_excludes_the_parents_pr() {
        let dir = tempfile::tempdir().unwrap();
        let git = Git::new(ShellEnv::new());
        let clone = dir.path();
        git.run(clone, &["init", "-q"]).await.unwrap();
        for (key, url) in [
            ("remote.origin.url", "https://github.com/acme/web.git"),
            ("remote.origin.pushurl", "git@github.com:stan/web.git"),
        ] {
            git.run(clone, &["config", key, url]).await.unwrap();
        }
        let push = push_target(&git, clone, "feature").await;
        let parent = json!({"isCrossRepository": false});
        let fork = json!({
            "isCrossRepository": true,
            "headRepositoryOwner": {"login": "stan"},
            "headRepository": {"name": "web"},
        });
        assert_eq!(
            [parent, fork.clone()]
                .into_iter()
                .find(|pr| head_is_ours(pr, &push)),
            Some(fork),
        );
    }

    #[test]
    fn several_prs_under_a_pushed_under_name_are_ambiguous_unless_one_is_open() {
        let pr = |number: u64, state: &str| json!({"number": number, "state": state});
        let numbers = |prs: Vec<Value>| only_one(prs).and_then(|pr| pr["number"].as_u64());
        assert_eq!(numbers(vec![]), None);
        assert_eq!(numbers(vec![pr(1, "MERGED")]), Some(1));
        assert_eq!(numbers(vec![pr(2, "OPEN"), pr(1, "CLOSED")]), Some(2));
        assert_eq!(numbers(vec![pr(2, "MERGED"), pr(1, "MERGED")]), None);
        assert_eq!(numbers(vec![pr(2, "OPEN"), pr(1, "OPEN")]), None);
        assert!(is_object_id(&"a".repeat(40)));
        assert!(!is_object_id("--upload-pack=x"));
        assert!(!is_object_id("abc123"));
    }

    #[test]
    fn checks_fold_to_the_worst_state() {
        assert_eq!(combined_checks(&json!([])), None);
        assert_eq!(
            combined_checks(&json!([{"conclusion": "SUCCESS"}, {"state": "SUCCESS"}])).as_deref(),
            Some("SUCCESS")
        );
        assert_eq!(
            combined_checks(
                &json!([{"conclusion": "SUCCESS"}, {"status": "IN_PROGRESS", "conclusion": ""}])
            )
            .as_deref(),
            Some("PENDING")
        );
        assert_eq!(
            combined_checks(&json!([{"conclusion": "FAILURE"}, {"status": "IN_PROGRESS"}]))
                .as_deref(),
            Some("FAILURE")
        );
    }
}
