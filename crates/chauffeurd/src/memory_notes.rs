//! The notes a workspace's Claude chats save in its own auto memory, copied within minutes to the
//! memory Claude Code keeps for the clone of the repo they are about, marked as not checked yet
//! (docs/adr/memory-in-the-agents-own-files.md, "Within minutes").
//!
//! Only lasting facts (`project`, `reference`) are copied: preferences (`user`, `feedback`) are
//! instructions, never a repo's memory. A note Chauffeur did not write is never touched, and one
//! the user deleted is never written again. It neither checks nor removes a note: the night's pass
//! does.
//!
//! These folders are the user's own, and a terminal session may write them at the same moment:
//! whatever it cannot read for sure, or finds changed under it, is left as it is until the next
//! turn. A note in the wrong repo is worse than a note that waits.

use std::collections::{HashMap, HashSet};
use std::fs::OpenOptions;
use std::io::{self, Read, Write};
use std::os::unix::fs::OpenOptionsExt;
use std::path::{Path, PathBuf};
use std::sync::{LazyLock, Mutex};

use anyhow::{Context, bail};
use regex::Regex;

use crate::store::Store;

/// The index Claude Code keeps beside the notes of a memory folder.
const INDEX: &str = "MEMORY.md";
const NOT_CHECKED: &str = "(not checked yet)";
/// What Claude Code loads of an index: a line past it is never read.
const INDEX_LINES: usize = 200;
const INDEX_CHARS: usize = 25_000;
/// A note or an index larger than this is not one an agent wrote: left alone.
const MAX_BYTES: u64 = 256 * 1024;

/// A repo of the workspace, as the notes may be copied to it.
#[derive(Clone)]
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

