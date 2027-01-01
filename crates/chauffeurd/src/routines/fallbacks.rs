//! The models a routine falls back on (docs/adr/routine-fallback-models.md): which one a run starts
//! on, and what becomes of a run whose model can take no more work.
//!
//! It goes on in its own chat, whose conversation the next model takes up. By itself once, and only
//! while it changed nothing in the repos: otherwise it stops there, and the user may send it on.

use std::collections::btree_map::Entry;
use std::collections::{BTreeMap, BTreeSet, HashSet};
use std::path::Path;
use std::sync::Arc;

use chauffeur_protocol::events::{ChatEvent, Event, ModelUnavailable, NoticeLevel};
use chauffeur_protocol::model::{ChatInfo, ChatStatus, LoadoutEntry};
use chauffeur_protocol::routines::{
    RoutineModel, RoutineRun, RoutineRunAgainParams, RoutineSpec, RoutineStop,
};
use rusqlite::{OptionalExtension, params};
use serde::{Deserialize, Serialize};

use super::{LOCK, Services, busy_run, parse, publish, resolve, run_info};
use crate::git::Git;
use crate::models::{ModelRoute, not_offered, used};
use crate::store::Store;
use crate::usage::Spent;
use crate::worktree_sync::canonical;
use crate::{Daemon, Error, Result};

/// One of a routine's models, by its place among them, and why a run is on it rather than on those
/// before.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
struct Step {
    at: usize,
    name: String,
    passed: Vec<String>,
}

/// What becomes of a run between two models, kept for a restart to take it up.
#[derive(Clone, Copy, Debug, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
enum UnderWay {
    /// Its model can take no more work, for this reason: whether it goes on is being decided.
    Stops(ModelUnavailable),
    /// It changes for the model it is on from now on, by itself or because the user said so.
    Changes { by_itself: bool },
}

/// The model of a run whose routine has others to fall back on.
#[derive(Clone, Debug, Default)]
pub(super) struct RunModel {
    on: Step,
    /// Whether it went on by itself with another model already.
    went_on: bool,
    /// The one it can go on with if the user says so, once it stopped, and why it did not by
    /// itself.
    offered: Option<(Step, String)>,
    under_way: Option<UnderWay>,
}

impl Store {
    fn run_model(&self, chat: &str) -> Result<Option<RunModel>> {
        type Row = (String, bool, Option<String>, Option<String>);
        let row: Option<Row> = self.with(|c| {
            c.query_row(
                "SELECT model, went_on, offered, under_way FROM routine_run_models
                 WHERE chat_id = ?1",
                [chat],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )
            .optional()
        })?;
        let Some((on, went_on, offered, under_way)) = row else {
            return Ok(None);
        };
        Ok(Some(RunModel {
            on: serde_json::from_str(&on)?,
            went_on,
            offered: offered.map(|it| serde_json::from_str(&it)).transpose()?,
            under_way: under_way.map(|it| serde_json::from_str(&it)).transpose()?,
        }))
    }

    pub(super) fn set_run_model(&self, chat: &str, model: &RunModel) -> Result<()> {
        let on = serde_json::to_string(&model.on)?;
        let offered = model.offered.as_ref().map(serde_json::to_string);
        let offered = offered.transpose()?;
        let under_way = model.under_way.as_ref().map(serde_json::to_string);
        let under_way = under_way.transpose()?;
        self.with(|c| {
            c.execute(
                "INSERT OR REPLACE INTO routine_run_models
                 (chat_id, model, went_on, offered, under_way) VALUES (?1, ?2, ?3, ?4, ?5)",
                params![chat, on, model.went_on, offered, under_way],
            )
        })?;
        Ok(())
    }

    fn set_under_way(&self, chat: &str, what: Option<UnderWay>) -> Result<()> {
        let what = what.as_ref().map(serde_json::to_string).transpose()?;
        self.with(|c| {
            c.execute(
                "UPDATE routine_run_models SET under_way = ?2 WHERE chat_id = ?1",
                params![chat, what],
            )
        })?;
        Ok(())
    }

