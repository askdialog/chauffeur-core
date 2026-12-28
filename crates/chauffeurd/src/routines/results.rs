//! How a run went (docs/adr/a-run-says-what-it-did.md): what its agent says of it (`finish_run`), and
//! where it stands, which everyone who shows or tells of a run reads from here.
//!
//! A run that was held up is taken up again by itself: one whose agent did not start, a little
//! later each time; one that went without a login, once the user has logged in. In its own
//! conversation, while it changed nothing in the repos and before the next run starts.

use std::sync::{Arc, Mutex};

use chauffeur_protocol::client::LoginSessionState;
use chauffeur_protocol::events::{
    ChatEvent, Event, EventEnvelope, NoticeLevel, RoutineNotification,
};
use chauffeur_protocol::model::{ChatInfo, ChatStatus, LoadoutEntry, TurnOutcome};
use chauffeur_protocol::routines::{
    RoutineNotifications, RoutineRun, RoutineRunState, RoutineState, RunLogin, RunOutcome,
};
use chrono::{DateTime, Duration, Local, Utc};
use rusqlite::{OptionalExtension, params};
use serde::{Deserialize, Serialize};

use super::{Row, Services, fallbacks, next_occurrence, now, parse, parse_instant, rfc3339};
use crate::proposals::LINE_MAX;
use crate::store::Store;
use crate::{Daemon, Error, Result};

/// How long after each failed start what did not start is tried again, in minutes.
pub(crate) const AGAIN_AFTER: [i64; 3] = [2, 10, 30];
/// How often a login that a run waits for is looked at, for one made outside Chauffeur.
const LOOK_EVERY: Duration = Duration::minutes(10);

/// What every run is told, whatever its prompt says.
pub(super) const RULE: &str = "End the run with `finish_run`, your last step: `done` when you did all that is asked above, even with nothing to report; `partial` when you left a part out; `blocked` when you could not do the work and need the user. With one sentence for the user, in their language: what came of it, or what is missing. A change you propose says it for you. When `chauffeur session ensure` says that a login does not hold, leave out only what needs it, without working around it.";

const LOGGED_IN: &str = "Chauffeur: the user has now logged in to what this run went without. Go on with what you left out for lack of it, to the end of what the run was asked. What you did already is done, a message sent or a ticket created included: do not do it again. Then call `finish_run` again.";

/// What is kept of a run beside its conversation.
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(default)]
pub(super) struct RunResult {
    said: Option<Said>,
    /// What the repos held as it started (`fallbacks::Work`); none when it could not be read.
    pub(super) before: Option<String>,
    /// How many failed starts it retried.
    tries: usize,
    /// It is taken up no more: its automation was paused, or it had changed something.
    let_go: bool,
    /// The last event there was as its agent was last started: what it did since comes after.
    since: i64,
    /// The login follow-up, if already sent. Startup retries reuse the same prompt.
    prompt: Option<String>,
    /// When its agent, which did not start, is started again.
    again_at: Option<String>,
    /// The logins it goes without, until the user has logged in.
    pub(super) logins: Vec<RunLogin>,
    /// When these were last looked at.
    looked_at: Option<String>,
    /// Those they have logged in to since: it goes on with the rest once none lacks.
    renewed: Vec<RunLogin>,
    /// It was asked whether it is done in spite of the logins it went without.
    doubted: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
struct Said {
    outcome: RunOutcome,
    summary: String,
    at: String,
}

/// A change reads what is kept and writes it back.
static CHANGING: Mutex<()> = Mutex::new(());

impl Store {
    pub(super) fn run_result(&self, chat: &str) -> Result<RunResult> {
        let kept: Option<String> = self.with(|c| {
            c.query_row(
                "SELECT result FROM routine_run_results WHERE chat_id = ?1",
                [chat],
                |r| r.get(0),
            )
            .optional()
        })?;
        let kept = kept.map(|kept| serde_json::from_str(&kept)).transpose()?;
        Ok(kept.unwrap_or_default())
    }

