//! The notes a workspace's Claude chats save in its own auto memory, copied within minutes to the
//! memory Claude Code keeps for the clone of the repo they are about, marked as not checked yet
//! (docs/adr/memory-in-the-agents-own-files.md, "Within minutes").
//!
//! This step only ever adds: a note is copied once, as a new file, and its line appended to the
//! repo's `MEMORY.md`. It never replaces, edits nor removes a file, a copy of its own included:
//! correcting copies is the night's pass. So a terminal session writing the same folder at the
//! same moment can at worst drop Chauffeur's line, which the next look appends again, and never
//! loses anything of its own.
//!
//! When in doubt it does not copy: the note waits for the night's pass, which reads with a model.

use std::collections::HashSet;
use std::ffi::CString;
use std::fs::{File, OpenOptions};
use std::io::{self, Read, Write};
use std::os::fd::{AsRawFd, FromRawFd};
use std::os::unix::fs::{FileExt, MetadataExt, OpenOptionsExt};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{LazyLock, Mutex};

use anyhow::{Context, bail};
use regex::Regex;
use yaml_rust2::{Yaml, YamlLoader};

use crate::store::Store;

/// The index Claude Code keeps beside the notes of a memory folder.
pub(crate) const INDEX: &str = "MEMORY.md";
/// Held by whatever writes a repo's memory, the copies within minutes and the night's pass: two
/// writers of the daemon never interleave their reads and writes of one folder.
pub(crate) static WRITING: Mutex<()> = Mutex::new(());
const NOT_CHECKED: &str = "(not checked yet)";
/// What Claude Code loads of an index, counted as `clone-memory.ts` counts it (lines of the
/// trimmed text, UTF-16 code units): a line past it is never read.
const INDEX_LINES: usize = 200;
const INDEX_CHARS: usize = 25_000;
/// A note or an index larger than this is not one an agent wrote: left alone.
const MAX_BYTES: u64 = 256 * 1024;

/// A repo of the workspace, as the notes may be copied to it.
#[derive(Clone, Debug)]
pub struct Repo {
    /// Chauffeur's name of the repo.
    pub name: String,
    /// The workspace's worktree of it: a note naming a path inside it is about the repo.
    pub worktree: PathBuf,
    /// The memory folder Claude Code keeps for its clone; none without a clone.
    pub memory: Option<PathBuf>,
}

/// Where the notes of a look come from, as each copy says.
pub struct Origin<'a> {
    pub workspace: &'a str,
    pub chat: &'a str,
    /// The day of the copy, `YYYY-MM-DD`.
    pub date: &'a str,
}

/// A note of a memory folder, as its frontmatter says.
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct Note {
    pub(crate) name: String,
    pub(crate) description: String,
    /// `metadata.type`.
    pub(crate) kind: String,
    pub(crate) body: String,
    /// `metadata.written_by: Chauffeur`.
    pub(crate) by_chauffeur: bool,
    /// `metadata.workspace`: the workspace a copy of Chauffeur's came from.
    pub(crate) workspace: Option<String>,
    /// `metadata.chat` and `metadata.date` of a copy of Chauffeur's.
    pub(crate) chat: Option<String>,
    pub(crate) date: Option<String>,
    /// `metadata.checked: true`.
    pub(crate) checked: bool,
    /// Every field of the frontmatter as YAML decodes it, `key: value` a line: what is published,
    /// escapes undone, for the secret check.
    pub(crate) fields: String,
}

/// The workspace's memory folder and its repos', from the sidecar's answer to `memory.folders`
/// asked for the workspace folder, then for each repo's clone in the order of `repos`; none
/// unless it answers for every folder asked and names the workspace's.
pub fn with_folders(
    repos: Vec<(String, PathBuf)>,
    folders: Vec<Option<String>>,
) -> Option<(PathBuf, Vec<Repo>)> {
    if folders.len() != repos.len() + 1 {
        return None;
    }
    let mut folders = folders.into_iter();
    let source = PathBuf::from(folders.next()??);
    let repos = repos
        .into_iter()
        .zip(folders)
        .map(|((name, worktree), memory)| Repo {
            name,
            worktree,
            memory: memory.map(PathBuf::from),
        })
        .collect();
    Some((source, repos))
}

/// Copies the notes of the workspace's memory folder `source` not copied yet to the memory of
/// the repo each is about, in the repos `writes_on` allows when it writes, and gives back their
/// line to the copies whose line the index lost. Returns the notes copied, as `(repo, file)`.
pub fn copy_notes(
    source: &Path,
    repos: &[Repo],
    origin: &Origin,
    store: &Store,
    writes_on: &dyn Fn(&str) -> bool,
) -> Vec<(String, String)> {
    // One look at a time: two chats ending a turn together would both append a note's line.
    let _one = WRITING.lock().unwrap();
    let Ok(entries) = std::fs::read_dir(source) else {
        return Vec::new();
    };
    let mut files: Vec<String> = entries
        .flatten()
        // Not following a link, nor reading a FIFO.
        .filter(|entry| entry.file_type().is_ok_and(|kind| kind.is_file()))
        .filter_map(|entry| entry.file_name().into_string().ok())
        // `memory.md` is the index itself on a volume that ignores case.
        .filter(|file| !file.eq_ignore_ascii_case(INDEX) && plain_file_name(file))
        .collect();
    files.sort();
    let shared = shared_folders(source, repos);
    for repo in &shared {
        tracing::warn!(
            repo,
            "the repo's memory folder is also another repo's or the workspace's: nothing is written there"
        );
    }
    let mut copied = Vec::new();
    for file in files {
        match copy_note(source, &file, repos, &shared, origin, store, writes_on) {
            Ok(Some(repo)) => copied.push((repo, file)),
            Ok(None) => {}
            Err(error) => {
                tracing::warn!(
                    error = format!("{error:#}"),
                    file,
                    "a memory note was not copied to its repo's memory"
                );
            }
        }
    }
    copied
}

/// Copies one note when it should be, or gives its copy back its line; the repo it was copied
/// to, if it was. An error says why it was not.
fn copy_note(
    source: &Path,
    file: &str,
    repos: &[Repo],
    shared: &HashSet<&str>,
    origin: &Origin,
    store: &Store,
    writes_on: &dyn Fn(&str) -> bool,
) -> anyhow::Result<Option<String>> {
    let path = source.join(file);
    let Some(text) = read_regular(&path)? else {
        return Ok(None);
    };
    let Some(note) = parse(&text).filter(|note| !note.by_chauffeur && copyable(note, &text, file))
    else {
        return Ok(None);
    };
    let Some(repo) = repo_of(&text, repos) else {
        return Ok(None);
    };
    let Some(memory) = repo.memory.as_deref() else {
        return Ok(None);
    };
    if !writes_on(&repo.name) || shared.contains(repo.name.as_str()) {
        return Ok(None);
    }
    let from = path.display().to_string();
    let recorded = store.memory_note(&repo.name, file)?;
    if recorded.as_ref().is_some_and(|(other, _)| *other != from) {
        // Another workspace's note of the same file: the night's pass merges them.
        return Ok(None);
    }
    let dir = open_memory(memory, false)?;
    let read = |name: &str| match &dir {
        Some(dir) => read_at(dir, name).with_context(|| {
            format!("{name} in the repo's memory is not a regular file of text of its own")
        }),
        None => Ok(None),
    };
    let there = read(file)?;
    let index = read(INDEX)?;
    if let (Some(there), Some(dir)) = (there, &dir) {
        // Whatever it says of itself now: a note Chauffeur wrote whose bytes are not what it wrote
        // is the user's from now on.
        if let Some(record) = store
            .memory_notes_of(&repo.name)?
            .into_iter()
            .find(|record| record.file == file && record.done && record.state == "chauffeur")
            && record
                .sha256
                .as_deref()
                .is_some_and(|sha| sha != sha256_hex(there.as_bytes()))
        {
            store.give_memory_note_to_user(&repo.name, file)?;
        }
        // A copy of this workspace's is Chauffeur's: adopted, its line given back if the index
        // lost it. Any other file of that name is someone else's.
        if let Some(copy) = parse(&there).filter(|copy| {
            copy.by_chauffeur
                && copy.workspace.as_deref() == Some(origin.workspace)
                && copyable(copy, &there, file)
        }) {
            if recorded.as_ref().is_none_or(|(_, done)| !done) {
                store.finish_memory_note(&repo.name, file, &from)?;
            }
            let line = index_line(file, &copy, false);
            // Once checked, or the user's, its line is the night's pass's business.
            // Still exactly what Chauffeur wrote: an edited copy is the user's, its line theirs.
            let rendered = match (&copy.chat, &copy.date) {
                (Some(chat), Some(date)) => {
                    let origin = Origin {
                        workspace: origin.workspace,
                        chat,
                        date,
                    };
                    render(&note, &origin, false) == there
                }
                _ => false,
            };
            let record = store
                .memory_notes_of(&repo.name)?
                .into_iter()
                .find(|record| record.file == file && record.done && record.state == "chauffeur");
            let ours = record.as_ref().is_some_and(|record| match &record.sha256 {
                Some(sha) => *sha == sha256_hex(there.as_bytes()),
                // Not recorded yet: exactly what is rendered from its note.
                None => rendered,
            });
            if record.is_some() && !ours {
                // Edited since Chauffeur wrote it: the user's from now on, as the night's pass
                // would find it.
                store.give_memory_note_to_user(&repo.name, file)?;
            }
            if ours
                && !copy.checked
                && !linked(index.as_deref(), file)
                && within_budget(&with_line(index.as_deref(), &line))
                && writes_on(&repo.name)
            {
                append_at(dir, index.as_deref(), &line)
                    .context("could not append to the repo's MEMORY.md")?;
            }
        }
        return Ok(None);
    }
    if recorded.is_some() {
        // Gone: deleted by the user, or a write cut short. Never written again.
        return Ok(None);
    }
    // A note Chauffeur wrote here once, removed or deleted since, never comes back under another
    // file name either.
    let named_before = store.memory_notes_of(&repo.name)?.iter().any(|record| {
        record
            .names()
            .any(|name| name.eq_ignore_ascii_case(&note.name))
    });
    if named_before
        || linked(index.as_deref(), file)
        || dir
            .as_ref()
            .is_some_and(|dir| taken(memory, dir, file, &note.name))
    {
        return Ok(None);
    }
    let line = index_line(file, &note, false);
    if !within_budget(&with_line(index.as_deref(), &line)) {
        bail!(
            "the repo's MEMORY.md is at the size Claude Code loads: a line added would never be read"
        );
    }
    let text = render(&note, origin, false);
    // Everything published is checked, what Chauffeur adds to the note (its origin) included.
    if looks_secret(&text) {
        return Ok(None);
    }
    // Read again at the last moment: the user may have turned the writes off meanwhile.
    if !writes_on(&repo.name) {
        return Ok(None);
    }
    // Recorded first: a copy made, then lost with the record, could otherwise come back after the
    // user deleted it.
    store.intend_memory_note(&repo.name, file, &from)?;
    let created = open_memory(memory, true).and_then(|dir| {
        let dir = dir.context("the memory folder could not be made")?;
        create_at(&dir, file, &text)?;
        Ok(dir)
    });
    let dir = match created {
        Ok(dir) => dir,
        Err(error) => {
            // Nothing was created: the note may be copied at a later look.
            store.clear_memory_note(&repo.name, file)?;
            return Err(error).context("the copy was not created");
        }
    };
    store.finish_memory_note(&repo.name, file, &from)?;
    // Recorded before the line is appended: whatever happens to the line, the note is known as
    // Chauffeur's by its bytes.
    store.set_memory_note_bytes(
        &repo.name,
        file,
        &sha256_hex(text.as_bytes()),
        Some(&line),
        Some(&line),
        &note.name,
    )?;
    // Lost, the line is appended again at the next look.
    append_at(&dir, index.as_deref(), &line).context("could not append to the repo's MEMORY.md")?;
    Ok(Some(repo.name.clone()))
}

