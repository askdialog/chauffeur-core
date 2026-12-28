//! What a routine's run proposes to change, for the user to decide before any pull request
//! (docs/adr/automations-propose.md): the proposals and their answers, what a run may send out
//! until then (its guard, in the sidecar), and what the next runs are told of.
//!
//! A run proposes one change at a time and the next run waits for its answer, as it waits for a
//! run that asks a question. The answer is recorded first, then sent, then settled: what fails on
//! the way, a daemon stopped included, leaves the change waiting for the user again.

use std::path::PathBuf;
use std::sync::Arc;

use chauffeur_protocol::client::{ClientCall, RespondParams};
use chauffeur_protocol::events::NoticeLevel;
use chauffeur_protocol::model::{ChatInfo, ChatKind, RequestResponse};
use chauffeur_protocol::routines::{
    ProposedChange, RoutineDecideParams, RoutineInfo, RoutineProposal,
};
use chauffeur_protocol::sidecar::{AutomationGuard, GuardedTree, ToolProposalAnswerParams};
use rusqlite::{OptionalExtension, params};
use serde_json::Value;

use crate::store::{Store, now};
use crate::{Daemon, Error, Result};

/// The answers the next runs are told of, the latest ones.
const TOLD: usize = 20;
/// Longest part of a proposal, and longest answer or title: read at a glance.
const PART_MAX: usize = 1_500;
pub(crate) const LINE_MAX: usize = 240;

/// What every run is told, whatever its prompt says.
pub(crate) const RULE: &str = "A change to the code goes out only after the user's yes, whatever the instructions above say: do not push it nor open its pull request. When you find one worth making, call `propose_change` with the most useful one only, in the user's language, then end your turn: their answer comes to you as a message in this chat. You may write the change here first when that is what shows it is right. A change that only touches documentation or translated texts, or only adds tests, needs no yes: open its pull request yourself.";

/// What the chats that write a routine's prompt are told of its runs.
pub(crate) const FOR_THE_PROMPT: &str = "A run never opens the pull request of a change to the code by itself: Chauffeur has it propose the change to me first, and it makes it once I said yes; only documentation, translated texts and new tests go out without asking. Write the prompt accordingly: what is worth proposing, not how to open it.";

const ACCEPTED: &str = "This is the user's yes to the change you proposed. Make it in full now, with its tests; run the repo's checks; commit, push this workspace's branch and open its pull request, ready for review, as the repo does. End with its link. Do not merge it: the user does.";
const UNDO: &str = "This is the user's no to the change you proposed: do not make it. Put the worktrees back as this run found them, undoing only what you changed or committed for it, then end your turn.";

struct Row {
    proposal: RoutineProposal,
    accepted: Option<bool>,
    note: Option<String>,
}

const COLUMNS: &str = "id, chat_id, created_at, what, accepted, note";

fn row(r: &rusqlite::Row) -> rusqlite::Result<Row> {
    let what: String = r.get(3)?;
    Ok(Row {
        proposal: RoutineProposal {
            id: r.get(0)?,
            chat_id: r.get(1)?,
            created_at: r.get(2)?,
            what: serde_json::from_str(&what).map_err(|error| {
                rusqlite::Error::FromSqlConversionFailure(
                    3,
                    rusqlite::types::Type::Text,
                    Box::new(error),
                )
            })?,
        },
        accepted: r.get(4)?,
        note: r.get(5)?,
    })
}

impl Store {
    /// The routine whose run this chat is.
    pub(crate) fn routine_of_run(&self, chat: &str) -> Result<Option<String>> {
        self.with(|c| {
            c.query_row(
                "SELECT routine_id FROM routine_runs WHERE chat_id = ?1",
                [chat],
                |r| r.get(0),
            )
            .optional()
        })
    }

    /// Where a workspace is a routine's: the chat that writes the routine, and the run it was at
    /// at that moment.
    fn routine_at(
        &self,
        workspace: &str,
        moment: &str,
    ) -> Result<Option<(Option<String>, Option<String>)>> {
        self.with(|c| {
            c.query_row(
                "SELECT refine_chat, (SELECT chat_id FROM routine_runs
                 WHERE routine_id = routines.id AND started_at <= ?2
                 ORDER BY started_at DESC LIMIT 1) FROM routines WHERE workspace_id = ?1",
                [workspace, moment],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()
        })
    }