    pub(super) fn change_run_result(
        &self,
        chat: &str,
        change: impl FnOnce(&mut RunResult),
    ) -> Result<()> {
        let _changing = CHANGING.lock().unwrap();
        let mut result = self.run_result(chat)?;
        change(&mut result);
        let result = serde_json::to_string(&result)?;
        self.with(|c| {
            c.execute(
                "INSERT OR REPLACE INTO routine_run_results (chat_id, result) VALUES (?1, ?2)",
                params![chat, result],
            )
        })?;
        Ok(())
    }
}

/// `finish_run`: how a run went, in place of what it said before.
pub fn finish(d: &Daemon, chat: &str, outcome: RunOutcome, summary: &str) -> Result<()> {
    let routine = d.store.routine_of_run(chat)?.ok_or_else(|| {
        Error::Conflict(
            "only the routine's run itself says how it went: say it in your last message".into(),
        )
    })?;
    let summary = summary.split_whitespace().collect::<Vec<_>>().join(" ");
    match summary.chars().count() {
        0 => return Err(Error::BadRequest("`summary` is empty".into())),
        n if n > LINE_MAX => {
            return Err(Error::BadRequest(format!(
                "`summary` has {n} characters, {LINE_MAX} at most: one sentence, the rest goes in your last message"
            )));
        }
        _ => {}
    }
    let kept = d.store.run_result(chat)?;
    let without = [kept.logins, kept.renewed].concat();
    if outcome == RunOutcome::Done && !without.is_empty() && !kept.doubted {
        d.store
            .change_run_result(chat, |result| result.doubted = true)?;
        return Err(Error::Conflict(format!(
            "this run went without {}. If a part of the work needed it, say `partial` or `blocked` and what is left: the run goes on with it once the user has logged in. If none did, call `finish_run` again with `done`",
            names(&without)
        )));
    }
    d.store.change_run_result(chat, |result| {
        result.said = Some(Said {
            outcome,
            summary,
            at: now(),
        });
        // What it went without was not needed after all.
        if outcome == RunOutcome::Done {
            result.logins.clear();
            result.renewed.clear();
        }
    })?;
    super::publish(d, &routine)?;
    Ok(())
}

/// Whether a chat is a run that has still to say how it went. A change it proposes says it, and
/// what a chat it delegated to answers has it go on.
pub fn owes_result(d: &Daemon, chat: &str) -> Result<bool> {
    Ok(d.store.routine_of_run(chat)?.is_some()
        && d.store.run_result(chat)?.said.is_none()
        && !d.store.proposed(chat)?
        && !awaits_answer(d, chat)?)
}

/// Whether a chat this one delegated to, and does not wait for in its turn, has still to answer it.
fn awaits_answer(d: &Daemon, chat: &str) -> Result<bool> {
    let owing = d.store.chats_owing_an_answer()?;
    Ok(owing
        .iter()
        .any(|child| child.parent_chat.as_deref() == Some(chat)))
}

/// A turn of a chat starts. A run goes on then, whatever held it up, and says again what it leaves
/// out or cannot do.
pub(crate) fn turn_started(d: &Daemon, chat: &str) {
    let goes_on = || -> Result<()> {
        if d.store.routine_of_run(chat)?.is_none() {
            return Ok(());
        }
        d.store.change_run_result(chat, |result| {
            result.again_at = None;
            result.said = result
                .said
                .take()
                .filter(|said| said.outcome == RunOutcome::Done);
        })
    };
    if let Err(error) = goes_on() {
        tracing::warn!(%error, chat, "could not note that a run goes on");
    }
}

/// Where a run stands, for everyone who shows or tells of it: its automation's page, the Inbox, the
/// notifications, the CLI and the phone. `rests`: its agent was given nothing it has still to take
/// up. `last`: no other run started since.
fn state(
    d: &Daemon,
    chat: &ChatInfo,
    result: &RunResult,
    rests: bool,
    last: bool,
) -> Result<RoutineRunState> {
    match chat.status {
        ChatStatus::NeedsInput => return Ok(RoutineRunState::Waits),
        ChatStatus::Starting | ChatStatus::Working => return Ok(RoutineRunState::Works),
        _ if !rests => return Ok(RoutineRunState::Works),
        _ if last && result.again_at.is_some() => return Ok(RoutineRunState::Retries),
        _ if result.again_at.is_some() => return Ok(RoutineRunState::Blocked),
        _ => {}
    }
    Ok(match result.said.as_ref().map(|said| said.outcome) {
        Some(RunOutcome::Blocked) => RoutineRunState::Blocked,
        // Never told as done, even in part, when its last turn failed.
        _ if failed(chat) => RoutineRunState::Failed,
        Some(RunOutcome::Done) => RoutineRunState::Done,
        Some(RunOutcome::Partial) => RoutineRunState::Partial,
        None if d.store.proposed(&chat.id)? => RoutineRunState::Done,
        // What it left at work has it go on once done.
        None if d.chats.running_tasks(&chat.id) > 0 || awaits_answer(d, &chat.id)? => {
            RoutineRunState::Works
        }
        None => RoutineRunState::Undeclared,
    })
}

fn failed(chat: &ChatInfo) -> bool {
    chat.status == ChatStatus::Error || chat.last_turn_error.is_some()
}

/// Whether a run goes on once the user has logged in to what it goes without.
fn waits_for_logins(state: RoutineRunState, result: &RunResult) -> bool {
    use RoutineRunState::{Deleted, Done, Failed};
    !(result.logins.is_empty() && result.renewed.is_empty())
        && !result.let_go
        && result.prompt.is_none()
        && !matches!(state, Done | Failed | Deleted)
}

/// Has a run's line say where it stands and what came of it.
pub(super) fn say(
    d: &Daemon,
    run: &mut RoutineRun,
    chat: Option<&ChatInfo>,
    last: bool,
) -> Result<()> {
    let Some(chat) = chat else {
        run.state = Some(RoutineRunState::Deleted);
        return Ok(());
    };
    let result = d.store.run_result(&chat.id)?;
    let rests = d.chats.chat_settled(chat, true)?;
    let state = state(d, chat, &result, rests, last)?;
    run.state = Some(state);
    match state {
        RoutineRunState::Failed | RoutineRunState::Retries => run.summary = why(d, chat)?,
        RoutineRunState::Done | RoutineRunState::Partial | RoutineRunState::Blocked => {
            if let Some(said) = &result.said {
                run.summary = Some(said.summary.clone());
                run.said_at = Some(said.at.clone());
            }
        }
        _ => {}
    }
    if state == RoutineRunState::Retries {
        run.again_at = result.again_at.clone();
    }
    if last && waits_for_logins(state, &result) {
        run.logins = result.logins;
    }
    Ok(())
}

/// Why a chat's agent failed, or did not start, as it said.
pub(crate) fn why(d: &Daemon, chat: &ChatInfo) -> Result<Option<String>> {
    let turn = chat.last_turn_error.clone();
    if let Some(error) = turn.filter(|error| !error.trim().is_empty()) {
        return Ok(Some(error));
    }
    let notices = d.store.last_events_of_type(&chat.id, "notice", 20)?;
    Ok(notices.into_iter().find_map(|told| match told.event {
        Event::Chat {
            event:
                ChatEvent::Notice {
                    level: NoticeLevel::Error,
                    message,
                    ..
                },
            ..
        } => Some(
            message
                .strip_prefix(crate::chats::COULD_NOT_START)
                .map_or(message.clone(), str::to_string),
        ),
        _ => None,
    }))
}

/// A run's conversation comes to rest, its turn ended as `outcome` or its agent lost: what the user
/// is told of it, as the file it ran says; none for any other chat. `chat` is as it is from then on.
pub(crate) fn rests(
    d: &Daemon,
    chat: &ChatInfo,
    outcome: TurnOutcome,
) -> Result<Option<RoutineNotification>> {
    let Some((routine, file)) = d.store.file_of_run(&chat.id)? else {
        return Ok(None);
    };
    let spec = parse(&file)?;
    if failed(chat) {
        start_again_later(d, chat, &routine)?;
    }
    let result = d.store.run_result(&chat.id)?;
    let state = state(d, chat, &result, true, true)?;
    let tells = match state {
        // Asked for already, for all the automations that wait for it.
        RoutineRunState::Blocked if waits_for_logins(state, &result) => RoutineNotification::Silent,
        RoutineRunState::Blocked => RoutineNotification::Blocked,
        // The user stopped it, or a restart did.
        _ if outcome == TurnOutcome::Interrupted => RoutineNotification::Silent,
        RoutineRunState::Done => RoutineNotification::Finished,
        RoutineRunState::Partial => RoutineNotification::Partial,
        RoutineRunState::Undeclared => RoutineNotification::Undeclared,
        RoutineRunState::Failed => RoutineNotification::Failed,
        // Told once it is over.
        _ => RoutineNotification::Silent,
    };
    // What waits for the user is told, whatever the file says of its other runs.
    let notify = spec.notifications == RoutineNotifications::EveryRun
        || tells == RoutineNotification::Blocked
        || d.store.proposes(&chat.id)?
        || !chat.closed
        || (tells == RoutineNotification::Failed && spec.notify_on_failure);
    Ok(Some(match notify {
        true => tells,
        false => RoutineNotification::Silent,
    }))
}

/// A run that failed before its model answered anything has its agent started again, later each
/// time. Once that was tried enough, or the next run comes first, it is blocked.
fn start_again_later(d: &Daemon, chat: &ChatInfo, routine: &str) -> Result<()> {
    let result = d.store.run_result(&chat.id)?;
    if result.let_go
        || answered(d, chat, result.since)?
        || fallbacks::taken_up(d, &chat.id)?
        || fallbacks::offers_another(d, chat)?
    {
        return Ok(());
    }
    let next = next_run(d, routine)?;
    let at = AGAIN_AFTER
        .get(result.tries)
        .map(|minutes| Local::now() + Duration::minutes(*minutes))
        .filter(|at| next.is_none_or(|next| *at < next));
    let Some(at) = at else {
        let agent = chat.agent.short_name();
        let tried = match result.tries + 1 {
            1 => String::new(),
            times => format!(", after {times} tries"),
        };
        let why = why(d, chat)?.map(|why| format!(": {why}"));
        let summary = format!("{agent} did not start{tried}{}", why.unwrap_or_default());
        return d.store.change_run_result(&chat.id, |result| {
            result.said = Some(Said {
                outcome: RunOutcome::Blocked,
                summary,
                at: now(),
            });
            // Not what it waits for any more.
            result.logins.clear();
            result.renewed.clear();
        });
    };
    d.store.change_run_result(&chat.id, |result| {
        result.again_at = Some(rfc3339(at.with_timezone(&Utc)));
    })
}

/// When the schedule of an active routine runs it next.
fn next_run(d: &Daemon, routine: &str) -> Result<Option<DateTime<Local>>> {
    let row = super::resolve(d, routine)?;
    let (_, spec) = super::spec_of(d, &row)?;
    Ok(
        next_occurrence(&spec.schedule, &Local::now())
            .filter(|_| row.state == RoutineState::Active),
    )
}

/// Whether the model of a run's agent answered anything since. A text that only says the failure
/// again is its agent's own.
fn answered(d: &Daemon, chat: &ChatInfo, since: i64) -> Result<bool> {
    let after = |told: &EventEnvelope| told.seq.is_some_and(|seq| seq > since);
    for kind in ["thinking", "tool_call"] {
        let last = d.store.last_events_of_type(&chat.id, kind, 1)?;
        if last.iter().any(after) {
            return Ok(true);
        }
    }
    let failure = chat.last_turn_error.as_deref().unwrap_or_default().trim();
    let texts = d.store.last_events_of_type(&chat.id, "assistant_text", 2)?;
    Ok(texts.iter().filter(|told| after(told)).any(|told| {
        matches!(
            &told.event,
            Event::Chat { event: ChatEvent::AssistantText { text, .. }, .. } if text.trim() != failure
        )
    }))
}

/// Whether the last run of a routine waits for the user to log in to `login`.
fn is_awaited(d: &Daemon, login: &RunLogin) -> Result<bool> {
    for row in d.store.routines()? {
        let last = super::last_run(d, &row.id)?;
        if last.is_some_and(|run| run.logins.contains(login)) {
            return Ok(true);
        }
    }
    Ok(false)
}

/// The run a chat is, or that delegated to it, when nobody follows it: none once the user takes part
/// in that run.
pub(crate) fn left_alone(d: &Daemon, chat: &str) -> Result<Option<String>> {
    let chat = d.chats.resolve(chat)?;
    for run in std::iter::once(chat.id).chain(chat.parent_chat) {
        if d.store.routine_of_run(&run)?.is_some() {
            return Ok((!fallbacks::taken_up(d, &run)?).then_some(run));
        }
    }
    Ok(None)
}

/// A run found on its way that the user is not logged in to something it needs: it goes without.
pub(crate) fn finds_no_login(d: &Daemon, run: &str, login: RunLogin) -> Result<()> {
    if let Some(routine) = d.store.routine_of_run(run)? {
        let told = goes_without(d, &routine, run, &[login])?;
        super::publish_routine(d, &routine, told)?;
    }
    Ok(())
}

/// Keeps that a run goes without these logins, and says what to tell the user: they are asked once
/// for all the automations that wait for a login (the Inbox), and not again by the next runs as
/// long as they have not logged in.
pub(super) fn goes_without(
    d: &Daemon,
    routine: &str,
    run: &str,
    logins: &[RunLogin],
) -> Result<Option<RoutineNotification>> {
    let before = match d.store.routine_runs(routine)?.into_iter().nth(1) {
        Some(before) => d.store.run_result(&before.chat_id)?.logins,
        None => Vec::new(),
    };
    let mut unasked = Vec::new();
    for login in logins {
        if !before.contains(login) && !is_awaited(d, login)? {
            unasked.push(login);
        }
    }
    d.store.change_run_result(run, |result| {
        for login in logins {
            result.renewed.retain(|renewed| renewed != login);
            if !result.logins.contains(login) {
                result.logins.push(login.clone());
            }
        }
    })?;
    let waits = super::last_run(d, routine)?.is_some_and(|last| {
        let mut unasked = unasked.into_iter();
        unasked.any(|login| last.logins.contains(login))
    });
    Ok(waits.then_some(RoutineNotification::Login))
}

/// A routine was paused: its last run is no longer taken up by itself.
pub(super) fn let_go(d: &Daemon, routine: &str) -> Result<()> {
    match d.store.routine_runs(routine)?.into_iter().next() {
        Some(run) => d.store.change_run_result(&run.chat_id, |result| {
            result.let_go = true;
            result.again_at = None;
        }),
        None => Ok(()),
    }
}

/// Shows a run's routine again: where it stands may have changed.
pub(crate) fn run_changed(d: &Daemon, chat: &str) {
    let show = || -> Result<()> {
        if let Some(routine) = d.store.routine_of_run(chat)? {
            super::publish(d, &routine)?;
        }
        Ok(())
    };
    if let Err(error) = show() {
        tracing::warn!(%error, chat, "could not show where a run stands");
    }
}

/// Whether a run waits for its agent to be started again: nothing else resumes it meanwhile.
pub(crate) fn starts_again(d: &Daemon, chat: &str) -> Result<bool> {
    Ok(d.store.run_result(chat)?.again_at.is_some())
}

/// Takes up the last run of a routine when what held it up is over: it is time to start its agent
/// again, or the user has logged in. `renewed`: a login was just made somewhere.
pub(super) async fn take_up(
    d: &Arc<Daemon>,
    row: &Row,
    now: DateTime<Local>,
    renewed: bool,
    services: &mut Services,
) -> Result<()> {
    let Some(run) = d.store.routine_runs(&row.id)?.into_iter().next() else {
        return Ok(());
    };
    let mut result = d.store.run_result(&run.chat_id)?;
    if result.again_at.is_none() && result.logins.is_empty() && result.renewed.is_empty() {
        return Ok(());
    }
    let Some(chat) = d.store.chat(&run.chat_id)? else {
        return Ok(());
    };
    let rests = d.chats.chat_settled(&chat, true)?;
    let state = state(d, &chat, &result, rests, true)?;
    let looked = result.looked_at.as_deref().and_then(parse_instant);
    let lately = looked.is_some_and(|looked| now - looked < LOOK_EVERY);
    if waits_for_logins(state, &result) && !result.logins.is_empty() && (renewed || !lately) {
        let held = holding(d, &chat.workspace_id, &result.logins).await;
        d.store.change_run_result(&chat.id, |kept| {
            // Those alone: it may have asked for another one meanwhile.
            kept.logins.retain(|login| !held.contains(login));
            kept.renewed.extend(held.iter().cloned());
            kept.looked_at = Some(rfc3339(now.with_timezone(&Utc)));
        })?;
        if !held.is_empty() {
            result = d.store.run_result(&chat.id)?;
            super::publish(d, &row.id)?;
        }
    }
    let (prompt, said) = match state {
        RoutineRunState::Retries => {
            let at = result.again_at.as_deref().and_then(parse_instant);
            if at.is_some_and(|at| at > now) {
                return Ok(());
            }
            let agent = chat.agent.short_name();
            let said = format!("{agent} had not started: Chauffeur starts it again");
            (result.prompt.clone(), said)
        }
        RoutineRunState::Works | RoutineRunState::Waits => return Ok(()),
        _ if result.logins.is_empty() && waits_for_logins(state, &result) => {
            let said = format!("Logged in to {}: the run goes on", names(&result.renewed));
            (Some(LOGGED_IN.to_string()), said)
        }
        _ => return Ok(()),
    };
    // On the model it is on: when that one can take no more work, it goes on with the next one.
    let on = LoadoutEntry {
        agent: chat.agent,
        model: chat.model.clone().unwrap_or_default(),
        effort: chat.effort.clone(),
        fast: chat.fast,
    };
    // Its workspace may be on its way to another machine.
    if super::busy_run(d, row)?.is_some()
        || d.execution.admit(&chat.workspace_id).is_err()
        || !services.answers(d, &on).await?
    {
        return Ok(());
    }
    let own = !chat.closed && !fallbacks::taken_up(d, &chat.id)? && !d.store.proposes(&chat.id)?;
    let goes_on = own && fallbacks::untouched(d, &chat).await?;
    let since = d.store.last_seq()?;
    d.store.change_run_result(&chat.id, |kept| {
        kept.again_at = None;
        if state != RoutineRunState::Retries {
            kept.logins.clear();
            kept.renewed.clear();
            kept.looked_at = None;
        }
        match goes_on {
            true => {
                if state == RoutineRunState::Retries {
                    kept.tries += 1;
                }
                kept.since = since;
                kept.prompt = prompt.clone();
            }
            false => kept.let_go = true,
        }
    })?;
    if goes_on {
        d.chats.notice(&chat, NoticeLevel::Info, said);
        let started = d
            .chats
            .go_on_with(&chat.id, &on, None, prompt.as_deref(), true);
        // Its chat tells of an agent that could not start.
        return Box::pin(started).await;
    }
    if own {
        let said = "This run had already made changes, so it does not go on by itself";
        d.chats.notice(&chat, NoticeLevel::Info, said.into());
        if state == RoutineRunState::Retries {
            d.chats.run_failed_for_good(&chat);
        }
    }
    run_changed(d, &chat.id);
    Ok(())
}

/// Which of these logins hold now, in a run's workspace.
async fn holding(d: &Arc<Daemon>, workspace: &str, logins: &[RunLogin]) -> Vec<RunLogin> {
    let mut held = Vec::new();
    for login in logins {
        let session = d.sessions.check(d, workspace, &login.name).await;
        if session.is_ok_and(|session| session.state == LoginSessionState::Holds) {
            held.push(login.clone());
        }
    }
    held
}

/// "AWS (staging) and Search Console".
fn names(logins: &[RunLogin]) -> String {
    let labels: Vec<&str> = logins.iter().map(|login| login.label.as_str()).collect();
    labels.join(" and ")
}
