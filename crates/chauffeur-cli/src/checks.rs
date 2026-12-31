//! `chauffeur checks`: waits for the checks of pull requests, for an agent to run in the background
//! instead of a loop of its own. Those it writes forget the conflict that keeps checks from starting,
//! the commit pushed meanwhile, the jobs that start one after another, a network cut, or to stop.

use std::path::Path;
use std::time::{Duration, Instant};

use anyhow::bail;
use chauffeur_protocol::client::{
    ClientCall, PrCheck, PrChecksParams, PrChecksResult, PrRef, PrStatusParams, PrStatusResult,
    WorkspaceParams,
};
use chauffeur_protocol::model::WorkspaceInfo;
use chauffeur_protocol::rpc::codes;
use serde::Serialize;

use crate::client::{Client, RpcFailure};

/// Between two readings: each asks the forge something, and the user's quota is one of an hour.
const PACE: Duration = Duration::from_secs(45);
/// Before believing that all is finished: a workflow's later jobs come once the first ones end.
const SURE: Duration = Duration::from_secs(20);
/// How long after a push, or the last check seen, one may take to come.
const COMING: Duration = Duration::from_secs(180);
/// How long the forge may take to answer the first time. A cut that comes later is waited out, as a
/// quota used up is: an agent told of it could do no more.
const FIRST_ANSWER: Duration = Duration::from_secs(300);

/// How the wait for a pull request ended.
#[derive(Serialize)]
struct Ended {
    repo: String,
    branch: String,
    number: Option<u64>,
    head: Option<String>,
    passed: usize,
    failed: Vec<String>,
    skipped: Vec<String>,
    merged: bool,
    /// Why its checks are not finished, when they are not.
    #[serde(skip_serializing_if = "Option::is_none")]
    unfinished: Option<String>,
    /// The branch it conflicts with.
    #[serde(skip_serializing_if = "Option::is_none")]
    conflicts_with: Option<String>,
}

impl Ended {
    fn unfinished(pr: &PrRef, why: String) -> Ended {
        Ended {
            repo: pr.repo.clone(),
            branch: pr.branch.clone(),
            number: None,
            head: None,
            passed: 0,
            failed: Vec::new(),
            skipped: Vec::new(),
            merged: false,
            unfinished: Some(why),
            conflicts_with: None,
        }
    }

    fn of(pr: &PrRef, read: &PrChecksResult, settled: Settled) -> Ended {
        let unfinished = match settled {
            Settled::Finished | Settled::NoCheck | Settled::Merged => None,
            Settled::Conflict => Some("no check starts on it".into()),
            Settled::Closed => Some("it was closed without being merged".into()),
            Settled::TimeUp => Some(match named(read, "PENDING") {
                running if running.is_empty() => "no check started on it yet".into(),
                running => format!("still running: {}", running.join(", ")),
            }),
        };
        let open = !matches!(settled, Settled::Merged | Settled::Closed);
        Ended {
            repo: pr.repo.clone(),
            branch: pr.branch.clone(),
            number: Some(read.number),
            head: Some(read.head.clone()).filter(|head| !head.is_empty()),
            passed: named(read, "SUCCESS").len(),
            failed: named(read, "FAILURE"),
            skipped: named(read, "SKIPPED"),
            merged: settled == Settled::Merged,
            unfinished,
            conflicts_with: (open && read.conflicts).then(|| read.base.clone()),
        }
    }

    /// Nothing is left to do about it.
    fn well(&self) -> bool {
        let checked =
            self.failed.is_empty() && self.unfinished.is_none() && self.conflicts_with.is_none();
        self.merged || checked
    }

    fn line(&self) -> String {
        let number = self.number.map(|number| format!(" #{number}"));
        let head = self.head.as_deref().map(|head| {
            let short = head.get(..9).unwrap_or(head);
            format!(" at {short}")
        });
        let who = format!(
            "{}{}{}",
            self.repo,
            number.unwrap_or_default(),
            head.unwrap_or_default()
        );
        let names = self.failed.join(", ");
        let failed = match (self.failed.len(), self.passed) {
            (0, _) => None,
            (1, 0) => Some(format!("its check failed: {names}")),
            (failed, passed) => {
                let ran = failed + passed;
                Some(format!("{failed} of {ran} checks failed: {names}"))
            }
        };
        let mut said: Vec<String> = match self.merged {
            true => vec!["it was merged".into()],
            false => failed.into_iter().chain(self.unfinished.clone()).collect(),
        };
        if said.is_empty() {
            said.push(match (self.passed, &*self.skipped.join(", ")) {
                (0, "") => "no check ran on it".into(),
                (0, skipped) => format!("no check ran on it (skipped: {skipped})"),
                (1, _) => "its check passed".into(),
                (passed, _) => format!("its {passed} checks passed"),
            });
        }
        let conflict = self.conflicts_with.as_deref();
        said.extend(conflict.map(|base| {
            format!("it conflicts with {base}, which keeps checks from starting: solve that first")
        }));
        format!("{who}: {}", said.join("; "))
    }
}