    /// The change a routine proposes that the user did not answer yet.
    pub(crate) fn open_proposal(&self, routine: &str) -> Result<Option<RoutineProposal>> {
        let open = self.with(|c| {
            c.query_row(
                &format!(
                    "SELECT {COLUMNS} FROM routine_proposals
                     WHERE routine_id = ?1 AND decided_at IS NULL AND accepted IS NULL"
                ),
                [routine],
                row,
            )
            .optional()
        })?;
        Ok(open.map(|open| open.proposal))
    }

    /// The run whose proposal waits for the user, or for their answer to reach it.
    pub(crate) fn proposing_run(&self, routine: &str) -> Result<Option<String>> {
        self.with(|c| {
            c.query_row(
                "SELECT chat_id FROM routine_proposals WHERE routine_id = ?1 AND decided_at IS NULL",
                [routine],
                |r| r.get(0),
            )
            .optional()
        })
    }

    /// Whether this chat is such a run.
    pub(crate) fn proposes(&self, chat: &str) -> Result<bool> {
        self.with(|c| {
            c.query_row(
                "SELECT EXISTS (SELECT 1 FROM routine_proposals
                 WHERE chat_id = ?1 AND decided_at IS NULL)",
                [chat],
                |r| r.get(0),
            )
        })
    }

    /// Whether this chat is a run that proposed a change, answered or not.
    pub(crate) fn proposed(&self, chat: &str) -> Result<bool> {
        self.with(|c| {
            c.query_row(
                "SELECT EXISTS (SELECT 1 FROM routine_proposals WHERE chat_id = ?1)",
                [chat],
                |r| r.get(0),
            )
        })
    }

    /// Records a run's proposal in place of the one it made that was not answered yet; false when
    /// another one is not settled.
    fn insert_proposal(&self, routine: &str, proposal: &RoutineProposal) -> Result<bool> {
        let what = serde_json::to_string(&proposal.what)?;
        self.with(|c| {
            let tx = c.unchecked_transaction()?;
            tx.execute(
                "DELETE FROM routine_proposals
                 WHERE chat_id = ?1 AND decided_at IS NULL AND accepted IS NULL",
                [&proposal.chat_id],
            )?;
            let inserted = tx.execute(
                "INSERT INTO routine_proposals (id, routine_id, chat_id, created_at, what)
                 SELECT ?1, ?2, ?3, ?4, ?5 WHERE NOT EXISTS (SELECT 1 FROM routine_proposals
                 WHERE routine_id = ?2 AND decided_at IS NULL)",
                params![
                    proposal.id,
                    routine,
                    proposal.chat_id,
                    proposal.created_at,
                    what
                ],
            )?;
            tx.commit()?;
            Ok(inserted == 1)
        })
    }

    /// Notes that the user wrote in a run's chat; false when it proposes nothing they can answer.
    fn note_user_wrote(&self, chat: &str) -> Result<bool> {
        let noted = self.with(|c| {
            c.execute(
                "UPDATE routine_proposals SET user_wrote = 1
                 WHERE chat_id = ?1 AND decided_at IS NULL",
                [chat],
            )
        })?;
        Ok(noted > 0)
    }

    fn user_wrote(&self, proposal: &str) -> Result<bool> {
        self.with(|c| {
            c.query_row(
                "SELECT user_wrote FROM routine_proposals WHERE id = ?1",
                [proposal],
                |r| r.get(0),
            )
        })
    }

    /// Records the user's answer, on its way to the run; false when there is none to give.
    fn begin_answer(&self, id: &str, accepted: bool, note: Option<&str>) -> Result<bool> {
        let answered = self.with(|c| {
            c.execute(
                "UPDATE routine_proposals SET accepted = ?2, note = ?3
                 WHERE id = ?1 AND decided_at IS NULL AND accepted IS NULL",
                params![id, accepted, note],
            )
        })?;
        Ok(answered == 1)
    }

    /// The answer reached the run.
    fn end_answer(&self, id: &str) -> Result<()> {
        self.with(|c| {
            c.execute(
                "UPDATE routine_proposals SET decided_at = ?2 WHERE id = ?1",
                params![id, now()],
            )
        })?;
        Ok(())
    }

    /// Takes an answer back: it did not reach the run.
    fn take_back(&self, id: &str) -> Result<()> {
        self.with(|c| {
            c.execute(
                "UPDATE routine_proposals SET accepted = NULL, note = NULL
                 WHERE id = ?1 AND decided_at IS NULL",
                [id],
            )
        })?;
        Ok(())
    }

    /// The answers still on their way: each proposal and its run.
    fn answers_under_way(&self) -> Result<Vec<(String, String)>> {
        self.with(|c| {
            c.prepare(
                "SELECT id, chat_id FROM routine_proposals
                 WHERE decided_at IS NULL AND accepted IS NOT NULL",
            )?
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?
            .collect()
        })
    }

    /// Withdraws what a chat proposes; false when nothing of it waited.
    fn withdraw_proposal(&self, chat: &str) -> Result<bool> {
        let withdrawn = self.with(|c| {
            c.execute(
                "DELETE FROM routine_proposals WHERE chat_id = ?1 AND decided_at IS NULL",
                [chat],
            )
        })?;
        Ok(withdrawn > 0)
    }

    fn answered_proposals(&self, routine: &str) -> Result<Vec<Row>> {
        self.with(|c| {
            c.prepare(&format!(
                "SELECT {COLUMNS} FROM routine_proposals
                 WHERE routine_id = ?1 AND decided_at IS NOT NULL
                 ORDER BY decided_at DESC LIMIT ?2"
            ))?
            .query_map(params![routine, TOLD as i64], row)?
            .collect()
        })
    }
}