/// Whether a note is one to copy: a lasting fact, nothing in it or in its file name like a
/// credential, and a name an index line can hold.
pub(crate) fn copyable(note: &Note, text: &str, file: &str) -> bool {
    matches!(note.kind.as_str(), "project" | "reference")
        && ![text, &note.fields, &note.body, file]
            .into_iter()
            .any(looks_secret)
        // A label a Markdown link holds as it is: `\` before its `]` would escape it.
        && !note.name.contains(['[', ']', '\\'])
}

/// A note's frontmatter, read as YAML, and its body; none for a file whose frontmatter is not one
/// mapping with `name` and `description` as one-line strings and `metadata` a mapping whose
/// `type` is one. Only `metadata.type`, `metadata.written_by` and `metadata.workspace` are read.
pub(crate) fn parse(text: &str) -> Option<Note> {
    let text = text.replace("\r\n", "\n");
    let rest = text.strip_prefix("---\n")?;
    let (head, body) = rest
        .split_once("\n---\n")
        .or_else(|| rest.strip_suffix("\n---").map(|head| (head, "")))?;
    let docs = YamlLoader::load_from_str(head).ok()?;
    let [doc @ Yaml::Hash(_)] = docs.as_slice() else {
        return None;
    };
    let metadata = &doc["metadata"];
    if !matches!(metadata, Yaml::Hash(_)) {
        return None;
    }
    let line = |value: &Yaml| {
        value
            .as_str()
            .filter(|value| !value.trim().is_empty() && !value.contains(char::is_control))
            .map(str::to_string)
    };
    Some(Note {
        name: line(&doc["name"])?,
        description: line(&doc["description"])?,
        kind: line(&metadata["type"])?,
        body: body.trim().to_string(),
        by_chauffeur: metadata["written_by"].as_str() == Some("Chauffeur"),
        workspace: metadata["workspace"].as_str().map(str::to_string),
        chat: metadata["chat"].as_str().map(str::to_string),
        date: metadata["date"].as_str().map(str::to_string),
        checked: metadata["checked"].as_bool() == Some(true),
        fields: {
            let mut fields = String::new();
            decoded_fields(doc, "", &mut fields);
            fields
        },
    })
}

/// The fields under `yaml` as `key: value` lines, values decoded.
fn decoded_fields(yaml: &Yaml, key: &str, out: &mut String) {
    let scalar = |yaml: &Yaml| match yaml {
        Yaml::String(value) | Yaml::Real(value) => Some(value.clone()),
        Yaml::Integer(value) => Some(value.to_string()),
        Yaml::Boolean(value) => Some(value.to_string()),
        _ => None,
    };
    match yaml {
        Yaml::Hash(map) => {
            for (field, value) in map {
                decoded_fields(value, &scalar(field).unwrap_or_default(), out);
            }
        }
        Yaml::Array(items) => {
            for item in items {
                decoded_fields(item, key, out);
            }
        }
        value => {
            if let Some(value) = scalar(value) {
                for line in value.lines() {
                    out.push_str(&format!("{key}: {line}\n"));
                }
            }
        }
    }
}

/// A YAML string holding `value` as it is.
fn quoted(value: &str) -> String {
    format!("\"{}\"", value.replace('\\', "\\\\").replace('"', "\\\""))
}

/// A note as Chauffeur writes it, saying it wrote it, where from, when, and whether it was checked.
pub(crate) fn render(note: &Note, origin: &Origin, checked: bool) -> String {
    format!(
        "---\nname: {}\ndescription: {}\nmetadata:\n  type: {}\n  written_by: Chauffeur\n  workspace: {}\n  chat: {}\n  date: {}\n  checked: {checked}\n---\n\n{}\n",
        quoted(&note.name),
        quoted(&note.description),
        note.kind,
        quoted(origin.workspace),
        quoted(origin.chat),
        quoted(origin.date),
        note.body
    )
}

/// The line of a note of Chauffeur's in its repo's index, from its own name and description,
/// said not checked yet until it is.
pub(crate) fn index_line(file: &str, note: &Note, checked: bool) -> String {
    let line = format!("- [{}]({file}) — {}", note.name, note.description);
    if checked {
        line
    } else {
        format!("{line} {NOT_CHECKED}")
    }
}

/// Whether a line of the index already links to the file (`](name.md)`, `](./name.md)`), whoever
/// wrote it; a mention in code is not a link.
pub(crate) fn linked(index: Option<&str>, file: &str) -> bool {
    let Some(index) = index else {
        return false;
    };
    // Every form Markdown gives a link's destination: `(file)`, `(./file)`, `(<file>)`, and any
    // of them followed by a title.
    let Ok(link) = Regex::new(&format!(
        r#"\]\(\s*(?:<\s*)?(?:\./)?{}(?:\s*>)?(?:\s+["'(][^)]*)?\s*\)"#,
        regex::escape(file)
    )) else {
        return true;
    };
    // A reference definition (`[deploy]: ./file`) links it as well.
    let Ok(reference) = Regex::new(&format!(
        r#"^ {{0,3}}\[[^\]]+\]:\s*(?:<\s*)?(?:\./)?{}(?:\s*>)?(?:\s|$)"#,
        regex::escape(file)
    )) else {
        return true;
    };
    // Its destination may also be on the line after the label (`[deploy]:`, then the file).
    let Ok(label) = Regex::new(r"^ {0,3}\[[^\]]+\]:\s*$") else {
        return true;
    };
    let Ok(destination) = Regex::new(&format!(
        r#"^\s*(?:<\s*)?(?:\./)?{}(?:\s*>)?(?:\s|$)"#,
        regex::escape(file)
    )) else {
        return true;
    };
    let lines: Vec<&str> = index.lines().collect();
    let code = in_code(&lines);
    lines.iter().enumerate().any(|(at, line)| {
        if code[at] {
            return false;
        }
        let outside_code: String = line.split('`').step_by(2).collect();
        link.is_match(&outside_code)
            || reference.is_match(line)
            || (label.is_match(line)
                && lines
                    .get(at + 1)
                    .is_some_and(|next| !code[at + 1] && destination.is_match(next)))
    })
}

/// For each line, whether it is part of a fenced code block, as Markdown reads one: a fence of
/// three or more backticks or tildes opens it, and only a fence of the same character, at least
/// as long, with nothing after it, closes it. An unclosed fence runs to the end.
pub(crate) fn in_code(lines: &[&str]) -> Vec<bool> {
    let fence = |line: &str| {
        let trimmed = line.trim_start_matches(' ');
        if line.len() - trimmed.len() > 3 {
            return None;
        }
        let mark = trimmed.chars().next().filter(|c| *c == '`' || *c == '~')?;
        let length = trimmed.chars().take_while(|c| *c == mark).count();
        (length >= 3).then(|| (mark, length, trimmed[length..].trim().is_empty()))
    };
    let mut open: Option<(char, usize)> = None;
    lines
        .iter()
        .map(|line| match (open, fence(line)) {
            (None, Some((mark, length, _))) => {
                open = Some((mark, length));
                true
            }
            (Some((mark, length)), Some((closing, at_least, bare)))
                if closing == mark && at_least >= length && bare =>
            {
                open = None;
                true
            }
            (Some(_), _) => true,
            (None, None) => false,
        })
        .collect()
}

/// The index once `line` is appended, as `append_at` appends it.
pub(crate) fn with_line(index: Option<&str>, line: &str) -> String {
    let index = index.unwrap_or_default();
    let eol = if index.contains("\r\n") { "\r\n" } else { "\n" };
    let lead = if index.is_empty() || index.ends_with('\n') {
        ""
    } else {
        eol
    };
    format!("{index}{lead}{line}{eol}")
}

/// Whether Claude Code loads the whole index, counted as `clone-memory.ts` counts it.
pub(crate) fn within_budget(index: &str) -> bool {
    let loaded = index.trim();
    loaded.split('\n').count() <= INDEX_LINES && loaded.encode_utf16().count() <= INDEX_CHARS
}

/// Whether the memory folder already has a file of that name, whatever its case (one name on a
/// volume that ignores it), or a note of that name.
fn taken(memory: &Path, dir: &File, file: &str, name: &str) -> bool {
    let Ok(entries) = std::fs::read_dir(memory) else {
        return true;
    };
    entries
        .flatten()
        .filter_map(|entry| entry.file_name().into_string().ok())
        .any(|there| {
            there.eq_ignore_ascii_case(file)
                || read_at(dir, &there)
                    .ok()
                    .flatten()
                    .and_then(|text| parse(&text))
                    .is_some_and(|note| note.name == name)
        })
}

