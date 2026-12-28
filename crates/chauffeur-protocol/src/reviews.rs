//! Review insights and explicit, dated user follow-up; source conversations remain authoritative.
use serde::{Deserialize, Serialize};
use ts_rs::TS;

#[derive(Serialize, Deserialize, TS, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum ReviewCadence {
    Daily,
    Weekly,
}

#[derive(Serialize, Deserialize, TS, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum ReviewReportStatus {
    Complete,
    Incomplete,
    Failed,
    Unavailable,
}

#[derive(Serialize, Deserialize, TS, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum ReviewTrend {
    Recurring,
    Improving,
    Unclear,
}

#[derive(Serialize, Deserialize, TS, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum ReviewRecommendationStatus {
    Proposed,
    Decided,
    Tried,
    ObservedEffect,
    EffectUnknown,
}

#[derive(Serialize, Deserialize, TS, Clone, Debug)]
#[ts(export)]
pub struct ReviewReport {
    pub id: String,
    pub kind: ReviewCadence,
    pub date: String,
    pub workspace_id: Option<String>,
    pub chat_id: Option<String>,
    pub title: String,
    pub status: ReviewReportStatus,
    pub archived: bool,
    pub shortened: bool,
    pub summary: Option<String>,
}

#[derive(Serialize, Deserialize, TS, Clone, Debug)]
#[ts(export)]
pub struct ReviewEvidence {
    pub id: String,
    pub workspace_id: String,
    pub chat_id: String,
    pub workspace: String,
    pub branch: String,
    pub at: String,
    pub quote: String,
    #[ts(type = "number")]
    pub source_seq: i64,
    pub from_review: bool,
    pub role: String,
    #[serde(default)]
    pub human: bool,
}

#[derive(Serialize, Deserialize, TS, Clone, Debug)]
#[ts(export)]
pub struct ReviewPattern {
    pub id: String,
    pub title: String,
    pub summary: String,
    pub trend: ReviewTrend,
    pub confidence: String,
    pub observations: Vec<ReviewEvidence>,
    pub counterexamples: Vec<ReviewEvidence>,
    pub gaps: Vec<String>,
    pub report_ids: Vec<String>,
}

#[derive(Serialize, Deserialize, TS, Clone, Debug)]
#[ts(export)]
pub struct ReviewExperiment {
    pub id: String,
    pub title: String,
    pub origin_report_id: String,
    pub origin_date: String,
    pub pattern_id: Option<String>,
    pub experiment: String,
    pub expected_benefit: String,
    pub success_measure: String,
    pub effort: Option<String>,
    pub next_check: Option<String>,
    pub status: ReviewRecommendationStatus,
    pub evidence: Vec<ReviewEvidence>,
}

#[derive(Serialize, Deserialize, TS, Clone, Debug)]
#[ts(export)]
pub struct ReviewFollowUp {
    pub id: String,
    pub experiment_id: String,
    pub status: Option<ReviewRecommendationStatus>,
    pub note: String,
    pub source: Option<ReviewEvidence>,
    pub recorded_at: String,
}

#[derive(Serialize, Deserialize, TS, Clone, Debug)]
#[ts(export)]
pub struct ReviewSourceCoverage {
    pub date: String,
    pub available: u32,
    pub included: u32,
    pub complete: bool,
}

#[derive(Serialize, Deserialize, TS, Clone, Debug)]
#[ts(export)]
pub struct ReviewProjection {
    #[serde(default)]
    pub source_coverage: Vec<ReviewSourceCoverage>,
    pub generated_at: String,
    #[ts(type = "number")]
    pub source_seq: i64,
    pub overview: String,
    pub patterns: Vec<ReviewPattern>,
    pub experiments: Vec<ReviewExperiment>,
    pub gaps: Vec<String>,
    pub report_ids: Vec<String>,
}

