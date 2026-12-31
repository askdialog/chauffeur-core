//! Tells a workspace's agent, and its parent workspace's, that one of the workspace's pull
//! requests was merged, so that neither waits for the user to announce it. A merge is told once,
//! when a whole read finds merged a pull request the previous one found in another state: a
//! workspace first read with its pull request already merged tells nothing, nor is an agent told of
//! the merge it made (`knows`). Reads happen while the app shows the workspaces, so a merge made
//! while it was closed is told once it opens again.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::Instant;

use chauffeur_protocol::client::PrInfo;
use chauffeur_protocol::events::{ChatEvent, Event, EventEnvelope, MergedPr};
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
        let now = states(prs);
        if before.as_ref() != Some(&now) {
            let value = serde_json::to_string(&now).expect("states serialize");
            if let Err(error) = daemon.store.kv_set(&key, &value) {
                tracing::warn!(%error, workspace, "could not record the pull requests' states");
                return;
            }
        }
        prs.iter()
            .zip(merged_at)
            .filter(|(pr, _)| newly_merged(before.as_ref(), pr))
            .map(|(pr, at)| (pr.clone(), at.as_deref().and_then(moment)))
            .collect::<Vec<_>>()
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

async fn tell(d: &Arc<Daemon>, workspace: &str, merged: Vec<(PrInfo, Option<DateTime<Utc>>)>) {
    let Ok(row) = d.workspaces.row(workspace) else {
        return;
    };
    let parent = row
        .parent_id
        .as_deref()
        .and_then(|parent| d.workspaces.row(parent).ok());
    for (pr, at) in merged {
        let Some(number) = pr.number else { continue };
        let notice = MergedPr {
            workspace: row.id.clone(),
            repo: pr.repo.clone(),
            number,
            url: pr.url.clone(),
        };
        send(d, &row, own_text(&notice), &notice, at).await;
        if let Some(parent) = &parent {
            send(d, parent, child_text(&row, &notice), &notice, at).await;
        }
    }
}

async fn send(
    d: &Arc<Daemon>,
    workspace: &WorkspaceRow,
    text: String,
    notice: &MergedPr,
    at: Option<DateTime<Utc>>,
) {
    if workspace.state != WorkspaceState::Ready {
        return;
    }
    let chats = match d.chats.list(&workspace.id, false) {
        Ok(chats) => chats,
        Err(error) => {
            tracing::warn!(%error, workspace = workspace.id, "could not list the chats to tell of a merge");
            return;
        }
    };
    let Some(chat) = listeners(chats).into_iter().next() else {
        return;
    };
    match at.map(|at| knows(d, &chat.id, notice.number, at)) {
        Some(Ok(true)) => return,
        Some(Err(error)) => {
            tracing::warn!(%error, chat = chat.id, "could not tell whether a chat made a merge")
        }
        _ => {}
    }
    let from = Sender::MergedPr(notice.clone());
    if let Err(error) = d
        .chats
        .send_from(&chat.id, &text, &[], SendMode::Steer, from)
        .await
    {
        tracing::warn!(%error, chat = chat.id, "could not tell a chat that a pull request was merged");
    }
}

/// By how much the forge's clock and this machine's may differ.
const CLOCKS: TimeDelta = TimeDelta::seconds(5);

/// How long before it merged a pull request a command may have started: one that waits for the
/// checks first.
const LONGEST: TimeDelta = TimeDelta::hours(24);

/// Whether a chat's agent knows of the merge of the pull request `number`, made at `at`: a command
/// of its own was merging it then, or has said since that it is merged.
fn knows(d: &Daemon, chat: &str, number: u64, at: DateTime<Utc>) -> Result<bool> {
    let since = |kind, word, from: DateTime<Utc>| {
        let from = from.to_rfc3339_opts(SecondsFormat::Millis, true);
        d.store.events_since_holding(chat, kind, word, &from)
    };
    for result in since("tool_result", "merged", at - CLOCKS)? {
        if let Some(ChatEvent::ToolResult { output, .. }) = of_chat(result)
            && says_merged(&output, number)
        {
            return Ok(true);
        }
    }
    for call in since("tool_call", "merge", at - LONGEST)? {
        let began = moment(&call.ts).is_some_and(|began| began <= at + CLOCKS);
        let after = call.seq.unwrap_or(0);
        if began
            && let Some(ChatEvent::ToolCall {
                tool_use_id: id,
                name,
                input,
                ..
            }) = of_chat(call)
            && merges(&name, &input, number)
            && ended(d, chat, &id, after)?.is_none_or(|end| end >= at - CLOCKS)
        {
            return Ok(true);
        }
    }
    Ok(false)
}

