//! What the night's pass finds in a repo's memory, and the model's operations checked and applied
//! to it (docs/adr/memory-in-the-agents-own-files.md).
//!
//! A note is Chauffeur's to change only while its file holds exactly the bytes Chauffeur last
//! wrote (their SHA-256 is recorded): one edited by hand or rewritten by a terminal session is the
//! user's from then on, and never touched again. An index line is Chauffeur's only while it is
//! byte for byte the line Chauffeur wrote. Everything else in the folder is only read.

use std::collections::{BTreeMap, HashSet};
use std::fs::File;
use std::path::Path;

use crate::memory_notes::{
    INDEX, Note, Origin, copyable, create_at, index_line, linked, looks_secret, names, parse,
    plain_file_name, read_at, read_regular, remove_at, render, replace_at, sha256_hex,
    within_budget,
};
use crate::store::{MemoryNoteRecord, Store};

/// What a note may hold, at most: a note is a short fact, not a document.
const NAME_CHARS: usize = 120;
const DESCRIPTION_CHARS: usize = 300;
const BODY_CHARS: usize = 4_000;
const FILE_CHARS: usize = 100;
/// Operations applied at most per pass and repo.
pub(super) const MAX_OPERATIONS: usize = 40;

/// A conversation the daemon supplied to the model, by the id the model names it with.
#[derive(Clone, Debug)]
pub(crate) struct Source {
    pub id: String,
    pub chat: String,
    /// The slug of its workspace, as a note says where it comes from.
    pub workspace: String,
    /// This repo as its workspace holds it, and the workspace's other repos: a note naming one of
    /// them, and not this repo, is not about this repo.
    pub this: crate::memory_notes::Repo,
    pub others: Vec<crate::memory_notes::Repo>,
}

/// A note of Chauffeur's, its bytes checked against what Chauffeur last wrote.
#[derive(Clone, Debug)]
pub(crate) struct Owned {
    pub text: String,
    pub note: Note,
    pub record: MemoryNoteRecord,
}

/// A repo's memory as the pass found it.
#[derive(Default)]
pub(crate) struct Survey {
    pub index: Option<String>,
    /// Chauffeur's notes, by file name.
    pub owned: BTreeMap<String, Owned>,
    /// Every other note of the folder, the user's: only read.
    pub theirs: Vec<(String, String)>,
    /// What the daemon knows of the notes it wrote here.
    pub records: Vec<MemoryNoteRecord>,
}

/// One change the model asks for.
#[derive(Clone, Debug, PartialEq)]
pub(crate) enum Operation {
    Add {
        source: String,
        file: String,
        note: NewNote,
    },
    Confirm {
        source: String,
        file: String,
    },
    Correct {
        source: String,
        file: String,
        note: NewNote,
    },
    Remove {
        source: String,
        file: String,
    },
}

impl Operation {
    pub(crate) fn kind(&self) -> &'static str {
        match self {
            Self::Add { .. } => "add",
            Self::Confirm { .. } => "confirm",
            Self::Correct { .. } => "correct",
            Self::Remove { .. } => "remove",
        }
    }

    /// The file it names, as a log may keep it: a name that is not a plain note's file name, or
    /// looks like a credential, is not repeated.
    pub(crate) fn shown(&self) -> &str {
        let file = self.file();
        if plain_file_name(file) && !looks_secret(file) {
            file
        } else {
            "(a file name refused)"
        }
    }

    pub(crate) fn file(&self) -> &str {
        match self {
            Self::Add { file, .. }
            | Self::Confirm { file, .. }
            | Self::Correct { file, .. }
            | Self::Remove { file, .. } => file,
        }
    }
}

#[derive(Clone, Debug, PartialEq)]
pub(crate) struct NewNote {
    pub name: String,
    pub description: String,
    pub kind: String,
    pub body: String,
}

/// What a pass did to a repo's memory.
#[derive(Default, Debug, PartialEq, serde::Serialize)]
pub(crate) struct Applied {
    pub added: Vec<String>,
    pub confirmed: Vec<String>,
    pub corrected: Vec<String>,
    pub removed: Vec<String>,
    /// Each refused operation, with why.
    pub refused: Vec<String>,
    /// Whether the index holds every line Chauffeur wants in it; false leaves them for next time.
    pub index_written: bool,
    /// The writes were turned off before the pass was done: what it read is read again next time.
    pub writes_off: bool,
    /// Something changed while the pass wrote and an operation was left for next time: what it
    /// read is read again then.
    pub retry: bool,
}

/// Reads the repo's memory through `dir` and tells Chauffeur's notes from the user's. A note
/// recorded as Chauffeur's whose bytes are no longer what Chauffeur wrote is recorded as the
/// user's from now on. A note written before its bytes were kept is adopted only if it is
/// exactly what was rendered from the note it was copied from; otherwise it is the user's.
pub(crate) fn survey(
    dir: Option<&File>,
    memory: &Path,
    repo: &str,
    store: &Store,
) -> anyhow::Result<Survey> {
    let records = store.memory_notes_of(repo)?;
    let Some(dir) = dir else {
        return Ok(Survey {
            records,
            ..Default::default()
        });
    };
    let index = read_at(dir, INDEX)?;
    let mut owned = BTreeMap::new();
    for record in records
        .iter()
        .filter(|record| record.done && record.state == "chauffeur")
    {
        // A file that is not one of its own (a link, a hard link, not text) is left alone and
        // its record as it is: nothing can be said of it.
        let Ok(Some(text)) = read_at(dir, &record.file) else {
            continue;
        };
        let Some(note) = parse(&text) else {
            store.give_memory_note_to_user(repo, &record.file)?;
            continue;
        };
        let record = match &record.sha256 {
            Some(sha) if *sha == sha256_hex(text.as_bytes()) => record.clone(),
            Some(_) => {
                store.give_memory_note_to_user(repo, &record.file)?;
                continue;
            }
            None => match adopted(store, record, &text, &note)? {
                Some(line) => {
                    store.set_memory_note_bytes(
                        repo,
                        &record.file,
                        &sha256_hex(text.as_bytes()),
                        Some(&line),
                        Some(&line),
                        &note.name,
                    )?;
                    MemoryNoteRecord {
                        sha256: Some(sha256_hex(text.as_bytes())),
                        line: Some(line.clone()),
                        want_line: Some(line),
                        name: Some(note.name.clone()),
                        ..record.clone()
                    }
                }
                None => {
                    store.give_memory_note_to_user(repo, &record.file)?;
                    continue;
                }
            },
        };
        owned.insert(record.file.clone(), Owned { text, note, record });
    }
    let mut theirs = Vec::new();
    if let Ok(entries) = std::fs::read_dir(memory) {
        let mut files: Vec<String> = entries
            .flatten()
            .filter(|entry| entry.file_type().is_ok_and(|kind| kind.is_file()))
            .filter_map(|entry| entry.file_name().into_string().ok())
            .filter(|file| !file.eq_ignore_ascii_case(INDEX) && file.ends_with(".md"))
            .filter(|file| !owned.contains_key(file))
            .collect();
        files.sort();
        for file in files {
            if let Ok(Some(text)) = read_at(dir, &file) {
                theirs.push((file, text));
            }
        }
    }
    let records = store.memory_notes_of(repo)?;
    Ok(Survey {
        index,
        owned,
        theirs,
        records,
    })
}

