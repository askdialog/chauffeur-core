//! The user's global instructions (docs/adr/memory-in-the-agents-own-files.md): Claude Code's
//! `CLAUDE.md` and Codex's `AGENTS.md`, the agents' own files, read and written by the daemon in
//! Settings › Global instructions. Chauffeur keeps no copy of them.
use serde::{Deserialize, Serialize};
use ts_rs::TS;

/// An agent with a global instruction file.
#[derive(Serialize, Deserialize, TS, Clone, Copy, Debug, PartialEq, Eq, Hash)]
#[serde(rename_all = "lowercase")]
#[ts(export)]
pub enum InstructionAgent {
    Claude,
    Codex,
}

/// One agent's global instruction file, as it was read.
#[derive(Serialize, Deserialize, TS, Clone, Debug, PartialEq, Eq)]
#[ts(export)]
#[ts(optional_fields)]
pub struct InstructionFile {
    pub agent: InstructionAgent,
    /// The file the agent reads, written as the user would type it (`~/` for the home folder).
    pub path: String,
    /// Codex's `AGENTS.md` when an `AGENTS.override.md` with text in it takes its place.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub replaces: Option<String>,
    /// The file as it was read, to be given back with a change: a change is refused once the
    /// file is no longer this. None while there is no file.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    /// Why the file is neither read nor written (a link, not UTF-8...); its instructions are
    /// then unknown, not absent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub problem: Option<String>,
}

/// One instruction: a paragraph or a list item of one file or both, the same in both when their
/// words are, whatever the spacing, the list mark or the heading above.
#[derive(Serialize, Deserialize, TS, Clone, Debug, PartialEq, Eq)]
#[ts(export)]
#[ts(optional_fields)]
pub struct Instruction {
    /// Its text as the first file holding it writes it, without its list mark.
    pub text: String,
    /// The headings it sits under in Claude's file, outermost first; none when not there.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub claude: Option<Vec<String>>,
    /// The same in Codex's file.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub codex: Option<Vec<String>>,
}

#[derive(Serialize, Deserialize, TS, Clone, Debug, PartialEq, Eq)]
#[ts(export)]
pub struct GlobalInstructions {
    pub claude: InstructionFile,
    pub codex: InstructionFile,
    /// Claude's in its order, then what only Codex holds, in Codex's.
    pub instructions: Vec<Instruction>,
}

/// A change to the global instruction files. `text` names an instruction as `instructions.get`
/// gave it; `agents` the files the change touches.
#[derive(Serialize, Deserialize, TS, Clone, Debug, PartialEq, Eq)]
#[serde(tag = "kind", rename_all = "snake_case")]
#[ts(export)]
pub enum InstructionChange {
    /// A new instruction, at the end of each file, as a list item.
    Add {
        text: String,
        agents: Vec<InstructionAgent>,
    },
    /// An instruction only `from`'s file holds, added to the other file under the same heading
    /// when it has one, else at its end.
    Share {
        text: String,
        from: InstructionAgent,
    },
    /// An instruction's new text, in each file holding it among `agents`.
    Edit {
        text: String,
        new_text: String,
        agents: Vec<InstructionAgent>,
    },
    Remove {
        text: String,
        agents: Vec<InstructionAgent>,
    },
}

#[derive(Serialize, Deserialize, TS, Clone, Debug, PartialEq, Eq)]
#[ts(export)]
#[ts(optional_fields)]
pub struct InstructionChangeParams {
    pub change: InstructionChange,
    /// `version` of Claude's file as it was shown; none when it had no file.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub claude_version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub codex_version: Option<String>,
}