/// `propose_change`: what a run found waits for the user.
pub fn propose(d: &Daemon, chat: &str, what: ProposedChange) -> Result<()> {
    let routine = run_of(d, chat)?;
    let what = checked(what)?;
    let proposal = RoutineProposal {
        id: uuid::Uuid::now_v7().to_string(),
        chat_id: chat.to_string(),
        created_at: now(),
        what,
    };
    if !d.store.insert_proposal(&routine, &proposal)? {
        return Err(Error::Conflict(
            "an earlier proposal of this routine still waits for the user's answer".into(),
        ));
    }
    // What let an earlier change out does not let this one.
    if let Err(error) = guard_again(d, chat) {
        d.store.withdraw_proposal(chat)?;
        return Err(error);
    }
    crate::routines::publish(d, &routine)?;
    Ok(())
}

/// Every part said, none too long to be read at a glance.
fn checked(what: ProposedChange) -> Result<ProposedChange> {
    let part = |name: &str, text: String, max: usize| -> Result<String> {
        let text = text.trim().to_string();
        match text.chars().count() {
            0 => Err(Error::BadRequest(format!("`{name}` is empty"))),
            n if n > max => Err(Error::BadRequest(format!(
                "`{name}` has {n} characters, {max} at most: keep what the user needs to decide"
            ))),
            _ => Ok(text),
        }
    };
    let optional = |name: &str, text: Option<String>, max: usize| {
        text.filter(|text| !text.trim().is_empty())
            .map(|text| part(name, text, max))
            .transpose()
    };
    Ok(ProposedChange {
        title: part("title", what.title, LINE_MAX)?,
        evidence: part("evidence", what.evidence, PART_MAX)?,
        impact: part("impact", what.impact, PART_MAX)?,
        change: part("change", what.change, PART_MAX)?,
        unverified: optional("unverified", what.unverified, PART_MAX)?,
        question: part("question", what.question, LINE_MAX)?,
        yes: optional("yes", what.yes, 40)?,
        no: optional("no", what.no, 40)?,
    })
}

/// The user's answer, from the app or the phone.
pub async fn decide(d: &Arc<Daemon>, params: RoutineDecideParams) -> Result<RoutineInfo> {
    let routine = crate::routines::get(d, &params.routine)?;
    let Some(proposal) = routine.proposal.filter(|open| open.id == params.proposal) else {
        return Err(Error::Conflict(
            "this proposal no longer waits: it was answered or replaced".into(),
        ));
    };
    let note = word(&params.note);
    begin(d, &proposal, params.accept, note)?;
    show(d, &routine.id);
    let told = match tell(d, &proposal, params.accept, note).await {
        Ok(()) => d.store.end_answer(&proposal.id),
        Err(error) => take_back(d, &proposal.id, &proposal.chat_id).and(Err(error)),
    };
    show(d, &routine.id);
    told?;
    crate::routines::get(d, &routine.id)
}

