//! The first launch (docs/adr/first-launch-in-three-steps.md): where someone new to Chauffeur is in
//! its three steps, the code already on their computer, and what they choose to work on.

use serde::{Deserialize, Serialize};
use ts_rs::TS;

#[derive(Serialize, Deserialize, TS, Clone, Copy, Debug, Default, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum FirstRunStep {
    /// The agent that works for them.
    #[default]
    Agent,
    /// The code it works on.
    Code,
    /// What to start with.
    Start,
}

#[derive(Serialize, Deserialize, TS, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum FirstRunPhase {
    /// The steps take the window.
    Steps,
    /// Put off: the sidebar offers to finish them.
    Later,
    /// A first workspace is there: the steps are over, "Getting started" still shows.
    Tips,
    /// Nothing of it shows: all done, or this Chauffeur was in use before.
    Over,
}

#[derive(Serialize, Deserialize, TS, Clone, Debug, PartialEq, Eq)]
#[ts(export)]
pub struct FirstRunState {
    pub phase: FirstRunPhase,
    /// The step reached.
    pub step: FirstRunStep,
    /// A phone was paired with this computer.
    pub phone_paired: bool,
}

/// What changes; what is left out stays.
#[derive(Serialize, Deserialize, TS, Clone, Debug, Default)]
#[ts(export)]
#[ts(optional_fields)]
pub struct FirstRunSetParams {
    #[serde(default)]
    pub step: Option<FirstRunStep>,
    /// Puts the steps off, or takes them up again.
    #[serde(default)]
    pub later: Option<bool>,
    /// "Getting started" was closed, for good.
    #[serde(default)]
    #[ts(as = "Option<bool>", optional)]
    pub tips_closed: bool,
}

/// A clone on this computer.
#[derive(Serialize, Deserialize, TS, Clone, Debug, PartialEq, Eq)]
#[ts(export)]
pub struct CodeFolder {
    pub path: String,
    /// The repo's name on the forge, else the folder's.
    pub name: String,
    /// `owner/name` on the installation's forge; none for a folder with no remote there.
    pub repo: Option<String>,
    /// When it was last worked in, RFC 3339: a commit, a checkout or a Claude Code conversation.
    pub worked_at: Option<String>,
}

#[derive(Serialize, Deserialize, TS, Clone, Debug, Default, PartialEq, Eq)]
#[ts(export)]
pub struct FirstRunFound {
    /// The last worked in first.
    pub folders: Vec<CodeFolder>,
    /// The conversations of Claude Code alone that `claudecode.import` would look at.
    pub conversations: u32,
}

#[derive(Serialize, Deserialize, TS, Clone, Debug, Default)]
#[ts(export)]
#[ts(optional_fields)]
pub struct FirstRunFolderParams {
    /// None asks for it with the system's own window.
    #[serde(default)]
    pub path: Option<String>,
}

#[derive(Serialize, Deserialize, TS, Clone, Debug)]
#[ts(export)]
pub struct FirstRunFolderResult {
    /// None when the user closed the window.
    pub folder: Option<CodeFolder>,
}

/// A repo to work on: on the forge, on this computer, or both.
#[derive(Serialize, Deserialize, TS, Clone, Debug, Default)]
#[ts(export)]
#[ts(optional_fields)]
pub struct ChosenRepo {
    /// `owner/name`.
    #[serde(default)]
    pub repo: Option<String>,
    /// The clone its worktrees are made from; none has Chauffeur clone the repo on first use.
    #[serde(default)]
    pub path: Option<String>,
}

#[derive(Serialize, Deserialize, TS, Clone, Debug)]
#[ts(export)]
pub struct FirstRunReposParams {
    pub repos: Vec<ChosenRepo>,
}