/// The checks of a pull request in `state`, by name.
fn named(read: &PrChecksResult, state: &str) -> Vec<String> {
    let its = read.checks.iter().filter(|check| check.state == state);
    its.map(|PrCheck { name, .. }| name.clone()).collect()
}

/// What a reading settles.
#[derive(Clone, Copy, Debug, PartialEq)]
enum Settled {
    Finished,
    /// It conflicts, and no check started.
    Conflict,
    /// None came in all the time the first one may take.
    NoCheck,
    Merged,
    Closed,
    /// The caller waits no longer.
    TimeUp,
}

/// A pull request waited for, and what its readings said so far.
struct Waited {
    pr: PrRef,
    /// Once known.
    number: Option<u64>,
    /// Whether the caller named it, or the forge said it is open: a branch the forge could not be
    /// asked about may have none.
    known: bool,
    /// The last reading found none on its branch: the forge may list one just opened a moment late.
    missing: bool,
    /// The last reading of it, and whether the next one ends the wait if it says the same.
    before: Option<PrChecksResult>,
    nearly: bool,
    /// When a push or a check of it was last seen.
    since: Duration,
    answered: Duration,
}

impl Waited {
    fn new(pr: PrRef, number: Option<u64>, known: bool) -> Waited {
        Waited {
            pr,
            number,
            known,
            missing: false,
            before: None,
            nearly: false,
            since: Duration::ZERO,
            answered: Duration::ZERO,
        }
    }

    /// What `read` settles, `now` after the wait began. A push reaches the forge's answers a moment
    /// late, and jobs start as others end or are run again: two readings in a row must say the
    /// same, but for the `last`.
    fn take(&mut self, read: &PrChecksResult, now: Duration, last: bool) -> Option<Settled> {
        (self.number, self.answered) = (Some(read.number), now);
        (self.known, self.missing) = (true, false);
        match read.state.as_str() {
            "MERGED" => return Some(Settled::Merged),
            "CLOSED" => return Some(Settled::Closed),
            _ => {}
        }
        let any = |state| read.checks.iter().any(|check| check.state == state);
        let started = any("PENDING") || any("SUCCESS") || any("FAILURE");
        let before = self.before.replace(read.clone());
        if started || before.as_ref().map(|before| &before.head) != Some(&read.head) {
            self.since = now;
        }
        let found = match started {
            true => (!any("PENDING")).then_some(Settled::Finished),
            false if read.conflicts => Some(Settled::Conflict),
            false => (now.saturating_sub(self.since) >= COMING).then_some(Settled::NoCheck),
        };
        self.nearly = found.is_some();
        if found.is_some() && (last || before.as_ref() == Some(read)) {
            return found;
        }
        last.then_some(Settled::TimeUp)
    }

    /// Whether its branch has no open pull request for sure, the forge having found none: it may
    /// list one just opened a moment late.
    fn has_none(&mut self, last: bool) -> bool {
        std::mem::replace(&mut self.missing, true) || last
    }

    /// Without an answer, `now` after the wait began: how it ends for lack of one, if it does.
    fn unanswered(&self, why: &str, now: Duration, last: bool) -> Option<Ended> {
        let first = self.answered.is_zero();
        if !last && !(first && now >= FIRST_ANSWER) {
            return None;
        }
        let said = match first {
            true => format!("the forge did not answer: {why}"),
            false => {
                let minutes = now.saturating_sub(self.answered).as_secs() / 60;
                format!("the forge has not answered for {minutes} min: {why}")
            }
        };
        Some(Ended::unfinished(&self.pr, said))
    }
}