    /// The runs something is under way for, by their chat.
    fn runs_under_way(&self) -> Result<Vec<(String, UnderWay)>> {
        let rows: Vec<(String, String)> = self.with(|c| {
            let mut rows = c.prepare(
                "SELECT chat_id, under_way FROM routine_run_models WHERE under_way IS NOT NULL",
            )?;
            rows.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?
                .collect()
        })?;
        let runs = rows.into_iter();
        runs.map(|(chat, what)| Ok((chat, serde_json::from_str(&what)?)))
            .collect()
    }

    /// The routine a chat is a run of, and the file it ran.
    pub(super) fn file_of_run(&self, chat: &str) -> Result<Option<(String, String)>> {
        self.with(|c| {
            c.query_row(
                "SELECT r.routine_id, v.file FROM routine_runs r JOIN routine_versions v
                 ON v.routine_id = r.routine_id AND v.version = r.version WHERE r.chat_id = ?1",
                [chat],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()
        })
    }
}

/// A routine's models in the order they are tried: its own, then the ones it falls back on.
pub(super) fn choices(spec: &RoutineSpec) -> Vec<LoadoutEntry> {
    let own = RoutineModel {
        agent: spec.agent,
        model: spec.model.clone(),
        effort: spec.effort.clone(),
    };
    let entry = |model: &RoutineModel| LoadoutEntry {
        agent: model.agent,
        model: model.model.clone().unwrap_or_default(),
        effort: model.effort.clone(),
        fast: false,
    };
    std::iter::once(&own)
        .chain(&spec.fallbacks)
        .map(entry)
        .collect()
}

/// The model a run starts on, the first of its routine's that is available, and what to keep of
/// that choice. A routine with none to fall back on starts on its own, whatever is known of it.
pub(super) async fn first(
    d: &Arc<Daemon>,
    spec: &RoutineSpec,
    services: &mut Services,
) -> Result<(LoadoutEntry, ModelRoute, Option<RunModel>)> {
    let mut choices = choices(spec);
    if spec.fallbacks.is_empty() {
        return Ok((choices.swap_remove(0), ModelRoute::Ordinary, None));
    }
    let silent = services.silent(d, &choices).await?;
    let found = d.models.first_available(d, &choices, &silent).await;
    let found = found.map_err(|why| {
        Error::Unavailable(format!(
            "none of its models is available: {}",
            why.join(", ")
        ))
    })?;
    let route = ModelRoute::Selected(used(&found.name, &found.passed));
    let on = Step {
        at: found.at,
        name: found.name,
        passed: found.passed,
    };
    let kept = RunModel {
        on,
        ..Default::default()
    };
    Ok((choices.swap_remove(kept.on.at), route, Some(kept)))
}

/// What the repos hold as a run starts, to be kept with it (`untouched`); none when it cannot be
/// read.
pub(super) async fn before(d: &Daemon, workspace: &str) -> Option<String> {
    let work = work_of(d, workspace).await;
    work.and_then(|work| Ok(serde_json::to_string(&work)?)).ok()
}

/// Whether a run changed nothing in the repos since it started: not when that cannot be told.
pub(super) async fn untouched(d: &Daemon, chat: &ChatInfo) -> Result<bool> {
    let Some(before) = d.store.run_result(&chat.id)?.before else {
        return Ok(false);
    };
    let changed = changed(d, &chat.workspace_id, &before).await;
    Ok(!changed.unwrap_or(true))
}

/// What a run may change in the repos, as it is at some moment.
#[derive(Serialize, Deserialize)]
struct Work {
    /// The moment, in Unix seconds.
    at: i64,
    /// What each worktree of its workspace is at, and the workspaces made under it.
    own: BTreeMap<String, String>,
    /// The local branches of each clone, with their commits: every workspace of the repo has them.
    branches: BTreeMap<String, BTreeMap<String, String>>,
}

async fn work_of(d: &Daemon, workspace: &str) -> Result<Work> {
    let git = Git::new(d.shell_env.clone());
    let mut work = Work {
        at: chrono::Utc::now().timestamp(),
        own: BTreeMap::new(),
        branches: BTreeMap::new(),
    };
    for tree in d.store.worktrees_of(workspace)? {
        if tree.removed {
            continue;
        }
        let path = Path::new(&tree.path);
        work.own.insert(tree.path.clone(), git.state(path).await?);
        if let Entry::Vacant(unread) = work.branches.entry(tree.clone_path) {
            unread.insert(git.local_branches(path).await?);
        }
    }
    for child in d.store.list_workspaces()? {
        if child.parent_id.as_deref() == Some(workspace) {
            work.own.insert(child.id, String::new());
        }
    }
    Ok(work)
}

/// Whether a run changed the repos since `before`, a branch that nothing tells is another
/// workspace's included.
async fn changed(d: &Daemon, workspace: &str, before: &str) -> Result<bool> {
    let before: Work = serde_json::from_str(before)?;
    let now = work_of(d, workspace).await?;
    if now.own != before.own {
        return Ok(true);
    }
    for (clone, branches) in &now.branches {
        let Some(were) = before.branches.get(clone) else {
            return Ok(true);
        };
        let names = were.keys().chain(branches.keys());
        let moved = names.filter(|name| were.get(*name) != branches.get(*name));
        let moved: BTreeSet<String> = moved.cloned().collect();
        if !moved.is_empty() && !moved_by_others(d, workspace, clone, before.at, moved).await? {
            return Ok(true);
        }
    }
    Ok(false)
}

/// Whether other workspaces, or the user in their own clone, made, moved or deleted all these
/// branches since `at`. Each is told by a worktree outside this workspace: one that is on it, or
/// was since, or that Chauffeur had there until it was archived since.
async fn moved_by_others(
    d: &Daemon,
    workspace: &str,
    clone: &str,
    at: i64,
    mut moved: BTreeSet<String>,
) -> Result<bool> {
    for other in d.store.list_workspaces()? {
        let left = other.archived_at.as_deref();
        let left = left.and_then(|left| chrono::DateTime::parse_from_rfc3339(left).ok());
        if other.id == workspace || left.is_some_and(|left| left.timestamp() < at) {
            continue;
        }
        for tree in d.store.worktrees_of(&other.id)? {
            if tree.clone_path == clone {
                moved.remove(&tree.branch);
            }
        }
    }
    let git = Git::new(d.shell_env.clone());
    let home = canonical(Path::new(&d.workspaces.row(workspace)?.path));
    let mut others = git.worktree_list(Path::new(clone)).await?;
    others.retain(|other| !canonical(&other.path).starts_with(&home));
    for branch in others.iter().filter_map(|other| other.branch.as_ref()) {
        moved.remove(branch);
    }
    for other in others {
        if moved.is_empty() {
            break;
        }
        // One whose folder is gone tells nothing.
        let since = git.branches_since(&other.path, at).await;
        for branch in since.unwrap_or_default() {
            moved.remove(&branch);
        }
    }
    Ok(moved.is_empty())
}

/// Whether a run whose model can take no more work may go on with another: `go_on` then decides,
/// and its chat shows it at work meanwhile. Never a chat the user took up.
pub(crate) fn may_go_on(d: &Daemon, chat: &str) -> bool {
    let may = || -> Result<bool> {
        let Some(model) = d.store.run_model(chat)? else {
            return Ok(false);
        };
        let Some((_, file)) = d.store.file_of_run(chat)? else {
            return Ok(false);
        };
        // One that proposes a change waits for the user, whatever its agent is at.
        Ok(model.on.at < parse(&file)?.fallbacks.len()
            && !d.store.proposes(chat)?
            && !taken_up(d, chat)?)
    };
    may().unwrap_or_else(|error| {
        tracing::warn!(%error, chat, "could not tell whether a run may go on with another model");
        false
    })
}

/// Whether someone wrote in a run's chat since its prompt, for at once or for later, which makes it
/// a conversation. What Chauffeur tells it is no one's word (the answer of a chat it delegated to, a
/// pull request merged or in conflict), and the user's answer to its proposal sends it on.
pub(crate) fn taken_up(d: &Daemon, chat: &str) -> Result<bool> {
    if !d.store.queue_of(chat)?.is_empty() {
        return Ok(true);
    }
    let mut said = d.store.last_events_of_type(chat, "user_message", 1_000)?;
    said.pop();
    Ok(said.into_iter().any(|said| match said.event {
        Event::Chat {
            event:
                ChatEvent::UserMessage {
                    text,
                    delegated_answer: None,
                    merged_pr: None,
                    conflicting_prs: None,
                    released_prs: None,
                    answers_to: None,
                    ..
                },
            ..
        } => !crate::proposals::is_answer(&text),
        _ => false,
    }))
}

const WENT_ON: &str = "Chauffeur: the model this run was on can take no more work, so you take the run up, as the user chose for that case. It has changed nothing in the repos. Go on from where it stopped, to the end of what it was asked. What it did elsewhere, a message sent or a ticket created, is done: look before you do it again.";
const SENT_ON: &str = "Chauffeur: the model this run was on can take no more work, so the user has you take the run up. It may have left changes in the repos: see what state they are in first. Then go on from where it stopped, to the end of what it was asked. What it did elsewhere, a message sent or a ticket created, is done: look before you do it again.";

/// A run stopped because its model can take no more work: it goes on with the next one that can, or
/// stops there.
pub(crate) fn go_on(d: &Arc<Daemon>, chat: &str, cause: ModelUnavailable) {
    // What waited in its chat may have had its agent try again, for nothing, before that is
    // decided: it is, once.
    let model = d.store.run_model(chat).ok().flatten();
    let deciding = |model: RunModel| matches!(model.under_way, Some(UnderWay::Stops(_)));
    if !model.is_some_and(deciding) {
        settle(d, chat, UnderWay::Stops(cause));
    }
}

/// The runs between two models: a turn cut there is not resumed on the one that gave out.
pub(crate) fn between_models(d: &Daemon) -> HashSet<String> {
    let runs = d.store.runs_under_way().unwrap_or_else(|error| {
        tracing::warn!(%error, "could not read which runs change models");
        Vec::new()
    });
    // It shows at work meanwhile, or still stopped when the user has just sent it on.
    let between = |chat: &str| {
        let chat = d.store.chat(chat).ok().flatten();
        chat.is_some_and(|chat| match chat.status {
            ChatStatus::Starting => true,
            ChatStatus::Idle => chat.last_turn_error.is_some(),
            _ => false,
        })
    };
    let runs = runs.into_iter().map(|(chat, _)| chat);
    runs.filter(|chat| between(chat)).collect()
}

/// At daemon start: takes up these runs where the last one left them between two models.
pub(crate) fn take_up(d: &Arc<Daemon>, runs: &HashSet<String>) {
    let under_way = d.store.runs_under_way().unwrap_or_else(|error| {
        tracing::warn!(%error, "could not read which runs change models");
        Vec::new()
    });
    for (chat, what) in under_way {
        if runs.contains(&chat) {
            settle(d, &chat, what);
        } else if let Err(error) = d.store.set_under_way(&chat, None) {
            tracing::warn!(%error, chat, "could not forget that a run changed models");
        }
    }
}

/// Carries out what is under way for a run, in the background, its chat showing it at work until
/// then.
fn settle(d: &Arc<Daemon>, chat: &str, what: UnderWay) {
    if let Err(error) = d.store.set_under_way(chat, Some(what)) {
        tracing::warn!(%error, chat, "a restart would not take up a run between two models");
    }
    let (d, chat) = (d.clone(), chat.to_string());
    tokio::spawn(async move {
        let went_on = match what {
            UnderWay::Stops(cause) => Box::pin(next(&d, &chat, cause)).await,
            UnderWay::Changes { by_itself } => Box::pin(change_again(&d, &chat, by_itself)).await,
        };
        // The next daemon takes it up.
        if d.shutdown.is_cancelled() {
            return;
        }
        if let Err(error) = &went_on {
            tracing::warn!(%error, chat, "could not go on with a run on another model");
        }
        if !matches!(went_on, Ok(true)) {
            d.chats.run_stopped(&chat);
        }
        let shown = d.store.set_under_way(&chat, None).and_then(|()| {
            let run = d.store.file_of_run(&chat)?;
            run.map(|(routine, _)| publish(&d, &routine)).transpose()
        });
        if let Err(error) = shown {
            tracing::warn!(%error, chat, "could not show what became of a run");
        }
    });
}

/// The change a restart cut, once more.
async fn change_again(d: &Arc<Daemon>, id: &str, by_itself: bool) -> Result<bool> {
    let gone = || Error::not_found(format!("run {id}"));
    let (_, file) = d.store.file_of_run(id)?.ok_or_else(gone)?;
    let model = d.store.run_model(id)?.ok_or_else(gone)?;
    let chat = d.chats.current(id)?;
    send_on(d, &chat, &model, &choices(&parse(&file)?), by_itself).await?;
    Ok(true)
}

/// True when the run goes on.
async fn next(d: &Arc<Daemon>, id: &str, cause: ModelUnavailable) -> Result<bool> {
    let gone = || Error::not_found(format!("run {id}"));
    let (_, file) = d.store.file_of_run(id)?.ok_or_else(gone)?;
    let mut model = d.store.run_model(id)?.ok_or_else(gone)?;
    let chat = d.chats.current(id)?;
    let choices = choices(&parse(&file)?);
    let rest = model.on.at + 1;
    // It reads the plans again: which limit is reached shows from then on.
    let remaining = &choices[rest..];
    let silent = Services::default().silent(d, remaining).await?;
    let found = d.models.first_available(d, remaining, &silent).await;
    let why = why(d, &choices[model.on.at], &model.on.name, cause);
    let mut passed = model.on.passed.clone();
    passed.push(why.clone());
    passed.extend(match &found {
        Ok(found) => found.passed.clone(),
        Err(others) => others.clone(),
    });
    let mut told = HashSet::new();
    passed.retain(|why| told.insert(why.clone()));
    let Ok(found) = found else {
        let said = format!(
            "{}. No other model of this automation is available.",
            passed.join(", ")
        );
        d.chats.notice(&chat, NoticeLevel::Warning, said);
        return Ok(false);
    };
    let step = Step {
        at: rest + found.at,
        name: found.name,
        passed,
    };
    let changed = !untouched(d, &chat).await?;
    if changed || model.went_on {
        let had = match changed {
            true => "made changes, so it did not go on by itself",
            false => "changed models once, so it did not go on by itself again",
        };
        let because = format!("This run had already {had}.");
        let said = format!("{why}. {because}");
        d.chats.notice(&chat, NoticeLevel::Warning, said);
        model.offered = Some((step, because));
        d.store.set_run_model(id, &model)?;
        return Ok(false);
    }
    let model = RunModel {
        on: step,
        went_on: true,
        ..model
    };
    send_on(d, &chat, &model, &choices, true).await?;
    Ok(true)
}

/// Goes on with a run on the model it is now to be on, by itself or because the user said so.
async fn send_on(
    d: &Arc<Daemon>,
    chat: &ChatInfo,
    model: &RunModel,
    choices: &[LoadoutEntry],
    by_itself: bool,
) -> Result<()> {
    let changes = RunModel {
        under_way: Some(UnderWay::Changes { by_itself }),
        ..model.clone()
    };
    d.store.set_run_model(&chat.id, &changes)?;
    let said = used(&model.on.name, &model.on.passed);
    let to = &choices[model.on.at];
    let prompt = if by_itself { WENT_ON } else { SENT_ON };
    d.chats
        .go_on_with(&chat.id, to, said, Some(prompt), by_itself)
        .await
}

/// Why the model a run was on can take no more work, as the user reads it: which limit, when the
/// plan's reading tells.
fn why(d: &Daemon, on: &LoadoutEntry, name: &str, cause: ModelUnavailable) -> String {
    let agent = on.agent;
    match cause {
        ModelUnavailable::UsageLimit => match d.usage.spent(agent) {
            Some(Spent::Limit(label, _)) => Spent::Limit(label, 100.0).said(agent),
            _ => format!("{}'s usage limit is reached", agent.short_name()),
        },
        ModelUnavailable::SignedOut => Spent::SignedOut.said(agent),
        ModelUnavailable::NotOffered => not_offered(agent, name),
        ModelUnavailable::Overloaded => {
            format!("{}'s service is not available", agent.short_name())
        }
    }
}

/// Whether a run waits for the user to send it on with another model, or is on its way there:
/// nothing else resumes it.
pub(crate) fn waits_to_be_sent_on(d: &Daemon, chat: &ChatInfo) -> Result<bool> {
    let model = d.store.run_model(&chat.id)?;
    Ok(model.is_some_and(|model| model.under_way.is_some() || offered(&model, chat).is_some()))
}

/// Whether a run that stopped can be sent on by the user with another model.
pub(super) fn offers_another(d: &Daemon, chat: &ChatInfo) -> Result<bool> {
    let model = d.store.run_model(&chat.id)?;
    Ok(model.is_some_and(|model| offered(&model, chat).is_some()))
}

/// The model a run waits to go on with: only while the turn that stopped it is its last.
fn offered<'a>(model: &'a RunModel, chat: &ChatInfo) -> Option<&'a (Step, String)> {
    let stopped = chat.last_turn_error.is_some();
    model.offered.as_ref().filter(|_| stopped)
}