/// `record_answer`: the answer the user gave in the chat, where the agent reads it already. Only
/// once they wrote there themselves since the change was proposed: a run never says yes to itself,
/// nor does another agent.
pub fn answered_in_chat(d: &Daemon, params: ToolProposalAnswerParams) -> Result<()> {
    let routine = run_of(d, &params.chat_id)?;
    let Some(proposal) = d
        .store
        .open_proposal(&routine)?
        .filter(|open| open.chat_id == params.chat_id)
    else {
        return Err(Error::Conflict("no proposal of this run waits".into()));
    };
    if !d.store.user_wrote(&proposal.id)? {
        return Err(Error::Conflict(
            "the user wrote nothing in this chat since you proposed it: wait for their answer"
                .into(),
        ));
    }
    begin(d, &proposal, params.accepted, word(&params.note))?;
    d.store.end_answer(&proposal.id)?;
    show(d, &routine);
    Ok(())
}

/// What the user added to their answer, if anything.
fn word(note: &Option<String>) -> Option<&str> {
    note.as_deref().map(str::trim).filter(|n| !n.is_empty())
}

/// Records the answer, on its way to the run; a yes lifts its guard.
fn begin(d: &Daemon, proposal: &RoutineProposal, accepted: bool, note: Option<&str>) -> Result<()> {
    if !d.store.begin_answer(&proposal.id, accepted, note)? {
        return Err(Error::Conflict("this proposal was answered already".into()));
    }
    if accepted && let Err(error) = lift(d, &proposal.chat_id) {
        d.store.take_back(&proposal.id)?;
        return Err(error);
    }
    Ok(())
}

/// The change waits for the user again: their answer did not reach its run, and must not go to it
/// with the next one.
fn take_back(d: &Daemon, proposal: &str, chat: &str) -> Result<()> {
    if let Err(error) = d.chats.take_back_answers(chat) {
        tracing::warn!(%error, chat, "could not take back an answer from its run's chat");
    }
    guard_again(d, chat)?;
    d.store.take_back(proposal)
}

/// Shows the routine as it now is; the answer stands even when that fails.
fn show(d: &Daemon, routine: &str) {
    if let Err(error) = crate::routines::publish(d, routine) {
        tracing::warn!(%error, routine, "could not show a routine's answered proposal");
    }
}

/// Takes back the answers a stopped daemon left on their way: the user is asked again.
pub fn resume(d: &Daemon) {
    let resumed = || -> Result<()> {
        for (proposal, chat) in d.store.answers_under_way()? {
            take_back(d, &proposal, &chat)?;
        }
        Ok(())
    };
    if let Err(error) = resumed() {
        tracing::warn!(%error, "could not take back the answers to routines' proposals");
    }
}

/// A run deleted for good proposes nothing more: the next one no longer waits for it.
pub(crate) fn chat_deleted(d: &Daemon, chat: &str) -> Result<()> {
    if d.store.withdraw_proposal(chat)?
        && let Some(routine) = d.store.routine_of_run(chat)?
    {
        show(d, &routine);
    }
    Ok(())
}

/// Gives the run the user's answer: a yes, or a no when it works or has something to undo.
async fn tell(
    d: &Arc<Daemon>,
    proposal: &RoutineProposal,
    accepted: bool,
    note: Option<&str>,
) -> Result<()> {
    let (said, instructions) = if accepted {
        (
            proposal.what.yes.as_deref().unwrap_or("Yes, do it"),
            ACCEPTED,
        )
    } else {
        let said = proposal.what.no.as_deref().unwrap_or("No");
        let chat = d.chats.resolve(&proposal.chat_id)?;
        if d.chats.chat_settled(&chat, true)?
            && !d.chats.agent_busy(&chat)?
            && !left_something(d, &chat).await
        {
            let note = note.map(|note| format!(": {note}")).unwrap_or_default();
            let said = format!("The user answered “{said}”{note}. It will not be proposed again.");
            d.chats.notice(&chat, NoticeLevel::Info, said);
            return Ok(());
        }
        (said, UNDO)
    };
    let chat = d.chats.reopen(&proposal.chat_id)?;
    // Held up, it would not be known to have failed: the answer is given once it can be sent.
    if !d.chats.hands_over_now(&chat.id) {
        return Err(Error::Conflict(
            "its conversation still waits for a command or a message of yours: answer once it is done"
                .into(),
        ));
    }
    let note = note.map(|note| format!("\n{note}")).unwrap_or_default();
    d.chats
        .send(&chat.id, &format!("{said}{note}\n\n---\n{instructions}"))
        .await?;
    Ok(())
}