/// Waits for the checks of the pull requests `asked`, or of those the caller stands among, and says
/// how each ended as it does. 0 when nothing is left to do about them, 1 when something is, 2 when it
/// stopped waiting.
pub async fn run(
    client: &mut Client,
    workspace: String,
    asked: Vec<PrRef>,
    (limit, pace): (Duration, Option<Duration>),
    json: bool,
) -> anyhow::Result<i32> {
    let began = Instant::now();
    let soon = pace.unwrap_or(SURE).min(limit);
    let mut left = targets(client, &workspace, asked, soon).await?;
    let (mut code, mut said) = (0, false);
    loop {
        let last = began.elapsed() >= limit;
        for mut waited in std::mem::take(&mut left) {
            let read = client
                .call::<PrChecksResult>(ClientCall::PrChecks(PrChecksParams {
                    workspace: workspace.clone(),
                    pr: waited.pr.clone(),
                    number: waited.number,
                }))
                .await;
            // Never none: that is before the first answer.
            let now = began.elapsed().max(Duration::from_millis(1));
            let (end, time_up) = match read {
                Ok(read) => {
                    let settled = waited.take(&read, now, last);
                    let end = settled.map(|settled| Ended::of(&waited.pr, &read, settled));
                    (end, settled == Some(Settled::TimeUp))
                }
                Err(error) => match error.downcast_ref::<RpcFailure>() {
                    // The daemon is gone, and with it any answer.
                    None => return Err(error),
                    Some(failure) if failure.0.code == codes::NOT_FOUND => {
                        let none = waited.has_none(last);
                        if none && !waited.known {
                            continue;
                        }
                        let why = format!("no open pull request on {}", waited.pr.branch);
                        let end = none.then(|| Ended::unfinished(&waited.pr, why));
                        (end, false)
                    }
                    Some(failure) => (waited.unanswered(&failure.0.message, now, last), last),
                },
            };
            let Some(end) = end else {
                left.push(waited);
                continue;
            };
            said = true;
            code = code.max(if time_up { 2 } else { i32::from(!end.well()) });
            match json {
                true => println!("{}", serde_json::to_string(&end)?),
                false => println!("{}", end.line()),
            }
        }
        if left.is_empty() {
            if !said {
                bail!(NONE_OPEN);
            }
            return Ok(code);
        }
        let nearly = left.iter().all(|waited| waited.nearly || waited.missing);
        let next = pace.unwrap_or(if nearly { SURE } else { PACE });
        tokio::time::sleep(next.min(limit.saturating_sub(began.elapsed()))).await;
    }
}

const NONE_OPEN: &str = "this workspace has no open pull request: push a branch and open one first";

/// The pull requests `asked`; without any, that of the repo the caller is in, or every open one of
/// the workspace from outside its repos, looked for again `soon` when there is none.
async fn targets(
    client: &mut Client,
    workspace: &str,
    asked: Vec<PrRef>,
    soon: Duration,
) -> anyhow::Result<Vec<Waited>> {
    let info: WorkspaceInfo = client
        .call(ClientCall::WorkspaceGet(WorkspaceParams {
            workspace: workspace.to_string(),
        }))
        .await?;
    if !asked.is_empty() {
        let asked = asked.into_iter().map(|pr| Waited::new(pr, None, true));
        return Ok(asked.collect());
    }
    if let Some(pr) = branch_here(&info)? {
        return Ok(vec![Waited::new(pr, None, true)]);
    }
    let mut open = open(client, workspace).await?;
    if open.is_empty() {
        tokio::time::sleep(soon).await;
        open = self::open(client, workspace).await?;
    }
    if open.is_empty() {
        bail!(NONE_OPEN);
    }
    Ok(open)
}

/// The open pull requests of the workspace, and the branches the forge could not be asked about: what
/// it said of them before may no longer hold.
async fn open(client: &mut Client, workspace: &str) -> anyhow::Result<Vec<Waited>> {
    let read: PrStatusResult = client
        .call(ClientCall::PrStatus(PrStatusParams {
            workspace: workspace.to_string(),
            fresh: Some(true),
        }))
        .await?;
    let open = read.prs.into_iter().filter_map(|pr| {
        let known = pr.state.as_deref() == Some("OPEN");
        let number = pr.number.filter(|_| pr.read_failure.is_none());
        let (repo, branch) = (pr.repo, pr.branch);
        (known || pr.read_failure.is_some())
            .then(|| Waited::new(PrRef { repo, branch }, number, known))
    });
    Ok(open.collect())
}

