//! Chats: rows in the store, sessions in the sidecar. A chat's session is started lazily (first
//! message) and resumed with the agent's own session id after a daemon or sidecar restart.

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Weak};

use anyhow::Context;
use chauffeur_protocol::board::{Board, BoardOp, BoardUpdateParams};
use chauffeur_protocol::client::{
    CommentAuthor, ConfigureChatParams, ContextDetail, ContextUsageResult, CreateChatParams,
    KeepFor, LoginSessionEnsureParams, LoginSessionInfo, QueueItem, SaveRunCommandParams,
    ShellResult, SubagentMessagesParams, SubagentMessagesResult, WithdrawMessageResult,
};
use chauffeur_protocol::events::{
    ChatEvent, CompactionBy, ConflictingPr, ContextCategoryKind, ContextCompaction, ContextUsage,
    DelegatedAnswer, Event, EventEnvelope, ForkPoint, MergedPr, ModelUnavailable, NoticeLevel,
    RegistryEvent, ReleasedPrs, RoutineNotification, TaskKind, TaskStatus, TurnRemedy,
};
use chauffeur_protocol::model::{
    AgentKind, AgentModel, AgentModels, Attachment, BriefState, ChatInfo, ChatKind, ChatProgress,
    ChatStatus, DesignBrief, ImageInput, LoadoutEntry, McpServer, PermissionMode, QueuedMessage,
    RequestResponse, SendMode, SlashCommand, TurnOutcome, UndeliveredMessage, WorkspaceInfo,
    WorkspaceState, WorktreeOrigin,
};
use chauffeur_protocol::sidecar::{
    AgentBriefParams, AgentBriefResult, AgentCommandsParams, AgentCommandsResult, AgentForkParams,
    AgentForkResult, AgentRetitleParams, AgentSubagentMessagesParams, AgentSubagentMessagesResult,
    AgentTitleParams, AgentTitleResult, CloseIdleResult, DelegateTier, McpConnectResult,
    MemoryFoldersParams, MemoryFoldersResult, SessionConfigureParams, SessionContextUsageParams,
    SessionContextUsageResult, SessionInterruptParams, SessionMcpParams, SessionParams,
    SessionRespondParams, SessionSendParams, SessionStartParams, SessionStartResult,
    SessionTaskParams, SessionWithdrawParams, SessionWithdrawResult, SidecarCall,
    ToolAddRepoResult, ToolDelegateChildParams, ToolDelegateParams, ToolDelegateResult,
    ToolDelegateStarted, ToolListReposResult, ToolRepo, ToolSaveRunCommandParams,
    ToolSaveRunCommandResult,
};

use crate::events::Activity;
use crate::models::ModelRoute;
use crate::sidecar::Sidecar;
use crate::store::{WorkspaceRow, now};
use crate::{Daemon, Error, Result, attachments, design};

mod delegated;
mod kept_questions;
mod undelivered;
pub(crate) use delegated::AgentCall;
use undelivered::{Delivery, Lost, Underway};

/// How long a workspace waits for its title before keeping its generated name.
const TITLE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(45);

/// A workspace Chauffeur named is named again from its conversation at its 3rd message from the
/// user, then every 10 (SPEC, "Disk").
const RETITLE_FIRST: u32 = 3;
const RETITLE_EVERY: u32 = 10;

/// How much of a workspace's conversation names it again: a few thousand tokens, quick for Haiku.
const RETITLE_BUDGET: usize = 24_000;

/// How long a design brief may take to write (the sidecar gives up at 2 minutes).
const BRIEF_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(150);

/// The store's key for the tasks running now, by chat: those left at a daemon restart are
/// reported stopped.
const RUNNING_TASKS_KEY: &str = "running_tasks";

/// The store's key for the chats whose cut turn Chauffeur resumed on its own and that have not
/// ended a turn since: cut again, they wait for the user, lest a turn that crashes loop.
const AUTO_RESUMED_KEY: &str = "auto_resumed_chats";

/// What the agent reads when Chauffeur resumes a turn that a restart cut.
const RESUME_PROMPT: &str = "Chauffeur restarted while you were working and cut your turn short: \
the commands and background tasks you had running were killed, and any question or permission \
request you had open went unanswered. Before running anything again, check the state it was left \
in (a command may have run halfway), then carry on with what you were doing.";

/// The store's key prefix, by chat, for the user message a failed turn was last resumed after
/// (`resume_failed_turns`): the same message's turn is resumed once.
const FAILED_RESUME_KEY: &str = "failed_turn_resumed:";

/// The store's key prefix, by chat, for the turn the user last stopped, named by the seq of its
/// `turn_started`: cut before its agent had stopped, it is not resumed (`turns_cut`).
const STOPPED_TURN_KEY: &str = "stopped_turn:";

/// Where a chat's progress is kept between runs (`3/7`), by chat id.
const PROGRESS_KEY: &str = "chat_progress:";

/// Ollama's models run through Codex's Ollama provider (story 52).
const LOCAL_MODELS_RUN_IN_CODEX: &str =
    "local models run in Codex chats: pick Codex, or a hosted model for Claude Code";

/// Ultracode is a setting of Claude Code, which decides whether the chat's model has it.
fn check_ultracode(agent: AgentKind, ultracode: bool) -> Result<()> {
    if ultracode && agent != AgentKind::Claude {
        return Err(Error::BadRequest(format!(
            "{} has no ultracode: choose a Claude model for it",
            agent_name(agent)
        )));
    }
    Ok(())
}

/// Refuses a model the agent cannot run: Ollama's models run in Codex only.
pub(crate) fn check_agent_model(agent: AgentKind, model: Option<&str>) -> Result<()> {
    if agent != AgentKind::Codex && model.is_some_and(crate::ollama::is_local) {
        return Err(Error::BadRequest(LOCAL_MODELS_RUN_IN_CODEX.into()));
    }
    Ok(())
}

pub struct ChatManager {
    daemon: Weak<Daemon>,
    pub sidecar: Sidecar,
    /// Chats whose session runs in the sidecar.
    live: std::sync::Mutex<HashSet<String>>,
    /// Open permission requests and questions, by chat. A background subagent's may come while
    /// no turn runs, and outlive the turn they came in.
    pending: std::sync::Mutex<HashMap<String, HashSet<String>>>,
    /// Chats whose agent runs a turn: between `turn_started` and `turn_ended`. A background
    /// subagent working on its own opens none.
    in_turn: std::sync::Mutex<HashSet<String>>,
    /// Runs that go on (`go_on_with`) and whose agent has not started its turn yet: no message of
    /// theirs tells that one is to come.
    going_on: std::sync::Mutex<HashSet<String>>,
    start_locks: std::sync::Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>,
    /// Serializes message handoffs with provider changes, before either takes the start lock.
    agent_locks: std::sync::Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>,
    /// First messages of chats whose workspace is still being created, by workspace: shown at
    /// once, given to the agent when the workspace is ready (`workspace_ready`).
    first_messages: std::sync::Mutex<HashMap<String, Vec<FirstMessage>>>,
    /// When each chat last did something (an event, a message), since the daemon started.
    activity: std::sync::Mutex<HashMap<String, std::time::Instant>>,
    /// What last kept each idle chat's session open, as logged: logged again only when it changes.
    kept_open: std::sync::Mutex<HashMap<String, Vec<String>>>,
    started: std::time::Instant,
    /// Chats whose session started before their workspace's tickets changed, or busy with a
    /// failed MCP server when the login shell's environment was read again: closed at their next
    /// message while idle, so that the agent resumes with the new briefing and environment.
    stale_briefing: std::sync::Mutex<HashSet<String>>,
    /// Chats told already that their tickets could not be read (once per chat).
    unread_told: std::sync::Mutex<HashSet<String>>,
    /// The agents' tasks running now (between `task_started` and `task_ended`), by chat.
    tasks: std::sync::Mutex<HashMap<String, HashSet<String>>>,
    /// Of those, the subagents running in the background, by chat: each wakes the agent when it
    /// ends, so its chat is not done with its task before (`chat_settled`).
    background_subagents: std::sync::Mutex<HashMap<String, HashSet<String>>>,
    /// The permission mode each chat's agent last reported running in.
    effective_modes: std::sync::Mutex<HashMap<String, PermissionMode>>,
    /// How far each chat's agent is through its plan, as read (kept in the store between runs).
    progress: std::sync::Mutex<HashMap<String, Option<ChatProgress>>>,
    /// The Claude Code tasks each chat's agent made, to count them into its progress.
    plan_tasks: std::sync::Mutex<HashMap<String, crate::plan_progress::Tasks>>,
    /// The MCP servers each chat's agent session last reported, while it runs.
    mcp_servers: std::sync::Mutex<HashMap<String, Vec<McpServer>>>,
    /// The design brief being written for each design chat, by number: only the last one asked
    /// is kept (a Regenerate overtakes the brief still being written).
    brief_runs: std::sync::Mutex<HashMap<String, u64>>,
    /// Chats resumed on their own after a cut turn, until they end a turn (kept in the store).
    auto_resumed: std::sync::Mutex<HashSet<String>>,
    /// The user's shell commands running now (`shell`), by id.
    shells: std::sync::Mutex<HashMap<String, RunningShell>>,
    /// Counts the shell commands that ended, for the messages waiting on some.
    shell_ended: tokio::sync::watch::Sender<u64>,
    /// Each chat's last message sent, which tells the one after it once it was handed to the
    /// agent (its sender dropped): messages reach it in the order they were sent, one waiting for
    /// shell commands holding up those after it.
    deliveries: std::sync::Mutex<HashMap<String, tokio::sync::oneshot::Receiver<()>>>,
    /// By delegated chat, until its next task.
    delegate_waits: std::sync::Mutex<HashMap<String, DelegateWait>>,
    /// Messages logged but not handed to the agent yet, waiting for shell commands or an earlier
    /// message: true once the user took one back (`withdraw_message`), and it is never handed over.
    waiting: std::sync::Mutex<HashMap<String, bool>>,
    /// The messages on their way to their agent, by chat: shown as sent (`undelivered`).
    underway: std::sync::Mutex<HashMap<String, HashMap<String, Underway>>>,
    /// Held while failed turns are being resumed (`resume_failed_turns`): the app may ask twice
    /// at once (its window takes the focus as the network comes back), and a turn resumes once.
    failed_resume_pass: tokio::sync::Mutex<()>,
    /// The agents whose API does not answer, as tests set it; `None` asks them.
    apis_down_override: std::sync::Mutex<Option<Vec<AgentKind>>>,
}

/// A chat whose last turn failed on an error that trying again could cure, not resumed yet for
/// the user's last message.
struct FailedTurn {
    chat: ChatInfo,
    /// The store's key that keeps the user message it was resumed after, and that message.
    key: String,
    asked: i64,
    /// The event that ended it.
    ended: i64,
    error: String,
    /// When the turn ended (RFC 3339).
    failed_at: String,
}

/// How long the check that an agent's API answers may take before a failed turn resumes.
const API_PROBE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(5);
/// How the notice of a chat whose agent did not start begins; why comes after.
pub(crate) const COULD_NOT_START: &str = "could not start the agent: ";

/// A shell command of the user's that runs, and the message that hands it to the agent once it
/// ended: the first one sent while it runs.
struct RunningShell {
    chat_id: String,
    message_id: Option<String>,
}

/// Where the answer to a delegated chat's last task goes (`tool_delegate`).
enum DelegateWait {
    /// To its parent's `delegate` call, whose wait ends when this drops.
    Call {
        _held: tokio::sync::oneshot::Sender<()>,
    },
    /// To its parent as a message: the call waits no longer, or will not when it comes to it.
    Detached,
}

/// Who a message comes from, when the user did not write it in the chat.
#[derive(Debug)]
pub enum Sender {
    User,
    /// The user, whose message has an id already, which it keeps: its client named it
    /// (`chat_sends`), or it waited in the queue.
    Named(String),
    /// A guest's suggestion (story 53), the user sent.
    Guest(CommentAuthor),
    /// A delegated chat's answer, once its parent's turn had ended (story 49).
    DelegatedChat(DelegatedAnswer),
    /// Chauffeur, telling that a pull request of the workspace or of a child of it was merged.
    MergedPr(MergedPr),
    /// Chauffeur, telling that pull requests of the workspace started conflicting with their base.
    ConflictingPrs(Vec<ConflictingPr>),
    /// Chauffeur, telling that a release holds pull requests of the workspace or of a child of it.
    ReleasedPrs(Box<ReleasedPrs>),
    /// The user, whose answer to a question starts again the agent that was cut on it
    /// (`answer_kept`). `closed` closes the question, once the answer is in the log.
    Answer {
        question: String,
        closed: Box<ChatEvent>,
    },
    /// The task of an automation's run, of a review, or of an agent that delegates it (story 49).
    Task,
}

impl Sender {
    fn message_id(&self) -> String {
        match self {
            Sender::Named(id) => id.clone(),
            _ => uuid::Uuid::now_v7().to_string(),
        }
    }

    /// What the agent did not get goes with a message the user sent, and no other: nothing is sent
    /// again by itself.
    fn takes_along(&self) -> Lost<'static> {
        match self {
            Sender::User | Sender::Named(_) | Sender::Guest(_) | Sender::Answer { .. } => {
                Lost::Sure
            }
            Sender::DelegatedChat(_)
            | Sender::MergedPr(_)
            | Sender::ConflictingPrs(_)
            | Sender::ReleasedPrs(_)
            | Sender::Task => Lost::Nothing,
        }
    }

    /// What Chauffeur tells an agent, which nobody asked.
    fn is_news(&self) -> bool {
        matches!(
            self,
            Sender::DelegatedChat(_)
                | Sender::MergedPr(_)
                | Sender::ConflictingPrs(_)
                | Sender::ReleasedPrs(_)
        )
    }
}

/// A delegated chat's parent (story 49): the chat whose agent started it, and its tool call.
struct Delegation {
    chat: String,
    tool_use: Option<String>,
}

/// How often a wait on a chat looks again without an event: a lagging receiver misses some.
const WAIT_RECHECK: std::time::Duration = std::time::Duration::from_secs(5);
/// How long an idle agent may take to start the turn that reads what came: one of its tasks that
/// ended, a message its last turn left unread.
const WAKE_GRACE: std::time::Duration = std::time::Duration::from_secs(20);

struct FirstMessage {
    chat_id: String,
    message: Delivery,
}

impl ChatManager {
    pub fn new(daemon: Weak<Daemon>) -> ChatManager {
        ChatManager {
            sidecar: Sidecar::new(daemon.clone()),
            daemon,
            live: Default::default(),
            pending: Default::default(),
            in_turn: Default::default(),
            going_on: Default::default(),
            start_locks: Default::default(),
            agent_locks: Default::default(),
            first_messages: Default::default(),
            activity: Default::default(),
            kept_open: Default::default(),
            started: std::time::Instant::now(),
            stale_briefing: Default::default(),
            unread_told: Default::default(),
            tasks: Default::default(),
            background_subagents: Default::default(),
            effective_modes: Default::default(),
            progress: Default::default(),
            plan_tasks: Default::default(),
            mcp_servers: Default::default(),
            brief_runs: Default::default(),
            auto_resumed: Default::default(),
            shells: Default::default(),
            shell_ended: tokio::sync::watch::Sender::new(0),
            deliveries: Default::default(),
            delegate_waits: Default::default(),
            waiting: Default::default(),
            underway: Default::default(),
            failed_resume_pass: Default::default(),
            apis_down_override: Default::default(),
        }
    }

    /// How many tasks a chat's agent runs now.
    /// How many tasks run in each chat that has some.
    pub fn tasks_by_chat(&self) -> HashMap<String, u32> {
        self.tasks
            .lock()
            .unwrap()
            .iter()
            .filter(|(_, tasks)| !tasks.is_empty())
            .map(|(chat, tasks)| (chat.clone(), tasks.len() as u32))
            .collect()
    }

    pub fn running_tasks(&self, chat_id: &str) -> u32 {
        self.tasks
            .lock()
            .unwrap()
            .get(chat_id)
            .map_or(0, |tasks| tasks.len() as u32)
    }

    /// Whether a subagent the chat's agent left in the background still works.
    pub fn has_background_subagent(&self, chat_id: &str) -> bool {
        self.background_subagents
            .lock()
            .unwrap()
            .contains_key(chat_id)
    }

    /// A chat as clients see it: with its running tasks and the permission mode its agent runs
    /// in, which only the daemon's memory holds, and its last activity, from the event log.
    fn as_seen(&self, mut chat: ChatInfo) -> ChatInfo {
        chat.running_tasks = self.running_tasks(&chat.id);
        chat.permission_mode_effective =
            self.effective_modes.lock().unwrap().get(&chat.id).copied();
        chat.progress = self.progress_of(&chat.id);
        // A session that ended no longer reaches its servers: none to show or reconnect.
        chat.mcp_servers = if self.is_live(&chat.id) {
            self.mcp_servers
                .lock()
                .unwrap()
                .get(&chat.id)
                .cloned()
                .unwrap_or_default()
        } else {
            Vec::new()
        };
        chat.last_activity_at = match self.d().store.chat_last_event_at(&chat.id) {
            Ok(Some(ts)) => Some(ts),
            _ => Some(chat.created_at.clone()),
        };
        chat.open_requests = self
            .pending
            .lock()
            .unwrap()
            .get(&chat.id)
            .map(|open| open.iter().cloned().collect())
            .unwrap_or_default();
        chat.open_requests.sort_unstable();
        if let Some(underway) = self.underway.lock().unwrap().get(&chat.id) {
            chat.undelivered
                .retain(|message| !underway.contains_key(&message.message_id));
        }
        chat
    }

    fn d(&self) -> Arc<Daemon> {
        self.daemon.upgrade().expect("daemon alive")
    }

    fn progress_of(&self, chat_id: &str) -> Option<ChatProgress> {
        if let Some(progress) = self.progress.lock().unwrap().get(chat_id) {
            return *progress;
        }
        let stored = self
            .d()
            .store
            .kv_get(&format!("{PROGRESS_KEY}{chat_id}"))
            .ok()
            .flatten()
            .and_then(|text| crate::plan_progress::decode(&text));
        self.progress
            .lock()
            .unwrap()
            .insert(chat_id.to_string(), stored);
        stored
    }

    /// The agent's plan moved: clients and colleagues in the Office see the chat's new progress.
    fn set_progress(&self, chat: &ChatInfo, progress: Option<ChatProgress>) {
        let before = self.progress_of(&chat.id);
        if before == progress {
            return;
        }
        self.progress
            .lock()
            .unwrap()
            .insert(chat.id.clone(), progress);
        let d = self.d();
        let key = format!("{PROGRESS_KEY}{}", chat.id);
        let stored = match progress {
            Some(progress) => d
                .store
                .kv_set(&key, &crate::plan_progress::encode(progress)),
            None => d.store.kv_delete(&key),
        };
        if let Err(error) = stored {
            tracing::warn!(%error, "could not keep a chat's progress");
        }
        d.events.registry(RegistryEvent::ChatUpserted {
            chat: self.as_seen(chat.clone()),
        });
        let done = |p: Option<ChatProgress>| p.map_or(0, |p| p.done);
        let steps = done(progress).saturating_sub(done(before));
        if steps > 0 {
            d.events.report(Activity::StepsDone(steps));
        }
    }

    /// A chat by id, or the first open chat of a workspace given by id or slug.
    pub fn resolve(&self, key: &str) -> Result<ChatInfo> {
        let d = self.d();
        if let Some(chat) = d.store.chat(key)? {
            return Ok(self.as_seen(chat));
        }
        let workspace = d.workspaces.row(key)?;
        let chats = d.store.chats_of(&workspace.id)?;
        let first_open = chats.iter().position(|chat| !chat.closed).unwrap_or(0);
        chats
            .into_iter()
            .nth(first_open)
            .map(|chat| self.as_seen(chat))
            .ok_or_else(|| Error::NotFound(format!("{} has no chat yet", workspace.slug)))
    }

    /// A workspace's chats, oldest first; the closed ones only with `all`.
    pub fn list(&self, workspace: &str, all: bool) -> Result<Vec<ChatInfo>> {
        let d = self.d();
        let row = d.workspaces.row(workspace)?;
        Ok(d.store
            .chats_of(&row.id)?
            .into_iter()
            .filter(|chat| all || !chat.closed)
            .map(|chat| self.as_seen(chat))
            .collect())
    }

    pub async fn create(&self, params: CreateChatParams) -> Result<ChatInfo> {
        self.create_first(params, ModelRoute::Ordinary).await
    }

    pub(crate) async fn create_first(
        &self,
        params: CreateChatParams,
        route: ModelRoute,
    ) -> Result<ChatInfo> {
        self.create_in(params, None, None, route).await
    }

    /// Retries an unstarted automatic chat without logging its first message twice: it alone, and
    /// not once the user took it back.
    pub(crate) async fn retry_first_message(
        &self,
        chat_id: &str,
        fallback: &str,
    ) -> Result<ChatInfo> {
        let chat = self.current(chat_id)?;
        if chat.agent_session_id.is_some() || self.is_live(chat_id) {
            return Ok(chat);
        }
        match self.first_message(chat_id)? {
            Some((Some(first), _)) if self.was_taken_back(chat_id, &first)? => Err(
                Error::Conflict("the user took back what its agent was to be asked".into()),
            ),
            // Without a session, its agent read nothing: neither one in doubt, nor one from before
            // Chauffeur kept what an agent did not get.
            Some((Some(first), _)) => {
                self.not_received(chat_id, &first, false);
                self.give_lost(chat_id, Lost::Only(&first)).await
            }
            _ => self.send_task(chat_id, fallback).await,
        }
    }

    /// Whether the user took back what an automatic chat's agent was to be asked.
    pub(crate) fn task_taken_back(&self, chat_id: &str) -> Result<bool> {
        match self.first_message(chat_id)? {
            Some((Some(first), _)) => self.was_taken_back(chat_id, &first),
            _ => Ok(false),
        }
    }

    /// The first message of a chat: its id, none before Chauffeur gave them one, and its text.
    fn first_message(&self, chat_id: &str) -> Result<Option<(Option<String>, String)>> {
        let sent = self
            .d()
            .store
            .events_of_type_after(chat_id, "user_message", 0)?;
        Ok(sent.into_iter().find_map(|sent| match sent.event {
            Event::Chat {
                event:
                    ChatEvent::UserMessage {
                        message_id, text, ..
                    },
                ..
            } => Some((message_id, text)),
            _ => None,
        }))
    }

    fn was_taken_back(&self, chat_id: &str, message_id: &str) -> Result<bool> {
        let taken_back =
            self.d()
                .store
                .events_of_type_after(chat_id, "user_message_withdrawn", 0)?;
        Ok(taken_back.into_iter().any(|taken_back| {
            matches!(taken_back.event, Event::Chat {
                event: ChatEvent::UserMessageWithdrawn { message_id: id }, ..
            } if id == message_id)
        }))
    }

    /// Creates a chat; a delegated chat with its `parent`.
    /// `admitted`: the admission of the operation this creation completes, which a fence
    /// installed meanwhile must not refuse halfway.
    async fn create_in(
        &self,
        params: CreateChatParams,
        parent: Option<Delegation>,
        admitted: Option<&crate::workspace_execution::Admission>,
        route: ModelRoute,
    ) -> Result<ChatInfo> {
        let d = self.d();
        let workspace = d.workspaces.row(&params.workspace)?;
        let _admission = match admitted {
            Some(_) => None,
            None => Some(d.execution.admit(&workspace.id)?),
        };
        // A workspace being created gets its chats at once; their agents start once it is ready.
        let creating = workspace.state == WorkspaceState::Creating;
        if workspace.state != WorkspaceState::Ready && !creating {
            return Err(Error::Conflict(format!(
                "{} is {}",
                workspace.slug,
                workspace.state.as_str()
            )));
        }
        let design = params.kind == Some(ChatKind::Design);
        let source_chat = match params.source_chat.as_deref().filter(|id| !id.is_empty()) {
            Some(_) if !design => {
                return Err(Error::BadRequest(
                    "only a design chat starts from another chat".into(),
                ));
            }
            Some(id) => {
                let source = d
                    .store
                    .chat(id)?
                    .filter(|source| source.workspace_id == workspace.id)
                    .ok_or_else(|| Error::not_found(format!("chat {id} in {}", workspace.slug)))?;
                Some(source)
            }
            None => None,
        };
        // A model named without its agent picks the agent it belongs to; one of another agent than
        // the one asked is refused, never handed to an agent that cannot run it. Listing the
        // catalogs may start an agent: only when a model is named.
        let named = params
            .model
            .as_deref()
            .map(str::trim)
            .filter(|model| !model.is_empty());
        // A routed child already checked its own catalog at creation.
        let owner = match (&route, named) {
            (ModelRoute::Ordinary, Some(model)) => {
                model_owner(&d.models.list(&d, false).await, model)
            }
            _ => None,
        };
        if let (Some(asked), Some(owner), Some(model)) = (params.agent, owner, named)
            && asked != owner
            && !crate::ollama::is_local(model)
        {
            return Err(Error::BadRequest(format!(
                "{model} is a model of {}, not of {}",
                agent_name(owner),
                agent_name(asked)
            )));
        }
        let asked = params.agent.or(owner);
        // A design chat runs on Claude Code unless another agent is asked for.
        let default = if design {
            agent_choice(&d, asked.unwrap_or(AgentKind::Claude))?
        } else {
            default_choice(&d)?
        };
        let agent = asked.unwrap_or(default.agent);
        let chosen = params.model.filter(|m| !m.is_empty());
        // The default model, with its effort and speed, belongs to the default agent.
        let (model, effort, fast) = match chosen {
            None if agent == default.agent => (
                (!default.model.is_empty()).then_some(default.model),
                params.effort.filter(|e| !e.is_empty()).or(default.effort),
                params.fast.unwrap_or(default.fast),
            ),
            model => (
                model,
                params.effort.filter(|e| !e.is_empty()),
                params.fast.unwrap_or(false),
            ),
        };
        check_agent_model(agent, model.as_deref())?;
        let ultracode = params.ultracode.unwrap_or(false);
        check_ultracode(agent, ultracode)?;
        let prompt = params.prompt.filter(|p| !p.trim().is_empty());
        let chat = ChatInfo {
            routine_notification: None,
            id: uuid::Uuid::now_v7().to_string(),
            progress: None,
            tab_position: None,
            workspace_id: workspace.id.clone(),
            agent,
            model,
            effort,
            fast,
            ultracode,
            // A design chat runs in auto mode (accept edits where auto is unavailable), and its
            // writes stay in its own folder whatever the mode (the sidecar's guard and sandbox);
            // an exploration's chats plan, whatever was asked: they change nothing.
            permission_mode: if design {
                PermissionMode::Auto
            } else if workspace.explore {
                PermissionMode::Plan
            } else {
                params.permission_mode.unwrap_or_default()
            },
            title: params
                .title
                .or_else(|| prompt.as_deref().map(title_of))
                .or_else(|| {
                    source_chat
                        .as_ref()
                        .map(|source| design_title(self.label_of(source).as_deref()))
                }),
            status: if creating {
                ChatStatus::Starting
            } else {
                ChatStatus::Idle
            },
            agent_session_id: None,
            created_at: now(),
            running_tasks: 0,
            permission_mode_effective: None,
            closed: false,
            last_activity_at: None,
            mcp_servers: Vec::new(),
            kind: params.kind.unwrap_or_default(),
            source_chat: source_chat.as_ref().map(|source| source.id.clone()),
            // Written in the background from the source chat; a first message sent with the
            // creation goes instead.
            brief: (source_chat.is_some() && prompt.is_none()).then_some(DesignBrief {
                state: BriefState::Writing,
                text: None,
                error: None,
            }),
            parent_tool_use: parent.as_ref().and_then(|p| p.tool_use.clone()),
            parent_chat: parent.map(|p| p.chat),
            forked_from_agent: None,
            brand: None,
            last_turn_error: None,
            open_requests: Vec::new(),
            undelivered: Vec::new(),
        };
        let chat = ChatInfo {
            last_activity_at: Some(chat.created_at.clone()),
            ..chat
        };
        // Being created, it may be ready by now: the chat then starts below.
        let open: &[WorkspaceState] = if creating {
            &[WorkspaceState::Creating, WorkspaceState::Ready]
        } else {
            &[WorkspaceState::Ready]
        };
        if !d.store.insert_chat_while(&chat, open)? {
            // Its creation failed since the workspace was read, and took it away; or its restore.
            let now = d.workspaces.row(&workspace.id)?;
            return Err(Error::Conflict(format!(
                "{} is {}",
                now.slug,
                now.state.as_str()
            )));
        }
        if chat.parent_chat.is_some() {
            d.store.set_user_took_part(&chat.id, false)?;
        }
        d.events
            .registry(RegistryEvent::ChatUpserted { chat: chat.clone() });
        d.workspaces.publish(&workspace.id);
        d.events.report(Activity::ChatCreated);
        if chat.brief.is_some() {
            self.spawn_brief(&chat.id);
        }
        let images = params.images.unwrap_or_default();
        if self.model_unavailable(&chat, &workspace, route, prompt.as_deref(), &images)? {
            return self.current(&chat.id);
        }
        if creating {
            if prompt.is_some() || !images.is_empty() {
                self.hold_first_message(&chat, &workspace, prompt.unwrap_or_default(), &images)?;
            }
            // Ready since it was read: its readiness may have gone by without this chat.
            if d.workspaces.row(&workspace.id)?.state == WorkspaceState::Ready {
                self.workspace_ready(&workspace.id).await;
            }
            return self.current(&chat.id);
        }
        if prompt.is_some() || !images.is_empty() {
            let prompt = prompt.unwrap_or_default();
            // A first message the agent cannot take leaves the chat in error with a notice:
            // the chat itself exists and can be retried.
            return match self
                .send_with(&chat.id, &prompt, &images, SendMode::Steer)
                .await
            {
                Ok(chat) => Ok(chat),
                Err(error) => {
                    tracing::warn!(%error, chat = chat.id, "the first message could not start the agent");
                    self.current(&chat.id)
                }
            };
        }
        Ok(chat)
    }

    /// Sends a user message, starting or resuming the session first if needed. A workspace with
    /// no chat yet gets one.
    pub async fn send(&self, key: &str, text: &str) -> Result<ChatInfo> {
        self.send_with(key, text, &[], SendMode::Steer).await
    }

    /// Whether the chat shows a message of this id, or keeps it for after the agent's turn.
    pub(crate) fn holds(&self, chat_id: &str, message_id: &str) -> Result<bool> {
        let d = self.d();
        if (d.store.queue_of(chat_id)?.iter()).any(|queued| queued.id == message_id) {
            return Ok(true);
        }
        let shown = d.store.events_of_type_after(chat_id, "user_message", 0)?;
        Ok(shown.into_iter().any(|shown| {
            matches!(shown.event, Event::Chat {
                event: ChatEvent::UserMessage { message_id: Some(id), .. }, ..
            } if id == message_id)
        }))
    }

    /// Sends a task no user sent (`Sender::Task`).
    pub(crate) async fn send_task(&self, key: &str, text: &str) -> Result<ChatInfo> {
        self.send_from(key, text, &[], SendMode::Steer, Sender::Task)
            .await
    }

    /// Sends a user message with images, saved in the workspace's notes folder first.
    pub async fn send_with(
        &self,
        key: &str,
        text: &str,
        images: &[ImageInput],
        mode: SendMode,
    ) -> Result<ChatInfo> {
        self.send_from(key, text, images, mode, Sender::User).await
    }

