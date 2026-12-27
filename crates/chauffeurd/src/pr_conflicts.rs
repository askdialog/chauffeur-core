//! Tells the chat that opened a pull request that it started conflicting with its base, so that its
//! agent brings it up to date without the user asking. A conflict is told once, when a read finds
//! conflicting a pull request an earlier one found without conflicts, and only while every agent of
//! the workspace rests: the one at work may be solving it already. The reads are those that look for
//! merges (`merged_prs`): a conflict that came while the app was closed is told once it opens again.

use std::collections::{BTreeSet, HashMap, HashSet};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock};
use std::time::Instant;

use chauffeur_protocol::client::PrInfo;
use chauffeur_protocol::events::ConflictingPr;
use chauffeur_protocol::model::{ChatInfo, SendMode, WorkspaceState};
use serde_json::Value;

use crate::chats::Sender;
use crate::merged_prs::{listeners, named};
use crate::{Daemon, Result};

/// Per workspace, its open pull requests last read without conflicts, and not told of since, as
/// `repo#number`.
const KEY: &str = "pr_conflicts.clear.";

/// What `on_list` reads of a repo's open pull requests, beside their number.
pub const LISTED: &str = "url,baseRefName,mergeable";

type Clear = BTreeSet<String>;

/// What a read says of a pull request.
#[derive(Clone, Copy, Debug, PartialEq)]
enum Reading {
    Clear,
    Conflicts,
    /// The forge computes it, after each change of the base.
    Unknown,
    Closed,
}

fn reading(state: Option<&str>, mergeable: Option<&str>) -> Reading {
    match (state, mergeable) {
        (Some("OPEN"), Some("MERGEABLE")) => Reading::Clear,
        (Some("OPEN"), Some("CONFLICTING")) => Reading::Conflicts,
        (Some("OPEN"), _) => Reading::Unknown,
        _ => Reading::Closed,
    }
}

/// What the daemon keeps while it runs. Its lock is held over each change of what is kept of a
/// workspace, so that two reads at once never overwrite each other's.
#[derive(Default)]
struct News {
    /// The workspaces a chat of which is being told.
    telling: HashSet<String>,
    /// When the last read that said something of each pull request began: one begun before, slower
    /// to end, is out of date.
    last: HashMap<String, Instant>,
}

fn news() -> MutexGuard<'static, News> {
    static NEWS: OnceLock<Mutex<News>> = OnceLock::new();
    NEWS.get_or_init(Default::default).lock().unwrap()
}

/// Takes in a workspace's pull requests, read whole since `began`.
pub fn on_read(d: &Arc<Daemon>, workspace: &str, prs: &[PrInfo], began: Instant) {
    let read = prs.iter().filter_map(|pr| {
        let base = pr.pr_base_branch.as_ref().unwrap_or(&pr.base_branch);
        let named = ConflictingPr {
            repo: pr.repo.clone(),
            number: pr.number?,
            url: pr.url.clone(),
            base: base.clone(),
        };
        Some((named, reading(pr.state.as_deref(), pr.mergeable.as_deref())))
    });
    take_in(d, workspace, read.collect(), began);
}

/// Takes in open pull requests of a workspace, each with its repo, as the repo's list, asked for at
/// `began`, gives them.
pub fn on_list(d: &Arc<Daemon>, workspace: &str, open: Vec<(String, &Value)>, began: Instant) {
    let read = open.into_iter().filter_map(|(repo, pr)| {
        let named = ConflictingPr {
            repo,
            number: pr["number"].as_u64()?,
            url: pr["url"].as_str().map(String::from),
            base: pr["baseRefName"].as_str()?.to_string(),
        };
        Some((named, reading(Some("OPEN"), pr["mergeable"].as_str())))
    });
    take_in(d, workspace, read.collect(), began);
}

fn take_in(d: &Arc<Daemon>, workspace: &str, read: Vec<(ConflictingPr, Reading)>, began: Instant) {
    let (chat, prs) = match due(d, workspace, read, began) {
        Ok(Some(due)) => due,
        Ok(None) => return,
        Err(error) => {
            tracing::warn!(%error, workspace, "could not look for the pull requests' new conflicts");
            return;
        }
    };
    let (d, workspace) = (d.clone(), workspace.to_string());
    tokio::spawn(async move {
        if let Err(error) = tell(&d, &workspace, &chat, prs).await {
            tracing::warn!(%error, workspace, "could not tell a chat of a pull request's conflicts");
        }
        news().telling.remove(&workspace);
    });
}