/// A file name a Markdown link holds as it is: letters, digits, `-`, `_`, `.`, ending in `.md`.
pub(crate) fn plain_file_name(file: &str) -> bool {
    file.ends_with(".md")
        && !file.starts_with('.')
        && file
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
}

/// The memory folder, opened as the descriptor every read and write in it goes through, so that a
/// folder swapped after it was opened cannot redirect them. The clone's folder under `projects/`
/// and `memory/` are opened without following a link: one there (to another repo's memory, maybe)
/// is refused. The folders above, Claude Code's, are the user's to place. None while it does not
/// exist, unless `create`.
pub(crate) fn open_memory(memory: &Path, create: bool) -> anyhow::Result<Option<File>> {
    let key = memory
        .parent()
        .context("a memory folder without its clone's")?;
    let projects = key.parent().context("a clone's folder outside projects/")?;
    let name = |path: &Path| {
        path.file_name()
            .and_then(|name| name.to_str())
            .map(str::to_string)
            .context("a folder without a name")
    };
    if create {
        std::fs::create_dir_all(projects)?;
    }
    let projects = match OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_DIRECTORY)
        .open(projects)
    {
        Ok(projects) => projects,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error.into()),
    };
    let refused = |dir: &Path| {
        format!(
            "{} is a symbolic link or not a folder: nothing is written through it",
            dir.display()
        )
    };
    let Some(key_dir) = folder_at(&projects, &name(key)?, create).with_context(|| refused(key))?
    else {
        return Ok(None);
    };
    folder_at(&key_dir, &name(memory)?, create).with_context(|| refused(memory))
}

pub(crate) fn c_name(name: &str) -> io::Result<CString> {
    CString::new(name).map_err(|_| io::Error::other("a file name with a NUL"))
}

/// Opens `name` in the folder `dir`, never following a link.
pub(crate) fn open_at(
    dir: &File,
    name: &str,
    flags: libc::c_int,
    mode: libc::c_uint,
) -> io::Result<File> {
    let name = c_name(name)?;
    // SAFETY: `name` is a NUL-terminated string that outlives the call.
    let fd = unsafe {
        libc::openat(
            dir.as_raw_fd(),
            name.as_ptr(),
            flags | libc::O_NOFOLLOW | libc::O_CLOEXEC,
            mode,
        )
    };
    if fd < 0 {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: a descriptor just opened, owned by nothing else.
    Ok(unsafe { File::from_raw_fd(fd) })
}

/// The folder `name` in `dir`, not through a link; made when missing with `create`.
fn folder_at(dir: &File, name: &str, create: bool) -> io::Result<Option<File>> {
    let open = || open_at(dir, name, libc::O_RDONLY | libc::O_DIRECTORY, 0);
    match open() {
        Ok(folder) => Ok(Some(folder)),
        Err(error) if error.kind() == io::ErrorKind::NotFound && create => {
            let c = c_name(name)?;
            // SAFETY: `c` is a NUL-terminated string that outlives the call.
            if unsafe { libc::mkdirat(dir.as_raw_fd(), c.as_ptr(), 0o755) } < 0 {
                let error = io::Error::last_os_error();
                if error.kind() != io::ErrorKind::AlreadyExists {
                    return Err(error);
                }
            }
            open().map(Some)
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error),
    }
}

/// Refuses what is not a regular file of a note's size with no other name: a file hard-linked
/// elsewhere would change with it.
pub(crate) fn checked(file: &File) -> io::Result<u64> {
    let meta = file.metadata()?;
    if !meta.is_file() || meta.len() > MAX_BYTES {
        return Err(io::Error::other("not a regular file of a note's size"));
    }
    if meta.nlink() != 1 {
        return Err(io::Error::other(
            "a hard link to another file: writing it would change that file too",
        ));
    }
    Ok(meta.len())
}

/// The text of `name` in the memory folder; none when there is none.
pub(crate) fn read_at(dir: &File, name: &str) -> io::Result<Option<String>> {
    let file = match open_at(dir, name, libc::O_RDONLY | libc::O_NONBLOCK, 0) {
        Ok(file) => file,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error),
    };
    checked(&file)?;
    let mut bytes = Vec::new();
    file.take(MAX_BYTES + 1).read_to_end(&mut bytes)?;
    String::from_utf8(bytes)
        .map(Some)
        .map_err(|_| io::Error::new(io::ErrorKind::InvalidData, "not UTF-8 text"))
}

/// The folders a repo of the workspace shares with another, or with the workspace.
pub(crate) fn shared_folders<'r>(source: &Path, repos: &'r [Repo]) -> HashSet<&'r str> {
    let identity = |path: &Path| path.canonicalize().unwrap_or_else(|_| path.to_path_buf());
    let source = identity(source);
    let folders: Vec<(&str, PathBuf)> = repos
        .iter()
        .filter_map(|repo| Some((repo.name.as_str(), identity(repo.memory.as_deref()?))))
        .collect();
    folders
        .iter()
        .filter(|(name, folder)| {
            *folder == source
                || folders
                    .iter()
                    .any(|(other, theirs)| other != name && theirs == folder)
        })
        .map(|(name, _)| *name)
        .collect()
}

/// A regular file's text, never through a link nor blocking on a FIFO; none when there is none.
/// Anything else (a folder, a link, bytes that are not UTF-8, a huge file) is an error.
pub(crate) fn read_regular(path: &Path) -> io::Result<Option<String>> {
    let file = match OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)
    {
        Ok(file) => file,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error),
    };
    let meta = file.metadata()?;
    if !meta.is_file() || meta.len() > MAX_BYTES {
        return Err(io::Error::other(format!(
            "{} is not a regular file of a note's size",
            path.display()
        )));
    }
    let mut bytes = Vec::new();
    file.take(MAX_BYTES + 1).read_to_end(&mut bytes)?;
    String::from_utf8(bytes)
        .map(Some)
        .map_err(|_| io::Error::new(io::ErrorKind::InvalidData, "not UTF-8 text"))
}

/// Creates `name` in the memory folder with `text`, only where no file is: written whole and
/// synced in a hidden temporary file of the folder, then hard-linked to its name, which fails if
/// anything has it. A reader sees no file, then the whole one; never a part. The file is the
/// user's alone (0600). Nothing existing is replaced, nor its mode changed; only the temporary
/// file, made here, is removed.
pub(crate) fn create_at(dir: &File, name: &str, text: &str) -> io::Result<()> {
    let temp = temp_name();
    let mut file = open_at(
        dir,
        &temp,
        libc::O_WRONLY | libc::O_CREAT | libc::O_EXCL,
        // Private, as Claude Code's own memory files: no other account reads what is learned.
        0o600,
    )?;
    let (from, to) = (c_name(&temp)?, c_name(name)?);
    let linked = file
        .write_all(text.as_bytes())
        .and_then(|()| file.sync_all())
        .and_then(|()| {
            // SAFETY: both names are NUL-terminated strings that outlive the call.
            let done = unsafe {
                libc::linkat(
                    dir.as_raw_fd(),
                    from.as_ptr(),
                    dir.as_raw_fd(),
                    to.as_ptr(),
                    0,
                )
            };
            if done < 0 {
                Err(io::Error::last_os_error())
            } else {
                Ok(())
            }
        });
    // SAFETY: `from` names the temporary file created exclusively above.
    unsafe { libc::unlinkat(dir.as_raw_fd(), from.as_ptr(), 0) };
    linked
}

/// Appends `line` to the index with one write in append mode, after a line break when the file
/// does not end with one (`read`, the index as read, says its line endings); a missing index is
/// created as `create_at` creates a note. What is in the file is never rewritten, whatever was
/// added to it since it was read, and an index with another name (a hard link) is refused.
pub(crate) fn append_at(dir: &File, read: Option<&str>, line: &str) -> io::Result<()> {
    let eol = if read.is_some_and(|read| read.contains("\r\n")) {
        "\r\n"
    } else {
        "\n"
    };
    let file = match open_at(
        dir,
        INDEX,
        libc::O_RDWR | libc::O_APPEND | libc::O_NONBLOCK,
        0,
    ) {
        Ok(file) => file,
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            return create_at(dir, INDEX, &format!("{line}{eol}"));
        }
        Err(error) => return Err(error),
    };
    let len = checked(&file)?;
    let mut last = [0u8; 1];
    let lead = len > 0 && file.read_at(&mut last, len - 1)? == 1 && last[0] != b'\n';
    let text = format!("{}{line}{eol}", if lead { eol } else { "" });
    (&file).write_all(text.as_bytes())
}

/// The SHA-256 of `bytes`, in hexadecimal: what the daemon keeps of a note it wrote.
pub(crate) fn sha256_hex(bytes: &[u8]) -> String {
    use sha2::Digest;
    sha2::Sha256::digest(bytes)
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

/// A name of the memory folder no one else uses, for a file made or moved aside here.
fn temp_name() -> String {
    static MADE: AtomicU64 = AtomicU64::new(0);
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |since| since.subsec_nanos());
    format!(
        ".chauffeur-{}-{nanos}-{}",
        std::process::id(),
        MADE.fetch_add(1, Ordering::Relaxed)
    )
}

/// The bytes of `name` in `dir` as a note's or an index's must be to be written over: a regular
/// file of that size, with no other name, never through a link. None when there is no such file.
fn bytes_at(dir: &File, name: &str) -> io::Result<Option<(Vec<u8>, u32)>> {
    let file = match open_at(dir, name, libc::O_RDONLY | libc::O_NONBLOCK, 0) {
        Ok(file) => file,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error),
    };
    checked(&file)?;
    let mode = file.metadata()?.mode() & 0o777;
    let mut bytes = Vec::new();
    file.take(MAX_BYTES + 1).read_to_end(&mut bytes)?;
    Ok(Some((bytes, mode)))
}