    /// As `send_with`, for a message the user did not write (`Sender`). A guest's suggestion
    /// (story 53): the chat shows who suggested it, the agent reads the text alone; it never
    /// waits in the queue, it steers a running turn.
    pub async fn send_from(
        &self,
        key: &str,
        text: &str,
        images: &[ImageInput],
        mode: SendMode,
        from: Sender,
    ) -> Result<ChatInfo> {
        let mode = if matches!(from, Sender::Guest(_)) {
            SendMode::Steer
        } else {
            mode
        };
        if text.trim().is_empty() && images.is_empty() {
            return Err(Error::BadRequest("the message is empty".into()));
        }
        let d = self.d();
        let chat = match self.resolve(key) {
            Ok(chat) => chat,
            Err(Error::NotFound(_)) if d.store.chat(key)?.is_none() => {
                let workspace = d.workspaces.row(key)?;
                return Box::pin(self.create(CreateChatParams {
                    workspace: workspace.id,
                    agent: None,
                    model: None,
                    effort: None,
                    fast: None,
                    permission_mode: None,
                    prompt: Some(text.to_string()),
                    images: Some(images.to_vec()),
                    ..Default::default()
                }))
                .await;
            }
            Err(error) => return Err(error),
        };
        let _admission = d.execution.admit(&chat.workspace_id)?;
        self.require_native_context(&chat.id)?;
        if chat.status == ChatStatus::Closed {
            return Err(Error::Conflict("this chat's workspace is archived".into()));
        }
        // A message to a chat the user closed puts it back among the tabs.
        if chat.closed {
            self.set_closed(&chat.id, false)?;
        }
        let workspace = d.workspaces.row(&chat.workspace_id)?;
        // A chat opened while a restore ran that failed since: closing it races this message.
        if !matches!(
            workspace.state,
            WorkspaceState::Ready | WorkspaceState::Creating
        ) {
            return Err(Error::Conflict(format!(
                "{} is {}: its chats are read-only",
                workspace.slug,
                workspace.state.as_str()
            )));
        }
        let attachments = if images.is_empty() {
            Vec::new()
        } else {
            attachments::save(&workspace.path, images, attachments::Accept::Files)?
        };
        let message = || QueuedMessage {
            id: from.message_id(),
            text: text.to_string(),
            attachments: attachments.clone(),
            created_at: now(),
        };
        let mut chat = chat;
        // While the workspace is being created, messages wait for the agent to start. Its state
        // is checked again with the write: the creation may have ended since it was read.
        if workspace.state == WorkspaceState::Creating {
            if d.store.queue_push_while_creating(&message(), &chat.id)? {
                self.publish_queue(&chat)?;
                return self.current(&chat.id);
            }
            // A creation that failed took the chat away (not found), a restore that failed left the
            // workspace archived; done, the message goes as to a ready workspace.
            chat = self.current(&chat.id)?;
            let workspace = d.workspaces.row(&chat.workspace_id)?;
            if workspace.state != WorkspaceState::Ready {
                return Err(Error::Conflict(format!(
                    "{} is {}: its chats are read-only",
                    workspace.slug,
                    workspace.state.as_str()
                )));
            }
        }
        let busy = matches!(
            chat.status,
            ChatStatus::Working | ChatStatus::NeedsInput | ChatStatus::Starting
        );
        if mode == SendMode::Queue && busy {
            if !d.store.queue_push(&message(), &chat.id)? {
                return Err(Error::not_found(format!("chat {}", chat.id)));
            }
            self.publish_queue(&chat)?;
            return self.current(&chat.id);
        }
        self.deliver_admitted(&chat, text, attachments, from, _admission, false)
            .await
    }

    /// Hands a message to the agent: it starts a turn, or steers the running one. The chat shows
    /// it at once; while shell commands of the user's run in the chat, or an earlier message waits
    /// for some, the agent gets it once they ended, with their output, and the call does not wait.
    /// `read_now`: an agent at work reads it at once when it gets it.
    async fn deliver_admitted(
        &self,
        chat: &ChatInfo,
        text: &str,
        attachments: Vec<Attachment>,
        from: Sender,
        admission: crate::workspace_execution::Admission,
        read_now: bool,
    ) -> Result<ChatInfo> {
        let d = self.d();
        let chat = self.current(&chat.id)?;
        // Saved while the workspace was created, maybe under the folder name it had then.
        let attachments =
            attachments::moved_to(&d.workspaces.row(&chat.workspace_id)?.path, attachments);
        self.touch(&chat.id);
        let asked = self.keeps_question(&chat);
        let queued = matches!(chat.status, ChatStatus::Working | ChatStatus::NeedsInput) && !asked;
        // Given now, it would start the agent without the answer to its question: it goes with it.
        let held = asked && from.is_news() && !chat.open_requests.is_empty();
        let lost = from.takes_along();
        let message_id = from.message_id();
        let closed = match &from {
            Sender::Answer { closed, .. } => Some((**closed).clone()),
            _ => None,
        };
        let answers = closed.is_some();
        self.name_workspace_from(&chat.workspace_id, text);
        if !from.is_news()
            && let Err(error) = d.store.count_turn(&chat.workspace_id)
        {
            tracing::warn!(%error, workspace = chat.workspace_id, "could not count the message");
        }
        if chat.brief.is_some() {
            self.drop_brief(&chat.id)?;
        }
        let since = self.last_seq(&chat.id, "user_message")?;
        self.track(&chat.id, &message_id)?;
        // Right before the message is logged: the commands running now end as its own.
        let waits = !held && self.claim_shells(&chat.id, &message_id);
        let sent = d
            .events
            .chat(
                &chat.workspace_id,
                &chat.id,
                ChatEvent::UserMessage {
                    text: text.to_string(),
                    queued,
                    attachments: (!attachments.is_empty()).then(|| attachments.clone()),
                    message_id: Some(message_id.clone()),
                    suggested_by: match &from {
                        Sender::Guest(author) => Some(author.clone()),
                        _ => None,
                    },
                    delegated_answer: match &from {
                        Sender::DelegatedChat(answer) => Some(answer.clone()),
                        _ => None,
                    },
                    merged_pr: match &from {
                        Sender::MergedPr(pr) => Some(pr.clone()),
                        _ => None,
                    },
                    answers_to: match &from {
                        Sender::Answer { question, .. } => Some(question.clone()),
                        _ => None,
                    },
                    conflicting_prs: match &from {
                        Sender::ConflictingPrs(prs) => Some(prs.clone()),
                        _ => None,
                    },
                    released_prs: match from {
                        Sender::ReleasedPrs(release) => Some(release),
                        _ => None,
                    },
                },
            )
            .seq
            .unwrap_or(i64::MAX);
        if let Some(closed) = closed {
            d.events.chat(&chat.workspace_id, &chat.id, closed);
        }
        if held {
            self.not_received(&chat.id, &message_id, false);
            return self.current(&chat.id);
        }
        let message = Delivery {
            text: text.to_string(),
            attachments,
            message_id,
            since,
            sent,
            read_now,
            answers,
        };
        // Its place in the line, taken before anything waits: a message sent right after it comes
        // after it.
        let (handed, after) = tokio::sync::oneshot::channel::<()>();
        let mut before = self
            .deliveries
            .lock()
            .unwrap()
            .insert(chat.id.clone(), after);
        let before_handed = before.as_mut().is_none_or(|before| {
            !matches!(
                before.try_recv(),
                Err(tokio::sync::oneshot::error::TryRecvError::Empty)
            )
        });
        if !waits && before_handed {
            let _handed = handed;
            return self
                .hand_over(&chat.id, Some(message), lost, &admission)
                .await;
        }
        // Seen handed over, it is not to be waited for: tokio panics on a channel read twice.
        let before = before.filter(|_| !before_handed);
        let chat_id = chat.id.clone();
        self.waiting
            .lock()
            .unwrap()
            .insert(message.message_id.clone(), false);
        tokio::spawn(async move {
            let _handed = handed;
            if let Some(before) = before {
                let _ = before.await;
            }
            d.chats.shells_ended(&message.message_id).await;
            let withdrawn = d.chats.waiting.lock().unwrap().remove(&message.message_id);
            if withdrawn == Some(true) {
                return;
            }
            let handed = d
                .chats
                .hand_over(&chat.id, Some(message), lost, &admission)
                .await;
            if let Err(error) = handed {
                tracing::warn!(%error, chat = chat.id, "could not hand a message to the agent");
            }
        });
        self.current(&chat_id)
    }

    /// Gives a logged message to the agent, with the shell commands it hands over, for a caller
    /// that holds the chat's agent lock. `alone`: no other goes right before it, which would have
    /// told the agent the conversation. Whether the agent keeps it for its next step.
    async fn give(
        &self,
        chat_id: &str,
        message: &Delivery,
        alone: bool,
        admission: &crate::workspace_execution::Admission,
    ) -> Result<bool> {
        let chat = self.current(chat_id)?;
        let Delivery {
            text,
            attachments,
            message_id,
            ..
        } = message;
        let commands = self.shell_commands_of(&chat.id, message)?;
        if self.is_live(&chat.id)
            && chat.status == ChatStatus::Idle
            && self.stale_briefing.lock().unwrap().contains(&chat.id)
        {
            self.close_for_briefing(&chat.id, true).await;
        }
        // What the agent reads: a fork's conversation its agent never had, where an imported
        // chat's repos now live, what moved since a reactivated exploration's archive, the user's
        // shell commands the message hands over, the message, and what the user changed of the
        // chat's decks and board or a design chat's invalid canvas.json.
        let (text, said) = self.with_notes(&chat, text);
        let (text, moved) = self
            .with_moved(&chat, crate::chat_shell::with_commands(&commands, &text))
            .await;
        let (text, imported) = self.with_import_note(&chat, text);
        let text = match alone {
            true => self.with_handoff(&chat, text, message.sent)?,
            false => text,
        };
        let text = &text;
        self.ensure_ollama(&chat).await?;
        let mut sent = false;
        if self.is_live(&chat.id) {
            self.asked(&chat, message_id)?;
            let given = self
                .sidecar
                .call(SidecarCall::SessionSend(SessionSendParams {
                    chat_id: chat.id.clone(),
                    text: text.to_string(),
                    attachments: attachments.clone(),
                    message_id: Some(message_id.clone()),
                }))
                .await;
            // It may have the message: another session would read it twice.
            if let Err(error @ Error::Unanswered(_)) = given {
                self.notice(
                    &chat,
                    NoticeLevel::Warning,
                    format!("the agent may not have got your message: {error}"),
                );
                return Err(error);
            }
            sent = given.is_ok();
            // The session died since: start it again.
            if !sent {
                self.live.lock().unwrap().remove(&chat.id);
            }
        }
        if !sent {
            self.start_session_admitted(
                &chat,
                Some(text.to_string()),
                attachments.clone(),
                Some(message_id.clone()),
                admission,
            )
            .await?;
        }
        self.told_what_moved(&chat, moved);
        self.told_where_it_lives(&chat, imported);
        crate::user_changes::told(&chat.id, said);
        // Codex takes a steer in at once: nothing waits.
        Ok(sent
            && matches!(chat.status, ChatStatus::Working | ChatStatus::NeedsInput)
            && chat.agent != AgentKind::Codex)
    }

    /// `text` after where an imported chat's repos now live, when its agent was not told; with
    /// whether it was said, to keep as told once the agent has it.
    fn with_import_note(&self, chat: &ChatInfo, mut text: String) -> (String, bool) {
        match crate::claudecode::resume::note(&self.d(), chat) {
            Ok(Some(note)) => {
                text.insert_str(0, &note);
                (text, true)
            }
            Ok(None) => (text, false),
            Err(error) => {
                tracing::warn!(%error, chat = chat.id, "could not tell an imported chat where its repos live");
                (text, false)
            }
        }
    }

    fn told_where_it_lives(&self, chat: &ChatInfo, said: bool) {
        if said && let Err(error) = crate::claudecode::resume::told(&self.d(), &chat.id) {
            tracing::warn!(%error, chat = chat.id, "could not keep that an imported chat was told where its repos live");
        }
    }

    /// `text` after what moved since a reactivated exploration's archive, when the chat's agent
    /// was not told; with the reactivation, to keep as told once the agent has it.
    async fn with_moved(&self, chat: &ChatInfo, mut text: String) -> (String, Option<String>) {
        match self.d().workspaces.moved_since_archive(chat).await {
            Ok(Some(moved)) => {
                text.insert_str(0, &moved.note);
                (text, Some(moved.at))
            }
            Ok(None) => (text, None),
            Err(error) => {
                tracing::warn!(%error, chat = chat.id, "could not tell what moved since the archive");
                (text, None)
            }
        }
    }

    fn told_what_moved(&self, chat: &ChatInfo, moved: Option<String>) {
        if let Some(at) = moved
            && let Err(error) = self.d().workspaces.told_what_moved(&chat.id, &at)
        {
            tracing::warn!(%error, chat = chat.id, "could not keep that the agent was told what moved");
        }
    }

    /// A message after the conversation a fork's agent never had (what the chat held before the
    /// message's event, `sent`), until that agent has a session of its own. Not what no agent got
    /// yet, given as messages.
    fn with_handoff(&self, chat: &ChatInfo, mut text: String, sent: i64) -> Result<String> {
        let Some(from) = chat.forked_from_agent else {
            return Ok(text);
        };
        if chat.agent_session_id.is_some() {
            return Ok(text);
        }
        let d = self.d();
        let recorded = d.store.chat(&chat.id)?.map(|chat| chat.undelivered);
        let given_apart = |event: &ChatEvent| {
            matches!(event, ChatEvent::UserMessage { message_id: Some(id), .. }
                if recorded.iter().flatten().any(|message| message.message_id == *id))
        };
        let before: Vec<ChatEvent> = d
            .store
            .events_of_chat(&chat.id)?
            .into_iter()
            .filter(|envelope| envelope.seq.is_some_and(|seq| seq < sent))
            .filter_map(|envelope| match envelope.event {
                Event::Chat { event, .. } => Some(event),
                _ => None,
            })
            .filter(|event| !given_apart(event))
            .collect();
        if let Some(handoff) = handoff(from, chat.agent, &before) {
            text.insert_str(0, &handoff);
        }
        Ok(text)
    }

    fn publish_queue(&self, chat: &ChatInfo) -> Result<Vec<QueuedMessage>> {
        let d = self.d();
        let messages = d.store.queue_of(&chat.id)?;
        d.events.chat(
            &chat.workspace_id,
            &chat.id,
            ChatEvent::QueueChanged {
                messages: messages.clone(),
            },
        );
        Ok(messages)
    }

    /// Reorders, edits or removes queued messages.
    pub fn queue_set(&self, key: &str, items: &[QueueItem]) -> Result<Vec<QueuedMessage>> {
        let chat = self.resolve(key)?;
        // A workspace fenced for a transfer keeps the chats it is packaging as they are.
        let _admission = self.d().execution.admit(&chat.workspace_id)?;
        self.d().store.queue_set(&chat.id, items)?;
        self.publish_queue(&chat)
    }

    /// Sends one queued message now, out of turn: an agent at work reads it at once (`send_now`).
    pub async fn queue_send(&self, key: &str, id: &str) -> Result<ChatInfo> {
        let chat = self.resolve(key)?;
        let admission = self.d().execution.admit(&chat.workspace_id)?;
        self.require_native_context(&chat.id)?;
        let message = self
            .d()
            .store
            .queue_take(&chat.id, id)?
            .ok_or_else(|| Error::not_found(format!("queued message {id}")))?;
        self.publish_queue(&chat)?;
        let sent = self
            .deliver_admitted(
                &chat,
                &message.text,
                message.attachments,
                Sender::Named(message.id),
                admission,
                true,
            )
            .await;
        self.kept(&chat.id, sent)
    }

    /// After a turn that completed, the first queued message runs as the next turn. A short
    /// pause lets a turn the agent starts on its own (messages it had not folded in) begin first.
    fn send_next_queued(&self, chat_id: String) {
        let d = self.d();
        tokio::spawn(async move {
            tokio::time::sleep(std::time::Duration::from_millis(400)).await;
            let Ok(Some(chat)) = d.store.chat(&chat_id) else {
                return;
            };
            if chat.status != ChatStatus::Idle {
                return;
            }
            let Ok(admission) = d.execution.admit(&chat.workspace_id) else {
                return;
            };
            if d.chats.require_native_context(&chat.id).is_err() {
                return;
            }
            let Ok(Some(message)) = d.store.queue_pop(&chat.id) else {
                return;
            };
            if let Err(error) = d.chats.publish_queue(&chat) {
                tracing::warn!(%error, "could not publish a chat's queue");
            }
            if let Err(error) = d
                .chats
                .deliver_admitted(
                    &chat,
                    &message.text,
                    message.attachments,
                    Sender::Named(message.id),
                    admission,
                    false,
                )
                .await
            {
                tracing::warn!(%error, chat = chat.id, "could not send a queued message");
            }
        });
    }

    pub(crate) fn current(&self, id: &str) -> Result<ChatInfo> {
        self.d()
            .store
            .chat(id)?
            .map(|chat| self.as_seen(chat))
            .ok_or_else(|| Error::not_found(format!("chat {id}")))
    }

    pub(crate) fn is_live(&self, id: &str) -> bool {
        self.live.lock().unwrap().contains(id)
    }

    /// The chat's session is over, with nothing else to say of it: clients that show its MCP
    /// servers hear that it has none to log in to any more.
    fn session_over(&self, id: &str) {
        self.live.lock().unwrap().remove(id);
        self.servers_gone(id);
    }

    /// Has clients forget the MCP servers of a chat whose session is over. They stay known here,
    /// for a login asked just then (`mcp_connect`).
    fn servers_gone(&self, id: &str) {
        let shown =
            (self.mcp_servers.lock().unwrap().get(id)).is_some_and(|servers| !servers.is_empty());
        if shown && let Ok(chat) = self.current(id) {
            self.d()
                .events
                .registry(RegistryEvent::ChatUpserted { chat });
        }
    }

    /// The chats whose session runs or is starting: a change of what sessions start with concerns
    /// them all, as a starting one may have read what held before.
    fn with_session(&self) -> HashSet<String> {
        // Starting first: a session that finishes starting in between is live by then.
        let mut chats: HashSet<String> = self
            .start_locks
            .lock()
            .unwrap()
            .iter()
            .filter(|(_, lock)| lock.try_lock().is_err())
            .map(|(id, _)| id.clone())
            .collect();
        chats.extend(self.live.lock().unwrap().iter().cloned());
        chats
    }

    fn require_native_context(&self, chat: &str) -> Result<()> {
        let reason: Option<String> = self.d().store.with(|c| {
            use rusqlite::OptionalExtension;
            c.query_row(
                "SELECT reason FROM restored_chat_blocks WHERE chat_id=?1",
                [chat],
                |r| r.get(0),
            )
            .optional()
        })?;
        if let Some(reason) = reason {
            return Err(Error::Conflict(format!(
                "This conversation cannot resume: {reason}; preserve the source, or explicitly create a new chat"
            )));
        }
        Ok(())
    }

    /// Brings Ollama back before a message reaches a local model's agent: the Ollama the daemon
    /// started stops once unused, a live session included.
    async fn ensure_ollama(&self, chat: &ChatInfo) -> Result<()> {
        if chat.agent != AgentKind::Codex
            || !chat.model.as_deref().is_some_and(crate::ollama::is_local)
        {
            return Ok(());
        }
        let Err(error) = self.d().ollama.ensure().await else {
            return Ok(());
        };
        self.notice(chat, NoticeLevel::Error, error.to_string());
        if !self.is_live(&chat.id) {
            // Ollama can fail before Starting, leaving no status change to schedule the next try.
            if chat.status == ChatStatus::Error && self.going_on.lock().unwrap().contains(&chat.id)
            {
                self.run_failed_for_good(chat);
            } else {
                self.set_status(chat, ChatStatus::Error);
            }
        }
        Err(error)
    }

    /// Starts or resumes a chat's session on `prompt`: a message of the chat with its `message_id`,
    /// Chauffeur's own without one.
    async fn start_session_admitted(
        &self,
        chat: &ChatInfo,
        prompt: Option<String>,
        attachments: Vec<Attachment>,
        message_id: Option<String>,
        admission: &crate::workspace_execution::Admission,
    ) -> Result<()> {
        self.require_native_context(&chat.id)?;
        let lock = self.start_lock(&chat.id);
        let _guard = lock.lock().await;
        self.start_session_locked(chat, prompt, attachments, message_id, admission)
            .await
    }

    /// `start_session_admitted`, by one that holds the chat's start lock.
    async fn start_session_locked(
        &self,
        chat: &ChatInfo,
        prompt: Option<String>,
        attachments: Vec<Attachment>,
        message_id: Option<String>,
        _admission: &crate::workspace_execution::Admission,
    ) -> Result<()> {
        let d = self.d();
        self.ensure_ollama(chat).await?;
        if self.is_live(&chat.id) {
            if let Some(text) = prompt {
                if let Some(message_id) = &message_id {
                    self.asked(chat, message_id)?;
                }
                self.sidecar
                    .call(SidecarCall::SessionSend(SessionSendParams {
                        chat_id: chat.id.clone(),
                        text,
                        attachments,
                        message_id,
                    }))
                    .await?;
            }
            return Ok(());
        }
        let chat = self.current(&chat.id)?;
        self.set_status(&chat, ChatStatus::Starting);
        let opened = self
            .open_session(&chat, prompt, attachments, message_id)
            .await;
        let Err(error) = opened else { return Ok(()) };
        // The daemon stops under the start: the chat stays starting, for the next daemon to see the
        // cut turn, as the sidecar's exit leaves a working one.
        if d.shutdown.is_cancelled() {
            return Err(error);
        }
        // A Codex missing or that no longer runs is offered its reinstall.
        let remedy = (chat.agent == AgentKind::Codex && d.codex_cli.broken(&d).await)
            .then_some(TurnRemedy::ReinstallCodex);
        self.notice_with(
            &chat,
            NoticeLevel::Error,
            format!("{COULD_NOT_START}{error:#}"),
            remedy,
        );
        self.set_status(&chat, ChatStatus::Error);
        Err(error)
    }

    async fn open_session(
        &self,
        chat: &ChatInfo,
        prompt: Option<String>,
        attachments: Vec<Attachment>,
        message_id: Option<String>,
    ) -> Result<()> {
        let d = self.d();
        let workspace = d.workspaces.row(&chat.workspace_id)?;
        // Tickets never read from Linear (it failed, or was off, when they were attached): read
        // now, or the agent is told why it starts without them.
        if let Some(unread) = d.workspaces.ensure_briefing(&chat.workspace_id).await
            && self.unread_told.lock().unwrap().insert(chat.id.clone())
        {
            let (noun, pronoun) = match unread.tickets.len() {
                1 => ("ticket", "its"),
                _ => ("tickets", "their"),
            };
            self.notice(
                chat,
                NoticeLevel::Warning,
                format!(
                    "Could not read the Linear {noun} {} ({}): the agent starts without {pronoun} content. Refresh the tickets in the workspace header, or run `chauffeur ticket refresh`, to try again.",
                    unread.tickets.join(", "),
                    unread.reason
                ),
            );
        }
        // Read again: its tickets may have just been read from Linear.
        let workspace = d.workspaces.row(&workspace.id).unwrap_or(workspace);
        let repos = repo_dirs(&d.workspaces.info(&workspace)?);
        self.stale_briefing.lock().unwrap().remove(&chat.id);
        // A design chat's agent starts in its own folder, the one place it may write.
        let design_dir = match chat.kind {
            ChatKind::Design => Some(
                design::folder_of(&d, &workspace.path, chat)
                    .context("could not make the chat's design folder")?,
            ),
            ChatKind::Chat => None,
        };
        let mut env = d.workspaces.agent_env(&workspace, design_dir.is_some())?;
        env.insert("CHAUFFEUR_CHAT_ID".into(), chat.id.clone());
        // An exploration's Claude Code keeps its temporary files, and its sandboxed commands
        // theirs, in a folder of the exploration's own, removed at archive and promote.
        if workspace.explore && chat.agent == AgentKind::Claude {
            let tmp = crate::explore_tmp::ensure(&d.paths.explore_tmp_root, &workspace.id)
                .context("could not make the exploration's temporary folder")?;
            env.insert(
                "CLAUDE_CODE_TMPDIR".into(),
                tmp.to_string_lossy().into_owned(),
            );
        }
        crate::ollama::codex_env(&d.paths.home, chat.agent, chat.model.as_deref(), &mut env)?;
        let brands = crate::brands::of_chat(&d, chat);
        let settings = d.settings.get();
        // The workspace's repos: their clones are guarded and their memories given in every chat;
        // their local allow rules are a Claude session's only.
        let workspace_repos = d.workspaces.config_repos(&workspace.id)?;
        env.extend(d.workspaces.repo_bases(&workspace_repos).await);
        let config_repos: &[crate::genconfig::RepoEntry] = match chat.agent {
            AgentKind::Claude => &workspace_repos,
            AgentKind::Codex | AgentKind::Vibe => &[],
        };
        let automation = Box::pin(crate::proposals::guard(&d, chat)).await;
        let params = SessionStartParams {
            launch_id: None,
            chat_id: chat.id.clone(),
            workspace_id: workspace.id.clone(),
            agent: chat.agent,
            cwd: design_dir.clone().unwrap_or_else(|| workspace.path.clone()),
            additional_directories: repos,
            model: chat.model.clone(),
            effort: chat.effort.clone(),
            fast: chat.fast,
            ultracode: chat.ultracode,
            permission_mode: chat.permission_mode,
            read_only: workspace.explore,
            unattended: crate::reviews::unattended(&d, &workspace.id),
            automation,
            plans_dir: match chat.agent {
                AgentKind::Claude if design_dir.is_none() => plans_dir(&workspace),
                _ => None,
            },
            notes_dir: (workspace.explore || design_dir.is_some()).then(|| {
                std::path::Path::new(&workspace.path)
                    .join(crate::paths::NOTES_DIR)
                    .to_string_lossy()
                    .into_owned()
            }),
            brands_dir: brands.as_ref().map(|b| b.root.clone()),
            // A repo whose memory the user turned off is left out.
            memory_clones: workspace_repos
                .iter()
                .filter(|repo| settings.clone_claude_memory_of(&repo.repo))
                .filter_map(|repo| repo.clone_path.as_ref())
                .map(|clone| clone.display().to_string())
                .collect(),
            // The user's local allow rules reach neither a design chat, which starts in its own
            // folder where the workspace's generated settings do not apply, nor an exploration,
            // read-only whatever the user allows elsewhere.
            local_allow: if design_dir.is_none() && !workspace.explore {
                crate::genconfig::local_allow_rules(config_repos)
            } else {
                Vec::new()
            },
            source_clones: {
                // An imported chat's: also the checkouts its session stood or wrote in.
                let mut clones = source_clones(&d, &workspace_repos).await;
                clones.extend(crate::claudecode::resume::guarded(&d, chat, &clones));
                clones
            },
            board_file: design_dir.is_none().then(|| {
                crate::board::file(&workspace.path)
                    .to_string_lossy()
                    .into_owned()
            }),
            resume_session_id: chat.agent_session_id.clone(),
            env,
            append_system_prompt: system_prompt(
                &workspace,
                chat,
                design_dir.as_deref().map(|dir| (dir, chat.agent)),
                brands.as_ref(),
                self.subagent_notice(chat).as_deref(),
                tool_notices(chat.agent, design_dir.is_some()),
                &settings,
            ),
            browser: crate::agent_browser::for_chat(
                &d,
                &settings,
                chat.kind,
                workspace.explore,
                &workspace.id,
                &chat.id,
            ),
            board_notice: (chat.agent == AgentKind::Codex && design_dir.is_none())
                .then(|| CODEX_BOARD_NOTICE.to_owned()),
            start_hook: (chat.agent == AgentKind::Codex && design_dir.is_none()).then(|| {
                crate::genconfig::start_hook(&crate::workspaces::cli_path(), &workspace_repos)
            }),
            design_dir,
            prompt,
            prompt_attachments: attachments,
            prompt_message_id: message_id.clone(),
            prompt_suggestions: settings.prompt_suggestions,
            always_allow: always_allowed(&d.store, &chat.id),
            // One level of delegation: a delegated chat answers its parent, it delegates nothing.
            delegate: chat.kind == ChatKind::Chat && chat.parent_chat.is_none(),
            gitlab_host: d.gitlab.host(),
        };
        // A new session runs in the mode asked until its agent says otherwise, and reports its
        // own MCP servers.
        self.effective_modes.lock().unwrap().remove(&chat.id);
        self.mcp_servers.lock().unwrap().remove(&chat.id);
        if let Some(message_id) = message_id {
            self.asked(chat, &message_id)?;
        }
        let started = self
            .sidecar
            .call(SidecarCall::SessionStart(Box::new(params)))
            .await?;
        self.record_memory_given(chat, &workspace_repos, started);
        self.live.lock().unwrap().insert(chat.id.clone());
        // The first turn's `turn_started` moves the status on; without a prompt the session simply
        // waits.
        let current = self.current(&chat.id)?;
        if current.status == ChatStatus::Starting {
            self.set_status(&current, ChatStatus::Idle);
        }
        Ok(())
    }

    /// Records what the session said it was given of each repo's memory. A session that says
    /// nothing, or names a clone the workspace does not hold, records nothing: the chat starts
    /// all the same.
    fn record_memory_given(
        &self,
        chat: &ChatInfo,
        repos: &[crate::genconfig::RepoEntry],
        started: serde_json::Value,
    ) {
        let Ok(started) = serde_json::from_value::<SessionStartResult>(started) else {
            return;
        };
        for given in started.memory {
            let Some(repo) = repos.iter().find(|repo| {
                repo.clone_path
                    .as_ref()
                    .is_some_and(|clone| clone.display().to_string() == given.clone)
            }) else {
                continue;
            };
            if let Err(error) = self.d().store.record_memory_given(
                &chat.id,
                chat.agent,
                &repo.repo,
                given.chars,
                given.cut,
            ) {
                tracing::warn!(%error, chat = chat.id.as_str(), "could not record the memory given to the session");
            }
        }
    }

    pub async fn interrupt(&self, key: &str) -> Result<ChatInfo> {
        self.interrupt_with(key, false).await
    }

    /// Has the agent read now the messages that steer its turn: the turn goes on where what it
    /// waits on can move to the background, and is interrupted otherwise.
    pub async fn send_now(&self, key: &str) -> Result<ChatInfo> {
        self.interrupt_with(key, true).await
    }

    async fn interrupt_with(&self, key: &str, send_now: bool) -> Result<ChatInfo> {
        let chat = self.resolve(key)?;
        if !send_now {
            let turn = self.last_seq(&chat.id, "turn_started")?;
            let key = format!("{STOPPED_TURN_KEY}{}", chat.id);
            self.d().store.kv_set(&key, &turn.to_string())?;
        }
        if self.is_live(&chat.id) {
            self.sidecar
                .call(SidecarCall::SessionInterrupt(SessionInterruptParams {
                    chat_id: chat.id.clone(),
                    send_now,
                }))
                .await?;
        } else if !send_now && self.keeps_question(&chat) {
            self.set_status(&chat, ChatStatus::Idle);
        }
        self.current(&chat.id)
    }

    /// Takes back a message the agent has not read: one still waiting here for the user's shell
    /// commands, or that the agent did not get, is never handed over; one the agent holds is taken
    /// back from it, where its agent can (`session.withdraw`). Either way the chat logs
    /// `user_message_withdrawn`.
    pub async fn withdraw_message(
        &self,
        key: &str,
        message_id: &str,
    ) -> Result<WithdrawMessageResult> {
        let chat = self.resolve(key)?;
        let waits = match self.waiting.lock().unwrap().get_mut(message_id) {
            Some(withdrawn) => {
                *withdrawn = true;
                true
            }
            None => false,
        };
        if waits || self.forget_lost(&chat.id, message_id)? {
            self.take_back(&chat, message_id);
            return Ok(WithdrawMessageResult { withdrawn: true });
        }
        if !self.is_live(&chat.id) {
            return Ok(WithdrawMessageResult { withdrawn: false });
        }
        let value = self
            .sidecar
            .call(SidecarCall::SessionWithdraw(SessionWithdrawParams {
                chat_id: chat.id.clone(),
                message_id: message_id.to_string(),
            }))
            .await?;
        let result = serde_json::from_value::<SessionWithdrawResult>(value)?;
        Ok(WithdrawMessageResult {
            withdrawn: result.withdrawn,
        })
    }

    /// Stops one task of the agent (a background command, a subagent): its `task_ended` follows
    /// from the agent.
    pub async fn stop_task(&self, key: &str, task_id: &str) -> Result<ChatInfo> {
        let chat = self.resolve(key)?;
        if chat.agent != AgentKind::Claude {
            return Err(Error::BadRequest(format!(
                "{} runs no task Chauffeur can stop: interrupt the chat instead",
                agent_name(chat.agent)
            )));
        }
        let running = self
            .tasks
            .lock()
            .unwrap()
            .get(&chat.id)
            .is_some_and(|tasks| tasks.contains(task_id));
        if !running || !self.is_live(&chat.id) {
            return Err(Error::NotFound(format!(
                "no running task {task_id} in this chat"
            )));
        }
        self.sidecar
            .call(SidecarCall::SessionStopTask(SessionTaskParams {
                chat_id: chat.id.clone(),
                task_id: task_id.to_string(),
            }))
            .await?;
        self.current(&chat.id)
    }

