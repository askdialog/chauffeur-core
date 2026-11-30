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
    /// The file as it was read (its folder, its name, its content or its absence), to be given
    /// back with a change: a change is refused once the file is no longer this. None when it
    /// cannot be read.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    /// There is no file yet: adding to it makes it.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    #[ts(as = "Option<bool>", optional)]
    pub missing: bool,
    /// Why the file is neither read nor written (a link, not UTF-8...); its instructions are
    /// then unknown, not absent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub problem: Option<String>,
}

/// Where an instruction is in one file.
#[derive(Serialize, Deserialize, TS, Clone, Debug, PartialEq, Eq)]
#[ts(export)]
pub struct InstructionPlace {
    /// The headings it sits under, outermost first.
    pub headings: Vec<String>,
    /// Which of the file's instructions with these words it is, from 0: a file may hold the
    /// same one twice.
    pub nth: u32,
}

/// One instruction: a paragraph or a list item of one file or both, the same in both when their
/// words are, whatever the spacing, the list mark or the heading above.
#[derive(Serialize, Deserialize, TS, Clone, Debug, PartialEq, Eq)]
#[ts(export)]
#[ts(optional_fields)]
pub struct Instruction {
    /// Its text as the first file holding it writes it, without its list mark.
    pub text: String,
    /// Where it is in Claude Code's file; none when not there.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub claude: Option<InstructionPlace>,
    /// Where it is in Codex's file.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub codex: Option<InstructionPlace>,
    /// A file holds its words more than once: once a file changes, its copies cannot be told
    /// apart by their places alone.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    #[ts(as = "Option<bool>", optional)]
    pub repeated: bool,
}

#[derive(Serialize, Deserialize, TS, Clone, Debug, PartialEq, Eq)]
#[ts(export)]
pub struct GlobalInstructions {
    pub claude: InstructionFile,
    pub codex: InstructionFile,
    /// Claude's in its order, then what only Codex holds, in Codex's.
    pub instructions: Vec<Instruction>,
}

/// An instruction of one file, as `instructions.get` placed it.
#[derive(Serialize, Deserialize, TS, Clone, Copy, Debug, PartialEq, Eq)]
#[ts(export)]
pub struct InstructionAt {
    pub agent: InstructionAgent,
    pub nth: u32,
}

/// A change to the global instruction files. `text` names an instruction as `instructions.get`
/// gave it, `at` its places in the files the change touches.
#[derive(Serialize, Deserialize, TS, Clone, Debug, PartialEq, Eq)]
#[serde(tag = "kind", rename_all = "snake_case")]
#[ts(export)]
pub enum InstructionChange {
    /// A new instruction, at the end of each file that does not hold it yet, as a list item.
    Add {
        text: String,
        agents: Vec<InstructionAgent>,
    },
    /// An instruction of one file, added to the other under the heading of the same title when
    /// it has one, else at its end.
    Share { text: String, from: InstructionAt },
    /// An instruction's new text, at each of its places `at`.
    Edit {
        text: String,
        new_text: String,
        at: Vec<InstructionAt>,
    },
    Remove {
        text: String,
        at: Vec<InstructionAt>,
    },
}

#[derive(Serialize, Deserialize, TS, Clone, Debug, PartialEq, Eq)]
#[ts(export)]
#[ts(optional_fields)]
pub struct InstructionChangeParams {
    pub change: InstructionChange,
    /// `version` of Claude Code's file as it was shown.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub claude_version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub codex_version: Option<String>,
}