#[derive(Serialize, Deserialize, TS, Clone, Debug)]
#[ts(export)]
pub struct ReviewsInfo {
    pub auto_refresh_enabled: bool,
    #[ts(type = "number")]
    pub source_seq: i64,
    pub projection: Option<ReviewProjection>,
    pub reports: Vec<ReviewReport>,
    pub followups: Vec<ReviewFollowUp>,
    pub running: bool,
    pub stale: bool,
    pub last_error: Option<String>,
    pub coverage_start: String,
    pub coverage_end: String,
    pub next_weekly: Option<String>,
    /// The subjects of the latest weekly review and every decided one, heaviest first.
    #[serde(default)]
    pub subjects: Vec<ReviewSubject>,
    /// What changed at the latest weekly review, compared with the one before.
    #[serde(default)]
    pub moved: Vec<ReviewMove>,
    /// The Sunday of the latest weekly count of the measures.
    #[serde(default)]
    pub counted_week: Option<String>,
    /// The review that is due could not start, and is tried no more until the next one is due or
    /// the user asks (`reviews.start`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub not_started: Option<ReviewNotStarted>,
}

/// Why a daily or weekly review could not start.
#[derive(Serialize, Deserialize, TS, Clone, Debug, PartialEq)]
#[ts(export)]
pub struct ReviewNotStarted {
    pub error: String,
    /// RFC 3339: its last try.
    pub at: String,
}

#[derive(Serialize, Deserialize, TS, Clone, Debug)]
#[ts(export)]
pub struct ReviewFollowUpParams {
    pub experiment_id: String,
    pub status: Option<ReviewRecommendationStatus>,
    pub note: String,
    #[ts(type = "number | null")]
    pub source_seq: Option<i64>,
    /// Retrying the same user action saves it once.
    pub idempotency_key: String,
}

/// What a subject's fix changes, which also says how it is decided (docs/adr/reviews-subjects-and-decisions.md).
#[derive(Serialize, Deserialize, TS, Clone, Debug, PartialEq)]
#[serde(tag = "kind", rename_all = "snake_case")]
#[ts(export)]
pub enum ReviewFix {
    /// A line for the user's own instruction files (`~/.claude/CLAUDE.md`, `~/.codex/AGENTS.md`).
    Instruction {
        line: String,
        agents: Vec<crate::model::AgentKind>,
    },
    /// A right granted to one agent: an allow rule in its settings.
    Permission {
        rule: String,
        agent: crate::model::AgentKind,
    },
    /// A change to repos, prepared by an agent in a workspace of its own.
    Code { repos: Vec<String>, brief: String },
    /// A change in a system Chauffeur does not write; the user makes it and says so.
    External { system: String, steps: Vec<String> },
}

#[derive(Serialize, Deserialize, TS, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum ReviewSubjectKind {
    Instruction,
    Permission,
    Code,
    External,
}

impl ReviewFix {
    pub fn kind(&self) -> ReviewSubjectKind {
        match self {
            Self::Instruction { .. } => ReviewSubjectKind::Instruction,
            Self::Permission { .. } => ReviewSubjectKind::Permission,
            Self::Code { .. } => ReviewSubjectKind::Code,
            Self::External { .. } => ReviewSubjectKind::External,
        }
    }
}

/// How a measure is counted. Only what the daemon can count again from its event log is
/// counted; anything else is kept as the model described it and shown as unknown.
#[derive(Serialize, Deserialize, TS, Clone, Debug, PartialEq)]
#[serde(tag = "kind", rename_all = "snake_case")]
#[ts(export)]
pub enum ReviewCounting {
    /// The user's own messages (not an agent's, not pasted text) containing one of the phrases,
    /// case-insensitively and as whole words; with `whole_message`, made of nothing else.
    UserMessages {
        phrases: Vec<String>,
        whole_message: bool,
    },
    /// The daemon cannot count it: no value, never zero.
    Unknown { description: String },
}

/// One week of a measure: from the Sunday 18:00 before `week_end` to `week_end`'s 18:00, local time,
/// the span between two weekly reviews.
#[derive(Serialize, Deserialize, TS, Clone, Debug, PartialEq)]
#[ts(export)]
pub struct ReviewMeasureWeek {
    pub week_end: String,
    pub count: u32,
}

#[derive(Serialize, Deserialize, TS, Clone, Debug, PartialEq)]
#[ts(export)]
pub struct ReviewMeasure {
    /// What is counted, as the user reads it ("“traduis” you typed").
    pub label: String,
    pub counting: ReviewCounting,
    /// Oldest first; only weeks the event log covers whole. Empty for an unknown measure.
    pub weeks: Vec<ReviewMeasureWeek>,
    pub counted_at: Option<String>,
}

