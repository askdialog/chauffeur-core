//! Who reads a repo's conversations for its memory, in the night's pass and in the take-up: the
//! pass's agent, then another for what that agent's provider does not let it read
//! (docs/adr/memory-read-by-another-agent.md). What an agent refused is never given to it again:
//! it waits for another agent whose plan leaves room, `WAIT_DAYS` at most, then it is given up.

use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use chauffeur_protocol::model::{AgentKind, LoadoutEntry};
use chauffeur_protocol::sidecar::{AgentAskParams, AgentAskResult, SidecarCall};
use chrono::{DateTime, SecondsFormat, Utc};
use rusqlite::params;

use super::take_up::plan_full;
use crate::store::Store;
use crate::{Daemon, Error, Result};

const ASK_TIMEOUT: Duration = Duration::from_secs(600);
/// How long what the pass's agent refused waits for another: as long as a weekly limit lasts.
const WAIT_DAYS: i64 = 7;

/// Something to read for a repo: the part of a conversation past an event and up to another, or
/// a note of a workspace's memory.
#[derive(Clone, Debug)]
pub(super) struct Item {
    /// A chat id, or `note:<path>`.
    pub(super) id: String,
    pub(super) after: i64,
    pub(super) seq: i64,
}

impl Item {
    pub(super) fn note(path: &Path) -> Self {
        Self {
            id: format!("note:{}", path.display()),
            after: -1,
            seq: 0,
        }
    }
}

/// What an agent refused to read for a repo.
pub(super) struct Refusal {
    agent: String,
    item: Item,
    at: String,
}

impl Refusal {
    /// Up to which event the agent refused the conversation.
    pub(super) fn seq(&self) -> i64 {
        self.item.seq
    }

    /// Whether it waited for another agent so long, at `now`, that it is given up.
    pub(super) fn is_late(&self, now: DateTime<Utc>) -> bool {
        self.at < stamp(now - chrono::Duration::days(WAIT_DAYS))
    }
}

fn stamp(at: DateTime<Utc>) -> String {
    at.to_rfc3339_opts(SecondsFormat::Millis, true)
}

impl Store {
    pub(super) fn memory_refusals(&self, repo: &str) -> Result<Vec<Refusal>> {
        self.with(|c| {
            c.prepare(
                "SELECT agent, item, after_seq, seq, at FROM memory_refusals WHERE repo = ?1",
            )?
            .query_map([repo], |r| {
                Ok(Refusal {
                    agent: r.get(0)?,
                    item: Item {
                        id: r.get(1)?,
                        after: r.get(2)?,
                        seq: r.get(3)?,
                    },
                    at: r.get(4)?,
                })
            })?
            .collect()
        })
    }

    fn add_memory_refusals(
        &self,
        repo: &str,
        agent: AgentKind,
        items: &[Item],
        now: DateTime<Utc>,
    ) -> Result<()> {
        self.with(|c| {
            let tx = c.unchecked_transaction()?;
            for item in items {
                tx.execute(
                    "INSERT OR IGNORE INTO memory_refusals (repo, item, agent, after_seq, seq, at)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                    params![
                        repo,
                        item.id,
                        agent.as_str(),
                        item.after,
                        item.seq,
                        stamp(now)
                    ],
                )?;
            }
            tx.commit()
        })
    }
}

/// What became of a request to read.
#[derive(Debug)]
pub(super) enum Asked {
    /// The model answered, with this text.
    Answer(String),
    /// The pass's agent gave no answer (none in time, the agent or the sidecar failed, signed out,
    /// rate limited): why. Nothing it was to read counts as read.
    NoAnswer(String),
    /// The pass's agent refused to read it, and no other could now: why. It waits for one.
    PutOff(String),
    /// Another agent refused to read it too: why. Asked again, they would refuse again.
    Refused(String),
    /// The daemon stops, or the user turned the repo's memory writes off: it is asked again later.
    Interrupted,
}