/// A note of a memory folder: its frontmatter's fields as written, and its text below it.
#[derive(Debug, PartialEq)]
struct Note {
    name: String,
    description: String,
    kind: String,
    body: String,
    /// `metadata.written_by: Chauffeur`.
    by_chauffeur: bool,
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

/// Copies the notes of the workspace's memory folder `source` that are new or changed to the
/// memory of the repo each is about, in the repos `writes_on` allows when it writes. Returns the
/// files written, as `(repo, file)`.
pub fn copy_notes(
    source: &Path,
    repos: &[Repo],
    origin: &Origin,
    store: &Store,
    writes_on: &dyn Fn(&str) -> bool,
) -> Vec<(String, String)> {
    // One look at a time: two chats ending a turn together would both write a note's index line.
    static ONE_AT_A_TIME: Mutex<()> = Mutex::new(());
    let _one = ONE_AT_A_TIME.lock().unwrap();
    let Ok(entries) = std::fs::read_dir(source) else {
        return Vec::new();
    };
    let mut files: Vec<String> = entries
        .flatten()
        // Not following a link, nor reading a FIFO.
        .filter(|entry| entry.file_type().is_ok_and(|kind| kind.is_file()))
        .filter_map(|entry| entry.file_name().into_string().ok())
        .filter(|file| file.ends_with(".md") && file != INDEX && plain_file_name(file))
        .collect();
    files.sort();
    let shared = shared_folders(source, repos);
    for repo in &shared {
        tracing::warn!(
            repo,
            "the repo's memory folder is also another repo's or the workspace's: nothing is written there"
        );
    }
    let mut written = Vec::new();
    for file in files {
        match copy_note(source, &file, repos, &shared, origin, store, writes_on) {
            Ok(Some(repo)) => written.push((repo, file)),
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
    written
}

/// Copies one note when it should be; the repo it was written to, if it was. An error says why
/// it was not, and the next turn tries again.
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
    let Some(note) = parse(&text) else {
        return Ok(None);
    };
    if !matches!(note.kind.as_str(), "project" | "reference")
        || note.by_chauffeur
        || looks_secret(&text)
    {
        return Ok(None);
    }
    let Some(repo) = repo_of(&text, repos) else {
        return Ok(None);
    };
    let Some(memory) = repo.memory.as_deref() else {
        return Ok(None);
    };
    if !writes_on(&repo.name) || shared.contains(repo.name.as_str()) {
        return Ok(None);
    }
    checked_folder(memory)?;
    let from = path.display().to_string();
    let target = memory.join(file);
    let recorded = store.memory_note(&repo.name, file)?;
    if recorded.as_ref().is_some_and(|(other, _)| *other != from) {
        // Another workspace's note of the same file: the night's pass merges them.
        return Ok(None);
    }
    let there = read_regular(&target).context("the copy's file is not a file of text")?;
    let done = recorded.as_ref().is_some_and(|(_, done)| *done);
    let old = match (&recorded, &there) {
        // Deleted by the user: never written again.
        (Some(_), None) if done => return Ok(None),
        // A note of the user's, or a copy whose recording was lost.
        (None, Some(_)) => return Ok(None),
        (_, Some(there)) => match parse(there) {
            Some(old) if old.by_chauffeur => Some(old),
            _ => return Ok(None),
        },
        // New, or a copy whose writing was cut short.
        (_, None) => None,
    };
    if recorded.is_none() && named_there(memory, &note.name) {
        return Ok(None);
    }
    if done && old.as_ref().is_some_and(|old| same(old, &note)) {
        return Ok(None);
    }
    let index_path = memory.join(INDEX);
    let index = read_regular(&index_path)
        .context("the repo's MEMORY.md is not a file of text it can be merged with")?;
    let line = index_line(file, &note);
    let old_line = old.as_ref().map(|old| index_line(file, old));
    let new_index = match plan_index(index.as_deref(), file, old_line.as_deref(), &line) {
        Plan::Keep => None,
        Plan::Write(text) => Some(text),
        // A line of the user's points to that file name: theirs to sort out.
        Plan::Linked if old.is_none() => return Ok(None),
        Plan::Linked => None,
        Plan::Full => bail!(
            "the repo's MEMORY.md is at the size Claude Code loads: a line added would never be read"
        ),
    };
    // Read again at the last moment: the user may have turned the writes off meanwhile.
    if !writes_on(&repo.name) {
        return Ok(None);
    }
    store.begin_memory_note(&repo.name, file, &from)?;
    std::fs::create_dir_all(memory)?;
    checked_folder(memory)?;
    let rendered = render(&note, origin);
    match (&there, &old) {
        (Some(there), Some(old)) if !same(old, &note) => {
            if !replace_if(&target, Some(there), &rendered)? {
                bail!("the copy changed while it was written");
            }
        }
        (Some(_), _) => {}
        (None, _) => {
            if !replace_if(&target, None, &rendered)? {
                bail!("a file of that name appeared while the copy was written");
            }
        }
    }
    if let Some(new_index) = new_index {
        let merged = replace_if(&index_path, index.as_deref(), &new_index);
        if !matches!(merged, Ok(true)) {
            if there.is_none() {
                // A note without its line would not be found: it goes until the next turn.
                remove_if(&target, &rendered);
            }
            return match merged {
                Err(error) => Err(error).context("could not write the repo's MEMORY.md"),
                _ => bail!("the repo's MEMORY.md changed while it was merged"),
            };
        }
    }
    store.finish_memory_note(&repo.name, file)?;
    Ok(Some(repo.name.clone()))
}

/// A note's frontmatter and body; none for a file whose frontmatter is not understood: `name`,
/// `description` and `metadata` at the top, `metadata`'s keys two spaces in, each once, every
/// other key's nested lines below it. The type is `metadata.type` (a top-level `type` without
/// one), ownership `metadata.written_by` alone.
fn parse(text: &str) -> Option<Note> {
    let rest = text.strip_prefix("---\n")?;
    let (head, body) = rest
        .split_once("\n---\n")
        .or_else(|| rest.strip_suffix("\n---").map(|head| (head, "")))?;
    let (mut top, mut metadata) = (HashMap::new(), HashMap::new());
    let mut nested_below: Option<usize> = None;
    let mut in_metadata = false;
    for line in head.lines() {
        if line.trim().is_empty() {
            continue;
        }
        if line.contains('\t') {
            return None;
        }
        let indent = line.len() - line.trim_start_matches(' ').len();
        if let Some(depth) = nested_below {
            if indent > depth {
                continue;
            }
            nested_below = None;
        }
        let (key, value) = line.trim_start().split_once(':')?;
        if key.is_empty()
            || !key
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
        {
            return None;
        }
        let value = value.trim();
        match indent {
            0 => {
                in_metadata = key == "metadata";
                if in_metadata && !value.is_empty() {
                    return None;
                }
                if value.is_empty() && !in_metadata {
                    nested_below = Some(0);
                }
                if top.insert(key, value).is_some() {
                    return None;
                }
            }
            2 if in_metadata => {
                if value.is_empty() {
                    nested_below = Some(2);
                }
                if metadata.insert(key, value).is_some() {
                    return None;
                }
            }
            _ => return None,
        }
    }
    let scalar = |value: Option<&&str>| {
        value
            .filter(|value| !value.is_empty() && !value.starts_with(['|', '>']))
            .map(|value| value.to_string())
    };
    let kind = scalar(metadata.get("type").or(top.get("type")))?;
    Some(Note {
        name: scalar(top.get("name"))?,
        description: scalar(top.get("description"))?,
        kind: unquoted(&kind).to_string(),
        body: body.trim().to_string(),
        by_chauffeur: metadata.get("written_by") == Some(&"Chauffeur"),
    })
}

fn unquoted(value: &str) -> &str {
    let quoted = value.len() >= 2
        && ((value.starts_with('"') && value.ends_with('"'))
            || (value.starts_with('\'') && value.ends_with('\'')));
    if quoted {
        &value[1..value.len() - 1]
    } else {
        value
    }
}

/// Whether a copy says what the note says now.
fn same(copy: &Note, note: &Note) -> bool {
    (&copy.name, &copy.description, &copy.kind, &copy.body)
        == (&note.name, &note.description, &note.kind, &note.body)
}

/// Whether a note of the folder already has that name.
fn named_there(memory: &Path, name: &str) -> bool {
    let Ok(entries) = std::fs::read_dir(memory) else {
        return false;
    };
    entries
        .flatten()
        .filter(|entry| entry.file_type().is_ok_and(|kind| kind.is_file()))
        .any(|entry| {
            read_regular(&entry.path())
                .ok()
                .flatten()
                .and_then(|text| parse(&text))
                .is_some_and(|note| note.name == name)
        })
}

/// A file name an index line can link to as it is.
fn plain_file_name(file: &str) -> bool {
    !file.starts_with('.') && !file.contains(['(', ')', '[', ']', '\n', '\r'])
}

fn render(note: &Note, origin: &Origin) -> String {
    format!(
        "---\nname: {}\ndescription: {}\nmetadata:\n  type: {}\n  written_by: Chauffeur\n  workspace: {}\n  chat: {}\n  date: {}\n  checked: false\n---\n\n{}\n",
        note.name,
        note.description,
        note.kind,
        origin.workspace,
        origin.chat,
        origin.date,
        note.body
    )
}

/// The line of a copy in its repo's index, from the note's own name and description (checked
/// with it), said not checked yet: what Chauffeur writes, and the only line it ever replaces.
fn index_line(file: &str, note: &Note) -> String {
    format!(
        "- [{}]({file}) — {} {NOT_CHECKED}",
        unquoted(&note.name),
        unquoted(&note.description)
    )
}

enum Plan {
    /// The index already says it.
    Keep,
    Write(String),
    /// A line Chauffeur did not write points to the file.
    Linked,
    /// A line added would be past what Claude Code loads.
    Full,
}

/// What `index` becomes with `line` for `file`: in place of `old`, the line Chauffeur wrote for
/// the copy before, else after its last line. Its other bytes, line endings included, stay.
fn plan_index(index: Option<&str>, file: &str, old: Option<&str>, line: &str) -> Plan {
    let Some(index) = index else {
        return Plan::Write(format!("{line}\n"));
    };
    let lines: Vec<&str> = index.split_inclusive('\n').collect();
    let content = |l: &str| l.trim_end_matches('\n').trim_end_matches('\r').len();
    if lines.iter().any(|l| &l[..content(l)] == line) {
        return Plan::Keep;
    }
    let text = match old.and_then(|old| lines.iter().position(|l| &l[..content(l)] == old)) {
        Some(at) => lines
            .iter()
            .enumerate()
            .map(|(i, l)| {
                if i == at {
                    format!("{line}{}", &l[content(l)..])
                } else {
                    l.to_string()
                }
            })
            .collect(),
        None => {
            if index.contains(&format!("]({file})")) {
                return Plan::Linked;
            }
            let eol = if index.contains("\r\n") { "\r\n" } else { "\n" };
            let mut text = index.to_string();
            if !text.is_empty() && !text.ends_with('\n') {
                text.push_str(eol);
            }
            text + line + eol
        }
    };
    let loaded = text.trim();
    if loaded.lines().count() > INDEX_LINES || loaded.chars().count() > INDEX_CHARS {
        return Plan::Full;
    }
    Plan::Write(text)
}

/// Refuses a memory folder reached through a link (another repo's, maybe) or that is no folder.
/// The folders above the clone's own, Claude Code's, are the user's to place.
fn checked_folder(memory: &Path) -> anyhow::Result<()> {
    for dir in [memory.parent(), Some(memory)].into_iter().flatten() {
        match std::fs::symlink_metadata(dir) {
            Ok(meta) if meta.file_type().is_symlink() => {
                bail!(
                    "{} is a symbolic link: nothing is written through it",
                    dir.display()
                )
            }
            Ok(meta) if !meta.is_dir() => bail!("{} is not a folder", dir.display()),
            Ok(_) => {}
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Err(error) => return Err(error.into()),
        }
    }
    Ok(())
}

/// The folders shared by two repos of the workspace, or by a repo and the workspace: two clones
/// can share a key in Claude Code's codec for long paths.
fn shared_folders<'r>(source: &Path, repos: &'r [Repo]) -> HashSet<&'r str> {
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
fn read_regular(path: &Path) -> io::Result<Option<String>> {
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

/// Writes `path` whole, only if it still holds `expected` (none: only if it does not exist yet,
/// created exclusively); false when it no longer does, and nothing is written.
fn replace_if(path: &Path, expected: Option<&str>, text: &str) -> io::Result<bool> {
    let dir = path.parent().unwrap_or(Path::new("."));
    let mut temp = tempfile::Builder::new()
        .prefix(".chauffeur-")
        .tempfile_in(dir)?;
    temp.write_all(text.as_bytes())?;
    temp.as_file().sync_all()?;
    let Some(expected) = expected else {
        // A link fails where a file already is, whoever made it since it was read.
        return match std::fs::hard_link(temp.path(), path) {
            Ok(()) => Ok(true),
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => Ok(false),
            Err(error) => Err(error),
        };
    };
    if read_regular(path)?.as_deref() != Some(expected) {
        return Ok(false);
    }
    temp.persist(path).map_err(|error| error.error)?;
    Ok(true)
}

/// Removes `path` if it still holds `text`.
fn remove_if(path: &Path, text: &str) {
    if read_regular(path).ok().flatten().as_deref() == Some(text) {
        let _ = std::fs::remove_file(path);
    }
}

/// The repo a note is about: the workspace's only repo, else the one repo it names; none when it
/// names none or several.
fn repo_of<'r>(text: &str, repos: &'r [Repo]) -> Option<&'r Repo> {
    if let [only] = repos {
        return Some(only);
    }
    let mut named = repos.iter().filter(|repo| names(text, repo));
    match (named.next(), named.next()) {
        (Some(repo), None) => Some(repo),
        _ => None,
    }
}

