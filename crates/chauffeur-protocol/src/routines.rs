//! Routines (story 56, docs/adr/routines.md): a prompt the daemon runs by itself at set times, in
//! a workspace of its own, each run a new chat. A routine is a TOML file (`RoutineSpec`) whose
//! every edit is a version.

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::model::{AgentKind, ChatStatus, PermissionMode};

/// A draft runs only by hand; an active routine also runs on its schedule; a paused one was
/// active and runs only by hand again.
#[derive(Serialize, Deserialize, TS, Clone, Copy, Debug, PartialEq, Eq, Default)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum RoutineState {
    #[default]
    Draft,
    Active,
    Paused,
}

impl RoutineState {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Draft => "draft",
            Self::Active => "active",
            Self::Paused => "paused",
        }
    }
}

#[derive(Serialize, Deserialize, TS, Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
#[serde(rename_all = "lowercase")]
#[ts(export)]
pub enum Weekday {
    Mon,
    Tue,
    Wed,
    Thu,
    Fri,
    Sat,
    Sun,
}

/// When an active routine runs: each of `times` (`"08:00"`, local time) of each of `days`, or of
/// every `every_days`-th day from `from`.
#[derive(Serialize, Deserialize, TS, Clone, Debug, PartialEq, Default)]
#[serde(default, deny_unknown_fields)]
#[ts(export)]
pub struct RoutineSchedule {
    /// An interval in elapsed minutes, instead of days and local times.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub every_minutes: Option<u32>,
    pub days: Vec<Weekday>,
    pub times: Vec<String>,
    /// Every this many days instead of on `days` (1: every day), counted from `from`.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub every_days: Option<u32>,
    /// `"2026-11-10"`: the first day of an `every_days` schedule.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub from: Option<String>,
}

#[derive(Serialize, Deserialize, TS, Clone, Copy, Debug, Default, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum RoutineNotifications {
    #[default]
    EveryRun,
    ChatOpen,
}

impl RoutineNotifications {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::EveryRun => "every_run",
            Self::ChatOpen => "chat_open",
        }
    }
}

/// What a run works with. No model or no effort: the agent's default.
#[derive(Serialize, Deserialize, TS, Clone, Debug, PartialEq)]
#[serde(deny_unknown_fields)]
#[ts(export)]
#[ts(optional_fields)]
pub struct RoutineModel {
    pub agent: AgentKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
}

/// The most models a routine falls back on.
pub const MAX_FALLBACKS: usize = 3;

/// A routine's file, as TOML.
#[derive(Serialize, Deserialize, TS, Clone, Debug, PartialEq)]
#[serde(deny_unknown_fields)]
#[ts(export)]
pub struct RoutineSpec {
    pub name: String,
    pub prompt: String,
    /// The repos of the routine's workspace; one missing from it is added when the file is saved.
    #[serde(default)]
    pub repos: Vec<String>,
    #[serde(default)]
    pub agent: AgentKind,
    /// None: the agent's default model.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub effort: Option<String>,
    /// What to use instead, in this order, when the model is not available: three at most, chosen
    /// by the user (docs/adr/routine-fallback-models.md).
    #[serde(default)]
    pub fallbacks: Vec<RoutineModel>,
    #[serde(default)]
    pub permission_mode: PermissionMode,
    /// The declared sessions a run needs: it goes without one that does not hold, then goes on
    /// once the user has logged in (docs/adr/a-run-says-what-it-did.md).
    #[serde(default)]
    pub sessions: Vec<String>,
    #[serde(default)]
    pub notifications: RoutineNotifications,
    #[serde(default)]
    pub notify_on_failure: bool,
    #[serde(default)]
    pub schedule: RoutineSchedule,
}

#[derive(Serialize, Deserialize, TS, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum RoutineTrigger {
    /// Run now, by the user.
    Manual,
    /// Its schedule, a missed occurrence caught up included.
    Schedule,
}

impl RoutineTrigger {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Manual => "manual",
            Self::Schedule => "schedule",
        }
    }
}

/// How a run went, as its agent says it with `finish_run` (docs/adr/a-run-says-what-it-did.md).
#[derive(Serialize, Deserialize, TS, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum RunOutcome {
    /// All it was asked, nothing to report included.
    Done,
    /// It left a part out.
    Partial,
    /// It could not do its work: the user has something to do.
    Blocked,
}

