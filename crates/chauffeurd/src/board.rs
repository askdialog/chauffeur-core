//! A workspace's board (docs/adr/workspace-board.md): the steps of work that spans several turns
//! and a markdown note, kept in the workspace's `.chauffeur/board.json`, which only the daemon
//! writes. Being in the notes folder, it is kept on archive and carried by transfers.

use std::collections::BTreeMap;
use std::io::Write;
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::SystemTime;

use anyhow::Context;

use chauffeur_protocol::board::{
    Board, BoardNote, BoardOp, BoardStep, BoardStepStatus, BoardUpdateParams,
};
use chauffeur_protocol::events::WorkspaceEvent;
use chauffeur_protocol::model::{ChatKind, ChatProgress, WorkspaceState};
use serde::{Deserialize, Serialize};

use crate::store::{WorkspaceRow, now};
use crate::user_changes::{self, About};
use crate::{Daemon, Error, Result};

const FILE: &str = "board.json";
const MAX_STEPS: usize = 200;
const MAX_STEP_CHARS: usize = 500;
const MAX_NOTE_BYTES: usize = 100 * 1024;
/// Past this, the file is no board the daemon wrote: the limits above keep one under 1.2 MB, a
/// note's control characters taking six bytes each once written.
const MAX_FILE_BYTES: u64 = 2 * 1024 * 1024;

/// One writer of a board at a time: two chats, or a chat and the user, may change it at once;
/// and no board written while an archive moves a notes folder (`moving_notes`).
static WRITING: Mutex<()> = Mutex::new(());

/// Held while a workspace's notes folder moves to the archive: a board update reads the
/// workspace's state under it, so that it either lands before the move, and moves with the notes,
/// or sees the workspace archiving and is refused.
pub(crate) fn moving_notes() -> std::sync::MutexGuard<'static, ()> {
    WRITING.lock().unwrap()
}

/// Held while a chat closes: a user's change either reads it closed, or is told to it before, and
/// then forgotten with what else it was not told (`user_changes::forget`).
pub(crate) fn closing_chat() -> std::sync::MutexGuard<'static, ()> {
    WRITING.lock().unwrap()
}

/// Each board file's progress as last read, with what its metadata was then: a workspace list
/// reads a file again only once it changed. The daemon's writes replace the file, so each gives it
/// a new inode.
static PROGRESS: Mutex<BTreeMap<PathBuf, (Stamp, Option<ChatProgress>)>> =
    Mutex::new(BTreeMap::new());

#[derive(Clone, Copy, PartialEq)]
struct Stamp {
    modified: Option<SystemTime>,
    len: u64,
    inode: u64,
}

/// Who changes a board: the user's changes are told to the workspace's chats, an agent's are not
/// (agents read the board).
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Writer {
    User,
    Agent,
}

/// The file: the board, and the last id given, so that a removed step's id is never given again.
#[derive(Serialize, Deserialize, Default)]
struct Stored {
    last_id: u64,
    #[serde(flatten)]
    board: Board,
}

/// The board of a workspace whose folder is `workspace_path`, while it lives.
pub(crate) fn file(workspace_path: &str) -> PathBuf {
    Path::new(workspace_path)
        .join(crate::paths::NOTES_DIR)
        .join(FILE)
}

pub fn get(daemon: &Daemon, workspace: &str) -> Result<Board> {
    let row = daemon.workspaces.row(workspace)?;
    // A moved workspace's call reaches here only when its machine could not be reached: the
    // copy here is the one it left, not its board. While a transfer only stops it, it is.
    if let Some(machine) = crate::cloud_transfer_driver::moved_to(daemon, &row.id) {
        return Err(Error::Conflict(format!(
            "{} moved to another machine ({machine}): its board is there, read it once that machine answers",
            row.slug
        )));
    }
    let file = daemon.workspaces.notes_dir(&row).join(FILE);
    Ok(read(&file)?.board)
}

/// What the sidebar shows of a workspace's board: its `done` steps of all. None without steps, and
/// for a file that cannot be read, which `board.get` names.
pub(crate) fn progress(daemon: &Daemon, row: &WorkspaceRow) -> Option<ChatProgress> {
    progress_of(&daemon.workspaces.notes_dir(row).join(FILE))
}