/// Whether a note names the repo: a path inside its worktree (absolute, or from the worktree's
/// folder), or the repo's name where it can only be the repo's: a name of its own kind
/// (`chauffeur-core`), in code (`` `api` ``), or as "repo api" / "api repo". A plain word such as
/// "api" in a sentence is not enough.
fn names(text: &str, repo: &Repo) -> bool {
    let short = repo.name.rsplit('/').next().unwrap_or(&repo.name);
    let folder = repo.worktree.file_name().and_then(|folder| folder.to_str());
    has_path(text, &repo.worktree.display().to_string())
        || folder.is_some_and(|folder| has_relative_path(text, folder))
        || [repo.name.as_str(), short]
            .into_iter()
            .any(|name| called(text, name))
}

/// Whether `path` is in `text` as a whole path, or the start of one.
fn has_path(text: &str, path: &str) -> bool {
    let part = |c: char| c.is_alphanumeric() || "-_.~/".contains(c);
    !path.is_empty()
        && text.match_indices(path).any(|(at, _)| {
            let after = &text[at + path.len()..];
            !text[..at].chars().next_back().is_some_and(part)
                && match after.chars().next() {
                    None | Some('/') => true,
                    // The end of a sentence.
                    Some('.') => after[1..].chars().next().is_none_or(char::is_whitespace),
                    Some(c) => !part(c),
                }
        })
}