    /// Runs a command of the user's in the chat's workspace folder (`chat_shell`), shown in the
    /// chat; the agent reads it with the next message. Refused while the workspace is not ready,
    /// in an exploration (its chats only read) and in a design chat (it never touches code).
    pub async fn shell(&self, key: &str, command: &str) -> Result<ShellResult> {
        if command.trim().is_empty() {
            return Err(Error::BadRequest("the command is empty".into()));
        }
        let d = self.d();
        let chat = self.resolve(key)?;
        if chat.kind == ChatKind::Design {
            return Err(Error::BadRequest(
                "a design chat runs no shell command: run it from a chat of the workspace".into(),
            ));
        }
        let workspace = self.editable_workspace(&chat, false)?;
        crate::workspaces::read_only(
            &workspace,
            "its chats run no shell command (its Terminal tab does)",
        )?;
        let mut env = d.shell_env.vars();
        env.extend(d.workspaces.agent_env(&workspace, false)?);
        env.insert("CHAUFFEUR_CHAT_ID".into(), chat.id.clone());
        let running = {
            let _admission = d.execution.admit(&workspace.id)?;
            crate::chat_shell::spawn(command, std::path::Path::new(&workspace.path), &env)
                .context("starting the shell")?
        };
        let shell_id = uuid::Uuid::now_v7().to_string();
        self.shells.lock().unwrap().insert(
            shell_id.clone(),
            RunningShell {
                chat_id: chat.id.clone(),
                message_id: None,
            },
        );
        d.events.chat(
            &chat.workspace_id,
            &chat.id,
            ChatEvent::ShellStarted {
                shell_id: shell_id.clone(),
                command: command.to_string(),
            },
        );
        // Not waited for: how it ends comes in `shell_ended`, which a dropped connection does not
        // lose.
        let (id, command) = (shell_id.clone(), command.to_string());
        tokio::spawn(async move {
            let outcome = running.wait(crate::chat_shell::TIMEOUT).await;
            let outcome = outcome.unwrap_or_else(|error| crate::chat_shell::Outcome {
                exit_code: None,
                output: format!("Chauffeur lost track of the command: {error}"),
                timed_out: false,
            });
            d.chats.end_shell(&chat, id, command, outcome);
        });
        Ok(ShellResult { shell_id })
    }

    /// Logs how a command ended, handed over with the message that waits for it, if one does.
    fn end_shell(
        &self,
        chat: &ChatInfo,
        shell_id: String,
        command: String,
        outcome: crate::chat_shell::Outcome,
    ) {
        // Logged under the lock: a message sent meanwhile either claimed the command before, or
        // is logged after it and finds it among those ended before it.
        let mut shells = self.shells.lock().unwrap();
        let message_id = shells.remove(&shell_id).and_then(|shell| shell.message_id);
        self.d().events.chat(
            &chat.workspace_id,
            &chat.id,
            ChatEvent::ShellEnded {
                shell_id,
                command,
                exit_code: outcome.exit_code,
                output: outcome.output,
                timed_out: outcome.timed_out,
                message_id,
            },
        );
        drop(shells);
        self.shell_ended.send_modify(|ended| *ended += 1);
    }

    /// Gives the chat's shell commands running now to the message `message_id`: the agent gets it
    /// once they ended. Whether there were any.
    fn claim_shells(&self, chat_id: &str, message_id: &str) -> bool {
        let mut claimed = false;
        for shell in self.shells.lock().unwrap().values_mut() {
            if shell.chat_id == chat_id && shell.message_id.is_none() {
                shell.message_id = Some(message_id.to_string());
                claimed = true;
            }
        }
        claimed
    }

    /// Whether a message sent now is handed to the agent at once, and says so: no shell command of
    /// the user's runs in the chat, and no earlier message is on its way.
    pub(crate) fn hands_over_now(&self, chat_id: &str) -> bool {
        let shell = |shell: &RunningShell| shell.chat_id == chat_id;
        !self.shells.lock().unwrap().values().any(shell)
            && self
                .deliveries
                .lock()
                .unwrap()
                .get_mut(chat_id)
                .is_none_or(|earlier| {
                    !matches!(
                        earlier.try_recv(),
                        Err(tokio::sync::oneshot::error::TryRecvError::Empty)
                    )
                })
    }

    /// Waits for the shell commands the message `message_id` claimed to end.
    async fn shells_ended(&self, message_id: &str) {
        let mut ended = self.shell_ended.subscribe();
        while self
            .shells
            .lock()
            .unwrap()
            .values()
            .any(|shell| shell.message_id.as_deref() == Some(message_id))
        {
            if ended.changed().await.is_err() {
                return;
            }
        }
    }

    /// The user's shell commands a message hands to the agent, oldest first: those that ended
    /// since the user's last message and before it, and those it waited for.
    fn shell_commands_of(&self, chat_id: &str, message: &Delivery) -> Result<Vec<ChatEvent>> {
        Ok(self
            .d()
            .store
            .events_of_type_after(chat_id, "shell_ended", message.since)?
            .into_iter()
            .filter_map(|envelope| {
                let Event::Chat { event, .. } = envelope.event else {
                    return None;
                };
                let ChatEvent::ShellEnded { message_id, .. } = &event else {
                    return None;
                };
                let mine = match message_id {
                    Some(handed) => *handed == message.message_id,
                    None => envelope.seq.is_some_and(|seq| seq < message.sent),
                };
                mine.then_some(event)
            })
            .collect())
    }

    /// How full a chat's context window is: read from its running Claude session, else the last
    /// reading of the log (an idle-closed or unstarted session is not started for this; Codex
    /// reads its window only after a turn).
    pub async fn context_usage(
        &self,
        key: &str,
        detail: ContextDetail,
    ) -> Result<ContextUsageResult> {
        let d = self.d();
        let chat = self.resolve(key)?;
        if chat.agent == AgentKind::Claude && self.is_live(&chat.id) {
            let read = self
                .sidecar
                .call(SidecarCall::SessionContextUsage(
                    SessionContextUsageParams {
                        chat_id: chat.id.clone(),
                        detail,
                    },
                ))
                .await
                .and_then(|value| {
                    Ok(serde_json::from_value::<SessionContextUsageResult>(value)?.usage)
                });
            match read {
                Ok(usage) => {
                    return Ok(ContextUsageResult {
                        usage: Some(usage),
                        read_at: Some(now()),
                        live: true,
                    });
                }
                Err(error) => {
                    tracing::warn!(%error, chat = %chat.id, "could not read the context usage")
                }
            }
        }
        let last = d
            .store
            .last_events_of_type(&chat.id, "context_usage", 1)?
            .into_iter()
            .find_map(|envelope| match envelope.event {
                Event::Chat {
                    event: ChatEvent::ContextUsage { usage },
                    ..
                } => Some((usage, envelope.ts)),
                _ => None,
            });
        Ok(match last {
            Some((usage, ts)) => ContextUsageResult {
                usage: Some(stored_reading(usage, chat.agent)),
                read_at: Some(ts),
                live: false,
            },
            None => ContextUsageResult {
                usage: None,
                read_at: None,
                live: false,
            },
        })
    }

    /// A subagent's conversation, from its transcript (see `chat.subagent_messages`). The log
    /// tells which subagent a tool call started (its `task_started`), the prompt it was given and
    /// its result; the sidecar reads the transcript, with or without a running session.
    pub async fn subagent_messages(
        &self,
        params: SubagentMessagesParams,
    ) -> Result<SubagentMessagesResult> {
        let d = self.d();
        let chat = self.resolve(&params.chat)?;
        if chat.agent != AgentKind::Claude {
            return Err(Error::BadRequest(format!(
                "{} runs no subagents with a conversation of their own",
                agent_name(chat.agent)
            )));
        }
        let tool_use_id = params.tool_use_id.filter(|id| !id.is_empty());
        let mut agent_id = params.agent_id.filter(|id| !id.is_empty());
        if tool_use_id.is_none() && agent_id.is_none() {
            return Err(Error::BadRequest(
                "name the subagent: tool_use_id or agent_id".into(),
            ));
        }
        let not_found = |agent_id: Option<String>| SubagentMessagesResult {
            agent_id,
            found: false,
            events: Vec::new(),
        };
        // The chat's own session, then those its conversation was forked from, newest first: a
        // subagent run before the fork keeps its transcript in the session it ran in.
        let mut sessions: Vec<String> = chat.agent_session_id.clone().into_iter().collect();
        sessions.extend(d.store.chat_fork_sessions(&chat.id)?.into_iter().rev());
        // No session yet: no transcript either.
        if sessions.is_empty() {
            return Ok(not_found(agent_id));
        }
        let mut prompt = None;
        let mut result = None;
        if let Some(tool_use_id) = &tool_use_id {
            let mut known = false;
            for envelope in d.store.chat_events_mentioning(&chat.id, tool_use_id, 200)? {
                let Event::Chat { event, .. } = envelope.event else {
                    continue;
                };
                match event {
                    ChatEvent::TaskStarted {
                        task_id,
                        tool_use_id: Some(started_by),
                        ..
                    } if &started_by == tool_use_id => {
                        known = true;
                        agent_id.get_or_insert(task_id);
                    }
                    ChatEvent::ToolCall {
                        tool_use_id: id,
                        input,
                        ..
                    } if &id == tool_use_id => {
                        known = true;
                        prompt = input
                            .get("prompt")
                            .and_then(|p| p.as_str())
                            .map(str::to_string);
                    }
                    ChatEvent::ToolResult {
                        tool_use_id: id,
                        output,
                        ..
                    } if &id == tool_use_id => {
                        known = true;
                        result = Some(output);
                    }
                    _ => {}
                }
            }
            if !known && agent_id.is_none() {
                return Err(Error::NotFound(format!(
                    "no tool call {tool_use_id} in this chat"
                )));
            }
        }
        let workspace = d.workspaces.get(&chat.workspace_id)?;
        let mut read: Option<AgentSubagentMessagesResult> = None;
        for session_id in sessions {
            let value = self
                .sidecar
                .call(SidecarCall::AgentSubagentMessages(
                    AgentSubagentMessagesParams {
                        agent: chat.agent,
                        session_id,
                        cwd: workspace.path.clone(),
                        agent_id: agent_id.clone(),
                        prompt: prompt.clone(),
                        result: result.clone(),
                    },
                ))
                .await?;
            let this: AgentSubagentMessagesResult = serde_json::from_value(value)?;
            if agent_id.is_none() {
                agent_id.clone_from(&this.agent_id);
            }
            let found = this.found;
            read = Some(this);
            if found {
                break;
            }
        }
        let read = read.expect("one session read at least");
        Ok(SubagentMessagesResult {
            agent_id: read.agent_id.or(agent_id),
            found: read.found,
            events: read.events,
        })
    }

    pub async fn respond(
        &self,
        key: &str,
        request_id: &str,
        response: RequestResponse,
    ) -> Result<ChatInfo> {
        let chat = self.resolve(key)?;
        let admission = self.d().execution.admit(&chat.workspace_id)?;
        if self.d().sessions.is_request(request_id) {
            return match response {
                RequestResponse::Deny { .. } if self.d().sessions.decline(request_id) => {
                    self.current(&chat.id)
                }
                RequestResponse::Deny { .. } => Err(Error::NotFound(format!(
                    "no open request {request_id} in this chat: it was answered already"
                ))),
                _ => Err(Error::BadRequest(
                    "a session request is answered by logging in (chauffeur session login <name>) or by declining it".into(),
                )),
            };
        }
        let open = self
            .pending
            .lock()
            .unwrap()
            .get(&chat.id)
            .is_some_and(|ids| ids.contains(request_id));
        if !open {
            return Err(not_open(request_id));
        }
        if self.keeps_question(&chat) {
            return self
                .answer_kept(&chat, request_id, response, admission)
                .await;
        }
        if !self.is_live(&chat.id) {
            return Err(not_open(request_id));
        }
        self.sidecar
            .call(SidecarCall::SessionRespond(SessionRespondParams {
                chat_id: chat.id.clone(),
                request_id: request_id.to_string(),
                response,
            }))
            .await?;
        self.current(&chat.id)
    }

    pub async fn configure(&self, params: ConfigureChatParams) -> Result<ChatInfo> {
        let d = self.d();
        let mut chat = self.resolve(&params.chat)?;
        let _admission = d.execution.admit(&chat.workspace_id)?;
        let lock = self.agent_lock(&chat.id);
        let _guard = lock.lock().await;
        let start = self.start_lock(&chat.id);
        let _start = start.lock().await;
        chat = self.current(&chat.id)?;
        let previous = chat.agent;
        let switching = params.agent.is_some_and(|agent| agent != previous);
        if chat.kind == ChatKind::Design
            && params
                .permission_mode
                .is_some_and(|mode| mode != chat.permission_mode)
        {
            return Err(Error::BadRequest(
                "a design chat's permission mode is fixed: it writes its own folder only".into(),
            ));
        }
        if let Some(agent) = params.agent.filter(|agent| *agent != chat.agent) {
            self.editable_workspace(&chat, false)?;
            if self.agent_busy(&chat)?
                || self
                    .shells
                    .lock()
                    .unwrap()
                    .values()
                    .any(|shell| shell.chat_id == chat.id)
            {
                return Err(Error::Conflict(
                    "this chat has work or requests pending: finish or stop them before changing its provider".into(),
                ));
            }
            if (chat.agent_session_id.is_some()
                || chat.forked_from_agent.is_some()
                || self.is_live(&chat.id))
                && params.confirm_agent != Some(previous)
            {
                return Err(Error::Conflict(
                    "changing this chat's provider hands over its conversation as text: confirm the current agent first".into(),
                ));
            }
            if params.confirm_agent.is_some_and(|agent| agent != previous) {
                return Err(Error::Conflict(
                    "this chat's provider changed: choose it again and confirm".into(),
                ));
            }
            chat.agent = agent;
            // The other agent's model and effort mean nothing here.
            chat.model = None;
            chat.effort = None;
            chat.fast = false;
            chat.ultracode = false;
        }
        if let Some(model) = &params.model {
            // Codex takes a thread's provider only when the thread starts or resumes.
            let local = crate::ollama::is_local;
            if !switching
                && (chat.agent_session_id.is_some() || self.is_live(&chat.id))
                && local(model) != chat.model.as_deref().is_some_and(local)
            {
                let (now, then) = if local(model) {
                    ("a hosted model", "a local one")
                } else {
                    ("a local model", "a hosted one")
                };
                return Err(Error::Conflict(format!(
                    "this chat already runs on {now}: start a new chat for {then}"
                )));
            }
            chat.model = Some(model.clone());
        }
        check_agent_model(chat.agent, chat.model.as_deref())?;
        if let Some(effort) = &params.effort {
            chat.effort = Some(effort.clone());
        }
        if let Some(fast) = params.fast {
            chat.fast = fast;
        }
        if let Some(ultracode) = params.ultracode {
            check_ultracode(chat.agent, ultracode)?;
            chat.ultracode = ultracode;
        }
        if let Some(mode) = params.permission_mode {
            if mode != PermissionMode::Plan && d.workspaces.row(&chat.workspace_id)?.explore {
                return Err(Error::BadRequest(
                    "an exploration's chats are read-only: create a workspace to change code"
                        .into(),
                ));
            }
            chat.permission_mode = mode;
        }
        if switching {
            if self.is_live(&chat.id) {
                let result = self
                    .sidecar
                    .call(SidecarCall::SessionCloseIdle(SessionParams {
                        chat_id: chat.id.clone(),
                    }))
                    .await?;
                if result["closed"].as_bool() != Some(true) {
                    return Err(Error::Conflict("this chat's agent is working: wait until it is idle before changing its provider".into()));
                }
                self.live.lock().unwrap().remove(&chat.id);
            }
            self.leave_session(&mut chat, previous)?;
            chat.status = ChatStatus::Idle;
        }
        // A session not running cannot tell how the new model or mode works out: as asked until
        // its next start says otherwise. A running one reports it while being configured.
        if (params.model.is_some() || params.permission_mode.is_some()) && !self.is_live(&chat.id) {
            self.effective_modes.lock().unwrap().remove(&chat.id);
        }
        d.store.update_chat(&chat)?;
        if switching {
            d.events.chat(
                &chat.workspace_id,
                &chat.id,
                ChatEvent::AgentChanged {
                    from: previous,
                    to: chat.agent,
                },
            );
        }
        let chat = self.as_seen(chat);
        d.events
            .registry(RegistryEvent::ChatUpserted { chat: chat.clone() });
        if self.is_live(&chat.id) {
            self.sidecar
                .call(SidecarCall::SessionConfigure(SessionConfigureParams {
                    chat_id: chat.id.clone(),
                    model: params.model,
                    effort: params.effort,
                    fast: params.fast,
                    ultracode: params.ultracode,
                    permission_mode: params.permission_mode,
                }))
                .await?;
            // With the permission mode the agent reported while being configured.
            return self.current(&chat.id);
        }
        Ok(chat)
    }

    /// The chat no longer resumes its session, one of `from`'s: its next agent starts afresh, given
    /// the conversation as text, the messages in doubt with it.
    fn leave_session(&self, chat: &mut ChatInfo, from: AgentKind) -> Result<()> {
        self.d()
            .store
            .change_undelivered(&chat.id, |messages| messages.retain(|m| !m.in_doubt))?;
        chat.forked_from_agent = Some(from);
        chat.agent_session_id = None;
        self.stale_briefing.lock().unwrap().remove(&chat.id);
        self.effective_modes.lock().unwrap().remove(&chat.id);
        self.mcp_servers.lock().unwrap().remove(&chat.id);
        self.plan_tasks.lock().unwrap().remove(&chat.id);
        self.progress.lock().unwrap().remove(&chat.id);
        self.d()
            .store
            .kv_delete(&format!("{PROGRESS_KEY}{}", chat.id))
    }

    /// Has a run go on in the same chat, with another model or the same: its agent's session ends,
    /// with what it left running, and the next one takes the conversation up on `prompt`, or starts
    /// afresh on its first message. The chat says why it changed models (`said`), once. `by_itself`,
    /// never a chat someone wrote in.
    pub(crate) async fn go_on_with(
        &self,
        chat_id: &str,
        to: &LoadoutEntry,
        said: Option<String>,
        prompt: Option<&str>,
        by_itself: bool,
    ) -> Result<()> {
        let d = self.d();
        let lock = self.agent_lock(chat_id);
        let _guard = lock.lock().await;
        let mut chat = self.current(chat_id)?;
        let admission = d.execution.admit(&chat.workspace_id)?;
        // The user may have closed it, or written there, in the meantime: a message is in the log
        // before it waits for this lock to reach the agent.
        if chat.closed
            || matches!(
                chat.status,
                ChatStatus::Working | ChatStatus::NeedsInput | ChatStatus::Closed
            )
            || (by_itself && crate::routines::taken_up(&d, chat_id)?)
        {
            return Err(Error::Conflict(
                "its conversation was closed, or someone wrote there".into(),
            ));
        }
        self.end_session(chat_id, "Its agent was replaced").await;
        let from = chat.agent;
        // Codex takes a thread's provider, OpenAI or Ollama, only as the thread starts.
        let local = |model: Option<&str>| model.is_some_and(crate::ollama::is_local);
        let model = Some(to.model.clone()).filter(|model| !model.is_empty());
        // A restart cut this change once it was made.
        let made = from == to.agent && chat.model == model;
        if from != to.agent
            || local(chat.model.as_deref()) != local(model.as_deref())
            || (chat.agent_session_id.is_none() && !made)
            || prompt.is_none()
        {
            self.leave_session(&mut chat, from)?;
        }
        chat.agent = to.agent;
        chat.model = model;
        chat.effort = to.effort.clone();
        chat.fast = to.fast;
        chat.ultracode = false;
        d.store.update_chat(&chat)?;
        if from != to.agent {
            d.events.chat(
                &chat.workspace_id,
                &chat.id,
                ChatEvent::AgentChanged { from, to: to.agent },
            );
        }
        if let Some(said) = said.filter(|_| !made) {
            self.notice(&chat, NoticeLevel::Info, said);
        }
        d.events.registry(RegistryEvent::ChatUpserted {
            chat: self.as_seen(chat.clone()),
        });
        // Until its turn starts, its session looks at rest.
        self.going_on.lock().unwrap().insert(chat.id.clone());
        let goes_on = self.go_on(&chat, prompt, &admission).await;
        if goes_on.is_err() {
            self.going_on.lock().unwrap().remove(&chat.id);
        }
        goes_on
    }

    async fn go_on(
        &self,
        chat: &ChatInfo,
        prompt: Option<&str>,
        admission: &crate::workspace_execution::Admission,
    ) -> Result<()> {
        // Its first agent never got what it was asked: this one starts on it.
        if self.lacks_messages(&chat.id)? {
            self.give_in_order(&chat.id, None, Lost::Sure, admission)
                .await?;
            return Ok(());
        }
        let (prompt, told) = match prompt {
            Some(prompt) => {
                let (prompt, told) = self.with_notes(chat, prompt);
                (self.with_handoff(chat, prompt, i64::MAX)?, told)
            }
            None => {
                let first = self.first_message(&chat.id)?;
                let (_, first) =
                    first.ok_or_else(|| Error::not_found("the run's first message"))?;
                (first, None)
            }
        };
        self.start_session_admitted(chat, Some(prompt), Vec::new(), None, admission)
            .await?;
        crate::user_changes::told(&chat.id, told);
        Ok(())
    }

    /// A run that was to be started again is not: it is told of, as it was not when it failed.
    pub(crate) fn run_failed_for_good(&self, chat: &ChatInfo) {
        let told = self.routine_notification(chat, TurnOutcome::Error);
        self.set_status_with_notification(chat, chat.status, told);
    }

    /// A run that might have gone on with another model does not: it is shown stopped and told of,
    /// as it was not when its turn failed.
    pub(crate) fn run_stopped(&self, chat_id: &str) {
        let Ok(chat) = self.current(chat_id) else {
            return;
        };
        if chat.status != ChatStatus::Starting {
            return;
        }
        if let Err(error) = self.d().store.set_workspace_attention(&chat.workspace_id) {
            tracing::warn!(%error, chat = chat_id, "could not mark a stopped run's workspace unread");
        }
        let stopped = ChatInfo {
            status: ChatStatus::Idle,
            ..chat.clone()
        };
        let told = self.routine_notification(&stopped, TurnOutcome::Error);
        self.set_status_with_notification(&chat, ChatStatus::Idle, told);
    }

    /// Ingests an event the sidecar reported for a chat.
    pub fn on_event(&self, chat_id: &str, event: ChatEvent) {
        let d = self.d();
        // A machine that shuts down stops the agents along with the daemon: their chats keep their
        // status, for its next start to resume their turns, as in `on_sidecar_exit`.
        if d.shutdown.is_cancelled() && is_cut(&event) {
            return;
        }
        let Ok(Some(mut chat)) = d.store.chat(chat_id) else {
            tracing::warn!(chat_id, "event for an unknown chat");
            return;
        };
        match event {
            ChatEvent::PermissionModeEffective { mode } => return self.effective_mode(chat, mode),
            ChatEvent::McpStatus { servers } => return self.mcp_status(chat, servers),
            ChatEvent::AccountLost { message } => {
                return d.usage.account_lost(&d, chat.agent, message);
            }
            ChatEvent::UserMessageUndelivered {
                message_id,
                in_doubt,
            } => return self.not_received(&chat.id, &message_id, in_doubt),
            ChatEvent::UserMessageDelivered { ref message_id }
            | ChatEvent::UserMessageWithdrawn { ref message_id } => {
                self.settled(&chat.id, message_id)
            }
            _ => {}
        }
        self.touch(&chat.id);
        let mut event = self.save_tool_images(&chat.workspace_id, event);
        let turn_done = matches!(
            event,
            ChatEvent::TurnEnded {
                outcome: TurnOutcome::Success,
                ..
            }
        );
        // A run whose model can take no more work may have another to go on with: it is shown at
        // work, and nothing is told, until that is known.
        let no_model = match &event {
            ChatEvent::TurnEnded {
                outcome: TurnOutcome::Error,
                unavailable,
                ..
            } => unavailable.filter(|_| {
                let open = self.pending.lock().unwrap();
                open.get(chat_id).is_none_or(HashSet::is_empty)
                    && crate::routines::may_go_on(&d, chat_id)
            }),
            _ => None,
        };
        let turn_ended = match &event {
            ChatEvent::TurnEnded {
                outcome,
                error,
                cost_usd,
                ..
            } => Some((*outcome, error.clone(), *cost_usd)),
            _ => None,
        };
        let request_changed =
            request_id(&event).is_some() || matches!(event, ChatEvent::RequestResolved { .. });
        let last_turn_error = match &event {
            ChatEvent::TurnStarted => Some(None),
            ChatEvent::TurnEnded { outcome, error, .. } => {
                Some((*outcome == TurnOutcome::Error).then(|| error.clone().unwrap_or_default()))
            }
            _ => None,
        };
        if let Some(error) = last_turn_error
            && error != chat.last_turn_error
        {
            if let Err(error) = d.store.set_last_turn_error(&chat.id, error.as_deref()) {
                tracing::warn!(%error, chat = chat.id, "could not record how the turn ended");
            }
            chat.last_turn_error = error;
        }
        let next = {
            let mut pending = self.pending.lock().unwrap();
            let open = pending.entry(chat.id.clone()).or_default();
            let mut in_turn = self.in_turn.lock().unwrap();
            // Working while the agent itself runs a turn, waiting for the user while a request is
            // open (the agent's, or a background subagent's), idle otherwise: a background
            // subagent working alone shows as a running task, not as the chat working.
            let settled = |open: &HashSet<String>, turn: bool| {
                if !open.is_empty() {
                    ChatStatus::NeedsInput
                } else if turn {
                    ChatStatus::Working
                } else {
                    ChatStatus::Idle
                }
            };
            match &event {
                ChatEvent::SessionStarted {
                    agent_session_id,
                    model,
                } => {
                    chat.agent_session_id = Some(agent_session_id.clone());
                    if chat.model.is_none() {
                        chat.model = model.clone();
                    }
                    let _ = d.store.update_chat(&chat);
                    None
                }
                ChatEvent::TurnStarted => {
                    self.going_on.lock().unwrap().remove(&chat.id);
                    in_turn.insert(chat.id.clone());
                    Some(settled(open, true))
                }
                ChatEvent::PermissionRequest { request_id, .. }
                | ChatEvent::Question { request_id, .. }
                | ChatEvent::McpElicitation { request_id, .. }
                | ChatEvent::SessionRequest { request_id, .. } => {
                    if chat.parent_chat.is_some()
                        && let Err(error) = d.store.set_user_took_part(&chat.id, true)
                    {
                        tracing::warn!(%error, chat = chat.id, "could not keep a delegated chat open");
                    }
                    open.insert(request_id.clone());
                    Some(ChatStatus::NeedsInput)
                }
                ChatEvent::RequestResolved { request_id, .. } => {
                    open.remove(request_id);
                    let turn = in_turn.contains(&chat.id);
                    if open.is_empty() && !turn {
                        // A background subagent's request answered while the agent rested.
                        self.send_next_queued(chat.id.clone());
                    }
                    Some(settled(open, turn))
                }
                ChatEvent::TurnEnded { outcome, .. } => {
                    self.going_on.lock().unwrap().remove(&chat.id);
                    in_turn.remove(&chat.id);
                    d.usage.turn_ended(chat.agent);
                    if *outcome == TurnOutcome::Success {
                        self.send_next_queued(chat.id.clone());
                    }
                    Some(match no_model {
                        Some(_) => ChatStatus::Starting,
                        None => settled(open, false),
                    })
                }
                _ => None,
            }
        };
        let notification = match &mut event {
            ChatEvent::TurnEnded {
                outcome,
                routine_notification,
                ..
            } => {
                let ended = ChatInfo {
                    status: next.unwrap_or(chat.status),
                    ..chat.clone()
                };
                *routine_notification = match no_model {
                    Some(_) => Some(RoutineNotification::Silent),
                    None => self.routine_notification(&ended, *outcome),
                };
                *routine_notification
            }
            ChatEvent::TurnStarted => {
                crate::routines::turn_started(&d, chat_id);
                None
            }
            _ => None,
        };
        let tasks_changed = self.track_task(&chat.id, &event);
        let progress = crate::plan_progress::after(
            &event,
            self.plan_tasks
                .lock()
                .unwrap()
                .entry(chat.id.clone())
                .or_default(),
        );
        d.events.chat(&chat.workspace_id, &chat.id, event);
        if let Some(progress) = progress {
            self.set_progress(&chat, progress);
        }
        if tasks_changed {
            self.publish_tasks(&chat.id);
        }
        if turn_done {
            self.name_workspace_again(&chat.workspace_id);
        }
        if let Some((outcome, error, cost)) = turn_ended {
            self.forget_auto_resume(&chat.id);
            self.after_turn(&chat, outcome);
            crate::reviews::fix_turn_ended(&d, &chat.id, &chat.workspace_id, error, cost);
        }
        let Some(status) = next.filter(|_| chat.status != ChatStatus::Closed) else {
            return;
        };
        if status != chat.status || notification.is_some() {
            self.set_status_with_notification(&chat, status, notification);
        } else if request_changed {
            d.events.registry(RegistryEvent::ChatUpserted {
                chat: self.as_seen(chat),
            });
        }
        if let Some(cause) = no_model {
            crate::routines::go_on(&d, chat_id, cause);
        }
    }

    /// After a turn: a version of each deliverable it changed, and, once done, the agent's answer in
    /// the threads of the slide comments it was sent (docs/adr/slide-decks.md).
    fn after_turn(&self, chat: &ChatInfo, outcome: TurnOutcome) {
        let d = self.d();
        if chat.kind == ChatKind::Design {
            return crate::changed_screens::after_turn(&d, chat);
        }
        let Ok(workspace) = d.workspaces.row(&chat.workspace_id) else {
            return;
        };
        if crate::relay::machine_of(&d, &workspace.id).is_some() {
            return;
        }
        if chat.agent == AgentKind::Claude {
            Self::copy_memory_notes(&d, chat, &workspace);
        }
        let answer = (outcome == TurnOutcome::Success)
            .then(|| self.turn_text(&chat.id).ok().flatten())
            .flatten();
        let asked = self.turn_messages(&chat.id);
        let chat = chat.clone();
        tokio::task::spawn_blocking(move || {
            let path = std::path::Path::new(&workspace.path);
            crate::versions::after_turn(path);
            if let Some(answer) = answer
                && let Err(error) = crate::file_comments::answer_slide_threads(
                    &path.join(crate::paths::NOTES_DIR),
                    &asked,
                    &answer,
                    agent_name(chat.agent),
                )
            {
                tracing::warn!(%error, chat = chat.id, "could not answer the slide comments");
            }
        });
    }

    /// Copies the notes the workspace's Claude chats saved in its memory to their repos' memories,
    /// in the background (docs/adr/memory-in-the-agents-own-files.md, "Within minutes"): a turn
    /// that ends is when a note may have been saved, so no watcher is needed.
    fn copy_memory_notes(d: &Arc<Daemon>, chat: &ChatInfo, workspace: &WorkspaceRow) {
        let settings = d.settings.get();
        let Ok(entries) = d.workspaces.config_repos(&workspace.id) else {
            return;
        };
        if !entries
            .iter()
            .any(|entry| settings.clone_claude_memory_writes_of(&entry.repo))
        {
            return;
        }
        let (d, chat_id) = (d.clone(), chat.id.clone());
        let (slug, path) = (workspace.slug.clone(), workspace.path.clone());
        let workspace_id = workspace.id.clone();
        tokio::spawn(async move {
            let dirs = std::iter::once(path)
                .chain(entries.iter().map(|entry| {
                    entry
                        .clone_path
                        .as_ref()
                        .map(|clone| clone.display().to_string())
                        .unwrap_or_default()
                }))
                .collect();
            // The sidecar module's own timeout ends a call it does not answer, and forgets it.
            let folders = d
                .chats
                .sidecar
                .call(SidecarCall::MemoryFolders(MemoryFoldersParams {
                    dirs,
                    gone: false,
                }))
                .await
                .map_err(anyhow::Error::from)
                .and_then(
                    |value| Ok(serde_json::from_value::<MemoryFoldersResult>(value)?.folders),
                );
            let folders = match folders {
                Ok(folders) => folders,
                Err(error) => {
                    tracing::warn!(
                        error = format!("{error:#}"),
                        chat = chat_id,
                        "could not locate the memory folders to copy notes to"
                    );
                    return;
                }
            };
            let repos = entries
                .into_iter()
                .map(|entry| (entry.repo, entry.path))
                .collect();
            let Some((source, repos)) = crate::memory_notes::with_folders(repos, folders) else {
                tracing::warn!(
                    chat = chat_id,
                    "the sidecar did not name every memory folder: no note copied"
                );
                return;
            };
            // Once archived, the workspace's folder is gone and the sidecar names no memory folder
            // for it: the night's pass reads its notes from the one named now.
            if let Err(error) = d
                .store
                .set_workspace_memory_folder(&workspace_id, &source.display().to_string())
            {
                tracing::warn!(%error, chat = chat_id, "could not record the workspace's memory folder");
            }
            let _ = tokio::task::spawn_blocking(move || {
                let date = chrono::Local::now().format("%Y-%m-%d").to_string();
                let origin = crate::memory_notes::Origin {
                    workspace: &slug,
                    chat: &chat_id,
                    date: &date,
                };
                // Read at each write: the user may turn them off while a pass waits.
                let writes_on = |repo: &str| d.settings.get().clone_claude_memory_writes_of(repo);
                for (repo, file) in
                    crate::memory_notes::copy_notes(&source, &repos, &origin, &d.store, &writes_on)
                {
                    tracing::info!(
                        repo,
                        file,
                        chat = chat_id,
                        "copied a memory note to its repo's memory"
                    );
                }
            })
            .await;
        });
    }

