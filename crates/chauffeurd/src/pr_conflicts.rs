//! An open PR that starts conflicting with its base (a merge landed there) is told to the chat that
//! owns it, which rebases and resolves on its own instead of waiting for the user to ask.
//!
//! Only a change from mergeable to conflicting is told, once: a PR first seen conflicting (after a
//! daemon start, or one opened so) is not, nor is one that stays conflicting after the agent tried.
//! PRs are read while a client looks at them (the sidebar's `pr.overview`, the header), so a
//! conflict that comes while no app is open is told at the next read. What was seen lives in
//! memory.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, OnceLock};

use chauffeur_protocol::client::PrInfo;
use chauffeur_protocol::model::{ChatInfo, ChatKind, ChatStatus, SendMode, WorkspaceState};

use crate::chats::Sender;
use crate::{Daemon, Result};

/// Whether each open PR was last seen conflicting, by workspace and URL.
fn seen() -> &'static Mutex<HashMap<String, bool>> {
    static SEEN: OnceLock<Mutex<HashMap<String, bool>>> = OnceLock::new();
    SEEN.get_or_init(Default::default)
}

/// Called with every complete read of a workspace's PRs: tells the PRs that started conflicting.
pub fn read(daemon: &Arc<Daemon>, workspace: &str, prs: &[PrInfo]) {
    let started: Vec<PrInfo> = {
        let mut seen = seen().lock().unwrap();
        started_conflicting(&mut seen, workspace, prs)
    };
    if started.is_empty() {
        return;
    }
    let daemon = daemon.clone();
    let workspace = workspace.to_string();
    tokio::spawn(async move {
        for pr in started {
            if let Err(error) = tell(&daemon, &workspace, &pr).await {
                tracing::warn!(%error, workspace, url = pr.url, "could not tell a chat its pull request conflicts");
            }
        }
    });
}

/// The open PRs of `prs` last seen mergeable and now conflicting; `seen` keeps what each was.
/// GitHub answers `UNKNOWN` while it computes, between the two: it changes nothing.
fn started_conflicting(
    seen: &mut HashMap<String, bool>,
    workspace: &str,
    prs: &[PrInfo],
) -> Vec<PrInfo> {
    let mut started = Vec::new();
    for pr in prs {
        let Some(url) = &pr.url else { continue };
        let key = format!("{workspace} {url}");
        if pr.state.as_deref() != Some("OPEN") {
            seen.remove(&key);
            continue;
        }
        let conflicting = match pr.mergeable.as_deref() {
            Some("MERGEABLE") => false,
            Some("CONFLICTING") => true,
            _ => continue,
        };
        if seen.insert(key, conflicting) == Some(false) && conflicting {
            started.push(pr.clone());
        }
    }
    started
}

async fn tell(daemon: &Arc<Daemon>, workspace: &str, pr: &PrInfo) -> Result<()> {
    let row = daemon.workspaces.row(workspace)?;
    if row.state != WorkspaceState::Ready
        || row.explore
        || crate::cloud_transfer_driver::moved_to(daemon, &row.id).is_some()
    {
        return Ok(());
    }
    let url = pr.url.as_deref().unwrap_or_default();
    let chats = daemon.store.chats_of(&row.id)?;
    let mentioning = daemon.store.chats_mentioning(&row.id, url)?;
    let Some(chat) = owner(&chats, &mentioning) else {
        return Ok(());
    };
    daemon
        .chats
        .send_from(&chat, &message(pr), &[], SendMode::Queue, Sender::User)
        .await?;
    Ok(())
}

/// The chat that owns the PR: of the workspace's coding chats (not a design chat, nor one
/// delegated, nor archived), the first to mention its URL (the one that opened it, usually), a
/// chat in the tabs before one the user closed; without any, the first chat in the tabs.
fn owner(chats: &[ChatInfo], mentioning: &[String]) -> Option<String> {
    let coding: Vec<&ChatInfo> = chats
        .iter()
        .filter(|chat| {
            chat.kind == ChatKind::Chat
                && chat.parent_chat.is_none()
                && chat.status != ChatStatus::Closed
        })
        .collect();
    let mentioned = |open: bool| {
        mentioning.iter().find(|id| {
            coding
                .iter()
                .any(|chat| chat.id == **id && (!open || !chat.closed))
        })
    };
    mentioned(true)
        .or_else(|| mentioned(false))
        .cloned()
        .or_else(|| {
            coding
                .iter()
                .find(|chat| !chat.closed)
                .map(|chat| chat.id.clone())
        })
}