fn progress_of(file: &Path) -> Option<ChatProgress> {
    let stamp = match std::fs::symlink_metadata(file) {
        Ok(metadata) => Stamp {
            modified: metadata.modified().ok(),
            len: metadata.len(),
            inode: metadata.ino(),
        },
        Err(_) => {
            PROGRESS.lock().unwrap().remove(file);
            return None;
        }
    };
    if let Some((seen, progress)) = PROGRESS.lock().unwrap().get(file)
        && *seen == stamp
    {
        return *progress;
    }
    let progress = match read(file) {
        Ok(stored) => crate::plan_progress::counted(
            stored
                .board
                .steps
                .iter()
                .map(|step| step.status == BoardStepStatus::Done),
        ),
        Err(error) => {
            tracing::warn!(%error, file = %file.display(), "could not read a board's progress");
            None
        }
    };
    PROGRESS
        .lock()
        .unwrap()
        .insert(file.to_path_buf(), (stamp, progress));
    progress
}

/// Applies every operation, or none, writes the board and tells the workspace's subscribers, and
/// the user's changes to its chats.
pub fn update(daemon: &Daemon, params: &BoardUpdateParams, writer: Writer) -> Result<Board> {
    let writing = WRITING.lock().unwrap();
    let row = daemon.workspaces.row(&params.workspace)?;
    // Its notes are being moved (creation of a restore, archive) or are in the archive.
    match row.state {
        WorkspaceState::Ready => {}
        WorkspaceState::Creating => {
            return Err(Error::Conflict(format!(
                "{} is not ready yet: change its board once it is",
                row.slug
            )));
        }
        WorkspaceState::Archiving | WorkspaceState::Archived | WorkspaceState::CleanupFailed => {
            return Err(Error::Conflict(format!(
                "{0} is archived, its board kept as it was: `chauffeur restore {0}` to change it",
                row.slug
            )));
        }
    }
    // A workspace that moved, or is moving, to another machine has its board there.
    let admission = daemon.execution.admit(&row.id)?;
    let notes = daemon.workspaces.notes_dir(&row);
    let mut stored = read(&notes.join(FILE))?;
    if params.ops.is_empty() {
        return Ok(stored.board);
    }
    let on_disk = stored.board.note.clone();
    let at = now();
    let mut changes = Vec::new();
    for (n, op) in params.ops.iter().enumerate() {
        changes.extend(
            apply(&mut stored, op, &at)
                .map_err(|error| in_operation(n + 1, op, error, &on_disk))?,
        );
    }
    let text = serde_json::to_string_pretty(&stored).expect("a board serializes");
    write(&notes, &text)
        .with_context(|| format!("could not write {}", notes.join(FILE).display()))?;
    daemon.events.workspace(
        &row.id,
        WorkspaceEvent::BoardUpdated {
            board: stored.board.clone(),
        },
    );
    // While the board's writers wait, so that each chat is told the changes in the order made.
    if writer == Writer::User {
        tell_chats(daemon, &row.id, &changes);
    }
    // The sidebar's count (`WorkspaceInfo.board_progress`), once the board's writers are free: each
    // publish reads the file as it then is.
    drop((admission, writing));
    daemon.workspaces.publish(&row.id);
    Ok(stored.board)
}

/// Whether a chat of this kind keeps its workspace's board: a design chat does not.
pub(crate) fn kept_by(kind: ChatKind) -> bool {
    kind != ChatKind::Design
}

/// Each open chat of the workspace that keeps the board reads `changes` after its next message.
fn tell_chats(daemon: &Daemon, workspace_id: &str, changes: &[String]) {
    let chats = match daemon.store.chats_of(workspace_id) {
        Ok(chats) => chats,
        Err(error) => {
            tracing::warn!(%error, workspace = workspace_id, "could not tell the chats of a change to the board");
            return;
        }
    };
    for chat in chats {
        if kept_by(chat.kind) && !chat.closed {
            user_changes::tell(&chat.id, About::Board, changes);
        }
    }
}

fn read(file: &Path) -> Result<Stored> {
    let metadata = match std::fs::symlink_metadata(file) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Stored::default()),
        Err(error) => return Err(unreadable(file, error)),
    };
    if !metadata.is_file() {
        return Err(unreadable(file, "not a plain file"));
    }
    if metadata.len() > MAX_FILE_BYTES {
        return Err(unreadable(
            file,
            format!("larger than {} MB", MAX_FILE_BYTES / 1024 / 1024),
        ));
    }
    let text = std::fs::read_to_string(file).map_err(|error| unreadable(file, error))?;
    serde_json::from_str(&text).map_err(|error| unreadable(file, error))
}