/// What an agent is given to read for a repo.
pub(super) struct Reading<'a> {
    pub(super) repo: &'a str,
    pub(super) items: Vec<Item>,
    pub(super) request: String,
}

/// Whose turn it is to read for a repo: the pass's agent, what it never refused; then another,
/// what the pass's agent did.
pub(super) struct Turn<'a> {
    refusals: &'a [Refusal],
    pub(super) own: LoadoutEntry,
    other: Option<LoadoutEntry>,
}

/// The agent the pass's model calls run on.
pub(super) fn pass_agent(d: &Daemon) -> Result<AgentKind> {
    Ok(match d.settings.get().daily_review.agent {
        Some(agent) => agent,
        None => crate::chats::default_choice(d)?.agent,
    })
}

impl<'a> Turn<'a> {
    /// The pass's agent's turn, on the daily review's agent and model, given what was refused for
    /// the repo so far.
    pub(super) fn own(d: &Daemon, refusals: &'a [Refusal]) -> Result<Self> {
        let mut own = crate::chats::agent_choice(d, pass_agent(d)?)?;
        if let Some(model) = &d.settings.get().daily_review.model {
            own.model = model.clone();
        }
        Ok(Self {
            refusals,
            own,
            other: None,
        })
    }

    /// The turn of another agent, on its own default model: the first one known to be signed in
    /// whose plan, read again now, leaves room. Else why none can read now.
    pub(super) async fn other(
        &self,
        d: &Arc<Daemon>,
        now: DateTime<Utc>,
    ) -> Result<std::result::Result<Self, String>> {
        let usage = d.usage.get(d, true).await;
        let mut full = Vec::new();
        for agent in crate::chats::fallbacks(self.own.agent) {
            match plan_full(usage.iter().find(|usage| usage.agent == agent), now) {
                Some(why) => full.push(why),
                None => {
                    return Ok(Ok(Self {
                        refusals: self.refusals,
                        own: self.own.clone(),
                        other: Some(crate::chats::agent_choice(d, agent)?),
                    }));
                }
            }
        }
        Ok(Err(full.join("; ")))
    }

