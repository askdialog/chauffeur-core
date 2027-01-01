//! Pull requests: one per repo of a workspace, read with `gh`, opened by the agent on request
//! (with `open-pr` and `shepherd-pr` skills when installed), merged by the user one repo after
//! the other.

mod open;
pub(crate) mod releases;

use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};

use std::time::{Duration, Instant};

use chauffeur_protocol::client::{
    Forge, MergeMethod, MergeOutcome, MergePending, MergePrsParams, MergeReadyParams, PrCheck,
    PrChecksParams, PrChecksResult, PrDescribeParams, PrDescription, PrHoldup, PrInfo, PrMerging,
    PrNotReady, PrReadFailure, PrRef, WorkspacePrs,
};
use chauffeur_protocol::model::{WorkspaceState, WorktreeOrigin};
use futures_util::StreamExt;
use serde_json::Value;

use crate::events::Activity;
use crate::git::Git;
use crate::shellenv::ShellEnv;
use crate::store::{Store, WorkspaceRow, WorktreeRow, now};
use crate::{Daemon, Error, Result};

pub(crate) use open::{Listing, Wanted};

/// A workspace's `status` read lately, or being read.
type StatusCell = Arc<tokio::sync::OnceCell<Vec<PrInfo>>>;

/// A pull request being merged by this daemon, by the clone and branch of its worktree, until
/// dropped.
struct UnderWay((String, String));

impl UnderWay {
    fn all() -> &'static Mutex<HashSet<(String, String)>> {
        static ALL: OnceLock<Mutex<HashSet<(String, String)>>> = OnceLock::new();
        ALL.get_or_init(Default::default)
    }

    fn of(worktree: &WorktreeRow) -> (String, String) {
        (worktree.clone_path.clone(), worktree.branch.clone())
    }

    /// Refused while another merge of it is under way.
    fn start(worktree: &WorktreeRow) -> std::result::Result<UnderWay, String> {
        let pr = UnderWay::of(worktree);
        match UnderWay::all().lock().unwrap().insert(pr.clone()) {
            true => Ok(UnderWay(pr)),
            false => Err("it is already being merged".into()),
        }
    }

    fn holds(worktree: &WorktreeRow) -> bool {
        let pr = UnderWay::of(worktree);
        UnderWay::all().lock().unwrap().contains(&pr)
    }
}

impl Drop for UnderWay {
    fn drop(&mut self) {
        UnderWay::all().lock().unwrap().remove(&self.0);
    }
}

fn status_cache() -> &'static Mutex<HashMap<String, (Instant, StatusCell)>> {
    static CACHE: OnceLock<Mutex<HashMap<String, (Instant, StatusCell)>>> = OnceLock::new();
    CACHE.get_or_init(Default::default)
}

/// `status` for `pr.status`: the Office and the workspace view ask for the same workspaces within
/// seconds of each other, and each read runs git and `gh` in every worktree. The calls that arrive
/// while one reads wait for its answer, which then serves for `STATUS_FRESH`, until a turn of the
/// workspace ends or a merge (`forget_status`). A forge that did not answer is asked again at the
/// next call.
pub async fn cached_status(daemon: &Arc<Daemon>, workspace: &str) -> Result<Vec<PrInfo>> {
    cached(daemon, workspace, Ask::Always).await
}

/// `cached_status` for Chauffeur itself, not for what the user looks at: GitHub is not asked once
/// its quota is used up.
pub(crate) async fn watched_status(daemon: &Arc<Daemon>, workspace: &str) -> Result<Vec<PrInfo>> {
    cached(daemon, workspace, Ask::WithinQuota).await
}

async fn cached(daemon: &Arc<Daemon>, workspace: &str, ask: Ask) -> Result<Vec<PrInfo>> {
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
    let none = HashSet::new();
    let prs = cell
        .get_or_try_init(|| read_status(daemon, &id, ask, &none))
        .await?;
    if unread(prs) {
        forget_status(&id);
    }
    Ok(prs.clone())
}

/// The next `cached_status` of the workspace reads it again.
pub fn forget_status(workspace: &str) {
    status_cache().lock().unwrap().remove(workspace);
}

/// What was last read of a workspace's PRs, whoever asked for it.
#[derive(Clone)]
struct Known {
    prs: Vec<PrInfo>,
    /// The open PRs of its repos `overview` last had it read against (`open_signature`).
    open: String,
    /// When their read began.
    at: Instant,
    /// When the last one that asked for every branch began: some leave out those never pushed.
    whole_at: Instant,
    /// RFC 3339: when it ended.
    read_at: String,
}

impl Known {
    /// Its PRs of a repo that were open, to follow until they are merged or closed.
    fn open_in(&self, repo: &str) -> impl Iterator<Item = &PrInfo> {
        self.prs
            .iter()
            .filter(move |pr| pr.repo == repo && pr.state.as_deref() == Some("OPEN"))
    }
}

/// The workspaces' PRs as last read: the header, the sidebar and a merge read each for itself, and
/// all say the same.
#[derive(Default)]
pub struct Reads {
    /// By workspace.
    known: Mutex<HashMap<String, Known>>,
    /// By workspace: when the last read that was reported began.
    reported: Mutex<HashMap<String, Instant>>,
    /// When `overview` last looked for what changed; held while it does.
    looked: tokio::sync::Mutex<Option<Instant>>,
    resting: Mutex<Option<Rest>>,
}

/// GitHub left alone, the quota of the user's account being used up.
#[derive(Clone)]
struct Rest {
    began: Instant,
    until: Instant,
    /// In GitHub's words.
    why: String,
}

impl Reads {
    fn of(&self, workspace: &str) -> Option<Known> {
        self.known.lock().unwrap().get(workspace).cloned()
    }

    /// Keeps what a read that began at `at` gave, answered or not; not over a later one's. `whole`
    /// when it asked for every branch.
    fn keep(&self, workspace: &str, prs: &[PrInfo], at: Instant, whole: bool) {
        let mut known = self.known.lock().unwrap();
        let before = known.get(workspace);
        if before.is_some_and(|before| before.at > at) {
            return;
        }
        let read = Known {
            prs: prs.to_vec(),
            open: before.map(|before| before.open.clone()).unwrap_or_default(),
            at,
            whole_at: before
                .filter(|_| !whole)
                .map_or(at, |before| before.whole_at),
            read_at: now(),
        };
        known.insert(workspace.to_string(), read);
    }

    /// Leaves GitHub alone for `wait`, or until the end of the rest under way when it is later: the
    /// open PRs are not asked for. Whether that rest begins.
    fn rest(&self, wait: Duration, why: String) -> bool {
        let began = Instant::now();
        let until = began + wait;
        let mut resting = self.resting.lock().unwrap();
        if let Some(rest) = resting.as_mut().filter(|rest| rest.until > began) {
            rest.until = rest.until.max(until);
            return false;
        }
        *resting = Some(Rest { began, until, why });
        true
    }

    /// The rest under way.
    fn resting(&self) -> Option<Rest> {
        let resting = self.resting.lock().unwrap().clone();
        resting.filter(|rest| rest.until > Instant::now())
    }

    /// Whether GitHub is left alone now: only what the user looks at is asked for.
    pub(crate) fn rests(&self) -> bool {
        self.resting().is_some()
    }

    /// Runs `report` for a whole read that began at `at`, unless a later one was reported: it would
    /// bring back a pull request merged since, to be told as merged again. One read at a time.
    fn report(&self, workspace: &str, at: Instant, report: impl FnOnce()) {
        let mut reported = self.reported.lock().unwrap();
        let last = reported.entry(workspace.to_string()).or_insert(at);
        if *last <= at {
            *last = at;
            report();
        }
    }
}

/// Whether the forge did not answer for one of `prs`: it is as of before, or unknown.
fn unread(prs: &[PrInfo]) -> bool {
    prs.iter().any(|pr| pr.read_failure.is_some())
}

/// A workspace is read again after this even when its open PRs look the same: one opened and merged
/// between two rounds, or a merge GitHub lists late, does not show in them.
const OVERVIEW_FULL: Duration = Duration::from_secs(300);
/// The branches never pushed, as far as git tells, are left out of those reads but once in this: a
/// push by URL leaves no trace in the clone.
const OVERVIEW_UNPUSHED: Duration = Duration::from_secs(1800);
/// Calls within this of the last one get its answer: several windows of the app ask together.
const OVERVIEW_FRESH: Duration = Duration::from_secs(10);
/// A workspace the forge did not answer for is read again once it lists the open PRs, no more often
/// than this.
const OVERVIEW_UNREAD: Duration = Duration::from_secs(60);
/// Workspaces read again in a round only because `OVERVIEW_FULL` passed: with a round every 20 s
/// or so, 45 workspaces are each read every five minutes, more a little less often.
const OVERVIEW_AGED: usize = 3;
/// Workspaces read at once, each running git and `gh` in every worktree.
const OVERVIEW_READS: usize = 4;

/// `pr.overview`: every ready workspace's PRs, for the sidebar every few seconds. Reading each
/// workspace every time would cost a `gh` or `glab` call per worktree and soon exhaust the user's
/// API quota, so their open PRs are asked for together (`open_prs`), and only the workspaces whose
/// open PRs changed (a PR opened, its checks, review or conflicts, a merge or a close) are read
/// again. While that quota is used up, what was read stands, told as such.
pub async fn overview(daemon: &Arc<Daemon>) -> Result<Vec<WorkspacePrs>> {
    let reads = &daemon.pr_reads;
    let mut looked = reads.looked.lock().await;
    let rows: Vec<_> = daemon
        .store
        .list_workspaces()?
        .into_iter()
        .filter(|row| row.state == WorkspaceState::Ready && !row.explore)
        .filter(|row| crate::cloud_transfer_driver::moved_to(daemon, &row.id).is_none())
        .collect();
    if !looked.is_some_and(|at| at.elapsed() < OVERVIEW_FRESH) && !reads.rests() {
        look(daemon, &rows).await?;
        *looked = Some(Instant::now());
    }
    let forge = daemon.settings.get().forge;
    let resting = reads.resting();
    let known = reads.known.lock().unwrap();
    let told = |known: &Known| match &resting {
        // The header may have read it since: what was read last is told, whoever asked.
        Some(Rest { began, why, .. }) if known.at < *began => (known.prs.iter())
            .map(|pr| unanswered(forge, pr.clone(), Some(known.clone()), why.clone()))
            .collect(),
        _ => known.prs.clone(),
    };
    Ok(rows
        .iter()
        .filter_map(|row| {
            Some(WorkspacePrs {
                workspace: row.id.clone(),
                prs: told(known.get(&row.id)?),
            })
        })
        .collect())
}

/// A round of `overview`: asks for the open PRs of `rows`, and reads the workspaces they are due for.
async fn look(daemon: &Arc<Daemon>, rows: &[WorkspaceRow]) -> Result<()> {
    let reads = &daemon.pr_reads;
    let mut worktrees = HashMap::new();
    for row in rows {
        let mine: Vec<WorktreeRow> = daemon
            .store
            .worktrees_of(&row.id)?
            .into_iter()
            .filter(|w| !w.removed && !w.branch.is_empty())
            .collect();
        worktrees.insert(row.id.clone(), mine);
    }
    let all: Vec<&WorktreeRow> = worktrees.values().flatten().collect();
    let names = match daemon.settings.get().forge {
        Forge::Github => open::pushed_names(daemon, &all).await,
        // Its merge requests are listed whole: whether a branch was pushed changes nothing.
        Forge::Gitlab => (all.iter())
            .map(|w| (w.id.clone(), vec![w.branch.clone()]))
            .collect(),
    };
    let mut wanted: BTreeMap<String, Wanted> = BTreeMap::new();
    {
        let known = reads.known.lock().unwrap();
        for worktree in all {
            let wanted = wanted.entry(worktree.clone_path.clone()).or_default();
            wanted.heads.extend(names[&worktree.id].iter().cloned());
            if let Some(known) = known.get(&worktree.workspace_id) {
                let open = known.open_in(&worktree.repo);
                wanted.numbers.extend(open.filter_map(|pr| pr.number));
            }
        }
    }
    let listings = open_prs(daemon, &wanted).await;
    if reads.rests() {
        return Ok(());
    }
    let due: Vec<(Due, HashSet<String>)> = {
        let known = reads.known.lock().unwrap();
        let signatures = rows.iter().map(|row| {
            let open = open_signature(&worktrees[&row.id], &names, known.get(&row.id), &listings);
            (row.id.clone(), open)
        });
        due_reads(signatures.collect(), &known)
            .into_iter()
            .map(|due| {
                let left_out = match due.pushed_only {
                    true => unpushed(&worktrees[&due.id], &names, &known[&due.id]),
                    false => HashSet::new(),
                };
                (due, left_out)
            })
            .collect()
    };
    let read: Vec<_> = futures_util::stream::iter(due)
        .map(|(due, left_out)| async move {
            // One of them may have found the quota used up.
            if reads.rests() {
                return None;
            }
            let read = if due.pushed_only {
                read_status(daemon, &due.id, Ask::WithinQuota, &left_out).await
            } else {
                // A read the header or the Office made seconds ago may predate the change the
                // signature shows: kept with it, it would stand until `OVERVIEW_FULL`.
                forget_status(&due.id);
                watched_status(daemon, &due.id).await
            };
            Some((due, read))
        })
        .buffer_unordered(OVERVIEW_READS)
        .collect()
        .await;
    let mut known = reads.known.lock().unwrap();
    for (due, read) in read.into_iter().flatten() {
        if let Err(error) = read {
            tracing::warn!(%error, workspace = %due.id, "could not read the workspace's pull requests");
        } else if let Some(known) = known.get_mut(&due.id) {
            known.open = due.open.unwrap_or_default();
        }
    }
    known.retain(|id, _| worktrees.contains_key(id));
    Ok(())
}