/// The line of a note written before its bytes were kept, when the note is exactly what was
/// rendered for its recorded source: the note of the workspace's memory it was copied from, as
/// that note is now, with the origin the copy names.
fn adopted(
    store: &Store,
    record: &MemoryNoteRecord,
    text: &str,
    copy: &Note,
) -> anyhow::Result<Option<String>> {
    // Nothing like a credential is ever recorded, not even its line.
    if !copy.by_chauffeur || !copyable(copy, text, &record.file) {
        return Ok(None);
    }
    let (Some(workspace), Some(chat), Some(date)) = (&copy.workspace, &copy.chat, &copy.date)
    else {
        return Ok(None);
    };
    // The origin the file states, checked against the daemon's own: the chat is of that
    // workspace, and the day is the one the copy was recorded on. An edit of the origin alone
    // makes the note the user's too.
    let chat_of_workspace = match store.chat(chat)? {
        Some(info) => store
            .find_workspace(&info.workspace_id)?
            .is_some_and(|row| row.slug == *workspace),
        None => false,
    };
    let recorded_on = chrono::DateTime::parse_from_rfc3339(&record.at)
        .map(|at| {
            at.with_timezone(&chrono::Local)
                .format("%Y-%m-%d")
                .to_string()
        })
        .ok();
    // And the chat it names is the one whose turn ended when the daemon recorded the copy: the
    // copy is made right after a turn ends, and recorded once made. Another chat of the same
    // workspace and day put in its place did not end a turn then.
    let ended_then = chrono::DateTime::parse_from_rfc3339(&record.at)
        .ok()
        .map(|at| {
            let from = (at - chrono::Duration::minutes(10))
                .with_timezone(&chrono::Utc)
                .to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
            let to = at
                .with_timezone(&chrono::Utc)
                .to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
            // The only chat anywhere that did: with two, the copy's origin could be either, its
            // workspace too.
            store
                .with(|c| {
                    c.prepare(
                        "SELECT DISTINCT chat_id FROM events WHERE chat_id IS NOT NULL
                     AND ts >= ?1 AND ts <= ?2
                     AND json_extract(payload, '$.event.event.type') = 'turn_ended'",
                    )?
                    .query_map(rusqlite::params![from, to], |r| r.get::<_, String>(0))?
                    .collect::<rusqlite::Result<Vec<String>>>()
                })
                .map(|ended| ended == [chat.clone()])
        })
        .transpose()?
        .unwrap_or(false);
    if !chat_of_workspace || !ended_then || recorded_on.as_deref() != Some(date.as_str()) {
        return Ok(None);
    }
    let origin = Origin {
        workspace,
        chat,
        date,
    };
    let Some(source) = read_regular(Path::new(&record.source))
        .ok()
        .flatten()
        .and_then(|text| parse(&text))
    else {
        return Ok(None);
    };
    Ok((render(&source, &origin, false) == text).then(|| index_line(&record.file, copy, false)))
}

/// The index lines, each with its end (`\n` or `\r\n`, none for a last line without one).
fn segments(index: &str) -> Vec<(&str, &str)> {
    index
        .split_inclusive('\n')
        .map(|segment| {
            let content = segment
                .strip_suffix('\n')
                .map(|line| line.strip_suffix('\r').unwrap_or(line))
                .unwrap_or(segment);
            (content, &segment[content.len()..])
        })
        .collect()
}

/// Whether every line of the index linking to `file` is the one Chauffeur wrote for it: a line the
/// user wrote or edited for the note means the note is not Chauffeur's alone to change.
fn lines_are_ours(index: Option<&str>, file: &str, record: &MemoryNoteRecord) -> bool {
    let Some(index) = index else {
        return true;
    };
    // The index without Chauffeur's own line for it, read whole: any other link to the note, in
    // whatever form Markdown writes one, even over two lines, is the user's.
    let others: String = segments(index)
        .into_iter()
        .filter(|(line, _)| record.line.as_deref() != Some(*line))
        .map(|(line, end)| format!("{line}{end}"))
        .collect();
    !linked(Some(&others), file)
}

/// The note as it should be, once its fields are checked: one line each, of a note's size, a
/// lasting fact's type, a name an index link holds.
fn checked_note(note: &NewNote) -> Result<Note, &'static str> {
    let line = |value: &str, max: usize| {
        let value = value.trim();
        (!value.is_empty() && !value.contains(char::is_control) && value.chars().count() <= max)
            .then(|| value.to_string())
    };
    let name = line(&note.name, NAME_CHARS).ok_or("a name that is not one line of a name")?;
    let description = line(&note.description, DESCRIPTION_CHARS)
        .ok_or("a description that is not one line of a description")?;
    if !matches!(note.kind.as_str(), "project" | "reference") {
        return Err("a type other than project or reference: not a lasting fact about the repo");
    }
    let body = note.body.trim().replace("\r\n", "\n");
    if body.is_empty() || body.chars().count() > BODY_CHARS {
        return Err("a text empty or too long for a note");
    }
    if body.lines().any(|line| line.trim() == "---") {
        return Err("a text holding a frontmatter's fence");
    }
    Ok(Note {
        name,
        description,
        kind: note.kind.clone(),
        body,
        by_chauffeur: true,
        workspace: None,
        chat: None,
        date: None,
        checked: true,
        fields: String::new(),
    })
}

/// The note rendered for `source`, refused when it seems to hold a credential, or names another
/// repo of the conversation's workspace and not this one.
fn written(
    note: &Note,
    file: &str,
    source: &Source,
    date: &str,
) -> Result<(String, String), &'static str> {
    let origin = Origin {
        workspace: &source.workspace,
        chat: &source.chat,
        date,
    };
    let text = render(note, &origin, true);
    let rendered = parse(&text).ok_or("a note that does not read back as one")?;
    if !copyable(&rendered, &text, file) || looks_secret(&rendered.fields) {
        return Err("a note that seems to hold a credential, or a name a link cannot hold");
    }
    // What the note itself says, not the origin Chauffeur adds to it: a workspace named like a
    // repo says nothing of what the note is about.
    let content = format!("{}\n{}\n{}", note.name, note.description, note.body);
    if !names(&content, &source.this) && source.others.iter().any(|other| names(&content, other)) {
        return Err("a note about another repo of its workspace");
    }
    Ok((text, index_line(file, &rendered, true)))
}

/// Whether `after` is longer than `before` as Claude Code counts an index: lines, UTF-16 units.
fn grows(before: &str, after: &str) -> bool {
    let size = |text: &str| {
        let text = text.trim();
        (text.split('\n').count(), text.encode_utf16().count())
    };
    let ((lines, units), (lines_after, units_after)) = (size(before), size(after));
    lines_after > lines || units_after > units
}