/// Where a run stands. The daemon alone works it out, once for everyone who shows or tells of a
/// run; the clients only word it (`app/src/lib/automations.ts`).
#[derive(Serialize, Deserialize, TS, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum RoutineRunState {
    /// It asks the user something.
    Waits,
    Works,
    /// Its agent did not start: Chauffeur starts it again by itself, at `again_at`.
    Retries,
    Done,
    Partial,
    Blocked,
    /// It ended without saying how it went.
    Undeclared,
    /// Its last turn ended on an error.
    Failed,
    /// Its conversation was deleted.
    Deleted,
}

/// A login a run goes without, until the user logs in: a session its repos or the user declare
/// (docs/adr/declared-sessions.md).
#[derive(Serialize, Deserialize, TS, Clone, Debug, PartialEq, Eq)]
#[ts(export)]
pub struct RunLogin {
    /// As `session.login` takes it, in the routine's workspace.
    pub name: String,
    /// As the user reads it.
    pub label: String,
}

/// One run: a chat of the routine's workspace.
#[derive(Serialize, Deserialize, TS, Clone, Debug, PartialEq)]
#[ts(export)]
pub struct RoutineRun {
    pub chat_id: String,
    /// The version of the file it ran.
    pub version: u32,
    pub trigger: RoutineTrigger,
    pub started_at: String,
    /// Absent from a daemon of before it was worked out there.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub state: Option<RoutineRunState>,
    /// What came of it, in a sentence: what its agent said, or why it failed or did not start.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub summary: Option<String>,
    /// RFC 3339: when its agent said how it went, or Chauffeur that it is blocked.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub said_at: Option<String>,
    /// RFC 3339: when it is started again, while its state is `retries`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub again_at: Option<String>,
    /// The logins it goes without. Once the user has logged in to them all, it goes on by itself.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[ts(as = "Option<Vec<RunLogin>>", optional)]
    pub logins: Vec<RunLogin>,
    /// The run's chat as it stands; none once the chat was deleted.
    pub status: Option<ChatStatus>,
    /// Its tab was closed (a later run closes the finished ones).
    pub closed: bool,
    /// The agent's last message, when it wrote one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub last_text: Option<String>,
    /// It is not on the routine's first model: the one it used and why, as the user reads it
    /// ("Used GPT-6.3 Astra: Claude's weekly limit is reached").
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub fallback: Option<String>,
    /// Set while the routine's last run waits for the user to send it on.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub stopped: Option<RoutineStop>,
}

/// A run stopped because its model was no longer available, which `routine.run_again` sends on.
#[derive(Serialize, Deserialize, TS, Clone, Debug, PartialEq)]
#[ts(export)]
pub struct RoutineStop {
    /// Why it did not go on by itself, as the user reads it.
    pub why: String,
    /// The model it goes on with.
    pub next: RoutineModel,
}

/// What a run says of the change it proposes: each part short, in the user's language.
#[derive(Serialize, Deserialize, TS, Clone, Debug, PartialEq)]
#[serde(deny_unknown_fields)]
#[ts(export)]
#[ts(optional_fields)]
pub struct ProposedChange {
    /// What was found, in one sentence.
    pub title: String,
    /// How the agent knows: what shows it.
    pub evidence: String,
    /// Why it matters: what it costs or exposes.
    pub impact: String,
    /// What it would change, and how much.
    pub change: String,
    /// What it did not check.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unverified: Option<String>,
    /// What the user is asked: "Is it a real flaw?".
    pub question: String,
    /// The two answers, as the user reads them ("Yes, fix it", "No, false alarm"); the app's own
    /// words without them.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub yes: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub no: Option<String>,
}

/// A change a run proposes, which waits for the user before any pull request
/// (docs/adr/automations-propose.md).
#[derive(Serialize, Deserialize, TS, Clone, Debug, PartialEq)]
#[ts(export)]
pub struct RoutineProposal {
    pub id: String,
    /// The run that proposes it: the user's answer goes to this chat.
    pub chat_id: String,
    /// RFC 3339.
    pub created_at: String,
    pub what: ProposedChange,
}

