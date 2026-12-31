//! What was learned before the night's pass first ran on this machine, taken up once (docs/adr/
//! memory-in-the-agents-own-files.md, "What was learned before is taken up once"), for each repo
//! whose memory Chauffeur writes, a few model calls a night after the night's own.
//!
//! - The notes of the memories of the workspaces that held the repo before and that the night's
//!   pass never reads (nothing in them since it first ran), archived ones included: a note about
//!   this repo alone is added by the rules of the copy within minutes, without the model; a note
//!   naming none or several of its workspace's repos goes to the model, which decides as the
//!   night's pass does. Both through the night's checks and writes, on the folder's descriptor.
//! - The conversations of the 60 days before, of every agent, newest first, only their part from
//!   before the pass first ran (the night's pass reads what came after), each once.
//!
//! The model only adds, and everything it adds says it is not checked yet: what was true then may
//! no longer be, and nothing here reads the code to tell. Its operations go through the night's
//! checks and writes (`apply`). It stops for the night at `CALLS_A_NIGHT` calls, as soon as the
//! plan's usage is past what it leaves to the user, or at the first call that gets no answer; it
//! resumes where it stopped, and once a repo is done it is never taken up again. Only a call the
//! model answered counts what it read as read: one that got no answer leaves it to read again, up
//! to `TRIES` times, and what the pass's agent refuses to read waits for another (`readers`).

use std::collections::{BTreeMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;

use chauffeur_protocol::client::{AgentUsage, MemoryTakeUp};
use chauffeur_protocol::model::AccountStatus;
use chrono::{DateTime, Local, Utc};
use rusqlite::{OptionalExtension, params};

use super::apply::{self, Operation, Source};
use super::readers::{Asked, Calls, Item, Reading, Turn};
use super::{
    CONVERSATION_CHARS, Fresh, Holder, NOTE_CHARS, Part, SINCE, data, folder_ids, folders,
    memory_section, operations, over, shares_a_folder, source, what_goes, write,
};
use crate::memory_notes::{self, Repo};
use crate::store::{Store, now as stamp};
use crate::{Daemon, Error, Result};

/// How far back conversations are read, before the pass first ran.
const DAYS: i64 = 60;
/// Model calls a night at most, in all repos, on top of the night's pass: each reads up to
/// `CONVERSATION_CHARS` (about 75,000 tokens) of conversations.
pub(crate) const CALLS_A_NIGHT: u32 = 8;
/// A plan window used this far stops the take-up for the night: half of a window of hours, which
/// runs on into the user's morning; four fifths of a window of days, which the user's week needs.
const SHORT_WINDOW_PERCENT: f64 = 50.0;
const LONG_WINDOW_PERCENT: f64 = 80.0;
/// What the workspace notes may take of a call, so that a conversation as long as the daily
/// review's bounds (128,000 characters) always fits beside them.
const NOTES_CHARS: usize = 100_000;
/// Why the last night stopped early, and where the take-up stood after it.
const STOPPED: &str = "memory_take_up.stopped";
const PROGRESS: &str = "memory_take_up.progress";
/// Calls that got no answer a conversation or a note may be in before it is given up, read
/// without an answer: a night stops at its first such call, so these are as many nights, and
/// one that always fails cannot keep its repo open for ever.
pub(crate) const TRIES: u32 = 3;
/// Set once what calls with no answer marked read before `TRIES` existed was put back.
const REPAIRED: &str = "memory_take_up.repaired_no_answer";

/// A conversation with something from before the pass first ran not taken up yet for a repo.
struct Old {
    /// Where it stands now, as `over` reads it.
    fresh: Fresh,
    /// What is read of it: past its last event before the 60 days, up to its last one before the
    /// pass first ran.
    item: Item,
}

impl Store {
    /// The conversations of the workspaces holding `repo` with a message or a text from `from` to
    /// `since` not taken up yet for it, the newest first (by their last such message). The same
    /// conversations as the night's pass reads: no design chat, nothing of the reviews', routines'
    /// or daemon's own workspaces.
    fn take_up_conversations(&self, repo: &str, from: &str, since: &str) -> Result<Vec<Old>> {
        self.with(|c| {
            c.prepare(
                "SELECT e.chat_id, e.workspace_id, c.status, w.state,
                   (SELECT MAX(x.ts) FROM events x WHERE x.chat_id = e.chat_id),
                   (SELECT COALESCE(MAX(x.seq), 0) FROM events x WHERE x.chat_id = e.chat_id AND x.ts < ?2),
                   (SELECT COALESCE(MAX(x.seq), 0) FROM events x WHERE x.chat_id = e.chat_id AND x.ts < ?3)
                 FROM events e JOIN chats c ON c.id = e.chat_id JOIN workspaces w ON w.id = e.workspace_id
                 WHERE e.ts >= ?2 AND e.ts < ?3 AND e.registry = 0
                   AND json_extract(e.payload, '$.event.event.type') IN ('user_message', 'assistant_text')
                   AND c.kind = 'chat'
                   AND NOT EXISTS (SELECT 1 FROM memory_take_up_reads r WHERE r.repo = ?1 AND r.item = e.chat_id)
                   AND EXISTS (SELECT 1 FROM worktrees t WHERE t.workspace_id = w.id
                     AND t.repo = ?1 AND t.origin = 'workspace')
                   AND NOT EXISTS (SELECT 1 FROM daily_reviews r WHERE r.workspace_id = w.id)
                   AND NOT EXISTS (SELECT 1 FROM weekly_reviews r WHERE r.workspace_id = w.id)
                   AND NOT EXISTS (SELECT 1 FROM internal_workspaces r WHERE r.workspace_id = w.id)
                   AND NOT EXISTS (SELECT 1 FROM routines r WHERE r.workspace_id = w.id)
                 GROUP BY e.chat_id ORDER BY MAX(e.ts) DESC, e.chat_id",
            )?
            .query_map(params![repo, from, since], |r| {
                Ok(Old {
                    fresh: Fresh {
                        chat: r.get(0)?,
                        workspace: r.get(1)?,
                        last_seq: r.get(6)?,
                        status: r.get(2)?,
                        workspace_state: r.get(3)?,
                        last_activity: r.get::<_, Option<String>>(4)?.unwrap_or_default(),
                    },
                    item: Item {
                        id: r.get(0)?,
                        after: r.get(5)?,
                        seq: r.get(6)?,
                    },
                })
            })?
            .collect()
        })
    }

    /// The workspaces holding `repo` that were there before `since`, archived ones included, with
    /// the same exceptions as the conversations.
    fn take_up_workspaces(&self, repo: &str, since: &str) -> Result<Vec<String>> {
        self.with(|c| {
            c.prepare(
                "SELECT DISTINCT w.id FROM workspaces w JOIN worktrees t ON t.workspace_id = w.id
                 WHERE t.repo = ?1 AND t.origin = 'workspace' AND w.created_at < ?2
                   AND NOT EXISTS (SELECT 1 FROM daily_reviews r WHERE r.workspace_id = w.id)
                   AND NOT EXISTS (SELECT 1 FROM weekly_reviews r WHERE r.workspace_id = w.id)
                   AND NOT EXISTS (SELECT 1 FROM internal_workspaces r WHERE r.workspace_id = w.id)
                   AND NOT EXISTS (SELECT 1 FROM routines r WHERE r.workspace_id = w.id)
                 ORDER BY w.created_at, w.id",
            )?
            .query_map(params![repo, since], |r| r.get(0))?
            .collect()
        })
    }

    /// What was taken up for `repo` already: chat ids and `note:<path>`.
    pub(super) fn take_up_reads(&self, repo: &str) -> Result<HashSet<String>> {
        self.with(|c| {
            c.prepare("SELECT item FROM memory_take_up_reads WHERE repo = ?1")?
                .query_map([repo], |r| r.get(0))?
                .collect()
        })
    }

    fn set_take_up_read(&self, repo: &str, item: &str) -> Result<()> {
        self.with(|c| {
            c.execute(
                "INSERT OR IGNORE INTO memory_take_up_reads (repo, item, at) VALUES (?1, ?2, ?3)",
                params![repo, item, stamp()],
            )
        })?;
        Ok(())
    }

    /// Whether everything from before is taken up for `repo`.
    fn take_up_done(&self, repo: &str) -> Result<bool> {
        self.with(|c| {
            c.query_row(
                "SELECT 1 FROM memory_take_up WHERE repo = ?1",
                [repo],
                |r| r.get::<_, i64>(0),
            )
            .optional()
            .map(|row| row.is_some())
        })
    }

    /// Every folder a workspace or a clone has, or had: Claude Code keys each one's memory.
    fn known_folders(&self) -> Result<Vec<String>> {
        self.with(|c| {
            c.prepare(
                "SELECT path FROM workspaces UNION ALL SELECT DISTINCT clone_path FROM worktrees",
            )?
            .query_map([], |r| r.get(0))?
            .collect()
        })
    }

    /// Whether the workspace has a conversation the night's pass reads, with its notes: a message
    /// or a text since `since` in a chat (not a design chat).
    fn active_since(&self, workspace: &str, since: &str) -> Result<bool> {
        self.with(|c| {
            c.query_row(
                "SELECT EXISTS (SELECT 1 FROM events e JOIN chats c ON c.id = e.chat_id
                   WHERE e.workspace_id = ?1 AND e.ts >= ?2 AND e.registry = 0 AND c.kind = 'chat'
                     AND json_extract(e.payload, '$.event.event.type') IN ('user_message', 'assistant_text'))",
                params![workspace, since],
                |r| r.get(0),
            )
        })
    }

    fn set_take_up_done(&self, repo: &str) -> Result<()> {
        self.with(|c| {
            c.execute(
                "INSERT OR IGNORE INTO memory_take_up (repo, done_at) VALUES (?1, ?2)",
                params![repo, stamp()],
            )
        })?;
        Ok(())
    }

    /// The conversations taken up for `repo`: not those given up, which no model read.
    fn take_up_conversations_read(&self, repo: &str) -> Result<u32> {
        self.with(|c| {
            c.query_row(
                "SELECT COUNT(*) FROM memory_take_up_reads r WHERE r.repo = ?1 AND r.item NOT LIKE 'note:%'
                   AND NOT EXISTS (SELECT 1 FROM memory_take_up_tries t
                     WHERE t.repo = r.repo AND t.item = r.item AND t.tries >= ?2)",
                params![repo, TRIES],
                |r| r.get(0),
            )
        })
    }

    /// Gives `item` of `repo` up: recorded as read, though no model read it.
    fn give_up_take_up(&self, repo: &str, item: &str) -> Result<()> {
        self.with(|c| {
            c.execute(
                "INSERT INTO memory_take_up_tries (repo, item, tries, at) VALUES (?1, ?2, ?3, ?4)
                 ON CONFLICT (repo, item) DO UPDATE SET tries = MAX(tries, excluded.tries)",
                params![repo, item, TRIES, stamp()],
            )
        })?;
        self.set_take_up_read(repo, item)
    }

    /// One more call without an answer for `item` of `repo`: how many it has been in now.
    fn add_take_up_try(&self, repo: &str, item: &str) -> Result<u32> {
        self.with(|c| {
            c.query_row(
                "INSERT INTO memory_take_up_tries (repo, item, tries, at) VALUES (?1, ?2, 1, ?3)
                 ON CONFLICT (repo, item) DO UPDATE SET tries = tries + 1, at = ?3
                 RETURNING tries",
                params![repo, item, stamp()],
                |r| r.get(0),
            )
        })
    }

    /// Puts back what take-up calls that got no answer marked read before `TRIES` existed: the
    /// store kept no trace of which calls those were, only that a call the model answered with
    /// operations records `memory_take_up.last.<repo>`. So, for each repo without it, the
    /// conversations recorded read (none of them a model answered about: at worst one whose
    /// answer was not operations, read once more), and the repo is no longer done. Notes are left:
    /// those added without the model cannot be told from those a failed call held. The
    /// conversations and repos put back, once; nothing the second time.
    pub(crate) fn repair_take_up_without_answer(&self) -> Result<(u32, u32)> {
        self.with(|c| {
            let tx = c.unchecked_transaction()?;
            if tx
                .query_row("SELECT 1 FROM kv WHERE key = ?1", [REPAIRED], |_| Ok(()))
                .optional()?
                .is_some()
            {
                return Ok((0, 0));
            }
            let unanswered = "NOT EXISTS (SELECT 1 FROM kv WHERE kv.key = 'memory_take_up.last.' || r.repo)";
            let repos: Vec<String> = tx
                .prepare(&format!(
                    "SELECT DISTINCT r.repo FROM memory_take_up_reads r
                     WHERE r.item NOT LIKE 'note:%' AND {unanswered}"
                ))?
                .query_map([], |r| r.get(0))?
                .collect::<rusqlite::Result<_>>()?;
            let conversations = tx.execute(
                &format!(
                    "DELETE FROM memory_take_up_reads AS r WHERE r.item NOT LIKE 'note:%' AND {unanswered}"
                ),
                [],
            )?;
            let mut reopened = 0;
            for repo in &repos {
                reopened += tx.execute("DELETE FROM memory_take_up WHERE repo = ?1", [repo])?;
            }
            tx.execute(
                "INSERT INTO kv (key, value) VALUES (?1, ?2)",
                params![REPAIRED, stamp()],
            )?;
            tx.commit()?;
            Ok((conversations as u32, reopened as u32))
        })
    }
}