/// A workspace to read this round.
struct Due {
    id: String,
    /// Its open PRs' signature; none when the forge did not answer for them.
    open: Option<String>,
    /// Read only because time passed: without its branches never pushed.
    pushed_only: bool,
}

/// The worktrees whose branch was never pushed, as far as git tells (it has no name in `names`),
/// and has no PR known to be open.
fn unpushed(
    worktrees: &[WorktreeRow],
    names: &HashMap<String, Vec<String>>,
    known: &Known,
) -> HashSet<String> {
    worktrees
        .iter()
        .filter(|w| names[&w.id].is_empty())
        .filter(|w| !known.open_in(&w.repo).any(|pr| pr.branch == w.branch))
        .map(|w| w.id.clone())
        .collect()
}

/// The workspaces to read this round, of those given with their open PRs' signature (none when a
/// listing failed): every one never read, not answered for, or whose open PRs changed and, of those
/// past `OVERVIEW_FULL`, only the `OVERVIEW_AGED` oldest. Workspaces first read in the same round
/// would otherwise all be read again together every five minutes.
fn due_reads(
    signatures: Vec<(String, Option<String>)>,
    known: &HashMap<String, Known>,
) -> Vec<Due> {
    let mut due = Vec::new();
    let mut aged = Vec::new();
    for (id, open) in signatures {
        // What was read of it, when nothing but the time that passed has it read again.
        let old = match known.get(&id) {
            None => None,
            Some(known) if open.as_ref().is_some_and(|open| *open != known.open) => None,
            Some(known)
                if open.is_some()
                    && unread(&known.prs)
                    && known.at.elapsed() >= OVERVIEW_UNREAD =>
            {
                None
            }
            // A failed listing tells nothing: what was read stands until its time is up.
            Some(known) if known.at.elapsed() >= OVERVIEW_FULL => Some(known),
            Some(_) => continue,
        };
        let pushed_only = old.is_some_and(|old| old.whole_at.elapsed() < OVERVIEW_UNPUSHED);
        let read = Due {
            id,
            open,
            pushed_only,
        };
        match old {
            None => due.push(read),
            Some(old) => aged.push((old.at, read)),
        }
    }
    aged.sort_by_key(|(at, _)| *at);
    due.extend(aged.into_iter().take(OVERVIEW_AGED).map(|(_, due)| due));
    due
}