    /// What the pass's agent refused of `item`.
    pub(super) fn refused(&self, item: &Item) -> Option<&'a Refusal> {
        self.refused_by(&self.own, item)
    }

    fn refused_by(&self, agent: &LoadoutEntry, item: &Item) -> Option<&'a Refusal> {
        self.refusals.iter().find(|refusal| {
            let part = &refusal.item;
            refusal.agent == agent.agent.as_str()
                && part.id == item.id
                && part.after < item.seq
                && item.after < part.seq
        })
    }

    /// Whether `item` is for the agent whose turn it is.
    pub(super) fn reads(&self, item: &Item) -> bool {
        match &self.other {
            None => self.refused(item).is_none(),
            Some(other) => self.refused(item).is_some() && self.refused_by(other, item).is_none(),
        }
    }

    pub(super) fn is_own(&self) -> bool {
        self.other.is_none()
    }

    /// Has `reading` read, each call taken from the `left` ones as it is sent. What the pass's
    /// agent refuses goes at once to another, when one can read now and a call is left for it. An
    /// error only when an agent's setting or the store fails.
    pub(super) async fn ask(
        &self,
        d: &Arc<Daemon>,
        reading: &Reading<'_>,
        now: DateTime<Utc>,
        left: &mut u32,
    ) -> Result<Asked> {
        let asked = self.send(d, reading, now, left).await?;
        let (Asked::Refused(why), true) = (&asked, self.is_own()) else {
            return Ok(asked);
        };
        tracing::info!(repo = reading.repo, why, "the pass's agent refuses to read");
        if *left == 0 {
            return Ok(Asked::PutOff("the night's calls were made".into()));
        }
        match self.other(d, now).await? {
            Ok(other) => other.send(d, reading, now, left).await,
            Err(why) => Ok(Asked::PutOff(why)),
        }
    }

    /// One call, without tools, to the agent whose turn it is. The setting is read again right
    /// before: the conversations go to that agent's provider.
    async fn send(
        &self,
        d: &Arc<Daemon>,
        reading: &Reading<'_>,
        now: DateTime<Utc>,
        left: &mut u32,
    ) -> Result<Asked> {
        let reader = self.other.as_ref().unwrap_or(&self.own);
        let repo = reading.repo;
        if d.shutdown.is_cancelled() || !d.settings.get().clone_claude_memory_writes_of(repo) {
            return Ok(Asked::Interrupted);
        }
        *left = left.saturating_sub(1);
        let call = d.chats.sidecar.call(SidecarCall::AgentAsk(AgentAskParams {
            agent: reader.agent,
            instructions: super::INSTRUCTIONS.to_string(),
            request: reading.request.clone(),
            model: (!reader.model.is_empty()).then(|| reader.model.clone()),
            effort: reader.effort.clone(),
            timeout_ms: ASK_TIMEOUT.as_millis() as u64,
        }));
        let answer = tokio::select! {
            biased;
            _ = d.shutdown.cancelled() => return Ok(Asked::Interrupted),
            // Past the sidecar's own wait for it, so that its pending call is let go first.
            answer = tokio::time::timeout(ASK_TIMEOUT + Duration::from_secs(60), call) => answer,
        };
        let name = reader.agent.as_str();
        let no_answer = match answer {
            Ok(Ok(value)) => match serde_json::from_value::<AgentAskResult>(value) {
                Ok(result) if result.text.trim().is_empty() => {
                    format!("{name} gave an empty answer")
                }
                Ok(result) => return Ok(Asked::Answer(result.text)),
                Err(error) => format!("the sidecar gave no text: {error}"),
            },
            Ok(Err(Error::Refused(why))) => {
                d.store
                    .add_memory_refusals(repo, reader.agent, &reading.items, now)?;
                return Ok(Asked::Refused(why));
            }
            // The sidecar says why the agent gave nothing, or the sidecar itself is gone.
            Ok(Err(error)) => error.to_string(),
            Err(_) => format!(
                "{name} did not answer within {} minutes",
                ASK_TIMEOUT.as_secs() / 60
            ),
        };
        Ok(if self.is_own() {
            Asked::NoAnswer(no_answer)
        } else {
            Asked::PutOff(no_answer)
        })
    }
}

#[cfg(test)]
mod tests {
    use super::super::tests::{Fixture, fixture, noon, three_repos};
    use super::super::{Passed, over_repos, pass};
    use super::*;

    fn read(f: &Fixture, repo: &str) -> bool {
        !f.d.store.memory_pass_reads(repo).unwrap().is_empty()
    }

    /// A workspace holding `web` archived after `text` was said in it, `hours` before noon.
    fn said(f: &Fixture, workspace: &str, text: &str, hours: i64) {
        f.workspace(workspace, "archived", "chat");
        let when = noon() - chrono::Duration::hours(hours);
        f.say(workspace, "user_message", text, when);
    }

    fn days(count: i64) -> DateTime<Utc> {
        noon() + chrono::Duration::days(count)
    }

    #[tokio::test]
    async fn what_the_pass_s_agent_refuses_to_read_another_reads_on_its_own_model() {
        let f = fixture("");
        let repos = three_repos(&f);
        f.refuse("claude", "");
        assert_eq!(over_repos(&f.d, repos.clone(), noon()).await, None);
        let asks = f.asks();
        assert_eq!(asks.len(), 6, "each repo, by one then by the other");
        for pair in asks.chunks(2) {
            assert_eq!(
                (&pair[0]["agent"], &pair[1]["agent"]),
                (&"claude".into(), &"codex".into())
            );
            assert_eq!(pair[0]["request"], pair[1]["request"]);
            assert_eq!(pair[0]["model"], "haiku");
            assert_ne!(pair[1]["model"], "haiku");
        }
        assert!(repos.iter().all(|repo| read(&f, repo)));
        // What is said later in the same conversation goes to the pass's agent first.
        f.refuse("", "");
        f.say("all", "user_message", "Another fact.", noon());
        assert_eq!(over_repos(&f.d, repos, days(1)).await, None);
        assert_eq!(f.readers()[6..], ["claude", "claude", "claude"]);
    }