#[derive(Serialize, Deserialize, TS, Clone, Debug)]
#[ts(export)]
#[ts(optional_fields)]
pub struct RoutineDecideParams {
    pub routine: String,
    /// The proposal answered, by its id: one replaced or answered meanwhile is refused.
    pub proposal: String,
    /// Yes: its agent makes the change and opens the pull request. No: it is not proposed again.
    pub accept: bool,
    /// What the user adds to their answer.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

#[derive(Serialize, Deserialize, TS, Clone, Debug, PartialEq)]
#[ts(export)]
pub struct RoutineInfo {
    pub id: String,
    /// The routine's own workspace, where each run is a new chat.
    pub workspace_id: String,
    /// The chat that drafts and edits the file.
    pub refine_chat: Option<String>,
    /// The chat it was made from, kept as an id once that chat is gone.
    pub source_chat: Option<String>,
    pub state: RoutineState,
    /// The current version of the file, from 1.
    pub version: u32,
    pub spec: RoutineSpec,
    /// The current file, as TOML.
    pub file: String,
    /// RFC 3339: the next occurrence of an active routine's schedule.
    pub next_run_at: Option<String>,
    /// An occurrence is due and waits: for the previous run to end, or for this machine to be awake
    /// and its agent's service to answer.
    pub pending: bool,
    pub last_run: Option<RoutineRun>,
    /// The change its last run proposes, while it waits for the user; the next run waits too.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub proposal: Option<RoutineProposal>,
    /// Why the last scheduled run could not start.
    pub error: Option<String>,
    pub created_at: String,
}

#[derive(Serialize, Deserialize, TS, Clone, Debug, PartialEq)]
#[ts(export)]
pub struct RoutineVersion {
    pub version: u32,
    pub file: String,
    pub created_at: String,
}

/// Names a routine by its id, its name, or its workspace's id or slug.
#[derive(Serialize, Deserialize, TS, Clone, Debug)]
#[ts(export)]
pub struct RoutineParams {
    pub routine: String,
}

#[derive(Serialize, Deserialize, TS, Clone, Debug)]
#[ts(export)]
#[ts(optional_fields)]
pub struct RoutineCreateParams {
    /// The chat the routine is made from.
    pub chat: String,
    /// Its name; by default the chat's title.
    #[serde(default)]
    pub name: Option<String>,
}

/// A routine made by hand, from no chat (docs/adr/routines-by-hand.md).
#[derive(Serialize, Deserialize, TS, Clone, Debug)]
#[ts(export)]
#[ts(optional_fields)]
pub struct RoutineCreateByHandParams {
    pub name: String,
    /// The repos it runs in: `name`, or `owner/name` outside the main organization.
    pub repos: Vec<String>,
    /// What each run does, in the user's words: the first version's prompt, which the refining
    /// chat rewrites.
    pub description: String,
    /// The agent and model of its refining chat and of its runs.
    pub agent: AgentKind,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub effort: Option<String>,
}

#[derive(Serialize, Deserialize, TS, Clone, Debug)]
#[ts(export)]
pub struct RoutineEditParams {
    pub routine: String,
    /// The whole new file, as TOML.
    pub file: String,
}

#[derive(Serialize, Deserialize, TS, Clone, Debug)]
#[ts(export)]
#[ts(optional_fields)]
pub struct RoutineUpdateSettingsParams {
    // Omit to keep the current choice. Missing model or effort inside resets it to the agent default.
    pub run_model: Option<RoutineModel>,
    // Omit to keep the current ones. Empty: none.
    pub fallbacks: Option<Vec<RoutineModel>>,
    pub routine: String,
    pub expected_version: u32,
    pub notifications: RoutineNotifications,
    pub notify_on_failure: bool,
    pub schedule: Option<RoutineSchedule>,
    pub preview: Option<bool>,
}

#[derive(Serialize, Deserialize, TS, Clone, Debug)]
#[ts(export)]
pub struct RoutineRunAgainParams {
    pub routine: String,
    /// The run that stopped, by its chat: refused once another one started or it goes on.
    pub chat: String,
}

#[derive(Serialize, Deserialize, TS, Clone, Debug)]
#[ts(export)]
pub struct RoutineSetActiveParams {
    pub routine: String,
    /// Activate (it runs on its schedule) or pause.
    pub active: bool,
}

#[derive(Serialize, Deserialize, TS, Clone, Debug)]
#[ts(export)]
pub struct RoutinesResult {
    pub routines: Vec<RoutineInfo>,
}

/// Its versions, newest first, and its runs, newest first.
#[derive(Serialize, Deserialize, TS, Clone, Debug)]
#[ts(export)]
pub struct RoutineHistory {
    pub versions: Vec<RoutineVersion>,
    pub runs: Vec<RoutineRun>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub runs_error: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub versions_error: Option<String>,
}

/// Where a suggestion of Find routines stands: shown until the user acts on it; an ignored one is
/// never proposed again.
#[derive(Serialize, Deserialize, TS, Clone, Copy, Debug, PartialEq, Eq, Default)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum RoutineSuggestionState {
    #[default]
    New,
    /// Kept for later, out of the new ones.
    Later,
    Ignored,
    /// Made into a routine (`routine_id`).
    Created,
}