/// Whether `text` holds a path from the worktree's folder: `alpha/src/main.rs`, `alpha/README.md`.
fn has_relative_path(text: &str, folder: &str) -> bool {
    let start = format!("{folder}/");
    text.match_indices(&start).any(|(at, _)| {
        let before_ok = text[..at]
            .chars()
            .next_back()
            .is_none_or(|c| c.is_whitespace() || "`\"'([".contains(c));
        let rest: String = text[at + start.len()..]
            .chars()
            .take_while(|c| !c.is_whitespace() && !"`\"')]".contains(*c))
            .collect();
        let rest = rest.trim_end_matches(['.', ',', ';', ':']);
        before_ok && (rest.contains('/') || rest.contains('.'))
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
/// key, a URL with a password, or a value given to a key named for a secret (a password, a token,
/// a PIN, an API or access key), unless it reads as a sentence, a path or a placeholder.
fn looks_secret(text: &str) -> bool {
    static FORMS: LazyLock<Vec<Regex>> = LazyLock::new(|| {
        [
            r"\bgh[pousr]_[A-Za-z0-9]{16,}",
            r"\bgithub_pat_[A-Za-z0-9_]{16,}",
            r"\bglpat-[A-Za-z0-9_-]{16,}",
            r"\blin_(?:api|oauth)_[A-Za-z0-9]{16,}",
            r"\bxox[abeoprs]-[A-Za-z0-9-]{8,}",
            r"\bxapp-[A-Za-z0-9-]{16,}",
            r"\bsk-[A-Za-z0-9_-]{16,}",
            r"\b[sr]k_live_[A-Za-z0-9]{16,}",
            r"\bnpm_[A-Za-z0-9]{30,}",
            r"\bAIza[A-Za-z0-9_-]{30,}",
            r"\b(?:AKIA|ASIA)[0-9A-Z]{16}\b",
            r"\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]+",
            r"(?i)\bbearer\s+[A-Za-z0-9._~+/=-]{16,}",
            r"-----BEGIN [A-Z ]*PRIVATE KEY-----",
            r"(?i)\b[a-z][a-z0-9+.-]*://[^/\s:@]+:[^/\s@]+@",
        ]
        .into_iter()
        .map(|pattern| Regex::new(pattern).expect("a valid pattern"))
        .collect()
    });
    static SET: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r#"([A-Za-z][A-Za-z0-9_.-]*)["']?[ \t]*[:=][ \t]*["']?([^\s"'`,;=]+)"#)
            .expect("a valid pattern")
    });
    FORMS.iter().any(|form| form.is_match(text))
        || text.lines().any(|line| {
            // From each key's end, so that a value holding another key (`description: TOKEN=…`)
            // is read too.
            let mut from = 0;
            while let Some(set) = SET.captures_at(line, from) {
                let (key, value) = (&set[1], &set[2]);
                let rest = &line[set.get(0).expect("a match").end()..];
                if secret_key(key) && secret_value(value, rest) {
                    return true;
                }
                from = set.get(1).expect("a key").end();
            }
            false
        })
}

/// Whether a key names a secret by its last word: `AWS_SECRET_ACCESS_KEY`, `apiKey`, `db.password`,
/// `PIN`; not `password_reset_route` nor `max_tokens`.
fn secret_key(key: &str) -> bool {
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
    let Some(last) = words.last() else {
        return false;
    };
    match last.as_str() {
        "password" | "passwd" | "pwd" | "passphrase" | "secret" | "token" | "pin"
        | "credential" | "credentials" | "apikey" => true,
        "key" => words.iter().any(|word| {
            matches!(
                word.as_str(),
                "api"
                    | "access"
                    | "secret"
                    | "private"
                    | "signing"
                    | "encryption"
                    | "auth"
                    | "master"
            )
        }),
        _ => false,
    }
}

/// Whether the value given to a secret's key looks like one: not a placeholder, a path, nor the
/// first word of a sentence ("password: see the vault"), unless it mixes letters and digits.
fn secret_value(value: &str, rest: &str) -> bool {
    let value = value.trim_end_matches(['.', ')']);
    if value.chars().count() < 4
        || value.starts_with(['<', '$', '{', '%', '/', '~', '.'])
        || value.chars().all(|c| matches!(c, '*' | 'x' | 'X'))
        || value.contains("...")
    {
        return false;
    }
    let mixed = value.chars().any(|c| c.is_ascii_digit()) && value.chars().any(char::is_alphabetic);
    let sentence = rest
        .trim_start_matches(['"', '\''])
        .strip_prefix(' ')
        .is_some_and(|rest| rest.trim_start().starts_with(char::is_alphabetic));
    mixed || !sentence
}

#[cfg(test)]
mod tests {
    use super::*;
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
            root,
            source,
            _temp: temp,
            store: Store::open_in_memory().unwrap(),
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

    fn line(name: &str) -> String {
        format!("- [{name}]({name}.md) — about {name} (not checked yet)")
    }

    #[test]
    fn a_lasting_fact_is_copied_to_the_only_repo_saying_who_wrote_it_and_not_checked_yet() {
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
            "---\nname: project_deploys\ndescription: about project_deploys\nmetadata:\n  type: project\n  written_by: Chauffeur\n  workspace: fix-login\n  chat: chat-1\n  date: 2026-11-29\n  checked: false\n---\n\nStaging deploys first.\n"
        );
        assert_eq!(
            read(&web, "MEMORY.md").unwrap(),
            format!("{}\n{}\n", line("project_deploys"), line("reference_board"))
        );
        assert!(read(&web, "user_lang.md").is_none());
        assert!(read(&web, "feedback_tests.md").is_none());
        // Nothing new: nothing written again.
        assert!(f.copy(std::slice::from_ref(&web)).is_empty());
    }

    #[test]
    fn the_index_keeps_its_bytes_and_line_endings_and_gets_the_line_after_them() {
        let f = fixture();
        let web = f.repo("web");
        f.note("project_a.md", "project", "A.");
        for (before, after) in [
            (
                "# Memory\r\n- [Ci](ci.md) — slow\r\n\r\n".to_string(),
                format!(
                    "# Memory\r\n- [Ci](ci.md) — slow\r\n\r\n{}\r\n",
                    line("project_a")
                ),
            ),
            (
                "- [Ci](ci.md) — slow".to_string(),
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
    }

    #[test]
    fn an_index_that_cannot_be_read_as_text_stops_the_copy_and_is_never_rewritten() {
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

        // A folder where the index should be: no note is left without its line.
        std::fs::remove_file(memory(&web).join("MEMORY.md")).unwrap();
        std::fs::create_dir(memory(&web).join("MEMORY.md")).unwrap();
        assert!(f.copy(std::slice::from_ref(&web)).is_empty());
        assert!(read(&web, "project_a.md").is_none());

        // A link: left a link, the note not written.
        std::fs::remove_dir(memory(&web).join("MEMORY.md")).unwrap();
        let elsewhere = f.root.join("elsewhere.md");
        std::fs::write(&elsewhere, "- mine\n").unwrap();
        std::os::unix::fs::symlink(&elsewhere, memory(&web).join("MEMORY.md")).unwrap();
        assert!(f.copy(std::slice::from_ref(&web)).is_empty());
        assert!(
            std::fs::symlink_metadata(memory(&web).join("MEMORY.md"))
                .unwrap()
                .file_type()
                .is_symlink()
        );
        assert_eq!(std::fs::read_to_string(&elsewhere).unwrap(), "- mine\n");
        assert!(read(&web, "project_a.md").is_none());
    }

    #[test]
    fn a_write_never_lands_on_what_a_terminal_session_made_or_changed_since_it_was_read() {
        let f = fixture();
        let path = f.root.join("note.md");
        // Created meanwhile: the exclusive creation fails and leaves it.
        std::fs::write(&path, "theirs").unwrap();
        assert!(!replace_if(&path, None, "ours").unwrap());
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "theirs");
        // Changed meanwhile: the replacement fails and leaves it.
        assert!(!replace_if(&path, Some("what was read"), "ours").unwrap());
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "theirs");
        assert!(replace_if(&path, Some("theirs"), "ours").unwrap());
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "ours");
        // No temporary file is left behind.
        let left: Vec<_> = std::fs::read_dir(&f.root)
            .unwrap()
            .flatten()
            .filter(|entry| {
                entry
                    .file_name()
                    .to_string_lossy()
                    .starts_with(".chauffeur-")
            })
            .collect();
        assert!(left.is_empty());
    }

    #[test]
    fn nothing_is_written_through_a_link_nor_into_a_folder_two_repos_share() {
        let f = fixture();
        let (web, api) = (f.repo("web"), f.repo("api"));
        std::fs::create_dir_all(memory(&api)).unwrap();
        f.note(
            "project_a.md",
            "project",
            "The `web` repo builds with Vite.",
        );

        // web's memory folder is a link to api's.
        std::fs::create_dir_all(memory(&web).parent().unwrap()).unwrap();
        std::os::unix::fs::symlink(memory(&api), memory(&web)).unwrap();
        assert!(f.copy(&[f.repo("web"), f.repo("api")]).is_empty());
        assert!(std::fs::read_dir(memory(&api)).unwrap().next().is_none());

        // web's clone folder is a link to api's.
        std::fs::remove_dir_all(memory(&web).parent().unwrap()).unwrap();
        std::os::unix::fs::symlink(
            memory(&api).parent().unwrap(),
            memory(&web).parent().unwrap(),
        )
        .unwrap();
        assert!(f.copy(&[f.repo("web"), f.repo("api")]).is_empty());
        assert!(std::fs::read_dir(memory(&api)).unwrap().next().is_none());

        // Two clones keyed to one folder.
        let mut web = f.repo("web");
        web.memory = api.memory.clone();
        assert!(f.copy(&[web, f.repo("api")]).is_empty());
        assert!(std::fs::read_dir(memory(&api)).unwrap().next().is_none());
    }

    #[test]
    fn a_changed_note_updates_its_copy_and_its_line_and_a_deleted_copy_never_comes_back() {
        let f = fixture();
        let web = f.repo("web");
        seed(&web, "MEMORY.md", b"- [Ci](ci.md) - slow\n");
        f.note("project_deploys.md", "project", "Staging first.");
        f.copy(std::slice::from_ref(&web));

        std::fs::write(
            f.source.join("project_deploys.md"),
            "---\nname: project_deploys\ndescription: staging then canary\nmetadata:\n  type: project\n---\n\nStaging, then canary.\n",
        )
        .unwrap();
        assert_eq!(f.copy(std::slice::from_ref(&web)).len(), 1);
        assert!(
            read(&web, "project_deploys.md")
                .unwrap()
                .ends_with("Staging, then canary.\n")
        );
        assert_eq!(
            read(&web, "MEMORY.md").unwrap(),
            "- [Ci](ci.md) - slow\n- [project_deploys](project_deploys.md) — staging then canary (not checked yet)\n"
        );

        std::fs::remove_file(memory(&web).join("project_deploys.md")).unwrap();
        f.note("project_deploys.md", "project", "Canary only.");
        assert!(f.copy(std::slice::from_ref(&web)).is_empty());
        assert!(read(&web, "project_deploys.md").is_none());
    }

    #[test]
    fn only_the_line_chauffeur_wrote_is_replaced() {
        let f = fixture();
        let web = f.repo("web");
        f.note("project_a.md", "project", "A.");
        f.copy(std::slice::from_ref(&web));
        // The user reworded the line; it still points to the note.
        let theirs = "- [A, as I put it](project_a.md) — checked by me\n";
        seed(&web, "MEMORY.md", theirs.as_bytes());
        std::fs::write(
            f.source.join("project_a.md"),
            "---\nname: project_a\ndescription: about A, again\nmetadata:\n  type: project\n---\n\nA again.\n",
        )
        .unwrap();
        assert_eq!(f.copy(std::slice::from_ref(&web)).len(), 1);
        assert!(read(&web, "project_a.md").unwrap().ends_with("A again.\n"));
        assert_eq!(read(&web, "MEMORY.md").unwrap(), theirs);
    }

    #[test]
    fn a_note_written_from_a_terminal_is_never_touched() {
        let f = fixture();
        let web = f.repo("web");
        let theirs =
            "---\nname: deploys\ndescription: mine\nmetadata:\n  type: project\n---\n\nMine.\n";
        seed(&web, "project_deploys.md", theirs.as_bytes());
        seed(&web, "deploys.md", theirs.as_bytes());
        // The same file name, and the same note name in another file.
        f.note("project_deploys.md", "project", "Staging first.");
        std::fs::write(
            f.source.join("other.md"),
            "---\nname: deploys\ndescription: d\nmetadata:\n  type: project\n---\nX\n",
        )
        .unwrap();
        // A file name a line of the user's already links to.
        f.note("project_linked.md", "project", "Linked.");
        seed(&web, "MEMORY.md", b"- [Mine](project_linked.md) - gone\n");

        assert!(f.copy(std::slice::from_ref(&web)).is_empty());
        assert_eq!(read(&web, "project_deploys.md").unwrap(), theirs);
        assert!(read(&web, "other.md").is_none());
        assert!(read(&web, "project_linked.md").is_none());
        assert_eq!(
            read(&web, "MEMORY.md").unwrap(),
            "- [Mine](project_linked.md) - gone\n"
        );

        // Nor is a copy the user overwrote from a terminal, once it no longer says Chauffeur's.
        f.note("project_ci.md", "project", "CI is slow.");
        f.copy(std::slice::from_ref(&web));
        std::fs::write(memory(&web).join("project_ci.md"), theirs).unwrap();
        f.note("project_ci.md", "project", "CI is fast now.");
        assert!(f.copy(std::slice::from_ref(&web)).is_empty());
        assert_eq!(read(&web, "project_ci.md").unwrap(), theirs);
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
    fn a_pass_cut_short_ends_consistent_at_the_next_and_a_deleted_copy_still_never_returns() {
        let f = fixture();
        let web = f.repo("web");
        let from = f.source.join("project_a.md").display().to_string();
        f.note("project_a.md", "project", "A.");

        // Cut short before the file was written: written, not taken as deleted.
        f.store
            .begin_memory_note("web", "project_a.md", &from)
            .unwrap();
        assert_eq!(f.copy(std::slice::from_ref(&web)).len(), 1);
        assert_eq!(
            read(&web, "MEMORY.md").unwrap(),
            format!("{}\n", line("project_a"))
        );

        // Cut short after the file, before its line: the line is added.
        std::fs::write(memory(&web).join("MEMORY.md"), "").unwrap();
        f.store
            .begin_memory_note("web", "project_a.md", &from)
            .unwrap();
        assert_eq!(f.copy(std::slice::from_ref(&web)).len(), 1);
        assert_eq!(
            read(&web, "MEMORY.md").unwrap(),
            format!("{}\n", line("project_a"))
        );
        assert_eq!(
            f.store.memory_note("web", "project_a.md").unwrap(),
            Some((from, true))
        );

        // Done, then deleted by the user: never again.
        std::fs::remove_file(memory(&web).join("project_a.md")).unwrap();
        assert!(f.copy(std::slice::from_ref(&web)).is_empty());
        assert!(read(&web, "project_a.md").is_none());
    }

    #[test]
    fn with_several_repos_a_note_goes_to_the_one_it_surely_names_and_else_waits() {
        let f = fixture();
        let mut web = f.repo("acme/web");
        web.worktree = f.root.join("ws").join("web-app");
        let (api, core) = (f.repo("api"), f.repo("chauffeur-core"));
        let path = api.worktree.join("src/main.rs").display().to_string();
        let backup = format!("{}-backup/x.rs", api.worktree.display());
        for (body, want) in [
            ("The web repo builds with Vite.", Some("acme/web")),
            ("See `api` for the routes.", Some("api")),
            ("The repository api is in Rust.", Some("api")),
            (&*format!("Entry point: {path}."), Some("api")),
            ("Config is in web-app/vite.config.ts.", Some("acme/web")),
            ("chauffeur-core keeps the daemon.", Some("chauffeur-core")),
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
        // Short: a two-repo workspace must not fall into the one-repo rule.
        assert!(with_folders(repos(), vec![Some("/m/ws".into()), Some("/m/web".into())]).is_none());
        assert!(with_folders(repos(), vec![None, Some("/m/web".into()), None]).is_none());
        let (source, found) = with_folders(
            repos(),
            vec![Some("/m/ws".into()), None, Some("/m/api".into())],
        )
        .unwrap();
        assert_eq!(source, PathBuf::from("/m/ws"));
        assert_eq!(found.len(), 2);
        assert!(found[0].memory.is_none());
        assert_eq!(found[1].memory, Some(PathBuf::from("/m/api")));
    }

    #[test]
    fn a_pass_writes_nothing_once_the_user_turned_the_writes_off_while_it_ran() {
        let f = fixture();
        let web = f.repo("web");
        f.note("project_a.md", "project", "A.");
        let asked = std::sync::atomic::AtomicUsize::new(0);
        // On when the pass starts, off by the time it writes.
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
        assert!(copy_notes(&f.source, &[web], &ORIGIN, &f.store, &|_| false).is_empty());
    }

    #[test]
    fn two_passes_at_once_write_the_note_and_its_line_once() {
        let f = fixture();
        f.note("project_a.md", "project", "A.");
        let store = Arc::new(Store::open_in_memory().unwrap());
        let (source, web) = (f.source.clone(), f.repo("web"));
        let passes: Vec<_> = (0..4)
            .map(|_| {
                let (store, source) = (store.clone(), source.clone());
                let web = web.clone();
                std::thread::spawn(move || {
                    copy_notes(&source, &[web], &ORIGIN, &store, &|_| true).len()
                })
            })
            .collect();
        let written: usize = passes.into_iter().map(|pass| pass.join().unwrap()).sum();
        assert_eq!(written, 1);
        assert_eq!(
            read(&web, "MEMORY.md").unwrap(),
            format!("{}\n", line("project_a"))
        );
    }

    #[test]
    fn a_full_index_gets_no_line_and_its_note_waits() {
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
    }

    #[test]
    fn a_fifo_or_a_file_name_an_index_cannot_link_is_left_alone_without_waiting() {
        let f = fixture();
        let web = f.repo("web");
        std::fs::create_dir_all(memory(&web)).unwrap();
        for fifo in [f.source.join("pipe.md"), memory(&web).join("pipe.md")] {
            let path = std::ffi::CString::new(fifo.display().to_string()).unwrap();
            assert_eq!(unsafe { libc::mkfifo(path.as_ptr(), 0o600) }, 0);
        }
        f.note("project_a)b.md", "project", "A.");
        f.note("project_c.md", "project", "C.");
        let (done, waited) = std::sync::mpsc::channel();
        let (source, web_) = (f.source.clone(), f.repo("web"));
        std::thread::spawn(move || {
            let store = Store::open_in_memory().unwrap();
            let _ = done.send(copy_notes(&source, &[web_], &ORIGIN, &store, &|_| true));
        });
        let written = waited
            .recv_timeout(std::time::Duration::from_secs(10))
            .expect("the pass did not wait on a FIFO");
        assert_eq!(written, [("web".to_string(), "project_c.md".to_string())]);
        assert!(read(&web, "project_a)b.md").is_none());
    }

    #[test]
    fn the_frontmatter_is_read_at_its_exact_places_or_not_at_all() {
        let note = |head: &str| parse(&format!("---\n{head}\n---\n\nBody.\n"));
        let ok = note("name: n\ndescription: d\nmetadata:\n  type: project\n  originSessionId: x")
            .unwrap();
        assert_eq!((ok.kind.as_str(), ok.by_chauffeur), ("project", false));
        assert_eq!(
            note("name: n\ndescription: d\ntype: \"reference\"")
                .unwrap()
                .kind,
            "reference"
        );
        // The type under another key is not the note's.
        assert_eq!(
            note("name: n\ndescription: d\nmetadata:\n  type: feedback\n  example:\n    type: project").unwrap().kind,
            "feedback"
        );
        assert!(note("name: n\ndescription: d\nexample:\n  type: project").is_none());
        // Ownership is metadata's alone.
        assert!(!note("name: n\ndescription: d\nmetadata:\n  type: project\n  example:\n    written_by: Chauffeur").unwrap().by_chauffeur);
        assert!(
            note("name: n\ndescription: d\nmetadata:\n  type: project\n  written_by: Chauffeur")
                .unwrap()
                .by_chauffeur
        );
        // Not understood: not copied, not owned.
        for head in [
            "name: n\ndescription: d\nmetadata:\n  type: project\nmetadata:\n  type: user",
            "name: n\ndescription: >\n  folded\nmetadata:\n  type: project",
            "name: n\ndescription: d\nmetadata:\n\ttype: project",
            "name: n\ndescription: d\nmetadata:\n    type: project",
            "name: n\nmetadata:\n  type: project",
            "name: n\ndescription: d\nmetadata: project",
        ] {
            assert!(note(head).is_none(), "{head}");
        }
    }

    #[test]
    fn a_note_that_seems_to_hold_a_secret_is_left_alone_and_an_ordinary_one_is_not() {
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
            "The door PIN=4821",
            "\"dbPassword\": \"opensesame\"",
            "password: hunter22 for staging",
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
            "token_ttl: 3600",
            "API_KEY=<your key>",
            "password: ${STAGING_PASSWORD}",
            "Bearer tokens are checked by the gateway.",
        ] {
            assert!(!looks_secret(fine), "{fine}");
        }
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
        // A secret in the description is the note's: checked with it.
        std::fs::write(
            f.source.join("ci.md"),
            "---\nname: ci\ndescription: CI_TOKEN=Example1234\nmetadata:\n  type: project\n---\nCI.\n",
        )
        .unwrap();
        assert!(f.copy(std::slice::from_ref(&web)).is_empty());
    }
}