/// Exchanges two names of the folder in one step: no reader ever finds neither.
fn swap_at(dir: &File, a: &str, b: &str) -> io::Result<()> {
    let (a, b) = (c_name(a)?, c_name(b)?);
    #[cfg(target_os = "macos")]
    // SAFETY: both names are NUL-terminated strings that outlive the call.
    let done = unsafe {
        libc::renameatx_np(
            dir.as_raw_fd(),
            a.as_ptr(),
            dir.as_raw_fd(),
            b.as_ptr(),
            libc::RENAME_SWAP,
        )
    };
    #[cfg(target_os = "linux")]
    // SAFETY: both names are NUL-terminated strings that outlive the call; 2 is RENAME_EXCHANGE.
    let done = unsafe {
        libc::syscall(
            libc::SYS_renameat2,
            dir.as_raw_fd(),
            a.as_ptr(),
            dir.as_raw_fd(),
            b.as_ptr(),
            2,
        ) as libc::c_int
    };
    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    let done = {
        let _ = (dir, a, b);
        return Err(io::Error::from(io::ErrorKind::Unsupported));
    };
    if done < 0 {
        Err(io::Error::last_os_error())
    } else {
        Ok(())
    }
}

fn unlink_at(dir: &File, name: &str) -> io::Result<()> {
    let name = c_name(name)?;
    // SAFETY: `name` is a NUL-terminated string that outlives the call.
    if unsafe { libc::unlinkat(dir.as_raw_fd(), name.as_ptr(), 0) } < 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

fn link_at(dir: &File, from: &str, to: &str) -> io::Result<()> {
    let (from, to) = (c_name(from)?, c_name(to)?);
    // SAFETY: both names are NUL-terminated strings that outlive the call.
    if unsafe {
        libc::linkat(
            dir.as_raw_fd(),
            from.as_ptr(),
            dir.as_raw_fd(),
            to.as_ptr(),
            0,
        )
    } < 0
    {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

/// Something of someone else's that a write moved aside and could not put back under its name
/// (another file took the name meanwhile): kept beside it, under a name of its own, never removed.
fn keep_aside(dir: &File, moved: &str, name: &str) {
    let kept = format!("{name}.kept-by-chauffeur{}", temp_name());
    match link_at(dir, moved, &kept) {
        Ok(()) => {
            let _ = unlink_at(dir, moved);
            tracing::warn!(
                file = name,
                kept,
                "a file changed while Chauffeur wrote it: its earlier bytes are kept beside it"
            );
        }
        Err(error) => {
            tracing::warn!(%error, file = name, moved, "a file changed while Chauffeur wrote it: its earlier bytes are kept under a hidden name")
        }
    }
}

/// Replaces `name` with `text` only if it still holds the bytes whose SHA-256 is `expected`.
/// Written whole and synced in a temporary file, which is then exchanged with `name` in one step;
/// the file moved out is read again on its own descriptor, and put back if it was not exactly
/// those bytes, so a change made before the exchange is never lost. Keeps the file's mode.
/// `Ok(false)`: it was not those bytes, or not a file of its own; nothing changed.
pub(crate) fn replace_at(dir: &File, name: &str, expected: &str, text: &str) -> io::Result<bool> {
    let Some((bytes, mode)) = bytes_at(dir, name)? else {
        return Ok(false);
    };
    if sha256_hex(&bytes) != expected {
        return Ok(false);
    }
    let temp = temp_name();
    let mut file = open_at(
        dir,
        &temp,
        libc::O_WRONLY | libc::O_CREAT | libc::O_EXCL,
        0o600,
    )?;
    let written = file
        .set_permissions(std::os::unix::fs::PermissionsExt::from_mode(mode))
        .and_then(|()| file.write_all(text.as_bytes()))
        .and_then(|()| file.sync_all())
        .and_then(|()| swap_at(dir, &temp, name));
    if let Err(error) = written {
        let _ = unlink_at(dir, &temp);
        return Err(error);
    }
    // `temp` now names what `name` held at the exchange.
    let moved = bytes_at(dir, &temp).ok().flatten();
    if moved.is_some_and(|(bytes, _)| sha256_hex(&bytes) == expected) {
        unlink_at(dir, &temp)?;
        return Ok(true);
    }
    // Changed between the check and the exchange: theirs goes back, unless someone wrote `name`
    // again since, whose newer bytes stay there; the earlier ones are then kept beside it.
    let ours_there = bytes_at(dir, name)
        .ok()
        .flatten()
        .is_some_and(|(bytes, _)| bytes == text.as_bytes());
    if !ours_there {
        keep_aside(dir, &temp, name);
        return Ok(false);
    }
    swap_at(dir, &temp, name)?;
    match bytes_at(dir, &temp) {
        Ok(Some((bytes, _))) if bytes == text.as_bytes() => {
            let _ = unlink_at(dir, &temp);
        }
        _ => keep_aside(dir, &temp, name),
    }
    Ok(false)
}

/// Removes `name` only if it still holds the bytes whose SHA-256 is `expected`: moved aside in
/// one step, read again there on its own descriptor, and put back if it was not those bytes.
/// `Ok(false)`: it was not, or there is none; nothing removed.
pub(crate) fn remove_at(dir: &File, name: &str, expected: &str) -> io::Result<bool> {
    let Some((bytes, _)) = bytes_at(dir, name)? else {
        return Ok(false);
    };
    if sha256_hex(&bytes) != expected {
        return Ok(false);
    }
    let aside = temp_name();
    let (from, to) = (c_name(name)?, c_name(&aside)?);
    // SAFETY: both names are NUL-terminated strings that outlive the call.
    if unsafe { libc::renameat(dir.as_raw_fd(), from.as_ptr(), dir.as_raw_fd(), to.as_ptr()) } < 0 {
        return Err(io::Error::last_os_error());
    }
    let moved = bytes_at(dir, &aside).ok().flatten();
    if moved.is_some_and(|(bytes, _)| sha256_hex(&bytes) == expected) {
        unlink_at(dir, &aside)?;
        return Ok(true);
    }
    match link_at(dir, &aside, name) {
        Ok(()) => {
            let _ = unlink_at(dir, &aside);
        }
        Err(_) => keep_aside(dir, &aside, name),
    }
    Ok(false)
}

/// The repo a note is about: the workspace's only repo, else the one repo it names; none when it
/// names none or several.
pub(crate) fn repo_of<'r>(text: &str, repos: &'r [Repo]) -> Option<&'r Repo> {
    if let [only] = repos {
        return Some(only);
    }
    // Through a link, a path with `..` may lead into any repo, and the names in it say nothing:
    // the note waits for the night's pass.
    if text
        .split(ends_path)
        .any(|token| token.contains('/') && token.split('/').any(|part| part == ".."))
    {
        return None;
    }
    let mut named = repos.iter().filter(|repo| names(text, repo));
    match (named.next(), named.next()) {
        (Some(repo), None) => Some(repo),
        _ => None,
    }
}

/// Whether a note names the repo: a path inside its worktree (absolute or from the worktree's
/// folder, without `..`: a link inside a worktree may lead anywhere), or the repo's name where it can only be the repo's: a name of its own
/// kind (`chauffeur-core`), in code (`` `api` ``), or as "repo api" / "api repo". A plain word such
/// as "api" in a sentence is not enough.
pub(crate) fn names(text: &str, repo: &Repo) -> bool {
    let short = repo.name.rsplit('/').next().unwrap_or(&repo.name);
    let folder = repo.worktree.file_name().and_then(|folder| folder.to_str());
    let worktree = repo.worktree.display().to_string();
    absolute_paths(text)
        .iter()
        .any(|path| *path == worktree || path.starts_with(&format!("{worktree}/")))
        || folder.is_some_and(|folder| has_relative_path(text, folder))
        || [repo.name.as_str(), short]
            .into_iter()
            .any(|name| called(text, name))
}

/// The characters a path written in a note ends before.
fn ends_path(c: char) -> bool {
    c.is_whitespace() || "`\"'()<>[]{},;".contains(c)
}

/// The absolute paths written in `text`, `.` parts dropped; a path with `..` is left out, not
/// resolved: through a link it may lead into another repo.
fn absolute_paths(text: &str) -> Vec<String> {
    let mut paths = Vec::new();
    for (at, _) in text.match_indices('/') {
        let starts = text[..at]
            .chars()
            .next_back()
            .is_none_or(|c| ends_path(c) || c == ':');
        if !starts {
            continue;
        }
        let token: String = text[at..].chars().take_while(|c| !ends_path(*c)).collect();
        let token = token.trim_end_matches(['.', ':', '!', '?']);
        if token.split('/').any(|part| part == "..") {
            continue;
        }
        let parts: Vec<&str> = token
            .split('/')
            .filter(|part| !part.is_empty() && *part != ".")
            .collect();
        paths.push(format!("/{}", parts.join("/")));
    }
    paths
}

/// Whether `text` holds a path from the worktree's folder (`alpha/src/main.rs`, `alpha/README.md`)
/// that stays inside it.
fn has_relative_path(text: &str, folder: &str) -> bool {
    let start = format!("{folder}/");
    text.match_indices(&start).any(|(at, _)| {
        let starts = text[..at]
            .chars()
            .next_back()
            .is_none_or(|c| ends_path(c) || c == ':');
        let rest: String = text[at + start.len()..]
            .chars()
            .take_while(|c| !ends_path(*c))
            .collect();
        let rest = rest.trim_end_matches(['.', ':', '!', '?']);
        starts
            && (rest.contains('/') || rest.contains('.'))
            && !rest.split('/').any(|part| part == "..")
    })
}

fn called(text: &str, name: &str) -> bool {
    if name.is_empty() {
        return false;
    }
    if !name.chars().all(|c| c.is_ascii_alphabetic()) && has_word(text, name) {
        return true;
    }
    let name = regex::escape(name);
    Regex::new(&format!(
        r"(?i)(?:\brepo(?:sitory)?\s+`?{name}`?(?:[^A-Za-z0-9_-]|$)|(?:^|[^A-Za-z0-9_-])`?{name}`?\s+repo(?:sitory)?\b|`{name}`)"
    ))
    .is_ok_and(|called| called.is_match(text))
}

/// Whether `word` is in `text`, whatever its case, not as a part of a longer name.
fn has_word(text: &str, word: &str) -> bool {
    let (text, word) = (text.to_lowercase(), word.to_lowercase());
    let part = |c: char| c.is_alphanumeric() || c == '-' || c == '_';
    text.match_indices(&word).any(|(at, _)| {
        !text[..at].chars().next_back().is_some_and(part)
            && !text[at + word.len()..].chars().next().is_some_and(part)
    })
}

/// Whether a note seems to hold a credential: a key of a known form, a bearer token, a private
/// key, a URL with a password, or a value given to a key named like a password, passphrase,
/// secret, token or key, unless it is plainly not one. Not a perfect detector: a note refused
/// wrongly only waits for the night's pass.
pub(crate) fn looks_secret(text: &str) -> bool {
    static FORMS: LazyLock<Vec<Regex>> = LazyLock::new(|| {
        [
            r"gh[pousr]_[A-Za-z0-9]{16,}",
            r"github_pat_[A-Za-z0-9_]{16,}",
            r"glpat-[A-Za-z0-9_-]{16,}",
            r"lin_(?:api|oauth)_[A-Za-z0-9]{16,}",
            r"xox[abeoprs]-[A-Za-z0-9-]{8,}",
            r"xapp-[A-Za-z0-9-]{16,}",
            r"sk-[A-Za-z0-9_-]{16,}",
            r"[sr]k_live_[A-Za-z0-9]{16,}",
            r"npm_[A-Za-z0-9]{30,}",
            r"AIza[A-Za-z0-9_-]{30,}",
            r"(?:AKIA|ASIA)[0-9A-Z]{16}",
            r"eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]+",
            r"(?i)\bbearer\s+[A-Za-z0-9._~+/=-]{16,}",
            r"-----BEGIN [A-Z ]*PRIVATE KEY-----",
            r"(?i)\b[a-z][a-z0-9+.-]*://[^/\s:@]+:[^/\s@]+@",
        ]
        .into_iter()
        .map(|pattern| Regex::new(pattern).expect("a valid pattern"))
        .collect()
    });
    static KEY: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r#"([A-Za-z][A-Za-z0-9_.-]*)["']?[ \t]*[:=][ \t]*"#).expect("a valid pattern")
    });
    FORMS.iter().any(|form| form.is_match(text))
        || text.lines().any(|line| {
            // From each key's end, so that a value holding another key (`description: TOKEN=…`)
            // is read too.
            let mut from = 0;
            while let Some(set) = KEY.captures_at(line, from) {
                let key = &set[1];
                let value = &line[set.get(0).expect("a match").end()..];
                if let Some(kind) = secret_key(key)
                    && is_value(value, kind)
                {
                    return true;
                }
                from = set.get(1).expect("a key").end();
            }
            false
        })
}