/// The open PRs of `listings` (each clone's, as `open_prs` gives them) that are the workspace's: under
/// one of the names its branches have on the forge, by worktree in `names`, or a PR it was last read
/// with; none when a clone's listing failed, or says nothing of one of these. Any change in them (a PR
/// opened, merged or closed, its checks, review or conflicts) changes it.
fn open_signature(
    worktrees: &[WorktreeRow],
    names: &HashMap<String, Vec<String>>,
    known: Option<&Known>,
    listings: &HashMap<String, Option<Listing>>,
) -> Option<String> {
    let mut ours = Vec::new();
    for worktree in worktrees {
        let Listing { open, unanswered } = listings.get(&worktree.clone_path)?.as_ref()?;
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
        let names = &names[&worktree.id];
        if names.iter().any(|name| unanswered.heads.contains(name))
            || numbers.iter().any(|n| unanswered.numbers.contains(n))
        {
            return None;
        }
        for pr in open {
            // A fork's PR too, whosever: the full read tells whether it is the branch's.
            let on_branch = names.iter().any(|n| pr["headRefName"] == *n);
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
    read_status(daemon, workspace, Ask::Always, &HashSet::new()).await
}

/// Whether the forge is asked for a worktree's PR; when it is not, the PR stands as last read.
#[derive(Clone, Copy, PartialEq)]
enum Ask {
    Always,
    /// Unless GitHub's quota is used up.
    WithinQuota,
    No,
}

/// `status`, the forge asked as `ask` says, and not for the worktrees of `left_out`.
async fn read_status(
    daemon: &Arc<Daemon>,
    workspace: &str,
    ask: Ask,
    left_out: &HashSet<String>,
) -> Result<Vec<PrInfo>> {
    let began = Instant::now();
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
    let futures = worktrees.iter().map(|w| {
        let ask = match left_out.contains(&w.id) {
            true => Ask::No,
            false => ask,
        };
        repo_status(daemon, forge, &git, w, ask)
    });
    let read = futures_util::future::join_all(futures).await;
    let (prs, merged_at): (Vec<PrInfo>, Vec<Option<String>>) = read.into_iter().unzip();
    (daemon.pr_reads).keep(&row.id, &prs, began, left_out.is_empty());
    crate::reviews::prs_read(daemon, &row.id, &prs, began);
    // Only a whole read is reported: what stands in for an answer that did not come is no news.
    if !unread(&prs) {
        daemon.pr_reads.report(&row.id, began, || {
            daemon.events.report(Activity::PrsRead {
                workspace: &row.id,
                prs: &prs,
            });
            daemon.search.record_pull_requests(&row.id, &prs);
            crate::merged_prs::on_read(daemon, &row.id, &prs, &merged_at);
            crate::pr_conflicts::on_read(daemon, &row.id, &prs, began);
        });
    }
    Ok(prs)
}

/// The worktree's PR; as last read when the forge is not asked (`ask`), and with why when it does
/// not answer (`read_failure`) or its quota is used up. And when it was merged, once the forge says
/// so.
async fn repo_status(
    daemon: &Daemon,
    forge: Forge,
    git: &Git,
    worktree: &WorktreeRow,
    ask: Ask,
) -> (PrInfo, Option<String>) {
    let (store, env) = (&daemon.store, &daemon.shell_env);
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
        read_failure: None,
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
        return (info, None);
    }
    let last = || daemon.pr_reads.of(&worktree.workspace_id);
    // Taken before a turn of the CLI: those that wait here see that the quota was used up meanwhile.
    static TURNS: tokio::sync::Semaphore =
        tokio::sync::Semaphore::const_new(crate::github::CLI_AT_ONCE);
    let _turn = match ask {
        Ask::No => return (last_read(&info, last()).map_or(info, |(pr, _)| pr), None),
        Ask::Always => None,
        Ask::WithinQuota => {
            let turn = TURNS.acquire().await.expect("the turns are never closed");
            if let Some(rest) = daemon.pr_reads.resting() {
                return (unanswered(forge, info, last(), rest.why), None);
            }
            Some(turn)
        }
    };
    let found = find_pr_checked(forge, store, git, env, worktree, "all", STATUS_FIELDS).await;
    let found = match found {
        Ok(found) => found,
        Err(error) => {
            if forge == Forge::Github {
                open::heed(daemon, &error);
            }
            return (unanswered(forge, info, last(), error), None);
        }
    };
    let mut merged_at = None;
    if let Some((mut pr, _)) = found {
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
        merged_at = pr["mergedAt"].as_str().map(String::from);
        info.title = pr["title"].as_str().map(String::from);
        info.is_draft = pr["isDraft"].as_bool().unwrap_or(false);
        info.checks = combined_checks(&pr["statusCheckRollup"]);
        info.review_decision = pr["reviewDecision"]
            .as_str()
            .filter(|d| !d.is_empty())
            .map(String::from);
        info.mergeable = pr["mergeable"].as_str().map(String::from);
        if info.state.as_deref() == Some("OPEN") {
            let repo = merge_rights(forge, env, clone).await.unwrap_or_default();
            info.merge_methods = repo.methods;
            info.can_merge = repo.can_merge;
        }
    }
    (info, merged_at)
}

/// A worktree's PR from what was `last` read of its workspace, if it was on its branch, and when.
/// `read` is what the worktree itself says now.
fn last_read(read: &PrInfo, last: Option<Known>) -> Option<(PrInfo, String)> {
    let known = last?;
    let mut prs = known.prs.into_iter();
    let pr = PrInfo {
        base_branch: read.base_branch.clone(),
        ahead: read.ahead,
        dirty: read.dirty,
        ..prs.find(|pr| pr_ref(pr) == pr_ref(read))?
    };
    Some((pr, known.read_at))
}

/// What stands in for the answer the forge did not give of a worktree's PR: the one it last gave, if
/// any (`last_read`).
fn unanswered(forge: Forge, read: PrInfo, last: Option<Known>, error: String) -> PrInfo {
    let (last, since, read_at) = match last_read(&read, last) {
        None => (read, now(), None),
        Some((pr, read_at)) => match pr.read_failure.clone() {
            None => (pr, now(), Some(read_at)),
            Some(failure) => (pr, failure.since, failure.read_at),
        },
    };
    // For a client that does not know `read_failure`, and would offer to merge it.
    let open = last.state.as_deref() == Some("OPEN");
    PrInfo {
        merge_blocker: open.then(|| format!("{} no longer answers", forge_name(forge))),
        read_failure: Some(PrReadFailure {
            error,
            since,
            read_at,
        }),
        ..last
    }
}

/// What the header shows of a PR.
const STATUS_FIELDS: &str = "number,baseRefName,url,state,mergedAt,title,isDraft,statusCheckRollup,reviewDecision,mergeable";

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

/// Those of [`SHARED_BRANCHES`] a merge puts online: a release, never merged from the phone.
const SHIPPING_BRANCHES: &[&str] = &["production", "prod", "release", "gh-pages"];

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

/// [`find_pr`], telling a `gh` call that failed (`Err`, why) from no PR (`Ok(None)`).
pub(crate) async fn find_pr_checked(
    forge: Forge,
    store: &Store,
    git: &Git,
    env: &ShellEnv,
    worktree: &WorktreeRow,
    state: &str,
    fields: &str,
) -> std::result::Result<Option<(Value, Found)>, String> {
    let branch = worktree.branch.as_str();
    if branch.is_empty() {
        return Ok(None);
    }
    let clone = Path::new(&worktree.clone_path);
    let fields = format!("{fields},{IDENTITY_FIELDS}");
    let prs = pr_list(forge, env, clone, branch, state, &fields).await?;
    let push = push_target(git, clone, branch).await;
    if let Some(pr) = prs.into_iter().find(|pr| {
        head_is_ours(pr, &push) && pr["headRefName"].as_str().is_none_or(|head| head == branch)
    }) {
        return Ok(Some((pr, Found::LocalName)));
    }
    let Some(name) = pushed_name(store, git, clone, worktree).await else {
        return Ok(None);
    };
    let prs = pr_list(forge, env, clone, &name, state, &fields).await?;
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

/// The open PRs `wanted` of each clone's repo, with enough to tell that one changed, named as
/// `pr_list` names it; `None` for a clone the forge said nothing of. A GitLab gives every open one,
/// whatever is wanted, without its pipeline: a pipeline's end shows at the next full read.
pub(crate) async fn open_prs(
    daemon: &Daemon,
    wanted: &BTreeMap<String, Wanted>,
) -> HashMap<String, Option<Listing>> {
    match daemon.settings.get().forge {
        Forge::Github => open::read(daemon, wanted).await,
        Forge::Gitlab => {
            let listings = wanted.keys().map(|clone| async move {
                let open = crate::mrs::open(&daemon.shell_env, Path::new(clone)).await;
                let listing = open.map(|open| Listing {
                    open,
                    ..Default::default()
                });
                (clone.clone(), listing)
            });
            let listings = futures_util::future::join_all(listings).await;
            listings.into_iter().collect()
        }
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
            gh_json(env, clone, &args).await.ok()?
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
/// why there is no answer when the forge's CLI fails.
pub(crate) async fn pr_list(
    forge: Forge,
    env: &ShellEnv,
    clone: &Path,
    head: &str,
    state: &str,
    fields: &str,
) -> std::result::Result<Vec<Value>, String> {
    match forge {
        Forge::Github => gh_pr_list(env, clone, head, state, fields).await,
        Forge::Gitlab => crate::mrs::list(env, clone, head, state).await,
    }
}

/// `gh pr list --head <head>`.
async fn gh_pr_list(
    env: &ShellEnv,
    clone: &Path,
    head: &str,
    state: &str,
    fields: &str,
) -> std::result::Result<Vec<Value>, String> {
    let args = [
        "pr", "list", "--head", head, "--state", state, "--limit", "10", "--json", fields,
    ];
    gh_json(env, clone, &args).await
}

/// A `gh` call in `clone` whose answer is a JSON array; why there is none when it fails.
async fn gh_json(
    env: &ShellEnv,
    clone: &Path,
    args: &[&str],
) -> std::result::Result<Vec<Value>, String> {
    match forge_read(Forge::Github, env, clone, args).await? {
        Value::Array(prs) => Ok(prs),
        _ => Err("GitHub CLI answered something else than a list".into()),
    }
}

/// The JSON a read of the forge's CLI answers in `clone`: an empty list for a repo that is not on
/// the forge, which has nothing of the clone's. Its error says why there is no answer, for the user.
pub(crate) async fn forge_read(
    forge: Forge,
    env: &ShellEnv,
    clone: &Path,
    args: &[&str],
) -> std::result::Result<Value, String> {
    // Started from a folder that is gone, the CLI would pass for one that is not installed.
    if !clone.is_dir() {
        return Err(format!("the clone is no longer in {}", clone.display()));
    }
    let cli = match forge {
        Forge::Github => "gh",
        Forge::Gitlab => "glab",
    };
    let output = crate::github::cli_output(
        tokio::process::Command::new(cli)
            .args(args)
            .current_dir(clone)
            .env_clear()
            .envs(env.vars()),
    )
    .await;
    match cli_answer(forge, output) {
        Ok(stdout) => serde_json::from_slice(&stdout).map_err(|error| error.to_string()),
        // Both CLIs' words when no remote of the clone is on a host they know.
        Err(why) if why.contains("none of the git remotes") || why.contains("no git remotes") => {
            Ok(Value::Array(Vec::new()))
        }
        Err(why) => Err(why),
    }
}

/// What a `gh` or `glab` call printed. Its error says why it failed, for the user: not installed,
/// signed out, or in the CLI's words, what failed then what it says to do about it.
pub(crate) fn cli_answer(
    forge: Forge,
    output: std::io::Result<std::process::Output>,
) -> std::result::Result<Vec<u8>, String> {
    let (name, not_connected) = match forge {
        Forge::Github => ("GitHub CLI", crate::github::NOT_CONNECTED),
        Forge::Gitlab => ("GitLab CLI", crate::mrs::NOT_CONNECTED),
    };
    let output = output.map_err(|error| match error.kind() {
        std::io::ErrorKind::NotFound => not_connected.to_string(),
        _ => format!("{name}: {error}"),
    })?;
    if output.status.success() {
        return Ok(output.stdout);
    }
    // `gh` exits with 4 when it needs a login.
    if output.status.code() == Some(4) {
        return Err(not_connected.into());
    }
    let stderr = String::from_utf8_lossy(&output.stderr);
    let said: Vec<&str> = stderr
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .take(2)
        .collect();
    Err(match said[..] {
        [] => format!("{name} failed without saying why"),
        _ => said.join(": "),
    })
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
    let default = git.remote_default_branch(clone).await;
    pushed_name_in(
        store,
        &parse_branches(&listing),
        default.as_deref(),
        worktree,
    )
}

/// [`pushed_name`], given the local branches of the clone and origin's default one.
fn pushed_name_in(
    store: &Store,
    branches: &[LocalBranch],
    default: Option<&str>,
    worktree: &WorktreeRow,
) -> Option<String> {
    let others: Vec<String> = store
        .worktrees_of_repo(&worktree.clone_path, &worktree.repo)
        .ok()?
        .into_iter()
        .filter(|w| w.id != worktree.id && !w.branch.is_empty())
        .map(|w| w.branch)
        .collect();
    pushed_name_among(
        branches,
        &worktree.branch,
        &others,
        &[worktree.base_branch.as_str()],
        default,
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
    /// Its address on GitHub; none for a clone that is not there.
    url: Option<String>,
}

/// What each clone's repo allows, and when GitHub said so.
type RightsCache = Mutex<HashMap<PathBuf, (Instant, MergeRights)>>;

/// What a repo allows, asked of its forge at most once an hour; why it did not say.
async fn merge_rights(
    forge: Forge,
    env: &ShellEnv,
    clone: &Path,
) -> std::result::Result<MergeRights, String> {
    static CACHE: OnceLock<RightsCache> = OnceLock::new();
    let cache = CACHE.get_or_init(Default::default);
    if let Some((at, rights)) = cache.lock().unwrap().get(clone)
        && at.elapsed() < RIGHTS_FRESH
    {
        return Ok(rights.clone());
    }
    let rights = match forge {
        Forge::Github => {
            const FIELDS: &str =
                "squashMergeAllowed,mergeCommitAllowed,rebaseMergeAllowed,viewerPermission,url";
            let args = ["repo", "view", "--json", FIELDS];
            parse_merge_rights(&forge_read(forge, env, clone, &args).await?)
        }
        Forge::Gitlab => {
            let rights = crate::mrs::merge_rights(env, clone).await;
            let (methods, can_merge) =
                rights.ok_or("GitLab did not say what the project allows")?;
            MergeRights {
                methods,
                can_merge,
                url: None,
            }
        }
    };
    cache
        .lock()
        .unwrap()
        .insert(clone.to_path_buf(), (Instant::now(), rights.clone()));
    Ok(rights)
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
    MergeRights {
        methods,
        can_merge,
        url: repo["url"].as_str().map(String::from),
    }
}

/// The worktree a PR of the workspace comes from.
fn worktree_of(daemon: &Daemon, workspace: &str, pr: &PrRef) -> Result<WorktreeRow> {
    let mut worktrees = daemon.store.worktrees_of(workspace)?.into_iter();
    worktrees
        .find(|w| w.repo == pr.repo && w.branch == pr.branch && !w.removed)
        .ok_or_else(|| no_open_pr(&pr.repo, &pr.branch))
}

fn no_open_pr(repo: &str, branch: &str) -> Error {
    Error::not_found(format!("open pull request of {repo} on {branch}"))
}

/// A worktree's open PR as the forge has it now.
async fn read_whole(daemon: &Daemon, worktree: &WorktreeRow) -> Result<PrDescription> {
    let missing = || no_open_pr(&worktree.repo, &worktree.branch);
    let silent = || Error::Conflict("the forge did not answer: try again".into());
    let (env, forge) = (&daemon.shell_env, daemon.settings.get().forge);
    let git = Git::new(env.clone());
    let store = &daemon.store;
    let found = find_pr_checked(forge, store, &git, env, worktree, "open", "number").await;
    let (pr, _) = found.map_err(|_| silent())?.ok_or_else(missing)?;
    let number = pr["number"].as_u64().ok_or_else(silent)?;
    let clone = Path::new(&worktree.clone_path);
    let (pr, queued) = read_now(forge, env, clone, number).await;
    let pr = pr.ok_or_else(silent)?;
    // Merged or closed since it was found among the open ones.
    if pr["state"] != "OPEN" {
        return Err(missing());
    }
    let text = |field: &str| pr[field].as_str().unwrap_or_default().to_string();
    let rights = merge_rights(forge, env, clone).await.unwrap_or_default();
    let checks = pr["statusCheckRollup"].as_array().into_iter().flatten();
    let checks: Vec<PrCheck> = checks.map(named_check).collect();
    let not_ready = not_ready(&pr, &checks, &worktree.base_branch, rights.can_merge);
    let files = pr["changedFiles"].as_u64().unwrap_or_default();
    Ok(PrDescription {
        number,
        title: text("title"),
        body: text("body"),
        changed_files: u32::try_from(files).unwrap_or(u32::MAX),
        checks,
        base: text("baseRefName"),
        head: text("headRefOid"),
        merge_methods: rights.methods,
        not_ready,
        merging: queued.map(|queued| match queued {
            true => PrMerging::Queued,
            false => PrMerging::Idle,
        }),
    })
}

/// A PR alone, with every check it has (a list stops at a hundred of each), and whether the forge
/// holds it to merge it once it may; none for what the forge did not say.
async fn read_now(
    forge: Forge,
    env: &ShellEnv,
    clone: &Path,
    number: u64,
) -> (Option<Value>, Option<bool>) {
    match forge {
        Forge::Github => tokio::join!(gh_view(env, clone, number), gh_queued(env, clone, number)),
        Forge::Gitlab => {
            let mr = crate::mrs::whole(env, clone, number).await;
            let queued = mr.as_ref().and_then(|mr| mr["autoMerge"].as_bool());
            (mr, queued)
        }
    }
}

/// Whether the PR is in GitHub's merge queue, which `gh pr view` does not tell, or left to its
/// auto-merge. None when gh fails, or on a GitHub Enterprise without them.
async fn gh_queued(env: &ShellEnv, clone: &Path, number: u64) -> Option<bool> {
    const QUERY: &str = "query=query($owner: String!, $name: String!, $number: Int!) { repository(owner: $owner, name: $name) { pullRequest(number: $number) { isInMergeQueue autoMergeRequest { enabledAt } } } }";
    // gh fills the two placeholders with the repo of the clone.
    let number = format!("number={number}");
    let args = ["owner={owner}", "name={repo}", &number].map(|field| ["-F", field]);
    let output = crate::github::cli_output(
        tokio::process::Command::new("gh")
            .args(["api", "graphql"])
            .args(args.concat())
            .args(["-f", QUERY])
            .current_dir(clone)
            .env_clear()
            .envs(env.vars()),
    )
    .await
    .ok()
    .filter(|output| output.status.success())?;
    let answer: Value = serde_json::from_slice(&output.stdout).ok()?;
    let pr = &answer["data"]["repository"]["pullRequest"];
    Some(pr["isInMergeQueue"].as_bool()? || pr["autoMergeRequest"].is_object())
}

/// `gh pr view`, with what decides whether the PR is ready; none when gh fails.
async fn gh_view(env: &ShellEnv, clone: &Path, number: u64) -> Option<Value> {
    const FIELDS: &str = "number,state,title,body,changedFiles,statusCheckRollup,baseRefName,headRefOid,isDraft,reviewDecision,mergeable";
    let output = crate::github::cli_output(
        tokio::process::Command::new("gh")
            .args(["pr", "view", &number.to_string(), "--json", FIELDS])
            .current_dir(clone)
            .env_clear()
            .envs(env.vars()),
    )
    .await
    .ok()
    .filter(|output| output.status.success())?;
    serde_json::from_slice(&output.stdout).ok()
}

/// A check run or a commit status, by the name the forge shows.
fn named_check(check: &Value) -> PrCheck {
    let name = check["name"].as_str().or(check["context"].as_str());
    let ended = check["conclusion"].as_str().unwrap_or_default();
    let ran = !["SKIPPED", "NEUTRAL"].contains(&ended.to_uppercase().as_str());
    PrCheck {
        name: name.unwrap_or("Check").to_string(),
        state: if ran { check_state(check) } else { "SKIPPED" }.to_string(),
    }
}

/// What stands in the way of an open PR, for one who decides away from the code: stricter than the
/// app's own rule (`app/src/lib/prs.ts`). At least one check passed, none failed or runs, and it
/// merges into the branch its workspace started from, or one everybody shares (a parent's branch,
/// once merged, leaves its children's PRs to `main`), and never into one that ships.
fn not_ready(
    pr: &Value,
    checks: &[PrCheck],
    own_base: &str,
    can_merge: Option<bool>,
) -> Option<PrNotReady> {
    let said = |field: &str| pr[field].as_str().unwrap_or_default();
    let any = |state: &str| checks.iter().any(|check| check.state == state);
    let base = said("baseRefName");
    let because = |reason: PrHoldup, text: String| Some(PrNotReady { reason, text });
    if pr["isDraft"].as_bool() == Some(true) {
        because(PrHoldup::Draft, "it is a draft".into())
    } else if SHIPPING_BRANCHES.contains(&base) {
        because(PrHoldup::OtherBase, format!("it ships from {base}"))
    } else if base != own_base && !SHARED_BRANCHES.contains(&base) {
        let text = format!("it merges into {base}, not into {own_base}");
        because(PrHoldup::OtherBase, text)
    } else if can_merge == Some(false) {
        because(PrHoldup::Rights, "you cannot merge into this repo".into())
    } else if any("FAILURE") {
        because(PrHoldup::ChecksFailed, "its checks failed".into())
    } else if any("PENDING") {
        because(PrHoldup::ChecksRunning, "its checks are running".into())
    } else if !any("SUCCESS") {
        because(PrHoldup::NoChecks, "no check passed on it".into())
    } else if said("reviewDecision") == "CHANGES_REQUESTED" {
        because(PrHoldup::ChangesRequested, "changes were requested".into())
    } else if said("reviewDecision") == "REVIEW_REQUIRED" {
        because(PrHoldup::ReviewRequired, "it needs a review".into())
    } else if said("mergeable") == "CONFLICTING" {
        because(PrHoldup::Conflict, format!("it conflicts with {base}"))
    } else if let Some(blocker) = pr["mergeBlocker"].as_str() {
        because(PrHoldup::Forge, blocker.into())
    } else if said("mergeable") != "MERGEABLE" {
        let text = "the forge has not said yet whether it conflicts";
        because(PrHoldup::Unknown, text.into())
    } else {
        None
    }
}

/// What an open PR of the workspace changes, and what stands in its way.
pub async fn describe(daemon: &Daemon, params: &PrDescribeParams) -> Result<PrDescription> {
    let row = daemon.workspaces.row(&params.workspace)?;
    let worktree = worktree_of(daemon, &row.id, &params.pr)?;
    // Asked before the forge, a merge that ends meanwhile being in what the forge then says, and
    // after it, for one that began meanwhile.
    let asked = UnderWay::holds(&worktree);
    let mut described = read_whole(daemon, &worktree).await?;
    if asked || UnderWay::holds(&worktree) {
        described.merging = Some(PrMerging::Asked);
    }
    Ok(described)
}

/// The checks of a PR, for an agent that waits for them: one question to the forge once its number
/// is known, and none while GitHub's quota is used up.
pub async fn checks(daemon: &Daemon, params: &PrChecksParams) -> Result<PrChecksResult> {
    let row = daemon.workspaces.row(&params.workspace)?;
    let PrRef { repo, branch } = &params.pr;
    let missing = || no_open_pr(repo, branch);
    let mut worktrees = daemon.store.worktrees_of(&row.id)?;
    worktrees.retain(|worktree| worktree.repo == *repo);
    // The agent may work on another branch by now: any folder of the repo tells where to ask.
    worktrees.sort_by_key(|worktree| worktree.branch != *branch);
    let mut worktree = worktrees.into_iter().next().ok_or_else(missing)?;
    worktree.branch.clone_from(branch);
    if let Some(rest) = daemon.pr_reads.resting() {
        return Err(Error::Conflict(rest.why));
    }
    let (env, forge) = (&daemon.shell_env, daemon.settings.get().forge);
    let unanswered = |error: String| {
        if forge == Forge::Github {
            open::heed(daemon, &error);
        }
        Error::Conflict(error)
    };
    let number = match params.number {
        Some(number) => number,
        None => {
            let (store, git) = (&daemon.store, Git::new(env.clone()));
            let found = find_pr_checked(forge, store, &git, env, &worktree, "open", "number").await;
            let (pr, _) = found.map_err(unanswered)?.ok_or_else(missing)?;
            pr["number"].as_u64().ok_or_else(missing)?
        }
    };
    let clone = Path::new(&worktree.clone_path);
    let pr = match forge {
        Forge::Github => {
            const FIELDS: &str = "state,baseRefName,headRefOid,statusCheckRollup,mergeable";
            let args = ["pr", "view", &number.to_string(), "--json", FIELDS];
            forge_read(forge, env, clone, &args).await
        }
        Forge::Gitlab => {
            let mr = crate::mrs::whole(env, clone, number).await;
            mr.ok_or_else(|| "GitLab did not answer".into())
        }
    };
    let pr = pr.map_err(unanswered)?;
    let text = |field: &str| pr[field].as_str().unwrap_or_default().to_string();
    let checks = pr["statusCheckRollup"].as_array().into_iter().flatten();
    let mut checks: Vec<PrCheck> = checks.map(named_check).collect();
    // Two answers that say the same are the same, whatever the forge's order.
    checks.sort_by(|one, other| (&one.name, &one.state).cmp(&(&other.name, &other.state)));
    // Its clone no longer leads to the forge, say: that is no pull request without checks.
    let state = pr["state"].as_str();
    let state = state.ok_or_else(|| Error::Conflict("the forge said nothing of it".into()))?;
    Ok(PrChecksResult {
        number,
        state: state.to_string(),
        base: text("baseRefName"),
        head: text("headRefOid"),
        checks,
        conflicts: pr["mergeable"] == "CONFLICTING",
    })
}

/// Merges one open PR as the user read it, and only when nothing stands in its way: what the phone
/// merges with (docs/adr/mobile-inbox-and-merging.md).
pub async fn merge_ready(daemon: &Daemon, params: &MergeReadyParams) -> Result<MergeOutcome> {
    let row = daemon.workspaces.row(&params.workspace)?;
    crate::workspaces::read_only(&row, "it has no pull request")?;
    let worktree = worktree_of(daemon, &row.id, &params.pr)?;
    // Before anything is read: whoever asks meanwhile is told of this merge.
    let _under_way = UnderWay::start(&worktree).map_err(Error::Conflict)?;
    let pr = read_whole(daemon, &worktree).await?;
    if (pr.number, &pr.base, &pr.head) != (params.number, &params.base, &params.head) {
        return Err(Error::Conflict(
            "this pull request changed since you read it: read it again".into(),
        ));
    }
    if let Some(PrNotReady { text, .. }) = &pr.not_ready {
        return Err(Error::Conflict(format!("not ready to be merged: {text}")));
    }
    let forge = daemon.settings.get().forge;
    if pr.merging == Some(PrMerging::Queued) {
        // Asked for already: another command would change nothing.
        let PrRef { repo, branch } = params.pr.clone();
        return Ok(MergeOutcome {
            repo,
            branch,
            merged: false,
            error: Some(in_queue(forge)),
            pending: Some(MergePending::Queued),
        });
    }
    let number = pr.number.to_string();
    let (mut args, at) = merge_command(forge, &number, params.method);
    args.extend([at.to_string(), pr.head.clone()]);
    let clone = Path::new(&worktree.clone_path);
    let refused = forge_cli(daemon, forge, clone, &args).await.err();
    let (error, pending) = settled(forge, &daemon.shell_env, clone, pr.number, refused).await;
    let PrRef { repo, branch } = params.pr.clone();
    let outcome = MergeOutcome {
        repo,
        branch,
        merged: error.is_none(),
        error,
        pending,
    };
    told_merged(daemon, &row.id, &number, &pr.base, params.method, &outcome);
    forget_status(&row.id);
    Ok(outcome)
}

/// How a merge really ended, from what the forge says once its command is over: `refused` is that
/// command's error. A command the forge took may only have put the PR in a merge queue, and one that
/// failed, on a lost connection say, may have merged it. None and none once it is merged.
async fn settled(
    forge: Forge,
    env: &ShellEnv,
    clone: &Path,
    number: u64,
    refused: Option<String>,
) -> (Option<String>, Option<MergePending>) {
    let mut now = (None, None);
    for wait in [0, 1, 2] {
        tokio::time::sleep(Duration::from_secs(wait)).await;
        now = read_now(forge, env, clone, number).await;
        match &now {
            (Some(pr), _) if pr["state"] == "MERGED" => return (None, None),
            (_, Some(true)) => break,
            // Even refused: the connection may have dropped before the forge was done.
            _ => {}
        }
    }
    match (now, refused) {
        ((_, Some(true)), _) => (Some(in_queue(forge)), Some(MergePending::Queued)),
        ((Some(_), _), Some(refused)) if is_refusal(&refused) => (Some(refused), None),
        (_, Some(unsure)) => (Some(unsure), Some(MergePending::Unconfirmed)),
        (_, None) => {
            let forge = forge_name(forge);
            let text =
                format!("{forge} took it but did not confirm it: look at it before you try again");
            (Some(text), Some(MergePending::Unconfirmed))
        }
    }
}

/// Whether the error of a merge command is the forge's own answer: it did not merge. A lost
/// connection, a call stopped or a forge that failed says nothing of what became of the PR.
fn is_refusal(error: &str) -> bool {
    // `gh`'s own check, GitHub's merge itself (the call it names), and an HTTP status as `gh`, then
    // `glab`, write it.
    const ANSWERS: [&str; 4] = ["not mergeable", "(mergepullrequest)", "http 4", "/merge: 4"];
    // What GitHub answers when it does not know either.
    const UNSURE: [&str; 5] = [
        "went wrong",
        "in progress",
        "timeout",
        "timed out",
        "deadline",
    ];
    let error = error.to_lowercase();
    let says = |some: &[&str]| some.iter().any(|said| error.contains(said));
    says(&ANSWERS) && !says(&UNSURE)
}

fn in_queue(forge: Forge) -> String {
    let forge = forge_name(forge);
    format!("{forge} took it but has not merged it yet: its merge queue decides")
}

fn forge_name(forge: Forge) -> &'static str {
    match forge {
        Forge::Github => "GitHub",
        Forge::Gitlab => "GitLab",
    }
}

/// The command that merges a PR, and the option that holds it to a commit.
fn merge_command(forge: Forge, number: &str, method: MergeMethod) -> (Vec<String>, &'static str) {
    match forge {
        Forge::Github => (
            ["pr", "merge", number, method.flag()]
                .map(String::from)
                .into(),
            "--match-head-commit",
        ),
        Forge::Gitlab => (crate::mrs::merge_args(number, method), "--sha"),
    }
}

/// Tells the workspace how a merge ended.
fn told_merged(
    daemon: &Daemon,
    workspace: &str,
    number: &str,
    base: &str,
    method: MergeMethod,
    outcome: &MergeOutcome,
) {
    let method = method_name(method);
    let pr = format!("{} #{number}", outcome.repo);
    let Some(error) = &outcome.error else {
        let merged = format!("{pr} merged into {base} ({method})");
        return daemon.workspaces.progress(workspace, merged);
    };
    let ended = match outcome.pending {
        None => format!("{pr} not merged: {error}"),
        Some(MergePending::Queued) => format!("{pr}: {error}"),
        Some(MergePending::Unconfirmed) => format!("{pr} may be merged or not: {error}"),
    };
    daemon.workspaces.warn(workspace, ended);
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
        // All or none: the one that could not be read may be open, and to merge before the others.
        for pr in &statuses {
            if let Some(failure) = &pr.read_failure {
                // What `pr.status` answered a moment ago is older than this.
                forget_status(&row.id);
                return Err(Error::Unavailable(format!(
                    "Could not read {}'s pull request in {}: {}",
                    row.slug, pr.repo, failure.error
                )));
            }
        }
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
                pending: None,
            });
            continue;
        }
        let pr = statuses.iter().find(|pr| pr_ref(pr) == *target);
        // What the forge last said is no reason to merge: it may be merged, closed or changed since.
        let unread = pr.and_then(|pr| pr.read_failure.as_ref());
        let open = pr.filter(|pr| unread.is_none() && pr.state.as_deref() == Some("OPEN"));
        let worktree = worktrees
            .iter()
            .find(|w| w.repo == repo && w.branch == branch && !w.removed);
        let (Some(pr), Some(worktree)) = (open, worktree) else {
            failed = true;
            outcomes.push(MergeOutcome {
                error: Some(match unread {
                    Some(failure) => format!("could not read its pull request: {}", failure.error),
                    None => format!("{repo} has no open pull request on {branch}"),
                }),
                repo,
                branch,
                merged: false,
                pending: None,
            });
            continue;
        };
        let clone = Path::new(&worktree.clone_path);
        let number = pr.number.unwrap_or_default().to_string();
        let mut base = pr
            .pr_base_branch
            .clone()
            .unwrap_or_else(|| pr.base_branch.clone());
        // Before it is pointed anywhere: the phone may be merging it as it is.
        let under_way = UnderWay::start(worktree);
        let mut error = under_way.as_ref().err().cloned();
        let mut retargeted = false;
        let below = PrRef {
            repo: repo.clone(),
            branch: base.clone(),
        };
        if error.is_none()
            && let Some(onto) = landed.get(&below).cloned()
        {
            let retarget = match forge {
                Forge::Github => ["pr", "edit", &number, "--base", &onto]
                    .map(String::from)
                    .into(),
                Forge::Gitlab => crate::mrs::retarget_args(&number, &onto),
            };
            match forge_cli(daemon, forge, clone, &retarget).await {
                Ok(()) => {
                    base = onto;
                    retargeted = true;
                }
                Err(e) => error = Some(format!("could not point it at {onto}: {e}")),
            }
        } else if error.is_none()
            && let Some(below) = statuses.iter().find(|other| pr_ref(other) == below)
        {
            error = match &below.read_failure {
                Some(failure) => Some(format!(
                    "could not read the pull request it is stacked on: {}",
                    failure.error
                )),
                None => (below.state.as_deref() == Some("OPEN")).then(|| {
                    format!(
                        "stacked on #{}, which is not merged",
                        below.number.unwrap_or_default()
                    )
                }),
            };
        }
        let mut pending = None;
        if error.is_none() {
            // GitHub takes a moment to recompute a retargeted PR; until then it refuses it.
            let attempts = if retargeted { 4 } else { 1 };
            for attempt in 1..=attempts {
                let (merge, _) = merge_command(forge, &number, params.method);
                error = forge_cli(daemon, forge, clone, &merge).await.err();
                if !error.as_deref().is_some_and(is_refusal) || attempt == attempts {
                    break;
                }
                tokio::time::sleep(Duration::from_secs(3)).await;
            }
            // Taken, it may only wait in a merge queue; its answer lost, it may be merged.
            if !error.as_deref().is_some_and(is_refusal) {
                let env = &daemon.shell_env;
                let number = pr.number.unwrap_or_default();
                (error, pending) = settled(forge, env, clone, number, error).await;
            }
        }
        if error.is_none() {
            landed.insert(target.clone(), base.clone());
        }
        failed = error.is_some();
        let outcome = MergeOutcome {
            repo,
            branch: branch.clone(),
            merged: error.is_none(),
            error,
            pending,
        };
        told_merged(daemon, &row.id, &number, &base, params.method, &outcome);
        outcomes.push(outcome);
    }
    forget_status(&row.id);
    Ok(outcomes)
}