/// What one step over a repo did.
#[derive(Debug, PartialEq)]
enum Step {
    /// Everything from before is taken up: never again.
    Done,
    /// A model call was made.
    Called,
    /// Conversations with nothing to say were read, without a call.
    Read,
    /// Something is left that a call would read, but the night's calls are spent.
    Later,
    /// Only conversations not over yet are left, or nothing can be done tonight.
    Waiting,
    /// Only what the pass's agent refused to read is left, and no other can read it now: why.
    PutOff(String),
    /// The plan's usage is past what the take-up may spend: why.
    Stopped(String),
    /// A call was made and got no answer: why. What it was to read is read again later.
    NoAnswer(String),
}

/// A folder's path as Claude Code keys it, before shortening a long one, in lowercase: two paths
/// with the same share one memory folder, on a volume that ignores case (as a Mac's does).
fn claude_key(path: &str) -> String {
    path.chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() {
                c.to_ascii_lowercase()
            } else {
                '-'
            }
        })
        .collect()
}

/// The 60 days read, as the event log's timestamps: from, until (when the pass first ran).
fn window(since: &str) -> Result<(String, String)> {
    let until = DateTime::parse_from_rfc3339(since)
        .map_err(|error| Error::Internal(error.into()))?
        .with_timezone(&Utc);
    let from = until - chrono::Duration::days(DAYS);
    Ok((
        from.to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
        since.to_string(),
    ))
}

/// Takes up, after the night's pass at `now`, what was learned before it first ran: each repo in
/// turn, one call each, round after round, until `CALLS_A_NIGHT` calls are made, the plan is used
/// past what is left to the user, a call gets no answer, or nothing is left. No call at all when
/// the night's pass found its agent cannot answer (`no_answer`: why).
pub(crate) async fn night(
    d: &Arc<Daemon>,
    now: DateTime<Utc>,
    no_answer: Option<String>,
) -> Result<()> {
    night_within(d, now, CALLS_A_NIGHT, no_answer).await
}

/// The night's take-up, with at most `most` model calls, none when `stopped` says why.
async fn night_within(
    d: &Arc<Daemon>,
    now: DateTime<Utc>,
    most: u32,
    mut stopped: Option<String>,
) -> Result<()> {
    let Some(since) = d.store.kv_get(SINCE)? else {
        return Ok(());
    };
    let mut repos = Vec::new();
    for repo in d.store.memory_pass_repos()? {
        if d.settings.get().clone_claude_memory_writes_of(&repo) && !d.store.take_up_done(&repo)? {
            repos.push(repo);
        }
    }
    let mut calls = Calls::of_take_up(if stopped.is_some() { 0 } else { most });
    let mut put_off = None;
    // After a stop for the plan or a call with no answer, no more calls, but what needs none (old
    // notes about one repo, conversations with nothing to say, repos with nothing left) goes on.
    while !repos.is_empty() {
        let mut again = Vec::new();
        for repo in repos {
            if d.shutdown.is_cancelled() {
                return Ok(());
            }
            match step(d, &repo, &since, now, &mut calls).await {
                Ok(Step::Called | Step::Read) => again.push(repo),
                Ok(Step::Later) if stopped.is_none() => {
                    stopped = Some(format!("its {most} calls a night were made"));
                }
                Ok(Step::Done | Step::Later | Step::Waiting) => {}
                Ok(Step::PutOff(why)) => put_off = Some(why),
                Ok(Step::Stopped(why)) => {
                    tracing::info!(why, "the memory stopped taking up what was learned before");
                    stopped = Some(why);
                    calls.left = 0;
                }
                Ok(Step::NoAnswer(why)) => {
                    again.push(repo);
                    stopped = Some(why);
                    calls.left = 0;
                }
                Err(error) => {
                    tracing::warn!(%error, repo, "the memory did not take up what the repo learned before");
                }
            }
        }
        repos = again;
    }
    match &stopped.or(put_off) {
        Some(why) => d.store.kv_set(STOPPED, why)?,
        None => d.store.kv_delete(STOPPED)?,
    }
    let progress = measure(d, &since, now)?;
    d.store.kv_set(
        PROGRESS,
        &serde_json::to_string(&progress).map_err(|error| Error::Internal(error.into()))?,
    )?;
    Ok(())
}

/// Where the take-up stands at `now`, over the repos whose memory Chauffeur writes.
fn measure(d: &Daemon, since: &str, now: DateTime<Utc>) -> Result<MemoryTakeUp> {
    let (from, until) = window(since)?;
    let mut progress = MemoryTakeUp {
        repos: 0,
        repos_done: 0,
        conversations_read: 0,
        conversations_left: 0,
        calls_a_night: CALLS_A_NIGHT,
        as_of: now.to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
        stopped: d.store.kv_get(STOPPED)?,
    };
    for repo in d.store.memory_pass_repos()? {
        if !d.settings.get().clone_claude_memory_writes_of(&repo) {
            continue;
        }
        progress.repos += 1;
        progress.conversations_read += d.store.take_up_conversations_read(&repo)?;
        if d.store.take_up_done(&repo)? {
            progress.repos_done += 1;
        } else {
            progress.conversations_left +=
                d.store.take_up_conversations(&repo, &from, &until)?.len() as u32;
        }
    }
    Ok(progress)
}

/// Puts back, once, what take-up calls with no answer marked read before they were told apart
/// (`Store::repair_take_up_without_answer`), and says where the take-up stands now.
pub(crate) fn repair(d: &Daemon, now: DateTime<Utc>) -> Result<()> {
    let (conversations, repos) = d.store.repair_take_up_without_answer()?;
    if conversations == 0 && repos == 0 {
        return Ok(());
    }
    tracing::info!(
        conversations,
        repos,
        "the memory put back what take-up calls with no answer had marked read"
    );
    let (Some(since), Some(_)) = (d.store.kv_get(SINCE)?, d.store.kv_get(PROGRESS)?) else {
        return Ok(());
    };
    let progress = measure(d, &since, now)?;
    d.store.kv_set(
        PROGRESS,
        &serde_json::to_string(&progress).map_err(|error| Error::Internal(error.into()))?,
    )
}

/// Where the take-up stood after the last night it ran; none before it first ran, and on a cloud
/// worker, where it never runs.
pub(crate) fn progress(d: &Daemon) -> Result<Option<MemoryTakeUp>> {
    if d.paths.home.join("worker").exists() {
        return Ok(None);
    }
    Ok(d.store
        .kv_get(PROGRESS)?
        .and_then(|json| serde_json::from_str(&json).ok()))
}

/// Why the plan leaves no room for a call now, from `usage` of the take-up's agent, or of another
/// that would read what the pass's agent refuses: not known to be signed in, no plan limits to
/// pace it by (an API key is billed by use), limits that could not be read, or a window used past
/// what is left to the user. None when there is room.
pub(crate) fn plan_full(usage: Option<&AgentUsage>, now: DateTime<Utc>) -> Option<String> {
    let Some(usage) = usage else {
        return Some("the plan's limits could not be read".into());
    };
    let name = usage.agent.display_name();
    if usage.not_installed.is_some() {
        return Some(format!("{name} is not installed"));
    }
    if usage.account == AccountStatus::SignedOut {
        return Some(format!("{name} is signed out"));
    }
    // The last reading stays when a new one fails: what is used now is not known.
    if usage.error.is_some() {
        return Some(format!("{name}'s plan limits could not be read"));
    }
    if usage.account == AccountStatus::Unknown {
        return Some(format!("{name} is not known to be signed in"));
    }
    // A plan whose limits come back empty: Claude Code says so when it cannot reach them now.
    if usage.windows.is_empty() && usage.plan.is_some() {
        return Some(format!("{name}'s plan limits could not be read now"));
    }
    if usage.windows.is_empty() {
        return Some(format!("{name} has no plan limits to pace it by"));
    }
    // A window reset since it was read says nothing of now; one whose reset cannot be read counts.
    let current: Vec<_> = usage
        .windows
        .iter()
        .filter(|window| {
            window.resets_at.as_deref().is_none_or(|at| {
                DateTime::parse_from_rfc3339(at)
                    .ok()
                    .is_none_or(|at| at.with_timezone(&Utc) > now)
            })
        })
        .collect();
    if current.is_empty() {
        return Some(format!("{name}'s plan limits could not be read"));
    }
    current.into_iter().find_map(|window| {
        let short = match window.window_secs {
            Some(secs) => secs <= 24 * 3600,
            None => window.label.split(' ').next().unwrap_or("").ends_with('h'),
        };
        let most = if short {
            SHORT_WINDOW_PERCENT
        } else {
            LONG_WINDOW_PERCENT
        };
        (window.used_percent >= most).then(|| {
            format!(
                "{name} has used {:.0}% of its {} limit, past the {most:.0}% the memory may reach",
                window.used_percent, window.label
            )
        })
    })
}