fn unreadable(file: &Path, why: impl std::fmt::Display) -> Error {
    Error::Internal(anyhow::anyhow!(
        "{} is not a board Chauffeur can read ({why}): fix or remove it",
        file.display()
    ))
}

/// Through a temporary file of a name nobody can plant ahead, flushed, then renamed over the board.
fn write(notes: &Path, text: &str) -> anyhow::Result<()> {
    std::fs::create_dir_all(notes)?;
    let mut tmp = tempfile::Builder::new()
        .prefix(".board.")
        .suffix(".tmp")
        .tempfile_in(notes)?;
    tmp.write_all(text.as_bytes())?;
    tmp.as_file().sync_all()?;
    tmp.persist(notes.join(FILE)).map_err(|error| error.error)?;
    Ok(())
}

/// Applies `op`; returns what it changed, as the workspace's chats are told it, the step named by
/// its text before the change.
fn apply(stored: &mut Stored, op: &BoardOp, at: &str) -> Result<Vec<String>> {
    let steps = &mut stored.board.steps;
    match op {
        BoardOp::Add {
            text,
            position,
            planned_on,
        } => {
            if steps.len() >= MAX_STEPS {
                return Err(Error::BadRequest(format!(
                    "a board holds at most {MAX_STEPS} steps"
                )));
            }
            let text = step_text(text)?;
            let planned_on = planned_on
                .as_deref()
                .map(planned_day)
                .transpose()?
                .flatten();
            let index = match position {
                Some(position) => within(*position, steps.len() + 1)?,
                None => steps.len(),
            };
            let added = match &planned_on {
                Some(day) => format!("added '{text}' (position {index}, planned for {day})"),
                None => format!("added '{text}' (position {index})"),
            };
            stored.last_id += 1;
            steps.insert(
                index,
                BoardStep {
                    id: format!("s{}", stored.last_id),
                    text,
                    status: BoardStepStatus::Pending,
                    created_at: at.to_string(),
                    started_at: None,
                    done_at: None,
                    planned_on,
                },
            );
            Ok(vec![added])
        }
        BoardOp::Edit {
            id,
            text,
            planned_on,
        } => {
            let index = index_of(steps, id)?;
            let step = &mut steps[index];
            let was = step.text.clone();
            let mut changes = Vec::new();
            if let Some(text) = text {
                let text = step_text(text)?;
                if text != step.text {
                    changes.push(format!("changed '{was}' to '{text}'"));
                    step.text = text;
                }
            }
            if let Some(day) = planned_on {
                let day = planned_day(day)?;
                if day != step.planned_on {
                    changes.push(match &day {
                        Some(day) => format!("planned '{was}' for {day}"),
                        None => format!("cleared the planned day of '{was}'"),
                    });
                    step.planned_on = day;
                }
            }
            Ok(changes)
        }
        BoardOp::SetStatus { id, status } => {
            let index = index_of(steps, id)?;
            let step = &mut steps[index];
            let changes = if step.status == *status {
                Vec::new()
            } else {
                vec![format!("marked '{}' {}", step.text, status_words(*status))]
            };
            step.status = *status;
            if *status == BoardStepStatus::InProgress && step.started_at.is_none() {
                step.started_at = Some(at.to_string());
            }
            step.done_at = match status {
                BoardStepStatus::Done => step.done_at.take().or_else(|| Some(at.to_string())),
                _ => None,
            };
            Ok(changes)
        }
        BoardOp::Move { id, position } => {
            let from = index_of(steps, id)?;
            let to = within(*position, steps.len())?;
            let step = steps.remove(from);
            let changes = if from == to {
                Vec::new()
            } else {
                vec![format!("moved '{}' to position {to}", step.text)]
            };
            steps.insert(to, step);
            Ok(changes)
        }
        BoardOp::Remove { id } => {
            let index = index_of(steps, id)?;
            let step = steps.remove(index);
            Ok(vec![format!("removed '{}'", step.text)])
        }
        BoardOp::SetNote { text, version } => {
            let note = &mut stored.board.note;
            if *version != note.version {
                // The note on disk is told to the caller (`in_operation`).
                return Err(Error::ConflictWith(
                    format!("the note is no longer at version {version}: read the board again"),
                    serde_json::Value::Null,
                ));
            }
            if text.len() > MAX_NOTE_BYTES {
                return Err(Error::BadRequest(format!(
                    "a note holds at most {} KB",
                    MAX_NOTE_BYTES / 1024
                )));
            }
            let changes = if *text == note.text {
                Vec::new()
            } else {
                vec!["rewrote the note".to_string()]
            };
            note.text = text.clone();
            note.version += 1;
            Ok(changes)
        }
    }
}