impl RoutineSuggestionState {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::New => "new",
            Self::Later => "later",
            Self::Ignored => "ignored",
            Self::Created => "created",
        }
    }
}

/// One of the user's messages a suggestion comes from.
#[derive(Serialize, Deserialize, TS, Clone, Debug, PartialEq)]
#[ts(export)]
pub struct RoutineSuggestionRequest {
    pub workspace_id: String,
    /// The workspace's name as the sidebar shows it, kept once the workspace is gone.
    pub workspace: String,
    pub chat_id: String,
    /// RFC 3339.
    pub at: String,
    /// The message, cut to a few hundred characters.
    pub text: String,
    /// The time window it names ("des 3 derniers jours", "every morning"), when it names one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub window: Option<String>,
}

/// A routine Find routines proposes, written properly, from the requests it saw.
#[derive(Serialize, Deserialize, TS, Clone, Debug, PartialEq)]
#[ts(export)]
pub struct RoutineSuggestion {
    pub id: String,
    pub state: RoutineSuggestionState,
    /// Why it should be a routine, in a sentence.
    pub why: String,
    /// The routine proposed: its file as `spec`, and as TOML.
    pub spec: RoutineSpec,
    pub file: String,
    /// The requests it comes from, the newest first.
    pub requests: Vec<RoutineSuggestionRequest>,
    /// The routine made from it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub routine_id: Option<String>,
    pub created_at: String,
}

/// An analysis under way.
#[derive(Serialize, Deserialize, TS, Clone, Debug, PartialEq)]
#[ts(export)]
pub struct RoutineFindRun {
    pub started_at: String,
    pub days: u32,
    pub agent: AgentKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub model: Option<String>,
    /// How many of the user's messages it reads.
    pub messages: u32,
}

/// Find routines as it stands: the analysis under way, how the last one ended, and the
/// suggestions waiting for the user (new and later ones).
#[derive(Serialize, Deserialize, TS, Clone, Debug, PartialEq, Default)]
#[ts(export)]
pub struct RoutineFindInfo {
    pub running: Option<RoutineFindRun>,
    /// RFC 3339: when the last analysis ended.
    pub last_ended_at: Option<String>,
    /// Why the last analysis failed.
    pub last_error: Option<String>,
    /// How many suggestions the last analysis made.
    pub last_found: Option<u32>,
    pub suggestions: Vec<RoutineSuggestion>,
}

#[derive(Serialize, Deserialize, TS, Clone, Debug)]
#[ts(export)]
#[ts(optional_fields)]
pub struct RoutineFindParams {
    /// The days back to read the user's messages from.
    pub days: u32,
    /// The agent and model that run the analysis.
    pub agent: AgentKind,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub effort: Option<String>,
}

#[derive(Serialize, Deserialize, TS, Clone, Debug)]
#[ts(export)]
pub struct RoutineSuggestionParams {
    pub suggestion: String,
}

#[derive(Serialize, Deserialize, TS, Clone, Debug)]
#[ts(export)]
pub struct RoutineSuggestionSetParams {
    pub suggestion: String,
    /// `later` or `ignored`.
    pub state: RoutineSuggestionState,
}
