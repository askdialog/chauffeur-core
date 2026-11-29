//! A workspace's board (docs/adr/workspace-board.md): the steps of work that spans several turns,
//! each with its status and dates, and a free markdown note. The daemon keeps it in the
//! workspace's `.chauffeur/board.json`; agents change it through their tools, the user in the app.
use serde::{Deserialize, Serialize};
use ts_rs::TS;

#[derive(Serialize, Deserialize, TS, Clone, Debug, Default, PartialEq, Eq)]
#[ts(export)]
pub struct Board {
    /// In order.
    pub steps: Vec<BoardStep>,
    pub note: BoardNote,
}

#[derive(Serialize, Deserialize, TS, Clone, Debug, PartialEq, Eq)]
#[ts(export)]
#[ts(optional_fields)]
pub struct BoardStep {
    /// The daemon's, never reused within the board: `s1`, `s2`…
    pub id: String,
    /// One line.
    pub text: String,
    pub status: BoardStepStatus,
    /// RFC 3339, as the daemon recorded each change.
    pub created_at: String,
    /// The first time the step went `in_progress`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub started_at: Option<String>,
    /// When it went `done`; cleared when it leaves `done`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub done_at: Option<String>,
    /// The day it is planned for, `YYYY-MM-DD`, given by the agent or the user.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub planned_on: Option<String>,
}

#[derive(Serialize, Deserialize, TS, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum BoardStepStatus {
    Pending,
    InProgress,
    Done,
    Blocked,
}

#[derive(Serialize, Deserialize, TS, Clone, Debug, Default, PartialEq, Eq)]
#[ts(export)]
pub struct BoardNote {
    /// Markdown.
    pub text: String,
    /// 0 while never written, one more at each `set_note`.
    pub version: u32,
}

#[derive(Serialize, Deserialize, TS, Clone, Debug)]
#[ts(export)]
pub struct BoardUpdateParams {
    pub workspace: String,
    /// Applied in order, all or none.
    pub ops: Vec<BoardOp>,
}

/// One change of a board. A position is the step's index once the change is made: 0 is first.
#[derive(Serialize, Deserialize, TS, Clone, Debug, PartialEq, Eq)]
#[serde(tag = "op", rename_all = "snake_case")]
#[ts(export)]
#[ts(optional_fields)]
pub enum BoardOp {
    /// A new `pending` step, last unless `position` says where.
    Add {
        text: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        position: Option<u32>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        planned_on: Option<String>,
    },
    /// What is given changes; an empty `planned_on` clears the planned day.
    Edit {
        id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        text: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        planned_on: Option<String>,
    },
    SetStatus {
        id: String,
        status: BoardStepStatus,
    },
    Move {
        id: String,
        position: u32,
    },
    Remove {
        id: String,
    },
    /// Replaces the note whole, if `version` is still the note's: refused otherwise, with the
    /// current note, so that a change made meanwhile is not lost.
    SetNote {
        text: String,
        version: u32,
    },
}