/// One step over `repo`: the old workspaces' notes about it alone added (no model call), else what
/// is left read, the newest first, when the plan and `calls` allow it: by the pass's agent, then,
/// once nothing else is left, what that one refused by another.
async fn step(
    d: &Arc<Daemon>,
    repo: &str,
    since: &str,
    now: DateTime<Utc>,
    calls: &mut Calls,
) -> Result<Step> {
    let writes_on = |repo: &str| d.settings.get().clone_claude_memory_writes_of(repo);
    if !writes_on(repo) {
        return Ok(Step::Waiting);
    }
    let Some(clone) = d.store.memory_pass_clone(repo)? else {
        return Ok(Step::Waiting);
    };
    let (from, until) = window(since)?;
    let olds: Vec<Old> = d
        .store
        .take_up_conversations(repo, &from, &until)?
        .into_iter()
        .filter(|old| crate::relay::machine_of(d, &old.fresh.workspace).is_none())
        .collect();
    // The workspaces that held the repo before, and those of the conversations.
    let mut ids = d.store.take_up_workspaces(repo, since)?;
    for old in &olds {
        if !ids.contains(&old.fresh.workspace) {
            ids.push(old.fresh.workspace.clone());
        }
    }
    ids.retain(|id| crate::relay::machine_of(d, id).is_none());
    let mut rows = Vec::new();
    for id in &ids {
        let Some(row) = d.store.find_workspace(id)? else {
            continue;
        };
        let trees: Vec<_> = d
            .store
            .worktrees_of(&row.id)?
            .into_iter()
            .filter(|t| t.origin == chauffeur_protocol::model::WorktreeOrigin::Workspace)
            .collect();
        rows.push((row, trees));
    }
    let (other_clones, holding) = d.store.memory_pass_neighbours(repo)?;
    let mut dirs = vec![clone];
    dirs.extend(other_clones);
    let found = folders(d, dirs, false).await?;
    let Some(memory) = found[0].clone() else {
        return Err(Error::Unavailable(format!(
            "no memory folder for the clone of {repo}"
        )));
    };
    // A workspace's folder is gone once archived: its memory is the one recorded while it was
    // there, else the one Claude Code kept for its path.
    let named = folders(
        d,
        rows.iter().map(|(row, _)| row.path.clone()).collect(),
        true,
    )
    .await?;
    let mut holders: BTreeMap<String, Holder> = BTreeMap::new();
    // The workspaces whose notes the take-up reads, with the moment after which nothing of theirs
    // is: the night's pass reads the notes of a workspace with something new since it first ran.
    let mut owners: BTreeMap<String, Option<String>> = BTreeMap::new();
    // Each as Claude Code keyed it: its real path while it is there, through any link.
    let known: Vec<String> = d
        .store
        .known_folders()?
        .into_iter()
        .map(|path| {
            std::fs::canonicalize(&path)
                .map(|real| real.display().to_string())
                .unwrap_or(path)
        })
        .collect();
    for ((row, trees), named) in rows.iter().zip(named) {
        let as_repo = |t: &crate::store::WorktreeRow| Repo {
            name: t.repo.clone(),
            worktree: PathBuf::from(&t.path),
            memory: None,
        };
        let recorded = d.store.workspace_memory_folder(&row.id)?.map(PathBuf::from);
        // Whether the night's pass can find the workspace's notes: its folder is there to be
        // named, or its memory folder was recorded while it was.
        let findable = recorded.is_some() || Path::new(&row.path).is_dir();
        let memory = recorded.or(named);
        holders.insert(
            row.id.clone(),
            Holder {
                slug: row.slug.clone(),
                memory: memory.clone(),
                this: trees
                    .iter()
                    .find(|t| t.repo == repo)
                    .map(as_repo)
                    .unwrap_or(Repo {
                        name: repo.to_string(),
                        worktree: PathBuf::from(&row.path).join(repo),
                        memory: None,
                    }),
                others: trees
                    .iter()
                    .filter(|t| t.repo != repo)
                    .map(as_repo)
                    .collect(),
            },
        );
        // The take-up reads the notes of a workspace from before the pass first ran that the
        // night's pass does not: nothing new in it since, or its memory folder not findable. Only
        // from a folder keyed by the workspace's own path and by no other workspace's or clone's
        // real path (Claude Code makes every character but letters and digits a `-`): another's
        // may hold their notes.
        let alone = memory
            .as_deref()
            .and_then(Path::parent)
            .and_then(Path::file_name)
            .and_then(|key| key.to_str())
            .is_some_and(|key| {
                let key = key.to_ascii_lowercase();
                let own = std::fs::canonicalize(&row.path)
                    .map(|real| real.display().to_string())
                    .unwrap_or_else(|_| row.path.clone());
                // The one path keyed so is this workspace's own.
                claude_key(&own) == key
                    && known
                        .iter()
                        .filter(|other| claude_key(other) == key)
                        .count()
                        == 1
            });
        if alone
            && row.created_at.as_str() < since
            && (!findable || !d.store.active_since(&row.id, since)?)
        {
            owners.insert(row.id.clone(), row.archived_at.clone());
        }
    }
    // Nothing is written in a folder that is also a workspace's memory or another repo's.
    let identity = |path: &Path| path.canonicalize().unwrap_or_else(|_| path.to_path_buf());
    let mine = identity(&memory);
    let mut neighbours: Vec<PathBuf> = holders.values().filter_map(|h| h.memory.clone()).collect();
    for workspace in &holding {
        if let Some(folder) = d.store.workspace_memory_folder(workspace)? {
            neighbours.push(PathBuf::from(folder));
        }
    }
    neighbours.extend(found[1..].iter().flatten().cloned());
    let neighbour_ids = folder_ids(&neighbours);
    if neighbours.iter().any(|other| identity(other) == mine) {
        tracing::warn!(
            repo,
            "the repo's memory folder is also another repo's or a workspace's: nothing is taken up there"
        );
        return Ok(Step::Waiting);
    }
    let date = now.with_timezone(&Local).format("%Y-%m-%d").to_string();
    // The repo's memory as it is, through the folder opened now, which is the one written to.
    let (store, folder, name, ids) = (
        d.store.clone(),
        memory.clone(),
        repo.to_string(),
        neighbour_ids.clone(),
    );
    let (dir, surveyed) = tokio::task::spawn_blocking(move || {
        let _writing = memory_notes::WRITING.lock().unwrap();
        let dir = memory_notes::open_memory(&folder, false)?;
        if dir.as_ref().is_some_and(|dir| shares_a_folder(dir, &ids)) {
            anyhow::bail!("the folder opened is also another repo's or a workspace's memory");
        }
        let survey = apply::survey(dir.as_ref(), &folder, &name, &store)?;
        anyhow::Ok((dir, survey))
    })
    .await
    .map_err(|error| Error::Internal(error.into()))??;
    let reads = d.store.take_up_reads(repo)?;
    let refusals = d.store.memory_refusals(repo)?;
    let mut turn = Turn::own(d, &refusals, now)?;
    let notes_of = |refused: bool| {
        old_notes(&d.store, &holders, &owners, &reads, &|item| {
            turn.refused(item).is_some() == refused
        })
    };
    let (notes, mut waiting) = notes_of(false)?;
    let (mut mine_alone, notes): (Vec<OldNote>, Vec<OldNote>) =
        notes.into_iter().partition(|note| note.alone.is_some());
    // What `apply` takes in one go; the rest at the next step.
    mine_alone.truncate(apply::MAX_OPERATIONS);
    // A note about this repo alone is added as the copy within minutes would copy it: no model
    // decides, through the night's checks and writes, not checked yet.
    if !mine_alone.is_empty() {
        let operations: Vec<Operation> = mine_alone
            .iter()
            .filter_map(|note| {
                Some(Operation::Add {
                    source: note.source.id.clone(),
                    file: note.file.clone(),
                    note: note.alone.clone()?,
                })
            })
            .collect();
        let dir = dir
            .as_ref()
            .map(std::fs::File::try_clone)
            .transpose()
            .map_err(|error| Error::Internal(error.into()))?;
        let applied = write(
            d,
            repo,
            &memory,
            dir,
            neighbour_ids,
            operations,
            mine_alone.iter().map(|n| n.source.clone()).collect(),
            &date,
        )
        .await?;
        if applied.writes_off {
            return Ok(Step::Waiting);
        }
        if !applied.retry {
            for note in &mine_alone {
                d.store.set_take_up_read(repo, &note.item.id)?;
            }
        }
        for refused in &applied.refused {
            tracing::info!(
                repo,
                refused,
                "a note of an old workspace's memory was not added"
            );
        }
        return Ok(Step::Read);
    }
    let (refused, olds): (Vec<Old>, Vec<Old>) = olds
        .into_iter()
        .partition(|old| turn.refused(&old.item).is_some());
    let mut batch = gather(d, repo, &holders, notes, &olds, now)?;
    waiting |= batch.waiting;
    if batch.items.is_empty() && !batch.read {
        let (notes, unreadable) = notes_of(true)?;
        let (lost_notes, notes): (Vec<OldNote>, Vec<OldNote>) = notes
            .into_iter()
            .partition(|note| turn.given_up(&note.item).is_some());
        let (lost, refused): (Vec<Old>, Vec<Old>) = refused
            .into_iter()
            .partition(|old| turn.given_up(&old.item).is_some());
        let lost: Vec<Item> = (lost_notes.into_iter().map(|note| note.item))
            .chain(lost.into_iter().map(|old| old.item))
            .collect();
        if !lost.is_empty() {
            give_up(d, repo, &lost, "no other agent could read it in time")?;
        }
        let late = gather(d, repo, &holders, notes, &refused, now)?;
        waiting |= unreadable || late.waiting;
        if !late.items.is_empty() {
            if calls.left == 0 {
                return Ok(Step::Later);
            }
            turn = match turn.other(d, calls).await? {
                Ok(other) => other,
                Err(why) => return Ok(put_off(&turn, &why)),
            };
            batch = late;
        }
    }
    if batch.items.is_empty() {
        if batch.read {
            return Ok(Step::Read);
        }
        if waiting {
            return Ok(Step::Waiting);
        }
        d.store.set_take_up_done(repo)?;
        tracing::info!(
            repo,
            "the memory took up everything the repo learned before"
        );
        return Ok(Step::Done);
    }
    if calls.left == 0 {
        return Ok(Step::Later);
    }
    if turn.is_own() {
        let usage = d.usage.get(d, true).await;
        let own = usage.iter().find(|u| u.agent == turn.own.agent);
        if let Some(why) = plan_full(own, now) {
            return Ok(Step::Stopped(why));
        }
    }
    let Batch {
        notes,
        sources,
        items,
        ..
    } = batch;
    let request = request(
        repo,
        &date,
        &since[..10],
        &from[..10],
        &surveyed,
        &notes,
        &sources,
    );
    let reading = Reading {
        repo,
        items,
        request,
    };
    // The daemon stops, or the writes were turned off meanwhile: what was sent is sent again
    // next time, as the night's pass does; with no answer, the night's calls stop all the same.
    let asked = turn.ask(d, &reading, calls).await?;
    let items = reading.items;
    let answer = match asked {
        Asked::Interrupted => return Ok(Step::Called),
        Asked::NoAnswer(why) if !writes_on(repo) => return Ok(Step::NoAnswer(why)),
        Asked::NoAnswer(why) => return unanswered(d, repo, &items, why),
        // The pass's agent goes on with what else is left.
        Asked::PutOff(_) if turn.is_own() => return Ok(Step::Called),
        Asked::PutOff(why) => return Ok(put_off(&turn, &why)),
        Asked::Refused(why) => {
            give_up(d, repo, &items, &why)?;
            return Ok(Step::Called);
        }
        Asked::Answer(_) if !writes_on(repo) => return Ok(Step::Called),
        Asked::Answer(answer) => answer,
    };
    let (operations, instructions) = match operations(&answer) {
        Ok(read) => read,
        Err(error) => return given_up(d, repo, &items, &error.to_string()),
    };
    let mut refused = Vec::new();
    // Only adds: what the night's pass wrote is the night's to check.
    let operations: Vec<Operation> = operations
        .into_iter()
        .filter(|o| {
            let add = matches!(o, Operation::Add { .. });
            if !add {
                refused.push(format!(
                    "{} {:?}: the take-up only adds",
                    o.kind(),
                    o.shown()
                ));
            }
            add
        })
        .collect();
    let proposed: Vec<String> = operations
        .iter()
        .map(|o| format!("{} {:?}", o.kind(), o.shown()))
        .collect();
    let sources: Vec<Source> = sources
        .into_iter()
        .map(|(s, _, _)| s)
        .chain(notes.into_iter().map(|n| n.source))
        .collect();
    let mut applied = match write(
        d,
        repo,
        &memory,
        dir,
        neighbour_ids,
        operations,
        sources,
        &date,
    )
    .await
    {
        Ok(applied) => applied,
        Err(error) => return given_up(d, repo, &items, &error.to_string()),
    };
    if applied.writes_off {
        // Turned off meanwhile: what was read is read again once they are back on, as the
        // night's pass does.
        return Ok(Step::Called);
    }
    // An operation left for next time: what it rests on is read again then.
    if !applied.retry {
        for item in &items {
            d.store.set_take_up_read(repo, &item.id)?;
        }
    }
    applied.refused.extend(refused);
    for refused in &applied.refused {
        tracing::info!(
            repo,
            refused,
            "the take-up refused an operation on the repo's memory"
        );
    }
    tracing::info!(
        repo,
        added = applied.added.len(),
        read = items.len(),
        instructions,
        "the memory took up part of what the repo learned before"
    );
    d.store.kv_set(
        &format!("memory_take_up.last.{repo}"),
        &serde_json::json!({
            "at": now.to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
            "read": items.len(),
            "proposed": proposed,
            "instructions": instructions,
            "applied": applied,
        })
        .to_string(),
    )?;
    Ok(Step::Called)
}

