//! Tells a workspace's agent, and its parent workspace's, that one of the workspace's pull
//! requests was merged, so that neither waits for the user to announce it. A merge is told once,
//! when a whole read finds merged a pull request the previous one found in another state: a
//! workspace first read with its pull request already merged tells nothing. Reads happen while the
//! app shows the workspaces, so a merge made while it was closed is told once it opens again.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::{Arc, Mutex};
use std::time::Instant;

use chauffeur_protocol::client::PrInfo;
use chauffeur_protocol::events::MergedPr;
use chauffeur_protocol::model::{ChatInfo, ChatKind, ChatStatus, SendMode, WorkspaceState};
use futures_util::StreamExt;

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
/// parent's chat of those merged since the previous read.
pub fn on_read(daemon: &Arc<Daemon>, workspace: &str, prs: &[PrInfo]) {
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
        newly_merged(before.as_ref(), prs)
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

/// The pull requests of `prs` merged now and read in another state before; none without a
/// previous read.
fn newly_merged(before: Option<&States>, prs: &[PrInfo]) -> Vec<PrInfo> {
    let Some(before) = before else {
        return Vec::new();
    };
    prs.iter()
        .filter(|pr| pr.state.as_deref() == Some("MERGED"))
        .filter(|pr| {
            key(pr)
                .and_then(|key| before.get(&key))
                .is_some_and(|state| state != "MERGED")
        })
        .cloned()
        .collect()
}

async fn tell(d: &Arc<Daemon>, workspace: &str, merged: Vec<PrInfo>) {
    let Ok(row) = d.workspaces.row(workspace) else {
        return;
    };
    let parent = row
        .parent_id
        .as_deref()
        .and_then(|parent| d.workspaces.row(parent).ok());
    for pr in merged {
        let Some(number) = pr.number else { continue };
        let notice = MergedPr {
            workspace: row.id.clone(),
            repo: pr.repo.clone(),
            number,
            url: pr.url.clone(),
        };
        send(d, &row, own_text(&notice), &notice).await;
        if let Some(parent) = &parent {
            send(d, parent, child_text(&row, &notice), &notice).await;
        }
    }
}

async fn send(d: &Arc<Daemon>, workspace: &WorkspaceRow, text: String, notice: &MergedPr) {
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
    let from = Sender::MergedPr(notice.clone());
    if let Err(error) = d
        .chats
        .send_from(&chat.id, &text, &[], SendMode::Steer, from)
        .await
    {
        tracing::warn!(%error, chat = chat.id, "could not tell a chat that a pull request was merged");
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

    fn numbers(prs: Vec<PrInfo>) -> Vec<u64> {
        prs.into_iter().filter_map(|pr| pr.number).collect()
    }

    #[test]
    fn a_pull_request_read_open_then_merged_is_told_once() {
        let open = [pr("api", 1, "OPEN"), pr("web", 2, "OPEN")];
        let merged = [pr("api", 1, "MERGED"), pr("web", 2, "OPEN")];
        assert_eq!(numbers(newly_merged(Some(&states(&open)), &merged)), [1]);
        assert!(newly_merged(Some(&states(&merged)), &merged).is_empty());
    }

    #[test]
    fn a_workspace_first_read_with_its_pull_request_merged_tells_nothing() {
        assert!(newly_merged(None, &[pr("api", 1, "MERGED")]).is_empty());
        let other = [pr("api", 1, "OPEN")];
        let merged = [pr("api", 2, "MERGED")];
        assert!(
            newly_merged(Some(&states(&other)), &merged).is_empty(),
            "a pull request never read open before"
        );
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