/// A status as a change to it is told.
fn status_words(status: BoardStepStatus) -> &'static str {
    match status {
        BoardStepStatus::Pending => "pending",
        BoardStepStatus::InProgress => "in progress",
        BoardStepStatus::Done => "done",
        BoardStepStatus::Blocked => "blocked",
    }
}

/// The error of the `n`th operation, saying which; a stale note's carries the note as it is on
/// disk, which the batch's earlier operations did not change.
fn in_operation(n: usize, op: &BoardOp, error: Error, on_disk: &BoardNote) -> Error {
    let name = match op {
        BoardOp::Add { .. } => "add",
        BoardOp::Edit { .. } => "edit",
        BoardOp::SetStatus { .. } => "set_status",
        BoardOp::Move { .. } => "move",
        BoardOp::Remove { .. } => "remove",
        BoardOp::SetNote { .. } => "set_note",
    };
    let say = |message: String| format!("operation {n} ({name}): {message}; nothing was changed");
    match error {
        Error::BadRequest(message) => Error::BadRequest(say(message)),
        Error::ConflictWith(message, _) => {
            Error::ConflictWith(say(message), serde_json::json!({ "note": on_disk }))
        }
        other => other,
    }
}

fn step_text(text: &str) -> Result<String> {
    let text = text.trim();
    if text.is_empty() {
        return Err(Error::BadRequest("a step's text is empty".into()));
    }
    if text
        .chars()
        .any(|c| c.is_control() || matches!(c, '\u{2028}' | '\u{2029}'))
    {
        return Err(Error::BadRequest(
            "a step's text is one line, without line breaks or control characters".into(),
        ));
    }
    if text.chars().count() > MAX_STEP_CHARS {
        return Err(Error::BadRequest(format!(
            "a step's text holds at most {MAX_STEP_CHARS} characters"
        )));
    }
    Ok(text.to_string())
}

/// A planned day as `YYYY-MM-DD`; empty clears it.
fn planned_day(day: &str) -> Result<Option<String>> {
    if day.is_empty() {
        return Ok(None);
    }
    match chrono::NaiveDate::parse_from_str(day, "%Y-%m-%d") {
        Ok(date) if date.format("%Y-%m-%d").to_string() == day => Ok(Some(day.to_string())),
        _ => Err(Error::BadRequest(format!(
            "{day} is not a day written YYYY-MM-DD, such as 2026-12-02"
        ))),
    }
}

fn index_of(steps: &[BoardStep], id: &str) -> Result<usize> {
    steps
        .iter()
        .position(|step| step.id == id)
        .ok_or_else(|| Error::BadRequest(format!("the board has no step {id}")))
}