fn message(pr: &PrInfo) -> String {
    let base = pr.pr_base_branch.as_deref().unwrap_or(&pr.base_branch);
    let url = pr.url.as_deref().unwrap_or_default();
    format!(
        "Chauffeur (automatic message, not from the user): the pull request {url} ({repo}, branch \
         `{branch}`) now conflicts with `{base}`, which changed since it was opened. Rebase the \
         branch onto the current `{base}` of its remote (`git fetch` then `git rebase`), resolve \
         the conflicts keeping both sides' intent, run the checks the repo asks for, and push with \
         `--force-with-lease`. Never merge `{base}` into the branch. If a conflict needs a \
         decision only the user can take, stop and say which.",
        repo = pr.repo,
        branch = pr.branch,
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pr(url: &str, state: &str, mergeable: Option<&str>) -> PrInfo {
        PrInfo {
            repo: "repo-a".into(),
            group: None,
            branch: "tester/fix".into(),
            base_branch: "main".into(),
            ahead: 1,
            dirty: false,
            number: Some(54),
            pr_base_branch: Some("main".into()),
            url: Some(url.into()),
            state: Some(state.into()),
            title: Some("Fix".into()),
            is_draft: false,
            checks: None,
            review_decision: None,
            mergeable: mergeable.map(String::from),
            merge_methods: Vec::new(),
            can_merge: None,
            merge_blocker: None,
        }
    }

    const URL: &str = "https://github.com/o/repo-a/pull/54";

    #[test]
    fn a_pr_is_told_once_when_it_goes_from_mergeable_to_conflicting() {
        let mut seen = HashMap::new();
        let read = |seen: &mut HashMap<String, bool>, mergeable| {
            started_conflicting(seen, "w", &[pr(URL, "OPEN", mergeable)]).len()
        };
        assert_eq!(read(&mut seen, Some("MERGEABLE")), 0);
        // GitHub computes again after a merge on the base.
        assert_eq!(read(&mut seen, Some("UNKNOWN")), 0);
        assert_eq!(read(&mut seen, None), 0);
        assert_eq!(read(&mut seen, Some("CONFLICTING")), 1);
        // Still conflicting: the agent is working on it, or could not.
        assert_eq!(read(&mut seen, Some("CONFLICTING")), 0);
        // Rebased, then another merge on the base conflicts again.
        assert_eq!(read(&mut seen, Some("MERGEABLE")), 0);
        assert_eq!(read(&mut seen, Some("CONFLICTING")), 1);
    }

    #[test]
    fn a_pr_first_seen_conflicting_or_no_longer_open_is_not_told() {
        let mut seen = HashMap::new();
        assert!(
            started_conflicting(&mut seen, "w", &[pr(URL, "OPEN", Some("CONFLICTING"))]).is_empty()
        );
        let mut seen = HashMap::new();
        started_conflicting(&mut seen, "w", &[pr(URL, "OPEN", Some("MERGEABLE"))]);
        assert!(
            started_conflicting(&mut seen, "w", &[pr(URL, "CLOSED", Some("CONFLICTING"))])
                .is_empty()
        );
        // Reopened conflicting: nothing was known of it since it closed.
        assert!(
            started_conflicting(&mut seen, "w", &[pr(URL, "OPEN", Some("CONFLICTING"))]).is_empty()
        );
        // Another workspace's read of the same PR does not count for this one.
        started_conflicting(&mut seen, "other", &[pr(URL, "OPEN", Some("MERGEABLE"))]);
        assert!(
            started_conflicting(&mut seen, "w", &[pr(URL, "OPEN", Some("CONFLICTING"))]).is_empty()
        );
    }

    fn chat(id: &str) -> ChatInfo {
        serde_json::from_value(serde_json::json!({
            "id": id,
            "workspace_id": "w",
            "agent": "claude",
            "model": null,
            "effort": null,
            "permission_mode": "auto",
            "title": null,
            "status": "idle",
            "agent_session_id": null,
            "created_at": "2026-12-01T00:00:00.000Z",
        }))
        .expect("a minimal chat")
    }

    #[test]
    fn the_owner_is_the_first_coding_chat_in_the_tabs_to_mention_the_pr() {
        let design = ChatInfo {
            kind: ChatKind::Design,
            ..chat("design")
        };
        let delegated = ChatInfo {
            parent_chat: Some("a".into()),
            ..chat("review")
        };
        let closed = ChatInfo {
            closed: true,
            ..chat("closed")
        };
        let chats = [chat("a"), chat("b"), design, delegated, closed];
        let ids = |ids: &[&str]| ids.iter().map(|id| id.to_string()).collect::<Vec<_>>();
        assert_eq!(
            owner(&chats, &ids(&["design", "review", "b", "a"])).as_deref(),
            Some("b")
        );
        assert_eq!(owner(&chats, &ids(&["closed", "b"])).as_deref(), Some("b"));
        assert_eq!(owner(&chats, &ids(&["closed"])).as_deref(), Some("closed"));
        assert_eq!(owner(&chats, &[]).as_deref(), Some("a"));
        assert_eq!(owner(&chats[2..4], &[]), None);
    }

    #[test]
    fn the_message_names_the_pr_and_its_base_and_forbids_a_merge() {
        let mut stacked = pr(URL, "OPEN", Some("CONFLICTING"));
        stacked.pr_base_branch = Some("tester/api".into());
        let text = message(&stacked);
        assert!(text.contains(URL));
        assert!(text.contains("conflicts with `tester/api`"));
        assert!(text.contains("--force-with-lease"));
        assert!(text.contains("Never merge"));
    }

    #[test]
    fn the_chats_mentioning_a_pr_come_in_the_order_they_first_did() {
        let store = crate::store::Store::open_in_memory().unwrap();
        store
            .with(|c| {
                c.execute_batch(&format!(
                    "INSERT INTO events(ts, workspace_id, chat_id, registry, payload) VALUES
                     ('t', 'w', 'b', 0, '{{\"text\":\"opened {URL}\"}}'),
                     ('t', 'w', 'a', 0, '{{\"text\":\"nothing\"}}'),
                     ('t', 'w', 'a', 0, '{{\"text\":\"see {URL}\"}}'),
                     ('t', 'w', 'b', 0, '{{\"text\":\"again {URL}\"}}'),
                     ('t', 'other', 'c', 0, '{{\"text\":\"{URL}\"}}')"
                ))
            })
            .unwrap();
        assert_eq!(store.chats_mentioning("w", URL).unwrap(), ["b", "a"]);
    }
}