/// What a subject is sorted by: `value` = `occurrences` × `minutes_each`, minutes of the user's
/// time a week.
#[derive(Serialize, Deserialize, TS, Clone, Debug, PartialEq)]
#[ts(export)]
pub struct ReviewWeight {
    pub value: u32,
    /// The measure's last counted week when the daemon can count it; otherwise the number of
    /// distinct chat-days among the subject's evidence, a lower bound.
    pub occurrences: u32,
    pub counted: bool,
    /// The model's estimate of what one occurrence costs the user, 1–240 minutes; not checked.
    pub minutes_each: u32,
    pub cost_reason: String,
}

#[derive(Serialize, Deserialize, TS, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum ReviewSubjectState {
    Open,
    Applied,
    Declined,
    Later,
    /// An external fix the user said they made.
    Done,
    /// Applied, then withdrawn by the daemon after two weeks without effect.
    Withdrawn,
}

#[derive(Serialize, Deserialize, TS, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum ReviewDecisionAction {
    Apply,
    Decline,
    Later,
    /// For an external subject only: the user made the change themselves.
    Done,
}

#[derive(Serialize, Deserialize, TS, Clone, Debug, PartialEq)]
#[ts(export)]
pub struct ReviewDecision {
    /// The idempotency key of the request that recorded it.
    pub id: String,
    pub subject_ids: Vec<String>,
    pub action: ReviewDecisionAction,
    /// The user's line; for a decline, its reason.
    pub note: Option<String>,
    pub recorded_at: String,
    pub undone_at: Option<String>,
    /// What applying it wrote in the user's own files: what its undo, or a withdrawal, takes
    /// back, and nothing else. None for a decision that wrote nothing.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[ts(as = "Option<Vec<ReviewWrite>>", optional)]
    pub writes: Vec<ReviewWrite>,
}

/// A personal instruction or an allow rule that applying a subject wrote in one file.
#[derive(Serialize, Deserialize, TS, Clone, Debug, PartialEq)]
#[ts(export)]
pub struct ReviewWrite {
    pub subject_id: String,
    pub kind: ReviewSubjectKind,
    pub agent: crate::model::AgentKind,
    /// The file, as the user would type it (`~/` for the home folder).
    pub path: String,
    /// Its folder's identity when written: a folder linked to another profile since is another
    /// file, left as it is.
    pub place: String,
    /// The instruction or the rule.
    pub text: String,
    /// The bytes inserted in the file, exactly (its list mark or separator, line breaks around
    /// it): what is taken back, only while all of them are still there unchanged.
    pub inserted: String,
    /// Chauffeur's text is in the file, as far as it knows: set once the file is written, cleared
    /// once it is taken back. A write never confirmed (the daemon stopped between recording and
    /// writing it) is never taken back: what the file holds may be the user's.
    #[serde(default)]
    pub confirmed: bool,
    /// When an undo or a withdrawal took it back.
    pub taken_back_at: Option<String>,
    /// Why it was left in the file when taken back: the user changed or removed it since, or the
    /// agent reads another file now.
    pub left: Option<String>,
}

/// Why the daemon withdrew an applied fix: the weeks before and after it, as counted.
#[derive(Serialize, Deserialize, TS, Clone, Debug, PartialEq)]
#[ts(export)]
pub struct ReviewWithdrawal {
    pub at: String,
    pub before: Vec<ReviewMeasureWeek>,
    pub after: Vec<ReviewMeasureWeek>,
}

#[derive(Serialize, Deserialize, TS, Clone, Debug)]
#[ts(export)]
pub struct ReviewSubject {
    /// Stable across weeks.
    pub id: String,
    pub title: String,
    pub summary: String,
    pub fix: ReviewFix,
    /// Source events the daemon supplied, at most one per chat and local day.
    pub evidence: Vec<ReviewEvidence>,
    pub weight: ReviewWeight,
    pub measure: ReviewMeasure,
    pub state: ReviewSubjectState,
    /// Declined, then worse: shown again as open, its decline kept in `decisions`.
    pub worse_since_declined: bool,
    /// The decisions naming it, oldest first, undone ones included.
    pub decisions: Vec<ReviewDecision>,
    pub withdrawal: Option<ReviewWithdrawal>,
    pub first_proposed: String,
    pub last_proposed: String,
    /// A code subject's fix, once a review started preparing it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub code_fix: Option<ReviewCodeFix>,
}