/// `position` if it is below `count`, the number of places there are.
fn within(position: u32, count: usize) -> Result<usize> {
    let index = position as usize;
    if index < count {
        Ok(index)
    } else {
        Err(Error::BadRequest(format!(
            "position {position} is past the end: positions go from 0 to {}",
            count - 1
        )))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn each_change_is_told_in_a_line_naming_the_step_by_its_text_before_it() {
        let mut stored = Stored::default();
        let mut changes = Vec::new();
        let ops: serde_json::Value = serde_json::json!([
            { "op": "add", "text": "Write the doc" },
            { "op": "add", "text": "Ship it" },
            { "op": "add", "text": "Test on staging" },
            { "op": "add", "text": "Old step" },
            { "op": "add", "text": "Deploy to staging", "position": 3, "planned_on": "2026-12-02" },
            { "op": "edit", "id": "s2", "text": "Ship it on Monday", "planned_on": "2026-12-04" },
            { "op": "edit", "id": "s2", "text": "Ship it on Monday at 10", "planned_on": "" },
            { "op": "set_status", "id": "s3", "status": "done" },
            { "op": "set_status", "id": "s3", "status": "in_progress" },
            { "op": "set_status", "id": "s3", "status": "blocked" },
            { "op": "set_status", "id": "s3", "status": "pending" },
            { "op": "move", "id": "s1", "position": 1 },
            { "op": "remove", "id": "s4" },
            { "op": "set_note", "text": "Staging first.", "version": 0 },
            // What leaves the board as it was is no change.
            { "op": "set_status", "id": "s3", "status": "pending" },
            { "op": "move", "id": "s2", "position": 0 },
            { "op": "edit", "id": "s2", "text": " Ship it on Monday at 10 ", "planned_on": "" },
            { "op": "set_note", "text": "Staging first.", "version": 1 },
        ]);
        for op in serde_json::from_value::<Vec<BoardOp>>(ops).unwrap() {
            changes.extend(apply(&mut stored, &op, "2026-11-30T12:00:00Z").unwrap());
        }
        assert_eq!(
            changes[4..],
            [
                "added 'Deploy to staging' (position 3, planned for 2026-12-02)",
                "changed 'Ship it' to 'Ship it on Monday'",
                "planned 'Ship it' for 2026-12-04",
                "changed 'Ship it on Monday' to 'Ship it on Monday at 10'",
                "cleared the planned day of 'Ship it on Monday'",
                "marked 'Test on staging' done",
                "marked 'Test on staging' in progress",
                "marked 'Test on staging' blocked",
                "marked 'Test on staging' pending",
                "moved 'Write the doc' to position 1",
                "removed 'Old step'",
                "rewrote the note",
            ]
        );
        assert_eq!(changes[..4][3], "added 'Old step' (position 3)");
    }

    #[test]
    fn a_board_file_is_read_again_only_once_it_changed() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join(FILE);
        let board = |statuses: &[BoardStepStatus]| {
            let steps = statuses
                .iter()
                .enumerate()
                .map(|(n, status)| BoardStep {
                    id: format!("s{n}"),
                    // As long a file whatever the statuses.
                    text: if *status == BoardStepStatus::Done {
                        "Step...".into()
                    } else {
                        "Step".into()
                    },
                    status: *status,
                    created_at: String::new(),
                    started_at: None,
                    done_at: None,
                    planned_on: None,
                })
                .collect();
            let stored = Stored {
                last_id: 0,
                board: Board {
                    steps,
                    note: BoardNote::default(),
                },
            };
            serde_json::to_string(&stored).unwrap()
        };
        let (done, pending) = (BoardStepStatus::Done, BoardStepStatus::Pending);
        let progress = |done, total| Some(ChatProgress { done, total });

        std::fs::write(&file, board(&[done, pending])).unwrap();
        assert_eq!(progress_of(&file), progress(1, 2));
        // Rewritten in place to the same length and time: taken as unchanged, not read again.
        let modified = std::fs::metadata(&file).unwrap().modified().unwrap();
        std::fs::write(&file, board(&[pending, pending])).unwrap();
        std::fs::File::options()
            .write(true)
            .open(&file)
            .unwrap()
            .set_modified(modified)
            .unwrap();
        assert_eq!(progress_of(&file), progress(1, 2));
        // Any change of its time, its length or the file itself is read.
        let later = modified + std::time::Duration::from_secs(1);
        let file_handle = std::fs::File::options().write(true).open(&file).unwrap();
        file_handle.set_modified(later).unwrap();
        assert_eq!(progress_of(&file), progress(0, 2));
        std::fs::write(&file, board(&[done, done, pending])).unwrap();
        file_handle.set_modified(later).unwrap();
        assert_eq!(progress_of(&file), progress(2, 3));
        write(dir.path(), &board(&[done, pending, pending])).unwrap();
        std::fs::File::options()
            .write(true)
            .open(&file)
            .unwrap()
            .set_modified(later)
            .unwrap();
        assert_eq!(progress_of(&file), progress(1, 3));
        // Gone: none, and forgotten.
        std::fs::remove_file(&file).unwrap();
        assert_eq!(progress_of(&file), None);
        assert!(!PROGRESS.lock().unwrap().contains_key(&file));
    }
}