/// Whether a message of a run's chat is the user's answer to what it proposed.
pub(crate) fn is_answer(text: &str) -> bool {
    text.ends_with(ACCEPTED) || text.ends_with(UNDO)
}

/// Whether the run left changes or commits in its worktrees: unknown counts, to be undone.
async fn left_something(d: &Daemon, chat: &ChatInfo) -> bool {
    let git = crate::git::Git::new(d.shell_env.clone());
    let Ok(trees) = d.store.worktrees_of(&chat.workspace_id) else {
        return true;
    };
    for tree in trees {
        if tree.removed {
            continue;
        }
        let path = std::path::Path::new(&tree.path);
        let status = git.run(path, &["status", "--porcelain"]).await;
        let clean = status.is_ok_and(|out| out.trim().is_empty())
            && git.unpushed_commits(path).await.is_ok_and(|n| n == 0);
        if !clean {
            return true;
        }
    }
    false
}

/// What a call of the user's own writes in a chat.
pub(crate) enum Wrote {
    /// A message, or the chat itself: they direct its agent. Where the call's result names it.
    Message(&'static str),
    /// An answer to a question of its agent.
    Answer,
}

pub(crate) fn written_by(call: &ClientCall) -> Option<Wrote> {
    match call {
        // A guest's suggestion the user lets through is not their own word.
        ClientCall::ChatSend(sent) | ClientCall::ChatSendConfirmed(sent)
            if sent.suggestion.is_some() =>
        {
            None
        }
        ClientCall::ChatSend(_) | ClientCall::ChatSendConfirmed(_) | ClientCall::ChatCreate(_) => {
            Some(Wrote::Message("/id"))
        }
        ClientCall::WorkspaceCreate(_) => Some(Wrote::Message("/chat/id")),
        ClientCall::ChatRespond(RespondParams {
            response: RequestResponse::Answer { .. },
            ..
        }) => Some(Wrote::Answer),
        _ => None,
    }
}

/// The user wrote in a chat, once the call that did is answered. While a run proposes a change,
/// only an answer settles it, which they may just have given there. Otherwise they direct its
/// agent from then on: it is guarded no more.
pub(crate) fn user_wrote(d: &Daemon, wrote: Wrote, answered: &Value) {
    let (at, directs) = match wrote {
        Wrote::Message(at) => (at, true),
        Wrote::Answer => ("/id", false),
    };
    let Some(key) = answered.pointer(at).and_then(Value::as_str) else {
        return;
    };
    let noted = || -> Result<()> {
        if d.store.note_user_wrote(key)? || !directs {
            return Ok(());
        }
        if let Some(chat) = d.store.chat(key)?
            && run_behind(d, &chat)?.is_some()
        {
            lift(d, &chat.id)?;
        }
        Ok(())
    };
    if let Err(error) = noted() {
        tracing::warn!(%error, chat = key, "could not lift the guard of a routine's run");
    }
}

/// The run a chat works for: itself; for a chat an agent started in the routine's workspace, or in
/// a child of it, the run that delegated to it, or the one of that moment, itself before any. None
/// for the chat that writes the routine, and where no routine runs.
fn run_behind(d: &Daemon, chat: &ChatInfo) -> Result<Option<String>> {
    for own in [Some(&chat.id), chat.parent_chat.as_ref()]
        .into_iter()
        .flatten()
    {
        if d.store.routine_of_run(own)?.is_some() {
            return Ok(Some(own.clone()));
        }
    }
    let mut workspace = (chat.kind != ChatKind::Design).then(|| chat.workspace_id.clone());
    while let Some(id) = workspace {
        if let Some((refines, run)) = d.store.routine_at(&id, &chat.created_at)? {
            let works_for = run.unwrap_or_else(|| chat.id.clone());
            return Ok((refines.as_deref() != Some(&chat.id)).then_some(works_for));
        }
        workspace = d.store.find_workspace(&id)?.and_then(|row| row.parent_id);
    }
    Ok(None)
}

/// What a run's chat is guarded by, and one an agent started for it: none for any other chat.
pub async fn guard(d: &Daemon, chat: &ChatInfo) -> Option<AutomationGuard> {
    let run = run_behind(d, chat).unwrap_or_else(|error| {
        // Unknown is guarded: a run never sends a change out on a read that failed.
        tracing::warn!(%error, chat = chat.id, "could not tell whether a chat is a routine's run");
        Some(chat.id.clone())
    })?;
    let mut lifted = vec![chat.id.clone()];
    if run != chat.id {
        lifted.push(run);
    }
    let git = crate::git::Git::new(d.shell_env.clone());
    let mut trees = Vec::new();
    for tree in d.store.worktrees_of(&chat.workspace_id).unwrap_or_default() {
        if tree.removed {
            continue;
        }
        let remote = git.base_remote(std::path::Path::new(&tree.path)).await;
        trees.push(GuardedTree {
            base: format!("{remote}/{}", tree.base_branch),
            path: tree.path,
        });
    }
    Some(AutomationGuard {
        protected_branches: crate::reviews::protected_branches(d, &chat.workspace_id),
        trees,
        lifted_by: lifted
            .iter()
            .map(|chat| lifted_by(d, chat).to_string_lossy().into_owned())
            .collect(),
    })
}

/// The answers of the last proposals, for a run not to propose again what was answered.
pub(crate) fn told(d: &Daemon, routine: &str) -> Result<String> {
    let mut text = String::new();
    for row in d.store.answered_proposals(routine)? {
        let answer = match row.accepted {
            Some(true) => "accepted",
            _ => "declined",
        };
        let note = row.note.map(|note| format!(": {note}")).unwrap_or_default();
        text.push_str(&format!(
            "\n- {answer}, “{}”{note}",
            row.proposal.what.title
        ));
    }
    if !text.is_empty() {
        text.insert_str(
            0,
            "\nAlready proposed and answered, the latest first; do not propose these again:",
        );
    }
    Ok(text)
}

fn run_of(d: &Daemon, chat: &str) -> Result<String> {
    d.store.routine_of_run(chat)?.ok_or_else(|| {
        Error::Conflict(
            "only the routine's run itself proposes a change to the user: leave this one in the workspace, and say in your last message what it should propose"
                .into(),
        )
    })
}

fn lifted_by(d: &Daemon, chat: &str) -> PathBuf {
    d.paths.home.join("runs").join(format!("{chat}.lifted"))
}

fn lift(d: &Daemon, chat: &str) -> Result<()> {
    let file = lifted_by(d, chat);
    let written = file
        .parent()
        .map_or(Ok(()), std::fs::create_dir_all)
        .and_then(|()| std::fs::write(&file, ""));
    written.map_err(|error| Error::Internal(error.into()))
}

fn guard_again(d: &Daemon, chat: &str) -> Result<()> {
    match std::fs::remove_file(lifted_by(d, chat)) {
        Err(error) if error.kind() != std::io::ErrorKind::NotFound => {
            Err(Error::Internal(error.into()))
        }
        _ => Ok(()),
    }
}

/// Removes what lifted the guards of chats that are gone.
pub(crate) fn forget_gone(d: &Daemon) {
    let Ok(files) = std::fs::read_dir(d.paths.home.join("runs")) else {
        return;
    };
    for file in files.flatten() {
        let name = file.file_name();
        let chat = name.to_string_lossy();
        let gone = chat
            .strip_suffix(".lifted")
            .is_some_and(|chat| matches!(d.store.chat(chat), Ok(None)));
        if gone {
            let _ = std::fs::remove_file(file.path());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn only_what_the_user_writes_themselves_counts_as_written() {
        let written = |method: &str, params: Value| {
            let call = json!({ "method": method, "params": params });
            written_by(&serde_json::from_value(call).unwrap()).is_some()
        };
        let answers = |response: Value| {
            let asked = json!({ "chat": "c", "request_id": "r", "response": response });
            written("chat.respond", asked)
        };
        assert!(written("chat.send", json!({ "chat": "c", "text": "Yes" })));
        let guest = json!({ "chat": "c", "text": "Yes", "suggestion": "s" });
        assert!(!written("chat.send", guest));
        assert!(answers(
            json!({ "type": "answer", "answers": { "Fix it?": "Yes" } })
        ));
        assert!(!answers(json!({ "type": "allow", "always": false })));
        assert!(!written("chat.reopen", json!({ "chat": "c" })));
    }
}