/// Where the preparation of a code subject's fix stands.
#[derive(Serialize, Deserialize, TS, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum ReviewCodeFixState {
    /// Its workspace is being made, or its agent works.
    Preparing,
    /// Its agent opened its draft pull request(s): the user applies, declines or postpones it.
    DraftReady,
    /// Its agent ended without a pull request, or its workspace is gone; `reason` says why. The
    /// user carries on with the agent in its workspace.
    Failed,
    /// Its agent could not start (signed out, its plan's limit reached…); `reason` says why. The
    /// next weekly review, or `reviews.prepare_fix`, starts it.
    NotStarted,
}

/// A pull request a code fix's agent opened, found on its workspace's branch.
#[derive(Serialize, Deserialize, TS, Clone, Debug, PartialEq)]
#[ts(export)]
pub struct ReviewFixPullRequest {
    pub repo: String,
    #[ts(type = "number")]
    pub number: u64,
    pub url: String,
    pub draft: bool,
    /// When Apply marked it ready for review, as far as Chauffeur saw it done.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub ready_at: Option<String>,
    /// When it was seen closed (by Decline, or by someone), while it is.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub closed_at: Option<String>,
    /// When it was seen merged (by the user: never by Chauffeur).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub merged_at: Option<String>,
}

/// The fix of a code subject, prepared by an agent the weekly review starts in a workspace of its
/// own, and what it cost as far as the daemon knows it.
#[derive(Serialize, Deserialize, TS, Clone, Debug, PartialEq)]
#[ts(export)]
pub struct ReviewCodeFix {
    pub state: ReviewCodeFixState,
    /// Why it failed or could not start.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub workspace_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub chat_id: Option<String>,
    pub agent: crate::model::AgentKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub model: Option<String>,
    /// When its agent got the brief.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub started_at: Option<String>,
    /// When its draft was found, or it failed: with `started_at`, how long it took.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub finished_at: Option<String>,
    /// The agent session's cost so far, as its last turn reported it (Claude Code's API-equivalent
    /// figure, not the plan's bill); none when the agent reports none.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub cost_usd: Option<f64>,
    #[serde(default)]
    pub pull_requests: Vec<ReviewFixPullRequest>,
    /// The decline whose steps ran (its agent stopped, its pull requests closed, its workspace
    /// archived), as far as they could: a decline without it is carried out at the next start.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub closed_by: Option<String>,
    /// What Decline or Apply could not do (a pull request left open, a workspace not archived),
    /// newest last: the decision stands.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[ts(as = "Option<Vec<String>>", optional)]
    pub left: Vec<String>,
}

/// Starts the fix of a code subject the weekly review could not start, or has not prepared yet.
#[derive(Serialize, Deserialize, TS, Clone, Debug)]
#[ts(export)]
pub struct ReviewPrepareFixParams {
    pub subject_id: String,
}

#[derive(Serialize, Deserialize, TS, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum ReviewMoveKind {
    New,
    Up,
    Down,
    Withdrawn,
    Returned,
}

/// A change since the previous weekly review.
#[derive(Serialize, Deserialize, TS, Clone, Debug, PartialEq)]
#[ts(export)]
pub struct ReviewMove {
    pub subject_id: String,
    pub kind: ReviewMoveKind,
    pub from: Option<u32>,
    pub to: Option<u32>,
}

#[derive(Serialize, Deserialize, TS, Clone, Debug)]
#[ts(export)]
pub struct ReviewDecideParams {
    pub subject_ids: Vec<String>,
    pub action: ReviewDecisionAction,
    pub note: Option<String>,
    /// Retrying the same user action records it once.
    pub idempotency_key: String,
    // The proposal shown to the user for a single decision.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub fix: Option<ReviewFix>,
}

#[derive(Serialize, Deserialize, TS, Clone, Debug)]
#[ts(export)]
pub struct ReviewUndoParams {
    pub decision_id: String,
}