    /// The user's messages a chat's last turn answers: its own, or, when Chauffeur resumed the failed
    /// turn before it, that one's.
    fn turn_messages(&self, chat_id: &str) -> Vec<String> {
        let d = self.d();
        let ends = d
            .store
            .last_events_of_type(chat_id, "turn_ended", 3)
            .unwrap_or_default();
        let since = |end: Option<&EventEnvelope>| -> Vec<String> {
            let seq = end.and_then(|end| end.seq).unwrap_or(0);
            let sent = d.store.events_of_type_after(chat_id, "user_message", seq);
            let sent = sent.unwrap_or_default().into_iter();
            sent.filter_map(|envelope| match envelope.event {
                Event::Chat {
                    event: ChatEvent::UserMessage { text, .. },
                    ..
                } => Some(text),
                _ => None,
            })
            .collect()
        };
        let before = ends.get(1);
        let failed = before.is_some_and(|end| {
            matches!(
                &end.event,
                Event::Chat {
                    event: ChatEvent::TurnEnded {
                        outcome: TurnOutcome::Error,
                        ..
                    },
                    ..
                }
            )
        });
        let own = since(before);
        // Without a message of its own, it may as well be a background task's end that started it.
        let resumed = || {
            let key = format!("{FAILED_RESUME_KEY}{chat_id}");
            let asked = self.last_seq(chat_id, "user_message").unwrap_or(0);
            d.store.kv_get(&key).ok().flatten() == Some(asked.to_string())
        };
        if own.is_empty() && failed && resumed() {
            return since(ends.get(2));
        }
        own
    }

    /// The agent said which permission mode it runs in: clients see it on the chat.
    fn effective_mode(&self, chat: ChatInfo, mode: PermissionMode) {
        let before = self
            .effective_modes
            .lock()
            .unwrap()
            .insert(chat.id.clone(), mode);
        if before != Some(mode) {
            self.d().events.registry(RegistryEvent::ChatUpserted {
                chat: self.as_seen(chat),
            });
        }
    }

    fn mcp_status(&self, chat: ChatInfo, servers: Vec<McpServer>) {
        let before = self
            .mcp_servers
            .lock()
            .unwrap()
            .insert(chat.id.clone(), servers.clone());
        if before.as_ref() != Some(&servers) {
            self.d().events.registry(RegistryEvent::ChatUpserted {
                chat: self.as_seen(chat),
            });
        }
    }

    /// Connects one of a chat's MCP servers again: its login (the URL for the user to open) when
    /// it needs one, a reconnection otherwise. The session reports the outcome with `mcp_status`.
    /// One that closed since it showed the server (left idle, to free its memory) starts again for
    /// it, the conversation kept.
    pub async fn mcp_connect(&self, key: &str, server: &str) -> Result<McpConnectResult> {
        let id = self.resolve(key)?.id;
        // The user is at it: the session is not closed as idle under the login.
        self.touch(&id);
        self.session_for_login(&id, server).await?;
        let value = self
            .sidecar
            .call(SidecarCall::SessionMcpConnect(SessionMcpParams {
                chat_id: id,
                server: server.to_string(),
            }))
            .await?;
        Ok(serde_json::from_value(value)?)
    }

    /// Has the chat's session run for a login to `server`, which it showed. Where the chat stands
    /// is read under its start lock: a message may be starting it, the user closing it.
    async fn session_for_login(&self, id: &str, server: &str) -> Result<()> {
        let d = self.d();
        let lock = self.start_lock(id);
        let _guard = lock.lock().await;
        let chat = self.current(id)?;
        let admission = d.execution.admit(&chat.workspace_id)?;
        if self.is_live(id) {
            // Its agent knows which servers it has, better than what it has shown so far: a message
            // may have just started it.
            return Ok(());
        }
        let shown = (self.mcp_servers.lock().unwrap().get(id))
            .is_some_and(|servers| servers.iter().any(|s| s.name == server));
        if !shown {
            return Err(Error::Conflict(
                "the chat's agent is not running: send it a message first".into(),
            ));
        }
        let open = || -> Result<()> {
            let ready = d.workspaces.row(&chat.workspace_id)?.state == WorkspaceState::Ready;
            if ready && !chat.closed {
                return Ok(());
            }
            Err(Error::Conflict(
                "the chat is closed: open it again to connect its servers".into(),
            ))
        };
        open()?;
        self.require_native_context(id)?;
        let started = self
            .start_session_locked(&chat, None, Vec::new(), None, &admission)
            .await;
        // Archived while it started: the archive saw no session to stop, and a start that failed
        // then says so over the closed chat.
        if let Err(closed) = open() {
            self.end_session(id, "The workspace was archived").await;
            self.set_status(&self.current(id)?, ChatStatus::Closed);
            return Err(closed);
        }
        started
    }

    /// Follows the tasks a chat's agent runs; true when their number changed.
    fn track_task(&self, chat_id: &str, event: &ChatEvent) -> bool {
        self.track_background_subagent(chat_id, event);
        let changed = {
            let mut tasks = self.tasks.lock().unwrap();
            match event {
                ChatEvent::TaskStarted { task_id, .. } => tasks
                    .entry(chat_id.to_string())
                    .or_default()
                    .insert(task_id.clone()),
                ChatEvent::TaskEnded { task_id, .. } => {
                    let removed = tasks
                        .get_mut(chat_id)
                        .is_some_and(|running| running.remove(task_id));
                    if tasks.get(chat_id).is_some_and(HashSet::is_empty) {
                        tasks.remove(chat_id);
                    }
                    removed
                }
                _ => false,
            }
        };
        if changed {
            self.save_tasks();
        }
        changed
    }

    fn track_background_subagent(&self, chat_id: &str, event: &ChatEvent) {
        let mut running = self.background_subagents.lock().unwrap();
        match event {
            ChatEvent::TaskStarted {
                task_id,
                kind: TaskKind::Subagent,
                background: true,
                ..
            } => {
                running
                    .entry(chat_id.to_string())
                    .or_default()
                    .insert(task_id.clone());
            }
            ChatEvent::TaskEnded { task_id, .. } => {
                if let Some(ids) = running.get_mut(chat_id) {
                    ids.remove(task_id);
                    if ids.is_empty() {
                        running.remove(chat_id);
                    }
                }
            }
            _ => {}
        }
    }

    /// Keeps the running tasks in the store, for a daemon restart to report them stopped.
    fn save_tasks(&self) {
        let json = serde_json::to_string(&*self.tasks.lock().unwrap()).unwrap_or_default();
        if let Err(error) = self.d().store.kv_set(RUNNING_TASKS_KEY, &json) {
            tracing::warn!(%error, "could not keep the running tasks");
        }
    }

    /// A chat's number of running tasks changed: the chat and its workspace are published again,
    /// for the sidebar of clients that do not follow the chat.
    fn publish_tasks(&self, chat_id: &str) {
        let d = self.d();
        let Ok(chat) = self.current(chat_id) else {
            return;
        };
        d.events
            .registry(RegistryEvent::ChatUpserted { chat: chat.clone() });
        crate::routines::run_changed(&d, &chat.id);
        d.workspaces.publish(&chat.workspace_id);
    }

    /// The agent session of a chat is gone (the sidecar exited, the daemon restarted): its tasks
    /// went with it.
    fn end_tasks(&self, chat_id: &str, why: &str) {
        self.background_subagents.lock().unwrap().remove(chat_id);
        let ids = self.tasks.lock().unwrap().remove(chat_id);
        let Some(ids) = ids else {
            return;
        };
        self.save_tasks();
        let d = self.d();
        let Ok(chat) = self.current(chat_id) else {
            return;
        };
        let mut ids: Vec<String> = ids.into_iter().collect();
        ids.sort();
        for task_id in ids {
            d.events.chat(
                &chat.workspace_id,
                &chat.id,
                ChatEvent::TaskEnded {
                    task_id,
                    status: TaskStatus::Stopped,
                    summary: Some(why.to_string()),
                },
            );
        }
        self.publish_tasks(chat_id);
    }

    /// A tool result's images (a screenshot, an image the agent read), saved in the workspace's
    /// notes folder like a message's: the event keeps where they are, not their bytes.
    fn save_tool_images(&self, workspace_id: &str, event: ChatEvent) -> ChatEvent {
        let ChatEvent::ToolResult {
            tool_use_id,
            output,
            is_error,
            images: Some(images),
            ..
        } = event
        else {
            return event;
        };
        let saved: Vec<_> = match self.d().workspaces.row(workspace_id) {
            Ok(row) => images
                .iter()
                .take(attachments::MAX_ATTACHMENTS)
                .filter_map(|image| {
                    match attachments::save(
                        &row.path,
                        std::slice::from_ref(image),
                        attachments::Accept::Images,
                    ) {
                        Ok(mut saved) => saved.pop(),
                        Err(error) => {
                            tracing::warn!(%error, "could not keep an image of a tool result");
                            None
                        }
                    }
                })
                .collect(),
            Err(_) => Vec::new(),
        };
        ChatEvent::ToolResult {
            tool_use_id,
            output,
            is_error,
            images: None,
            attachments: (!saved.is_empty()).then_some(saved),
        }
    }

    /// What the user is told of a run whose conversation comes to rest as `chat` is.
    fn routine_notification(
        &self,
        chat: &ChatInfo,
        outcome: TurnOutcome,
    ) -> Option<RoutineNotification> {
        // Its session has just started, and its turn is to come.
        if chat.status == ChatStatus::Idle && self.going_on.lock().unwrap().contains(&chat.id) {
            return Some(RoutineNotification::Silent);
        }
        crate::routines::rests(&self.d(), chat, outcome).unwrap_or_else(|error| {
            tracing::warn!(%error, chat = chat.id, "could not tell what became of a routine's run");
            None
        })
    }

    pub(crate) fn mark_run_failed(&self, chat: &ChatInfo) {
        self.set_status(chat, ChatStatus::Error);
    }

    fn set_status(&self, chat: &ChatInfo, status: ChatStatus) {
        self.set_status_with_notification(chat, status, None);
    }

    fn set_status_with_notification(
        &self,
        chat: &ChatInfo,
        status: ChatStatus,
        notification: Option<RoutineNotification>,
    ) {
        let d = self.d();
        let mut chat = match d.store.chat(&chat.id) {
            Ok(Some(chat)) => self.as_seen(chat),
            _ => chat.clone(),
        };
        let publish = |mut chat: ChatInfo, notification| {
            chat.routine_notification = notification;
            d.events.registry(RegistryEvent::ChatUpserted { chat });
        };
        if chat.status == status {
            if notification.is_some() {
                crate::routines::run_changed(&d, &chat.id);
                publish(chat, notification);
            }
            return;
        }
        let before = chat.status;
        if self.keeps_question(&chat) {
            self.withdraw_questions(&chat);
            chat.open_requests = Vec::new();
        }
        chat.status = status;
        if let Err(error) = d.store.update_chat(&chat) {
            tracing::error!(%error, "could not store a chat status");
        }
        if needs_attention(before, status)
            && let Err(error) = d.store.set_workspace_attention(&chat.workspace_id)
        {
            tracing::error!(%error, "could not mark a workspace unread");
        }
        d.events.chat(
            &chat.workspace_id,
            &chat.id,
            ChatEvent::StatusChanged { status },
        );
        // The status is an event of the chat too: told as its last activity, so that a later
        // reading gives the same moment.
        if let Ok(Some(at)) = d.store.chat_last_event_at(&chat.id) {
            chat.last_activity_at = Some(at);
        }
        let notification = notification.or_else(|| match status {
            ChatStatus::Error => self.routine_notification(&chat, TurnOutcome::Error),
            ChatStatus::Idle => self.routine_notification(&chat, TurnOutcome::Interrupted),
            _ => None,
        });
        // First: who tells of the run reads there what came of it. At work, it stands as it did.
        let at_work = |status| matches!(status, ChatStatus::Starting | ChatStatus::Working);
        if !(at_work(before) && at_work(status)) {
            crate::routines::run_changed(&d, &chat.id);
        }
        publish(chat.clone(), notification);
        d.workspaces.publish(&chat.workspace_id);
        if before == ChatStatus::Working && status == ChatStatus::Idle {
            // Its agent may have committed, pushed or opened a pull request.
            crate::prs::forget_status(&chat.workspace_id);
            d.events.report(Activity::TurnEnded);
        }
    }

    /// An exploration became a workspace: its chats leave plan mode, and their sessions close so
    /// that the next message resumes them able to write, the conversation kept.
    pub async fn workspace_promoted(&self, workspace_id: &str, branch: &str) {
        let d = self.d();
        for mut chat in d.store.chats_of(workspace_id).unwrap_or_default() {
            if chat.permission_mode == PermissionMode::Plan {
                chat.permission_mode = PermissionMode::default();
                let _ = d.store.update_chat(&chat);
                d.events.registry(RegistryEvent::ChatUpserted {
                    chat: self.as_seen(chat.clone()),
                });
            }
            if self.is_live(&chat.id) {
                let _ = self
                    .sidecar
                    .call(SidecarCall::SessionStop(SessionParams {
                        chat_id: chat.id.clone(),
                    }))
                    .await;
                self.session_over(&chat.id);
            }
            self.notice(
                &chat,
                NoticeLevel::Info,
                format!(
                    "This exploration is now a workspace on branch {branch}: from the next message the agent can edit files, run them and commit"
                ),
            );
        }
    }

    pub(crate) fn notice(&self, chat: &ChatInfo, level: NoticeLevel, message: String) {
        self.notice_with(chat, level, message, None);
    }

    fn notice_with(
        &self,
        chat: &ChatInfo,
        level: NoticeLevel,
        message: String,
        remedy: Option<TurnRemedy>,
    ) {
        self.d().events.chat(
            &chat.workspace_id,
            &chat.id,
            ChatEvent::Notice {
                level,
                message,
                badge: None,
                remedy,
            },
        );
    }

    /// The sidecar died: every session is gone. While the daemon stops, chats keep their status,
    /// for its next start to resume their turns.
    pub fn on_sidecar_exit(&self) {
        let d = self.d();
        if d.shutdown.is_cancelled() {
            return;
        }
        let live = std::mem::take(&mut *self.live.lock().unwrap());
        self.pending.lock().unwrap().clear();
        self.in_turn.lock().unwrap().clear();
        self.sessions_gone();
        for id in live {
            self.servers_gone(&id);
        }
        let with_tasks: Vec<String> = self.tasks.lock().unwrap().keys().cloned().collect();
        for chat_id in with_tasks {
            self.end_tasks(&chat_id, "The agent process stopped");
        }
        // What is under way for a run between two models goes on.
        let but = crate::routines::between_models(&d);
        self.turns_cut("The agent process stopped", NoticeLevel::Error, &but);
    }

    /// At daemon start: sessions of the previous daemon are gone.
    pub fn recover_after_restart(&self) {
        let d = self.d();
        // Tasks running when the previous daemon stopped went with its sidecar.
        let left: HashMap<String, HashSet<String>> = d
            .store
            .kv_get(RUNNING_TASKS_KEY)
            .ok()
            .flatten()
            .and_then(|json| serde_json::from_str(&json).ok())
            .unwrap_or_default();
        if !left.is_empty() {
            *self.tasks.lock().unwrap() = left.clone();
            for chat_id in left.keys() {
                self.end_tasks(chat_id, "Chauffeur restarted");
            }
        }
        *self.auto_resumed.lock().unwrap() = d
            .store
            .kv_get(AUTO_RESUMED_KEY)
            .ok()
            .flatten()
            .and_then(|json| serde_json::from_str(&json).ok())
            .unwrap_or_default();
        let between_models = match d.settings.get().resume_interrupted_turns {
            true => crate::routines::between_models(&d),
            false => HashSet::new(),
        };
        self.turns_cut(
            "Chauffeur restarted and interrupted the agent",
            NoticeLevel::Warning,
            &between_models,
        );
        self.close_answered();
        crate::routines::take_up(&d, &between_models);
    }

    /// The agents' sessions went away under their chats (`why` says how, to the user), `but` some
    /// that are left as they are. A chat cut while working resumes its turn on its own
    /// (`resume_interrupted_turns`), unless it was resumed so already since its last turn, or the
    /// user had just stopped it; one waiting for the user waits for their answer to its question, or
    /// for a message.
    fn turns_cut(&self, why: &str, level: NoticeLevel, but: &HashSet<String>) {
        let d = self.d();
        // First, while the chats still read as they were: a call that waits sees none answer.
        let owed = self.take_over_answers_owed();
        let resume = d.settings.get().resume_interrupted_turns;
        for chat in d.store.all_chats().unwrap_or_default() {
            if but.contains(&chat.id)
                || !matches!(
                    chat.status,
                    ChatStatus::Working | ChatStatus::Starting | ChatStatus::NeedsInput
                )
            {
                continue;
            }
            let starting = chat.status == ChatStatus::Starting;
            // Its message is still on its way, or its start fails with the agents' process and says
            // so itself.
            if starting
                && (self.underway.lock().unwrap().contains_key(&chat.id)
                    || self.start_lock(&chat.id).try_lock().is_err())
            {
                continue;
            }
            let again = self.forget_auto_resume(&chat.id);
            // Its agent went before it could say so.
            if !starting && self.stopped_by_the_user(&chat.id).unwrap_or(false) {
                self.cancel_open_requests(&chat, &HashSet::new());
                self.on_event(&chat.id, interrupted());
                continue;
            }
            if chat.status == ChatStatus::NeedsInput
                && self.keep_questions(&chat, why).unwrap_or(false)
            {
                continue;
            }
            // What waits is then the user's message, not a turn to resume.
            let unread = self.cut_before_it_read(&chat).unwrap_or_default();
            let resumes = resume
                && !again
                && unread.is_none()
                && chat.status != ChatStatus::NeedsInput
                && chat.agent_session_id.is_some();
            let message = if resumes {
                format!("{why}: the agent resumes its turn")
            } else if let Some(in_doubt) = unread {
                match in_doubt {
                    true => format!("{why}: it may not have got your message"),
                    false => format!("{why} before it got your message"),
                }
            } else if again {
                format!(
                    "{why} again before the agent's resumed turn ended; send a message to resume"
                )
            } else {
                format!("{why}; send a message to resume")
            };
            self.cancel_open_requests(&chat, &HashSet::new());
            self.notice(&chat, level, message);
            if !resumes {
                // The user has to send a message, even where the agent had only started.
                let told = d
                    .store
                    .set_last_turn_error(&chat.id, Some(why))
                    .and_then(|_| d.store.set_workspace_attention(&chat.workspace_id));
                if let Err(error) = told {
                    tracing::warn!(%error, chat = chat.id, "could not record how the turn ended");
                }
            }
            // Known before the chat reads idle: whoever waits for it waits for that turn's end.
            if resumes {
                self.auto_resumed.lock().unwrap().insert(chat.id.clone());
                self.save_auto_resumed();
            }
            self.set_status(&chat, ChatStatus::Idle);
            if resumes {
                self.resume_cut_turn(chat.id);
            }
        }
        for (parent, child) in owed {
            self.bring_answer(parent, child);
        }
    }

    /// Whether the user stopped the turn under way in a chat.
    fn stopped_by_the_user(&self, chat_id: &str) -> Result<bool> {
        let key = format!("{STOPPED_TURN_KEY}{chat_id}");
        let Some(stopped) = self.d().store.kv_get(&key)? else {
            return Ok(false);
        };
        let began = self.last_seq(chat_id, "turn_started")?;
        Ok(stopped == began.to_string() && began > self.last_seq(chat_id, "turn_ended")?)
    }

    /// Whether an agent that was cut did not get the message it was to work on, or may not have
    /// (true): the last one sent since a turn ended, before the one under way began if any did. None
    /// when it has a turn to resume, as it has once one began on a message in doubt.
    fn cut_before_it_read(&self, chat: &ChatInfo) -> Result<Option<bool>> {
        let ended = self.last_seq(&chat.id, "turn_ended")?;
        let began = self.last_seq(&chat.id, "turn_started")?;
        // A start is of a turn to come, whether or not the one before was cut.
        let in_turn = began > ended && chat.status != ChatStatus::Starting;
        let sent = self
            .d()
            .store
            .events_of_type_after(&chat.id, "user_message", ended)?;
        let asked = sent
            .into_iter()
            .rfind(|message| !in_turn || message.seq < Some(began));
        let Some(Event::Chat {
            event:
                ChatEvent::UserMessage {
                    message_id: Some(asked),
                    ..
                },
            ..
        }) = asked.map(|message| message.event)
        else {
            return Ok(None);
        };
        let lost = chat.undelivered.iter().find(|m| m.message_id == asked);
        Ok(lost
            .map(|message| message.in_doubt)
            .filter(|in_doubt| !(in_turn && *in_doubt)))
    }

    /// Closes the permission requests, questions and elicitations a cut session left open, `but`
    /// some: their cards would stay answerable on screen, and no answer could reach a session that
    /// is gone.
    fn cancel_open_requests(&self, chat: &ChatInfo, but: &HashSet<String>) {
        for request_id in open_requests(&self.d().store, &chat.id) {
            if !but.contains(&request_id) {
                self.cancel_request(chat, request_id);
            }
        }
    }

    fn cancel_request(&self, chat: &ChatInfo, request_id: String) {
        let d = self.d();
        if d.sessions.is_request(&request_id) {
            return;
        }
        d.events.chat(
            &chat.workspace_id,
            &chat.id,
            ChatEvent::RequestResolved {
                request_id,
                outcome: "cancelled".into(),
                rules: None,
                run_command: None,
                answers: None,
            },
        );
    }

    /// Starts the session of a chat whose turn was cut, telling the agent what happened.
    fn resume_cut_turn(&self, chat_id: String) {
        let d = self.d();
        tokio::spawn(async move {
            let resumed = async {
                let chat = d.chats.current(&chat_id)?;
                let admission = d.execution.admit(&chat.workspace_id)?;
                let prompt = d.chats.resume_prompt(&chat.id)?;
                let (prompt, said) = d.chats.with_notes(&chat, &prompt);
                d.chats
                    .start_session_admitted(&chat, Some(prompt), Vec::new(), None, &admission)
                    .await?;
                crate::user_changes::told(&chat.id, said);
                Ok::<_, Error>(())
            }
            .await;
            let Err(error) = resumed else { return };
            tracing::warn!(%error, chat = chat_id, "could not resume an interrupted turn");
            d.chats.forget_auto_resume(&chat_id);
            // The daemon stops before the turn could resume: the next one resumes it, its one
            // resume not spent.
            if d.shutdown.is_cancelled() {
                if let Ok(chat) = d.chats.current(&chat_id) {
                    d.chats.set_status(&chat, ChatStatus::Starting);
                }
                return;
            }
            let why = format!("Could not resume the agent's turn: {error}");
            if let Err(error) = d.store.set_last_turn_error(&chat_id, Some(&why)) {
                tracing::warn!(%error, chat = chat_id, "could not record how the turn ended");
            }
            if let Ok(chat) = d.chats.current(&chat_id) {
                let message = format!("{why}; send a message to resume");
                d.chats.notice(&chat, NoticeLevel::Error, message);
                d.events.registry(RegistryEvent::ChatUpserted {
                    chat: d.chats.as_seen(chat),
                });
            }
        });
    }

    /// The user is back: each idle chat whose last turn failed on an error that trying again could
    /// cure (no network, DNS, a captive portal's certificate, an overloaded API) resumes it, once
    /// per message of the user's, even hours later. Only once its agent's API answers: back while
    /// the network is still down (a Mac waking before its Wi-Fi joins, a portal not signed in
    /// yet), the turn waits for the next time, its one resume not spent. Returns how many chats
    /// have such a turn; they resume in the background, after the check.
    pub fn resume_failed_turns(&self) -> Result<usize> {
        if !self.d().settings.get().resume_interrupted_turns {
            return Ok(0);
        }
        let found = self.failed_turns()?.len();
        if found == 0 {
            return Ok(0);
        }
        let d = self.d();
        tokio::spawn(async move {
            let _pass = d.chats.failed_resume_pass.lock().await;
            let failed = match d.chats.failed_turns() {
                Ok(failed) => failed,
                Err(error) => {
                    tracing::warn!(%error, "could not list the failed turns to resume");
                    return;
                }
            };
            let mut reachable: HashMap<AgentKind, bool> = HashMap::new();
            for turn in failed {
                let agent = turn.chat.agent;
                let up = match reachable.get(&agent) {
                    Some(up) => *up,
                    None => {
                        let up = d.chats.api_reachable(agent).await;
                        reachable.insert(agent, up);
                        up
                    }
                };
                if !up {
                    continue;
                }
                // The user may have written to it, or closed it, while the API was asked.
                let chat = d.store.chat(&turn.chat.id).ok().flatten();
                let Some(turn) = chat.and_then(|chat| d.chats.failed_turn(chat).ok().flatten())
                else {
                    continue;
                };
                d.chats.resume_failed_turn(turn);
            }
        });
        Ok(found)
    }

    fn failed_turns(&self) -> Result<Vec<FailedTurn>> {
        let mut found = Vec::new();
        for chat in self.d().store.all_chats()? {
            found.extend(self.failed_turn(chat)?);
        }
        Ok(found)
    }

    /// The last turn of an idle chat, failed on an error that trying again could cure, with no
    /// message of the user's since and not resumed yet for the last one. Not that of a chat whose
    /// agent did not get a message, which is the user's to send, nor of a run that waits for them
    /// to send it on with another model, nor of one on its way there or started again soon.
    fn failed_turn(&self, chat: ChatInfo) -> Result<Option<FailedTurn>> {
        let d = self.d();
        if chat.status != ChatStatus::Idle || chat.closed || chat.agent_session_id.is_none() {
            return Ok(None);
        }
        let last = d.store.last_events_of_type(&chat.id, "turn_ended", 1)?;
        let Some(EventEnvelope {
            seq,
            ts: failed_at,
            event:
                Event::Chat {
                    event:
                        ChatEvent::TurnEnded {
                            outcome: TurnOutcome::Error,
                            error: Some(error),
                            unavailable,
                            ..
                        },
                    ..
                },
        }) = last.into_iter().next()
        else {
            return Ok(None);
        };
        // What its agent names comes before what its words look like.
        let passing = match unavailable {
            Some(why) => why == ModelUnavailable::Overloaded,
            None => is_retryable(&error),
        };
        let asked = self.last_seq(&chat.id, "user_message")?;
        let ended = seq.unwrap_or(0);
        let key = format!("{FAILED_RESUME_KEY}{}", chat.id);
        if !passing
            // Copied with the conversation it was forked from, which goes on with it.
            || failed_at < chat.created_at
            || asked > ended
            || d.store.kv_get(&key)?.as_deref() == Some(&asked.to_string())
            || self.lacks_messages(&chat.id)?
            // It goes on where its workspace went.
            || crate::relay::machine_of(&d, &chat.workspace_id).is_some()
            || crate::routines::waits_to_be_sent_on(&d, &chat)?
            || crate::routines::starts_again(&d, &chat.id)?
        {
            return Ok(None);
        }
        Ok(Some(FailedTurn {
            chat,
            key,
            asked,
            ended,
            error,
            failed_at,
        }))
    }

    /// Whether `agent`'s API answers over HTTPS: any HTTP answer will do, even an error; no
    /// connection, a name that does not resolve or a certificate that is not the API's (a
    /// captive portal's) will not.
    pub(crate) async fn api_reachable(&self, agent: AgentKind) -> bool {
        if let Some(down) = &*self.apis_down_override.lock().unwrap() {
            return !down.contains(&agent);
        }
        let url = match agent {
            AgentKind::Claude => "https://api.anthropic.com/",
            AgentKind::Codex => "https://api.openai.com/",
            AgentKind::Vibe => "https://api.mistral.ai/",
        };
        let client = match reqwest::Client::builder()
            .timeout(API_PROBE_TIMEOUT)
            .redirect(reqwest::redirect::Policy::none())
            .build()
        {
            Ok(client) => client,
            Err(error) => {
                tracing::warn!(%error, "could not check whether the API answers");
                return true;
            }
        };
        match client.head(url).send().await {
            Ok(_) => true,
            Err(error) => {
                tracing::info!(%error, url, "the API does not answer yet: what needs it waits");
                false
            }
        }
    }

    /// Answers whether the agents' APIs answer from now on, without asking them: tests run
    /// offline.
    pub fn use_api_reachable(&self, up: bool) {
        self.use_apis_down(if up { &[] } else { &AgentKind::ALL });
    }

    /// As `use_api_reachable`: those of these agents alone do not answer.
    pub fn use_apis_down(&self, agents: &[AgentKind]) {
        *self.apis_down_override.lock().unwrap() = Some(agents.to_vec());
    }

    /// Whether a chat is where its failed turn left it: open, idle, without a word of the user's
    /// since, and not resumed yet.
    fn still_failed(&self, turn: &FailedTurn) -> Result<bool> {
        let d = self.d();
        let chat = self.current(&turn.chat.id)?;
        Ok(!chat.closed
            && chat.status == ChatStatus::Idle
            && d.settings.get().resume_interrupted_turns
            && d.store.kv_get(&turn.key)?.as_deref() != Some(&turn.asked.to_string())
            && self.last_seq(&chat.id, "user_message")? == turn.asked
            && self.last_seq(&chat.id, "turn_ended")? == turn.ended)
    }

    /// Hands the agent of a chat whose turn failed the prompt to carry on.
    fn resume_failed_turn(&self, turn: FailedTurn) {
        let d = self.d();
        tokio::spawn(async move {
            let chat_id = turn.chat.id.clone();
            let prompt = retry_prompt(&turn.error, &turn.failed_at);
            let resumed = async {
                let chat = d.chats.current(&chat_id)?;
                let admission = d.execution.admit(&chat.workspace_id)?;
                let (prompt, said) = d.chats.with_notes(&chat, &prompt);
                let (prompt, moved) = d.chats.with_moved(&chat, prompt).await;
                let (prompt, imported) = d.chats.with_import_note(&chat, prompt);
                d.chats.require_native_context(&chat.id)?;
                let lock = d.chats.start_lock(&chat.id);
                let _guard = lock.lock().await;
                // The user closed it or wrote to it while this was made ready: it is theirs.
                if !d.chats.still_failed(&turn)? {
                    return Ok(());
                }
                d.store.kv_set(&turn.key, &turn.asked.to_string())?;
                let why = &turn.error;
                d.chats.notice(
                    &chat,
                    NoticeLevel::Warning,
                    format!("The last turn failed ({why}): the agent resumes it"),
                );
                d.chats
                    .start_session_locked(&chat, Some(prompt), Vec::new(), None, &admission)
                    .await?;
                d.chats.told_what_moved(&chat, moved);
                d.chats.told_where_it_lives(&chat, imported);
                crate::user_changes::told(&chat.id, said);
                Ok::<_, Error>(())
            }
            .await;
            let Err(error) = resumed else { return };
            tracing::warn!(%error, chat = chat_id, "could not resume a failed turn");
            // The user is told, once: not again each time they move.
            if let Err(error) = d.store.kv_set(&turn.key, &turn.asked.to_string()) {
                tracing::warn!(%error, chat = chat_id, "could not keep a failed turn's resume");
            }
            if let Ok(chat) = d.chats.current(&chat_id) {
                d.chats.notice(
                    &chat,
                    NoticeLevel::Error,
                    format!("Could not resume the agent's turn: {error}; send a message to resume"),
                );
            }
        });
    }

    /// The chat ended a turn, or was cut again: Chauffeur may resume it again. Returns whether it
    /// had been resumed on its own.
    fn forget_auto_resume(&self, chat_id: &str) -> bool {
        let removed = self.auto_resumed.lock().unwrap().remove(chat_id);
        if removed {
            self.save_auto_resumed();
        }
        removed
    }

