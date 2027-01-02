//! Tells a workspace's agent, and its parent workspace's, that one of the workspace's pull
//! requests was merged, so that neither waits for the user to announce it. A merge is told once,
//! when a whole read finds merged a pull request the previous one found in another state: a
//! workspace first read with its pull request already merged tells nothing, nor is an agent told of
//! the merge it made (`did`). Reads happen while the app shows the workspaces, so a merge made
//! while it was closed is told once it opens again.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Instant;

use chauffeur_protocol::client::PrInfo;
use chauffeur_protocol::events::{ChatEvent, Event, EventEnvelope, MergedPr, TaskStatus};
use chauffeur_protocol::model::{ChatInfo, ChatKind, ChatStatus, SendMode, WorkspaceState};
use chrono::{DateTime, SecondsFormat, TimeDelta, Utc};
use futures_util::StreamExt;
use regex::Regex;
use serde_json::Value;

use crate::chats::Sender;
use crate::prs::Wanted;
use crate::store::WorkspaceRow;
use crate::{Daemon, Result};

/// Per workspace, the state of each of its pull requests at the last whole read, by `repo#number`.
const KEY: &str = "merged_prs.states.";

type States = BTreeMap<String, String>;

/// A merge to tell.
struct Merge {
    pr: PrInfo,
    at: Option<DateTime<Utc>>,
    /// The workspace has a pull request of the same number in another repo.
    twin: bool,
}