/// Runs the forge's CLI (`gh` or `glab`) in a clone; its error is the line it marked with an "X"
/// (`gh` adds advice on its flags below), else the last it printed, without its mark.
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
    let output = crate::github::cli_output(
        tokio::process::Command::new(cli)
            .args(args)
            .current_dir(clone)
            .env_clear()
            .envs(daemon.shell_env.vars()),
    )
    .await
    .map_err(|error| match error.kind() {
        std::io::ErrorKind::NotFound => not_connected.to_string(),
        _ => format!("could not run {cli}: {error}"),
    })?;
    if output.status.success() {
        return Ok(());
    }
    let stderr = String::from_utf8_lossy(&output.stderr);
    let said = || stderr.trim().lines();
    let failure = said().find(|line| line.starts_with("X "));
    let line = failure.or(said().last()).unwrap_or(match forge {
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
    let states: Vec<&str> = checks.iter().map(check_state).collect();
    ["FAILURE", "PENDING", "SUCCESS"]
        .into_iter()
        .find(|state| states.contains(state))
        .map(String::from)
}

/// One check run or status, in the three states a PR's own checks are told in.
fn check_state(check: &Value) -> &'static str {
    let state = check["conclusion"]
        .as_str()
        .filter(|c| !c.is_empty())
        .or(check["state"].as_str())
        .or(check["status"].as_str())
        .unwrap_or("")
        .to_uppercase();
    match state.as_str() {
        "FAILURE" | "ERROR" | "TIMED_OUT" | "CANCELLED" | "ACTION_REQUIRED" | "STARTUP_FAILURE" => {
            "FAILURE"
        }
        "SUCCESS" | "NEUTRAL" | "SKIPPED" => "SUCCESS",
        _ => "PENDING",
    }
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

    fn known(prs: Vec<PrInfo>, open: &str, at: Instant) -> Known {
        Known {
            prs,
            open: open.into(),
            at,
            whole_at: at,
            read_at: now(),
        }
    }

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
            read_failure: None,
        }
    }

    pub(super) fn worktree(repo: &str, branch: &str) -> WorktreeRow {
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
    fn only_the_forge_s_own_answer_says_that_a_pull_request_was_not_merged() {
        for refused in [
            "Pull request o/api#7 is not mergeable: the base branch policy prohibits the merge.",
            "GraphQL: Head branch was modified. Review and try the merge again. (mergePullRequest)",
            "HTTP 403: Resource not accessible by personal access token (https://api.github.com/graphql)",
            "PUT https://gitlab.example.com/api/v4/projects/g/api/merge_requests/42/merge: 405 {message: 405 Method Not Allowed}",
        ] {
            assert!(is_refusal(refused), "{refused}");
        }
        for unsure in [
            "read tcp 10.0.0.2:52011->140.82.121.6:443: read: connection reset by peer",
            "check your internet connection or https://githubstatus.com",
            "HTTP 502: Bad Gateway (https://api.github.com/graphql)",
            "GraphQL: Something went wrong while executing your query. This may be the result of a timeout, or it could be a GitHub bug.",
            "GraphQL: Merge already in progress (mergePullRequest)",
            "GraphQL: Request timed out",
            "GraphQL: context deadline exceeded (mergePullRequest)",
            "HTTP 408: Request Timeout (https://api.github.com/graphql)",
            "could not run gh: no answer within 120 seconds: it was stopped",
        ] {
            assert!(!is_refusal(unsure), "{unsure}");
        }
    }

    #[test]
    fn a_workspace_is_read_again_only_when_its_open_prs_change() {
        let worktrees = [worktree("web", "jc/facets")];
        let names = HashMap::from([("web-wt".to_string(), vec!["jc/facets".to_string()])]);
        let listing = |prs: Value| {
            let open = prs.as_array().cloned().unwrap();
            let listing = Listing {
                open,
                ..Default::default()
            };
            HashMap::from([("/clones/web".to_string(), Some(listing))])
        };
        let open = |number: u64, head: &str, checks: &str| {
            json!({"number": number, "headRefName": head, "isCrossRepository": false,
                   "statusCheckRollup": [{"conclusion": checks}]})
        };
        let signature = |prs: Value, known: Option<&Known>| {
            let open = open_signature(&worktrees, &names, known, &listing(prs));
            open.expect("the clone was listed")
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
        let known = known(vec![found], "", Instant::now());
        assert_ne!(
            signature(json!([open(12, "facets", "PENDING")]), Some(&known)),
            signature(json!([open(12, "facets", "SUCCESS")]), Some(&known))
        );

        let failed = HashMap::from([("/clones/web".to_string(), None)]);
        assert!(
            open_signature(&worktrees, &names, None, &failed).is_none(),
            "a failed listing tells nothing"
        );
    }

    #[test]
    fn workspaces_read_together_are_read_again_a_few_at_a_time() {
        let ago = |seconds: u64| Instant::now() - Duration::from_secs(seconds);
        let mut read = HashMap::new();
        for (id, seconds) in [("a", 400), ("b", 360), ("c", 330), ("d", 320), ("e", 310)] {
            read.insert(id.to_string(), known(Vec::new(), "same", ago(seconds)));
        }
        read.insert("fresh".to_string(), known(Vec::new(), "same", ago(5)));
        read.insert("changed".to_string(), known(Vec::new(), "before", ago(5)));
        read.insert("unlisted".to_string(), known(Vec::new(), "same", ago(5)));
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
            .map(|due| due.id)
            .collect();
        assert_eq!(due, ["changed", "new", "a", "b", "c"]);
    }

    #[test]
    fn a_workspace_github_did_not_answer_for_is_read_again_once_it_lists_the_open_prs() {
        let cut = |seconds: u64| {
            let failure = PrReadFailure {
                error: "no network".into(),
                since: now(),
                read_at: None,
            };
            let unread = PrInfo {
                read_failure: Some(failure),
                ..pr("web", "OPEN")
            };
            let at = Instant::now() - Duration::from_secs(seconds);
            known(vec![unread], "same", at)
        };
        let known = HashMap::from([("before".to_string(), cut(90)), ("just now".into(), cut(5))]);
        let due = |open: Option<&str>| -> Vec<String> {
            let signatures = ["before", "just now"].map(|id| (id.into(), open.map(String::from)));
            due_reads(signatures.into(), &known)
                .into_iter()
                .map(|due| due.id)
                .collect()
        };
        assert!(due(None).is_empty(), "it still does not answer");
        assert_eq!(due(Some("same")), ["before"], "and not at each round");
    }

    #[test]
    fn the_answer_that_stands_in_is_the_last_one_given_of_that_branch() {
        let told =
            |last: Option<Known>| unanswered(Forge::Github, pr("web", ""), last, "cut".into());
        let at = Instant::now();
        let answered = known(vec![pr("api", "OPEN"), pr("web", "MERGED")], "", at);
        let first = told(Some(answered.clone()));
        let failure = first.read_failure.clone().unwrap();
        assert_eq!(first.state.as_deref(), Some("MERGED"));
        assert_eq!(failure.read_at, Some(answered.read_at), "as of then");
        assert_eq!(
            first.merge_blocker, None,
            "merged, nothing offers to merge it"
        );
        // Still cut: since the first failure, and as of the same answer.
        let again = told(Some(known(vec![first], "", at)));
        assert_eq!(again.read_failure, Some(failure));
        // The worktree has changed branch since, or was never read.
        let other = PrInfo {
            branch: "other".into(),
            ..pr("web", "OPEN")
        };
        for never in [None, Some(known(vec![other], "", at))] {
            assert_eq!(told(never).read_failure.unwrap().read_at, None);
        }
    }

    #[test]
    fn a_read_never_takes_the_place_of_one_that_began_after_it() {
        let reads = Reads::default();
        let began = Instant::now();
        let kept = |state: &str, at: Instant| {
            reads.keep("w", &[pr("web", state)], at, true);
            reads.of("w").unwrap().prs[0].state.clone().unwrap()
        };
        assert_eq!(kept("MERGED", began), "MERGED");
        let before = began - Duration::from_secs(5);
        assert_eq!(kept("OPEN", before), "MERGED", "it only ended later");
        assert_eq!(kept("CLOSED", began + Duration::from_secs(5)), "CLOSED");
    }

    #[test]
    fn a_read_is_reported_unless_one_that_began_after_it_was() {
        let reads = Reads::default();
        let began = Instant::now();
        let later = began + Duration::from_secs(5);
        let reported = |workspace: &str, at: Instant| {
            let mut told = false;
            reads.report(workspace, at, || told = true);
            told
        };
        // One that began later and failed is kept, not reported: the first is still news.
        reads.keep("w", &[pr("web", "OPEN")], later, true);
        assert!(reported("w", began));
        assert!(reported("w", later));
        assert!(!reported("w", began), "overtaken");
        assert!(!reported("w", began), "nor the next time");
        assert!(reported("w", later) && reported("other", began));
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

    /// Why a PR into `base` holds up, of a workspace started from `staging`.
    fn held(base: &str, more: Value, checks: Value) -> Option<PrHoldup> {
        let mut pr = json!({ "baseRefName": base, "isDraft": false, "mergeable": "MERGEABLE" });
        for (field, value) in more.as_object().unwrap() {
            pr[field] = value.clone();
        }
        let checks: Vec<PrCheck> = checks.as_array().unwrap().iter().map(named_check).collect();
        not_ready(&pr, &checks, "staging", Some(true)).map(|holdup| holdup.reason)
    }

    #[test]
    fn a_pr_is_ready_only_with_a_check_that_passed_and_none_that_did_not() {
        let check = |conclusion: &str| json!({ "name": conclusion, "conclusion": conclusion });
        let (passed, skipped) = (check("SUCCESS"), check("SKIPPED"));
        let with = |checks: Value| held("staging", json!({}), checks);
        assert_eq!(with(json!([passed, skipped, check("NEUTRAL")])), None);
        assert_eq!(with(json!([])), Some(PrHoldup::NoChecks));
        assert_eq!(with(json!([skipped])), Some(PrHoldup::NoChecks));
        assert_eq!(
            with(json!([passed, check("FAILURE")])),
            Some(PrHoldup::ChecksFailed)
        );
        assert_eq!(
            with(json!([passed, { "name": "e2e", "status": "QUEUED" }])),
            Some(PrHoldup::ChecksRunning)
        );
    }

    #[test]
    fn a_pr_is_ready_only_into_its_workspace_s_base_or_a_branch_nothing_ships_from() {
        let into = |base: &str| {
            let passed = json!([{ "name": "tests", "conclusion": "SUCCESS" }]);
            held(base, json!({}), passed)
        };
        assert_eq!((into("staging"), into("main")), (None, None));
        for base in ["production", "release", "jc/below", ""] {
            assert_eq!(into(base), Some(PrHoldup::OtherBase), "{base}");
        }
        // A workspace started from the branch that ships is no exception.
        let checks = [named_check(
            &json!({ "name": "tests", "conclusion": "SUCCESS" }),
        )];
        let release = json!({ "baseRefName": "production", "mergeable": "MERGEABLE" });
        let held = not_ready(&release, &checks, "production", Some(true)).unwrap();
        assert_eq!(held.reason, PrHoldup::OtherBase);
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
        fake_gh(
            dir,
            "running=\"$(dirname \"$0\")/running\"\nmkdir -p \"$running\"\n\
             touch \"$running/$$\"\nls \"$running\" | wc -l >> \"$(dirname \"$0\")/counts\"\n\
             sleep 0.3\nrm \"$running/$$\"\necho '[]'",
        )
    }

    fn fake_gh(dir: &Path, script: &str) -> ShellEnv {
        let gh = dir.join("gh");
        std::fs::write(&gh, format!("#!/bin/sh\n{script}\n")).unwrap();
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&gh, std::fs::Permissions::from_mode(0o755)).unwrap();
        let env = ShellEnv::new();
        let path = format!("{}:/usr/bin:/bin", dir.display());
        env.set_vars([("PATH".to_string(), path)].into());
        env
    }

    #[tokio::test]
    async fn a_read_that_fails_says_why_and_a_repo_on_no_forge_has_no_pull_request() {
        let dir = tempfile::tempdir().unwrap();
        let env = fake_gh(
            dir.path(),
            r#"case "$1" in
  cut) echo "error connecting to api.github.com" >&2
       echo "check your internet connection or https://githubstatus.com" >&2; exit 1 ;;
  signed-out) echo "To get started with GitHub CLI, please run:  gh auth login" >&2; exit 4 ;;
  mute) exit 1 ;;
  elsewhere) echo "none of the git remotes configured for this repository point to a known GitHub host." >&2; exit 1 ;;