    fn save_auto_resumed(&self) {
        let json = serde_json::to_string(&*self.auto_resumed.lock().unwrap()).unwrap_or_default();
        if let Err(error) = self.d().store.kv_set(AUTO_RESUMED_KEY, &json) {
            tracing::warn!(%error, "could not keep the chats resumed after a restart");
        }
    }

    /// Checked handoff stop for registered sessions only. The caller must install/drain the
    /// admission fence and hold its stop-attempt guard. Preserve tabs, conversations and queues.
    /// Old generations and missing/legacy receipts remain uncertain, even after a successful RPC.
    pub(crate) async fn stop_workspace_and_wait(&self, workspace: &str) -> Result<()> {
        let d = self.d();
        let mut ids: HashSet<String> = d
            .store
            .chats_of(workspace)?
            .into_iter()
            .filter(|chat| self.is_live(&chat.id))
            .map(|chat| chat.id)
            .collect();
        ids.extend(
            crate::workspace_launches::unresolved(&d.store, workspace)?
                .into_iter()
                .map(|launch| launch.chat),
        );
        let results =
            futures_util::future::join_all(ids.iter().map(|id| self.stop_agent_checked(id))).await;
        for result in results {
            result?;
        }
        Ok(())
    }

    async fn stop_agent_checked(&self, id: &str) -> Result<()> {
        let lock = self.start_lock(id);
        let _guard = lock.lock().await;
        let result = self
            .sidecar
            .call(SidecarCall::SessionStop(SessionParams {
                chat_id: id.to_owned(),
            }))
            .await?;
        if !result
            .get("confirmed_launch_ids")
            .and_then(serde_json::Value::as_array)
            .is_some_and(|ids| !ids.is_empty())
        {
            return Err(Error::Unavailable(
                "Native session stop has no exact launch receipt; retain the workspace fence"
                    .into(),
            ));
        }
        self.session_over(id);
        self.pending.lock().unwrap().remove(id);
        self.stale_briefing.lock().unwrap().remove(id);
        self.in_turn.lock().unwrap().remove(id);
        self.end_tasks(id, "The workspace is stopping for handoff");
        if let Ok(chat) = self.current(id)
            && matches!(
                chat.status,
                ChatStatus::Working | ChatStatus::Starting | ChatStatus::NeedsInput
            )
        {
            self.set_status(&chat, ChatStatus::Idle);
        }
        Ok(())
    }

    /// Stops the sessions of an archived workspace; its chats become read-only.
    pub async fn close_workspace(&self, workspace_id: &str) {
        let d = self.d();
        for chat in d.store.chats_of(workspace_id).unwrap_or_default() {
            if self.is_live(&chat.id) {
                let _ = self
                    .sidecar
                    .call(SidecarCall::SessionStop(SessionParams {
                        chat_id: chat.id.clone(),
                    }))
                    .await;
                self.live.lock().unwrap().remove(&chat.id);
            }
            self.withdraw_questions(&chat);
            self.in_turn.lock().unwrap().remove(&chat.id);
            self.end_tasks(&chat.id, "The workspace was archived");
            self.set_status(&chat, ChatStatus::Closed);
        }
    }

    /// Keep a blocked task in history, including attachments, without scheduling a turn.
    fn model_unavailable(
        &self,
        chat: &ChatInfo,
        workspace: &WorkspaceRow,
        route: ModelRoute,
        prompt: Option<&str>,
        images: &[ImageInput],
    ) -> Result<bool> {
        match route {
            ModelRoute::Unavailable(reason) => {
                if prompt.is_some() || !images.is_empty() {
                    let first = self.record_first_message(
                        chat,
                        workspace,
                        prompt.unwrap_or_default().into(),
                        images,
                    )?;
                    self.not_received(&chat.id, &first.message_id, false);
                    self.set_status(chat, ChatStatus::Error);
                }
                self.notice(chat, NoticeLevel::Error, reason);
                return Ok(true);
            }
            ModelRoute::Selected(Some(message)) => self.notice(chat, NoticeLevel::Info, message),
            _ => {}
        }
        Ok(false)
    }

    /// The first message of a chat made while its workspace is being created, given once the
    /// chat exists (an imported design's chat, whose folder the message names): the agent gets
    /// it once the workspace is ready, as `create`'s prompt.
    pub(crate) fn hold_first(
        &self,
        chat: &ChatInfo,
        text: Option<String>,
        images: &[ImageInput],
        route: ModelRoute,
    ) -> Result<()> {
        let workspace = self.d().workspaces.row(&chat.workspace_id)?;
        if self.model_unavailable(chat, &workspace, route, text.as_deref(), images)? {
            return Ok(());
        }
        if let Some(text) = text {
            self.hold_first_message(chat, &workspace, text, images)?;
        }
        Ok(())
    }

    fn record_first_message(
        &self,
        chat: &ChatInfo,
        workspace: &WorkspaceRow,
        text: String,
        images: &[ImageInput],
    ) -> Result<Delivery> {
        let d = self.d();
        let attachments = attachments::save(&workspace.path, images, attachments::Accept::Files)?;
        let message_id = uuid::Uuid::now_v7().to_string();
        let since = self.last_seq(&chat.id, "user_message")?;
        self.track(&chat.id, &message_id)?;
        if let Err(error) = d.store.count_turn(&chat.workspace_id) {
            tracing::warn!(%error, workspace = chat.workspace_id, "could not count the message");
        }
        let sent = d
            .events
            .chat(
                &chat.workspace_id,
                &chat.id,
                ChatEvent::UserMessage {
                    text: text.clone(),
                    queued: false,
                    attachments: (!attachments.is_empty()).then(|| attachments.clone()),
                    message_id: Some(message_id.clone()),
                    suggested_by: None,
                    delegated_answer: None,
                    merged_pr: None,
                    conflicting_prs: None,
                    released_prs: None,
                    answers_to: None,
                },
            )
            .seq
            .unwrap_or(i64::MAX);
        Ok(Delivery {
            text,
            attachments,
            message_id,
            since,
            sent,
            read_now: false,
            answers: false,
        })
    }

    fn hold_first_message(
        &self,
        chat: &ChatInfo,
        workspace: &WorkspaceRow,
        text: String,
        images: &[ImageInput],
    ) -> Result<()> {
        let d = self.d();
        let message = self.record_first_message(chat, workspace, text, images)?;
        let first = FirstMessage {
            chat_id: chat.id.clone(),
            message,
        };
        self.first_messages
            .lock()
            .unwrap()
            .entry(workspace.id.clone())
            .or_default()
            .push(first);
        // A creation that failed meanwhile took the chat away, maybe after it forgot the first
        // messages: this one would be kept for nothing.
        if d.store.chat(&chat.id)?.is_none() {
            self.underway.lock().unwrap().remove(&chat.id);
            let mut all = self.first_messages.lock().unwrap();
            if let Some(firsts) = all.get_mut(&workspace.id) {
                firsts.retain(|first| first.chat_id != chat.id);
                if firsts.is_empty() {
                    all.remove(&workspace.id);
                }
            }
            return Err(Error::not_found(format!("workspace {}", workspace.slug)));
        }
        Ok(())
    }

    /// The workspace is ready, created or restored: the agents of the chats opened meanwhile
    /// start, on their first message, then on the messages sent to them since.
    pub async fn workspace_ready(&self, workspace_id: &str) {
        let d = self.d();
        let firsts = self
            .first_messages
            .lock()
            .unwrap()
            .remove(workspace_id)
            .unwrap_or_default();
        let Ok(workspace) = d.workspaces.row(workspace_id) else {
            return;
        };
        for FirstMessage { chat_id, message } in firsts {
            self.name_workspace_from(workspace_id, &message.text);
            let message = Delivery {
                attachments: attachments::moved_to(&workspace.path, message.attachments),
                ..message
            };
            let handed = match d.execution.admit(workspace_id) {
                Ok(admission) => {
                    self.hand_over(&chat_id, Some(message), Lost::Sure, &admission)
                        .await
                }
                Err(error) => {
                    self.not_received(&chat_id, &message.message_id, false);
                    Err(error)
                }
            };
            if let Err(error) = handed {
                tracing::warn!(%error, chat = chat_id, "the first message could not start the agent");
            }
        }
        for chat in d.store.chats_of(workspace_id).unwrap_or_default() {
            if chat.status == ChatStatus::Starting && !self.is_live(&chat.id) {
                self.set_status(&chat, ChatStatus::Idle);
                self.send_next_queued(chat.id.clone());
            }
        }
    }

    /// A restore (or an exploration's reactivation) that failed: the chats opened meanwhile are
    /// closed with the others, and those whose messages never reached their agent (a first message
    /// held, messages queued) are told so.
    pub async fn restore_failed(&self, workspace_id: &str) {
        let d = self.d();
        let held: HashSet<String> = self
            .first_messages
            .lock()
            .unwrap()
            .remove(workspace_id)
            .unwrap_or_default()
            .into_iter()
            .map(|first| {
                self.not_received(&first.chat_id, &first.message.message_id, false);
                first.chat_id
            })
            .collect();
        // Opened meanwhile: starting, where the archive left the others closed.
        let opened: Vec<ChatInfo> = d
            .store
            .chats_of(workspace_id)
            .unwrap_or_default()
            .into_iter()
            .filter(|chat| chat.status == ChatStatus::Starting)
            .collect();
        self.close_workspace(workspace_id).await;
        for chat in opened {
            let queued = !d.store.queue_of(&chat.id).unwrap_or_default().is_empty();
            if held.contains(&chat.id) || queued {
                self.notice(
                    &chat,
                    NoticeLevel::Warning,
                    "The workspace could not be restored before the agent got the messages sent here: they go with your next one, once it is back".into(),
                );
            }
        }
    }

    /// A creation that failed: its chats' first messages go with it.
    pub fn forget_creation(&self, workspace_id: &str) {
        let firsts = self.first_messages.lock().unwrap().remove(workspace_id);
        let mut underway = self.underway.lock().unwrap();
        for first in firsts.into_iter().flatten() {
            underway.remove(&first.chat_id);
        }
    }

    fn touch(&self, chat_id: &str) {
        // A new quiet spell logs what keeps the session again.
        self.kept_open.lock().unwrap().remove(chat_id);
        self.activity
            .lock()
            .unwrap()
            .insert(chat_id.to_string(), std::time::Instant::now());
    }

    /// The chats whose agent session is open, each with how long it has done nothing and, once
    /// closing it idle was tried in this quiet spell, what kept it open.
    pub fn live_sessions(&self) -> Vec<(String, std::time::Duration, Option<Vec<String>>)> {
        let live: Vec<String> = self.live.lock().unwrap().iter().cloned().collect();
        let kept_open = self.kept_open.lock().unwrap();
        live.into_iter()
            .map(|id| {
                let quiet = self.quiet_for(&id);
                let kept_by = kept_open.get(&id).cloned();
                (id, quiet, kept_by)
            })
            .collect()
    }

    /// How long a chat has done nothing (since the daemon started, for one silent since).
    fn quiet_for(&self, chat_id: &str) -> std::time::Duration {
        self.activity
            .lock()
            .unwrap()
            .get(chat_id)
            .copied()
            .unwrap_or(self.started)
            .elapsed()
    }

    /// Closes the sessions of the chats idle for `after`, to free their memory; the sidecar keeps
    /// one that is still busy (a background task that will wake the agent). The next message
    /// resumes the chat with its whole conversation. Returns the chats whose session closed.
    pub async fn close_idle_sessions(&self, after: std::time::Duration) -> Vec<String> {
        let live: Vec<String> = self.live.lock().unwrap().iter().cloned().collect();
        let mut closed = Vec::new();
        for id in live {
            if self.quiet_for(&id) < after {
                continue;
            }
            let lock = self
                .start_locks
                .lock()
                .unwrap()
                .entry(id.clone())
                .or_default()
                .clone();
            let _guard = lock.lock().await;
            let Ok(chat) = self.current(&id) else {
                continue;
            };
            if chat.status != ChatStatus::Idle || !self.is_live(&id) {
                continue;
            }
            match self
                .sidecar
                .call(SidecarCall::SessionCloseIdle(SessionParams {
                    chat_id: id.clone(),
                }))
                .await
                .and_then(|value| Ok(serde_json::from_value::<CloseIdleResult>(value)?))
            {
                Ok(result) if result.closed => {
                    self.session_over(&id);
                    self.kept_open.lock().unwrap().remove(&id);
                    tracing::info!(chat = %id, "idle session closed");
                    closed.push(id);
                }
                Ok(result) => self.log_kept_open(&id, result.kept_by.unwrap_or_default()),
                Err(error) => tracing::warn!(%error, chat = %id, "could not close an idle session"),
            }
        }
        closed
    }

    /// Logs what keeps an idle chat's session, and its memory, open: once, then on each change, so
    /// that a session held for days by a forgotten background task shows in the log.
    fn log_kept_open(&self, chat_id: &str, kept_by: Vec<String>) {
        let mut kept_open = self.kept_open.lock().unwrap();
        if kept_open.get(chat_id) == Some(&kept_by) {
            return;
        }
        let quiet_minutes = self.quiet_for(chat_id).as_secs() / 60;
        tracing::info!(chat = %chat_id, quiet_minutes, kept_by = %kept_by.join(", "), "idle session kept open");
        kept_open.insert(chat_id.to_string(), kept_by);
    }

    /// Whether a workspace's agents have all been left alone for `after`: none working, waiting
    /// for an answer or holding a session.
    pub fn workspace_quiet(&self, workspace_id: &str, after: std::time::Duration) -> bool {
        let chats = self.d().store.chats_of(workspace_id).unwrap_or_default();
        chats.iter().all(|chat| {
            !self.is_live(&chat.id)
                && !matches!(
                    chat.status,
                    ChatStatus::Working | ChatStatus::NeedsInput | ChatStatus::Starting
                )
                && self.quiet_for(&chat.id) >= after
        })
    }

    /// When a workspace's chats last did something (since the daemon started, for silent ones).
    pub fn workspace_quiet_since(&self, workspace_id: &str) -> std::time::Instant {
        let activity = self.activity.lock().unwrap();
        self.d()
            .store
            .chats_of(workspace_id)
            .unwrap_or_default()
            .iter()
            .filter_map(|chat| activity.get(&chat.id).copied())
            .max()
            .unwrap_or(self.started)
    }

    /// What `agent`'s sessions start with changed (its CLI, a setting): each closes as soon as it is
    /// idle (now, or at its next message once idle), and the next message resumes it with what holds
    /// now, the conversation kept. Neither a working agent nor a task it left running is interrupted.
    pub async fn renew_sessions(&self, agent: AgentKind) {
        for id in self.with_session() {
            let Ok(chat) = self.current(&id) else {
                continue;
            };
            if chat.agent != agent {
                continue;
            }
            self.stale_briefing.lock().unwrap().insert(id.clone());
            if chat.status == ChatStatus::Idle {
                self.close_for_briefing(&id, false).await;
            }
        }
    }

    /// The variables the broken MCP servers of the running chats lack, by name.
    pub fn missing_env(&self) -> std::collections::BTreeSet<String> {
        let live = self.live.lock().unwrap().clone();
        self.mcp_servers
            .lock()
            .unwrap()
            .iter()
            .filter(|(id, _)| live.contains(*id))
            .flat_map(|(_, servers)| servers.iter())
            .filter(|server| server.status.is_broken())
            .flat_map(|server| server.missing_env.iter().cloned())
            .collect()
    }

    /// The login shell's environment changed: the idle sessions of chats with a broken server
    /// that takes a value from one of `set` (the variables that became set or changed, to a
    /// value) start again with it, the conversation kept; a busy one closes at its next message
    /// once idle, never interrupted. A server broken for another reason restarts nothing.
    /// Returns the chats restarted and those left for later.
    pub async fn restart_for_env(
        &self,
        set: &std::collections::BTreeSet<String>,
    ) -> (Vec<String>, Vec<String>) {
        let waiting: Vec<String> = {
            let live = self.live.lock().unwrap().clone();
            self.mcp_servers
                .lock()
                .unwrap()
                .iter()
                .filter(|(id, servers)| {
                    live.contains(*id)
                        && servers.iter().any(|server| {
                            server.status.is_broken()
                                && server
                                    .uses_env
                                    .iter()
                                    .chain(&server.missing_env)
                                    .any(|name| set.contains(name))
                        })
                })
                .map(|(id, _)| id.clone())
                .collect()
        };
        let (mut restarted, mut deferred) = (Vec::new(), Vec::new());
        for id in waiting {
            let stopped = {
                let lock = self.start_lock(&id);
                let _guard = lock.lock().await;
                let Ok(chat) = self.current(&id) else {
                    continue;
                };
                if !self.is_live(&id) {
                    continue;
                }
                if chat.status != ChatStatus::Idle || self.agent_busy(&chat).unwrap_or(true) {
                    self.stale_briefing.lock().unwrap().insert(id.clone());
                    deferred.push(id.clone());
                    continue;
                }
                if let Err(error) = self
                    .sidecar
                    .call(SidecarCall::SessionStop(SessionParams {
                        chat_id: id.clone(),
                    }))
                    .await
                {
                    tracing::warn!(%error, chat = %id, "could not stop a session to restart it");
                    continue;
                }
                self.live.lock().unwrap().remove(&id);
                chat
            };
            let started = async {
                let admission = self.d().execution.admit(&stopped.workspace_id)?;
                self.start_session_admitted(&stopped, None, Vec::new(), None, &admission)
                    .await
            };
            match started.await {
                Ok(()) => restarted.push(id),
                Err(error) => tracing::warn!(%error, chat = %id, "could not restart a session"),
            }
        }
        (restarted, deferred)
    }

    /// A workspace's tickets changed: its agents' sessions, started with the old briefing, close
    /// as soon as they are idle (now, or at their next message), so that their next message
    /// resumes them with the new one, the conversation kept. A working agent is never interrupted.
    pub async fn briefing_changed(&self, workspace_id: &str, tell: bool) {
        let notice = tell.then_some(
            "The Linear tickets of this workspace changed: the agent reads them from your next message",
        );
        self.sessions_outdated(workspace_id, notice).await;
    }

    /// A repo was added to a workspace: its agents' sessions resume with it (its folder,
    /// instructions, hooks, skills) as for a change of tickets.
    pub async fn repo_added(&self, workspace_id: &str, repo: &str) {
        let notice = format!(
            "{repo} was added to this workspace: the agent takes in its instructions, hooks and skills from your next message"
        );
        self.sessions_outdated(workspace_id, Some(&notice)).await;
    }

    /// The workspace's live sessions started from an outdated briefing or layout: each closes as
    /// soon as it is idle (now, or at its next message), and the next message resumes it, the
    /// conversation kept. `notice` is told to the chats that already talked to their agent.
    async fn sessions_outdated(&self, workspace_id: &str, notice: Option<&str>) {
        let d = self.d();
        let with_session = self.with_session();
        for chat in d.store.chats_of(workspace_id).unwrap_or_default() {
            if !with_session.contains(&chat.id) {
                continue;
            }
            self.stale_briefing.lock().unwrap().insert(chat.id.clone());
            if chat.status == ChatStatus::Idle {
                self.close_for_briefing(&chat.id, false).await;
            }
            if let Some(notice) = notice
                && chat.agent_session_id.is_some()
            {
                self.notice(&chat, NoticeLevel::Info, notice.to_string());
            }
        }
    }

    /// Closes an idle session started with an old briefing, unless the agent still runs a
    /// background task; `wait`: for a session starting meanwhile, else leaves it be.
    async fn close_for_briefing(&self, id: &str, wait: bool) {
        let lock = self
            .start_locks
            .lock()
            .unwrap()
            .entry(id.to_string())
            .or_default()
            .clone();
        let _guard = if wait {
            lock.lock().await
        } else {
            match lock.try_lock() {
                Ok(guard) => guard,
                Err(_) => return,
            }
        };
        let Ok(chat) = self.current(id) else {
            return;
        };
        if chat.status != ChatStatus::Idle || !self.is_live(id) {
            return;
        }
        match self
            .sidecar
            .call(SidecarCall::SessionCloseIdle(SessionParams {
                chat_id: id.to_string(),
            }))
            .await
            .map(|value| value["closed"].as_bool() == Some(true))
        {
            Ok(true) => {
                self.session_over(id);
                self.stale_briefing.lock().unwrap().remove(id);
            }
            Ok(false) => {}
            Err(error) => tracing::warn!(%error, chat = %id, "could not close a session"),
        }
    }

    /// A restored workspace's chat can take messages again.
    pub fn unarchive(&self, chat_id: &str) -> Result<()> {
        let chat = self.current(chat_id)?;
        self.set_status(&chat, ChatStatus::Idle);
        Ok(())
    }

    /// The workspace of a chat the user renames, closes, reopens or deletes: ready (or, for a
    /// rename, being created); an archived workspace's chats are read-only.
    fn editable_workspace(&self, chat: &ChatInfo, creating_too: bool) -> Result<WorkspaceRow> {
        let workspace = self.d().workspaces.row(&chat.workspace_id)?;
        match workspace.state {
            WorkspaceState::Ready => Ok(workspace),
            WorkspaceState::Creating if creating_too => Ok(workspace),
            WorkspaceState::Creating => Err(Error::Conflict(format!(
                "{} is being created: wait until it is ready",
                workspace.slug
            ))),
            state => Err(Error::Conflict(format!(
                "{} is {}: its chats are read-only",
                workspace.slug,
                state.as_str()
            ))),
        }
    }

    /// Whether a chat's agent has something going on that closing it would stop: a turn, a
    /// question or permission request, background tasks, messages waiting in its queue.
    pub fn agent_busy(&self, chat: &ChatInfo) -> Result<bool> {
        Ok(matches!(
            chat.status,
            ChatStatus::Working | ChatStatus::NeedsInput | ChatStatus::Starting
        ) || self.running_tasks(&chat.id) > 0
            || self
                .pending
                .lock()
                .unwrap()
                .get(&chat.id)
                .is_some_and(|open| !open.is_empty())
            || !self.d().store.queue_of(&chat.id)?.is_empty())
    }

    fn refuse_if_busy(&self, chat: &ChatInfo, force: bool, what: &str) -> Result<()> {
        if !force && self.agent_busy(chat)? {
            return Err(Error::Conflict(format!(
                "the agent of this chat is working: stop it first, or {what} with force"
            )));
        }
        Ok(())
    }

    /// Ends a chat's agent session, its turn, background tasks and open requests with it, and
    /// empties its queue: the chat is left idle, its conversation kept for a resume.
    async fn stop_agent(&self, chat_id: &str, why: &str) {
        self.end_session(chat_id, why).await;
        let Ok(chat) = self.current(chat_id) else {
            return;
        };
        if !self
            .d()
            .store
            .queue_of(chat_id)
            .unwrap_or_default()
            .is_empty()
        {
            match self.d().store.queue_set(chat_id, &[]) {
                Ok(()) => {
                    let _ = self.publish_queue(&chat);
                }
                Err(error) => tracing::warn!(%error, chat = chat_id, "could not empty a queue"),
            }
        }
        if matches!(
            chat.status,
            ChatStatus::Working | ChatStatus::NeedsInput | ChatStatus::Starting
        ) {
            self.set_status(&chat, ChatStatus::Idle);
        }
    }

    /// Ends a chat's agent session, with its background tasks and open requests.
    async fn end_session(&self, chat_id: &str, why: &str) {
        if self.is_live(chat_id) {
            if let Err(error) = self
                .sidecar
                .call(SidecarCall::SessionStop(SessionParams {
                    chat_id: chat_id.to_string(),
                }))
                .await
            {
                tracing::warn!(%error, chat = chat_id, "could not stop a chat's session");
            }
            self.session_over(chat_id);
        }
        if let Ok(chat) = self.current(chat_id) {
            self.withdraw_questions(&chat);
        }
        self.stale_briefing.lock().unwrap().remove(chat_id);
        self.end_tasks(chat_id, why);
    }

    fn set_closed(&self, chat_id: &str, closed: bool) -> Result<ChatInfo> {
        let d = self.d();
        if closed {
            // A closed chat is told no change of the board: none it was not told yet either.
            let _no_change = crate::board::closing_chat();
            d.store.set_chat_closed(chat_id, true)?;
            crate::user_changes::forget(chat_id, crate::user_changes::About::Board);
        } else {
            d.store.set_chat_closed(chat_id, false)?;
        }
        let chat = self.current(chat_id)?;
        d.events
            .registry(RegistryEvent::ChatUpserted { chat: chat.clone() });
        d.workspaces.publish(&chat.workspace_id);
        Ok(chat)
    }

    /// A workspace keeps one open chat at least: a new, empty one when the last was closed or
    /// deleted.
    async fn keep_one_open(
        &self,
        workspace_id: &str,
        admission: &crate::workspace_execution::Admission,
    ) -> Result<()> {
        let chats = self.d().store.chats_of(workspace_id)?;
        if chats.iter().all(|chat| chat.closed) {
            self.create_in(
                CreateChatParams {
                    workspace: workspace_id.to_string(),
                    ..Default::default()
                },
                None,
                Some(admission),
                ModelRoute::Ordinary,
            )
            .await?;
        }
        Ok(())
    }

    fn agent_lock(&self, chat_id: &str) -> Arc<tokio::sync::Mutex<()>> {
        self.agent_locks
            .lock()
            .unwrap()
            .entry(chat_id.to_string())
            .or_default()
            .clone()
    }

    fn start_lock(&self, chat_id: &str) -> Arc<tokio::sync::Mutex<()>> {
        self.start_locks
            .lock()
            .unwrap()
            .entry(chat_id.to_string())
            .or_default()
            .clone()
    }

    /// A chat's message, followed by what changed of its decks, its workspace's board and the screens
    /// it was sent since its agent's last message, with how far it said (`user_changes::told` once the
    /// agent has it); a design chat's, by why its canvas.json is invalid, when it is: the user sees a
    /// banner on the canvas, the agent reads it at its next turn.
    fn with_notes(&self, chat: &ChatInfo, text: &str) -> (String, Option<u64>) {
        if chat.kind != ChatKind::Design {
            return crate::user_changes::with_user_changes(&chat.id, text);
        }
        let Ok(workspace) = self.d().workspaces.row(&chat.workspace_id) else {
            return (text.to_string(), None);
        };
        let Ok(dir) = design::folder_of(&self.d(), &workspace.path, chat) else {
            return (text.to_string(), None);
        };
        let text = match crate::canvas::manifest_error(std::path::Path::new(&dir)) {
            Some(error) => format!(
                "{text}\n\n(Chauffeur: your canvas.json is invalid, so the canvas sorts the screens by itself: {error}. Fix it as you go on.)"
            ),
            None => text.to_string(),
        };
        (text, None)
    }

    /// What a chat's tab reads: its title, else its first message.
    fn label_of(&self, chat: &ChatInfo) -> Option<String> {
        if let Some(title) = chat.title.clone().filter(|t| !t.trim().is_empty()) {
            return Some(title);
        }
        let first = self
            .d()
            .store
            .last_events_of_type(&chat.id, "user_message", u32::MAX)
            .ok()?
            .into_iter()
            .last()?;
        match first.event {
            Event::Chat {
                event: ChatEvent::UserMessage { text, .. },
                ..
            } if !text.trim().is_empty() => Some(title_of(&text)),
            _ => None,
        }
    }

    /// Writes a design chat's design brief again from its source chat, until its first message.
    pub fn regenerate_brief(&self, key: &str) -> Result<ChatInfo> {
        let chat = self.resolve(key)?;
        self.editable_workspace(&chat, false)?;
        let _admission = self.d().execution.admit(&chat.workspace_id)?;
        if chat.kind != ChatKind::Design || chat.source_chat.is_none() {
            return Err(Error::BadRequest(
                "only a design chat started from another chat has a brief".into(),
            ));
        }
        if chat.brief.is_none() {
            return Err(Error::Conflict(
                "this design chat had its first message: its brief is gone".into(),
            ));
        }
        self.set_brief(
            &chat.id,
            DesignBrief {
                state: BriefState::Writing,
                text: None,
                error: None,
            },
        )?;
        self.spawn_brief(&chat.id);
        self.current(&chat.id)
    }

    fn set_brief(&self, chat_id: &str, brief: DesignBrief) -> Result<()> {
        let d = self.d();
        d.store.set_chat_brief(chat_id, Some(&brief))?;
        d.events.registry(RegistryEvent::ChatUpserted {
            chat: self.current(chat_id)?,
        });
        Ok(())
    }

    /// The design chat had its first message: its brief is spent, and one still being written is
    /// dropped when it comes.
    fn drop_brief(&self, chat_id: &str) -> Result<()> {
        let d = self.d();
        self.brief_runs.lock().unwrap().remove(chat_id);
        d.store.set_chat_brief(chat_id, None)?;
        d.events.registry(RegistryEvent::ChatUpserted {
            chat: self.current(chat_id)?,
        });
        Ok(())
    }

    /// Writes the design brief in the background; the chat shows it once ready, or why it failed.
    fn spawn_brief(&self, chat_id: &str) {
        let run = {
            let mut runs = self.brief_runs.lock().unwrap();
            let run = runs.get(chat_id).map_or(1, |run| run + 1);
            runs.insert(chat_id.to_string(), run);
            run
        };
        let d = self.d();
        let chat_id = chat_id.to_string();
        tokio::spawn(async move {
            let outcome = d.chats.write_brief(&chat_id).await;
            if d.chats.brief_runs.lock().unwrap().get(&chat_id) != Some(&run) {
                return;
            }
            let brief = match outcome {
                Ok(text) => DesignBrief {
                    state: BriefState::Ready,
                    text: Some(text),
                    error: None,
                },
                Err(error) => {
                    tracing::warn!(%error, chat = chat_id, "no design brief");
                    DesignBrief {
                        state: BriefState::Failed,
                        text: None,
                        error: Some(error),
                    }
                }
            };
            // Gone meanwhile (deleted, or its first message sent): nothing to show.
            if let Ok(Some(chat)) = d.store.chat(&chat_id)
                && chat.brief.is_some()
                && let Err(error) = d.chats.set_brief(&chat_id, brief)
            {
                tracing::warn!(%error, chat = chat_id, "could not keep the design brief");
            }
        });
    }

    /// The brief of a design chat, from its source chat's stored conversation, by the design
    /// chat's model and effort.
    async fn write_brief(&self, chat_id: &str) -> std::result::Result<String, String> {
        let d = self.d();
        let chat = self.current(chat_id).map_err(|error| error.to_string())?;
        let source_id = chat
            .source_chat
            .clone()
            .ok_or("the chat has no source chat")?;
        let source = d
            .store
            .chat(&source_id)
            .map_err(|error| error.to_string())?
            .ok_or("its source chat was deleted")?;
        let events: Vec<ChatEvent> = d
            .store
            .events_of_chat(&source.id)
            .map_err(|error| error.to_string())?
            .into_iter()
            .filter_map(|envelope| match envelope.event {
                Event::Chat { event, .. } => Some(event),
                _ => None,
            })
            .collect();
        let conversation = design::conversation_text(&events, design::CONVERSATION_BUDGET);
        if conversation.trim().is_empty() {
            return Err("the source chat has no messages yet".into());
        }
        let call = self.sidecar.call(SidecarCall::AgentBrief(AgentBriefParams {
            conversation,
            title: source.title.clone(),
            model: chat.model.clone(),
            effort: chat.effort.clone(),
        }));
        match tokio::time::timeout(BRIEF_TIMEOUT, call).await {
            Ok(Ok(value)) => serde_json::from_value::<AgentBriefResult>(value)
                .map_err(|error| error.to_string())
                .map(|result| result.brief.trim().to_string())
                .and_then(|brief| {
                    if brief.is_empty() {
                        Err("Claude wrote an empty brief".to_string())
                    } else {
                        Ok(brief)
                    }
                }),
            Ok(Err(error)) => Err(error.to_string()),
            Err(_) => Err(format!(
                "Claude did not answer within {} s",
                BRIEF_TIMEOUT.as_secs()
            )),
        }
    }

    /// Changes the title a chat's tab shows; empty gives back the automatic one (from its first
    /// message, else none).
    pub fn rename(&self, key: &str, title: &str) -> Result<ChatInfo> {
        let d = self.d();
        let chat = self.resolve(key)?;
        self.editable_workspace(&chat, true)?;
        let _admission = self.d().execution.admit(&chat.workspace_id)?;
        let title: String = title
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ")
            .chars()
            .take(200)
            .collect();
        d.store
            .set_chat_title(&chat.id, (!title.is_empty()).then_some(title.as_str()))?;
        let chat = self.current(&chat.id)?;
        d.events
            .registry(RegistryEvent::ChatUpserted { chat: chat.clone() });
        Ok(chat)
    }