/// A note's line as the daemon knows it: the file, the line Chauffeur last wrote in the index,
/// and the line the index should hold (none: no line).
type Want = (String, Option<String>, Option<String>);

/// The index once Chauffeur's lines are what it wants them to be: a line byte for byte the one it
/// wrote for a note replaced or dropped in place, a wanted line no line links to appended at the
/// end while Claude Code still loads it. Every other line stays as it is, where it is. Also the
/// files whose line is then as wanted.
fn reconciled(index: &str, wants: &[Want]) -> (String, Vec<String>) {
    let mut out = String::new();
    let mut settled = Vec::new();
    let lines = segments(index);
    let code =
        crate::memory_notes::in_code(&lines.iter().map(|(line, _)| *line).collect::<Vec<_>>());
    for ((line, end), fenced) in lines.into_iter().zip(code) {
        // A line quoted in code is the user's, whatever it holds.
        let ours = (!fenced)
            .then(|| {
                wants.iter().find(|(file, had, want)| {
                    had.as_deref() == Some(line) && had != want && linked(Some(line), file)
                })
            })
            .flatten();
        match ours {
            Some((file, _, Some(want))) => {
                out.push_str(want);
                out.push_str(end);
                settled.push(file.clone());
            }
            Some((file, _, None)) => settled.push(file.clone()),
            None => {
                out.push_str(line);
                out.push_str(end);
            }
        }
    }
    let eol = if index.contains("\r\n") { "\r\n" } else { "\n" };
    for (file, _, want) in wants {
        if settled.contains(file) {
            continue;
        }
        let Some(want) = want else {
            // No line of it is left.
            settled.push(file.clone());
            continue;
        };
        if segments(&out).iter().any(|(line, _)| line == want) {
            settled.push(file.clone());
            continue;
        }
        if linked(Some(&out), file) {
            // A line the user wrote for it: theirs stays, Chauffeur's waits.
            continue;
        }
        let lead = if out.is_empty() || out.ends_with('\n') {
            ""
        } else {
            eol
        };
        let appended = format!("{out}{lead}{want}{eol}");
        if within_budget(&appended) {
            out = appended;
            settled.push(file.clone());
        }
    }
    (out, settled)
}

/// Checks each operation against the memory as it is now and applies those that hold, then
/// rewrites the index once, if it is still the bytes read, so that Chauffeur's lines say what its
/// notes now are. `writes_on` is read again right before the first write.
#[allow(clippy::too_many_arguments)] // Each is one thing the pass already has; a struct would only carry them.
pub(crate) fn apply(
    dir: &File,
    memory: &Path,
    repo: &str,
    store: &Store,
    operations: &[Operation],
    sources: &[Source],
    date: &str,
    writes_on: &dyn Fn(&str) -> bool,
) -> anyhow::Result<Applied> {
    let survey = survey(Some(dir), memory, repo, store)?;
    let mut applied = Applied::default();
    let mut touched: HashSet<String> = HashSet::new();
    // Names and files of every note of the folder, and of every note Chauffeur ever wrote here:
    // a note removed or deleted never comes back, not even under another file name.
    let mut taken_files: HashSet<String> = survey
        .theirs
        .iter()
        .map(|(file, _)| file.to_lowercase())
        .chain(survey.owned.keys().map(|file| file.to_lowercase()))
        .chain(survey.records.iter().map(|r| r.file.to_lowercase()))
        .collect();
    let mut taken_names: HashSet<String> = survey
        .theirs
        .iter()
        .filter_map(|(_, text)| parse(text).map(|note| note.name.to_lowercase()))
        .chain(survey.owned.values().map(|o| o.note.name.to_lowercase()))
        .chain(
            survey
                .records
                .iter()
                .flat_map(|r| r.names().map(str::to_lowercase)),
        )
        .collect();
    let mut index = survey.index.clone().unwrap_or_default();
    // Only the kind and the file: a note refused may hold a credential, which no log keeps.
    let refuse = |applied: &mut Applied, operation: &Operation, why: &str| {
        applied.refused.push(format!(
            "{} {:?}: {why}",
            operation.kind(),
            operation.shown()
        ));
    };
    if !writes_on(repo) {
        applied.writes_off = true;
        return Ok(applied);
    }
    for operation in operations.iter().take(MAX_OPERATIONS) {
        let (Operation::Add { source, file, .. }
        | Operation::Confirm { source, file }
        | Operation::Correct { source, file, .. }
        | Operation::Remove { source, file }) = operation;
        let Some(source) = sources.iter().find(|s| s.id == *source) else {
            refuse(
                &mut applied,
                operation,
                "a conversation the daemon did not supply",
            );
            continue;
        };
        if !touched.insert(file.clone()) {
            refuse(
                &mut applied,
                operation,
                "a second operation on the same note",
            );
            continue;
        }
        match operation {
            Operation::Add { file, note, .. } => {
                if !plain_file_name(file)
                    || file.eq_ignore_ascii_case(INDEX)
                    || file.chars().count() > FILE_CHARS
                {
                    refuse(&mut applied, operation, "a file name a link cannot hold");
                    continue;
                }
                let note = match checked_note(note) {
                    Ok(note) => note,
                    Err(why) => {
                        refuse(&mut applied, operation, why);
                        continue;
                    }
                };
                if taken_files.contains(&file.to_lowercase())
                    || taken_names.contains(&note.name.to_lowercase())
                    || linked(Some(&index), file)
                {
                    refuse(
                        &mut applied,
                        operation,
                        "a note that is, or was, there already",
                    );
                    continue;
                }
                let (text, line) = match written(&note, file, source, date) {
                    Ok(written) => written,
                    Err(why) => {
                        refuse(&mut applied, operation, why);
                        continue;
                    }
                };
                let with = format!(
                    "{index}{}{line}\n",
                    if index.is_empty() || index.ends_with('\n') {
                        ""
                    } else {
                        "\n"
                    }
                );
                if !within_budget(&with) {
                    refuse(
                        &mut applied,
                        operation,
                        "a line past what Claude Code loads of the index",
                    );
                    continue;
                }
                if !writes_on(repo) {
                    applied.writes_off = true;
                    return Ok(applied);
                }
                let from = format!("pass:{}", source.chat);
                store.intend_memory_note(repo, file, &from)?;
                if let Err(error) = create_at(dir, file, &text) {
                    store.clear_memory_note(repo, file)?;
                    refuse(&mut applied, operation, &format!("not created: {error}"));
                    continue;
                }
                store.finish_memory_note(repo, file, &from)?;
                store.set_memory_note_bytes(
                    repo,
                    file,
                    &sha256_hex(text.as_bytes()),
                    None,
                    Some(&line),
                    &note.name,
                )?;
                taken_files.insert(file.to_lowercase());
                taken_names.insert(note.name.to_lowercase());
                index = with;
                applied.added.push(file.clone());
            }
            Operation::Confirm { file, .. }
            | Operation::Correct { file, .. }
            | Operation::Remove { file, .. } => {
                let Some(owned) = survey.owned.get(file) else {
                    refuse(&mut applied, operation, "a note that is not Chauffeur's");
                    continue;
                };
                if !lines_are_ours(survey.index.as_deref(), file, &owned.record) {
                    refuse(
                        &mut applied,
                        operation,
                        "a note whose index line the user wrote",
                    );
                    continue;
                }
                let expected = owned.record.sha256.clone().unwrap_or_default();
                let change = match operation {
                    Operation::Remove { .. } => None,
                    Operation::Confirm { .. } => {
                        if owned.note.checked {
                            refuse(&mut applied, operation, "a note checked already");
                            continue;
                        }
                        let origin = Origin {
                            workspace: owned.note.workspace.as_deref().unwrap_or_default(),
                            chat: owned.note.chat.as_deref().unwrap_or_default(),
                            date: owned.note.date.as_deref().unwrap_or(date),
                        };
                        let text = render(&owned.note, &origin, true);
                        if parse(&text).is_none_or(|rendered| {
                            !copyable(&rendered, &text, file) || looks_secret(&rendered.fields)
                        }) {
                            refuse(
                                &mut applied,
                                operation,
                                "a note that seems to hold a credential",
                            );
                            continue;
                        }
                        Some((
                            text,
                            index_line(file, &owned.note, true),
                            owned.note.name.clone(),
                        ))
                    }
                    Operation::Correct { note, .. } => {
                        let note = match checked_note(note) {
                            Ok(note) => note,
                            Err(why) => {
                                refuse(&mut applied, operation, why);
                                continue;
                            }
                        };
                        if note.name.to_lowercase() != owned.note.name.to_lowercase()
                            && taken_names.contains(&note.name.to_lowercase())
                        {
                            refuse(&mut applied, operation, "a name another note has");
                            continue;
                        }
                        match written(&note, file, source, date) {
                            Ok((text, line)) => Some((text, line, note.name)),
                            Err(why) => {
                                refuse(&mut applied, operation, why);
                                continue;
                            }
                        }
                    }
                    Operation::Add { .. } => unreachable!("handled above"),
                };
                if let Some((_, line, _)) = &change {
                    let longer = match owned.record.line.as_deref() {
                        Some(had) if !had.is_empty() => index.replace(had, line),
                        _ => format!("{index}\n{line}\n"),
                    };
                    if !within_budget(&longer) && grows(&index, &longer) {
                        refuse(
                            &mut applied,
                            operation,
                            "a line past what Claude Code loads of the index",
                        );
                        continue;
                    }
                }
                if !writes_on(repo) {
                    applied.writes_off = true;
                    return Ok(applied);
                }
                // Read again right before: a line the user wrote for the note since the survey
                // makes it theirs to keep in step with the note.
                if read_at(dir, INDEX)?.as_deref() != survey.index.as_deref() {
                    refuse(&mut applied, operation, "the index changed meanwhile");
                    applied.retry = true;
                    continue;
                }
                match change {
                    None => {
                        if remove_at(dir, file, &expected)? {
                            store.memory_note_removed(repo, file)?;
                            applied.removed.push(file.clone());
                        } else {
                            store.give_memory_note_to_user(repo, file)?;
                            refuse(&mut applied, operation, "changed by someone else meanwhile");
                        }
                    }
                    Some((text, line, name)) => {
                        if replace_at(dir, file, &expected, &text)? {
                            store.set_memory_note_bytes(
                                repo,
                                file,
                                &sha256_hex(text.as_bytes()),
                                owned.record.line.as_deref(),
                                Some(&line),
                                &name,
                            )?;
                            if let Some(had) = &owned.record.line {
                                index = index.replace(had.as_str(), &line);
                            }
                            taken_names.insert(name.to_lowercase());
                            if matches!(operation, Operation::Confirm { .. }) {
                                applied.confirmed.push(file.clone());
                            } else {
                                applied.corrected.push(file.clone());
                            }
                        } else {
                            store.give_memory_note_to_user(repo, file)?;
                            refuse(&mut applied, operation, "changed by someone else meanwhile");
                        }
                    }
                }
            }
        }
    }
    applied.index_written = write_index(dir, repo, store, survey.index.as_deref(), writes_on)?;
    Ok(applied)
}