/// What a key named for a secret holds.
#[derive(Clone, Copy, PartialEq)]
enum SecretKey {
    /// A password, passphrase, PIN or secret: a number is one too.
    Word,
    /// A token or a key: a number is a setting (`max_tokens: 4096`).
    Token,
}

/// What a key is named for, by its words: `AWS_SECRET_ACCESS_KEY`, `apiKey`, `db.password`, `PIN`.
fn secret_key(key: &str) -> Option<SecretKey> {
    let mut words: Vec<String> = Vec::new();
    let mut word = String::new();
    let mut previous_lower = false;
    for c in key.chars() {
        if (!c.is_ascii_alphanumeric() || (c.is_ascii_uppercase() && previous_lower))
            && !word.is_empty()
        {
            words.push(std::mem::take(&mut word));
        }
        if c.is_ascii_alphanumeric() {
            word.push(c.to_ascii_lowercase());
        }
        previous_lower = c.is_ascii_lowercase() || c.is_ascii_digit();
    }
    words.push(word);
    let named = |names: &[&str]| words.iter().any(|word| names.contains(&word.as_str()));
    if named(&[
        "password",
        "passwd",
        "pwd",
        "passphrase",
        "passcode",
        "pin",
        "secret",
        "secrets",
        "credential",
        "credentials",
    ]) {
        Some(SecretKey::Word)
    } else if named(&["token", "tokens", "key", "keys", "apikey"]) {
        Some(SecretKey::Token)
    } else {
        None
    }
}