    /// The brand a chat builds with (`none`: no brand, None: the default one), from its next
    /// session; a design chat's brand is the one it makes.
    pub fn set_brand(&self, key: &str, brand: Option<&str>) -> Result<ChatInfo> {
        let d = self.d();
        let chat = self.resolve(key)?;
        if let Some(id) = brand.filter(|id| *id != chauffeur_protocol::deck::NO_BRAND) {
            crate::brands::dir(&d, id)?;
        }
        d.store.set_chat_brand(&chat.id, brand)?;
        let chat = self.current(&chat.id)?;
        d.events
            .registry(RegistryEvent::ChatUpserted { chat: chat.clone() });
        Ok(chat)
    }

    /// Moves a chat's tab before another chat of its workspace (`before`), or last: every chat
    /// of the workspace, closed ones too, is numbered again in the new order, and each one whose
    /// place changed is published.
    pub fn move_tab(&self, key: &str, before: Option<&str>) -> Result<ChatInfo> {
        let d = self.d();
        let chat = self.resolve(key)?;
        self.editable_workspace(&chat, true)?;
        let _admission = d.execution.admit(&chat.workspace_id)?;
        let chats = d.store.chats_of(&chat.workspace_id)?;
        if let Some(before) = before
            && !chats.iter().any(|c| c.id == before)
        {
            return Err(Error::not_found(format!(
                "chat {before} among the chats of its workspace"
            )));
        }
        let order = moved_before(tab_order(&chats), &chat.id, before);
        d.store.order_chat_tabs(&order)?;
        for (i, id) in order.iter().enumerate() {
            let was = chats
                .iter()
                .find(|c| &c.id == id)
                .and_then(|c| c.tab_position);
            if was != Some(i as u32) {
                let chat = self.current(id)?;
                d.events.registry(RegistryEvent::ChatUpserted { chat });
            }
        }
        self.current(&chat.id)
    }

    /// Takes a chat out of the tabs, its conversation kept; its agent session stops to free its
    /// memory, and resumes at the next message after a reopen.
    pub async fn close(&self, key: &str, force: bool) -> Result<ChatInfo> {
        let chat = self.resolve(key)?;
        self.editable_workspace(&chat, false)?;
        let admission = self.d().execution.admit(&chat.workspace_id)?;
        if chat.closed {
            return Ok(chat);
        }
        self.refuse_if_busy(&chat, force, "close it")?;
        let closed = {
            let lock = self.start_lock(&chat.id);
            let _guard = lock.lock().await;
            self.set_closed(&chat.id, true)?;
            self.stop_agent(&chat.id, "The chat was closed").await;
            self.current(&chat.id)?
        };
        self.keep_one_open(&chat.workspace_id, &admission).await?;
        Ok(closed)
    }

    /// Puts a closed chat back among the tabs. Its agent starts again with its next message.
    pub fn reopen(&self, key: &str) -> Result<ChatInfo> {
        let chat = self.resolve(key)?;
        self.editable_workspace(&chat, false)?;
        let _admission = self.d().execution.admit(&chat.workspace_id)?;
        self.took_part(&chat.id)?;
        if !chat.closed {
            return Ok(chat);
        }
        self.set_closed(&chat.id, false)
    }

    /// Deletes a chat for good: its agent stopped, its row, queue and events gone. Named by its
    /// id only, never through its workspace. The files it saved in the notes folder are the
    /// user's and stay; so do the agents' own transcripts (`~/.claude`, `~/.codex`).
    pub async fn delete(&self, id: &str, force: bool) -> Result<ChatInfo> {
        let d = self.d();
        let chat = d
            .store
            .chat(id)?
            .map(|chat| self.as_seen(chat))
            .ok_or_else(|| Error::not_found(format!("chat {id}")))?;
        self.editable_workspace(&chat, false)?;
        let admission = self.d().execution.admit(&chat.workspace_id)?;
        self.refuse_if_busy(&chat, force, "delete it")?;
        {
            let lock = self.start_lock(&chat.id);
            let _guard = lock.lock().await;
            self.stop_agent(&chat.id, "The chat was deleted").await;
            d.shares.stop_for_chat(&chat.id, &chat.workspace_id);
            crate::proposals::chat_deleted(&d, &chat.id)?;
            d.store.delete_chat(&chat.id)?;
        }
        if let Err(error) =
            crate::agent_browser::remove_chat(&d.paths.home, &chat.workspace_id, &chat.id)
        {
            tracing::warn!(%error, "could not remove a deleted chat's browser folder");
        }
        self.forget_chat(&chat.id);
        d.events.registry(RegistryEvent::ChatRemoved {
            workspace_id: chat.workspace_id.clone(),
            chat_id: chat.id.clone(),
        });
        crate::routines::run_changed(&d, &chat.id);
        d.workspaces.publish(&chat.workspace_id);
        self.keep_one_open(&chat.workspace_id, &admission).await?;
        Ok(chat)
    }

    /// A Claude Code session imported into `workspace` as a chat, a closed tab with `closed`: its
    /// agent session copied there under the same id, which it resumes, and its conversation as
    /// `events`, each at its time. Recorded under `record` with the chat: None when an earlier
    /// import recorded it, or the workspace is gone. The workspace keeps one open chat.
    pub(crate) async fn import_chat(
        &self,
        workspace: &WorkspaceRow,
        imported: ImportedSession<'_>,
    ) -> Result<Option<ChatInfo>> {
        let ImportedSession {
            title,
            session_id,
            last_active,
            events,
            record,
            closed,
            origin,
        } = imported;
        let d = self.d();
        let admission = d.execution.admit(&workspace.id)?;
        let choice = agent_choice(&d, AgentKind::Claude)?;
        let created_at = events
            .first()
            .map_or_else(|| last_active.to_owned(), |(ts, _)| ts.clone());
        let chat = ChatInfo {
            routine_notification: None,
            id: uuid::Uuid::now_v7().to_string(),
            progress: None,
            tab_position: None,
            workspace_id: workspace.id.clone(),
            agent: AgentKind::Claude,
            model: Some(choice.model).filter(|model| !model.is_empty()),
            effort: choice.effort,
            fast: choice.fast,
            ultracode: false,
            // An exploration's chats plan: they change nothing.
            permission_mode: if workspace.explore {
                PermissionMode::Plan
            } else {
                PermissionMode::default()
            },
            title: Some(title.to_owned()),
            status: ChatStatus::Idle,
            agent_session_id: Some(session_id.to_owned()),
            created_at,
            running_tasks: 0,
            permission_mode_effective: None,
            closed,
            last_activity_at: Some(last_active.to_owned()),
            mcp_servers: Vec::new(),
            kind: ChatKind::Chat,
            source_chat: None,
            brief: None,
            parent_chat: None,
            parent_tool_use: None,
            forked_from_agent: None,
            brand: None,
            last_turn_error: None,
            open_requests: Vec::new(),
            undelivered: Vec::new(),
        };
        let origin = crate::claudecode::resume::origin_entry(&chat.id, origin)?;
        let inserted = d.events.store_and_announce(|| {
            let inserted = d
                .store
                .insert_imported_chat(&chat, events, record, &origin)?;
            Ok((inserted.is_some(), inserted.unwrap_or_default()))
        })?;
        if !inserted {
            return Ok(None);
        }
        d.events
            .registry(RegistryEvent::ChatUpserted { chat: chat.clone() });
        d.workspaces.publish(&workspace.id);
        // Imported already: a chat it could not open beside is said, not a failed import.
        if let Err(error) = self.keep_one_open(&workspace.id, &admission).await {
            tracing::warn!(%error, workspace = workspace.slug, "no chat left open after an import");
        }
        Ok(Some(chat))
    }

    /// Forks a chat into a new tab of its workspace: the same agent, model, effort, speed and
    /// permission mode, a copy of its conversation (its event log here, its agent session in the
    /// agent's own store, which the fork's agent resumes as a session of its own), whole or up to
    /// the end of its turn numbered `turn`, and from there each chat goes its own way. Its queue,
    /// draft and running tasks stay with the original. Into the other `agent`, which cannot resume
    /// this one's session, the event log alone is copied: the fork's agent starts afresh and reads
    /// the conversation as text (`handoff`).
    pub async fn fork(
        &self,
        key: &str,
        turn: Option<u32>,
        agent: Option<AgentKind>,
    ) -> Result<ChatInfo> {
        let d = self.d();
        let source = self.resolve(key)?;
        let _admission = d.execution.admit(&source.workspace_id)?;
        let workspace = self.editable_workspace(&source, false)?;
        if source.kind == ChatKind::Design {
            return Err(Error::BadRequest(
                "a design chat cannot be forked: its screens are its own".into(),
            ));
        }
        // Copied mid-turn, the conversation would end on a step the fork's agent never finishes.
        let lock = self.start_lock(&source.id);
        let _guard = lock.lock().await;
        let source = self.current(&source.id)?;
        // A finished turn no longer changes: it forks while the agent runs a later one.
        let (up_to, from) = match turn {
            Some(turn) => {
                let (seq, point) = self.fork_point(&source.id, turn)?;
                (Some(seq), Some(point))
            }
            None => {
                let waiting = self
                    .pending
                    .lock()
                    .unwrap()
                    .get(&source.id)
                    .is_some_and(|open| !open.is_empty());
                if waiting
                    || matches!(
                        source.status,
                        ChatStatus::Working | ChatStatus::NeedsInput | ChatStatus::Starting
                    )
                {
                    return Err(Error::Conflict(
                        "the agent of this chat is working: fork it once its turn ends, fork from a turn it finished, or interrupt it first"
                            .into(),
                    ));
                }
                (None, None)
            }
        };
        let agent = agent.unwrap_or(source.agent);
        let across = agent != source.agent;
        // The turn's own session, which holds it even if the chat moved to another since; no
        // session yet, or the other agent's: nothing for the agent to carry on, the fork starts
        // afresh.
        let copy = match from {
            _ if across => None,
            Some(point) => Some((point.session_id, Some(point.up_to))),
            None => source.agent_session_id.clone().map(|id| (id, None)),
        };
        let agent_session_id = match copy {
            Some((session_id, up_to)) => {
                let mut env = d.workspaces.agent_env(&workspace, false)?;
                crate::ollama::codex_env(
                    &d.paths.home,
                    source.agent,
                    source.model.as_deref(),
                    &mut env,
                )?;
                let value = self
                    .sidecar
                    .call(SidecarCall::AgentFork(AgentForkParams {
                        agent: source.agent,
                        session_id,
                        cwd: workspace.path.clone(),
                        env,
                        up_to,
                    }))
                    .await?;
                let forked: AgentForkResult = serde_json::from_value(value)?;
                Some(forked.session_id)
            }
            None => None,
        };
        // Sessions of the other agent are none the fork's agent reads.
        let fork_sessions = if across {
            Vec::new()
        } else {
            let mut sessions = d.store.chat_fork_sessions(&source.id)?;
            sessions.extend(source.agent_session_id.clone());
            sessions
        };
        let (model, effort, fast) = if across {
            let choice = agent_choice(&d, agent)?;
            (
                Some(choice.model).filter(|model| !model.is_empty()),
                choice.effort,
                choice.fast,
            )
        } else {
            (source.model.clone(), source.effort.clone(), source.fast)
        };
        let forked_from_agent = if across {
            Some(source.agent)
        } else if agent_session_id.is_none() {
            // A fork of such a fork before its agent had a session: the conversation is still
            // only text.
            source.forked_from_agent
        } else {
            None
        };
        let label = self.label_of(&source);
        let chat = ChatInfo {
            routine_notification: None,
            id: uuid::Uuid::now_v7().to_string(),
            progress: None,
            tab_position: None,
            workspace_id: workspace.id.clone(),
            agent,
            model,
            effort,
            fast,
            ultracode: source.ultracode && !across,
            permission_mode: source.permission_mode,
            title: Some(fork_title(label.as_deref())),
            status: ChatStatus::Idle,
            agent_session_id,
            created_at: now(),
            running_tasks: 0,
            permission_mode_effective: None,
            closed: false,
            last_activity_at: None,
            mcp_servers: Vec::new(),
            kind: ChatKind::Chat,
            source_chat: None,
            brief: None,
            // A fork of a delegated chat is the user's own: it answers no other chat.
            parent_chat: None,
            parent_tool_use: None,
            forked_from_agent,
            brand: source
                .brand
                .clone()
                .filter(|_| source.kind == ChatKind::Chat),
            last_turn_error: None,
            open_requests: Vec::new(),
            undelivered: self.undelivered_in_fork(&source, up_to, across)?,
        };
        let Some(copied) =
            d.store
                .insert_fork(&chat, &source.id, &fork_sessions, up_to, !across)?
        else {
            return Err(Error::not_found(format!("workspace {}", workspace.slug)));
        };
        // Its agent goes on from the conversation: told what the original's was not yet.
        crate::user_changes::copy(&source.id, &chat.id);
        if up_to.is_some() {
            let (d, fork) = (d.clone(), chat.clone());
            let told =
                tokio::task::spawn_blocking(move || crate::changed_screens::of_fork(&d, &fork));
            told.await.map_err(anyhow::Error::from)?;
        }
        // A fork of an imported chat goes on from the same folders: kept off them, and told.
        if let Err(error) = crate::claudecode::resume::forked(&d, &source.id, &chat.id) {
            tracing::warn!(%error, chat = chat.id, "could not keep where a fork of an imported chat ran");
        }
        let (open_tasks, queued) = left_open(&copied);
        // Clients following the workspace live see the conversation come, before the notice.
        d.events.announce(copied);
        // The original's tasks keep running there, or ran on there after the turn forked: the
        // fork shows them ended.
        let running: HashSet<String> = self
            .tasks
            .lock()
            .unwrap()
            .get(&source.id)
            .map(|tasks| tasks.iter().cloned().collect())
            .unwrap_or_default();
        for task_id in open_tasks {
            let summary = if running.contains(&task_id) {
                "It runs on in the original chat"
            } else {
                "It ran on in the original chat"
            };
            d.events.chat(
                &chat.workspace_id,
                &chat.id,
                ChatEvent::TaskEnded {
                    task_id,
                    status: TaskStatus::Stopped,
                    summary: Some(summary.into()),
                },
            );
        }
        // Messages queued then were sent in the original.
        if queued {
            d.events.chat(
                &chat.workspace_id,
                &chat.id,
                ChatEvent::QueueChanged {
                    messages: Vec::new(),
                },
            );
        }
        let from = match &label {
            Some(label) => format!("Forked from “{label}”"),
            None => "Forked from another chat".into(),
        };
        self.notice(
            &chat,
            NoticeLevel::Info,
            if across {
                format!(
                    "{from} into {}, which reads the conversation so far as text with your next message: from here on, each chat goes its own way.",
                    agent_name(agent)
                )
            } else {
                format!("{from}: from here on, each chat goes its own way.")
            },
        );
        let chat = self.current(&chat.id)?;
        d.events
            .registry(RegistryEvent::ChatUpserted { chat: chat.clone() });
        d.workspaces.publish(&workspace.id);
        Ok(chat)
    }

    /// Where a fork from a chat's turn numbered `turn` ends: the seq of its `turn_ended`, and the
    /// point of the agent session it ran in.
    fn fork_point(&self, chat_id: &str, turn: u32) -> Result<(i64, ForkPoint)> {
        let Some((seq, outcome, fork_point)) = self.d().store.turn_end(chat_id, turn)? else {
            return Err(Error::not_found(format!("turn {turn} of this chat")));
        };
        if self
            .d()
            .store
            .events_of_type_after(chat_id, "agent_changed", seq)?
            .iter()
            .any(|envelope| {
                matches!(
                    envelope.event,
                    Event::Chat {
                        event: ChatEvent::AgentChanged { .. },
                        ..
                    }
                )
            })
        {
            return Err(Error::BadRequest(
                "this turn ran before the provider changed: fork the whole chat instead".into(),
            ));
        }
        match (outcome, fork_point) {
            (TurnOutcome::Success, Some(point)) => Ok((seq, point)),
            (TurnOutcome::Success, ..) => Err(Error::BadRequest(format!(
                "turn {turn} ended before Chauffeur kept where to fork it from: fork the whole chat instead"
            ))),
            _ => Err(Error::BadRequest(format!(
                "turn {turn} did not finish: fork from one that did"
            ))),
        }
    }

    /// Drops what the daemon's memory held of a deleted chat.
    fn forget_chat(&self, chat_id: &str) {
        self.live.lock().unwrap().remove(chat_id);
        self.pending.lock().unwrap().remove(chat_id);
        self.start_locks.lock().unwrap().remove(chat_id);
        self.agent_locks.lock().unwrap().remove(chat_id);
        self.activity.lock().unwrap().remove(chat_id);
        self.stale_briefing.lock().unwrap().remove(chat_id);
        self.unread_told.lock().unwrap().remove(chat_id);
        self.brief_runs.lock().unwrap().remove(chat_id);
        self.underway.lock().unwrap().remove(chat_id);
        for firsts in self.first_messages.lock().unwrap().values_mut() {
            firsts.retain(|first| first.chat_id != chat_id);
        }
        self.background_subagents.lock().unwrap().remove(chat_id);
        if self.tasks.lock().unwrap().remove(chat_id).is_some() {
            self.save_tasks();
        }
    }

    /// What the agent last said, not its subagents. When its last turn failed, in that turn alone:
    /// an older answer is none to what it was asked since.
    pub fn last_text(&self, chat_id: &str) -> Result<Option<String>> {
        let chat = self.d().store.chat(chat_id)?;
        if chat.is_some_and(|chat| chat.last_turn_error.is_some()) {
            return self.turn_text(chat_id);
        }
        self.text_after(chat_id, 0)
    }

    /// What the agent last said in the chat's last turn.
    fn turn_text(&self, chat_id: &str) -> Result<Option<String>> {
        self.text_after(chat_id, self.last_seq(chat_id, "turn_started")?)
    }

    fn text_after(&self, chat_id: &str, seq: i64) -> Result<Option<String>> {
        let d = self.d();
        for envelope in d.store.last_events_of_type(chat_id, "assistant_text", 50)? {
            if envelope.seq.is_some_and(|at| at < seq) {
                break;
            }
            if let Event::Chat {
                event:
                    ChatEvent::AssistantText {
                        text,
                        parent_tool_use_id: None,
                        ..
                    },
                ..
            } = envelope.event
            {
                return Ok(Some(text));
            }
        }
        Ok(None)
    }

    /// Claude's WorktreeCreate hook: a worktree group of every repo of the chat's workspace.
    pub async fn worktree_create(&self, chat_id: &str, name: &str) -> Result<String> {
        let d = self.d();
        let chat = self.current(chat_id)?;
        let result = d
            .workspaces
            .add_agent_worktrees(chauffeur_protocol::client::AddWorktreeParams {
                workspace: chat.workspace_id,
                repos: Vec::new(),
                name: Some(name.to_string()),
                branch: None,
            })
            .await?;
        Ok(result.path)
    }

    /// The agent's `list_repos` tool: the organization's repos (and the workspace's own, should
    /// the organization not list one), each with its folder when already in the workspace.
    pub async fn tool_list_repos(&self, chat_id: &str) -> Result<ToolListReposResult> {
        let d = self.d();
        let chat = self.current(chat_id)?;
        let workspace = d.workspaces.get(&chat.workspace_id)?;
        let listed = d.repos.list(false, &d.shell_env).await?;
        Ok(repos_for_agent(&workspace, listed))
    }

    /// The agent's `add_repo` tool, once the user said yes (the sidecar asked): the repo is added
    /// to the chat's workspace as the app adds it. Refused in a design chat, which has no such tool.
    pub async fn tool_add_repo(&self, chat_id: &str, repo: &str) -> Result<ToolAddRepoResult> {
        let d = self.d();
        let chat = self.current(chat_id)?;
        if chat.kind == ChatKind::Design {
            return Err(Error::Conflict("a design chat adds no repo".into()));
        }
        let added = d.workspaces.add_repo_to(&chat.workspace_id, repo);
        let (workspace, worktree, setup) = added.await?;
        Ok(ToolAddRepoResult {
            path: worktree.path,
            branch: Some(worktree.branch).filter(|b| !workspace.explore && !b.is_empty()),
            setup,
        })
    }

    /// The agent's `propose_run_command` tool, once the user said yes: the command is kept as they
    /// left it, and runs. Refused in a design chat, which has no such tool.
    pub async fn tool_save_run_command(
        &self,
        params: ToolSaveRunCommandParams,
    ) -> Result<ToolSaveRunCommandResult> {
        let d = self.d();
        let chat = self.current(&params.chat_id)?;
        if chat.kind == ChatKind::Design {
            return Err(Error::Conflict("a design chat runs no repo".into()));
        }
        let saved = crate::run_commands::save(
            &d,
            &SaveRunCommandParams {
                workspace: chat.workspace_id.clone(),
                repo: params.repo,
                name: params.name,
                command: params.command,
                keep: params.keep,
            },
        )?;
        let row = d.workspaces.row(&chat.workspace_id)?;
        let worktree = d.workspaces.worktree_of(&row, &saved.repo)?;
        let file =
            (saved.keep == KeepFor::Team).then(|| crate::run_commands::file_in(&worktree.path));
        // It runs already as the user wants it, or gives its place to what they approved.
        let name = format!("{}:{}", saved.repo, saved.name);
        let running = d.procs.running_run(&row.id, &name);
        if running
            .as_ref()
            .is_none_or(|run| run.command != saved.command)
        {
            if let Some(run) = running {
                d.procs.stop(&run.id).await;
            }
            let read = Some(saved.command.as_str());
            d.workspaces
                .run_script(&row.id, &saved.repo, Some(&saved.name), read)
                .await?;
        }
        Ok(ToolSaveRunCommandResult {
            name: saved.name,
            file,
        })
    }

    /// The agent's `read_board` tool: the board of the chat's workspace. Refused in a design
    /// chat, which has no such tool.
    pub fn tool_read_board(&self, chat_id: &str) -> Result<Board> {
        let chat = self.board_keeper(chat_id)?;
        crate::board::get(&self.d(), &chat.workspace_id)
    }

    /// The agent's `update_board` tool: the operations applied to the board of the chat's
    /// workspace, as the user's `board.update` applies them. Refused in a design chat.
    pub fn tool_update_board(&self, chat_id: &str, ops: Vec<BoardOp>) -> Result<Board> {
        let chat = self.board_keeper(chat_id)?;
        let params = BoardUpdateParams {
            workspace: chat.workspace_id,
            ops,
        };
        crate::board::update(&self.d(), &params, crate::board::Writer::Agent)
    }

    fn board_keeper(&self, chat_id: &str) -> Result<ChatInfo> {
        let chat = self.current(chat_id)?;
        if !crate::board::kept_by(chat.kind) {
            return Err(Error::Conflict("a design chat keeps no board".into()));
        }
        Ok(chat)
    }

    /// An exploration's `session_ensure` tool (docs/adr/session-ensure-tool-in-explorations.md):
    /// `session.ensure` for the chat's workspace, its request asked in this chat. Refused in a
    /// design chat, which has no such tool.
    pub async fn tool_session_ensure(&self, chat_id: &str, name: &str) -> Result<LoginSessionInfo> {
        let d = self.d();
        let chat = self.current(chat_id)?;
        if chat.kind == ChatKind::Design {
            return Err(Error::Conflict("a design chat ensures no session".into()));
        }
        let params = LoginSessionEnsureParams {
            workspace: chat.workspace_id.clone(),
            name: name.to_string(),
            chat: Some(chat.id.clone()),
        };
        d.sessions.ensure(&d, params).await
    }

    /// The agent's `delegate` tool (story 49): a delegated chat gets the task, a new one in the
    /// parent's workspace (its agent asked, no more rights than the parent has) or one the parent
    /// started earlier, idle. Returns once the task is delivered; `tool_delegate_wait` waits for
    /// the answer.
    pub async fn tool_delegate(&self, params: ToolDelegateParams) -> Result<ToolDelegateStarted> {
        let parent = self.current(&params.chat_id)?;
        if parent.kind == ChatKind::Design {
            return Err(Error::Conflict("a design chat delegates no task".into()));
        }
        if parent.parent_chat.is_some() {
            return Err(Error::Conflict(
                "a delegated chat delegates no task itself: answer the agent that gave you your task"
                    .into(),
            ));
        }
        let prompt = params.prompt.trim();
        if prompt.is_empty() {
            return Err(Error::BadRequest("the task is empty".into()));
        }
        let mut notice = None;
        let child = match params
            .chat
            .as_deref()
            .map(str::trim)
            .filter(|id| !id.is_empty())
        {
            Some(id) => {
                let child = self.child_of(&parent.id, id)?;
                if !self.at_rest(&child)? || child.status == ChatStatus::NeedsInput {
                    return Err(Error::Conflict(format!(
                        "the delegated chat {id} is still working (the user may be talking with it): wait for it, or start another"
                    )));
                }
                self.delegate_waits.lock().unwrap().remove(&child.id);
                self.send_task(&child.id, prompt).await?
            }
            None => {
                let choice = delegate_choice(&self.d(), &parent, &params).await?;
                notice = choice.notice;
                Box::pin(self.create_in(
                    CreateChatParams {
                        workspace: parent.workspace_id.clone(),
                        agent: Some(choice.agent),
                        model: choice.model,
                        effort: choice.effort,
                        fast: Some(choice.fast),
                        permission_mode: Some(crate::agent_rights::lasting_mode(&parent)),
                        prompt: Some(prompt.to_string()),
                        ..Default::default()
                    },
                    Some(Delegation {
                        chat: parent.id.clone(),
                        tool_use: params.tool_use_id.filter(|id| !id.is_empty()),
                    }),
                    None,
                    ModelRoute::Ordinary,
                ))
                .await?
            }
        };
        self.d().store.set_answer_owed(&child.id, Some(true))?;
        Ok(ToolDelegateStarted {
            chat: child.id,
            agent: child.agent,
            title: child.title,
            model: child.model,
            effort: child.effort,
            notice,
        })
    }

    /// Waits until a delegated chat's turn is over, through its questions to the user, and returns
    /// its answer.
    pub async fn tool_delegate_wait(
        &self,
        params: ToolDelegateChildParams,
    ) -> Result<ToolDelegateResult> {
        let child = self.child_of(&params.chat_id, &params.child)?;
        let detached = || {
            Error::Conflict(format!(
                "the answer of the delegated chat {} comes as a message",
                child.id
            ))
        };
        let (held, dropped) = tokio::sync::oneshot::channel::<()>();
        {
            // The daemon runs the sidecar's requests side by side: the detachment may come first.
            let mut waits = self.delegate_waits.lock().unwrap();
            if matches!(waits.get(&child.id), Some(DelegateWait::Detached)) {
                return Err(detached());
            }
            waits.insert(child.id.clone(), DelegateWait::Call { _held: held });
        }
        let answered = tokio::select! {
            biased;
            _ = dropped => return Err(detached()),
            answered = self.wait_answered(&child.id) => answered,
        };
        self.delegate_waits.lock().unwrap().remove(&child.id);
        let result = self.delegate_result(&answered?)?;
        self.answer_given(&result);
        Ok(result)
    }

    /// Interrupts a delegated chat: its parent gave up waiting for it.
    pub async fn tool_delegate_stop(&self, params: ToolDelegateChildParams) -> Result<()> {
        let child = self.child_of(&params.chat_id, &params.child)?;
        self.d().store.set_answer_owed(&child.id, Some(false))?;
        self.interrupt(&child.id).await?;
        Ok(())
    }

    /// The parent's call waits no longer for the delegated chat's answer, without an interrupt: it
    /// was given in the background, or ended first (Codex may end its turn while its tool calls
    /// still run; "Send now" has a Claude turn go on without the answer). The delegated chat works
    /// on, and its answer comes to the parent as a new message.
    pub async fn tool_delegate_detach(&self, params: ToolDelegateChildParams) -> Result<()> {
        let child = self.child_of(&params.chat_id, &params.child)?;
        self.bring_answer(params.chat_id, child);
        Ok(())
    }

    /// Once the delegated chat is done, sends its answer to its parent as a new message, which
    /// wakes the parent's agent or steers its running turn.
    fn bring_answer(&self, parent: String, child: ChatInfo) {
        // The call's own wait ends, or will as it begins: this one takes its place.
        self.delegate_waits
            .lock()
            .unwrap()
            .insert(child.id.clone(), DelegateWait::Detached);
        let d = self.d();
        tokio::spawn(async move {
            let brought = async {
                let child = d.chats.wait_answered(&child.id).await?;
                let result = d.chats.delegate_result(&child)?;
                // A message would open again a parent the user closed: the answer stays in its own
                // chat, for them to read and to close.
                if d.store.chat(&parent)?.is_none_or(|parent| parent.closed) {
                    d.store.set_user_took_part(&child.id, true)?;
                    return d.store.set_answer_owed(&child.id, Some(false));
                }
                let from = Sender::DelegatedChat(DelegatedAnswer {
                    chat: result.chat.clone(),
                    agent: result.agent,
                    title: result.title.clone(),
                    failed: result.outcome != Some(TurnOutcome::Success),
                });
                d.chats
                    .send_from(&parent, &late_answer(&result), &[], SendMode::Steer, from)
                    .await?;
                d.chats.answer_given(&result);
                Ok::<_, Error>(())
            };
            let Err(error) = (tokio::select! {
                brought = brought => brought,
                // Still owed: the next daemon brings it.
                _ = d.shutdown.cancelled() => return,
            }) else {
                return;
            };
            // Archived meanwhile, the workspace takes no message: what the delegated chat said
            // stays in it.
            let workspace = d.workspaces.row(&child.workspace_id);
            if workspace.is_ok_and(|workspace| workspace.state == WorkspaceState::Ready) {
                tracing::warn!(%error, parent, child = child.id, "could not send a delegated chat's answer to its parent");
            }
            let _ = d.store.set_answer_owed(&child.id, Some(false));
        });
    }

    /// A delegated chat of `parent`, by id.
    fn child_of(&self, parent: &str, id: &str) -> Result<ChatInfo> {
        self.d()
            .store
            .chat(id)?
            .filter(|chat| chat.parent_chat.as_deref() == Some(parent))
            .map(|chat| self.as_seen(chat))
            .ok_or_else(|| Error::not_found(format!("delegated chat {id} of this chat")))
    }

    /// What a delegated chat answered: its last turn's outcome and message, when a turn ended
    /// since its last message.
    fn delegate_result(&self, chat: &ChatInfo) -> Result<ToolDelegateResult> {
        let ended = self
            .d()
            .store
            .last_events_of_type(&chat.id, "turn_ended", 1)?
            .pop();
        let since = ended.as_ref().and_then(|ended| ended.seq).unwrap_or(0);
        let asked_since = self.message_waits(&chat.id, since, &[], &[])?;
        let ended = ended.filter(|_| !asked_since);
        let (outcome, error) = match ended.map(|envelope| envelope.event) {
            Some(Event::Chat {
                event: ChatEvent::TurnEnded { outcome, error, .. },
                ..
            }) => (Some(outcome), error),
            _ => (
                None,
                Some(match chat.status {
                    ChatStatus::Closed => "its workspace was archived".to_string(),
                    _ => "the agent stopped before answering (its chat says why)".to_string(),
                }),
            ),
        };
        Ok(ToolDelegateResult {
            chat: chat.id.clone(),
            agent: chat.agent,
            title: chat.title.clone(),
            status: chat.status,
            text: match outcome {
                Some(_) => self.last_text(&chat.id)?,
                None => None,
            },
            outcome,
            error,
        })
    }

    /// The sequence number of the chat's last event of a type; 0 for none.
    fn last_seq(&self, chat_id: &str, kind: &str) -> Result<i64> {
        Ok(self
            .d()
            .store
            .last_events_of_type(chat_id, kind, 1)?
            .first()
            .and_then(|envelope| envelope.seq)
            .unwrap_or(0))
    }