    #[tokio::test]
    async fn what_two_agents_refuse_to_read_is_given_up_and_stops_no_other_repo() {
        let f = fixture("");
        let repos = three_repos(&f);
        f.refuse("claude codex", "");
        assert_eq!(over_repos(&f.d, repos.clone(), noon()).await, None);
        assert_eq!(f.asks().len(), 6);
        // Not asked again the next night: they would refuse again.
        assert_eq!(over_repos(&f.d, repos, noon()).await, None);
        assert_eq!(f.asks().len(), 6);
    }

    #[tokio::test]
    async fn what_is_refused_waits_for_another_agent_and_holds_nothing_else_back() {
        let f = fixture("");
        said(&f, "scan", "How a port scan works.", 5);
        f.refuse("claude", "port scan");
        for (day, usage) in [
            // Its plan is nearly used, it is signed out, or its login could not be read.
            serde_json::json!({"plan": "pro", "windows": [{"label": "7d", "used_percent": 90, "resets_at": null, "window_secs": 604800}]}),
            serde_json::json!({"signed_out": "logged out", "windows": []}),
            serde_json::json!("not a reading"),
        ]
        .into_iter()
        .enumerate()
        {
            f.plan_of("codex", usage);
            said(&f, &format!("day-{day}"), &format!("A fact of day {day}."), 4);
            pass(&f.d, "web", days(day as i64)).await.unwrap();
        }
        // The first day's two together, refused; then each day's alone, by the pass's agent.
        assert_eq!(f.readers(), ["claude", "claude", "claude"]);
        assert!(!f.requests_contain(1, "port scan") && !f.requests_contain(2, "port scan"));
        f.plan_of("codex", serde_json::json!({"plan": "pro", "windows": [{"label": "7d", "used_percent": 10, "resets_at": null, "window_secs": 604800}]}));
        assert!(matches!(
            pass(&f.d, "web", days(3)).await.unwrap(),
            Passed::Nothing
        ));
        assert_eq!(f.readers()[3..], ["codex"]);
        assert!(f.requests_contain(3, "port scan") && f.requests_contain(3, "A fact of day 0."));
        pass(&f.d, "web", days(4)).await.unwrap();
        assert_eq!(f.asks().len(), 4, "nothing is left to read");
    }

    #[tokio::test]
    async fn what_no_other_agent_reads_within_a_week_is_given_up() {
        let f = fixture("");
        said(&f, "scan", "How a port scan works.", 5);
        f.refuse("claude", "");
        f.plan_of(
            "codex",
            serde_json::json!({"signed_out": "logged out", "windows": []}),
        );
        for day in [0, 7] {
            pass(&f.d, "web", days(day)).await.unwrap();
            assert!(!read(&f, "web"));
        }
        // Even when the pass's agent refuses something new, which waits in its turn.
        said(&f, "later", "Another fact.", 4);
        pass(&f.d, "web", days(8)).await.unwrap();
        assert_eq!(f.readers(), ["claude", "claude"]);
        let read = f.d.store.memory_pass_reads("web").unwrap();
        assert_eq!(read.keys().collect::<Vec<_>>(), ["scan-chat"]);
    }

    #[tokio::test]
    async fn another_agent_with_no_answer_is_asked_again_alone_and_stops_no_other_repo() {
        let f = fixture("");
        let repos = three_repos(&f);
        f.refuse("claude", "");
        f.silence("codex");
        assert_eq!(over_repos(&f.d, repos.clone(), noon()).await, None);
        assert_eq!(f.asks().len(), 6);
        assert!(!repos.iter().any(|repo| read(&f, repo)));
        f.answers(true);
        assert_eq!(over_repos(&f.d, repos.clone(), days(1)).await, None);
        assert_eq!(f.readers()[6..], ["codex", "codex", "codex"]);
        assert!(repos.iter().all(|repo| read(&f, repo)));
    }