/// Whether what follows a secret's key is a value, not plainly something else: nothing, a
/// placeholder, a path, a URL without credentials, a setting's number, or a word that says where
/// or whether it is (`required`, `see the vault`).
fn is_value(rest: &str, kind: SecretKey) -> bool {
    const NOT_VALUES: &[&str] = &[
        "required", "optional", "none", "null", "nil", "true", "false", "yes", "no", "unset",
        "empty", "redacted", "hidden", "see", "in", "is", "are", "was", "from", "the", "a", "an",
        "stored", "kept", "lives", "set", "via", "never", "not", "only", "rotate", "rotated",
        "ask", "read", "use", "and", "or", "to",
    ];
    static URL: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"^[a-z][a-z0-9+.-]*://[^\s@]*$").expect("a valid pattern"));
    let rest = rest.trim();
    let (value, quoted) = match rest.chars().next() {
        Some(quote @ ('"' | '\'')) => match rest[1..].find(quote) {
            Some(end) => (&rest[1..=end], true),
            None => (&rest[1..], true),
        },
        _ => (rest.trim_end_matches([',', ';']), false),
    };
    let value = value.trim();
    let first = value.split_whitespace().next().unwrap_or_default();
    let number = !value.is_empty()
        && value
            .chars()
            .all(|c| c.is_ascii_digit() || matches!(c, '.' | '_'));
    let path =
        (value.starts_with(['/', '~']) || value.starts_with("./") || value.starts_with("../"))
            && !value.contains(char::is_whitespace);
    !(value.is_empty()
        || value.starts_with(['<', '$', '{', '%'])
        || value.chars().all(|c| matches!(c, '*' | 'x' | 'X'))
        || path
        || URL.is_match(value)
        || (number && kind == SecretKey::Token)
        || (!quoted && NOT_VALUES.contains(&first.to_lowercase().trim_end_matches(['.', ',']))))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;
    use std::sync::Arc;

    const ORIGIN: Origin = Origin {
        workspace: "fix-login",
        chat: "chat-1",
        date: "2026-11-29",
    };

    struct Fixture {
        _temp: tempfile::TempDir,
        source: PathBuf,
        root: PathBuf,
        store: Store,
    }

    fn fixture() -> Fixture {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        let source = root.join("workspace-memory");
        std::fs::create_dir_all(&source).unwrap();
        Fixture {
            store: Store::open(&root.join("chauffeur.db")).unwrap(),
            root,
            source,
            _temp: temp,
        }
    }

    impl Fixture {
        fn repo(&self, name: &str) -> Repo {
            let folder = name.rsplit('/').next().unwrap();
            Repo {
                name: name.to_string(),
                worktree: self.root.join("ws").join(folder),
                memory: Some(self.root.join("projects").join(folder).join("memory")),
            }
        }

        fn note(&self, file: &str, kind: &str, body: &str) {
            let name = file.trim_end_matches(".md");
            std::fs::write(
                self.source.join(file),
                format!(
                    "---\nname: {name}\ndescription: about {name}\nmetadata:\n  type: {kind}\n---\n\n{body}\n"
                ),
            )
            .unwrap();
        }

        fn copy(&self, repos: &[Repo]) -> Vec<(String, String)> {
            copy_notes(&self.source, repos, &ORIGIN, &self.store, &|_| true)
        }

        /// The daemon stopped and started again: its store read back from disk.
        fn restart(&mut self) {
            self.store = Store::open(&self.root.join("chauffeur.db")).unwrap();
        }

        fn from(&self, file: &str) -> String {
            self.source.join(file).display().to_string()
        }
    }

    fn memory(repo: &Repo) -> &Path {
        repo.memory.as_deref().unwrap()
    }

    fn read(repo: &Repo, file: &str) -> Option<String> {
        std::fs::read_to_string(memory(repo).join(file)).ok()
    }

    fn seed(repo: &Repo, file: &str, bytes: &[u8]) {
        std::fs::create_dir_all(memory(repo)).unwrap();
        std::fs::write(memory(repo).join(file), bytes).unwrap();
    }

    fn folder(path: &Path) -> File {
        File::open(path).unwrap()
    }

    fn line(name: &str) -> String {
        format!("- [{name}]({name}.md) — about {name} (not checked yet)")
    }

    #[test]
    fn a_lasting_fact_is_copied_once_saying_who_wrote_it_and_not_checked_yet() {
        let f = fixture();
        let web = f.repo("web");
        f.note("project_deploys.md", "project", "Staging deploys first.");
        f.note("reference_board.md", "reference", "Bugs are on the board.");
        f.note("user_lang.md", "user", "Answer in French.");
        f.note("feedback_tests.md", "feedback", "Run the tests first.");

        assert_eq!(
            f.copy(std::slice::from_ref(&web)),
            [
                ("web".to_string(), "project_deploys.md".to_string()),
                ("web".to_string(), "reference_board.md".to_string()),
            ]
        );
        assert_eq!(
            read(&web, "project_deploys.md").unwrap(),
            "---\nname: \"project_deploys\"\ndescription: \"about project_deploys\"\nmetadata:\n  type: project\n  written_by: Chauffeur\n  workspace: \"fix-login\"\n  chat: \"chat-1\"\n  date: \"2026-11-29\"\n  checked: false\n---\n\nStaging deploys first.\n"
        );
        assert_eq!(
            read(&web, "MEMORY.md").unwrap(),
            format!("{}\n{}\n", line("project_deploys"), line("reference_board"))
        );
        assert!(read(&web, "user_lang.md").is_none());
        assert!(read(&web, "feedback_tests.md").is_none());
        assert!(f.copy(std::slice::from_ref(&web)).is_empty());
    }

    #[test]
    fn a_copy_is_never_changed_when_its_note_changes() {
        let f = fixture();
        let web = f.repo("web");
        f.note("project_a.md", "project", "Staging first.");
        f.copy(std::slice::from_ref(&web));
        let (copy, index) = (read(&web, "project_a.md"), read(&web, "MEMORY.md"));
        f.note("project_a.md", "project", "Canary first.");
        assert!(f.copy(std::slice::from_ref(&web)).is_empty());
        assert_eq!(
            (read(&web, "project_a.md"), read(&web, "MEMORY.md")),
            (copy, index)
        );
    }

    #[test]
    fn a_terminal_note_is_never_overwritten_nor_removed_whenever_it_was_made() {
        let f = fixture();
        let web = f.repo("web");
        let theirs =
            "---\nname: deploys\ndescription: mine\nmetadata:\n  type: project\n---\n\nMine.\n";
        // Made before the look: same file name, or same note name.
        seed(&web, "project_deploys.md", theirs.as_bytes());
        f.note("project_deploys.md", "project", "Staging first.");
        std::fs::write(
            f.source.join("other.md"),
            "---\nname: deploys\ndescription: d\nmetadata:\n  type: project\n---\nX\n",
        )
        .unwrap();
        assert!(f.copy(std::slice::from_ref(&web)).is_empty());
        assert_eq!(read(&web, "project_deploys.md").unwrap(), theirs);
        assert!(read(&web, "other.md").is_none());
        // Made between the look's check and its write: the creation fails and leaves it.
        let path = f.root.join("raced.md");
        std::fs::write(&path, theirs).unwrap();
        assert_eq!(
            create_at(&folder(&f.root), "raced.md", "ours")
                .unwrap_err()
                .kind(),
            io::ErrorKind::AlreadyExists
        );
        assert_eq!(std::fs::read_to_string(&path).unwrap(), theirs);
        // Made in place of a copy afterwards: never touched, even when the copy's note changes.
        f.note("project_ci.md", "project", "CI is slow.");
        f.copy(std::slice::from_ref(&web));
        std::fs::write(memory(&web).join("project_ci.md"), theirs).unwrap();
        f.note("project_ci.md", "project", "CI is fast now.");
        f.copy(std::slice::from_ref(&web));
        assert_eq!(read(&web, "project_ci.md").unwrap(), theirs);
        // No temporary file is left behind.
        let left = std::fs::read_dir(memory(&web))
            .unwrap()
            .flatten()
            .filter(|entry| {
                entry
                    .file_name()
                    .to_string_lossy()
                    .starts_with(".chauffeur-")
            })
            .count();
        assert_eq!(left, 0);
    }

    #[test]
    fn an_index_changed_at_any_point_keeps_every_line_it_had() {
        let f = fixture();
        let web = f.repo("web");
        f.note("project_a.md", "project", "A.");
        // Its bytes and line endings, a last line without its break included.
        for (before, after) in [
            (
                "# Memory\r\n- [Ci](ci.md) — slow\r\n\r\n",
                format!(
                    "# Memory\r\n- [Ci](ci.md) — slow\r\n\r\n{}\r\n",
                    line("project_a")
                ),
            ),
            (
                "- [Ci](ci.md) — slow",
                format!("- [Ci](ci.md) — slow\n{}\n", line("project_a")),
            ),
        ] {
            let _ = std::fs::remove_dir_all(memory(&web));
            let store = Store::open_in_memory().unwrap();
            seed(&web, "MEMORY.md", before.as_bytes());
            copy_notes(
                &f.source,
                std::slice::from_ref(&web),
                &ORIGIN,
                &store,
                &|_| true,
            );
            assert_eq!(read(&web, "MEMORY.md").unwrap(), after);
        }
        // Changed between the read and the append: what it holds then stays, the line after it.
        let path = f.root.join("MEMORY.md");
        std::fs::write(&path, "- one\n").unwrap();
        let read_then = std::fs::read_to_string(&path).unwrap();
        std::fs::write(&path, "- one\n- two, from a terminal").unwrap();
        append_at(&folder(&f.root), Some(&read_then), "- ours").unwrap();
        assert_eq!(
            std::fs::read_to_string(&path).unwrap(),
            "- one\n- two, from a terminal\n- ours\n"
        );
        // Created meanwhile where it was missing: left as it is.
        let missing = f.root.join("NEW.md");
        std::fs::write(&missing, "- theirs\n").unwrap();
        assert!(create_at(&folder(&f.root), "NEW.md", "- ours\n").is_err());
        assert_eq!(std::fs::read_to_string(&missing).unwrap(), "- theirs\n");
    }

    #[test]
    fn a_copy_whose_line_the_index_lost_gets_it_back() {
        let f = fixture();
        let web = f.repo("web");
        f.note("project_a.md", "project", "A.");
        f.copy(std::slice::from_ref(&web));
        // A terminal session saved the index without it.
        seed(&web, "MEMORY.md", b"- [Ci](ci.md) - slow\n");
        assert!(f.copy(std::slice::from_ref(&web)).is_empty());
        assert_eq!(
            read(&web, "MEMORY.md").unwrap(),
            format!("- [Ci](ci.md) - slow\n{}\n", line("project_a"))
        );
        // The index removed: made again with the line.
        std::fs::remove_file(memory(&web).join("MEMORY.md")).unwrap();
        f.copy(std::slice::from_ref(&web));
        assert_eq!(
            read(&web, "MEMORY.md").unwrap(),
            format!("{}\n", line("project_a"))
        );
        // A line of the user's pointing to it counts: nothing appended.
        seed(&web, "MEMORY.md", b"- [A, mine](project_a.md)\n");
        f.copy(std::slice::from_ref(&web));
        assert_eq!(
            read(&web, "MEMORY.md").unwrap(),
            "- [A, mine](project_a.md)\n"
        );
    }

    #[test]
    fn a_failed_creation_lets_a_later_look_copy_the_note_across_a_restart() {
        let mut f = fixture();
        let web = f.repo("web");
        f.note("project_a.md", "project", "A.");
        std::fs::create_dir_all(memory(&web)).unwrap();
        std::fs::set_permissions(memory(&web), std::fs::Permissions::from_mode(0o500)).unwrap();
        assert!(f.copy(std::slice::from_ref(&web)).is_empty());
        std::fs::set_permissions(memory(&web), std::fs::Permissions::from_mode(0o700)).unwrap();
        assert_eq!(f.store.memory_note("web", "project_a.md").unwrap(), None);
        f.restart();
        assert_eq!(f.copy(std::slice::from_ref(&web)).len(), 1);
        assert!(read(&web, "project_a.md").is_some());
    }

    #[test]
    fn a_write_cut_short_by_a_stopped_daemon_counts_as_deleted_across_a_restart() {
        let mut f = fixture();
        let web = f.repo("web");
        f.note("project_a.md", "project", "A.");
        f.store
            .intend_memory_note("web", "project_a.md", &f.from("project_a.md"))
            .unwrap();
        f.restart();
        assert!(f.copy(std::slice::from_ref(&web)).is_empty());
        assert!(read(&web, "project_a.md").is_none());
    }

    #[test]
    fn a_copy_of_this_workspaces_found_on_disk_is_adopted_across_a_restart() {
        let mut f = fixture();
        let web = f.repo("web");
        f.note("project_a.md", "project", "A.");
        // Created, then the daemon stopped before it appended the line and recorded it done.
        f.store
            .intend_memory_note("web", "project_a.md", &f.from("project_a.md"))
            .unwrap();
        let note = parse(&std::fs::read_to_string(f.source.join("project_a.md")).unwrap()).unwrap();
        seed(
            &web,
            "project_a.md",
            render(&note, &ORIGIN, false).as_bytes(),
        );
        f.restart();
        assert!(f.copy(std::slice::from_ref(&web)).is_empty());
        assert_eq!(
            read(&web, "MEMORY.md").unwrap(),
            format!("{}\n", line("project_a"))
        );
        assert_eq!(
            f.store.memory_note("web", "project_a.md").unwrap(),
            Some((f.from("project_a.md"), true))
        );
        // Then deleted by the user: never again.
        std::fs::remove_file(memory(&web).join("project_a.md")).unwrap();
        f.restart();
        f.copy(std::slice::from_ref(&web));
        assert!(read(&web, "project_a.md").is_none());
        // Another workspace's copy of that file name is not adopted.
        std::fs::write(
            f.source.join("project_b.md"),
            "---\nname: project_b\ndescription: about project_b\nmetadata:\n  type: project\n---\nB.\n",
        )
        .unwrap();
        let b = parse(&std::fs::read_to_string(f.source.join("project_b.md")).unwrap()).unwrap();
        let elsewhere = Origin {
            workspace: "elsewhere",
            ..ORIGIN
        };
        seed(
            &web,
            "project_b.md",
            render(&b, &elsewhere, false).as_bytes(),
        );
        f.copy(std::slice::from_ref(&web));
        assert!(!read(&web, "MEMORY.md").unwrap().contains("project_b"));
        assert_eq!(f.store.memory_note("web", "project_b.md").unwrap(), None);
    }

    #[test]
    fn an_index_that_cannot_be_read_as_text_stops_the_copy_and_is_never_written() {
        let f = fixture();
        let web = f.repo("web");
        f.note("project_a.md", "project", "A.");
        let garbled = b"- [Ci](ci.md) \xff\xfe slow\n";
        seed(&web, "MEMORY.md", garbled);
        assert!(f.copy(std::slice::from_ref(&web)).is_empty());
        assert_eq!(
            std::fs::read(memory(&web).join("MEMORY.md")).unwrap(),
            garbled
        );
        assert!(read(&web, "project_a.md").is_none());

        std::fs::remove_file(memory(&web).join("MEMORY.md")).unwrap();
        std::fs::create_dir(memory(&web).join("MEMORY.md")).unwrap();
        assert!(f.copy(std::slice::from_ref(&web)).is_empty());
        assert!(read(&web, "project_a.md").is_none());

        std::fs::remove_dir(memory(&web).join("MEMORY.md")).unwrap();
        let elsewhere = f.root.join("elsewhere.md");
        std::fs::write(&elsewhere, "- mine\n").unwrap();
        std::os::unix::fs::symlink(&elsewhere, memory(&web).join("MEMORY.md")).unwrap();
        assert!(f.copy(std::slice::from_ref(&web)).is_empty());
        assert_eq!(std::fs::read_to_string(&elsewhere).unwrap(), "- mine\n");
        assert!(read(&web, "project_a.md").is_none());
    }

    #[test]
    fn nothing_is_written_through_a_link_nor_into_a_folder_two_repos_share() {
        let f = fixture();
        let api = f.repo("api");
        std::fs::create_dir_all(memory(&api)).unwrap();
        f.note(
            "project_a.md",
            "project",
            "The `web` repo builds with Vite.",
        );
        let web = f.repo("web");

        std::fs::create_dir_all(memory(&web).parent().unwrap()).unwrap();
        std::os::unix::fs::symlink(memory(&api), memory(&web)).unwrap();
        assert!(f.copy(&[f.repo("web"), f.repo("api")]).is_empty());
        assert!(std::fs::read_dir(memory(&api)).unwrap().next().is_none());

        std::fs::remove_dir_all(memory(&web).parent().unwrap()).unwrap();
        std::os::unix::fs::symlink(
            memory(&api).parent().unwrap(),
            memory(&web).parent().unwrap(),
        )
        .unwrap();
        assert!(f.copy(&[f.repo("web"), f.repo("api")]).is_empty());
        assert!(std::fs::read_dir(memory(&api)).unwrap().next().is_none());

        let mut web = f.repo("web");
        web.memory = api.memory.clone();
        assert!(f.copy(&[web, f.repo("api")]).is_empty());
        assert!(std::fs::read_dir(memory(&api)).unwrap().next().is_none());
    }

    #[test]
    fn another_workspaces_note_of_the_same_file_is_left_for_the_nights_pass() {
        let f = fixture();
        let web = f.repo("web");
        f.note("project_deploys.md", "project", "Staging first.");
        f.copy(std::slice::from_ref(&web));
        let other = f.root.join("other-workspace");
        std::fs::create_dir_all(&other).unwrap();
        std::fs::write(
            other.join("project_deploys.md"),
            "---\nname: project_deploys\ndescription: d\nmetadata:\n  type: project\n---\nProd first.\n",
        )
        .unwrap();
        assert!(
            copy_notes(
                &other,
                std::slice::from_ref(&web),
                &ORIGIN,
                &f.store,
                &|_| true
            )
            .is_empty()
        );
        assert!(
            read(&web, "project_deploys.md")
                .unwrap()
                .ends_with("Staging first.\n")
        );
    }

    #[test]
    fn an_index_at_its_limit_as_claude_code_counts_it_gets_no_line_and_the_note_waits() {
        let f = fixture();
        let web = f.repo("web");
        let full: String = (0..200)
            .map(|i| format!("- [n{i}](n{i}.md) — x\n"))
            .collect();
        seed(&web, "MEMORY.md", full.as_bytes());
        f.note("project_a.md", "project", "A.");
        assert!(f.copy(std::slice::from_ref(&web)).is_empty());
        assert_eq!(read(&web, "MEMORY.md").unwrap(), full);
        assert!(read(&web, "project_a.md").is_none());

        // An index Chauffeur would create, counted in UTF-16 code units: 12,600 characters
        // here, 25,200 units.
        let g = fixture();
        let web = g.repo("web");
        std::fs::write(
            g.source.join("project_b.md"),
            format!(
                "---\nname: b\ndescription: {}\nmetadata:\n  type: project\n---\nB.\n",
                "😀".repeat(12_600)
            ),
        )
        .unwrap();
        assert!(g.copy(std::slice::from_ref(&web)).is_empty());
        assert!(read(&web, "MEMORY.md").is_none());
        assert!(read(&web, "project_b.md").is_none());
    }

    #[test]
    fn a_fifo_or_a_file_name_a_markdown_link_cannot_hold_is_left_alone_without_waiting() {
        let f = fixture();
        let web = f.repo("web");
        std::fs::create_dir_all(memory(&web)).unwrap();
        for fifo in [f.source.join("pipe.md"), memory(&web).join("pipe.md")] {
            let path = std::ffi::CString::new(fifo.display().to_string()).unwrap();
            assert_eq!(unsafe { libc::mkfifo(path.as_ptr(), 0o600) }, 0);
        }
        f.note("project_a)b.md", "project", "A.");
        f.note("my note.md", "project", "Spaces.");
        f.note("project_c.md", "project", "C.");
        let (done, waited) = std::sync::mpsc::channel();
        let (source, repo) = (f.source.clone(), f.repo("web"));
        std::thread::spawn(move || {
            let store = Store::open_in_memory().unwrap();
            let _ = done.send(copy_notes(&source, &[repo], &ORIGIN, &store, &|_| true));
        });
        let copied = waited
            .recv_timeout(std::time::Duration::from_secs(10))
            .expect("the look waited on a FIFO");
        assert_eq!(copied, [("web".to_string(), "project_c.md".to_string())]);
    }

    #[test]
    fn the_frontmatter_is_read_as_yaml_at_its_exact_places_or_not_at_all() {
        let note = |head: &str| parse(&format!("---\n{head}\n---\n\nBody.\n"));
        let ok = note("name: n\ndescription: d\nmetadata:\n  type: project\n  originSessionId: x")
            .unwrap();
        assert_eq!((ok.kind.as_str(), ok.by_chauffeur), ("project", false));
        assert_eq!(
            parse("---\r\nname: n\r\ndescription: d\r\nmetadata:\r\n  type: project\r\n---\r\n\r\nBody.\r\n")
                .unwrap()
                .body,
            "Body."
        );
        // A multi-line quoted value hides neither a type nor an owner.
        let folded = note(
            "name: n\ndescription: \"x\n  metadata:\n    type: project\n    written_by: Chauffeur\"\nmetadata:\n  type: feedback",
        )
        .unwrap();
        assert_eq!(
            (folded.kind.as_str(), folded.by_chauffeur),
            ("feedback", false)
        );
        // Under another key, neither is the note's.
        assert_eq!(
            note("name: n\ndescription: d\nmetadata:\n  type: feedback\n  example:\n    type: project")
                .unwrap()
                .kind,
            "feedback"
        );
        assert!(
            !note("name: n\ndescription: d\nmetadata:\n  type: project\n  example:\n    written_by: Chauffeur")
                .unwrap()
                .by_chauffeur
        );
        assert!(
            note("name: n\ndescription: d\nmetadata:\n  type: project\n  written_by: Chauffeur")
                .unwrap()
                .by_chauffeur
        );
        for head in [
            "name: n\ndescription: d\nmetadata:\n  type: project\nmetadata:\n  type: user",
            "name: n\ndescription: d\ntype: project",
            "name: n\ndescription: d\nmetadata: project",
            "name: n\nmetadata:\n  type: project",
            "name: [n]\ndescription: d\nmetadata:\n  type: project",
            "name: n\ndescription: d\nmetadata:\n  type: project\n  bad: [unclosed",
        ] {
            assert!(note(head).is_none(), "{head}");
        }
    }

    #[test]
    fn a_note_that_seems_to_hold_a_secret_is_refused_and_an_ordinary_one_is_not() {
        for secret in [
            "The bot token is xoxb-1234-5678-abcdefgh.",
            "STAGING_PASSWORD=hunter22",
            "api_key: \"a1b2c3d4e5f6\"",
            "Clone with https://bot:s3cret@git.example.com/x.git",
            "-----BEGIN OPENSSH PRIVATE KEY-----",
            "Use ghp_ABCDEFGHIJKLMNOPQRSTUVWX for CI.",
            "Authorization: Bearer abcdefghijklmnop1234",
            "AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMIK7MDENGbPxRfiCYEXAMPLEKEY",
            "passphrase: correcthorsebatterystaple",
            "passphrase: \"correct horse battery staple\"",
            "The door PIN=4821",
            "\"dbPassword\": \"opensesame\"",
            "password: hunter22 for staging",
            "description: CI_TOKEN=Example1234",
        ] {
            assert!(looks_secret(secret), "{secret}");
        }
        for fine in [
            "The API key lives in the keychain, never in the repo.",
            "password: see the team vault",
            "secret: rotate it monthly",
            "Tokens expire after 12 hours.",
            "git@github.com:acme/web.git",
            "password_reset_route=/v2/reset-password",
            "max_tokens: 4096",
            "api_key: required",
            "token_url: https://auth.example.com/token",
            "API_KEY=<your key>",
            "password: ${STAGING_PASSWORD}",
            "Bearer tokens are checked by the gateway.",
        ] {
            assert!(!looks_secret(fine), "{fine}");
        }
        // The file name goes into a path and the index: checked too.
        let f = fixture();
        f.note("ghp_ABCDEFGHIJKLMNOPQRSTUVWX.md", "project", "A.");
        assert!(f.copy(&[f.repo("web")]).is_empty());
    }

    #[test]
    fn the_index_line_is_the_notes_own_never_the_workspaces() {
        let f = fixture();
        let web = f.repo("web");
        f.note("deploy.md", "project", "Deploy from main.");
        std::fs::write(
            f.source.join("MEMORY.md"),
            "- [Deploy](deploy.md) — STAGING_PASSWORD=Example1234\n",
        )
        .unwrap();
        assert_eq!(f.copy(std::slice::from_ref(&web)).len(), 1);
        assert_eq!(
            read(&web, "MEMORY.md").unwrap(),
            format!("{}\n", line("deploy"))
        );
    }

    #[test]
    fn with_several_repos_a_note_goes_to_the_one_it_surely_names_and_else_waits() {
        let f = fixture();
        let mut web = f.repo("acme/web");
        web.worktree = f.root.join("ws").join("web-app");
        let (api, core) = (f.repo("api"), f.repo("chauffeur-core"));
        let path = api.worktree.join("src/main.rs").display().to_string();
        let backup = format!("{}-backup/x.rs", api.worktree.display());
        let around = format!("{}/../web-app/README.md", api.worktree.display());
        for (body, want) in [
            ("The web repo builds with Vite.", Some("acme/web")),
            ("See `api` for the routes.", Some("api")),
            ("The repository api is in Rust.", Some("api")),
            (&*format!("Entry point: {path}."), Some("api")),
            ("Config is in web-app/vite.config.ts.", Some("acme/web")),
            ("chauffeur-core keeps the daemon.", Some("chauffeur-core")),
            (&*format!("Read {around} first."), None),
            ("Read api/../web-app/README.md first.", None),
            ("The API returns 429 when busy.", None),
            (&*format!("Old copy at {backup}."), None),
            ("The webhook and the api-gateway.", None),
            ("The web repo calls the `api`.", None),
            ("The web/mobile split.", None),
        ] {
            let all = [web.clone(), api.clone(), core.clone()];
            assert_eq!(
                repo_of(body, &all).map(|repo| repo.name.as_str()),
                want,
                "{body}"
            );
        }
    }

    #[test]
    fn the_folders_are_taken_only_from_an_answer_for_every_folder_asked() {
        let repos = || {
            vec![
                ("web".to_string(), PathBuf::from("/ws/web")),
                ("api".to_string(), PathBuf::from("/ws/api")),
            ]
        };
        assert!(with_folders(repos(), vec![Some("/m/ws".into()), Some("/m/web".into())]).is_none());
        assert!(with_folders(repos(), vec![None, Some("/m/web".into()), None]).is_none());
        let (source, found) = with_folders(
            repos(),
            vec![Some("/m/ws".into()), None, Some("/m/api".into())],
        )
        .unwrap();
        assert_eq!(source, PathBuf::from("/m/ws"));
        assert!(found[0].memory.is_none());
        assert_eq!(found[1].memory, Some(PathBuf::from("/m/api")));
    }

    #[test]
    fn a_look_writes_nothing_once_the_user_turned_the_writes_off_while_it_ran() {
        let f = fixture();
        let web = f.repo("web");
        f.note("project_a.md", "project", "A.");
        let asked = std::sync::atomic::AtomicUsize::new(0);
        let writes_on = |_: &str| asked.fetch_add(1, std::sync::atomic::Ordering::SeqCst) == 0;
        assert!(
            copy_notes(
                &f.source,
                std::slice::from_ref(&web),
                &ORIGIN,
                &f.store,
                &writes_on
            )
            .is_empty()
        );
        assert!(read(&web, "project_a.md").is_none());
        assert_eq!(f.store.memory_note("web", "project_a.md").unwrap(), None);
    }

    #[test]
    fn two_looks_at_once_copy_the_note_and_its_line_once() {
        let f = fixture();
        f.note("project_a.md", "project", "A.");
        let store = Arc::new(Store::open_in_memory().unwrap());
        let (source, web) = (f.source.clone(), f.repo("web"));
        let looks: Vec<_> = (0..4)
            .map(|_| {
                let (store, source, web) = (store.clone(), source.clone(), web.clone());
                std::thread::spawn(move || {
                    copy_notes(&source, &[web], &ORIGIN, &store, &|_| true).len()
                })
            })
            .collect();
        let copied: usize = looks.into_iter().map(|look| look.join().unwrap()).sum();
        assert_eq!(copied, 1);
        assert_eq!(
            read(&web, "MEMORY.md").unwrap(),
            format!("{}\n", line("project_a"))
        );
    }

    #[test]
    fn an_index_that_is_a_hard_link_to_another_file_is_never_appended_to() {
        let f = fixture();
        let web = f.repo("web");
        let other = f.root.join("other.md");
        std::fs::write(&other, "- someone else's file\n").unwrap();
        std::fs::create_dir_all(memory(&web)).unwrap();
        std::fs::hard_link(&other, memory(&web).join("MEMORY.md")).unwrap();
        f.note("project_a.md", "project", "A.");
        assert!(f.copy(std::slice::from_ref(&web)).is_empty());
        assert_eq!(
            std::fs::read_to_string(&other).unwrap(),
            "- someone else's file\n"
        );
        assert!(read(&web, "project_a.md").is_none());
        // Checked on the descriptor opened, not the path: a link made after the read is refused.
        let dir = folder(memory(&web));
        std::fs::remove_file(memory(&web).join("MEMORY.md")).unwrap();
        std::fs::write(memory(&web).join("MEMORY.md"), "- mine\n").unwrap();
        let read_then = read(&web, "MEMORY.md");
        std::fs::remove_file(&other).unwrap();
        std::fs::hard_link(memory(&web).join("MEMORY.md"), &other).unwrap();
        assert!(append_at(&dir, read_then.as_deref(), "- ours").is_err());
        assert_eq!(std::fs::read_to_string(&other).unwrap(), "- mine\n");
    }

    #[test]
    fn a_memory_folder_swapped_after_it_was_opened_does_not_redirect_a_write() {
        let f = fixture();
        let (web, api) = (f.repo("web"), f.repo("api"));
        std::fs::create_dir_all(memory(&api)).unwrap();
        let dir = open_memory(memory(&web), true).unwrap().unwrap();
        // The folder moved away and a link to another repo's memory put in its place.
        let moved = f.root.join("moved");
        std::fs::rename(memory(&web), &moved).unwrap();
        std::os::unix::fs::symlink(memory(&api), memory(&web)).unwrap();
        create_at(&dir, "project_a.md", "A.\n").unwrap();
        append_at(&dir, None, "- [a](project_a.md)").unwrap();
        assert!(std::fs::read_dir(memory(&api)).unwrap().next().is_none());
        assert_eq!(
            std::fs::read_to_string(moved.join("project_a.md")).unwrap(),
            "A.\n"
        );
        // And the link is refused at the next opening.
        assert!(open_memory(memory(&web), false).is_err());
    }

    #[test]
    fn a_note_that_is_the_index_or_a_taken_name_whatever_the_case_is_left_alone() {
        let f = fixture();
        let web = f.repo("web");
        f.note(
            "memory.md",
            "project",
            "Would be the index on a volume that ignores case.",
        );
        f.note("project_a.md", "project", "A.");
        seed(&web, "Project_A.md", b"- the user's\n");
        assert!(f.copy(std::slice::from_ref(&web)).is_empty());
        assert!(read(&web, "memory.md").is_none());
        assert!(read(&web, "MEMORY.md").is_none());
        assert_eq!(read(&web, "Project_A.md").unwrap(), "- the user's\n");
    }

    #[test]
    fn a_secret_written_with_yaml_escapes_is_found_in_what_would_be_published() {
        let f = fixture();
        let web = f.repo("web");
        std::fs::write(
            f.source.join("project_a.md"),
            "---\nname: a\ndescription: \"\\x67hp_ABCDEFGHIJKLMNOPQRSTUVWX\"\nmetadata:\n  type: project\n---\nA.\n",
        )
        .unwrap();
        let note = parse(&std::fs::read_to_string(f.source.join("project_a.md")).unwrap()).unwrap();
        assert_eq!(note.description, "ghp_ABCDEFGHIJKLMNOPQRSTUVWX");
        std::fs::write(
            f.source.join("project_b.md"),
            "---\nname: b\ndescription: d\nmetadata:\n  type: project\n  extra: \"\\x41KIAABCDEFGHIJKLMNOP\"\n---\nB.\n",
        )
        .unwrap();
        assert!(f.copy(std::slice::from_ref(&web)).is_empty());
        assert!(read(&web, "MEMORY.md").is_none());
    }

    #[test]
    fn a_label_ending_with_a_backslash_is_not_copied() {
        let f = fixture();
        std::fs::write(
            f.source.join("project_a.md"),
            "---\nname: 'a\\'\ndescription: d\nmetadata:\n  type: project\n---\nA.\n",
        )
        .unwrap();
        assert_eq!(
            parse(&std::fs::read_to_string(f.source.join("project_a.md")).unwrap())
                .unwrap()
                .name,
            "a\\"
        );
        assert!(f.copy(&[f.repo("web")]).is_empty());
    }

    #[test]
    fn a_note_published_whose_line_could_not_be_appended_stays_and_gets_it_at_the_next_look() {
        let f = fixture();
        let web = f.repo("web");
        seed(&web, "MEMORY.md", b"- [Ci](ci.md) - slow\n");
        let index = memory(&web).join("MEMORY.md");
        // Readable, not writable: the append fails once the note is there.
        std::fs::set_permissions(&index, std::fs::Permissions::from_mode(0o400)).unwrap();
        f.note("project_a.md", "project", "A.");
        assert!(f.copy(std::slice::from_ref(&web)).is_empty());
        assert!(read(&web, "project_a.md").unwrap().ends_with("A.\n"));
        assert_eq!(read(&web, "MEMORY.md").unwrap(), "- [Ci](ci.md) - slow\n");
        std::fs::set_permissions(&index, std::fs::Permissions::from_mode(0o600)).unwrap();
        f.copy(std::slice::from_ref(&web));
        assert!(read(&web, "project_a.md").unwrap().ends_with("A.\n"));
        assert_eq!(
            read(&web, "MEMORY.md").unwrap(),
            format!("- [Ci](ci.md) - slow\n{}\n", line("project_a"))
        );
    }

    #[test]
    fn only_a_link_outside_code_counts_as_the_index_line_of_a_file() {
        assert!(linked(Some("- [A](project_a.md) — a\n"), "project_a.md"));
        assert!(linked(Some("- [A](./project_a.md) — a\n"), "project_a.md"));
        assert!(!linked(
            Some("Write `[A](project_a.md)` to link it.\n"),
            "project_a.md"
        ));
        assert!(!linked(
            Some("```\n- [A](project_a.md)\n```\n"),
            "project_a.md"
        ));
        assert!(!linked(
            Some("See project_a.md for more.\n"),
            "project_a.md"
        ));
        assert!(!linked(None, "project_a.md"));
    }

    #[test]
    fn a_path_through_dot_dot_is_no_evidence_for_a_repo() {
        let f = fixture();
        let (web, api) = (f.repo("web"), f.repo("api"));
        let through = format!("{}/link/../README.md", api.worktree.display());
        assert!(repo_of(&format!("Read {through}."), &[web.clone(), api.clone()]).is_none());
        // Nor anything else in the note: a name inside such a path proves nothing either.
        assert!(
            repo_of(
                &format!("The `api` repo: read {through}."),
                &[web.clone(), api.clone()]
            )
            .is_none()
        );
        let core = f.repo("chauffeur-core");
        let named = format!("Read {}/../other/README.md.", core.worktree.display());
        assert!(repo_of(&named, &[web.clone(), core.clone()]).is_none());
        assert!(
            repo_of(
                "Read chauffeur-core/../other/README.md.",
                &[web, core.clone()]
            )
            .is_none()
        );
        // One repo: the note is its, whatever it says.
        assert!(repo_of(&named, &[core]).is_some());
    }

    #[test]
    fn a_note_and_an_index_chauffeur_creates_are_private_and_an_existing_index_keeps_its_mode() {
        let f = fixture();
        let web = f.repo("web");
        f.note("project_a.md", "project", "A.");
        f.copy(std::slice::from_ref(&web));
        let mode = |file: &str| {
            std::fs::metadata(memory(&web).join(file))
                .unwrap()
                .permissions()
                .mode()
                & 0o777
        };
        assert_eq!((mode("project_a.md"), mode("MEMORY.md")), (0o600, 0o600));
        // An index already there keeps its own.
        let index = memory(&web).join("MEMORY.md");
        std::fs::set_permissions(&index, std::fs::Permissions::from_mode(0o644)).unwrap();
        f.note("project_b.md", "project", "B.");
        f.copy(std::slice::from_ref(&web));
        assert!(read(&web, "MEMORY.md").unwrap().contains("project_b.md"));
        assert_eq!((mode("project_b.md"), mode("MEMORY.md")), (0o600, 0o644));
    }
}