/// What a run says of its model, and of the one it can go on with once it stopped.
pub(super) fn said(d: &Daemon, chat: &ChatInfo) -> Result<(Option<String>, Option<RoutineStop>)> {
    let Some(model) = d.store.run_model(&chat.id)? else {
        return Ok((None, None));
    };
    let fallback = used(&model.on.name, &model.on.passed);
    let Some((step, why)) = offered(&model, chat) else {
        return Ok((fallback, None));
    };
    let file = d.store.file_of_run(&chat.id)?;
    let spec = file.map(|(_, file)| parse(&file)).transpose()?;
    let next = spec.and_then(|spec| spec.fallbacks.into_iter().nth(step.at - 1));
    let why = why.clone();
    Ok((fallback, next.map(|next| RoutineStop { why, next })))
}

/// The user sends on the last run, stopped for lack of its model, with the one it was offered.
pub async fn run_again(d: &Arc<Daemon>, params: RoutineRunAgainParams) -> Result<RoutineRun> {
    let _guard = LOCK.lock().await;
    let row = resolve(d, &params.routine)?;
    let last = d.store.routine_runs(&row.id)?.into_iter().next();
    let Some(run) = last.filter(|run| run.chat_id == params.chat) else {
        return Err(Error::Conflict(
            "another run started since: only the last one can go on".into(),
        ));
    };
    let gone = || Error::not_found(format!("run {}", run.chat_id));
    let chat = d.store.chat(&run.chat_id)?.ok_or_else(gone)?;
    let (_, file) = d.store.file_of_run(&run.chat_id)?.ok_or_else(gone)?;
    let stopped = d.store.run_model(&run.chat_id)?.unwrap_or_default();
    let Some((on, _)) = offered(&stopped, &chat).cloned() else {
        return Err(Error::Conflict(
            "this run does not wait for another model".into(),
        ));
    };
    if busy_run(d, &row)?.is_some_and(|busy| busy != run.chat_id) {
        return Err(Error::Conflict(
            "an earlier run still works or waits for you: answer or stop it first".into(),
        ));
    }
    let choices = choices(&parse(&file)?);
    let chat = d.chats.reopen(&chat.id)?;
    let model = RunModel {
        on,
        offered: None,
        ..stopped.clone()
    };
    if let Err(error) = send_on(d, &chat, &model, &choices, false).await {
        // It waits for the user again.
        d.store.set_run_model(&chat.id, &stopped)?;
        publish(d, &row.id)?;
        return Err(error);
    }
    d.store.set_under_way(&chat.id, None)?;
    publish(d, &row.id)?;
    run_info(d, run, false, true)
}

#[cfg(test)]
mod tests {
    use super::super::{Row, RunRow, now, results::RunResult};
    use super::*;
    use chauffeur_protocol::routines::{RoutineState, RoutineTrigger};

    #[test]
    fn a_deleted_routine_leaves_nothing_of_its_runs() {
        let store = Store::open_in_memory().unwrap();
        let row = Row {
            id: "r".into(),
            workspace_id: "w".into(),
            refine_chat: None,
            source_chat: None,
            state: RoutineState::Draft,
            version: 1,
            checked_until: None,
            error: None,
            created_at: now(),
        };
        store.insert_routine(&row, "name = 'r'").unwrap();
        let run = RunRow {
            chat_id: "c".into(),
            version: 1,
            trigger: RoutineTrigger::Manual,
            started_at: now(),
        };
        store.insert_routine_run("r", &run).unwrap();
        store.set_run_model("c", &RunModel::default()).unwrap();
        let keep = |result: &mut RunResult| result.before = Some("{}".into());
        store.change_run_result("c", keep).unwrap();
        store.delete_routine("r").unwrap();
        assert!(store.run_model("c").unwrap().is_none());
        assert!(store.run_result("c").unwrap().before.is_none());
    }
}