esac"#,
        );
        let read = async |case: &str| gh_json(&env, dir.path(), &[case]).await;
        assert_eq!(
            read("cut").await.unwrap_err(),
            "error connecting to api.github.com: \
             check your internet connection or https://githubstatus.com"
        );
        assert_eq!(
            read("signed-out").await.unwrap_err(),
            crate::github::NOT_CONNECTED
        );
        assert!(read("mute").await.is_err());
        assert_eq!(read("elsewhere").await, Ok(Vec::new()));
        let none = ShellEnv::new();
        none.set_vars([("PATH".to_string(), "/nowhere".to_string())].into());
        assert_eq!(
            gh_json(&none, dir.path(), &["cut"]).await.unwrap_err(),
            crate::github::NOT_CONNECTED
        );
        let gone = dir.path().join("gone");
        let why = gh_json(&env, &gone, &["cut"]).await.unwrap_err();
        assert!(why.starts_with("the clone is no longer in"), "{why}");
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
                .all(|answer| answer.as_deref() == Ok(&[][..]))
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

    /// GitHub as `gh` shows it, from `github.json` beside it: `prs`, by repo of `acme`, null for one
    /// it refuses; `hidden`, the number of a PR it says nothing of; `fails`, what a query must not ask
    /// for, or it is not answered; `urls`, by clone, null for one on no GitHub; `used_up`, its headers
    /// once the quota is; `cut`, once it is out of reach. A line of `calls` says what each call was for.
    const GH: &str = r##"import json, os, re, sys