/// When a tool call ended, with its turn if that was cut, or the task it left in the background; None
/// while it runs.
fn ended(d: &Daemon, chat: &str, call: &str, after: i64) -> Result<Option<DateTime<Utc>>> {
    let next = |kind, id: &str| d.store.next_event_naming(chat, kind, id, after);
    let end = match next("task_started", call)?.and_then(of_chat) {
        Some(ChatEvent::TaskStarted {
            task_id,
            background: true,
            ..
        }) => next("task_ended", &task_id)?,
        _ => match next("tool_result", call)? {
            None => next("turn_ended", "turn_ended")?,
            end => end,
        },
    };
    Ok(end.and_then(|end| moment(&end.ts)))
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

/// Whether a tool call merges the pull request `number`: by `gh` or `glab`, which merge the
/// branch's when given none, by the forge's API or tools, or by a script named after merging.
fn merges(name: &str, input: &Value, number: u64) -> bool {
    static MERGE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(
            r"(?i)\b[pm]r merge\b([^\n;|&]*)|/merge\b|merge_?pull_?request|pulls?_merge|merge[\w-]*\.(?:sh|py|rb|m?[jt]s)\b",
        )
        .expect("a valid pattern")
    });
    let text = match input["command"].as_str() {
        Some(command) => command.to_string(),
        None => format!("{name} {input}"),
    };
    let mut found = MERGE.captures_iter(&text).peekable();
    let one = |arg: &str| {
        arg.starts_with("http") || arg.trim_matches(['"', '\'', '#']).parse::<u64>().is_ok()
    };
    found.peek().is_some()
        && (names(&text, number)
            || found.any(|merge| {
                merge
                    .get(1)
                    .is_some_and(|args| !args.as_str().split_whitespace().any(one))
            }))
}

/// Whether a line of a command's output says that the pull request `number` is merged.
fn says_merged(output: &str, number: u64) -> bool {
    output.lines().any(|line| {
        names(line, number) && words(line).any(|word| word.eq_ignore_ascii_case("merged"))
    })
}

fn names(text: &str, number: u64) -> bool {
    let number = number.to_string();
    words(text).any(|word| word == number)
}

fn words(text: &str) -> impl Iterator<Item = &str> {
    text.split(|c: char| !c.is_ascii_alphanumeric())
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
    fn a_command_that_merges_a_pull_request_is_known_from_one_that_reads_it() {
        let bash = |command: &str| merges("Bash", &serde_json::json!({ "command": command }), 410);
        for merge in [
            "gh pr merge 410 --squash --match-head-commit \"$(git rev-parse HEAD)\" 2>&1 | tail -3",
            "cd api && gh pr merge https://github.com/acme/api/pull/410 --merge",
            // The branch's, or one of a loop.
            "gh pr merge --squash --delete-branch",
            "for n in 410 411; do gh pr merge \"$n\" --squash; done",
            "gh api -X PUT repos/acme/api/pulls/410/merge -f merge_method=squash",
            "glab mr merge 410 --yes",
            "bash scripts/green-then-merge.sh api 410 5713735f",
        ] {
            assert!(bash(merge), "{merge}");
        }
        for other in [
            "gh pr merge 41 --squash",
            "gh pr view 410 --json state,mergeable,mergeStateStatus -q .mergeCommit.oid",
            "gh pr checks 410 --watch; git merge-tree --write-tree HEAD origin/main && echo merge ok",
            "git merge origin/main",
        ] {
            assert!(!bash(other), "{other}");
        }
        let tool = "mcp__github__merge_pull_request";
        assert!(merges(
            tool,
            &serde_json::json!({ "pull_number": 410 }),
            410
        ));
        assert!(!merges(
            tool,
            &serde_json::json!({ "pull_number": 41 }),
            410
        ));

        for said in [
            "#410 MERGED 2fcb3e714",
            "✓ Squashed and merged pull request acme/api#410 (A change)",
            "checks passed\n{\"number\":410,\"state\":\"MERGED\"}",
        ] {
            assert!(says_merged(said, 410), "{said}");
        }
        for unsaid in [
            "#410 OPEN\n#41 MERGED",
            "{\"number\":410,\"mergedAt\":null}",
            "true 2fcb3e714 Pull Request successfully merged",
        ] {
            assert!(!says_merged(unsaid, 410), "{unsaid}");
        }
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