/// The repo of the workspace the caller is in, and the branch it is on: as git says, the daemon
/// having read it a moment ago at best.
fn branch_here(workspace: &WorkspaceInfo) -> anyhow::Result<Option<PrRef>> {
    let here = std::env::current_dir()?.canonicalize()?;
    let around = workspace.worktrees.iter().filter(|worktree| {
        let path = Path::new(&worktree.path).canonicalize();
        !worktree.removed && path.is_ok_and(|path| here.starts_with(path))
    });
    let Some(worktree) = around.max_by_key(|worktree| worktree.path.len()) else {
        return Ok(None);
    };
    let branch = crate::hooks::git(&here, &["branch", "--show-current"]);
    let branch = branch.map_err(anyhow::Error::msg)?.trim().to_string();
    if branch.is_empty() {
        bail!(
            "{} is on no branch now: name the pull request with --pr {}:<branch>",
            worktree.path,
            worktree.repo
        );
    }
    Ok(Some(PrRef {
        repo: worktree.repo.clone(),
        branch,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn read(head: &str, checks: &[(&str, &str)]) -> PrChecksResult {
        let checks = checks.iter().map(|(name, state)| PrCheck {
            name: name.to_string(),
            state: state.to_string(),
        });
        PrChecksResult {
            number: 42,
            state: "OPEN".into(),
            base: "main".into(),
            head: head.into(),
            checks: checks.collect(),
            conflicts: false,
        }
    }

    fn conflicting(head: &str, checks: &[(&str, &str)]) -> PrChecksResult {
        PrChecksResult {
            conflicts: true,
            ..read(head, checks)
        }
    }

    fn cart() -> Waited {
        let pr = PrRef {
            repo: "web".into(),
            branch: "cart".into(),
        };
        Waited::new(pr, None, true)
    }

    const MINUTE: Duration = Duration::from_secs(60);

    #[test]
    fn checks_are_finished_once_two_readings_in_a_row_of_one_commit_say_so() {
        let mut cart = cart();
        let mut take =
            |head: &str, checks: &[(&str, &str)]| cart.take(&read(head, checks), MINUTE, false);
        assert_eq!(take("a", &[("lint", "SUCCESS")]), None);
        // The jobs that waited for the first one started meanwhile.
        assert_eq!(take("a", &[("lint", "SUCCESS"), ("test", "PENDING")]), None);
        assert_eq!(take("a", &[("lint", "SUCCESS"), ("test", "FAILURE")]), None);
        // A run started again leaves its checks out until they come back.
        assert_eq!(take("a", &[("lint", "SKIPPED")]), None);
        assert_eq!(take("a", &[("lint", "SUCCESS")]), None);
        // The check that failed was run again meanwhile.
        assert_eq!(take("a", &[("lint", "FAILURE")]), None);
        // Another commit was pushed: its checks are what counts.
        assert_eq!(take("b", &[("lint", "FAILURE")]), None);
        assert_eq!(take("b", &[("lint", "FAILURE")]), Some(Settled::Finished));
    }

    #[test]
    fn a_conflict_or_no_check_at_all_does_not_wait_forever() {
        let skipped = [("deploy", "SKIPPED")];
        let mut waited = cart();
        let mut take =
            |head: &str, minutes: u32| waited.take(&read(head, &skipped), minutes * MINUTE, false);
        assert_eq!(take("a", 1), None);
        assert_eq!(take("a", 3), None);
        // A commit pushed meanwhile has as long to get its own.
        assert_eq!(take("b", 5), None);
        assert_eq!(take("b", 7), None);
        assert_eq!(take("b", 8), Some(Settled::NoCheck));
        // Checks run again leave the forge's answers for a moment, however long they ran before.
        let mut waited = cart();
        let running = read("a", &[("test", "PENDING")]);
        assert_eq!(waited.take(&running, MINUTE, false), None);
        assert_eq!(waited.take(&running, 20 * MINUTE, false), None);
        assert_eq!(waited.take(&read("a", &[]), 21 * MINUTE, false), None);
        // Nor does the first answer after a cut settle anything.
        assert_eq!(waited.take(&running, 22 * MINUTE, false), None);
        assert_eq!(waited.take(&read("a", &[]), 40 * MINUTE, false), None);
        let none = waited.take(&read("a", &[]), 41 * MINUTE, false);
        assert_eq!(none, Some(Settled::NoCheck));
        let mut waited = cart();
        let mut take = |read: PrChecksResult| waited.take(&read, MINUTE, false);
        // Those that had started before it conflicted end all the same.
        assert_eq!(take(conflicting("a", &[("test", "PENDING")])), None);
        // The push that solves a conflict may not be in the forge's answer yet.
        assert_eq!(take(conflicting("a", &[])), None);
        assert_eq!(take(read("b", &[])), None);
        assert_eq!(take(conflicting("b", &[])), None);
        assert_eq!(take(conflicting("b", &[])), Some(Settled::Conflict));
    }

    #[test]
    fn a_pull_request_merged_or_closed_meanwhile_and_the_end_of_the_wait_settle_at_once() {
        let ended = |state: &str| {
            let pr = PrChecksResult {
                state: state.into(),
                ..read("a", &[("test", "PENDING")])
            };
            cart().take(&pr, MINUTE, false)
        };
        assert_eq!(ended("MERGED"), Some(Settled::Merged));
        assert_eq!(ended("CLOSED"), Some(Settled::Closed));
        let last = |read: PrChecksResult| cart().take(&read, MINUTE, true);
        assert_eq!(
            last(read("a", &[("test", "SUCCESS")])),
            Some(Settled::Finished)
        );
        assert_eq!(
            last(read("a", &[("test", "PENDING")])),
            Some(Settled::TimeUp)
        );
    }

    #[test]
    fn a_forge_that_stops_answering_is_waited_for_and_one_that_never_did_is_not() {
        let mut cart = cart();
        let line = |cart: &Waited, minutes: u32, last| {
            let end = cart.unanswered("no network", minutes * MINUTE, last);
            end.map(|end| (end.line(), end.well()))
        };
        assert_eq!(line(&cart, 4, false), None);
        let never = "web: the forge did not answer: no network".to_string();
        assert_eq!(line(&cart, 5, false), Some((never, false)));
        cart.take(&read("a", &[("test", "PENDING")]), 6 * MINUTE, false);
        assert_eq!(line(&cart, 90, false), None);
        let silent = "web: the forge has not answered for 174 min: no network".to_string();
        assert_eq!(line(&cart, 180, true), Some((silent, false)));
    }

    #[test]
    fn a_pull_request_the_forge_does_not_list_yet_is_looked_for_twice() {
        let mut waited = cart();
        assert!(!waited.has_none(false));
        assert!(waited.has_none(false));
        assert!(cart().has_none(true));
    }

    #[test]
    fn what_failed_is_named_and_what_is_left_to_do_is_said() {
        let line = |read: PrChecksResult, settled| {
            let end = Ended::of(&cart().pr, &read, settled);
            (end.line(), end.well())
        };
        let at = "0123456789abc";
        let passed = [("lint", "SUCCESS"), ("e2e", "SKIPPED"), ("test", "SUCCESS")];
        let failed = [
            ("lint", "FAILURE"),
            ("test", "SUCCESS"),
            ("types", "FAILURE"),
        ];
        let running = [("lint", "FAILURE"), ("test", "PENDING"), ("e2e", "PENDING")];
        let conflict = "it conflicts with main, which keeps checks from starting: solve that first";
        for (read, settled, said, well) in [
            (
                read(at, &passed),
                Settled::Finished,
                "its 2 checks passed".into(),
                true,
            ),
            (
                read(at, &failed),
                Settled::Finished,
                "2 of 3 checks failed: lint, types".into(),
                false,
            ),
            (
                conflicting(at, &passed),
                Settled::Finished,
                format!("its 2 checks passed; {conflict}"),
                false,
            ),
            (
                conflicting(at, &[]),
                Settled::Conflict,
                format!("no check starts on it; {conflict}"),
                false,
            ),
            (
                read(at, &[]),
                Settled::NoCheck,
                "no check ran on it".into(),
                true,
            ),
            (
                read(at, &[("e2e", "SKIPPED")]),
                Settled::NoCheck,
                "no check ran on it (skipped: e2e)".into(),
                true,
            ),
            (
                read(at, &running),
                Settled::TimeUp,
                "its check failed: lint; still running: test, e2e".into(),
                false,
            ),
            (
                read(at, &[]),
                Settled::TimeUp,
                "no check started on it yet".into(),
                false,
            ),
            (
                read(at, &running),
                Settled::Merged,
                "it was merged".into(),
                true,
            ),
            (
                read(at, &passed),
                Settled::Closed,
                "it was closed without being merged".into(),
                false,
            ),
        ] {
            let expected = (format!("web #42 at 012345678: {said}"), well);
            assert_eq!(line(read, settled), expected);
        }
    }
}