/// Records what a read found. Returns the chat to tell, when it is the time, and of what: these
/// conflicts count as told from here on, so that a restart does not tell them twice and a later read
/// that finds one solved is not undone.
fn due(
    d: &Daemon,
    workspace: &str,
    mut read: Vec<(ConflictingPr, Reading)>,
    began: Instant,
) -> Result<Option<(ChatInfo, Vec<ConflictingPr>)>> {
    let mut news = news();
    read.retain(|(pr, reading)| {
        let last = news.last.entry(format!("{workspace} {}", id(pr)));
        is_news(last.or_insert(began), *reading, began)
    });
    let mut clear = kept(d, workspace)?;
    let before = clear.clone();
    let started = started(&mut clear, read);
    let due = if started.is_empty() || news.telling.contains(workspace) {
        Ok(None)
    } else {
        first_told(d, workspace, started)
    };
    if let Ok(Some((_, prs))) = &due {
        clear.retain(|clear| prs.iter().all(|pr| id(pr) != *clear));
    }
    if clear != before {
        keep(d, workspace, &clear)?;
    }
    if let Ok(Some(_)) = &due {
        news.telling.insert(workspace.to_string());
    }
    due
}

/// Whether a read begun at `began` says something new, `last` being when the last news began; it is
/// moved on when it does.
fn is_news(last: &mut Instant, reading: Reading, began: Instant) -> bool {
    let news = began >= *last;
    if news && reading != Reading::Unknown {
        *last = began;
    }
    news
}

fn kept(d: &Daemon, workspace: &str) -> Result<Clear> {
    let kept = d.store.kv_get(&format!("{KEY}{workspace}"))?;
    Ok(kept
        .and_then(|kept| serde_json::from_str(&kept).ok())
        .unwrap_or_default())
}

fn keep(d: &Daemon, workspace: &str, clear: &Clear) -> Result<()> {
    let value = serde_json::to_string(clear).expect("a set of names serializes");
    d.store.kv_set(&format!("{KEY}{workspace}"), &value)
}

fn id(pr: &ConflictingPr) -> String {
    format!("{}#{}", pr.repo, pr.number)
}

/// The pull requests in conflict now that `clear` holds, until they are told; it is brought up to
/// date with the others.
fn started(clear: &mut Clear, read: Vec<(ConflictingPr, Reading)>) -> Vec<ConflictingPr> {
    let mut started = Vec::new();
    for (pr, reading) in read {
        match reading {
            Reading::Clear => {
                clear.insert(id(&pr));
            }
            Reading::Closed => {
                clear.remove(&id(&pr));
            }
            Reading::Conflicts if clear.contains(&id(&pr)) => started.push(pr),
            Reading::Conflicts | Reading::Unknown => {}
        }
    }
    started
}

/// The chats of a workspace that can be told, the last active first; none while one of its agents
/// is at work or waits for the user.
fn resting(d: &Daemon, workspace: &str) -> Result<Vec<ChatInfo>> {
    let row = d.workspaces.row(workspace)?;
    if row.state != WorkspaceState::Ready
        || row.explore
        || crate::cloud_transfer_driver::moved_to(d, &row.id).is_some()
    {
        return Ok(Vec::new());
    }
    let chats = d.chats.list(&row.id, true)?;
    for chat in &chats {
        if !d.chats.at_rest(chat)? {
            return Ok(Vec::new());
        }
    }
    Ok(listeners(chats))
}

/// The chat that opened the first of `prs`, with all those it opened. Those of another chat wait for
/// a next read that finds this one's agent at rest: one agent at a time.
fn first_told(
    d: &Daemon,
    workspace: &str,
    prs: Vec<ConflictingPr>,
) -> Result<Option<(ChatInfo, Vec<ConflictingPr>)>> {
    let chats = resting(d, workspace)?;
    let mut told: Option<(&ChatInfo, Vec<ConflictingPr>)> = None;
    for pr in prs {
        let named_by = match &pr.url {
            Some(url) => d.store.chats_naming(workspace, url)?,
            None => Vec::new(),
        };
        let owner = owner(&chats, &named_by);
        match (&mut told, owner) {
            (None, Some(owner)) => told = Some((owner, vec![pr])),
            (Some((chat, prs)), Some(owner)) if chat.id == owner.id => prs.push(pr),
            _ => {}
        }
    }
    Ok(told.map(|(chat, prs)| (chat.clone(), prs)))
}

async fn tell(
    d: &Arc<Daemon>,
    workspace: &str,
    chat: &ChatInfo,
    prs: Vec<ConflictingPr>,
) -> Result<()> {
    let last_message = || -> Result<Option<i64>> {
        let last = d.store.last_events_of_type(&chat.id, "user_message", 1)?;
        Ok(last.first().and_then(|message| message.seq))
    };
    let before = last_message()?;
    let text = message(&prs);
    let from = Sender::ConflictingPrs(prs.clone());
    let sent = d
        .chats
        .send_from(&chat.id, &text, &[], SendMode::Steer, from)
        .await;
    // An agent that could not start leaves the message in its chat, with the reason: said all the
    // same, or each read would add another. Without the message, the next read finds them again.
    if sent.is_err() && last_message()? == before {
        let _held = news();
        let mut clear = kept(d, workspace)?;
        clear.extend(prs.iter().map(id));
        keep(d, workspace, &clear)?;
    }
    sent.map(|_| ())
}

/// Of the chats that can be told, the first that named the pull request: it opened it. The last
/// active when none did (opened from a terminal, say), as for a merge.
fn owner<'a>(chats: &'a [ChatInfo], named_by: &[String]) -> Option<&'a ChatInfo> {
    named_by
        .iter()
        .find_map(|id| chats.iter().find(|chat| chat.id == *id))
        .or(chats.first())
}