/// Asks only for the PRs known to be open. Absence from the listing can also mean closure or, on a
/// GitLab, pagination, so only a whole workspace read can announce a merge. A conflict is in the
/// listing (`pr_conflicts`).
pub async fn check_open(d: &Arc<Daemon>) -> Result<()> {
    let candidates = d.store.with(|conn| {
        let mut query = conn.prepare(
            "SELECT w.id, k.value FROM workspaces w JOIN kv k ON k.key = ?1 || w.id
             WHERE w.state = 'ready' AND w.explore = 0",
        )?;
        query
            .query_map([KEY], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()
    })?;
    let mut watched = BTreeMap::<String, Vec<(String, String, u64)>>::new();
    for (id, value) in candidates {
        let Ok(states) = serde_json::from_str::<States>(&value) else {
            continue;
        };
        if !states.values().any(|state| state == "OPEN")
            || crate::cloud_transfer_driver::moved_to(d, &id).is_some()
        {
            continue;
        }
        let trees = d.store.worktrees_of(&id)?;
        for (key, state) in states {
            if state == "OPEN"
                && let Some((repo, number)) = key.rsplit_once('#')
                && let Ok(number) = number.parse()
                && let Some(tree) = trees.iter().find(|w| !w.removed && w.repo == repo)
            {
                watched.entry(tree.clone_path.clone()).or_default().push((
                    id.clone(),
                    repo.to_string(),
                    number,
                ));
            }
        }
    }

    let wanted = watched.iter().map(|(clone, prs)| {
        let its = Wanted {
            numbers: prs.iter().map(|(_, _, number)| *number).collect(),
            ..Default::default()
        };
        (clone.clone(), its)
    });
    let began = Instant::now();
    let listings = crate::prs::open_prs(d, &wanted.collect()).await;
    let mut due = HashSet::new();
    for (clone, prs) in watched {
        let Some(Some(listing)) = listings.get(&clone) else {
            continue;
        };
        let mut listed = HashMap::<String, Vec<_>>::new();
        for (id, repo, number) in prs {
            let mut open = listing.open.iter();
            match open.find(|pr| pr["number"].as_u64() == Some(number)) {
                Some(pr) => listed.entry(id).or_default().push((repo, pr)),
                None if listing.unanswered.numbers.contains(&number) => {}
                None => {
                    due.insert(id);
                }
            }
        }
        for (id, prs) in listed {
            crate::pr_conflicts::on_list(d, &id, prs, began);
        }
    }
    futures_util::stream::iter(due)
        .for_each_concurrent(3, |id| async move {
            // One of them may have found GitHub's quota used up.
            if d.pr_reads.rests() {
                return;
            }
            crate::prs::forget_status(&id);
            if let Err(error) = crate::prs::watched_status(d, &id).await {
                tracing::warn!(%error, workspace = %id, "could not check for merged pull requests");
            }
        })
        .await;
    Ok(())
}

/// Records the states of a workspace's pull requests, read whole, and tells its chat and its
/// parent's chat of those merged since the previous read. `merged_at`: when each was merged.
pub fn on_read(
    daemon: &Arc<Daemon>,
    workspace: &str,
    prs: &[PrInfo],
    merged_at: &[Option<String>],
) {
    // Two reads of one workspace at once would otherwise both see the merge as new.
    static RECORD: Mutex<()> = Mutex::new(());
    let merged = {
        let _record = RECORD.lock().unwrap();
        let key = format!("{KEY}{workspace}");
        let before: Option<States> = match daemon.store.kv_get(&key) {
            Ok(before) => before.and_then(|b| serde_json::from_str(&b).ok()),
            Err(error) => {
                tracing::warn!(%error, workspace, "could not read the pull requests' last states");
                return;
            }
        };
        let of_another = |pr: &PrInfo| {
            let mut others = prs.iter().filter(|other| other.repo != pr.repo);
            others.any(|other| other.number == pr.number)
        };
        let merged: Vec<Merge> = prs
            .iter()
            .zip(merged_at)
            .filter(|(pr, _)| newly_merged(before.as_ref(), pr))
            .map(|(pr, at)| Merge {
                pr: pr.clone(),
                at: at.as_deref().and_then(moment),
                twin: of_another(pr),
            })
            .collect();
        // Before they are recorded as merged, and no longer new to a daemon that started again.
        let its = merged.iter().map(|merge| &merge.pr);
        if let Err(error) = crate::released_prs::follow(daemon, workspace, its) {
            tracing::warn!(%error, workspace, "could not follow merged pull requests until their release");
        }
        let now = states(prs);
        if before.as_ref() != Some(&now) {
            let value = serde_json::to_string(&now).expect("states serialize");
            if let Err(error) = daemon.store.kv_set(&key, &value) {
                tracing::warn!(%error, workspace, "could not record the pull requests' states");
                return;
            }
        }
        merged
    };
    if merged.is_empty() {
        return;
    }
    let daemon = daemon.clone();
    let workspace = workspace.to_string();
    tokio::spawn(async move { tell(&daemon, &workspace, merged).await });
}

fn key(pr: &PrInfo) -> Option<String> {
    Some(format!("{}#{}", pr.repo, pr.number?))
}

fn states(prs: &[PrInfo]) -> States {
    prs.iter()
        .filter_map(|pr| Some((key(pr)?, pr.state.clone()?)))
        .collect()
}

/// Whether a pull request is merged now and was read in another state before; never without a
/// previous read.
fn newly_merged(before: Option<&States>, pr: &PrInfo) -> bool {
    pr.state.as_deref() == Some("MERGED")
        && before
            .and_then(|before| before.get(&key(pr)?))
            .is_some_and(|state| state != "MERGED")
}

async fn tell(d: &Arc<Daemon>, workspace: &str, merged: Vec<Merge>) {
    let Ok(row) = d.workspaces.row(workspace) else {
        return;
    };
    let parent = row
        .parent_id
        .as_deref()
        .and_then(|parent| d.workspaces.row(parent).ok());
    for merge in merged {
        let pr = &merge.pr;
        let Some(number) = pr.number else { continue };
        let notice = MergedPr {
            workspace: row.id.clone(),
            repo: pr.repo.clone(),
            number,
            url: pr.url.clone(),
        };
        let mut its = Named {
            number,
            repo: merge.twin.then_some(&*pr.repo),
        };
        send(d, &row, own_text(&notice), &notice, (merge.at, &its)).await;
        if let Some(parent) = &parent {
            // Its own pull requests may have that number too.
            its.repo = Some(&pr.repo);
            let text = child_text(&row, &notice);
            send(d, parent, text, &notice, (merge.at, &its)).await;
        }
    }
}

async fn send(
    d: &Arc<Daemon>,
    workspace: &WorkspaceRow,
    text: String,
    notice: &MergedPr,
    (at, its): (Option<DateTime<Utc>>, &Named<'_>),
) {
    let made = |chat: &str| match at {
        Some(at) => did(d, chat, "merge", at, |tool, input| {
            its.merged_by(tool, input)
        }),
        None => Ok(false),
    };
    tell_chat(d, workspace, &text, Sender::MergedPr(notice.clone()), made).await;
}

/// Tells the coding chat last active of a workspace what happened to its pull requests, unless that
/// is its own agent's doing. Whether it has nothing left to be told: false when the message could
/// not even be left in the chat.
pub(crate) async fn tell_chat(
    d: &Arc<Daemon>,
    workspace: &WorkspaceRow,
    text: &str,
    from: Sender,
    is_its_own: impl FnOnce(&str) -> Result<bool>,
) -> bool {
    let chat = match recipient(d, workspace, is_its_own) {
        Ok(Some(chat)) => chat,
        Ok(None) => return true,
        Err(_) => return false,
    };
    let before = last_message(d, &chat.id);
    let sent = d
        .chats
        .send_from(&chat.id, text, &[], SendMode::Steer, from);
    let Err(error) = sent.await else {
        return true;
    };
    tracing::warn!(%error, chat = chat.id, "could not tell a chat what happened to its pull requests");
    is_kept(d, &chat.id, before, text)
}

pub(crate) fn recipient(
    d: &Daemon,
    workspace: &WorkspaceRow,
    is_its_own: impl FnOnce(&str) -> Result<bool>,
) -> Result<Option<ChatInfo>> {
    if workspace.state != WorkspaceState::Ready {
        return Ok(None);
    }
    let chats = match d.chats.list(&workspace.id, false) {
        Ok(chats) => chats,
        Err(error) => {
            tracing::warn!(%error, workspace = workspace.id, "could not list the chats to tell of a pull request");
            return Err(error);
        }
    };
    let Some(chat) = listeners(chats).into_iter().next() else {
        return Ok(None);
    };
    match is_its_own(&chat.id) {
        Ok(true) => return Ok(None),
        Ok(false) => {}
        Err(error) => {
            tracing::warn!(%error, chat = chat.id, "could not tell whether a chat's agent did it itself")
        }
    }
    Ok(Some(chat))
}

/// The last message of a chat, by its place in the log.
pub(crate) fn last_message(d: &Daemon, chat: &str) -> Option<i64> {
    let last = d.store.last_events_of_type(chat, "user_message", 1).ok()?;
    last.first()?.seq
}

/// Whether a message that failed to be sent was left in its chat all the same, after the one that
/// was the last `before`: an agent that could not start leaves it there, with the reason.
pub(crate) fn is_kept(d: &Daemon, chat: &str, before: Option<i64>, text: &str) -> bool {
    let last = d.store.last_events_of_type(chat, "user_message", 5);
    last.unwrap_or_default().into_iter().any(|message| {
        let said = matches!(
            &message.event,
            Event::Chat { event: ChatEvent::UserMessage { text: said, .. }, .. } if said == text
        );
        said && message.seq > before
    })
}

/// By how much the forge's clock and this machine's may differ.
const CLOCKS: TimeDelta = TimeDelta::seconds(2);

/// How long after its start a command may do what it is for (a merge, a release): with nothing to
/// wait for first, then with something, the checks. Later than the former, it failed at it and went on.
pub(crate) const AT_ONCE: TimeDelta = TimeDelta::minutes(1);
pub(crate) const LONGEST: TimeDelta = TimeDelta::hours(3);

/// Whether a command of a chat's agent surely did what happened at `at`: it was running then, and
/// does it `within` that long of its start, none when it is for something else. Its call holds
/// `word`. In doubt it did not, and the agent is told: one that waits for what nobody announces
/// waits forever.
pub(crate) fn did(
    d: &Daemon,
    chat: &str,
    word: &str,
    at: DateTime<Utc>,
    within: impl Fn(&str, &Value) -> Option<TimeDelta>,
) -> Result<bool> {
    let since = (at - LONGEST).to_rfc3339_opts(SecondsFormat::Millis, true);
    let calls = d
        .store
        .events_since_holding(chat, "tool_call", word, &since)?;
    for call in calls {
        let (began, after) = (moment(&call.ts), call.seq.unwrap_or(0));
        if let Some(began) = began
            && let Some(ChatEvent::ToolCall {
                tool_use_id,
                name,
                input,
                // A subagent's: the agent hears of it from its report.
                parent_tool_use_id: None,
            }) = of_chat(call)
            && let Some(within) = within(&name, &input)
            && (began - CLOCKS..=began + within).contains(&at)
            && ran_at(d, chat, &tool_use_id, after, at)?
        {
            return Ok(true);
        }
    }
    Ok(false)
}

/// Whether a tool call, or the task it left in the background, was running at `at` and did what it
/// was for: it ended well since, or runs still. One that waits for the user's word, or that a
/// restart cut, leaves a change of the chat's status after it and no result.
fn ran_at(d: &Daemon, chat: &str, call: &str, after: i64, at: DateTime<Utc>) -> Result<bool> {
    let last = |kind, id: &str| d.store.last_event_naming(chat, kind, id, after);
    let end = match last("task_started", call)?.and_then(of_chat) {
        Some(ChatEvent::TaskStarted {
            task_id,
            background: true,
            ..
        }) => match last("task_ended", &task_id)? {
            Some(end) => end,
            None => return Ok(true),
        },
        _ => match last("tool_result", call)? {
            Some(end) => end,
            None => return Ok(last("status_changed", "status_changed")?.is_none()),
        },
    };
    let since = moment(&end.ts).is_some_and(|end| end >= at - CLOCKS);
    let well = matches!(
        of_chat(end),
        Some(
            ChatEvent::ToolResult {
                is_error: false,
                ..
            } | ChatEvent::TaskEnded {
                status: TaskStatus::Completed,
                ..
            }
        )
    );
    Ok(since && well)
}

fn of_chat(envelope: EventEnvelope) -> Option<ChatEvent> {
    match envelope.event {
        Event::Chat { event, .. } => Some(event),
        _ => None,
    }
}

fn moment(at: &str) -> Option<DateTime<Utc>> {
    Some(DateTime::parse_from_rfc3339(at).ok()?.to_utc())
}

/// Whether a command waits for something, given what it does first.
pub(crate) fn waits(first: &str) -> bool {
    static WAITS: OnceLock<Regex> = OnceLock::new();
    let waits = || Regex::new(r"--watch\b|\b(?:sleep|wait|until|while|for)\b");
    let waits = WAITS.get_or_init(|| waits().expect("a valid pattern"));
    waits.is_match(first)
}

/// A pull request as a command names it.
struct Named<'a> {
    number: u64,
    /// The repo, when the number is not enough.
    repo: Option<&'a str>,
}

impl Named<'_> {
    /// How long after its start a tool call may merge it, None if it does not: by `gh` or `glab`, by
    /// the forge's API or tool, or by a script named after merging, which are given its number. Not
    /// once its checks pass (`--auto`): the forge does it later.
    fn merged_by(&self, tool: &str, input: &Value) -> Option<TimeDelta> {
        let pattern = |text: &str| Regex::new(text).expect("a valid pattern");
        static MERGE: OnceLock<Regex> = OnceLock::new();
        static VARIABLE: OnceLock<Regex> = OnceLock::new();
        let merge = MERGE.get_or_init(|| {
            pattern(
                r"(?i)(?:\b[pm]r merge\b|(\bmerge[\w-]*\.(?:sh|py|rb|m?[jt]s)\b))([^\n;|&]*)|/(?:pulls|merge_requests)/([^/\s]+)/merge\b",
            )
        });
        let variable = VARIABLE.get_or_init(|| pattern(r"\$\{?(\w+)"));
        let Some(command) = input["command"].as_str() else {
            let made =
                tool.ends_with("merge_pull_request") && self.is_number_in(&input.to_string());
            return made.then_some(AT_ONCE);
        };
        if !self.is_repo_in(command) {
            return None;
        }
        let names_one = |arg: &str| {
            let number = arg.trim_matches(['"', '\'', '#', '!']).parse::<u64>();
            number.is_ok() || arg.contains("/pull/") || arg.contains("/merge_requests/")
        };
        let reach = |merge: regex::Captures| {
            let given = merge.get(2).or(merge.get(3)).map_or("", |m| m.as_str());
            if given.contains("auto") {
                return None;
            }
            let before = &command[..merge.get(0)?.start()];
            let within = match merge.get(1).is_some() || waits(before) {
                true => LONGEST,
                false => AT_ONCE,
            };
            if given.split_whitespace().any(names_one) {
                return self.is_number_in(given).then_some(within);
            }
            let variable = variable.captures(given)?.get(1)?.as_str();
            let set = pattern(&format!(r#"\b{variable}=["']?(\d+)\b"#));
            if let Some(set) = set.captures_iter(before).last() {
                return (set[1] == self.number.to_string()).then_some(within);
            }
            // One of a loop's: its merge may have failed, and the next wait for its checks.
            self.is_number_in(command).then_some(AT_ONCE)
        };
        merge.captures_iter(command).filter_map(reach).max()
    }

    fn is_number_in(&self, text: &str) -> bool {
        let number = self.number.to_string();
        text.split(|c: char| !c.is_ascii_alphanumeric())
            .any(|word| word == number)
    }

    fn is_repo_in(&self, text: &str) -> bool {
        let part = |c: char| c.is_ascii_alphanumeric() || "-_.".contains(c);
        self.repo.is_none_or(|repo| {
            text.match_indices(repo).any(|(at, _)| {
                !text[..at].ends_with(part) && !text[at + repo.len()..].starts_with(part)
            })
        })
    }
}

/// The chats told what happens to their workspace's pull requests: its coding chats open in its
/// tabs, never a design chat nor a delegated one, the last active first. A merge is told to it.
pub fn listeners(mut chats: Vec<ChatInfo>) -> Vec<ChatInfo> {
    chats.retain(|chat| {
        chat.kind == ChatKind::Chat
            && chat.parent_chat.is_none()
            && !chat.closed
            && chat.status != ChatStatus::Closed
    });
    chats.sort_by(|a, b| b.last_activity_at.cmp(&a.last_activity_at));
    chats
}

pub fn named(repo: &str, number: u64, url: Option<&str>) -> String {
    match url {
        Some(url) => format!("{repo} #{number} ({url})"),
        None => format!("{repo} #{number}"),
    }
}

fn own_text(pr: &MergedPr) -> String {
    format!(
        "Chauffeur: pull request {} was merged. Go on with what was waiting for this merge, if anything.",
        named(&pr.repo, pr.number, pr.url.as_deref())
    )
}

fn child_text(child: &WorkspaceRow, pr: &MergedPr) -> String {
    let name = child.title.as_deref().unwrap_or(&child.slug);
    format!(
        "Chauffeur: pull request {} of the child workspace {name} ({}) was merged. Go on with what was waiting for this merge, if anything.",
        named(&pr.repo, pr.number, pr.url.as_deref()),
        child.id
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pr(repo: &str, number: u64, state: &str) -> PrInfo {
        PrInfo {
            repo: repo.into(),
            group: None,
            branch: "b".into(),
            base_branch: "main".into(),
            ahead: 0,
            dirty: false,
            number: Some(number),
            pr_base_branch: None,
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

    fn new(before: Option<&[PrInfo]>, prs: &[PrInfo]) -> Vec<u64> {
        let before = before.map(states);
        let new = prs.iter().filter(|pr| newly_merged(before.as_ref(), pr));
        new.filter_map(|pr| pr.number).collect()
    }

    #[test]
    fn a_pull_request_read_open_then_merged_is_told_once() {
        let open = [pr("api", 1, "OPEN"), pr("web", 2, "OPEN")];
        let merged = [pr("api", 1, "MERGED"), pr("web", 2, "OPEN")];
        assert_eq!(new(Some(&open), &merged), [1]);
        assert!(new(Some(&merged), &merged).is_empty());
    }

    #[test]
    fn a_workspace_first_read_with_its_pull_request_merged_tells_nothing() {
        assert!(new(None, &[pr("api", 1, "MERGED")]).is_empty());
        let other = [pr("api", 1, "OPEN")];
        let merged = [pr("api", 2, "MERGED")];
        assert!(
            new(Some(&other), &merged).is_empty(),
            "a pull request never read open before"
        );
    }

    #[test]
    fn a_command_that_merges_a_pull_request_is_known_from_one_that_does_not() {
        let alone = Named {
            number: 410,
            repo: None,
        };
        let bash = |its: &Named, command: &str| {
            its.merged_by("Bash", &serde_json::json!({ "command": command }))
                .is_some()
        };
        for merge in [
            "gh pr merge 410 --squash --match-head-commit \"$(git rev-parse HEAD)\" 2>&1 | tail -3",
            "cd api && gh pr merge https://github.com/acme/api/pull/410 --merge",
            "for n in 410 411; do gh pr merge \"$n\" --squash; done",
            "P=410; gh api -X PUT repos/acme/api/pulls/$P/merge -f merge_method=squash",
            "gh api -X PUT repos/acme/api/pulls/410/merge -f merge_method=squash",
            "glab mr merge 410 --yes",
            "bash scripts/green-then-merge.sh api 410 5713735f",
            "python3 /tmp/merge.py 410",
        ] {
            assert!(bash(&alone, merge), "{merge}");
        }
        for other in [
            "gh pr merge 41 --squash",
            "gh pr merge --squash",
            "gh pr merge 410 --auto --squash",
            "gh pr merge 410 --disable-auto",
            "gh pr merge 410 --auto && gh pr merge 411 --match-head-commit \"$sha\"",
            "P=410; gh pr merge $P --auto; P=411; gh pr checks $P --watch && gh pr merge $P",
            "gh pr view 410 --json state && gh pr merge 411 --squash",
            "gh pr view 410 --json state,mergeable,mergeStateStatus -q .mergeCommit.oid",
            "gh pr checks 410 --watch; git merge-tree --write-tree HEAD origin/main && echo merge ok",
            "git merge origin/main",
        ] {
            assert!(!bash(&alone, other), "{other}");
        }

        let tool = |name: &str, input: serde_json::Value| alone.merged_by(name, &input).is_some();
        let merge = "mcp__github__merge_pull_request";
        assert!(tool(merge, serde_json::json!({ "pull_number": 410 })));
        assert!(!tool(merge, serde_json::json!({ "pull_number": 41 })));
        let brief = serde_json::json!({ "prompt": "Never run `gh pr merge 410`." });
        assert!(!tool("Agent", brief), "words for a subagent");

        // One whose merge failed may go on for long.
        let within =
            |command: &str| alone.merged_by("Bash", &serde_json::json!({ "command": command }));
        for goes_on in [
            "gh pr merge 410 --squash || gh pr checks 411 --watch",
            "for n in 410 411; do gh pr checks $n --watch && gh pr merge $n; done",
        ] {
            assert_eq!(within(goes_on), Some(AT_ONCE), "{goes_on}");
        }
        for waits in [
            "gh pr checks 410 --watch && gh pr merge 410 --squash",
            "P=410; gh pr checks $P --watch && gh pr merge \"$P\" --squash",
            "until green; do sleep 30; done; gh pr merge 410 --squash",
            "./green-then-merge.sh 410",
        ] {
            assert_eq!(within(waits), Some(LONGEST), "{waits}");
        }

        // The number is not enough: another repo has one, or a parent is told.
        let api = Named {
            repo: Some("api"),
            ..alone
        };
        assert!(bash(&api, "gh pr merge 410 --repo acme/api --squash"));
        assert!(!bash(&api, "gh pr merge 410 --repo acme/api-client"));
        assert!(!bash(&api, "gh pr merge 410 --squash"));
    }

    #[test]
    fn the_chats_told_are_the_open_coding_chats_the_last_active_first() {
        let chat = |id: &str, at: &str| -> ChatInfo {
            serde_json::from_value(serde_json::json!({
                "id": id,
                "workspace_id": "w1",
                "agent": "claude",
                "model": null,
                "effort": null,
                "permission_mode": "auto",
                "title": null,
                "status": "idle",
                "agent_session_id": null,
                "created_at": "2026-12-01T10:00:00.000Z",
                "last_activity_at": at,
            }))
            .expect("a minimal chat")
        };
        let mut design = chat("design", "2026-12-06T10:00:00Z");
        design.kind = ChatKind::Design;
        let mut delegated = chat("delegated", "2026-12-06T10:00:00Z");
        delegated.parent_chat = Some("main".into());
        let mut closed = chat("closed", "2026-12-06T10:00:00Z");
        closed.closed = true;
        let chats = vec![
            chat("old", "2026-12-01T10:00:00Z"),
            chat("main", "2026-12-05T10:00:00Z"),
            design,
            delegated,
            closed,
        ];
        let told: Vec<String> = listeners(chats).into_iter().map(|chat| chat.id).collect();
        assert_eq!(told, ["main", "old"]);
    }
}