    /// Whether a chat's agent is done with what it was given: no turn starting or running, and
    /// no message handed to its session that a turn has not taken up yet (the agent reports the
    /// turn a moment after the message). A turn waiting on the user counts as running only
    /// `through_input`.
    pub fn chat_settled(&self, chat: &ChatInfo, through_input: bool) -> Result<bool> {
        match chat.status {
            ChatStatus::Working | ChatStatus::Starting => return Ok(false),
            ChatStatus::NeedsInput => return Ok(!through_input),
            ChatStatus::Error | ChatStatus::Closed => return Ok(true),
            ChatStatus::Idle => {}
        }
        // Its cut turn resumes (`turns_cut`), maybe before its session is there.
        if self.auto_resumed.lock().unwrap().contains(&chat.id) {
            return Ok(false);
        }
        // No session (it ended, or never started): nothing will take a message up.
        if !self.is_live(&chat.id) {
            return Ok(true);
        }
        if self.going_on.lock().unwrap().contains(&chat.id) {
            return Ok(false);
        }
        let ended = self
            .d()
            .store
            .last_events_of_type(&chat.id, "turn_ended", 1)?
            .pop();
        let since = ended.as_ref().and_then(|ended| ended.seq).unwrap_or(0);
        let left_unread = ended.as_ref().map_or(&[][..], left_unread);
        // One the agent did not get waits for the user.
        let not_received = self.current(&chat.id)?.undelivered;
        Ok(!self.message_waits(&chat.id, since, left_unread, &not_received)?)
    }

    /// Whether a message waits for the chat's agent: one sent after the event `since`, or one of
    /// `left_unread`, sent before, `but` some. One taken back since starts no turn, nor does one
    /// left unread that the agent had read after all (Codex may say so as its turn ends).
    fn message_waits(
        &self,
        chat_id: &str,
        since: i64,
        left_unread: &[String],
        but: &[UndeliveredMessage],
    ) -> Result<bool> {
        let d = self.d();
        let ids = |kind| -> Result<Vec<Option<String>>> {
            let events = d.store.events_of_type_after(chat_id, kind, since)?;
            let id_of = |event| match event {
                Event::Chat { event, .. } => match event {
                    ChatEvent::UserMessage { message_id, .. } => message_id,
                    ChatEvent::UserMessageDelivered { message_id }
                    | ChatEvent::UserMessageWithdrawn { message_id } => Some(message_id),
                    _ => None,
                },
                _ => None,
            };
            Ok(events.into_iter().map(|told| id_of(told.event)).collect())
        };
        let mut taken_back = ids("user_message_withdrawn")?;
        taken_back.extend(but.iter().map(|message| Some(message.message_id.clone())));
        let read = ids("user_message_delivered")?;
        let sent = ids("user_message")?;
        // From before messages had ids, one may still wait.
        Ok(sent
            .iter()
            .any(|id| id.is_none() || !taken_back.contains(id))
            || left_unread.iter().any(|id| {
                let id = Some(id.clone());
                !taken_back.contains(&id) && !read.contains(&id)
            }))
    }

    /// Whether a chat's agent has nothing left under way: settled through its questions, with no
    /// subagent running in the background and no task just ended whose wake-up turn has not started
    /// yet. A delegated chat has answered then, not when its agent ends its turn on "I'll report
    /// once my reviewers are done"; `wait` returns all the same (ADR 0013).
    pub fn at_rest(&self, chat: &ChatInfo) -> Result<bool> {
        if !self.chat_settled(chat, true)? {
            return Ok(false);
        }
        if chat.status != ChatStatus::Idle || !self.is_live(&chat.id) {
            return Ok(true);
        }
        if self.has_background_subagent(&chat.id) {
            return Ok(false);
        }
        let turn_ended = self.last_seq(&chat.id, "turn_ended")?;
        Ok(!self.task_wake_pending(&chat.id, turn_ended)?)
    }

    /// Whether a task of the chat's agent ended after its last turn, a moment ago: the agent is
    /// woken to read its result, and reports the turn a moment later. Past `WAKE_GRACE` without a
    /// turn, none is coming (a task stopped with its agent's session, say).
    fn task_wake_pending(&self, chat_id: &str, turn_ended: i64) -> Result<bool> {
        let ended = self
            .d()
            .store
            .last_events_of_type(chat_id, "task_ended", 1)?
            .pop();
        Ok(ended.is_some_and(|ended| ended.seq.unwrap_or(0) > turn_ended && may_wake(&ended)))
    }

    /// Waits until a chat is settled (`chat_settled`), or the timeout; true when it timed out.
    pub async fn wait_settled(
        &self,
        chat_id: &str,
        through_input: bool,
        timeout: Option<std::time::Duration>,
    ) -> Result<(ChatInfo, bool)> {
        let done = |chat: &ChatInfo| self.chat_settled(chat, through_input);
        self.wait_until(chat_id, done, timeout).await
    }

    /// Waits until a delegated chat has answered (`at_rest`).
    async fn wait_answered(&self, chat_id: &str) -> Result<ChatInfo> {
        let done = |chat: &ChatInfo| self.at_rest(chat);
        Ok(self.wait_until(chat_id, done, None).await?.0)
    }

    async fn wait_until(
        &self,
        chat_id: &str,
        done: impl Fn(&ChatInfo) -> Result<bool>,
        timeout: Option<std::time::Duration>,
    ) -> Result<(ChatInfo, bool)> {
        let d = self.d();
        // Subscribed before the first look, so that no event in between is missed.
        let mut rx = d.events.subscribe();
        let deadline = timeout.map(|t| tokio::time::Instant::now() + t);
        loop {
            let chat = self.current(chat_id)?;
            if done(&chat)? {
                return Ok((chat, false));
            }
            let next = async {
                loop {
                    match rx.recv().await {
                        Ok(envelope)
                            if envelope.event.chat_id() == Some(chat_id)
                                && !crate::events::is_ephemeral(&envelope.event) =>
                        {
                            break;
                        }
                        Ok(_) => {}
                        Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => break,
                        Err(tokio::sync::broadcast::error::RecvError::Closed) => {
                            std::future::pending::<()>().await
                        }
                    }
                }
            };
            let recheck = tokio::time::sleep(WAIT_RECHECK);
            match deadline {
                Some(deadline) => tokio::select! {
                    _ = next => {}
                    _ = recheck => {}
                    _ = tokio::time::sleep_until(deadline) => {
                        return Ok((self.current(chat_id)?, true));
                    }
                },
                None => tokio::select! {
                    _ = next => {}
                    _ = recheck => {}
                },
            }
        }
    }

    /// A delegated chat's notice for its agent, naming its parent; None for any other chat.
    fn subagent_notice(&self, chat: &ChatInfo) -> Option<String> {
        let parent_id = chat.parent_chat.as_deref()?;
        let parent = self.d().store.chat(parent_id).ok().flatten();
        Some(subagent_notice(
            parent.as_ref().map(|p| p.agent),
            parent.as_ref().and_then(|p| p.title.as_deref()),
        ))
    }

    /// A short title for a piece of work described by `text`, from Haiku with a Codex fallback; None
    /// when neither provider can answer in time.
    pub async fn title_for(&self, text: &str) -> Option<String> {
        let text: String = text.chars().take(2_000).collect();
        let call = self
            .sidecar
            .call(SidecarCall::AgentTitle(AgentTitleParams { text }));
        match tokio::time::timeout(TITLE_TIMEOUT, call).await {
            Ok(Ok(value)) => serde_json::from_value::<AgentTitleResult>(value)
                .ok()
                .map(|result| result.title.trim().to_string())
                .filter(|title| !title.is_empty()),
            Ok(Err(error)) => {
                tracing::warn!(%error, "no title for the workspace");
                None
            }
            Err(_) => {
                tracing::warn!("no title for the workspace: neither provider answered in time");
                None
            }
        }
    }

    /// A workspace named at random takes its title from its first message, in the background,
    /// unless its tickets gave it one.
    fn name_workspace_from(&self, workspace_id: &str, text: &str) {
        let d = self.d();
        if text.trim().is_empty() || !d.store.take_auto_title(workspace_id).unwrap_or(false) {
            return;
        }
        let titled = d
            .store
            .find_workspace(workspace_id)
            .ok()
            .flatten()
            .is_some_and(|w| w.title.is_some());
        if titled {
            return;
        }
        let (workspace_id, text) = (workspace_id.to_string(), text.to_string());
        tokio::spawn(async move {
            let Some(title) = d.chats.title_for(&text).await else {
                return;
            };
            if d.store
                .set_message_title(&workspace_id, &title)
                .unwrap_or(false)
            {
                d.workspaces.publish(&workspace_id);
            }
        });
    }

    /// After a turn, a workspace whose title Chauffeur chose may be named again from its
    /// conversation, in the background; the model keeps the title while it still fits.
    fn name_workspace_again(&self, workspace_id: &str) {
        let d = self.d();
        match d
            .store
            .take_conversation_title(workspace_id, RETITLE_FIRST, RETITLE_EVERY)
        {
            Ok(true) => {}
            Ok(false) => return,
            Err(error) => {
                tracing::warn!(%error, workspace = workspace_id, "could not count the workspace's turns");
                return;
            }
        }
        let workspace_id = workspace_id.to_string();
        tokio::spawn(async move {
            let Ok(Some(workspace)) = d.store.find_workspace(&workspace_id) else {
                return;
            };
            let conversation = match d.chats.workspace_conversation(&workspace_id) {
                Ok(conversation) if !conversation.trim().is_empty() => conversation,
                Ok(_) => return,
                Err(error) => {
                    tracing::warn!(%error, workspace = workspace_id, "could not read the workspace's conversation");
                    return;
                }
            };
            let title = match d.chats.retitle_call(conversation, workspace.title).await {
                Ok(title) => title,
                Err(error) => {
                    tracing::warn!(%error, workspace = workspace_id, "no new title for the workspace");
                    return;
                }
            };
            if !title.is_empty()
                && d.store
                    .set_conversation_title(&workspace_id, &title)
                    .unwrap_or(false)
            {
                d.workspaces.publish(&workspace_id);
            }
        });
    }

    /// Names a workspace again from its conversation (optionally its last N messages): whatever
    /// named it so far, and without `KEEP` (no current title is given to the model). The new
    /// name is the user's: nothing renames the workspace automatically afterwards.
    pub async fn regenerate_title(
        &self,
        key: &str,
        last_messages: Option<usize>,
    ) -> Result<WorkspaceInfo> {
        let d = self.d();
        let workspace = d.workspaces.row(key)?;
        if workspace.state != WorkspaceState::Ready {
            return Err(Error::Conflict(format!(
                "{} is {}: it cannot be named again",
                workspace.slug,
                workspace.state.as_str()
            )));
        }
        let conversation = match last_messages {
            Some(0) => {
                return Err(Error::BadRequest(
                    "Choose at least one recent message".into(),
                ));
            }
            Some(count) => self.recent_workspace_conversation(&workspace.id, count)?,
            None => self.workspace_conversation(&workspace.id)?,
        };
        if conversation.trim().is_empty() {
            return Err(Error::BadRequest(format!(
                "{} has no conversation to name yet: send a message first",
                workspace.slug
            )));
        }
        let title = self.retitle_call(conversation, None).await?;
        d.workspaces.rename(&workspace.id, &title)
    }

    /// Claude's name for a workspace from its conversation: `current` when the model keeps it,
    /// else a new one; with no `current`, always a name.
    async fn retitle_call(&self, conversation: String, current: Option<String>) -> Result<String> {
        let call = self
            .sidecar
            .call(SidecarCall::AgentRetitle(AgentRetitleParams {
                conversation,
                current,
            }));
        let value = tokio::time::timeout(TITLE_TIMEOUT, call)
            .await
            .map_err(|_| {
                Error::Unavailable("Claude did not name the workspace in time".into())
            })??;
        let result: AgentTitleResult = serde_json::from_value(value)?;
        Ok(result.title.trim().to_string())
    }

    /// The last N nonempty developer/assistant messages, ordered across the workspace's chats.
    fn recent_workspace_conversation(&self, workspace_id: &str, count: usize) -> Result<String> {
        let d = self.d();
        let mut messages = Vec::new();
        for chat in d.store.chats_of(workspace_id)? {
            for envelope in d.store.events_of_chat(&chat.id)? {
                let Event::Chat { event, .. } = envelope.event else {
                    continue;
                };
                let text = match event {
                    ChatEvent::UserMessage { text, .. } if !text.trim().is_empty() => {
                        format!("[Developer]\n{}", text.trim())
                    }
                    ChatEvent::AssistantText {
                        text,
                        parent_tool_use_id: None,
                        ..
                    } if !text.trim().is_empty() => format!("[Agent]\n{}", text.trim()),
                    _ => continue,
                };
                messages.push((envelope.seq, text));
            }
        }
        messages.sort_by_key(|(seq, _)| *seq);
        let start = messages.len().saturating_sub(count);
        let text = messages[start..]
            .iter()
            .map(|(_, text)| text.as_str())
            .collect::<Vec<_>>()
            .join("\n\n");
        // Bound the provider context, keeping the most recent text when messages are long.
        let skip = text.chars().count().saturating_sub(RETITLE_BUDGET);
        Ok(text.chars().skip(skip).collect())
    }

    /// The conversation of every chat of a workspace, oldest chat first, each fitted to its share
    /// of the budget (its first message and its end).
    fn workspace_conversation(&self, workspace_id: &str) -> Result<String> {
        let d = self.d();
        let chats = d.store.chats_of(workspace_id)?;
        let budget = RETITLE_BUDGET / chats.len().max(1);
        let mut parts = Vec::new();
        for chat in chats {
            let events: Vec<ChatEvent> = d
                .store
                .events_of_chat(&chat.id)?
                .into_iter()
                .filter_map(|envelope| match envelope.event {
                    Event::Chat { event, .. } => Some(event),
                    _ => None,
                })
                .collect();
            let text = design::conversation_text(&events, budget);
            if !text.trim().is_empty() {
                parts.push(text);
            }
        }
        Ok(parts.join("\n\n[Another chat of the workspace]\n\n"))
    }

    /// What `/` offers in a chat of `agent` in this workspace, as its sessions see it.
    pub async fn commands(&self, workspace: &str, agent: AgentKind) -> Result<Vec<SlashCommand>> {
        let workspace = self.d().workspaces.get(workspace)?;
        if matches!(
            workspace.state,
            WorkspaceState::Archived | WorkspaceState::Archiving
        ) {
            return Err(Error::Conflict(format!("{} is archived", workspace.slug)));
        }
        let value = self
            .sidecar
            .call(SidecarCall::AgentCommands(AgentCommandsParams {
                agent,
                cwd: workspace.path.clone(),
                additional_directories: repo_dirs(&workspace),
            }))
            .await?;
        Ok(serde_json::from_value::<AgentCommandsResult>(value)?.commands)
    }

    /// What `/` offers in a workspace of `repos` that does not exist yet: the sessions will see the
    /// skills of each repo's checkout, so the first one's clone is the folder and the others its
    /// additional directories. Repos with no local clone add nothing; with none, the home folder
    /// stands in, for the user's and the plugins' own commands.
    pub async fn commands_for_repos(
        &self,
        repos: &[String],
        agent: AgentKind,
    ) -> Result<Vec<SlashCommand>> {
        let d = self.d();
        let mut clones = repos
            .iter()
            .filter_map(|reference| d.repos.existing_clone(reference))
            .map(|path| path.to_string_lossy().into_owned());
        let cwd = clones
            .next()
            .unwrap_or_else(|| d.paths.home.to_string_lossy().into_owned());
        let value = self
            .sidecar
            .call(SidecarCall::AgentCommands(AgentCommandsParams {
                agent,
                cwd,
                additional_directories: clones.collect(),
            }))
            .await?;
        Ok(serde_json::from_value::<AgentCommandsResult>(value)?.commands)
    }

    pub async fn worktree_remove(&self, chat_id: &str, path: &str) -> Result<()> {
        let d = self.d();
        let chat = self.current(chat_id)?;
        d.workspaces
            .remove_agent_worktrees(&chat.workspace_id, path)
            .await?;
        Ok(())
    }
}

/// The workspace's own worktree of each repo. Sessions start in the workspace folder, above them,
/// and get these as additional directories: Claude Code then loads each repo's skills and
/// commands, as it would starting in the repo.
pub fn repo_dirs(workspace: &WorkspaceInfo) -> Vec<String> {
    workspace
        .worktrees
        .iter()
        .filter(|w| w.origin == WorktreeOrigin::Workspace && !w.removed)
        .map(|w| w.path.clone())
        .collect()
}

/// Whether a status change deserves the user's attention (an unread workspace): a turn ended or
/// failed, or the agent asks for input. A session that merely started is not news.
/// A reading of the log: one of a Claude chat that names no threshold (logged while Chauffeur
/// compacted it through Jev) gets Claude Code's, where its buffer starts.
pub fn stored_reading(mut usage: ContextUsage, agent: AgentKind) -> ContextUsage {
    if agent == AgentKind::Claude && usage.compaction.is_none() {
        let buffer: u64 = usage
            .categories
            .iter()
            .filter(|c| c.kind == ContextCategoryKind::Buffer)
            .map(|c| c.tokens)
            .sum();
        usage.compaction = (buffer > 0 && usage.max_tokens > buffer).then(|| ContextCompaction {
            by: CompactionBy::ClaudeCode,
            threshold_percent: (usage.max_tokens - buffer) as f64 * 100.0 / usage.max_tokens as f64,
        });
    }
    usage
}

pub fn needs_attention(before: ChatStatus, after: ChatStatus) -> bool {
    use ChatStatus::*;
    match after {
        NeedsInput => before != NeedsInput,
        Idle => matches!(before, Working | NeedsInput),
        Error => matches!(before, Working | Starting | NeedsInput),
        _ => false,
    }
}

/// What a chat started without agent or model gets: `default_agent` and `default_model` from
/// settings.toml when set, else the chat default, first favorite or Claude.
pub(crate) fn default_choice(d: &Daemon) -> Result<LoadoutEntry> {
    let settings = d.settings.get();
    if settings.default_agent.is_some() || settings.default_model.is_some() {
        return Ok(LoadoutEntry {
            agent: settings
                .default_agent
                .as_deref()
                .and_then(AgentKind::parse)
                .unwrap_or_default(),
            model: settings.default_model.clone().unwrap_or_default(),
            effort: settings.default_effort.clone(),
            fast: settings.default_fast.unwrap_or(false),
        });
    }
    if let Some(entry) = &settings.chat_default {
        return Ok(entry.clone());
    }
    Ok(crate::models::loadout(d)?
        .into_iter()
        .next()
        .unwrap_or_else(|| LoadoutEntry {
            agent: AgentKind::default(),
            model: String::new(),
            effort: None,
            fast: false,
        }))
}

/// The clones of a workspace's repos with their worktrees, the branch checked out in each and the
/// repo's base branch: a worktree shares its clone's branches, which the sidecar keeps agents off.
async fn source_clones(
    d: &Daemon,
    repos: &[crate::genconfig::RepoEntry],
) -> Vec<chauffeur_protocol::sidecar::SourceClone> {
    let git = crate::git::Git::new(d.shell_env.clone());
    let mut clones = Vec::new();
    for repo in repos {
        let Some(clone) = &repo.clone_path else {
            continue;
        };
        // Unread, the clone's branch goes unguarded; git still keeps a checked-out one.
        let branch = git.current_branch(clone).await.unwrap_or_else(|error| {
            tracing::warn!(%error, clone = %clone.display(), "could not read the clone's branch");
            None
        });
        clones.push(chauffeur_protocol::sidecar::SourceClone {
            clone: clone.display().to_string(),
            worktree: repo.path.display().to_string(),
            branch,
            default_branch: Some(repo.base_branch.clone()).filter(|base| !base.is_empty()),
        });
    }
    clones
}

/// A Claude Code session to import as a chat (`ChatManager::import_chat`).
pub(crate) struct ImportedSession<'a> {
    pub(crate) title: &'a str,
    pub(crate) session_id: &'a str,
    /// Its last message, RFC 3339.
    pub(crate) last_active: &'a str,
    /// Its conversation, each event at its time.
    pub(crate) events: &'a [(String, ChatEvent)],
    /// The key recording it, written with the chat.
    pub(crate) record: &'a str,
    /// A closed tab (a history exploration's).
    pub(crate) closed: bool,
    /// Where it ran, kept with the chat.
    pub(crate) origin: &'a crate::claudecode::resume::Origin,
}

/// What a chat of `agent` gets when the user picked no model (a design chat, a fork into the other
/// agent): the user's default model when it is that agent's, else its first favorite of the model
/// picker, else the agent's own default.
pub(crate) fn agent_choice(d: &Daemon, agent: AgentKind) -> Result<LoadoutEntry> {
    let default = default_choice(d)?;
    if default.agent == agent {
        return Ok(default);
    }
    Ok(crate::models::loadout(d)?
        .into_iter()
        .find(|entry| entry.agent == agent)
        .unwrap_or_else(|| LoadoutEntry {
            agent,
            model: String::new(),
            effort: None,
            fast: false,
        }))
}

/// What a new delegated chat runs on (story 49), and what Chauffeur chose otherwise than asked.
struct DelegateChoice {
    agent: AgentKind,
    model: Option<String>,
    effort: Option<String>,
    fast: bool,
    notice: Option<String>,
}

/// The parent's agent unless the call names one, or names a model of the other, or asks for a
/// review (the other agent); an agent not installed, signed out or out of its plan's limits hands
/// the task to the other. The model is the one named, else the tier's (`default`: the parent's own on the
/// parent's agent, else the user's default for the agent).
async fn delegate_choice(
    d: &Arc<Daemon>,
    parent: &ChatInfo,
    params: &ToolDelegateParams,
) -> Result<DelegateChoice> {
    let named = params
        .model
        .as_deref()
        .map(str::trim)
        .filter(|model| !model.is_empty());
    // "gpt-6.1-sol!" is an older model that the user asked for (`named_model`).
    let asked_for = named.and_then(|model| model.strip_suffix('!'));
    let named = asked_for.or(named);
    let effort = params
        .effort
        .as_deref()
        .map(str::trim)
        .filter(|effort| !effort.is_empty());
    // Listing a catalog may start an agent: only to check a model or an effort the call names.
    let catalogs = if named.is_some() || effort.is_some() {
        d.models.list(d, false).await
    } else {
        Vec::new()
    };
    let listed = |agent: AgentKind| {
        catalogs
            .iter()
            .find(|catalog| catalog.agent == agent && !catalog.models.is_empty())
            .map(|catalog| &catalog.models)
    };
    let owner = named.and_then(|model| model_owner(&catalogs, model));
    let asked = params
        .agent
        .or(owner)
        .unwrap_or(if params.review == Some(true) {
            reviewer(parent.agent)
        } else {
            parent.agent
        });
    let mut agent = asked;
    let mut notice = None;
    if let Some(why) = d.usage.spent(asked)
        && let Some(instead) = fallbacks(asked)
            .into_iter()
            .find(|other| d.usage.spent(*other).is_none())
    {
        agent = instead;
        notice = Some(format!(
            "{} {why}: the task went to {} instead.",
            agent_name(asked),
            agent_name(agent)
        ));
    }
    let (model, inherited, fast) = match named.filter(|_| agent == asked) {
        Some(model) => {
            let model = match listed(agent) {
                Some(models) => named_model(agent, models, model, asked_for.is_some())?,
                None => model.to_string(),
            };
            (Some(model), None, false)
        }
        None => tier_choice(d, parent, agent, params.tier.unwrap_or_default()).await?,
    };
    // An effort the model does not take is left out: the agent would refuse it.
    let accepts = |effort: &str| {
        listed(agent)
            .and_then(|models| match &model {
                Some(id) => models.iter().find(|known| &known.id == id),
                None => models.iter().find(|known| known.is_default),
            })
            .is_none_or(|known| known.efforts.iter().any(|level| level == effort))
    };
    if let Some(effort) = effort
        && !accepts(effort)
    {
        let model = model.as_deref().unwrap_or("its default model");
        return Err(Error::BadRequest(format!(
            "{} {model} takes no effort {effort}: leave effort out, or pick one it accepts",
            agent_name(agent)
        )));
    }
    Ok(DelegateChoice {
        agent,
        model,
        effort: effort.map(str::to_string).or(inherited),
        fast,
        notice,
    })
}

/// The id of the model of `agent` a call names. An older one of its line is most often the agent's
/// own idea, from what it learned: it is refused with how to say that the user asked for it, a `!`
/// that nothing else tells the agent about.
fn named_model(
    agent: AgentKind,
    models: &[AgentModel],
    model: &str,
    asked_for: bool,
) -> Result<String> {
    use crate::models::{known_model, newer};
    let Some(known) = known_model(models, model) else {
        let current = models.iter().filter(|m| newer(models, m).is_none());
        let ids: Vec<&str> = current.map(|m| m.id.as_str()).collect();
        return Err(Error::BadRequest(format!(
            "{} has no model {model}: pick a tier instead, or one of {}",
            agent_name(agent),
            ids.join(", ")
        )));
    };
    match newer(models, known) {
        Some(newest) if !asked_for => Err(Error::BadRequest(format!(
            "{id} is an older model than {}: call again with the newer one, or with a tier; if the user asked for this very version, call again with model \"{id}!\"",
            newest.id,
            id = known.id
        ))),
        _ => Ok(known.id.clone()),
    }
}

/// A tier's model of `agent`, with the effort and speed it comes with.
async fn tier_choice(
    d: &Arc<Daemon>,
    parent: &ChatInfo,
    agent: AgentKind,
    tier: DelegateTier,
) -> Result<(Option<String>, Option<String>, bool)> {
    if let Some(model) = d.models.tier_model(d, agent, tier).await {
        return Ok((Some(model.to_string()), None, false));
    }
    let local = |model: &Option<String>| model.as_deref().is_some_and(crate::ollama::is_local);
    if agent == parent.agent && !local(&parent.model) {
        return Ok((parent.model.clone(), parent.effort.clone(), parent.fast));
    }
    // A local model is too slow for someone else's task: the agent's own default then.
    let choice = agent_choice(d, agent)?;
    let model = Some(choice.model).filter(|model| !model.is_empty());
    if local(&model) {
        return Ok((None, None, false));
    }
    Ok((model, choice.effort, choice.fast))
}

/// The agent whose catalog has `model`; a local model is Codex's.
fn model_owner(catalogs: &[AgentModels], model: &str) -> Option<AgentKind> {
    if crate::ollama::is_local(model) {
        return Some(AgentKind::Codex);
    }
    catalogs
        .iter()
        .find(|catalog| crate::models::known_model(&catalog.models, model).is_some())
        .map(|catalog| catalog.agent)
}

/// Who reviews an agent's work (`delegate` with `review`): Claude and Codex each other, Vibe's
/// Claude. Vibe is never picked for a review (docs/adr/mistral-vibe-third-agent.md).
fn reviewer(agent: AgentKind) -> AgentKind {
    match agent {
        AgentKind::Claude => AgentKind::Codex,
        AgentKind::Codex | AgentKind::Vibe => AgentKind::Claude,
    }
}

/// The agents a task goes to, in order, when `agent` cannot work: never Vibe, which runs a
/// delegated chat only when it is the parent's agent or the call names it.
pub(crate) fn fallbacks(agent: AgentKind) -> Vec<AgentKind> {
    match agent {
        AgentKind::Claude => vec![AgentKind::Codex],
        AgentKind::Codex => vec![AgentKind::Claude],
        AgentKind::Vibe => vec![AgentKind::Claude, AgentKind::Codex],
    }
}

/// A design chat's tab, named after its source chat.
fn design_title(source_title: Option<&str>) -> String {
    match source_title
        .map(str::trim)
        .filter(|title| !title.is_empty())
    {
        Some(title) => title_of(&format!("Design: {title}")),
        None => "Design".to_string(),
    }
}

/// What a copied conversation leaves open: the tasks it started and never ended, in their order,
/// and whether messages were still queued at its end.
fn left_open(copied: &[EventEnvelope]) -> (Vec<String>, bool) {
    let mut tasks: Vec<String> = Vec::new();
    let mut queued = false;
    for envelope in copied {
        let Event::Chat { event, .. } = &envelope.event else {
            continue;
        };
        match event {
            ChatEvent::TaskStarted { task_id, .. } if !tasks.contains(task_id) => {
                tasks.push(task_id.clone())
            }
            ChatEvent::TaskEnded { task_id, .. } => tasks.retain(|t| t != task_id),
            ChatEvent::QueueChanged { messages } => queued = !messages.is_empty(),
            _ => {}
        }
    }
    (tasks, queued)
}

/// A fork's title: its source's, marked in front where a narrow tab still shows it (a fork of a
/// fork once).
fn fork_title(source_title: Option<&str>) -> String {
    match source_title
        .map(str::trim)
        .filter(|title| !title.is_empty())
    {
        Some(title) if title.starts_with("Fork: ") => title.to_string(),
        Some(title) => title_of(&format!("Fork: {title}")),
        None => "Fork".to_string(),
    }
}

fn title_of(prompt: &str) -> String {
    let line = prompt
        .lines()
        .find(|l| !l.trim().is_empty())
        .unwrap_or("")
        .trim();
    let mut title: String = line.chars().take(60).collect();
    if line.chars().count() > 60 {
        title.push('…');
    }
    title
}

/// The folder of the workspace's notes where Claude Code writes its plans, created if missing:
/// they show in the Files tab and are kept on archive with the notes. In an exploration it is
/// the one place the agent may write (the sidecar's plan guard). None when it cannot be made: the
/// plans then go to Claude Code's own folder, and an exploration writes nothing.
fn plans_dir(workspace: &WorkspaceRow) -> Option<String> {
    let notes = std::path::Path::new(&workspace.path).join(crate::paths::NOTES_DIR);
    let dir = notes.join(crate::paths::PLANS_DIR);
    // Never through a symlink: the folder would be made wherever it points.
    let made = std::fs::create_dir_all(&notes).and_then(|()| {
        for path in [&notes, &dir] {
            match std::fs::symlink_metadata(path) {
                Ok(meta) if meta.is_dir() => {}
                Ok(_) => {
                    return Err(std::io::Error::other(format!(
                        "{} is not a folder",
                        path.display()
                    )));
                }
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                    std::fs::create_dir(path)?
                }
                Err(error) => return Err(error),
            }
        }
        Ok(())
    });
    match made {
        Ok(()) => Some(dir.to_string_lossy().into_owned()),
        Err(error) => {
            tracing::warn!(%error, dir = %dir.display(), "plans folder could not be created");
            None
        }
    }
}

/// Documents stay in their source conversation, independently of either agent's skills.
const DOCUMENT_NOTICE: &str = r#"Documents and deliverables: a one-pager, report, styled HTML page, PDF or presentation is a deliverable in this conversation, not an interface mockup. Do not create a Design chat for it. Preserve the user's language, audience, format and page count across follow-ups: 'make it beautiful' changes styling, not a one-pager into a deck. Choose the deliverable format from the user's request and intended use: HTML, PDF, or both when useful. If unspecified, use your judgment; do not automatically generate both. Use editorial layout, typography and diagrams appropriate to its content; do not reproduce application navigation or loading/error UI. Use the appropriate document skill for an explicitly requested PDF or slides.
Keep documents under .chauffeur/artifacts/<document-name>/. An HTML download must work independently: inline its CSS, images and required assets. Check its rendered layout. For a PDF, generate a real PDF, render and inspect it, and verify the requested page count and readable text. Keep the same primary file when revising; regenerate any exports you list so they match that revision. A request for slides creates a separate deliverable and preserves the original document. Do not publish or share externally unless requested.
Once files exist and have been checked, present HTML/PDF deliverables in a fenced `deliverable` block containing JSON, for example:
```deliverable
{"title":"Data Loop — Feature overview","path":".chauffeur/artifacts/data-loop/index.html"}
```
The primary path can be HTML or PDF. Add optional exports only for other versions you chose to generate and checked; omit exports for a single-format deliverable. Chauffeur does not convert files or require a pair of formats. Paths must be workspace-relative under .chauffeur/artifacts/, with .html, .htm or .pdf extensions. Chauffeur renders this as a document card that opens beside this chat, with format choices and download. It is not a canvas. Other file types use normal file links. Never put HTML markup in the declaration. Keep responding in this conversation to revise the document or produce another format."#;

/// Slide decks (docs/adr/slide-decks.md): how the agent lays one out so that the reader shows,
/// edits and comments it.
const DECK_NOTICE: &str = r#"Slide decks: when the user asks for slides, a deck or a presentation, make a deck deliverable. Ask for the purpose, the audience and the sources when they are missing; for a long deck, propose an outline first. Put a visible placeholder where a figure is missing, and name each one in your reply. Write speaker notes when they help the presenter.
Lay a deck out in .chauffeur/artifacts/<deck-name>/: one HTML file per slide (01-title.html, 02-problem.html…), a fixed 1920 × 1080 page each, with shared CSS and assets beside them, and deck.json:
{"title": "Q3 review", "width": 1920, "height": 1080, "slides": [{"file": "01-title.html", "title": "Title", "notes": "What to say"}]}
Write each slide's texts directly in its HTML, in plain elements (h1, h2, p, li, td…) holding text, <b>, <i> or <br> only: the user retypes such a text by double-clicking it in the reader. Text drawn by a script cannot be retyped. External resources load over https only. Check a few slides' renders before presenting the deck.
When revising, change only the slides the user names by number or title, keep the files of the others, and keep deck.json's slide order, "skip" and "notes" unless asked: the user changes those in the reader. Present a deck with the deliverable block, "kind": "deck" and the path of its deck.json:
```deliverable
{"title":"Q3 review","path":".chauffeur/artifacts/q3-review/deck.json","kind":"deck"}
```
Chauffeur shows it beside this chat with its slides, notes, Present and its PDF, PNG and HTML downloads: do not make those yourself unless asked."#;