/// What the agent is asked. The repo's own rules come first: some never rewrite a branch.
fn message(prs: &[ConflictingPr]) -> String {
    let named = |pr: &ConflictingPr| named(&pr.repo, pr.number, pr.url.as_deref());
    let (which, them) = match prs {
        [pr] => (
            format!(
                "pull request {} now conflicts with `{}`, which changed since. Bring its branch",
                named(pr),
                pr.base
            ),
            "the pull request",
        ),
        prs => {
            let list: String = prs
                .iter()
                .map(|pr| format!("- {}, with `{}`\n", named(pr), pr.base))
                .collect();
            (
                format!(
                    "these pull requests now conflict with their base, which changed since:\n{list}\nBring each branch"
                ),
                "any of them",
            )
        }
    };
    format!(
        "Chauffeur: {which} up to date the way its repo asks (CLAUDE.md, AGENTS.md). When it says nothing, rebase onto the current base of the remote and push with `--force-with-lease`; never merge the base in. Keep what both sides meant and run the repo's checks. Do not merge {them}, and ask the user when a conflict needs their choice."
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pr(repo: &str, number: u64) -> ConflictingPr {
        ConflictingPr {
            repo: repo.into(),
            number,
            url: Some(format!("https://example.com/{repo}/pull/{number}")),
            base: "main".into(),
        }
    }

    /// The numbers of the pull requests that started conflicting with this read.
    fn read(clear: &mut Clear, prs: &[(u64, Reading)]) -> Vec<u64> {
        let read = prs.iter().map(|(n, reading)| (pr("api", *n), *reading));
        let started = started(clear, read.collect());
        started.into_iter().map(|pr| pr.number).collect()
    }

    #[test]
    fn only_a_pull_request_read_without_conflicts_before_starts_conflicting() {
        let mut clear = Clear::new();
        let first = [(1, Reading::Conflicts), (2, Reading::Clear)];
        assert!(read(&mut clear, &first).is_empty(), "1 is first read so");
        // The base changed: the forge computes, then says.
        let computing = [(1, Reading::Unknown), (2, Reading::Unknown)];
        assert!(read(&mut clear, &computing).is_empty());
        let after = [(1, Reading::Conflicts), (2, Reading::Conflicts)];
        assert_eq!(read(&mut clear, &after), [2]);
        assert_eq!(read(&mut clear, &after), [2], "found again until told");

        clear.remove("api#2");
        assert!(read(&mut clear, &after).is_empty(), "told once");
        assert!(read(&mut clear, &[(2, Reading::Clear)]).is_empty());
        assert_eq!(read(&mut clear, &after), [2], "solved, then again");
        read(&mut clear, &[(2, Reading::Closed)]);
        assert!(clear.is_empty(), "a closed one is forgotten");
    }

    #[test]
    fn a_read_that_began_before_the_last_news_is_out_of_date() {
        let start = Instant::now();
        let at = |seconds| start + std::time::Duration::from_secs(seconds);
        let mut last = at(0);
        assert!(is_news(&mut last, Reading::Conflicts, at(5)));
        // Slower, it began before: what it says is from before the conflict.
        assert!(!is_news(&mut last, Reading::Clear, at(3)));
        // One that says nothing leaves the place to the next, whenever it began.
        assert!(is_news(&mut last, Reading::Unknown, at(9)));
        assert!(is_news(&mut last, Reading::Clear, at(7)));
        assert_eq!(last, at(7));
    }

    #[test]
    fn a_reading_says_nothing_of_a_conflict_the_forge_has_not_computed() {
        let open = |mergeable| reading(Some("OPEN"), mergeable);
        assert_eq!(open(Some("MERGEABLE")), Reading::Clear);
        assert_eq!(open(Some("CONFLICTING")), Reading::Conflicts);
        assert_eq!(open(Some("UNKNOWN")), Reading::Unknown);
        assert_eq!(open(None), Reading::Unknown);
        for state in [Some("MERGED"), Some("CLOSED"), None] {
            assert_eq!(reading(state, Some("CONFLICTING")), Reading::Closed);
        }
    }

    #[test]
    fn the_message_names_each_pull_request_with_its_base() {
        let one = message(&[pr("api", 1)]);
        assert!(
            one.starts_with(
                "Chauffeur: pull request api #1 (https://example.com/api/pull/1) now conflicts with `main`, which changed since. Bring its branch up to date"
            ),
            "{one}"
        );
        assert!(one.contains("Do not merge the pull request"), "{one}");
        let stacked = ConflictingPr {
            base: "feature".into(),
            ..pr("web", 2)
        };
        let two = message(&[pr("api", 1), stacked]);
        for said in [
            "\n- api #1 (https://example.com/api/pull/1), with `main`\n",
            "\n- web #2 (https://example.com/web/pull/2), with `feature`\n",
            "Do not merge any of them",
        ] {
            assert!(two.contains(said), "{said:?} in {two}");
        }
    }
}