/// Rewrites the index once so that Chauffeur's lines are what it wants, if the index is still
/// `read`: a line the index lost of one of Chauffeur's notes is given back, a removed note's goes,
/// a corrected or confirmed note's is replaced where it is. Whether every wanted line is in.
pub(crate) fn write_index(
    dir: &File,
    repo: &str,
    store: &Store,
    read: Option<&str>,
    writes_on: &dyn Fn(&str) -> bool,
) -> anyhow::Result<bool> {
    let wants: Vec<Want> = store
        .memory_notes_of(repo)?
        .into_iter()
        .filter(|r| r.done)
        .filter(|r| {
            r.state == "removed"
                // A line for a note no longer there would point at nothing.
                || (r.state == "chauffeur" && read_at(dir, &r.file).ok().flatten().is_some())
        })
        .map(|r| (r.file, r.line, r.want_line))
        .collect();
    let read_text = read.unwrap_or_default();
    let (text, settled) = reconciled(read_text, &wants);
    if !within_budget(&text) && grows(read_text, &text) {
        // A line Claude Code would no longer load: one of the user's, maybe.
        return Ok(false);
    }
    if text != read_text {
        if !writes_on(repo) {
            return Ok(false);
        }
        let written = match read {
            None => create_at(dir, INDEX, &text).is_ok(),
            Some(read) => replace_at(dir, INDEX, &sha256_hex(read.as_bytes()), &text)?,
        };
        if !written {
            tracing::warn!(
                repo,
                "the repo's MEMORY.md changed while the pass read it: its lines wait for the next pass"
            );
            return Ok(false);
        }
    }
    for (file, had, want) in &wants {
        if had != want && settled.contains(file) {
            store.memory_note_line_written(repo, file)?;
        }
    }
    Ok(wants.iter().all(|(file, _, _)| settled.contains(file)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::memory_notes::{Repo, open_memory};
    use chrono::TimeZone;
    use std::path::PathBuf;

    struct Fixture {
        _temp: tempfile::TempDir,
        root: PathBuf,
        memory: PathBuf,
        store: Store,
    }

    fn fixture() -> Fixture {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        let memory = root.join("projects").join("-clones-web").join("memory");
        std::fs::create_dir_all(&memory).unwrap();
        Fixture {
            store: Store::open_in_memory().unwrap(),
            root,
            memory,
            _temp: temp,
        }
    }

    fn repo(root: &Path, name: &str) -> Repo {
        Repo {
            name: name.into(),
            worktree: root.join("ws").join(name),
            memory: None,
        }
    }

    fn sources(root: &Path) -> Vec<Source> {
        vec![Source {
            id: "c1".into(),
            chat: "chat-1".into(),
            workspace: "fix-login".into(),
            this: repo(root, "web"),
            others: vec![repo(root, "api")],
        }]
    }

    fn note(name: &str, body: &str) -> NewNote {
        NewNote {
            name: name.into(),
            description: format!("about {name}"),
            kind: "project".into(),
            body: body.into(),
        }
    }

    fn add(file: &str, name: &str, body: &str) -> Operation {
        Operation::Add {
            source: "c1".into(),
            file: file.into(),
            note: note(name, body),
        }
    }

    impl Fixture {
        fn run(&self, operations: &[Operation]) -> Applied {
            let dir = open_memory(&self.memory, false).unwrap().unwrap();
            apply(
                &dir,
                &self.memory,
                "web",
                &self.store,
                operations,
                &sources(&self.root),
                "2026-11-30",
                &|_| true,
            )
            .unwrap()
        }

        fn read(&self, file: &str) -> Option<String> {
            std::fs::read_to_string(self.memory.join(file)).ok()
        }

        fn write(&self, file: &str, text: &str) {
            std::fs::write(self.memory.join(file), text).unwrap();
        }

        fn state(&self, file: &str) -> String {
            self.store
                .memory_notes_of("web")
                .unwrap()
                .into_iter()
                .find(|r| r.file == file)
                .unwrap()
                .state
        }

        /// A note as the copy within minutes leaves it: not checked yet, its line appended.
        fn unchecked(&self, file: &str, name: &str, body: &str) {
            let source = self.root.join("ws-memory").join(file);
            std::fs::create_dir_all(source.parent().unwrap()).unwrap();
            std::fs::write(
                &source,
                format!("---\nname: {name}\ndescription: about {name}\nmetadata:\n  type: project\n---\n\n{body}\n"),
            )
            .unwrap();
            let repos = [Repo {
                name: "web".into(),
                worktree: self.root.join("ws").join("web"),
                memory: Some(self.memory.clone()),
            }];
            let origin = Origin {
                workspace: "fix-login",
                chat: "chat-1",
                date: "2026-11-29",
            };
            let copied = crate::memory_notes::copy_notes(
                source.parent().unwrap(),
                &repos,
                &origin,
                &self.store,
                &|_| true,
            );
            assert_eq!(copied, [("web".to_string(), file.to_string())]);
        }
    }

    #[test]
    fn a_note_added_says_chauffeur_wrote_it_checked_and_gets_its_line() {
        let f = fixture();
        f.write("MEMORY.md", "- [Mine](mine.md) — my own\n");
        let applied = f.run(&[add("project_ci.md", "CI", "CI runs on every push.")]);
        assert_eq!(applied.added, ["project_ci.md"]);
        assert!(applied.index_written);
        assert_eq!(
            f.read("project_ci.md").unwrap(),
            "---\nname: \"CI\"\ndescription: \"about CI\"\nmetadata:\n  type: project\n  written_by: Chauffeur\n  workspace: \"fix-login\"\n  chat: \"chat-1\"\n  date: \"2026-11-30\"\n  checked: true\n---\n\nCI runs on every push.\n"
        );
        assert_eq!(
            f.read("MEMORY.md").unwrap(),
            "- [Mine](mine.md) — my own\n- [CI](project_ci.md) — about CI\n"
        );
    }

    #[test]
    fn a_note_the_user_edited_is_theirs_and_never_touched_again() {
        let f = fixture();
        f.unchecked("project_a.md", "a", "Staging first.");
        let ours = f.read("project_a.md").unwrap();
        let edited = ours.replace("Staging first.", "Canary first, then staging.");
        f.write("project_a.md", &edited);
        let index = f.read("MEMORY.md").unwrap();
        for operation in [
            Operation::Confirm {
                source: "c1".into(),
                file: "project_a.md".into(),
            },
            Operation::Remove {
                source: "c1".into(),
                file: "project_a.md".into(),
            },
        ] {
            let applied = f.run(std::slice::from_ref(&operation));
            assert_eq!(applied.refused.len(), 1, "{applied:?}");
            assert_eq!(f.read("project_a.md").unwrap(), edited);
            assert_eq!(f.read("MEMORY.md").unwrap(), index);
        }
        assert_eq!(f.state("project_a.md"), "user");
        // Even put back as Chauffeur wrote it, it stays the user's.
        f.write("project_a.md", &ours);
        let applied = f.run(&[Operation::Remove {
            source: "c1".into(),
            file: "project_a.md".into(),
        }]);
        assert_eq!(applied.refused.len(), 1);
        assert_eq!(f.read("project_a.md").unwrap(), ours);
    }

    #[test]
    fn an_unknown_conversation_a_note_not_chauffeurs_or_a_secret_is_refused() {
        let f = fixture();
        let theirs = "---\nname: deploys\ndescription: mine\nmetadata:\n  type: project\n  written_by: Chauffeur\n---\n\nMine.\n";
        f.write("project_deploys.md", theirs);
        f.write("MEMORY.md", "- [deploys](project_deploys.md) — mine\n");
        let applied = f.run(&[
            Operation::Add {
                source: "c9".into(),
                file: "project_x.md".into(),
                note: note("x", "X."),
            },
            Operation::Remove {
                source: "c1".into(),
                file: "project_deploys.md".into(),
            },
            Operation::Correct {
                source: "c1".into(),
                file: "project_deploys.md".into(),
                note: note("deploys", "Theirs no more."),
            },
            add(
                "project_key.md",
                "key",
                "The API token is ghp_abcdefghijklmnopqrstuvwxyz0123.",
            ),
            add("project_pw.md", "pw", "Log in with password: hunter2"),
            Operation::Add {
                source: "c1".into(),
                file: "project_s.md".into(),
                note: NewNote {
                    description: "token=sk-abcdefghijklmnopqrstu".into(),
                    ..note("s", "S.")
                },
            },
            add("user_lang.md", "lang", "x"),
            Operation::Add {
                source: "c1".into(),
                file: "project_t.md".into(),
                note: NewNote {
                    kind: "feedback".into(),
                    ..note("t", "Answer in French.")
                },
            },
            add("MEMORY.md", "index", "x"),
            add("../escape.md", "escape", "x"),
            add("ghp_abcdefghijklmnopqrstuvwxyz0123.md", "f", "F."),
        ]);
        assert_eq!(applied.refused.len(), 10, "{:#?}", applied.refused);
        assert!(!format!("{:?}", applied.refused).contains("ghp_"));
        assert_eq!(applied.added, ["user_lang.md"]);
        assert_eq!(f.read("project_deploys.md").unwrap(), theirs);
        for file in [
            "project_x.md",
            "project_key.md",
            "project_pw.md",
            "project_s.md",
            "project_t.md",
        ] {
            assert!(f.read(file).is_none(), "{file}");
        }
        assert!(!f.root.join("projects/-clones-web/escape.md").exists());
    }

    #[test]
    fn a_note_about_another_repo_of_its_workspace_is_refused() {
        let f = fixture();
        let applied = f.run(&[
            add(
                "project_api.md",
                "api build",
                "In repo api, `make build` builds the server.",
            ),
            add(
                "project_both.md",
                "both",
                "The repo web calls the repo api over HTTP.",
            ),
        ]);
        assert_eq!(applied.added, ["project_both.md"]);
        assert_eq!(applied.refused.len(), 1);
    }

    #[test]
    fn the_index_keeps_every_line_of_the_users_where_it_is() {
        let f = fixture();
        f.write("MEMORY.md", "# Memory\r\n- [Ci](ci.md) — slow\r\n");
        f.unchecked("project_a.md", "a", "A.");
        f.unchecked("project_b.md", "b", "B.");
        // The user's lines around Chauffeur's, a last one without its line break.
        let index = f.read("MEMORY.md").unwrap();
        f.write(
            "MEMORY.md",
            &format!("{index}- [Mine](mine.md) — kept\r\nlast line"),
        );
        let applied = f.run(&[
            Operation::Confirm {
                source: "c1".into(),
                file: "project_a.md".into(),
            },
            Operation::Remove {
                source: "c1".into(),
                file: "project_b.md".into(),
            },
        ]);
        assert_eq!(applied.confirmed, ["project_a.md"]);
        assert_eq!(applied.removed, ["project_b.md"]);
        assert!(applied.index_written);
        assert_eq!(
            f.read("MEMORY.md").unwrap(),
            "# Memory\r\n- [Ci](ci.md) — slow\r\n- [a](project_a.md) — about a\r\n- [Mine](mine.md) — kept\r\nlast line"
        );
        assert!(
            f.read("project_a.md")
                .unwrap()
                .contains("\n  checked: true\n")
        );
        assert!(f.read("project_b.md").is_none());
    }

    #[test]
    fn a_removed_note_never_comes_back() {
        let f = fixture();
        f.unchecked("project_a.md", "a", "A.");
        f.run(&[Operation::Remove {
            source: "c1".into(),
            file: "project_a.md".into(),
        }]);
        assert!(f.read("project_a.md").is_none());
        let applied = f.run(&[
            add("project_a.md", "again", "A again."),
            add("project_other.md", "a", "A under another file."),
        ]);
        assert!(applied.added.is_empty());
        assert_eq!(applied.refused.len(), 2);
        assert!(f.read("project_a.md").is_none());
        // Nor a note the user deleted.
        f.run(&[add("project_c.md", "c", "C.")]);
        std::fs::remove_file(f.memory.join("project_c.md")).unwrap();
        assert!(f.run(&[add("project_c.md", "c", "C.")]).added.is_empty());
    }

    #[test]
    fn a_note_written_before_its_bytes_were_kept_is_adopted_only_as_it_was_rendered() {
        let f = fixture();
        f.unchecked("project_a.md", "a", "A.");
        f.unchecked("project_b.md", "b", "B.");
        f.unchecked("project_c.md", "c", "C.");
        f.unchecked("project_d.md", "d", "D.");
        // As the copy within minutes left them before it recorded bytes, on the day it copied them,
        // from a chat of the workspace each says.
        let recorded = chrono::Local
            .with_ymd_and_hms(2026, 11, 29, 12, 0, 0)
            .unwrap()
            .with_timezone(&chrono::Utc)
            .to_rfc3339();
        f.store
            .with(|c| {
                c.execute(
                    "UPDATE memory_notes_written SET sha256 = NULL, line = NULL, want_line = NULL, name = NULL, at = ?1",
                    [&recorded],
                )?;
                c.execute_batch(
                    "INSERT INTO workspaces(id,slug,path,branch,state,created_at) VALUES ('w','fix-login','/tmp/w','b','archived','old');
                     INSERT INTO chats(id,workspace_id,agent,permission_mode,status,created_at) VALUES ('chat-1','w','claude','auto','closed','old');
                     INSERT INTO chats(id,workspace_id,agent,permission_mode,status,created_at) VALUES ('chat-2','w','claude','auto','closed','old');",
                )?;
                // chat-1's turn ended right before the copies were recorded; chat-2's did not.
                let ended = (chrono::DateTime::parse_from_rfc3339(&recorded).unwrap()
                    - chrono::Duration::seconds(2))
                .with_timezone(&chrono::Utc)
                .to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
                c.execute(
                    "INSERT INTO events(ts,workspace_id,chat_id,payload) VALUES (?1,'w','chat-1',?2)",
                    rusqlite::params![
                        ended,
                        r#"{"event":{"scope":"chat","event":{"type":"turn_ended"}}}"#
                    ],
                )?;
                c.execute(
                    "INSERT INTO events(ts,workspace_id,chat_id,payload) VALUES ('2026-11-29T00:00:00.000Z','w','chat-2','{\"note\":\"project_d.md\"}')",
                    [],
                )
            })
            .unwrap();
        // b's own note changed since: its copy is no longer what would be rendered from it.
        std::fs::write(
            f.root.join("ws-memory/project_b.md"),
            "---\nname: b\ndescription: about b\nmetadata:\n  type: project\n---\n\nB, changed.\n",
        )
        .unwrap();
        // c's origin alone was edited by hand: it still renders the same way from its note.
        let c = f
            .read("project_c.md")
            .unwrap()
            .replace("2026-11-29", "2026-11-28");
        f.write("project_c.md", &c);
        // d's chat alone was changed, to another chat of the same workspace that names the file.
        let d = f.read("project_d.md").unwrap().replace("chat-1", "chat-2");
        f.write("project_d.md", &d);
        let applied = f.run(&[
            Operation::Confirm {
                source: "c1".into(),
                file: "project_a.md".into(),
            },
            Operation::Confirm {
                source: "c1".into(),
                file: "project_b.md".into(),
            },
            Operation::Remove {
                source: "c1".into(),
                file: "project_c.md".into(),
            },
            Operation::Remove {
                source: "c1".into(),
                file: "project_d.md".into(),
            },
        ]);
        assert_eq!(applied.confirmed, ["project_a.md"]);
        assert_eq!(f.state("project_b.md"), "user");
        assert_eq!(f.state("project_c.md"), "user");
        assert_eq!(f.read("project_c.md").unwrap(), c);
        assert_eq!(f.state("project_d.md"), "user");
        assert_eq!(f.read("project_d.md").unwrap(), d);
        assert!(f.read("project_b.md").unwrap().contains("checked: false"));
        let index = f.read("MEMORY.md").unwrap();
        assert!(index.contains("- [a](project_a.md) — about a\n"));
        assert!(index.contains("- [b](project_b.md) — about b (not checked yet)\n"));
    }

    #[test]
    fn a_note_whose_line_the_user_rewrote_is_left_alone() {
        let f = fixture();
        f.unchecked("project_a.md", "a", "A.");
        let note = f.read("project_a.md").unwrap();
        f.write("MEMORY.md", "- [a](project_a.md) — my words for it\n");
        let applied = f.run(&[Operation::Remove {
            source: "c1".into(),
            file: "project_a.md".into(),
        }]);
        assert_eq!(applied.refused.len(), 1);
        assert_eq!(f.read("project_a.md").unwrap(), note);
        assert_eq!(
            f.read("MEMORY.md").unwrap(),
            "- [a](project_a.md) — my words for it\n"
        );
    }

    #[test]
    fn an_index_changed_after_it_was_read_is_left_alone_and_its_lines_wait() {
        let f = fixture();
        f.unchecked("project_a.md", "a", "A.");
        let read = f.read("MEMORY.md").unwrap();
        let dir = open_memory(&f.memory, false).unwrap().unwrap();
        let before = f.store.memory_notes_of("web").unwrap();
        // Confirmed, then a terminal session writes the index before the pass rewrites it.
        let o = Origin {
            workspace: "fix-login",
            chat: "chat-1",
            date: "2026-11-29",
        };
        let copy = parse(&f.read("project_a.md").unwrap()).unwrap();
        let text = render(&copy, &o, true);
        assert!(
            replace_at(
                &dir,
                "project_a.md",
                before[0].sha256.as_deref().unwrap(),
                &text
            )
            .unwrap()
        );
        f.store
            .set_memory_note_bytes(
                "web",
                "project_a.md",
                &sha256_hex(text.as_bytes()),
                before[0].line.as_deref(),
                Some(&index_line("project_a.md", &copy, true)),
                "a",
            )
            .unwrap();
        let theirs = format!("{read}- [Mine](mine.md) — added by a terminal\n");
        f.write("MEMORY.md", &theirs);
        assert!(!write_index(&dir, "web", &f.store, Some(&read), &|_| true).unwrap());
        assert_eq!(f.read("MEMORY.md").unwrap(), theirs);
        // The next pass reads it again and puts the line right, the terminal's kept.
        assert!(write_index(&dir, "web", &f.store, Some(&theirs), &|_| true).unwrap());
        assert_eq!(
            f.read("MEMORY.md").unwrap(),
            "- [a](project_a.md) — about a\n- [Mine](mine.md) — added by a terminal\n"
        );
    }

    #[test]
    fn a_file_is_replaced_or_removed_only_while_it_holds_the_bytes_expected() {
        let f = fixture();
        let dir = open_memory(&f.memory, false).unwrap().unwrap();
        f.write("n.md", "mine");
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(
            f.memory.join("n.md"),
            std::fs::Permissions::from_mode(0o644),
        )
        .unwrap();
        assert!(!replace_at(&dir, "n.md", &sha256_hex(b"other"), "ours").unwrap());
        assert!(!remove_at(&dir, "n.md", &sha256_hex(b"other")).unwrap());
        assert_eq!(f.read("n.md").unwrap(), "mine");
        assert!(replace_at(&dir, "n.md", &sha256_hex(b"mine"), "ours").unwrap());
        assert_eq!(f.read("n.md").unwrap(), "ours");
        let mode = std::fs::metadata(f.memory.join("n.md"))
            .unwrap()
            .permissions()
            .mode();
        assert_eq!(mode & 0o777, 0o644);
        // A link is never written through, nor removed.
        std::fs::write(f.root.join("elsewhere.md"), "ours").unwrap();
        std::os::unix::fs::symlink(f.root.join("elsewhere.md"), f.memory.join("l.md")).unwrap();
        assert!(replace_at(&dir, "l.md", &sha256_hex(b"ours"), "x").is_err());
        assert!(remove_at(&dir, "l.md", &sha256_hex(b"ours")).is_err());
        assert_eq!(
            std::fs::read_to_string(f.root.join("elsewhere.md")).unwrap(),
            "ours"
        );
        assert!(remove_at(&dir, "n.md", &sha256_hex(b"ours")).unwrap());
        assert!(f.read("n.md").is_none());
        let left: Vec<_> = std::fs::read_dir(&f.memory)
            .unwrap()
            .flatten()
            .map(|e| e.file_name().to_string_lossy().to_string())
            .filter(|name| name.starts_with('.'))
            .collect();
        assert!(left.is_empty(), "{left:?}");
    }

    #[test]
    fn with_the_writes_turned_off_nothing_is_written() {
        let f = fixture();
        f.unchecked("project_a.md", "a", "A.");
        let (note, index) = (f.read("project_a.md"), f.read("MEMORY.md"));
        let dir = open_memory(&f.memory, false).unwrap().unwrap();
        let applied = apply(
            &dir,
            &f.memory,
            "web",
            &f.store,
            &[
                add("project_b.md", "b", "B."),
                Operation::Remove {
                    source: "c1".into(),
                    file: "project_a.md".into(),
                },
            ],
            &sources(&f.root),
            "2026-11-30",
            &|_| false,
        )
        .unwrap();
        assert_eq!(
            applied,
            Applied {
                writes_off: true,
                ..Default::default()
            }
        );
        assert_eq!((f.read("project_a.md"), f.read("MEMORY.md")), (note, index));
        assert!(f.read("project_b.md").is_none());
    }

    #[test]
    fn notes_that_repeat_are_merged_into_one() {
        let f = fixture();
        f.unchecked("project_a.md", "deploy", "Staging first.");
        f.unchecked(
            "project_b.md",
            "deploy order",
            "Deploy to staging before production.",
        );
        let applied = f.run(&[
            Operation::Correct {
                source: "c1".into(),
                file: "project_a.md".into(),
                note: note("deploy", "Deploy to staging, then production."),
            },
            Operation::Remove {
                source: "c1".into(),
                file: "project_b.md".into(),
            },
        ]);
        assert_eq!((applied.corrected.len(), applied.removed.len()), (1, 1));
        assert_eq!(
            f.read("MEMORY.md").unwrap(),
            "- [deploy](project_a.md) — about deploy\n"
        );
        let a = f.read("project_a.md").unwrap();
        assert!(
            a.contains("Deploy to staging, then production.") && a.contains("date: \"2026-11-30\"")
        );
    }

    #[test]
    fn a_line_quoted_in_code_is_never_changed() {
        let f = fixture();
        f.unchecked("project_a.md", "a", "A.");
        let line = "- [a](project_a.md) — about a (not checked yet)";
        let index = f.read("MEMORY.md").unwrap();
        let quoted = format!("{index}Example:\n````\n```\n{line}\n```\n````\n");
        f.write("MEMORY.md", &quoted);
        // Its only live line is Chauffeur's: removed; the one in the example stays.
        let applied = f.run(&[Operation::Remove {
            source: "c1".into(),
            file: "project_a.md".into(),
        }]);
        assert_eq!(applied.removed, ["project_a.md"]);
        assert_eq!(
            f.read("MEMORY.md").unwrap(),
            format!("Example:\n````\n```\n{line}\n```\n````\n")
        );
    }

    #[test]
    fn an_index_is_never_grown_past_what_claude_code_loads() {
        // Fewer bytes, more UTF-16 units: still longer as Claude Code counts it.
        assert!(grows(&"é".repeat(10), &"e".repeat(15)));
        assert!(!grows(&"e".repeat(15), &"é".repeat(10)));
        assert!(grows("a", "a\nb"));
    }

    #[test]
    fn the_copy_within_minutes_never_brings_back_a_removed_notes_name() {
        let f = fixture();
        f.unchecked("project_a.md", "a", "A.");
        f.run(&[Operation::Remove {
            source: "c1".into(),
            file: "project_a.md".into(),
        }]);
        let source = f.root.join("ws-memory");
        std::fs::write(
            source.join("project_again.md"),
            "---\nname: a\ndescription: about a\nmetadata:\n  type: project\n---\n\nA again.\n",
        )
        .unwrap();
        let repos = [Repo {
            name: "web".into(),
            worktree: f.root.join("ws").join("web"),
            memory: Some(f.memory.clone()),
        }];
        let origin = Origin {
            workspace: "fix-login",
            chat: "chat-2",
            date: "2026-11-30",
        };
        let copied = crate::memory_notes::copy_notes(&source, &repos, &origin, &f.store, &|_| true);
        assert!(copied.is_empty());
        assert!(f.read("project_again.md").is_none());
    }

    #[test]
    fn the_copy_within_minutes_gives_no_line_to_a_note_the_user_edited() {
        let f = fixture();
        f.unchecked("project_a.md", "a", "A.");
        let edited = f.read("project_a.md").unwrap().replace("A.", "Mine now.");
        f.write("project_a.md", &edited);
        f.write("MEMORY.md", "");
        let repos = [Repo {
            name: "web".into(),
            worktree: f.root.join("ws").join("web"),
            memory: Some(f.memory.clone()),
        }];
        let origin = Origin {
            workspace: "fix-login",
            chat: "chat-1",
            date: "2026-11-29",
        };
        crate::memory_notes::copy_notes(
            &f.root.join("ws-memory"),
            &repos,
            &origin,
            &f.store,
            &|_| true,
        );
        assert_eq!(f.read("MEMORY.md").unwrap(), "");
    }

    #[test]
    fn a_correction_never_pushes_a_line_of_the_users_out_of_what_claude_code_loads() {
        let f = fixture();
        f.unchecked("project_a.md", "a", "A.");
        let index = f.read("MEMORY.md").unwrap();
        // The user's lines after Chauffeur's, up to a few units under the 25,000 loaded.
        let mut full = index.clone();
        let line = format!("- mine {}\n", "é".repeat(140));
        while full.encode_utf16().count() + line.encode_utf16().count() <= 24_995 {
            full.push_str(&line);
        }
        let left = 24_995 - full.encode_utf16().count();
        full.push_str(&format!("- {}\n", "x".repeat(left - 3)));
        // Every line of the user's is loaded now.
        assert!(within_budget(&full));
        f.write("MEMORY.md", &full);
        let longer = NewNote {
            description: "a description long enough to push the last line out".into(),
            ..note("a", "A, corrected.")
        };
        let applied = f.run(&[Operation::Correct {
            source: "c1".into(),
            file: "project_a.md".into(),
            note: longer,
        }]);
        assert!(applied.corrected.is_empty(), "{applied:?}");
        assert_eq!(f.read("MEMORY.md").unwrap(), full);
    }

    #[test]
    fn a_workspace_named_like_a_repo_says_nothing_of_what_a_note_is_about() {
        let f = fixture();
        let dir = open_memory(&f.memory, false).unwrap().unwrap();
        let sources = vec![Source {
            id: "c1".into(),
            chat: "chat-1".into(),
            workspace: "web-core".into(),
            this: repo(&f.root, "web-core"),
            others: vec![repo(&f.root, "api")],
        }];
        let applied = apply(
            &dir,
            &f.memory,
            "web",
            &f.store,
            &[add(
                "project_api.md",
                "api",
                "In repo api, `make build` builds the server.",
            )],
            &sources,
            "2026-11-30",
            &|_| true,
        )
        .unwrap();
        assert!(applied.added.is_empty(), "{applied:?}");
    }

    #[test]
    fn a_note_the_user_links_by_reference_is_left_alone() {
        let f = fixture();
        f.unchecked("project_a.md", "a", "A.");
        let note = f.read("project_a.md").unwrap();
        let index = "- [Deployment][deploy]\n\n[deploy]:\n   ./project_a.md\n";
        f.write("MEMORY.md", index);
        let applied = f.run(&[Operation::Remove {
            source: "c1".into(),
            file: "project_a.md".into(),
        }]);
        assert_eq!(applied.refused.len(), 1, "{applied:?}");
        assert_eq!(f.read("project_a.md").unwrap(), note);
        assert_eq!(f.read("MEMORY.md").unwrap(), index);
    }

    #[test]
    fn an_older_note_is_not_adopted_when_two_chats_could_have_copied_it() {
        let f = fixture();
        f.unchecked("project_a.md", "a", "A.");
        let recorded = chrono::Local
            .with_ymd_and_hms(2026, 11, 29, 12, 0, 0)
            .unwrap()
            .with_timezone(&chrono::Utc);
        let at = |seconds: i64| {
            (recorded - chrono::Duration::seconds(seconds))
                .to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
        };
        let ended = r#"{"event":{"scope":"chat","event":{"type":"turn_ended"}}}"#;
        f.store
            .with(|c| {
                c.execute(
                    "UPDATE memory_notes_written SET sha256 = NULL, line = NULL, want_line = NULL, name = NULL, at = ?1",
                    [recorded.to_rfc3339()],
                )?;
                c.execute_batch(
                    "INSERT INTO workspaces(id,slug,path,branch,state,created_at) VALUES ('w','fix-login','/tmp/w','b','archived','old');
                     INSERT INTO chats(id,workspace_id,agent,permission_mode,status,created_at) VALUES ('chat-1','w','claude','auto','closed','old');
                     INSERT INTO workspaces(id,slug,path,branch,state,created_at) VALUES ('v','other','/tmp/v','b','archived','old');
                     INSERT INTO chats(id,workspace_id,agent,permission_mode,status,created_at) VALUES ('chat-2','v','claude','auto','closed','old');",
                )?;
                // Both ended a turn in the minutes before the copy was recorded, in two workspaces.
                for (chat, seconds) in [("chat-1", 2), ("chat-2", 180)] {
                    c.execute(
                        "INSERT INTO events(ts,workspace_id,chat_id,payload) VALUES (?1,'w',?2,?3)",
                        rusqlite::params![at(seconds), chat, ended],
                    )?;
                }
                Ok(())
            })
            .unwrap();
        let note = f.read("project_a.md").unwrap();
        let applied = f.run(&[Operation::Remove {
            source: "c1".into(),
            file: "project_a.md".into(),
        }]);
        assert!(applied.removed.is_empty(), "{applied:?}");
        assert_eq!(f.state("project_a.md"), "user");
        assert_eq!(f.read("project_a.md").unwrap(), note);
    }

    #[test]
    fn a_reference_whose_destination_is_on_the_next_line_links_the_note_too() {
        let index = "- [Deployment][deploy]\n\n[deploy]:\n   ./project_a.md\n";
        assert!(linked(Some(index), "project_a.md"));
        assert!(!linked(
            Some("[deploy]:\n\n./project_a.md\n"),
            "project_a.md"
        ));
    }
}