/// What one call reads: old notes, and the conversations that fit beside them, the newest first.
struct Batch {
    notes: Vec<OldNote>,
    sources: Vec<(Source, String, bool)>,
    /// Each of these notes and conversations.
    items: Vec<Item>,
    /// Conversations with nothing to say were recorded as read.
    read: bool,
    /// Others are not over yet.
    waiting: bool,
}

fn gather(
    d: &Daemon,
    repo: &str,
    holders: &BTreeMap<String, Holder>,
    notes: Vec<OldNote>,
    olds: &[Old],
    now: DateTime<Utc>,
) -> Result<Batch> {
    let mut budget = CONVERSATION_CHARS - notes.iter().map(|n| n.size).sum::<usize>();
    let mut batch = Batch {
        items: notes.iter().map(|n| n.item.clone()).collect(),
        notes,
        sources: Vec::new(),
        read: false,
        waiting: false,
    };
    for old in olds {
        // Its end may undo what it says: read once it is over.
        if !over(&old.fresh, now) {
            batch.waiting = true;
            continue;
        }
        let Some(holder) = holders.get(&old.fresh.workspace) else {
            continue;
        };
        match source(
            &d.store,
            holder,
            &old.item,
            Part::Before,
            batch.sources.len(),
            &mut budget,
        )? {
            Some(Some(source)) => {
                batch.sources.push(source);
                batch.items.push(old.item.clone());
            }
            Some(None) => {
                d.store.set_take_up_read(repo, &old.item.id)?;
                batch.read = true;
            }
            // The newest first: an older one does not go before it.
            None => break,
        }
    }
    Ok(batch)
}

fn put_off(turn: &Turn<'_>, why: &str) -> Step {
    let agent = turn.own.agent.display_name();
    Step::PutOff(format!(
        "what {agent} refuses to read waits for another agent: {why}"
    ))
}

/// What no agent reads is recorded as read, but not counted so.
fn give_up(d: &Daemon, repo: &str, items: &[Item], why: &str) -> Result<()> {
    tracing::warn!(
        repo,
        why,
        items = items.len(),
        "the take-up gives up what no agent reads"
    );
    for item in items {
        d.store.give_up_take_up(repo, &item.id)?;
    }
    Ok(())
}

/// A call made that got no answer: nothing the model read, so nothing is recorded as read, and
/// what it held is read again on a later night; each is given up, recorded as read, once it has
/// been in `TRIES` such calls, so that one that always fails does not keep its repo open.
fn unanswered(d: &Daemon, repo: &str, items: &[Item], why: String) -> Result<Step> {
    let mut given_up = 0;
    for item in items {
        if d.store.add_take_up_try(repo, &item.id)? >= TRIES {
            d.store.set_take_up_read(repo, &item.id)?;
            given_up += 1;
        }
    }
    tracing::warn!(
        repo,
        why,
        read = items.len(),
        given_up,
        "a take-up call got no answer: what it held is read again another night, but what was in so many such calls is given up"
    );
    Ok(Step::NoAnswer(why))
}

/// A call the model answered whose answer could not be used (not operations, a write that
/// failed): what it read is recorded as read all the same, so that the plan is never spent twice
/// on it. What it would have added is lost.
fn given_up(d: &Daemon, repo: &str, items: &[Item], why: &str) -> Result<Step> {
    tracing::warn!(
        repo,
        why,
        read = items.len(),
        "a take-up call gave nothing: what it read is not read again"
    );
    for item in items {
        d.store.set_take_up_read(repo, &item.id)?;
    }
    Ok(Step::Called)
}

/// A note of an old workspace's memory, added as it is or given to the model, with the source it
/// is added from.
struct OldNote {
    source: Source,
    item: Item,
    text: String,
    file: String,
    saved: String,
    size: usize,
    /// The note itself when it is about this repo alone: added without the model.
    alone: Option<apply::NewNote>,
}

/// The notes of the memories of `owners` (the workspaces the night's pass never reads) the
/// take-up adds or gives to the model: facts (`project`, `reference`) not copied to any repo,
/// nothing like a credential in them, not saved after their workspace was archived (a folder
/// keyed from a path may hold another's), not read for this repo before, and that `takes` takes;
/// within `NOTES_CHARS`. One about this repo alone comes with its note; one about another repo alone is not taken.
/// Also whether a memory folder could not be read.
fn old_notes(
    store: &Store,
    holders: &BTreeMap<String, Holder>,
    owners: &BTreeMap<String, Option<String>>,
    reads: &HashSet<String>,
    takes: &dyn Fn(&Item) -> bool,
) -> Result<(Vec<OldNote>, bool)> {
    let copied = store.memory_note_sources()?;
    let mut notes: Vec<OldNote> = Vec::new();
    let mut seen = HashSet::new();
    let mut unreadable = false;
    let mut left = NOTES_CHARS;
    for (id, archived_at) in owners {
        let Some(holder) = holders.get(id) else {
            continue;
        };
        let Some(folder) = &holder.memory else {
            continue;
        };
        if !seen.insert(folder.clone()) {
            continue;
        }
        // Not through a link at the project's folder or its memory folder: it may lead anywhere.
        let linked = [Some(folder.as_path()), folder.parent()]
            .into_iter()
            .flatten()
            .any(|path| {
                std::fs::symlink_metadata(path).is_ok_and(|meta| !meta.file_type().is_dir())
            });
        if linked {
            continue;
        }
        let entries = match std::fs::read_dir(folder) {
            Ok(entries) => entries,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
            Err(_) => {
                // Not done while it cannot be read: it may be readable tomorrow.
                unreadable = true;
                continue;
            }
        };
        let archived = archived_at
            .as_deref()
            .and_then(|at| DateTime::parse_from_rfc3339(at).ok())
            .map(|at| std::time::SystemTime::from(at.with_timezone(&Utc)));
        let mut files: Vec<String> = Vec::new();
        for entry in entries {
            // A note missed now may be there tomorrow: the repo is not done meanwhile.
            let Ok((entry, kind)) = entry
                .and_then(|entry| Ok((entry.file_type()?, entry)))
                .map(|(kind, entry)| (entry, kind))
            else {
                unreadable = true;
                continue;
            };
            if !kind.is_file() {
                continue;
            }
            if let Ok(file) = entry.file_name().into_string()
                && !file.eq_ignore_ascii_case(memory_notes::INDEX)
                && memory_notes::plain_file_name(&file)
            {
                files.push(file);
            }
        }
        files.sort();
        let repos: Vec<Repo> = std::iter::once(holder.this.clone())
            .chain(holder.others.iter().cloned())
            .collect();
        for file in files {
            let path = folder.join(&file);
            let item = Item::note(&path);
            if copied.contains(&path.display().to_string())
                || reads.contains(&item.id)
                || !takes(&item)
            {
                continue;
            }
            let modified = match std::fs::symlink_metadata(&path).and_then(|meta| meta.modified()) {
                Ok(modified) => modified,
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
                Err(_) => {
                    unreadable = true;
                    continue;
                }
            };
            if archived.is_some_and(|archived| modified > archived) {
                continue;
            }
            let text = match memory_notes::read_regular(&path) {
                Ok(Some(text)) => text,
                Ok(None) => continue,
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
                // Maybe readable tomorrow: the repo is not done meanwhile.
                Err(_) => {
                    unreadable = true;
                    continue;
                }
            };
            let Some(note) = memory_notes::parse(&text) else {
                continue;
            };
            if note.by_chauffeur || !memory_notes::copyable(&note, &text, &file) {
                continue;
            }
            let alone = match memory_notes::repo_of(&text, &repos) {
                Some(about) if about.name == holder.this.name => Some(apply::NewNote {
                    name: note.name.clone(),
                    description: note.description.clone(),
                    kind: note.kind.clone(),
                    body: note.body.clone(),
                }),
                Some(_) => continue,
                None => None,
            };
            let text = crate::find_routines::cut(&text, NOTE_CHARS);
            let size = if alone.is_some() {
                0
            } else {
                text.chars().count()
            };
            if size > left {
                return Ok((notes, unreadable));
            }
            left -= size;
            notes.push(OldNote {
                source: Source {
                    id: format!("n{}", notes.len() + 1),
                    chat: String::new(),
                    workspace: holder.slug.clone(),
                    this: holder.this.clone(),
                    others: holder.others.clone(),
                    checked: false,
                },
                item,
                text,
                file,
                saved: DateTime::<Local>::from(modified)
                    .format("%Y-%m-%d")
                    .to_string(),
                size,
                alone,
            });
        }
    }
    Ok((notes, unreadable))
}