    #[tokio::test]
    async fn no_other_agent_is_asked_once_the_writes_are_off() {
        let f = fixture("");
        said(&f, "scan", "How a port scan works.", 5);
        f.refuse("claude", "");
        std::fs::write(f.root.join("hold"), "").unwrap();
        let d = f.d.clone();
        let passed = tokio::spawn(async move { pass(&d, "web", noon()).await });
        while f.asks().is_empty() {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        f.d.settings
            .update(|doc| {
                doc["repos"]["web"]["clone_claude_memory_writes"] = toml_edit::value(false);
            })
            .unwrap();
        std::fs::remove_file(f.root.join("hold")).unwrap();
        assert!(matches!(passed.await.unwrap().unwrap(), Passed::Nothing));
        assert_eq!(f.readers(), ["claude"]);
        assert!(!read(&f, "web"));
    }

    /// `text` as a note of Claude Code's in `folder`.
    fn write_note(folder: &Path, file: &str, text: &str) {
        std::fs::create_dir_all(folder).unwrap();
        let note = format!(
            "---\nname: {file}\ndescription: about {file}\nmetadata:\n  type: project\n---\n\n{text}\n"
        );
        std::fs::write(folder.join(file), note).unwrap();
    }

    #[tokio::test]
    async fn a_refused_conversation_does_not_come_back_with_the_note_it_gave() {
        let f = fixture("");
        said(&f, "scan", "How a port scan works.", 5);
        // Its note, copied within minutes: not checked yet.
        write_note(&f.root.join("notes"), "project_scan.md", "Web is up.");
        let repo = crate::memory_notes::Repo {
            name: "web".into(),
            worktree: f.root.join("workspaces/scan/web"),
            memory: Some(f.memory()),
        };
        let origin = crate::memory_notes::Origin {
            workspace: "scan",
            chat: "scan-chat",
            date: "2026-11-30",
        };
        let notes = f.root.join("notes");
        crate::memory_notes::copy_notes(&notes, &[repo], &origin, &f.d.store, &|_| true);
        f.refuse("claude codex", "port scan");
        assert!(matches!(
            pass(&f.d, "web", noon()).await.unwrap(),
            Passed::GivenUp
        ));
        assert!(f.requests_contain(0, "checked=\"false\""));
        // What is new in its workspace is read without it.
        f.d.store
            .with(|c| {
                c.execute(
                    "INSERT INTO chats(id,workspace_id,agent,permission_mode,status,created_at,kind) VALUES ('later','scan','claude','auto','idle','old','chat')",
                    [],
                )
            })
            .unwrap();
        f.say_in("scan", "later", "user_message", "A fact.", noon());
        pass(&f.d, "web", days(1)).await.unwrap().went();
        assert_eq!(f.readers(), ["claude", "codex", "claude"]);
        assert!(!f.requests_contain(2, "port scan"));
    }

    #[tokio::test]
    async fn a_refused_workspace_note_does_not_come_back_with_later_conversations() {
        let f = fixture("");
        said(&f, "scan", "A fact.", 5);
        // Of no repo in particular: the model decides.
        let folder = f.workspace_memory("scan");
        write_note(&folder, "project_scan.md", "How a port scan works.");
        f.refuse("claude codex", "port scan");
        assert!(matches!(
            pass(&f.d, "web", noon()).await.unwrap(),
            Passed::GivenUp
        ));
        f.say("scan", "user_message", "Another fact.", noon());
        pass(&f.d, "web", days(1)).await.unwrap().went();
        assert_eq!(f.readers(), ["claude", "codex", "claude"]);
    }
}