here, args, clone = os.path.dirname(sys.argv[0]), sys.argv[1:], os.path.basename(os.getcwd())
github = json.load(open(here + "/github.json"))
prs, used_up = github["prs"], github.get("used_up")
def call(*words):
    with open(here + "/calls", "a") as calls: calls.write(" ".join(words) + "\n")
def fail(why):
    print("gh: " + why, file=sys.stderr)
    sys.exit(1)
def read(answer):
    if github.get("cut"): fail("error connecting to api.github.com")
    if used_up is not None: fail("API rate limit already exceeded for user ID 1.")
    print(json.dumps(answer))

if args[:2] == ["pr", "list"]:
    head = args[args.index("--head") + 1]
    call("reads", clone + ":" + head)
    read([pr for pr in prs[clone] or [] if pr["headRefName"] == head])
elif args[:2] == ["repo", "view"]:
    call("views", clone)
    url = github["urls"].get(clone, "https://github.com/acme/" + clone)
    if not url: fail("none of the git remotes configured for this repository point to a known GitHub host.")
    read({"squashMergeAllowed": True, "url": url})
elif args[:2] == ["api", "graphql"]:
    given = dict(field.split("=", 1) for field in args if "=" in field)
    asked = re.findall(r"^q(\d+): repository\(.*?\) \{ pullRequests?\((?:number: (\d+))?", given["query"], re.M)
    host, named, data, missing = args[args.index("--hostname") + 1], [], {}, []
    for i, number in asked:
        name = given["n" + i]
        named.append(name + ("#" + number if number else ":" + given["h" + i]))
        if prs.get(name) is None:
            data["q" + i] = None
            missing.append("Could not resolve to a Repository with the name '%s/%s'." % (given["o" + i], name))
        elif number:
            found = [pr for pr in prs[name] if pr["number"] == int(number) != github.get("hidden")]
            data["q" + i] = {"pullRequest": found[0] if found else None}
            if not found: missing.append("Something went wrong while executing your query.")
        else:
            nodes = [pr for pr in prs[name] if pr["headRefName"] == given["h" + i] and pr["state"] == "OPEN"]
            data["q" + i] = {"pullRequests": {"nodes": nodes}}
    call("asks", *([] if host == "github.com" else [host]), *named)
    if github.get("cut") or github.get("fails") in named: fail("error connecting to api.github.com")
    answer = {"data": data, "errors": [{"message": why} for why in missing]}
    if used_up is not None:
        missing = ["API rate limit already exceeded for user ID 1."]
        answer = {"errors": [{"type": "RATE_LIMIT", "message": missing[0]}]}
    sys.stdout.write("HTTP/2.0 200 OK\n" + (used_up or "Server: github.com\r\n") + "\r\n" + json.dumps(answer))
    if missing: fail(missing[0])
else:
    fail("unknown command")