/// The user message of a take-up call: when the memory began, that the repo moved since, the
/// repo's memory, the old notes and conversations, and that only adds are answered.
fn request(
    repo: &str,
    date: &str,
    since: &str,
    from: &str,
    survey: &apply::Survey,
    notes: &[OldNote],
    sources: &[(Source, String, bool)],
) -> String {
    let mut out = format!(
        "The repository is {repo:?}. Today is {date}.\n\nChauffeur began keeping this memory on {since}. You read what was learned before: conversations from {from} to {since}, and notes agents saved then in the memories of their workspaces, most of them archived since. Each says its date. The repository has changed since then: what was true then may be false now, and nobody checks it against the code. Add only what you have good reason to think still holds today, such as a convention, a decision and why, how to build, test or release; leave out what a later change could have undone. What you add is marked as not checked yet.\n\nIts memory as it is now. Never name one of its notes in an operation, and never add what one already says.\n"
    );
    out.push_str(&memory_section(survey));
    if !notes.is_empty() {
        out.push_str("Notes agents saved in their workspaces' own memories before, not in the repo's: they may be about this repo, another one, or none.\n<workspace_notes>\n");
        for note in notes {
            out.push_str(&format!(
                "<note id={:?} workspace={:?} file={:?} saved={:?}>\n{}\n</note>\n",
                note.source.id,
                note.source.workspace,
                note.file,
                note.saved,
                data(&note.text)
            ));
        }
        out.push_str("</workspace_notes>\n\n");
    }
    if !sources.is_empty() {
        out.push_str("The conversations, the newest first, each with an id, its workspace, that workspace's repos and the day it ended.\n<conversations>\n");
        for (_, text, _) in sources {
            out.push_str(text);
        }
        out.push_str("</conversations>\n\n");
    }
    out.push_str(&what_goes(repo));
    out.push_str(&format!(r#"

Add what the conversations established, and the workspace notes that are lasting facts about this repo, when no note says it yet and it should still hold. When in doubt, add nothing: few, lasting, exact notes are worth more than many.

Each operation names, in "conversation", the id of the conversation or workspace note it rests on ("c1", "n1"). A note is in the developer's language as the conversations are, its text short and self-contained.
- {{"op": "add", "conversation": "c1", "file": "project_short_name.md", "name": "…", "description": "one line saying what it is about", "type": "project" or "reference", "body": "the fact"}}: the file name in lowercase letters, digits, "_" and "-", ending in ".md", a new one.
- {{"op": "instruction", "conversation": "c1", "text": "…"}}

Reply with JSON only, without a code fence: {{"operations": [ … ]}}, at most {} operations; {{"operations": []}} when nothing should be added."#, apply::MAX_OPERATIONS));
    out
}

#[cfg(test)]
mod tests {
    use super::super::tests::{Fixture, fixture, noon};
    use super::*;
    use chauffeur_protocol::model::AgentKind;
    use chauffeur_protocol::sidecar::UsageWindow;

    /// When the pass first ran in the fixture.
    fn since() -> DateTime<Utc> {
        noon() - chrono::Duration::days(2)
    }

    fn days_before(days: i64) -> DateTime<Utc> {
        since() - chrono::Duration::days(days)
    }

    impl Fixture {
        /// An archived workspace holding `web` from before the pass first ran, its folder gone.
        fn old_workspace(&self, id: &str) {
            self.workspace(id, "archived", "chat");
            self.d
                .store
                .with(|c| {
                    c.execute(
                        "UPDATE workspaces SET created_at = ?2 WHERE id = ?1",
                        params![id, "2026-01-01T00:00:00.000Z"],
                    )
                })
                .unwrap();
            std::fs::remove_dir_all(self.root.join("workspaces").join(id)).unwrap();
        }

        /// A second repo, api, in an old workspace.
        fn hold_api(&self, id: &str) {
            let path = self.root.join("workspaces").join(id).join("api");
            self.d
                .store
                .with(|c| {
                    c.execute(
                        "INSERT INTO worktrees(id,workspace_id,repo,clone_path,path,branch,base_branch,origin,created_at) VALUES (?1 || '-api',?1,'api',?2,?3,'b','main','workspace','old')",
                        params![
                            id,
                            self.root.join("clones/api").display().to_string(),
                            path.display().to_string()
                        ],
                    )
                })
                .unwrap();
        }

        fn requests(&self) -> Vec<String> {
            self.asks()
                .iter()
                .map(|ask| ask["request"].as_str().unwrap().to_string())
                .collect()
        }

        fn usage(&self, windows: serde_json::Value) {
            std::fs::write(
                self.root.join("usage.json"),
                serde_json::json!({"plan": "max", "windows": windows}).to_string(),
            )
            .unwrap();
        }

        fn writes(&self, on: bool) {
            self.d
                .settings
                .update(|doc| {
                    doc["repos"]["web"]["clone_claude_memory_writes"] = toml_edit::value(on);
                })
                .unwrap();
        }

        fn done(&self) -> bool {
            self.d.store.take_up_done("web").unwrap()
        }

        /// The memory folder Claude Code kept for a workspace's folder, gone now.
        pub(in super::super) fn workspace_memory(&self, id: &str) -> PathBuf {
            let path = self.root.join("workspaces").join(id).display().to_string();
            let key: String = path
                .chars()
                .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
                .collect();
            self.root.join("claude/projects").join(key).join("memory")
        }
    }

    fn add(conversation: &str, file: &str, body: &str) -> serde_json::Value {
        serde_json::json!({"op": "add", "conversation": conversation, "file": file, "name": file.trim_end_matches(".md"), "description": format!("about {file}"), "type": "project", "body": body})
    }

    #[tokio::test]
    async fn old_conversations_are_read_newest_first_and_what_they_add_is_not_checked() {
        let f = fixture("");
        f.old_workspace("older");
        f.old_workspace("newer");
        f.say(
            "older",
            "user_message",
            "Releases were tagged by hand.",
            days_before(20),
        );
        f.say(
            "newer",
            "user_message",
            "Releases are tagged by CI now.",
            days_before(3),
        );
        f.answer(serde_json::json!([add(
            "c1",
            "project_release.md",
            "Releases are tagged by CI."
        )]));
        night(&f.d, noon(), None).await.unwrap();
        let requests = f.requests();
        assert_eq!(requests.len(), 1);
        let (newer, older) = (
            requests[0].find("tagged by CI now").unwrap(),
            requests[0].find("tagged by hand").unwrap(),
        );
        assert!(newer < older, "the newest conversation comes first");
        assert!(requests[0].contains(&format!(
            "date={:?}",
            days_before(3).format("%Y-%m-%d").to_string()
        )));
        assert!(requests[0].contains("may be false now"));
        let note = std::fs::read_to_string(f.memory().join("project_release.md")).unwrap();
        assert!(note.contains("\n  written_by: Chauffeur\n"));
        assert!(note.contains("\n  checked: false\n"));
        assert!(note.contains("\n  workspace: \"newer\"\n"));
        let index = std::fs::read_to_string(f.memory().join("MEMORY.md")).unwrap();
        assert!(index.ends_with("(not checked yet)\n"), "{index}");
    }

    #[tokio::test]
    async fn it_only_adds_even_where_the_nights_pass_could_change_a_note() {
        let f = fixture("");
        // A note of Chauffeur's the night's pass wrote, its own to change.
        f.workspace("recent", "archived", "chat");
        f.say("recent", "user_message", "CI runs on push.", noon());
        f.answer(serde_json::json!([add(
            "c1",
            "project_ci.md",
            "CI runs on every push."
        )]));
        super::super::tests::pass(&f.d, "web", noon())
            .await
            .unwrap()
            .went();
        let (note, index) = (
            std::fs::read_to_string(f.memory().join("project_ci.md")).unwrap(),
            std::fs::read_to_string(f.memory().join("MEMORY.md")).unwrap(),
        );
        f.old_workspace("old");
        f.say("old", "user_message", "A fact about web.", days_before(1));
        f.old_workspace("older");
        f.say("older", "user_message", "Another fact.", days_before(2));
        f.answer(serde_json::json!([
            {"op": "remove", "conversation": "c1", "note": "project_ci.md"},
            {"op": "correct", "conversation": "c2", "note": "project_ci.md", "name": "ci", "description": "d", "type": "project", "body": "CI runs nightly."},
            {"op": "confirm", "conversation": "c1", "note": "project_ci.md"},
        ]));
        night(&f.d, noon(), None).await.unwrap();
        assert_eq!(f.asks().len(), 2);
        assert_eq!(
            std::fs::read_to_string(f.memory().join("project_ci.md")).unwrap(),
            note
        );
        assert_eq!(
            std::fs::read_to_string(f.memory().join("MEMORY.md")).unwrap(),
            index
        );
    }

    #[tokio::test]
    async fn each_conversation_is_read_once_and_a_repo_done_is_never_taken_up_again() {
        let f = fixture("");
        f.old_workspace("old");
        f.say("old", "user_message", "A fact about web.", days_before(1));
        night(&f.d, noon(), None).await.unwrap();
        // Nothing left after one call: done the same night, without another.
        assert_eq!(f.asks().len(), 1);
        assert!(f.done());
        night(&f.d, noon() + chrono::Duration::days(1), None)
            .await
            .unwrap();
        assert_eq!(f.asks().len(), 1);
        // Done once and for all: something old turning up later is not read.
        f.old_workspace("late");
        f.say("late", "user_message", "Another old fact.", days_before(2));
        night(&f.d, noon() + chrono::Duration::days(2), None)
            .await
            .unwrap();
        assert_eq!(f.asks().len(), 1);
    }

    #[tokio::test]
    async fn it_reads_sixty_days_back_and_never_what_the_nights_pass_reads() {
        let f = fixture("");
        f.old_workspace("old");
        f.say(
            "old",
            "user_message",
            "From more than sixty days ago.",
            days_before(61),
        );
        f.say(
            "old",
            "user_message",
            "From fifty days ago.",
            days_before(50),
        );
        f.say(
            "old",
            "user_message",
            "Said after the pass first ran.",
            noon() - chrono::Duration::hours(5),
        );
        night(&f.d, noon(), None).await.unwrap();
        super::super::tests::pass(&f.d, "web", noon())
            .await
            .unwrap();
        let requests = f.requests();
        assert_eq!(requests.len(), 2);
        let (take_up, pass) = (&requests[0], &requests[1]);
        assert!(take_up.contains("From fifty days ago."));
        assert!(!take_up.contains("From more than sixty days ago."));
        assert!(!take_up.contains("Said after the pass first ran."));
        assert!(pass.contains("Said after the pass first ran."));
        assert!(!pass.contains("From fifty days ago."));
    }

    #[tokio::test]
    async fn a_night_makes_so_many_calls_and_the_next_resumes_where_it_stopped_after_a_restart() {
        let f = fixture("");
        // Three long conversations: two fit in one call.
        for (index, id) in ["first", "second", "third"].iter().enumerate() {
            f.old_workspace(id);
            f.say(
                id,
                "user_message",
                &format!("{id}: {}", "word ".repeat(24_000)),
                days_before(index as i64 + 1),
            );
        }
        night_within(&f.d, noon(), 1, None).await.unwrap();
        assert_eq!(f.asks().len(), 1);
        let first = &f.requests()[0];
        assert!(first.contains("first: ") && first.contains("second: "));
        assert!(!first.contains("third: "));
        let progress = progress(&f.d).unwrap().unwrap();
        assert_eq!(
            (progress.conversations_read, progress.conversations_left),
            (2, 1)
        );
        assert_eq!(
            progress.stopped.as_deref(),
            Some("its 1 calls a night were made")
        );
        // The daemon restarts: what was read is in its store.
        let paths = f.d.paths.clone();
        let reopened = Daemon::open(paths).unwrap();
        reopened
            .chats
            .sidecar
            .use_binary(f.root.join("fake-sidecar.py"));
        night_within(&reopened, noon() + chrono::Duration::days(1), 1, None)
            .await
            .unwrap();
        let requests = f.requests();
        assert_eq!(requests.len(), 2);
        assert!(requests[1].contains("third: "));
        assert!(!requests[1].contains("first: ") && !requests[1].contains("second: "));
    }

    #[tokio::test]
    async fn it_stops_when_the_plan_is_nearly_used_and_says_why() {
        let f = fixture("");
        f.old_workspace("old");
        f.say("old", "user_message", "A fact about web.", days_before(1));
        f.usage(serde_json::json!([{"label": "5h", "used_percent": 55, "resets_at": null, "window_secs": 18000}]));
        night(&f.d, noon(), None).await.unwrap();
        assert!(f.asks().is_empty());
        let stopped = progress(&f.d).unwrap().unwrap().stopped.unwrap();
        assert!(stopped.contains("55% of its 5h limit"), "{stopped}");
        f.usage(serde_json::json!([{"label": "5h", "used_percent": 10, "resets_at": null, "window_secs": 18000}, {"label": "7d", "used_percent": 70, "resets_at": null, "window_secs": 604800}]));
        night(&f.d, noon() + chrono::Duration::days(1), None)
            .await
            .unwrap();
        assert_eq!(f.asks().len(), 1);
        assert_eq!(progress(&f.d).unwrap().unwrap().stopped, None);
    }

    #[test]
    fn the_plan_leaves_room_below_half_of_a_window_of_hours_and_four_fifths_of_one_of_days() {
        let window =
            |label: &str, used: f64, secs: Option<u32>, resets: Option<&str>| UsageWindow {
                label: label.into(),
                used_percent: used,
                resets_at: resets.map(str::to_string),
                window_secs: secs,
            };
        let usage = |windows: Vec<UsageWindow>| AgentUsage {
            agent: AgentKind::Claude,
            plan: Some("max".into()),
            windows,
            error: None,
            read_at: None,
            failed_at: None,
            extra_usage: None,
            reset_credits: None,
            account: AccountStatus::SignedIn,
            account_error: None,
            expired: false,
            not_installed: None,
            used: true,
        };
        let now = noon();
        let room = |windows| plan_full(Some(&usage(windows)), now);
        assert_eq!(room(vec![window("5h", 49.0, Some(18_000), None)]), None);
        assert!(room(vec![window("5h", 50.0, Some(18_000), None)]).is_some());
        assert_eq!(room(vec![window("7d", 79.0, Some(604_800), None)]), None);
        assert!(room(vec![window("7d Opus", 80.0, None, None)]).is_some());
        assert!(room(vec![window("5h", 60.0, None, None)]).is_some());
        // A window reset already counts for nothing, but some window must say what is used now.
        let past = (now - chrono::Duration::minutes(1)).to_rfc3339();
        assert_eq!(
            room(vec![
                window("5h", 99.0, Some(18_000), Some(&past)),
                window("7d", 10.0, Some(604_800), None)
            ]),
            None
        );
        assert!(room(vec![window("5h", 99.0, Some(18_000), Some(&past))]).is_some());
        // A reset that cannot be read counts.
        assert!(room(vec![window("5h", 60.0, Some(18_000), Some("soon"))]).is_some());
        // A reading kept after a failed one says nothing of now.
        let mut stale = usage(vec![window("5h", 10.0, Some(18_000), None)]);
        stale.error = Some("no answer after 30 s".into());
        assert!(
            plan_full(Some(&stale), now)
                .unwrap()
                .contains("could not be read")
        );
        // Nothing to pace it by: no call. A plan whose limits came back empty could not be read.
        assert!(room(Vec::new()).unwrap().contains("could not be read now"));
        let mut key = usage(Vec::new());
        key.plan = None;
        assert!(
            plan_full(Some(&key), now)
                .unwrap()
                .contains("no plan limits")
        );
        assert!(plan_full(None, now).is_some());
        let mut out = usage(vec![window("5h", 0.0, None, None)]);
        out.account = AccountStatus::SignedOut;
        assert!(plan_full(Some(&out), now).unwrap().contains("signed out"));
    }

    #[tokio::test]
    async fn a_repo_whose_writes_are_off_is_skipped_and_taken_up_once_they_are_on() {
        let f = fixture("[repos.web]\nclone_claude_memory_writes = false\n");
        f.old_workspace("old");
        f.say("old", "user_message", "A fact about web.", days_before(1));
        night(&f.d, noon(), None).await.unwrap();
        assert!(f.asks().is_empty());
        assert!(!f.done());
        assert_eq!(progress(&f.d).unwrap().unwrap().repos, 0);
        f.writes(true);
        night(&f.d, noon() + chrono::Duration::days(1), None)
            .await
            .unwrap();
        assert_eq!(f.asks().len(), 1);
        assert!(f.requests()[0].contains("A fact about web."));
    }

    #[tokio::test]
    async fn a_conversation_not_over_waits_and_keeps_the_repo_open() {
        let f = fixture("");
        f.workspace("live", "ready", "chat");
        f.d.store
            .with(|c| {
                c.execute(
                    "UPDATE workspaces SET created_at = '2026-01-01T00:00:00.000Z' WHERE id = 'live'",
                    [],
                )
            })
            .unwrap();
        f.say("live", "user_message", "Said long ago.", days_before(1));
        // Taken up again an hour ago: not over.
        f.say(
            "live",
            "user_message",
            "Still at it.",
            noon() - chrono::Duration::hours(1),
        );
        night(&f.d, noon(), None).await.unwrap();
        assert!(f.asks().is_empty());
        assert!(!f.done());
        night(&f.d, noon() + chrono::Duration::hours(4), None)
            .await
            .unwrap();
        let requests = f.requests();
        assert_eq!(requests.len(), 1);
        assert!(requests[0].contains("Said long ago."));
        assert!(!requests[0].contains("Still at it."));
    }

    #[tokio::test]
    async fn old_workspace_memories_reach_the_repo_by_their_rules_the_rest_goes_to_the_model() {
        let f = fixture("");
        f.old_workspace("two-repos");
        f.hold_api("two-repos");
        let folder = f.workspace_memory("two-repos");
        std::fs::create_dir_all(&folder).unwrap();
        let note = |name: &str, kind: &str, body: &str| {
            format!(
                "---\nname: {name}\ndescription: about {name}\nmetadata:\n  type: {kind}\n---\n\n{body}\n"
            )
        };
        for (file, text) in [
            (
                "about_web.md",
                note("about web", "project", "Repo `web` builds with `make`."),
            ),
            (
                "about_none.md",
                note("about none", "project", "Staging deploys at noon."),
            ),
            (
                "about_api.md",
                note("about api", "project", "Repo `api` runs on port 8080."),
            ),
            ("prefers.md", note("prefers", "user", "Answer in French.")),
            (
                "secret.md",
                note(
                    "secret",
                    "reference",
                    "The token is ghp_abcdefghijklmnopqrstuvwxyz0123456789.",
                ),
            ),
        ] {
            std::fs::write(folder.join(file), text).unwrap();
        }
        f.answer(serde_json::json!([add(
            "n1",
            "project_staging.md",
            "Staging deploys at noon."
        )]));
        night(&f.d, noon(), None).await.unwrap();
        let copied = std::fs::read_to_string(f.memory().join("about_web.md")).unwrap();
        assert!(copied.contains("\n  checked: false\n"));
        assert!(copied.contains("\n  workspace: \"two-repos\"\n"));
        for file in ["about_none.md", "about_api.md", "prefers.md", "secret.md"] {
            assert!(!f.memory().join(file).exists(), "{file}");
        }
        let requests = f.requests();
        assert_eq!(requests.len(), 1);
        let given = &requests[0][requests[0].find("<workspace_notes>").unwrap()
            ..requests[0].find("</workspace_notes>").unwrap()];
        assert!(given.contains("Staging deploys at noon."));
        for absent in ["port 8080", "French", "ghp_", "builds with `make`"] {
            assert!(!given.contains(absent), "{absent}");
        }
        assert!(!requests[0].contains("ghp_") && !requests[0].contains("French"));
        let added = std::fs::read_to_string(f.memory().join("project_staging.md")).unwrap();
        assert!(added.contains("\n  checked: false\n"));
        // Given once: nothing is left, the repo is done, the next night reads nothing.
        assert!(f.done());
        night(&f.d, noon() + chrono::Duration::days(1), None)
            .await
            .unwrap();
        assert_eq!(f.asks().len(), 1);
        // The workspace's own notes are only read.
        assert_eq!(
            std::fs::read_to_string(folder.join("about_none.md")).unwrap(),
            note("about none", "project", "Staging deploys at noon.")
        );
    }

    #[tokio::test]
    async fn a_call_whose_answer_cannot_be_used_is_not_paid_for_twice() {
        let f = fixture("");
        f.old_workspace("old");
        f.say("old", "user_message", "A fact about web.", days_before(1));
        std::fs::write(f.root.join("answer.json"), "I cannot help with that.").unwrap();
        night(&f.d, noon(), None).await.unwrap();
        night(&f.d, noon() + chrono::Duration::days(1), None)
            .await
            .unwrap();
        assert_eq!(f.asks().len(), 1);
        assert!(f.done());
    }

    #[tokio::test]
    async fn notes_about_the_repo_alone_are_added_even_when_the_plan_stops_the_calls() {
        let f = fixture("");
        f.old_workspace("old");
        f.say("old", "user_message", "A fact about web.", days_before(1));
        let folder = f.workspace_memory("old");
        std::fs::create_dir_all(&folder).unwrap();
        std::fs::write(
            folder.join("project_build.md"),
            "---\nname: build\ndescription: how web builds\nmetadata:\n  type: project\n---\n\nIt builds with make.\n",
        )
        .unwrap();
        f.usage(serde_json::json!([{"label": "7d", "used_percent": 90, "resets_at": null, "window_secs": 604800}]));
        night(&f.d, noon(), None).await.unwrap();
        assert!(f.asks().is_empty());
        let added = std::fs::read_to_string(f.memory().join("project_build.md")).unwrap();
        assert!(added.contains("\n  checked: false\n"), "{added}");
        assert!(progress(&f.d).unwrap().unwrap().stopped.is_some());
    }

    #[tokio::test]
    async fn notes_saved_after_their_workspace_was_archived_or_of_a_workspace_still_in_use_are_not_taken()
     {
        let f = fixture("");
        f.old_workspace("archived-long-ago");
        f.d.store
            .with(|c| {
                c.execute(
                    "UPDATE workspaces SET archived_at = '2026-02-01T00:00:00.000Z' WHERE id = 'archived-long-ago'",
                    [],
                )
            })
            .unwrap();
        f.old_workspace("still-used");
        f.say("still-used", "user_message", "Something new.", noon());
        // The night's pass finds its notes: recorded while the workspace was there.
        f.d.store
            .set_workspace_memory_folder(
                "still-used",
                &f.workspace_memory("still-used").display().to_string(),
            )
            .unwrap();
        for id in ["archived-long-ago", "still-used"] {
            let folder = f.workspace_memory(id);
            std::fs::create_dir_all(&folder).unwrap();
            std::fs::write(
                folder.join(format!("project_{id}.md")),
                format!("---\nname: {id}\ndescription: a fact\nmetadata:\n  type: project\n---\n\nA fact of {id}.\n"),
            )
            .unwrap();
        }
        night(&f.d, noon(), None).await.unwrap();
        assert!(!f.memory().join("project_archived-long-ago.md").exists());
        assert!(!f.memory().join("project_still-used.md").exists());
        assert!(f.asks().is_empty());
    }

    #[tokio::test]
    async fn more_old_notes_than_one_apply_takes_are_all_added() {
        let f = fixture("");
        f.old_workspace("old");
        let folder = f.workspace_memory("old");
        std::fs::create_dir_all(&folder).unwrap();
        for n in 0..45 {
            std::fs::write(
                folder.join(format!("project_{n}.md")),
                format!("---\nname: fact {n}\ndescription: fact {n}\nmetadata:\n  type: project\n---\n\nFact {n}.\n"),
            )
            .unwrap();
        }
        night(&f.d, noon(), None).await.unwrap();
        for n in 0..45 {
            assert!(f.memory().join(format!("project_{n}.md")).exists(), "{n}");
        }
        assert!(f.done());
        assert!(f.asks().is_empty());
    }

    #[tokio::test]
    async fn a_gone_folder_whose_key_another_folder_shares_is_not_read() {
        let f = fixture("");
        f.old_workspace("a-b");
        // Another workspace at `a/B`: Claude Code keys both folders alike on a volume that
        // ignores case.
        f.old_workspace("a/B");
        let folder = f.workspace_memory("a-b");
        std::fs::create_dir_all(&folder).unwrap();
        // Recorded while it was there: shared all the same.
        f.d.store
            .set_workspace_memory_folder("a-b", &folder.display().to_string())
            .unwrap();
        std::fs::write(
            folder.join("project_x.md"),
            "---\nname: x\ndescription: x\nmetadata:\n  type: project\n---\n\nWhose fact?\n",
        )
        .unwrap();
        night(&f.d, noon(), None).await.unwrap();
        assert!(!f.memory().join("project_x.md").exists());
    }

    #[tokio::test]
    async fn notes_the_nights_pass_cannot_find_are_taken_up_though_the_workspace_was_used_since() {
        let f = fixture("");
        f.old_workspace("used-then-archived");
        // A turn since the pass first ran, but its folder gone and its memory never recorded.
        f.say(
            "used-then-archived",
            "user_message",
            "Something new.",
            noon(),
        );
        let folder = f.workspace_memory("used-then-archived");
        std::fs::create_dir_all(&folder).unwrap();
        std::fs::write(
            folder.join("project_y.md"),
            "---\nname: y\ndescription: y\nmetadata:\n  type: project\n---\n\nA fact.\n",
        )
        .unwrap();
        night(&f.d, noon(), None).await.unwrap();
        assert!(f.memory().join("project_y.md").exists());
    }

    #[tokio::test]
    async fn a_clone_reached_through_a_link_counts_by_its_real_path() {
        let f = fixture("");
        f.old_workspace("old");
        // A clone whose stored path is a link to a folder keyed as the old workspace's.
        let real = f.root.join("workspaces/old");
        std::fs::create_dir_all(&real).unwrap();
        std::os::unix::fs::symlink(&real, f.root.join("clones/alias")).unwrap();
        f.d.store
            .with(|c| {
                c.execute(
                    "INSERT INTO worktrees(id,workspace_id,repo,clone_path,path,branch,base_branch,origin,created_at) VALUES ('alias','old','docs',?1,?2,'b','main','workspace','old')",
                    params![
                        f.root.join("clones/alias").display().to_string(),
                        f.root.join("workspaces/old/docs").display().to_string()
                    ],
                )
            })
            .unwrap();
        let folder = f.workspace_memory("old");
        std::fs::create_dir_all(&folder).unwrap();
        std::fs::write(
            folder.join("project_z.md"),
            "---\nname: z\ndescription: z\nmetadata:\n  type: project\n---\n\nRepo `web` has a fact.\n",
        )
        .unwrap();
        f.d.store
            .set_workspace_memory_folder("old", &folder.display().to_string())
            .unwrap();
        night(&f.d, noon(), None).await.unwrap();
        assert!(!f.memory().join("project_z.md").exists());
    }

    #[tokio::test]
    async fn a_recorded_folder_keyed_by_another_path_than_the_workspaces_is_not_read() {
        let f = fixture("");
        f.old_workspace("old");
        // Recorded under another folder's key: a clone's, maybe.
        let other = f.root.join("claude/projects/-elsewhere-clone/memory");
        std::fs::create_dir_all(&other).unwrap();
        std::fs::write(
            other.join("project_w.md"),
            "---\nname: w\ndescription: w\nmetadata:\n  type: project\n---\n\nSomeone else's fact.\n",
        )
        .unwrap();
        f.d.store
            .set_workspace_memory_folder("old", &other.display().to_string())
            .unwrap();
        // That clone is the one path keyed so.
        f.d.store
            .with(|c| {
                c.execute(
                    "INSERT INTO worktrees(id,workspace_id,repo,clone_path,path,branch,base_branch,origin,created_at) VALUES ('w','someone','api','/elsewhere/clone','/elsewhere/ws/api','b','main','workspace','old')",
                    [],
                )
            })
            .unwrap();
        night(&f.d, noon(), None).await.unwrap();
        assert!(!f.memory().join("project_w.md").exists());
    }

    #[tokio::test]
    async fn a_call_with_no_answer_leaves_what_it_held_unread_and_its_repo_open() {
        let f = fixture("");
        f.old_workspace("old");
        f.say("old", "user_message", "A fact about web.", days_before(1));
        f.answers(false);
        night(&f.d, noon(), None).await.unwrap();
        assert_eq!(f.asks().len(), 1);
        assert!(!f.done());
        let after = progress(&f.d).unwrap().unwrap();
        assert_eq!((after.conversations_read, after.conversations_left), (0, 1));
        assert!(after.stopped.unwrap().contains("no answer after 600s"));
        // Another night, the agent answering: read then, and only then.
        f.answers(true);
        night(&f.d, noon() + chrono::Duration::days(1), None)
            .await
            .unwrap();
        let requests = f.requests();
        assert_eq!(requests.len(), 2);
        assert!(requests[1].contains("A fact about web."));
        assert!(f.done());
        assert_eq!(progress(&f.d).unwrap().unwrap().conversations_read, 1);
    }

    #[tokio::test]
    async fn an_empty_answer_is_no_answer() {
        let f = fixture("");
        f.old_workspace("old");
        f.say("old", "user_message", "A fact about web.", days_before(1));
        std::fs::write(f.root.join("answer.json"), " \n").unwrap();
        night(&f.d, noon(), None).await.unwrap();
        assert_eq!(f.asks().len(), 1);
        assert!(!f.done());
        assert_eq!(progress(&f.d).unwrap().unwrap().conversations_left, 1);
    }

    #[tokio::test]
    async fn what_every_agent_refuses_to_read_is_not_asked_again() {
        let f = fixture("");
        f.old_workspace("old");
        f.say("old", "user_message", "A fact about web.", days_before(1));
        f.refuse("claude codex", "");
        night(&f.d, noon(), None).await.unwrap();
        assert_eq!(f.readers(), ["claude", "codex"]);
        assert!(f.done());
        let progress = progress(&f.d).unwrap().unwrap();
        assert_eq!(progress.stopped, None);
        assert_eq!(progress.conversations_read, 0, "no model read it");
    }

    #[tokio::test]
    async fn a_refusal_at_the_nights_last_call_waits_for_the_next_night() {
        let f = fixture("");
        f.old_workspace("old");
        f.say("old", "user_message", "A fact about web.", days_before(1));
        f.refuse("claude", "");
        night_within(&f.d, noon(), 1, None).await.unwrap();
        assert_eq!(f.readers(), ["claude"]);
        assert!(!f.done());
        // The agent that refused is not asked again.
        night_within(&f.d, noon() + chrono::Duration::days(1), 1, None)
            .await
            .unwrap();
        assert_eq!(f.readers(), ["claude", "codex"]);
        assert!(f.done());
        assert_eq!(progress(&f.d).unwrap().unwrap().conversations_read, 1);
    }

    #[tokio::test]
    async fn each_agent_s_call_counts_against_the_nights_calls() {
        let f = fixture("");
        // Three long conversations: two calls' worth.
        for (index, id) in ["first", "second", "third"].iter().enumerate() {
            f.old_workspace(id);
            let text = format!("{id}: {}", "word ".repeat(24_000));
            f.say(id, "user_message", &text, days_before(index as i64 + 1));
        }
        f.refuse("claude", "");
        night_within(&f.d, noon(), 3, None).await.unwrap();
        assert_eq!(f.readers(), ["claude", "codex", "claude"]);
    }

    #[tokio::test]
    async fn another_agent_without_room_in_its_plan_is_not_asked_and_the_rest_goes_on() {
        let f = fixture("");
        // Two calls' worth: the first two together, then the third.
        let said = [
            ("first", "How a port scan works."),
            ("second", "Something else."),
            ("third", "A fact about web."),
        ];
        for (index, (id, text)) in said.iter().enumerate() {
            f.old_workspace(id);
            let text = format!("{text} {}", "word ".repeat(24_000));
            f.say(id, "user_message", &text, days_before(index as i64 + 1));
        }
        f.refuse("claude", "port scan");
        let week = |used: u32| serde_json::json!({"plan": "pro", "windows": [{"label": "7d", "used_percent": used, "resets_at": null, "window_secs": 604800}]});
        for (plan, why) in [
            (week(85), "Codex has used 85% of its 7d limit"),
            // An API key is billed by use.
            (
                serde_json::json!({"windows": []}),
                "Codex has no plan limits",
            ),
            (
                serde_json::json!({"signed_out": "logged out", "windows": []}),
                "Codex is signed out",
            ),
            (
                serde_json::json!({"not_installed": "no codex", "windows": []}),
                "Codex is not installed",
            ),
        ] {
            f.plan_of("codex", plan);
            night(&f.d, noon(), None).await.unwrap();
            // The refused ones once, then the older one, by the same agent.
            assert_eq!(f.readers(), ["claude", "claude"]);
            assert!(f.requests()[1].contains("A fact about web."));
            assert!(!f.done());
            let stopped = progress(&f.d).unwrap().unwrap().stopped.unwrap();
            assert!(
                stopped.starts_with("what Claude Code refuses to read waits for another agent: "),
                "{stopped}"
            );
            assert!(stopped.contains(why), "{stopped}");
        }
        f.plan_of("codex", week(10));
        night(&f.d, noon(), None).await.unwrap();
        assert_eq!(f.readers(), ["claude", "claude", "codex"]);
        assert!(f.requests()[2].contains("How a port scan works."));
        assert!(f.done());
        assert_eq!(progress(&f.d).unwrap().unwrap().conversations_read, 3);
    }

    #[tokio::test]
    async fn another_agent_with_no_answer_is_asked_again_another_night_only() {
        let f = fixture("");
        f.old_workspace("old");
        f.say("old", "user_message", "A fact about web.", days_before(1));
        f.refuse("claude", "");
        f.silence("codex");
        night(&f.d, noon(), None).await.unwrap();
        assert_eq!(f.readers(), ["claude", "codex"]);
        assert!(!f.done());
        f.answers(true);
        night(&f.d, noon() + chrono::Duration::days(1), None)
            .await
            .unwrap();
        assert_eq!(f.readers(), ["claude", "codex", "codex"]);
        assert!(f.done());
        assert_eq!(progress(&f.d).unwrap().unwrap().conversations_read, 1);
    }

    #[tokio::test]
    async fn a_refused_note_that_cannot_be_read_now_keeps_its_repo_open() {
        use std::os::unix::fs::PermissionsExt;
        let f = fixture("");
        f.old_workspace("old");
        f.hold_api("old");
        let folder = f.workspace_memory("old");
        std::fs::create_dir_all(&folder).unwrap();
        let note = folder.join("project_scan.md");
        // Of no repo in particular: the model decides.
        std::fs::write(&note, "---\nname: scan\ndescription: about scans\nmetadata:\n  type: project\n---\n\nHow a port scan works.\n").unwrap();
        let readable =
            |mode| std::fs::set_permissions(&note, std::fs::Permissions::from_mode(mode));
        f.refuse("claude", "");
        f.plan_of(
            "codex",
            serde_json::json!({"signed_out": "logged out", "windows": []}),
        );
        for (night_, mode) in [(0, 0o600), (1, 0o000)] {
            readable(mode).unwrap();
            night(&f.d, noon() + chrono::Duration::days(night_), None)
                .await
                .unwrap();
            assert_eq!(f.readers(), ["claude"]);
            assert!(!f.done());
        }
        readable(0o600).unwrap();
        std::fs::remove_file(f.root.join("usage-codex.json")).unwrap();
        night(&f.d, noon() + chrono::Duration::days(2), None)
            .await
            .unwrap();
        assert_eq!(f.readers(), ["claude", "codex"]);
        assert!(f.requests()[1].contains("How a port scan works."));
        assert!(f.done());
    }

    #[tokio::test]
    async fn what_no_other_agent_reads_within_a_week_is_given_up() {
        let f = fixture("");
        f.old_workspace("old");
        f.say("old", "user_message", "A fact about web.", days_before(1));
        f.refuse("claude", "");
        f.plan_of(
            "codex",
            serde_json::json!({"signed_out": "logged out", "windows": []}),
        );
        for day in [0, 7] {
            night(&f.d, noon() + chrono::Duration::days(day), None)
                .await
                .unwrap();
            assert_eq!(f.readers(), ["claude"]);
            assert!(!f.done());
        }
        assert_eq!(progress(&f.d).unwrap().unwrap().conversations_left, 1);
        night(&f.d, noon() + chrono::Duration::days(8), None)
            .await
            .unwrap();
        assert_eq!(f.readers(), ["claude"]);
        assert!(f.done());
        let progress = progress(&f.d).unwrap().unwrap();
        assert_eq!(
            (progress.conversations_read, progress.conversations_left),
            (0, 0)
        );
    }

    #[tokio::test]
    async fn a_night_makes_no_call_after_one_with_no_answer() {
        let f = fixture("");
        // Three long conversations: two calls' worth.
        for (index, id) in ["first", "second", "third"].iter().enumerate() {
            f.old_workspace(id);
            f.say(
                id,
                "user_message",
                &format!("{id}: {}", "word ".repeat(24_000)),
                days_before(index as i64 + 1),
            );
        }
        f.answers(false);
        night(&f.d, noon(), None).await.unwrap();
        assert_eq!(f.asks().len(), 1);
        // Told by the night's pass that its agent cannot answer: no call at all.
        night(
            &f.d,
            noon() + chrono::Duration::days(1),
            Some("Claude Code could not answer".into()),
        )
        .await
        .unwrap();
        assert_eq!(f.asks().len(), 1);
        assert_eq!(
            progress(&f.d).unwrap().unwrap().stopped.as_deref(),
            Some("Claude Code could not answer")
        );
    }

    #[tokio::test]
    async fn a_conversation_whose_calls_never_get_an_answer_is_given_up_after_so_many_nights() {
        let f = fixture("");
        f.old_workspace("old");
        f.say("old", "user_message", "A fact about web.", days_before(1));
        f.answers(false);
        for night_ in 0..TRIES {
            assert!(!f.done(), "still open before try {}", night_ + 1);
            night(&f.d, noon() + chrono::Duration::days(night_.into()), None)
                .await
                .unwrap();
        }
        assert_eq!(f.asks().len(), TRIES as usize);
        // Given up: its repo is done, and no model read it.
        assert!(f.done());
        let progress = progress(&f.d).unwrap().unwrap();
        assert_eq!(
            (progress.conversations_read, progress.conversations_left),
            (0, 0)
        );
    }

    #[tokio::test]
    async fn the_repair_puts_back_what_calls_with_no_answer_marked_read_and_only_that() {
        let f = fixture("");
        f.old_workspace("old");
        f.say("old", "user_message", "A fact about web.", days_before(1));
        // As the earlier take-up left it: a call that got no answer marked its conversation read,
        // and the repo done with nothing left; a note about the repo alone, added without a call.
        let store = &f.d.store;
        store.set_take_up_read("web", "old-chat").unwrap();
        store
            .set_take_up_read("web", "note:/somewhere/note.md")
            .unwrap();
        store.set_take_up_done("web").unwrap();
        // Another repo whose take-up call the model answered: left as it is.
        store.set_take_up_read("api", "api-chat").unwrap();
        store.set_take_up_done("api").unwrap();
        store.kv_set("memory_take_up.last.api", "{}").unwrap();
        store
            .kv_set(
                PROGRESS,
                &serde_json::json!({"repos": 1, "repos_done": 1, "conversations_read": 1, "conversations_left": 0, "calls_a_night": 8, "as_of": "x"}).to_string(),
            )
            .unwrap();
        repair(&f.d, noon()).unwrap();
        assert!(!f.done());
        assert_eq!(
            store.take_up_reads("web").unwrap(),
            HashSet::from(["note:/somewhere/note.md".to_string()])
        );
        assert!(store.take_up_done("api").unwrap());
        assert_eq!(
            store.take_up_reads("api").unwrap(),
            HashSet::from(["api-chat".to_string()])
        );
        // `chauffeur usage` no longer counts it read.
        let progress = progress(&f.d).unwrap().unwrap();
        assert_eq!(
            (
                progress.repos_done,
                progress.conversations_read,
                progress.conversations_left
            ),
            (0, 0, 1)
        );
        // Once: what is read later is never put back.
        store.set_take_up_read("web", "old-chat").unwrap();
        repair(&f.d, noon()).unwrap();
        assert!(store.take_up_reads("web").unwrap().contains("old-chat"));
        // And the conversation is read by the next night.
        store
            .with(|c| {
                c.execute(
                    "DELETE FROM memory_take_up_reads WHERE item = 'old-chat'",
                    [],
                )
            })
            .unwrap();
        night(&f.d, noon(), None).await.unwrap();
        assert!(f.requests()[0].contains("A fact about web."));
    }
}