/// How an agent links a pull request, or on a GitLab installation a merge request
/// (docs/adr/gitlab-as-the-forge.md).
fn change_request_links(settings: &crate::settings::UserSettings) -> String {
    match settings.forge {
        chauffeur_protocol::client::Forge::Github => "When mentioning a pull request in a reply, including in tables and summaries, use a clickable Markdown link to its actual URL, such as [#351](https://github.com/owner/repo/pull/351), rather than a bare PR number. Resolve the URL from the correct repository or `gh pr view <number> --repo <owner/repo> --json url`; never guess the repository when it is ambiguous.".to_string(),
        chauffeur_protocol::client::Forge::Gitlab => format!(
            "This workspace's code is on the GitLab {host}: its changes are merge requests (MRs), numbered like !351, read and opened with `glab` (`glab mr view`, `glab mr create`), not `gh`. When mentioning a merge request in a reply, including in tables and summaries, use a clickable Markdown link to its actual URL, such as [!351](https://{host}/group/project/-/merge_requests/351), rather than a bare MR number. Resolve the URL from the correct project or `glab mr view <number> --repo <group/project> -F json`; never guess the project when it is ambiguous.",
            host = settings.gitlab_host
        ),
    }
}

/// What every session of the workspace is told: that a design chat designs, or that an
/// exploration is read-only; that a delegated chat answers its parent; the tickets and reply format.
fn system_prompt(
    workspace: &WorkspaceRow,
    chat: &ChatInfo,
    design: Option<(&str, AgentKind)>,
    brands: Option<&crate::brands::ChatBrands>,
    subagent: Option<&str>,
    tool_notices: Option<&[&str]>,
    settings: &crate::settings::UserSettings,
) -> Option<String> {
    let notice = match design {
        Some((dir, _)) if chat.brand.is_some() => Some(crate::brands::system_prompt(dir)),
        Some((dir, agent)) => Some(design::system_prompt(dir, agent)),
        None if workspace.explore => Some(format!(
            "{EXPLORE_NOTICE}\n\nFor an interface mockup, direct the user to this chat tab's “Design from this chat” action: this exploration's agent cannot use the Chauffeur CLI."
        )),
        None => Some(format!(
            "When the user asks to see or explore an interface design or mockup, create and start a Chauffeur design chat in this workspace without another confirmation or asking them to repeat the request. \
             Use `chauffeur --json chat {workspace} --design --from {source} --agent {agent}` to create it with a brief from this conversation. \
             Create it once and keep the returned chat id; reuse that chat for follow-ups instead of creating another. \
             This only creates the tab and returns its brief; it does not start the designer. \
             Read the returned brief, then use `chauffeur send <returned chat id> '<design request>'` to send a self-contained request with the relevant context, repo paths and references. \
             Ask the designer to read DESIGN.md and the existing screens, preserve the product's appearance, put the screens in canvas.json and check their renders with headless-browser. \
             Tell the user the design chat's name so they can see its canvas. Do not claim its screens are ready before checking. \
             Keep ordinary explanations and Mermaid diagrams in this chat; a request to implement a page or export a file still follows the user's requested deliverable.",
            workspace = workspace.id,
            source = chat.id,
            agent = chat.agent.as_str(),
        )),
    };
    let on_github = settings.forge == chauffeur_protocol::client::Forge::Github;
    let parts: Vec<String> = [
        Some(change_request_links(settings)),
        Some("You are replying in Chauffeur. It does not render the `visualize` skill's inline content references: never emit a visualize marker or rely on the Codex inline visualization runtime. Interface mockups belong in a Chauffeur design chat's canvas, as self-contained HTML screens, not HTML fragments written into the notes and referenced in a reply.".to_string()),
        notice,
        (!workspace.explore && design.is_none()).then(|| DOCUMENT_NOTICE.to_string()),
        (!workspace.explore && design.is_none())
            .then(|| DECK_NOTICE.to_string()),
        (!workspace.explore && design.is_none()).then(|| ACTIVITY_NOTICE.to_string()),
        (!workspace.explore && design.is_none()).then(|| CHECKS_NOTICE.to_string()),
        (!workspace.explore && design.is_none() && chat.parent_chat.is_none() && on_github)
            .then(|| RELEASE_NOTICE.to_string()),
        brands.map(crate::brands::notice),
        subagent.map(str::to_string),
        tool_notices.map(|notices| notices.join("\n\n")),
        ticket_briefing(&workspace.path),
    ]
    .into_iter()
    .flatten()
    .collect();
    (!parts.is_empty()).then(|| parts.join("\n\n"))
}

pub(crate) fn agent_name(agent: AgentKind) -> &'static str {
    agent.display_name()
}

/// What a fork into the other agent hands its agent before the user's message, until that agent
/// has a session: the conversation it was forked with, as text. None when there was nothing yet.
fn handoff(from: AgentKind, to: AgentKind, events: &[ChatEvent]) -> Option<String> {
    let conversation = design::conversation_text(events, design::CONVERSATION_BUDGET);
    if conversation.trim().is_empty() {
        return None;
    }
    Some(format!(
        "This chat continues in Chauffeur from a conversation the developer held with {from}; you, {to}, carry it on. You have no record of it but this transcript: the developer's messages, the agent's replies, and one line per tool call, never its output nor a file's content. Read the files again rather than trusting it about them.\n\n<conversation>\n{conversation}\n</conversation>\n\nThe developer's new message:\n\n",
        from = agent_name(from),
        to = agent_name(to),
    ))
}

/// Whether an event is so recent that the turn it calls for may still be coming (`WAKE_GRACE`).
fn may_wake(event: &EventEnvelope) -> bool {
    chrono::DateTime::parse_from_rfc3339(&event.ts).is_ok_and(|at| {
        chrono::Utc::now().signed_duration_since(at)
            < chrono::Duration::from_std(WAKE_GRACE).unwrap_or_default()
    })
}

/// The messages a turn left unread as it ended, by id, while the one that reads them is coming.
fn left_unread(turn_ended: &EventEnvelope) -> &[String] {
    match &turn_ended.event {
        Event::Chat {
            event:
                ChatEvent::TurnEnded {
                    waiting: Some(messages),
                    ..
                },
            ..
        } if may_wake(turn_ended) => messages,
        _ => &[],
    }
}

/// A delegated chat's answer as its parent's agent reads it, once its call had ended before: as
/// the `delegate` tool's result would have read (the sidecar's `answer`), saying why it comes as a
/// message.
fn late_answer(result: &ToolDelegateResult) -> String {
    let name = result.agent.short_name();
    let titled = result
        .title
        .as_deref()
        .map(|title| format!(", \"{title}\""))
        .unwrap_or_default();
    let who = format!("{name} (delegated chat {}{titled})", result.chat);
    let message = result
        .text
        .as_deref()
        .map(str::trim)
        .filter(|text| !text.is_empty());
    let head = "Chauffeur: your delegate call ended before this delegated chat answered, so its answer comes as this message.";
    let body = match result.outcome {
        Some(TurnOutcome::Success) => {
            format!("{who} answered:\n\n{}", message.unwrap_or("(no message)"))
        }
        Some(TurnOutcome::Interrupted) => match message {
            Some(text) => {
                format!("{who} was interrupted before it finished; its last message:\n\n{text}")
            }
            None => format!("{who} was interrupted before it finished."),
        },
        Some(TurnOutcome::Error) => {
            let error = result
                .error
                .as_deref()
                .map(|error| format!(": {error}"))
                .unwrap_or_default();
            match message {
                Some(text) => {
                    format!("{who} stopped on an error{error}\n\nIts last message:\n\n{text}")
                }
                None => format!("{who} stopped on an error{error}"),
            }
        }
        None => format!(
            "{who} could not work on the task: {}.",
            result.error.as_deref().unwrap_or("its agent did not start")
        ),
    };
    format!(
        "{head}\n\n{body}\n\nGive it more work with delegate and chat \"{}\".",
        result.chat
    )
}

/// What a delegated chat's agent is told: who gave it its task, and that its last message of each
/// turn is the answer that agent gets.
fn subagent_notice(parent_agent: Option<AgentKind>, parent_title: Option<&str>) -> String {
    let agent = match parent_agent {
        Some(AgentKind::Claude) => "a Claude Code chat",
        Some(AgentKind::Codex) => "a Codex chat",
        Some(AgentKind::Vibe) => "a Mistral Vibe chat",
        None => "a chat",
    };
    let titled = parent_title
        .map(|title| format!(" (\"{title}\")"))
        .unwrap_or_default();
    format!(
        "This chat is a delegated chat: another agent of this Chauffeur workspace, {agent}{titled}, started it and gave it its task. You work in the same folders as that agent. The user sees this chat, and may answer your questions or write to you here. At the end of each turn, your last message goes back to that agent as the answer to its task: make it complete and self-contained (what you did, what you found, what is left to do), never a pointer to earlier messages."
    )
}

/// A recap of the user's own work reads their Chauffeur activity first
/// (docs/adr/activity-for-recaps.md): git and GitHub alone miss the chats.
const ACTIVITY_NOTICE: &str = "When the user asks for a recap of their own work over a period (what they did since yesterday morning or since Tuesday 9:00, this week, for a daily or a 1-1), start from `chauffeur activity --since <when>` (a local date such as 2026-11-10, a local time such as '2026-11-10 09:00', or a span back from now such as 36h; `--until` ends the period earlier; `--json` gives the messages and answers whole): it lists every Chauffeur workspace and chat they wrote in during the period, archived ones included, with their messages and each chat's last answer. Then add their pull requests, commits and tickets (gh, git, Linear), and say which sources you read.";

const CHECKS_NOTICE: &str = "To wait for the checks of a pull request, run `chauffeur checks` from its repo's folder, in the background when you can, instead of `gh pr checks --watch` (even where a skill says so) or a loop of your own. It ends once they are all finished and names those that failed; it also says when a conflict keeps them from starting, waits out a network cut, and stops by itself.";

/// For a chat that is told of them (`merged_prs::listeners`).
const RELEASE_NOTICE: &str = "Do not wait in a loop for someone else to merge a pull request of this workspace, nor to publish its release: end your turn. Chauffeur tells the workspace's last active chat once it is merged, then once a release that holds it, the one GitHub shows as the latest of its repo, was published and the workflows it started (its deployment) have ended. A merge or a release that you make yourself is not told to you: follow that one yourself.";

/// Claude's plan, counted into the chat's progress (plan_progress.rs), which the user follows in
/// the Office.
const PLAN_NOTICE: &str = "When a task takes several steps (three or more), keep your plan with the update_plan tool: call it with every step and its status once you have planned, then again each time a step starts or is done. The user follows your progress from it. Skip it for a quick answer or a single change.";

/// The notices of the tools Chauffeur gives a chat's agent, none in a design chat. Codex and Vibe
/// keep their plan natively; Claude, with Chauffeur's tool. Codex's board paragraph goes apart
/// (`board_notice`): the sidecar gives it only to a thread that has the board's tools.
fn tool_notices(agent: AgentKind, design: bool) -> Option<&'static [&'static str]> {
    match agent {
        _ if design => None,
        AgentKind::Claude => Some(&[PLAN_NOTICE, BOARD_NOTICE]),
        AgentKind::Vibe => Some(&[VIBE_BOARD_NOTICE]),
        AgentKind::Codex => None,
    }
}

/// The workspace's board (docs/adr/workspace-board.md), kept by its chats' agents across turns,
/// the turn's own checklist (`$checklist`) left as it is.
macro_rules! board_notice {
    ($checklist:literal) => {
        concat!(
            "This Chauffeur workspace has a board, shared by all its chats and shown to the user beside them: keep it with the read_board and update_board tools. When the work spans several turns (several tickets, a deployment to test, a step waiting on someone), put its steps on the board, mark each one in_progress as it starts and done as it ends (blocked while it waits on someone), and add the steps that appear on the way, with their planned day when you know it. Keep what is not a step (context, decisions, links) in the board's note. Read the board when you start or take up work here: other chats and the user change it too. The board is no file of the repos: keep it in an exploration and in plan mode too. Not for a task of one turn: ",
            $checklist,
            " that turn's checklist."
        )
    };
}

const BOARD_NOTICE: &str = board_notice!("update_plan and TodoWrite stay");

/// Vibe's own plan (its todo tool, ACP's `plan`) stays the turn's checklist.
const VIBE_BOARD_NOTICE: &str = board_notice!("your own todo list stays");

/// Codex's own plan (`update_plan`) stays the turn's checklist.
const CODEX_BOARD_NOTICE: &str = board_notice!("your plan (update_plan) stays");

const EXPLORE_NOTICE: &str = "This Chauffeur workspace is an exploration: each repo is a detached checkout of its base branch (e.g. origin/staging), as just fetched. Read, search, run read-only commands and explain; do not edit files, commit, push, open pull requests or create worktrees, which are refused here. The one file you may write is your plan, in the workspace's .chauffeur/plans/ folder. When the user wants code changed, tell them to create a Chauffeur workspace for it.";

/// The tickets' briefing (see `WorkspaceManager::set_tickets`), given to every session of the
/// workspace.
fn ticket_briefing(workspace_path: &str) -> Option<String> {
    let path = std::path::Path::new(workspace_path)
        .join(crate::paths::NOTES_DIR)
        .join("tickets.md");
    let text = std::fs::read_to_string(path).ok()?;
    let mut text: String = text.chars().take(30_000).collect();
    text.insert_str(
        0,
        "This Chauffeur workspace serves the Linear tickets below (also in .chauffeur/tickets.md).\n\n",
    );
    Some(text)
}

/// What the agent's `list_repos` tool returns: the organization's repos, then the workspace's
/// own that the organization does not list, each with its folder when already in the workspace.
fn repos_for_agent(
    workspace: &WorkspaceInfo,
    listed: Vec<chauffeur_protocol::model::RepoInfo>,
) -> ToolListReposResult {
    let path_of = |name: &str| {
        workspace
            .worktrees
            .iter()
            .find(|w| !w.removed && w.origin == WorktreeOrigin::Workspace && w.repo == name)
            .map(|w| w.path.clone())
    };
    let mut repos: Vec<ToolRepo> = listed
        .into_iter()
        .map(|repo| ToolRepo {
            path: path_of(&repo.name),
            // `owner/name` outside the main organization: what add_repo takes back.
            name: repo.key,
            // Scripts and notes may still use the name it had.
            description: (repo
                .former_names
                .iter()
                .map(|was| format!("formerly {was}")))
            .chain(repo.description.filter(|d| !d.trim().is_empty()))
            .reduce(|all, next| format!("{all}. {next}")),
        })
        .collect();
    for worktree in &workspace.worktrees {
        if !worktree.removed
            && worktree.origin == WorktreeOrigin::Workspace
            && !repos
                .iter()
                .any(|r| crate::repos::repo_folder(&r.name) == worktree.repo)
        {
            repos.push(ToolRepo {
                name: worktree.repo.clone(),
                description: None,
                path: Some(worktree.path.clone()),
            });
        }
    }
    ToolListReposResult {
        workspace: workspace.slug.clone(),
        explore: workspace.explore,
        state: workspace.state,
        repos,
    }
}

fn not_open(request_id: &str) -> Error {
    Error::NotFound(format!(
        "no open request {request_id} in this chat: it was answered or withdrawn already (the user may have answered it in the app), so do not send the answer again as a message"
    ))
}

/// The ids of the requests of a chat's last turn no `request_resolved` event closed, oldest first.
fn open_requests(store: &crate::store::Store, chat_id: &str) -> Vec<String> {
    open_request_events(store, chat_id, &[])
        .into_iter()
        .filter_map(|event| request_id(&event).map(str::to_string))
        .collect()
}

/// How an agent tells that the user stopped its turn.
fn interrupted() -> ChatEvent {
    ChatEvent::TurnEnded {
        routine_notification: None,
        outcome: TurnOutcome::Interrupted,
        duration_ms: None,
        cost_usd: None,
        estimated_cost_usd: None,
        session_tokens: None,
        tokens: None,
        context_tokens: None,
        error: None,
        fork_point: None,
        remedy: None,
        waiting: None,
        unavailable: None,
    }
}

/// Whether an event says that an agent stopped in the middle of its turn, or of what it asked.
fn is_cut(event: &ChatEvent) -> bool {
    match event {
        ChatEvent::TurnEnded { outcome, .. } => *outcome != TurnOutcome::Success,
        ChatEvent::RequestResolved { outcome, .. } => outcome == "cancelled",
        _ => false,
    }
}

fn request_id(event: &ChatEvent) -> Option<&str> {
    match event {
        ChatEvent::PermissionRequest { request_id, .. }
        | ChatEvent::McpElicitation { request_id, .. }
        | ChatEvent::Question { request_id, .. }
        | ChatEvent::SessionRequest { request_id, .. } => Some(request_id),
        _ => None,
    }
}

/// The requests of a chat's last turn no `request_resolved` event closed, oldest first, and those
/// of `known` that are older: a background subagent's outlives the turn it was asked in.
pub(crate) fn open_request_events(
    store: &crate::store::Store,
    chat_id: &str,
    known: &[String],
) -> Vec<ChatEvent> {
    let turn_end = store
        .last_events_of_type(chat_id, "turn_ended", 1)
        .ok()
        .and_then(|ends| ends.first().and_then(|envelope| envelope.seq))
        .unwrap_or(0);
    let open = requests_since(store, chat_id, turn_end);
    if known
        .iter()
        .all(|id| open.iter().any(|event| request_id(event) == Some(id)))
    {
        return open;
    }
    requests_since(store, chat_id, 0)
        .into_iter()
        .filter(|event| request_id(event).is_some_and(|id| known.iter().any(|known| known == id)))
        .collect()
}

/// The events by which an agent asks the user something.
const REQUESTS: [&str; 4] = [
    "permission_request",
    "mcp_elicitation",
    "question",
    "session_request",
];

/// The requests after `turn_end` no `request_resolved` event closed, oldest first.
fn requests_since(store: &crate::store::Store, chat_id: &str, turn_end: i64) -> Vec<ChatEvent> {
    let read = || -> Result<Vec<ChatEvent>> {
        let mut open: Vec<(i64, ChatEvent)> = Vec::new();
        for kind in REQUESTS {
            for envelope in store.events_of_type_after(chat_id, kind, turn_end)? {
                if let Event::Chat { event, .. } = envelope.event
                    && request_id(&event).is_some()
                {
                    open.push((envelope.seq.unwrap_or(0), event));
                }
            }
        }
        for envelope in store.events_of_type_after(chat_id, "request_resolved", turn_end)? {
            if let Event::Chat {
                event: ChatEvent::RequestResolved { request_id: id, .. },
                ..
            } = envelope.event
            {
                open.retain(|(_, event)| request_id(event) != Some(id.as_str()));
            }
        }
        open.sort_by_key(|(seq, _)| *seq);
        Ok(open.into_iter().map(|(_, event)| event).collect())
    };
    read().unwrap_or_else(|error| {
        tracing::warn!("could not read chat {chat_id}'s open requests: {error:#}");
        Vec::new()
    })
}

/// The rules the user allowed always in a chat, from its `request_resolved` events: a new agent
/// session (an idle one closed, a restart) keeps not asking for them.
fn always_allowed(store: &crate::store::Store, chat_id: &str) -> Vec<String> {
    let events = match store.last_events_of_type(chat_id, "request_resolved", 10_000) {
        Ok(events) => events,
        Err(error) => {
            tracing::warn!("could not read chat {chat_id}'s allowed rules: {error:#}");
            return Vec::new();
        }
    };
    let mut rules: Vec<String> = Vec::new();
    for envelope in events.into_iter().rev() {
        if let Event::Chat {
            event: ChatEvent::RequestResolved {
                rules: Some(found), ..
            },
            ..
        } = envelope.event
        {
            for rule in found {
                if !rules.contains(&rule) {
                    rules.push(rule);
                }
            }
        }
    }
    rules
}

/// Whether a turn's error is one that trying again could cure: the API unreachable (no network,
/// DNS, a captive portal answering with its own certificate), overloaded or failing on its side.
/// Never a login, a quota or a budget.
fn is_retryable(error: &str) -> bool {
    let error = error.to_lowercase();
    const CAUSES: &[&str] = &[
        "can't reach the api server",
        "unable to connect to api",
        "no response from api",
        "request timed out",
        "connection timed out",
        "discovery timed out",
        // Claude Code's words for an answer cut on its way, by the network or a Mac that slept.
        "mid-response",
        "went to sleep",
        "response stalled",
        "never arrived",
        "connection closed before",
        "connection error",
        "fetch failed",
        "socket hang up",
        "error sending request",
        "stream disconnected",
        "enotfound",
        "econnrefused",
        "econnreset",
        "etimedout",
        "enetunreach",
        "ehostunreach",
        "econnaborted",
        "eai_again",
        // Python's, which Vibe tells: a name that does not resolve, an answer cut.
        "nodename nor servname",
        "name resolution",
        "(connecterror)",
        "(readerror)",
        // A captive portal or a network that intercepts HTTPS: Node's and rustls's wordings.
        "certificate",
        "self-signed",
        "self signed",
        "overloaded",
    ];
    CAUSES.iter().any(|cause| error.contains(cause)) || error.starts_with("api error: 5")
}

/// What the agent reads when Chauffeur resumes a turn that failed on a retryable error, `failed_at`
/// being when the turn ended (RFC 3339).
fn retry_prompt(error: &str, failed_at: &str) -> String {
    let ago = chrono::DateTime::parse_from_rfc3339(failed_at)
        .ok()
        .map(|at| chrono::Utc::now().signed_duration_since(at))
        .filter(|elapsed| elapsed.num_minutes() > 0)
        .map(|elapsed| format!(" {} minutes ago", elapsed.num_minutes()))
        .unwrap_or_default();
    format!(
        "Your last turn failed{ago} on an error that trying again could cure ({error}), and the \
user is back. Before running anything again, check the state your work was left in (a command \
may have run halfway), then carry on with what you were doing."
    )
}

/// A workspace's chats in the order of their tabs: by `tab_position`, those without one after,
/// by creation (as `chats` comes from the store).
fn tab_order(chats: &[ChatInfo]) -> Vec<String> {
    let mut sorted: Vec<&ChatInfo> = chats.iter().collect();
    sorted.sort_by_key(|c| c.tab_position.unwrap_or(u32::MAX));
    sorted.into_iter().map(|c| c.id.clone()).collect()
}

/// `ids` with `id` moved before `before`, or last when `before` is absent or `id` itself.
pub(crate) fn moved_before(mut ids: Vec<String>, id: &str, before: Option<&str>) -> Vec<String> {
    ids.retain(|other| other != id);
    let at = before
        .and_then(|b| ids.iter().position(|other| other == b))
        .unwrap_or(ids.len());
    ids.insert(at, id.to_string());
    ids
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_live_session_reports_what_kept_it_open_until_it_acts_again() {
        let dir = tempfile::tempdir().unwrap();
        let paths = crate::paths::Paths::new(
            dir.path().join("home"),
            dir.path().join("workspaces"),
            dir.path().join("repos"),
        );
        paths.ensure().unwrap();
        std::fs::write(&paths.settings, "linear_enabled = false\n").unwrap();
        let d = crate::Daemon::open(paths).unwrap();
        d.chats.live.lock().unwrap().insert("c1".into());
        assert_eq!(d.chats.live_sessions()[0].2, None);
        d.chats
            .log_kept_open("c1", vec!["a background task".into()]);
        assert_eq!(
            d.chats.live_sessions()[0].2,
            Some(vec!["a background task".to_string()])
        );
        d.chats.touch("c1");
        assert_eq!(d.chats.live_sessions()[0].2, None);
    }

    #[test]
    fn reviews_go_to_claude_or_codex_never_to_vibe() {
        assert_eq!(reviewer(AgentKind::Claude), AgentKind::Codex);
        assert_eq!(reviewer(AgentKind::Codex), AgentKind::Claude);
        assert_eq!(reviewer(AgentKind::Vibe), AgentKind::Claude);
        for agent in AgentKind::ALL {
            assert!(!fallbacks(agent).contains(&AgentKind::Vibe));
            assert!(!fallbacks(agent).contains(&agent));
        }
        assert_eq!(
            fallbacks(AgentKind::Vibe),
            vec![AgentKind::Claude, AgentKind::Codex]
        );
    }

    #[test]
    fn agents_link_pull_requests_on_github_and_merge_requests_on_gitlab() {
        let github = crate::settings::UserSettings::default();
        assert_eq!(
            change_request_links(&github),
            "When mentioning a pull request in a reply, including in tables and summaries, use a clickable Markdown link to its actual URL, such as [#351](https://github.com/owner/repo/pull/351), rather than a bare PR number. Resolve the URL from the correct repository or `gh pr view <number> --repo <owner/repo> --json url`; never guess the repository when it is ambiguous."
        );
        let gitlab = crate::settings::UserSettings {
            forge: chauffeur_protocol::client::Forge::Gitlab,
            gitlab_host: "gitlab.example.com".into(),
            ..Default::default()
        };
        let text = change_request_links(&gitlab);
        assert!(
            text.contains("[!351](https://gitlab.example.com/group/project/-/merge_requests/351)")
        );
        assert!(text.contains("`glab mr view <number> --repo <group/project> -F json`"));
        assert!(!text.contains("gh pr"));
    }
    use chauffeur_protocol::events::ContextCategory;

    #[test]
    fn only_errors_that_trying_again_could_cure_are_retried() {
        for error in [
            "API Error: Can't reach the API server \u{2014} check your internet or DNS (ENOTFOUND)",
            "API Error: 529 Overloaded",
            "API Error: 503 Service Unavailable",
            "connect ECONNREFUSED 160.79.104.10:443",
            "API Error: Connection error.",
            "API Error: unable to verify the first certificate",
            "API Error: Hostname/IP does not match certificate's altnames: Host: api.anthropic.com. is not in the cert's altnames: DNS:nap-slogin.nebula.zyxel.com",
            "API Error: self-signed certificate in certificate chain",
            "stream error: error sending request for url (https://chatgpt.com/backend-api/codex/responses): invalid peer certificate: UnknownIssuer",
            "stream disconnected before completion: error sending request",
            "connect EHOSTUNREACH 160.79.104.10:443",
            "API Error: No response from API (waited 4m, then 10m on the retry). If a proxy or gateway on your network holds responses until they complete, raise API_TIMEOUT_MS or CLAUDE_STREAM_FIRST_BYTE_TIMEOUT_MS to wait longer.",
            "API Error: Unable to connect to API. Check your internet connection",
            "API Error: Request timed out. Check your internet connection and proxy settings",
            "API Error: Connection lost mid-response. The response above may be incomplete.",
            "API Error: Your computer went to sleep mid-response. The response above may be incomplete.",
            "API Error: The response stalled before a response was produced. Try again.",
            "API Error: Part of the response never arrived. The response above may be incomplete.",
            "[Errno 8] nodename nor servname provided, or not known",
            "The model request failed (ReadError).",
        ] {
            assert!(is_retryable(error), "{error}");
        }
        for error in [
            "API Error: 401 invalid x-api-key",
            "Claude reached the maximum budget",
            "Claude reached the maximum number of turns",
            "Credit balance is too low",
            "You've hit your session limit \u{b7} resets 3pm (Europe/Paris)",
            "Failed to authenticate: OAuth session expired and could not be refreshed",
            "No conversation found with session ID: 1e2f",
        ] {
            assert!(!is_retryable(error), "{error}");
        }
    }

    #[test]
    fn the_retry_prompt_says_how_long_ago_the_turn_failed() {
        let two_hours_ago = (chrono::Utc::now() - chrono::Duration::hours(2)).to_rfc3339();
        assert!(retry_prompt("ENOTFOUND", &two_hours_ago).contains("failed 120 minutes ago"));
        assert!(retry_prompt("ENOTFOUND", "not a date").contains("failed on an error"));
    }

    #[test]
    fn tabs_go_by_their_place_then_new_chats_last_by_creation() {
        let chat = |id: &str, tab_position: Option<u32>| -> ChatInfo {
            let mut c: ChatInfo = serde_json::from_value(serde_json::json!({
                "id": id, "workspace_id": "w", "agent": "claude", "model": null, "effort": null,
                "permission_mode": "auto", "title": null, "status": "idle",
                "agent_session_id": null, "created_at": "2026-10-25T00:00:00Z",
            }))
            .expect("a chat");
            c.tab_position = tab_position;
            c
        };
        let chats = [
            chat("a", Some(2)),
            chat("b", None),
            chat("c", Some(0)),
            chat("d", None),
            chat("e", Some(1)),
        ];
        assert_eq!(tab_order(&chats), ["c", "e", "a", "b", "d"]);
    }

    #[test]
    fn a_tab_moves_before_another_or_last() {
        let ids = || ["a", "b", "c", "d"].map(String::from).to_vec();
        assert_eq!(moved_before(ids(), "d", Some("b")), ["a", "d", "b", "c"]);
        assert_eq!(moved_before(ids(), "a", Some("d")), ["b", "c", "a", "d"]);
        assert_eq!(moved_before(ids(), "b", None), ["a", "c", "d", "b"]);
        // Before itself or an unknown tab: last.
        assert_eq!(moved_before(ids(), "b", Some("b")), ["a", "c", "d", "b"]);
        assert_eq!(moved_before(ids(), "b", Some("z")), ["a", "c", "d", "b"]);
    }

    #[test]
    fn a_new_session_keeps_the_rules_allowed_always_in_the_chat() {
        let store = crate::store::Store::open_in_memory().unwrap();
        let bus = crate::events::EventBus::new(store.clone());
        let resolved = |id: &str, rules: Option<Vec<&str>>| ChatEvent::RequestResolved {
            request_id: id.into(),
            outcome: "allowed".into(),
            rules: rules.map(|r| r.into_iter().map(String::from).collect()),
            run_command: None,
            answers: None,
        };
        bus.chat(
            "w",
            "c",
            resolved("r1", Some(vec!["mcp__linear__save_issue"])),
        );
        bus.chat("w", "c", resolved("r2", None));
        bus.chat(
            "w",
            "c",
            resolved("r3", Some(vec!["mcp__linear__save_issue"])),
        );
        bus.chat("w", "c", resolved("r4", Some(vec!["Bash(npm test:*)"])));
        bus.chat("w", "other", resolved("r5", Some(vec!["Write"])));
        assert_eq!(
            always_allowed(&store, "c"),
            vec![
                "mcp__linear__save_issue".to_string(),
                "Bash(npm test:*)".to_string()
            ]
        );
        assert!(always_allowed(&store, "none").is_empty());
    }

    fn reading(compaction: Option<ContextCompaction>) -> ContextUsage {
        ContextUsage {
            model: None,
            used_tokens: 100_000,
            max_tokens: 200_000,
            percent: 50.0,
            over_limit: false,
            categories: vec![ContextCategory {
                name: "Autocompact buffer".into(),
                tokens: 33_000,
                kind: ContextCategoryKind::Buffer,
            }],
            compaction,
            details: None,
        }
    }

    #[test]
    fn a_stored_reading_says_where_claude_code_compacts() {
        // Logged while the chat compacted through Jev: it opens, and Claude Code's buffer tells.
        let mut logged = serde_json::to_value(reading(None)).unwrap();
        logged["compaction"] = serde_json::json!({ "by": "jev", "threshold_percent": 60.0 });
        logged["estimated"] = true.into();
        let logged: ContextUsage = serde_json::from_value(logged).unwrap();
        assert_eq!(logged.compaction, None);
        let now = stored_reading(logged.clone(), AgentKind::Claude).compaction;
        assert_eq!(now.as_ref().map(|c| c.by), Some(CompactionBy::ClaudeCode));
        assert!((now.unwrap().threshold_percent - 83.5).abs() < 1e-9);
        // Codex does not say where it compacts.
        assert_eq!(stored_reading(logged, AgentKind::Codex).compaction, None);
        // A threshold the agent gave stays as it is.
        let auto = Some(ContextCompaction {
            by: CompactionBy::ClaudeCode,
            threshold_percent: 96.7,
        });
        assert_eq!(
            stored_reading(reading(auto.clone()), AgentKind::Claude).compaction,
            auto
        );
    }
}