"##;

    /// Workspaces followed round after round by `overview`.
    struct Rounds {
        dir: tempfile::TempDir,
        daemon: Arc<Daemon>,
        github: Value,
    }

    impl Rounds {
        /// With a clone of each of these repos of `acme`.
        fn new(repos: &[&str]) -> Rounds {
            let dir = tempfile::tempdir().unwrap();
            let at = |name: &str| dir.path().join(name);
            let paths = crate::paths::Paths::new(at("home"), at("workspaces"), at("repos"));
            paths.ensure().unwrap();
            std::fs::write(&paths.settings, "linear_enabled = false\n").unwrap();
            let daemon = Daemon::open(paths).unwrap();
            std::fs::write(at("gh.py"), GH).unwrap();
            let env = fake_gh(dir.path(), r#"exec python3 "$0.py" "$@""#);
            daemon.shell_env.set_vars(env.vars());
            let github = json!({ "prs": {}, "urls": {} });
            let mut rounds = Rounds {
                dir,
                daemon,
                github,
            };
            for repo in repos {
                std::fs::create_dir_all(rounds.clone_of(repo)).unwrap();
                rounds.git(repo, &["init", "-q", "-b", "main"]);
                rounds.git(repo, &["commit", "-q", "--allow-empty", "-m", "one"]);
                let url = format!("https://github.com/acme/{repo}.git");
                rounds.git(repo, &["remote", "add", "origin", &url]);
                rounds.github["prs"][repo] = json!([]);
            }
            rounds
        }

        fn clone_of(&self, repo: &str) -> PathBuf {
            self.dir.path().join("clones").join(repo)
        }

        fn git(&self, repo: &str, args: &[&str]) -> String {
            let output = std::process::Command::new("git")
                .arg("-C")
                .arg(self.clone_of(repo))
                .args(["-c", "user.name=t", "-c", "user.email=t@t"])
                .args(args)
                .env("GIT_CONFIG_GLOBAL", "/dev/null")
                .output()
                .unwrap();
            assert!(output.status.success(), "git {args:?}: {output:?}");
            String::from_utf8(output.stdout).unwrap().trim().to_string()
        }

        /// A workspace with a worktree on each of these branches, never pushed: its id.
        fn workspace(&self, worktrees: &[(&str, &str)]) -> String {
            let id = uuid::Uuid::now_v7().to_string();
            let row = WorkspaceRow {
                id: id.clone(),
                slug: id.clone(),
                path: String::new(),
                branch: String::new(),
                parent_id: None,
                state: WorkspaceState::Ready,
                tickets: Vec::new(),
                created_at: now(),
                archived_at: None,
                last_error: None,
                attention_at: None,
                seen_at: None,
                explore: false,
                title: None,
                auto_title: false,
                title_source: None,
                pinned: false,
                position: 0.0,
                section_id: None,
                house_position: None,
            };
            self.daemon.store.insert_workspace(&row).unwrap();
            for (repo, branch) in worktrees {
                self.git(repo, &["branch", "--no-track", branch]);
                let worktree = WorktreeRow {
                    id: format!("{id}:{repo}"),
                    workspace_id: id.clone(),
                    clone_path: self.clone_of(repo).to_string_lossy().into_owned(),
                    ..worktree(repo, branch)
                };
                self.daemon.store.insert_worktree(&worktree).unwrap();
            }
            id
        }

        /// What a push of the branch leaves in the clone, under this name at the remote.
        fn push(&self, repo: &str, branch: &str, name: &str) {
            let (remote, local) = (format!("refs/remotes/origin/{name}"), "refs/heads/");
            self.git(repo, &["update-ref", &remote, &format!("{local}{branch}")]);
            let upstream = format!("--set-upstream-to=origin/{name}");
            self.git(repo, &["branch", "-q", &upstream, branch]);
        }

        /// A pull request as GitHub has it from now on.
        fn pull_request(&mut self, repo: &str, number: u64, head: &str, state: &str, checks: &str) {
            let pr = json!({
                "number": number, "url": format!("https://github.com/acme/{repo}/pull/{number}"),
                "title": "A change", "state": state, "isDraft": false, "baseRefName": "main",
                "headRefName": head, "headRefOid": self.git(repo, &["rev-parse", "main"]),
                "isCrossRepository": false, "mergeable": "MERGEABLE", "reviewDecision": "",
                // As `gh pr list` gives them, then as a query does.
                "statusCheckRollup": [{ "state": checks }],
                "commits": { "nodes": [{ "commit": { "statusCheckRollup": { "state": checks } } }] },
            });
            let prs = self.github["prs"][repo].as_array_mut().unwrap();
            prs.retain(|other| other["number"] != number);
            prs.push(pr);
        }

        /// What `gh` was called for since the last time, `look` done; the order aside.
        async fn calls(&self, look: impl Future<Output = ()>) -> Vec<String> {
            let at = |name: &str| self.dir.path().join(name);
            std::fs::write(at("github.json"), self.github.to_string()).unwrap();
            look.await;
            let calls = std::fs::read_to_string(at("calls")).unwrap_or_default();
            let _ = std::fs::remove_file(at("calls"));
            let mut calls: Vec<String> = calls.lines().map(String::from).collect();
            calls.sort();
            calls
        }

        /// The calls of a round, the last one being long ago.
        async fn round(&self) -> Vec<String> {
            *self.daemon.pr_reads.looked.lock().await = None;
            self.calls(async { drop(overview(&self.daemon).await.unwrap()) })
                .await
        }

        /// What the sidebar says of a workspace's only PR: its number, its state and its checks.
        async fn told(&self, workspace: &str) -> Option<(u64, String, String)> {
            let all = overview(&self.daemon).await.unwrap();
            let its = all.into_iter().find(|w| w.workspace == workspace)?;
            let pr = its.prs.into_iter().find(|pr| pr.number.is_some())?;
            Some((pr.number?, pr.state?, pr.checks?))
        }

        /// The workspace was last read that long before.
        fn age(&self, workspace: &str, by: Duration) {
            let mut known = self.daemon.pr_reads.known.lock().unwrap();
            let known = known.get_mut(workspace).unwrap();
            known.at -= by;
            known.whole_at -= by;
        }
    }

    fn pr_told(number: u64, state: &str, checks: &str) -> Option<(u64, String, String)> {
        Some((number, state.into(), checks.into()))
    }

    #[tokio::test]
    async fn a_round_asks_github_once_whatever_the_repos_and_for_no_branch_never_pushed() {
        let rounds = Rounds::new(&["api", "docs", "web"]);
        let odd = r#"jc/é"quote's"#;
        for (repo, branch) in [("api", "jc/one"), ("docs", odd), ("web", "jc/one")] {
            rounds.workspace(&[(repo, branch)]);
            rounds.push(repo, branch, branch);
            // `jc/one` is not `one`, nor is a branch cut from `main` pushed because `main` was.
            rounds.workspace(&[(repo, "one")]);
            rounds.workspace(&[(repo, "jc/from-main")]);
            rounds.push(repo, "main", "main");
            rounds.git(
                repo,
                &[
                    "branch",
                    "-q",
                    "--set-upstream-to=origin/main",
                    "jc/from-main",
                ],
            );
        }
        assert_eq!(
            rounds.round().await.len(),
            1 + 9,
            "each is read a first time"
        );
        let asked = format!("asks api:jc/one docs:{odd} web:jc/one");
        for _ in 0..2 {
            assert_eq!(rounds.round().await, [asked.as_str()]);
        }
    }

    #[tokio::test]
    async fn a_pull_request_opened_a_check_that_ends_and_a_merge_each_have_its_workspace_read() {
        let mut rounds = Rounds::new(&["web"]);
        let ours = rounds.workspace(&[("web", "jc/ours")]);
        let other = rounds.workspace(&[("web", "jc/other")]);
        for branch in ["jc/ours", "jc/other"] {
            rounds.push("web", branch, branch);
        }
        rounds.pull_request("web", 8, "jc/other", "OPEN", "SUCCESS");
        rounds.round().await;
        let quiet = "asks web:jc/other web:jc/ours web#8";
        assert_eq!(rounds.round().await, [quiet]);

        rounds.pull_request("web", 7, "jc/ours", "OPEN", "PENDING");
        assert_eq!(rounds.round().await, [quiet, "reads web:jc/ours"]);
        assert_eq!(rounds.told(&ours).await, pr_told(7, "OPEN", "PENDING"));
        // Found by its branch, then by its number too: the same one, and nothing new.
        let followed = "asks web:jc/other web:jc/ours web#7 web#8";
        assert_eq!(rounds.round().await, [followed]);
        for (state, checks) in [("OPEN", "SUCCESS"), ("MERGED", "SUCCESS")] {
            rounds.pull_request("web", 7, "jc/ours", state, checks);
            assert_eq!(rounds.round().await, [followed, "reads web:jc/ours"]);
            assert_eq!(rounds.told(&ours).await, pr_told(7, state, checks));
        }
        assert_eq!(rounds.round().await, [quiet], "merged, it is not followed");
        assert_eq!(rounds.told(&other).await, pr_told(8, "OPEN", "SUCCESS"));
    }

    #[tokio::test]
    async fn a_repo_github_refuses_stands_as_last_read_and_the_others_are_followed() {
        let mut rounds = Rounds::new(&["api", "web"]);
        let api = rounds.workspace(&[("api", "jc/api")]);
        let web = rounds.workspace(&[("web", "jc/web")]);
        for (repo, number, branch) in [("api", 3, "jc/api"), ("web", 7, "jc/web")] {
            rounds.push(repo, branch, branch);
            rounds.pull_request(repo, number, branch, "OPEN", "PENDING");
        }
        rounds.round().await;
        let asked = "asks api:jc/api api#3 web:jc/web web#7";
        assert_eq!(rounds.round().await, [asked]);

        let its = rounds.github["prs"]["api"].take();
        rounds.pull_request("web", 7, "jc/web", "OPEN", "FAILURE");
        assert_eq!(rounds.round().await, [asked, "reads web:jc/web"]);
        assert_eq!(rounds.told(&web).await, pr_told(7, "OPEN", "FAILURE"));
        assert_eq!(rounds.told(&api).await, pr_told(3, "OPEN", "PENDING"));

        // It answers again: nothing changed there, then its pull request is merged.
        rounds.github["prs"]["api"] = its;
        assert_eq!(rounds.round().await, [asked]);
        rounds.pull_request("api", 3, "jc/api", "MERGED", "SUCCESS");
        assert_eq!(rounds.round().await, [asked, "reads api:jc/api"]);
        assert_eq!(rounds.told(&api).await, pr_told(3, "MERGED", "SUCCESS"));
    }

    #[tokio::test]
    async fn a_pull_request_github_says_nothing_of_hides_no_other_of_its_repo() {
        let mut rounds = Rounds::new(&["web"]);
        let mut ids = Vec::new();
        for (number, branch) in [(7, "jc/hidden"), (8, "jc/merged")] {
            ids.push(rounds.workspace(&[("web", branch)]));
            rounds.pull_request("web", number, branch, "OPEN", "PENDING");
        }
        rounds.round().await;
        rounds.round().await;
        let asked = "asks web#7 web#8";
        assert_eq!(rounds.round().await, [asked]);

        rounds.github["hidden"] = 7.into();
        rounds.pull_request("web", 8, "jc/merged", "OPEN", "SUCCESS");
        assert_eq!(rounds.round().await, [asked, "reads web:jc/merged"]);
        assert_eq!(rounds.round().await, [asked], "the other one stands");
        // Its merge is told too while the sidebar hides them.
        rounds.pull_request("web", 8, "jc/merged", "MERGED", "SUCCESS");
        let look = async { crate::merged_prs::check_open(&rounds.daemon).await.unwrap() };
        assert_eq!(rounds.calls(look).await, [asked, "reads web:jc/merged"]);
        assert_eq!(rounds.told(&ids[1]).await, pr_told(8, "MERGED", "SUCCESS"));
        assert_eq!(rounds.told(&ids[0]).await, pr_told(7, "OPEN", "PENDING"));
    }

    #[tokio::test]
    async fn a_quota_a_workspace_s_read_finds_used_up_is_left_alone_too() {
        let mut rounds = Rounds::new(&["web"]);
        // Never pushed: nothing to ask of them together.
        let ids: Vec<String> = (0..9)
            .map(|n| rounds.workspace(&[("web", &format!("jc/local-{n}"))]))
            .collect();
        rounds.github["used_up"] = "".into();
        let first = rounds.round().await.len();
        assert!((1..=3).contains(&first), "{first} of 9 were asked for");
        for id in &ids {
            if rounds.daemon.pr_reads.of(id).is_some() {
                rounds.age(id, OVERVIEW_UNREAD);
            }
        }
        assert!(rounds.round().await.is_empty());
        // The user opens one: it is read all the same, and shortens no rest.
        let reads = &rounds.daemon.pr_reads;
        assert!(!reads.rest(Duration::from_secs(1200), String::new()));
        let header = async {
            forget_status(&ids[8]);
            assert!(unread(
                &cached_status(&rounds.daemon, &ids[8]).await.unwrap()
            ));
        };
        assert_eq!(rounds.calls(header).await, ["reads web:jc/local-8"]);
        let wait = reads.resting().unwrap().until - Instant::now();
        assert!(wait > Duration::from_secs(1100), "{wait:?}");
        rounds.age(&ids[8], OVERVIEW_UNREAD);
        // It is back: every one is read.
        rounds.github["used_up"].take();
        if let Some(rest) = &mut *reads.resting.lock().unwrap() {
            rest.until = Instant::now();
        }
        assert_eq!(rounds.round().await.len(), 9);
    }

    #[tokio::test]
    async fn the_worktrees_of_a_workspace_are_no_longer_asked_for_once_the_quota_is_used_up() {
        let repos = ["a", "b", "c", "d", "e", "f", "g", "h", "i"];
        let mut rounds = Rounds::new(&repos);
        let ours = rounds.workspace(&repos.map(|repo| (repo, "jc/local")));
        rounds.github["used_up"] = "".into();
        let first = rounds.round().await.len();
        assert!((1..=3).contains(&first), "{first} of 9 were asked for");
        // None passes for a branch without a pull request.
        let prs = rounds.daemon.pr_reads.of(&ours).unwrap().prs;
        assert!(prs.len() == 9 && prs.iter().all(|pr| pr.read_failure.is_some()));
    }

    #[tokio::test]
    async fn a_query_that_fails_hides_nothing_of_what_the_others_of_its_repo_say() {
        let mut rounds = Rounds::new(&["web"]);
        let ours = rounds.workspace(&[("web", "jc/ours")]);
        rounds.pull_request("web", 7, "jc/ours", "OPEN", "SUCCESS");
        rounds.round().await;
        // More pull requests of the repo than a query holds, the last ones asked for apart.
        let others: serde_json::Map<String, Value> = (8..108)
            .map(|number| (format!("web#{number}"), "OPEN".into()))
            .collect();
        let other = rounds.workspace(&[("web", "jc/other")]);
        let states = Value::Object(others).to_string();
        let key = format!("merged_prs.states.{other}");
        rounds.daemon.store.kv_set(&key, &states).unwrap();
        rounds.github["fails"] = "web#107".into();
        rounds.pull_request("web", 7, "jc/ours", "MERGED", "SUCCESS");
        let look = async { crate::merged_prs::check_open(&rounds.daemon).await.unwrap() };
        let calls = rounds.calls(look).await;
        assert!(
            calls.contains(&"reads web:jc/ours".to_string()),
            "{calls:?}"
        );
        assert_eq!(rounds.told(&ours).await, pr_told(7, "MERGED", "SUCCESS"));
    }

    #[tokio::test]
    async fn a_used_up_quota_is_left_alone_until_github_says_and_told_meanwhile() {
        let mut rounds = Rounds::new(&["web"]);
        let ours = rounds.workspace(&[("web", "jc/ours")]);
        rounds.push("web", "jc/ours", "jc/ours");
        rounds.pull_request("web", 7, "jc/ours", "OPEN", "PENDING");
        rounds.round().await;

        let renewed = chrono::Utc::now().timestamp() + 1200;
        let headers = format!("X-Ratelimit-Remaining: 0\r\nX-Ratelimit-Reset: {renewed}\r\n");
        rounds.github["used_up"] = headers.into();
        rounds.pull_request("web", 7, "jc/ours", "OPEN", "SUCCESS");
        let asked = "asks web:jc/ours web#7";
        assert_eq!(rounds.round().await, [asked]);
        // Nothing more is asked, not even for a workspace whose time is up or by who looks for merges.
        rounds.age(&ours, OVERVIEW_UNPUSHED);
        assert!(rounds.round().await.is_empty());
        let merges = async { crate::merged_prs::check_open(&rounds.daemon).await.unwrap() };
        assert!(rounds.calls(merges).await.is_empty());
        let wait = rounds.daemon.pr_reads.resting().unwrap().until - Instant::now();
        assert!((1100..=1200).contains(&wait.as_secs()), "{wait:?}");
        // What was read stands, and says why it is not read since.
        assert_eq!(rounds.told(&ours).await, pr_told(7, "OPEN", "PENDING"));
        let told = async || overview(&rounds.daemon).await.unwrap().remove(0).prs;
        let failure = told().await.remove(0).read_failure.unwrap();
        let why = "API rate limit already exceeded for user ID 1.";
        assert_eq!(
            (failure.error.as_str(), failure.read_at.is_some()),
            (why, true)
        );

        // It is back early, and the header reads the workspace: the sidebar says the same.
        rounds.github["used_up"].take();
        let header = async {
            forget_status(&ours);
            let header = cached_status(&rounds.daemon, &ours).await.unwrap();
            assert_eq!(header[0].checks.as_deref(), Some("SUCCESS"));
            assert!(header[0].read_failure.is_none());
            assert_eq!(json!(told().await), json!(header));
        };
        assert_eq!(rounds.calls(header).await, ["reads web:jc/ours"]);
        assert!(rounds.round().await.is_empty());
        if let Some(rest) = &mut *rounds.daemon.pr_reads.resting.lock().unwrap() {
            rest.until = Instant::now();
        }
        assert_eq!(rounds.round().await, [asked, "reads web:jc/ours"]);
    }

    #[tokio::test]
    async fn a_branch_never_pushed_is_asked_for_every_half_hour_and_followed_once_it_has_one() {
        let mut rounds = Rounds::new(&["api", "web"]);
        let ours = rounds.workspace(&[("api", "jc/ours"), ("web", "jc/ours")]);
        rounds.push("web", "jc/ours", "jc/ours");
        rounds.round().await;
        // Pushed by URL, which git keeps nothing of.
        rounds.pull_request("api", 9, "jc/ours", "OPEN", "SUCCESS");
        let asked = "asks web:jc/ours";
        assert_eq!(rounds.round().await, [asked]);
        for _ in 0..5 {
            rounds.age(&ours, OVERVIEW_FULL);
            assert_eq!(rounds.round().await, [asked, "reads web:jc/ours"]);
        }
        assert_eq!(rounds.told(&ours).await, None);
        rounds.age(&ours, OVERVIEW_FULL);
        let whole = [asked, "reads api:jc/ours", "reads web:jc/ours", "views api"];
        assert_eq!(rounds.round().await, whole, "half an hour passed");
        assert_eq!(rounds.told(&ours).await, pr_told(9, "OPEN", "SUCCESS"));

        // Known, it is followed by its number, and read with the others once time passed.
        rounds.round().await;
        let followed = "asks api#9 web:jc/ours";
        assert_eq!(rounds.round().await, [followed]);
        let both = [followed, "reads api:jc/ours", "reads web:jc/ours"];
        rounds.age(&ours, OVERVIEW_FULL);
        assert_eq!(rounds.round().await, both);
        rounds.pull_request("api", 9, "jc/ours", "MERGED", "SUCCESS");
        assert_eq!(rounds.round().await, both);
        // Merged, its branch is left out again, and what was read of it stands.
        rounds.age(&ours, OVERVIEW_FULL);
        assert_eq!(rounds.round().await, [asked, "reads web:jc/ours"]);
        assert_eq!(rounds.told(&ours).await, pr_told(9, "MERGED", "SUCCESS"));
    }

    #[tokio::test]
    async fn while_github_is_out_of_reach_only_the_query_is_tried_again() {
        let mut rounds = Rounds::new(&["api", "web"]);
        let pushed = rounds.workspace(&[("web", "jc/pushed")]);
        let local = rounds.workspace(&[("api", "jc/local")]);
        rounds.push("web", "jc/pushed", "jc/pushed");
        rounds.github["cut"] = true.into();
        let asked = "asks web:jc/pushed";
        let all = [asked, "reads api:jc/local", "reads web:jc/pushed"];
        assert_eq!(rounds.round().await, all, "a first time");
        for id in [&pushed, &local] {
            rounds.age(id, OVERVIEW_UNREAD);
        }
        assert_eq!(rounds.round().await, [asked]);
        rounds.github["cut"].take();
        assert_eq!(rounds.round().await, all);
        assert_eq!(rounds.round().await, [asked]);
    }

    #[tokio::test]
    async fn a_clone_git_does_not_name_the_repo_of_is_named_by_gh_once() {
        let mut rounds = Rounds::new(&["elsewhere", "tools", "web"]);
        // On no GitHub, then reached through an SSH alias.
        rounds.git(
            "elsewhere",
            &["remote", "set-url", "origin", "/srv/elsewhere.git"],
        );
        rounds.git(
            "tools",
            &["remote", "set-url", "origin", "git@work:acme/tools.git"],
        );
        rounds.github["urls"]["elsewhere"] = Value::Null;
        let repos = ["elsewhere", "tools", "web"];
        let ours = rounds.workspace(&repos.map(|repo| (repo, "jc/ours")));
        for repo in repos {
            rounds.push(repo, "jc/ours", "jc/ours");
        }
        let first = rounds.round().await;
        assert_eq!(first[4..], ["views elsewhere", "views tools"]);
        let asked = "asks tools:jc/ours web:jc/ours";
        assert_eq!(rounds.round().await, [asked]);
        // The one that has no pull request keeps none from showing in the others.
        rounds.pull_request("web", 7, "jc/ours", "OPEN", "SUCCESS");
        assert_eq!(rounds.round().await.len(), 1 + 3 + 1);
        assert_eq!(rounds.told(&ours).await, pr_told(7, "OPEN", "SUCCESS"));
    }

    #[tokio::test]
    async fn a_quota_used_up_before_a_repo_is_named_is_left_alone_too() {
        let mut rounds = Rounds::new(&["tools"]);
        rounds.git(
            "tools",
            &["remote", "set-url", "origin", "git@work:acme/tools.git"],
        );
        rounds.workspace(&[("tools", "jc/ours")]);
        rounds.push("tools", "jc/ours", "jc/ours");
        rounds.github["used_up"] = "".into();
        assert_eq!(rounds.round().await, ["views tools"]);
        assert!(rounds.round().await.is_empty());
    }

    #[tokio::test]
    async fn a_pull_request_opened_under_the_name_its_branch_was_pushed_under_shows_at_once() {
        let mut rounds = Rounds::new(&["web"]);
        let ours = rounds.workspace(&[("web", "jc/ws--menu")]);
        rounds.push("web", "jc/ws--menu", "jc/menu");
        rounds.round().await;
        assert_eq!(rounds.round().await, ["asks web:jc/menu"]);
        rounds.pull_request("web", 5, "jc/menu", "OPEN", "PENDING");
        rounds.round().await;
        assert_eq!(rounds.told(&ours).await, pr_told(5, "OPEN", "PENDING"));
        assert_eq!(rounds.round().await, ["asks web:jc/menu web#5"]);
    }

    #[tokio::test]
    async fn merges_are_looked_for_in_one_query_too_while_the_sidebar_hides_them() {
        let mut rounds = Rounds::new(&["api", "web"]);
        let mut ids = Vec::new();
        for (repo, number) in [("api", 3), ("web", 7)] {
            ids.push(rounds.workspace(&[(repo, "jc/ours")]));
            rounds.pull_request(repo, number, "jc/ours", "OPEN", "SUCCESS");
        }
        rounds.round().await;
        let look = || async { crate::merged_prs::check_open(&rounds.daemon).await.unwrap() };
        assert_eq!(rounds.calls(look()).await, ["asks api#3 web#7"]);
        rounds.pull_request("web", 7, "jc/ours", "MERGED", "SUCCESS");
        let look = async { crate::merged_prs::check_open(&rounds.daemon).await.unwrap() };
        assert_eq!(
            rounds.calls(look).await,
            ["asks api#3 web#7", "reads web:jc/ours"]
        );
        assert_eq!(rounds.told(&ids[1]).await, pr_told(7, "MERGED", "SUCCESS"));
        let look = async { crate::merged_prs::check_open(&rounds.daemon).await.unwrap() };
        assert_eq!(rounds.calls(look).await, ["asks api#3"]);
    }

    #[tokio::test]
    async fn on_a_gitlab_each_project_is_listed_whole_whether_its_branches_were_pushed_or_not() {
        let rounds = Rounds::new(&["api", "web"]);
        let gitlab = |doc: &mut toml_edit::DocumentMut| {
            doc["forge"] = toml_edit::value("gitlab");
            doc["gitlab_host"] = toml_edit::value("gitlab.example.com");
        };
        rounds.daemon.settings.update(gitlab).unwrap();
        // It logs the project it is asked of, and what for; `web` has the merge request of `mr`.
        let glab = rounds.dir.path().join("glab");
        let script = r#"#!/bin/sh
project=$(basename "$PWD"); here=$(dirname "$0")
case "$2" in
  *state=opened*) echo "lists $project" >> "$here/calls" ;;
  *source_branch=*) echo "reads $project" >> "$here/calls" ;;
  *) echo '{}'; exit 0 ;;
esac
if [ "$project" = web ] && [ -f "$here/mr" ]; then cat "$here/mr"; else echo '[]'; fi
"#;
        std::fs::write(&glab, script).unwrap();
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&glab, std::fs::Permissions::from_mode(0o755)).unwrap();
        rounds.workspace(&[("api", "jc/api")]);
        let web = rounds.workspace(&[("web", "jc/web")]);
        rounds.round().await;
        assert_eq!(rounds.round().await, ["lists api", "lists web"]);
        let mr = json!([{
            "iid": 4, "state": "opened", "source_branch": "jc/web", "target_branch": "main",
            "source_project_id": 7, "target_project_id": 7, "detailed_merge_status": "mergeable",
        }]);
        std::fs::write(rounds.dir.path().join("mr"), mr.to_string()).unwrap();
        assert_eq!(
            rounds.round().await,
            ["lists api", "lists web", "reads web"]
        );
        let told = overview(&rounds.daemon).await.unwrap();
        let ours = told.iter().find(|told| told.workspace == web).unwrap();
        assert_eq!(ours.prs[0].number, Some(4));
        rounds.age(&web, OVERVIEW_FULL);
        assert_eq!(
            rounds.round().await,
            ["lists api", "lists web", "reads web"]
        );
    }

    #[tokio::test]
    async fn a_query_holds_a_hundred_branches_at_most_and_each_github_has_its_own() {
        let mut rounds = Rounds::new(&["tools", "web"]);
        let elsewhere = ["remote", "set-url", "origin", "git@work:team/tools.git"];
        rounds.git("tools", &elsewhere);
        rounds.github["urls"]["tools"] = "https://github.example.com/team/tools".into();
        let heads = |n: usize| (0..n).map(|i| format!("b{i:03}")).collect();
        let wanted = [("tools", 1), ("web", 101)].map(|(repo, n)| {
            let clone = rounds.clone_of(repo).to_string_lossy().into_owned();
            (
                clone,
                Wanted {
                    heads: heads(n),
                    ..Default::default()
                },
            )
        });
        let wanted = BTreeMap::from(wanted);
        let look = async {
            let open = open_prs(&rounds.daemon, &wanted).await;
            let none = Some(Listing::default());
            assert!(open.len() == 2 && open.values().all(|open| *open == none));
        };
        let calls = rounds.calls(look).await;
        let asked: Vec<(&str, usize)> = (calls.iter())
            .map(|call| (&call[..11], call.split(' ').count() - 1))
            .collect();
        assert_eq!(
            asked,
            [
                ("asks github", 2),
                ("asks web:b0", 100),
                ("asks web:b1", 1),
                ("views tools", 1)
            ]
        );
    }
}
