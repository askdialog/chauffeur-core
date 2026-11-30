//! The user's global instructions (docs/adr/memory-in-the-agents-own-files.md, "Global
//! instructions are the native files"): Claude Code's `CLAUDE.md` and Codex's `AGENTS.md`, read
//! on every call and changed in place for Settings › Global instructions. Chauffeur keeps no copy.
//!
//! An instruction is a paragraph or a list item (with the lines indented under it); headings,
//! rules, HTML comments and blank lines are the file's layout, never instructions. Two files hold
//! the same instruction when its words are the same, whatever the spacing, the list mark or the
//! heading above. A change splices only the lines of the instruction it concerns: every other
//! byte of the file stays as it was.
//!
//! A file is written only when it is still the one shown, whole and atomically through a
//! temporary file of its folder, keeping its mode. A symbolic link, a file with another hard
//! link, a file that is not regular or not UTF-8 is neither read nor written. Nothing else of
//! Claude Code's or Codex's folders is read or written.

use std::ffi::CString;
use std::fs::{File, OpenOptions};
use std::io::{self, Read, Write};
use std::os::fd::{AsRawFd, FromRawFd};
use std::os::unix::fs::{MetadataExt, OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::sync::atomic::{AtomicU64, Ordering};

use anyhow::Context;
use chauffeur_protocol::instructions::{
    GlobalInstructions, Instruction, InstructionAgent, InstructionChange, InstructionChangeParams,
    InstructionFile,
};
use serde_json::json;
use sha2::{Digest, Sha256};

use crate::{Daemon, Error, Result};

const CLAUDE_FILE: &str = "CLAUDE.md";
const CODEX_FILE: &str = "AGENTS.md";
/// Codex reads it instead of `AGENTS.md` when it holds anything.
const CODEX_OVERRIDE: &str = "AGENTS.override.md";
/// Larger than any instruction file an agent loads whole: left alone.
const MAX_BYTES: u64 = 1024 * 1024;

/// Holds a change's reads, checks and writes together against another change of Chauffeur's.
static WRITES: Mutex<()> = Mutex::new(());

/// Where the agents keep their global instructions.
#[derive(Clone, Debug)]
pub struct Homes {
    /// `CLAUDE_CONFIG_DIR`, else `~/.claude`.
    pub claude: PathBuf,
    /// `CODEX_HOME`, else `~/.codex`.
    pub codex: PathBuf,
    /// The home folder, written `~` in the paths shown.
    pub home: Option<PathBuf>,
}

impl Homes {
    /// The folders as the agents resolve them: the daemon's own environment first (a daemon
    /// started from a terminal has the terminal's), then the user's login shell's.
    pub fn of(daemon: &Daemon) -> Result<Homes> {
        let shell = daemon.shell_env.vars();
        let var = |name: &str| {
            std::env::var(name)
                .ok()
                .or_else(|| shell.get(name).cloned())
                .filter(|value| !value.is_empty())
                .map(PathBuf::from)
        };
        let home = var("HOME").ok_or_else(|| {
            Error::Unavailable(
                "The daemon has no home folder (HOME): it cannot find the agents' instruction files"
                    .into(),
            )
        })?;
        // A relative folder is taken from the home folder, as the sidecar resolves it.
        let folder = |name: &str, default: &str| home.join(var(name).unwrap_or(default.into()));
        Ok(Homes {
            claude: folder("CLAUDE_CONFIG_DIR", ".claude"),
            codex: folder("CODEX_HOME", ".codex"),
            home: Some(home.clone()),
        })
    }

    fn shown(&self, path: &Path) -> String {
        match self
            .home
            .as_deref()
            .and_then(|home| path.strip_prefix(home).ok())
        {
            Some(rest) if !rest.as_os_str().is_empty() => format!("~/{}", rest.display()),
            _ => path.display().to_string(),
        }
    }
}

fn agent_name(agent: InstructionAgent) -> &'static str {
    match agent {
        InstructionAgent::Claude => "Claude Code",
        InstructionAgent::Codex => "Codex",
    }
}

/// One agent's file as read: its folder, opened once, and what it holds.
struct Loaded {
    agent: InstructionAgent,
    folder: Option<File>,
    name: &'static str,
    path: String,
    replaces: Option<String>,
    state: State,
}

enum State {
    Missing,
    Text { text: String, mode: u32 },
    Problem(String),
}

impl Loaded {
    fn text(&self) -> &str {
        match &self.state {
            State::Text { text, .. } => text,
            _ => "",
        }
    }

    fn version(&self) -> Option<String> {
        match &self.state {
            State::Text { text, .. } => Some(version(text)),
            _ => None,
        }
    }

    fn info(&self) -> InstructionFile {
        InstructionFile {
            agent: self.agent,
            path: self.path.clone(),
            replaces: self.replaces.clone(),
            version: self.version(),
            problem: match &self.state {
                State::Problem(why) => Some(why.clone()),
                _ => None,
            },
        }
    }
}

fn version(text: &str) -> String {
    hex::encode(Sha256::digest(text.as_bytes()))
}

fn c_name(name: &str) -> io::Result<CString> {
    CString::new(name).map_err(|_| io::Error::other("a file name with a NUL"))
}

/// Opens `name` in the folder `dir`, never following a link.
fn open_at(dir: &File, name: &str, flags: libc::c_int, mode: libc::c_uint) -> io::Result<File> {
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

/// What `name` in `dir` holds; a problem says why it cannot be read or written.
fn read_at(dir: &File, name: &str, shown: &str) -> State {
    // Not blocking on a FIFO; a symbolic link fails with ELOOP.
    let file = match open_at(dir, name, libc::O_RDONLY | libc::O_NONBLOCK, 0) {
        Ok(file) => file,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return State::Missing,
        Err(error) if error.raw_os_error() == Some(libc::ELOOP) => {
            return State::Problem(format!(
                "{shown} is a symbolic link: Chauffeur changes only a regular file. Edit the file it points to in your editor"
            ));
        }
        Err(error) => return State::Problem(format!("{shown} could not be opened: {error}")),
    };
    let meta = match file.metadata() {
        Ok(meta) => meta,
        Err(error) => return State::Problem(format!("{shown} could not be read: {error}")),
    };
    if !meta.is_file() {
        return State::Problem(format!(
            "{shown} is not a regular file: Chauffeur neither reads nor writes it"
        ));
    }
    if meta.nlink() != 1 {
        return State::Problem(format!(
            "{shown} has another name (a hard link): writing it would part the two. Edit it in your editor"
        ));
    }
    if meta.len() > MAX_BYTES {
        return State::Problem(format!(
            "{shown} is larger than {} KB: Chauffeur leaves it to your editor",
            MAX_BYTES / 1024
        ));
    }
    let mut bytes = Vec::new();
    if let Err(error) = file.take(MAX_BYTES + 1).read_to_end(&mut bytes) {
        return State::Problem(format!("{shown} could not be read: {error}"));
    }
    match String::from_utf8(bytes) {
        Ok(text) => State::Text {
            text,
            mode: meta.mode() & 0o7777,
        },
        Err(_) => State::Problem(format!(
            "{shown} is not UTF-8 text: Chauffeur leaves it as it is. Save it as UTF-8 in your editor"
        )),
    }
}

/// The folder, opened as the descriptor every read and write in it goes through: where it is
/// (a link to dotfiles, say) is the user's to choose.
fn open_folder(path: &Path) -> io::Result<Option<File>> {
    match OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_DIRECTORY | libc::O_CLOEXEC)
        .open(path)
    {
        Ok(dir) => Ok(Some(dir)),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error),
    }
}

fn load(homes: &Homes, agent: InstructionAgent) -> Loaded {
    let (folder_path, name) = match agent {
        InstructionAgent::Claude => (&homes.claude, CLAUDE_FILE),
        InstructionAgent::Codex => (&homes.codex, CODEX_FILE),
    };
    let shown = |name: &str| homes.shown(&folder_path.join(name));
    let mut loaded = Loaded {
        agent,
        folder: None,
        name,
        path: shown(name),
        replaces: None,
        state: State::Missing,
    };
    let folder = match open_folder(folder_path) {
        Ok(Some(folder)) => folder,
        Ok(None) => {
            loaded.state = State::Problem(format!(
                "{} has no folder {}: it has not run on this machine",
                agent_name(agent),
                homes.shown(folder_path)
            ));
            return loaded;
        }
        Err(error) => {
            loaded.state = State::Problem(format!(
                "{} could not be opened: {error}",
                homes.shown(folder_path)
            ));
            return loaded;
        }
    };
    if agent == InstructionAgent::Codex {
        // Codex reads the first of the two that holds anything.
        let state = read_at(&folder, CODEX_OVERRIDE, &shown(CODEX_OVERRIDE));
        let empty = matches!(&state, State::Missing)
            || matches!(&state, State::Text { text, .. } if text.trim().is_empty());
        if !empty {
            loaded.name = CODEX_OVERRIDE;
            loaded.path = shown(CODEX_OVERRIDE);
            loaded.replaces = Some(shown(CODEX_FILE));
            loaded.state = state;
            loaded.folder = Some(folder);
            return loaded;
        }
    }
    loaded.state = read_at(&folder, loaded.name, &loaded.path);
    loaded.folder = Some(folder);
    loaded
}

/// Both files and their instructions, read now.
pub fn get(homes: &Homes) -> GlobalInstructions {
    let claude = load(homes, InstructionAgent::Claude);
    let codex = load(homes, InstructionAgent::Codex);
    listed(&claude, &codex)
}

fn listed(claude: &Loaded, codex: &Loaded) -> GlobalInstructions {
    // An empty list item (`-` alone) holds no instruction.
    let shown = |text| {
        parse(text)
            .into_iter()
            .filter(|b| !b.key.is_empty())
            .collect::<Vec<_>>()
    };
    let ours = shown(claude.text());
    let theirs = shown(codex.text());
    let mut matched = vec![false; theirs.len()];
    let mut instructions: Vec<Instruction> = ours
        .iter()
        .map(|block| {
            let codex = theirs
                .iter()
                .enumerate()
                .find(|(i, other)| !matched[*i] && other.key == block.key)
                .map(|(i, other)| {
                    matched[i] = true;
                    other.headings.clone()
                });
            Instruction {
                text: block.text.clone(),
                claude: Some(block.headings.clone()),
                codex,
            }
        })
        .collect();
    instructions.extend(
        theirs
            .iter()
            .zip(&matched)
            .filter(|(_, matched)| !**matched)
            .map(|(block, _)| Instruction {
                text: block.text.clone(),
                claude: None,
                codex: Some(block.headings.clone()),
            }),
    );
    GlobalInstructions {
        claude: claude.info(),
        codex: codex.info(),
        instructions,
    }
}

/// Applies `params.change` to the files it touches, each only if it is still the version shown,
/// and returns both files read again.
pub fn change(homes: &Homes, params: &InstructionChangeParams) -> Result<GlobalInstructions> {
    let _writes = WRITES.lock().unwrap();
    let mut files = [
        load(homes, InstructionAgent::Claude),
        load(homes, InstructionAgent::Codex),
    ];
    let shown_version = |agent| match agent {
        InstructionAgent::Claude => params.claude_version.as_deref(),
        InstructionAgent::Codex => params.codex_version.as_deref(),
    };
    let planned = plan(&files, &params.change)?;
    // Every file is checked, and every new text made, before the first write.
    for (agent, _) in &planned {
        let file = files
            .iter()
            .find(|f| f.agent == *agent)
            .expect("both loaded");
        if let State::Problem(why) = &file.state {
            return Err(Error::Conflict(why.clone()));
        }
        if file.version().as_deref() != shown_version(*agent) {
            return Err(changed(file));
        }
    }
    let mut written: Vec<&'static str> = Vec::new();
    for (agent, text) in planned {
        let file = files
            .iter_mut()
            .find(|f| f.agent == agent)
            .expect("both loaded");
        if let Err(error) = write(file, &text) {
            let done = match written.as_slice() {
                [] => String::new(),
                done => format!(" ({} was changed)", done.join(", ")),
            };
            return Err(match error {
                Error::Conflict(message) => Error::Conflict(format!("{message}{done}")),
                Error::ConflictWith(message, data) => {
                    Error::ConflictWith(format!("{message}{done}"), data)
                }
                other => Error::Internal(anyhow::anyhow!("{other}{done}")),
            });
        }
        written.push(agent_name(agent));
    }
    Ok(get(homes))
}

fn changed(file: &Loaded) -> Error {
    Error::ConflictWith(
        format!(
            "{} changed since it was shown (in your editor or a terminal, maybe): here it is as it \
             is now. Make your change again",
            file.path
        ),
        json!({ "changed": file.agent }),
    )
}

/// The new text of each file the change touches.
fn plan(
    files: &[Loaded; 2],
    change: &InstructionChange,
) -> Result<Vec<(InstructionAgent, String)>> {
    let file = |agent: InstructionAgent| files.iter().find(|f| f.agent == agent).expect("both");
    let unique = |agents: &[InstructionAgent]| {
        let mut agents = agents.to_vec();
        agents.sort_by_key(|agent| *agent == InstructionAgent::Codex);
        agents.dedup();
        if agents.is_empty() {
            return Err(Error::BadRequest(
                "Choose the agent this change is for: Claude Code, Codex or both".into(),
            ));
        }
        Ok(agents)
    };
    let mut planned = Vec::new();
    match change {
        InstructionChange::Add { text, agents } => {
            let text = new_text(text)?;
            let key = key_of(&text);
            for agent in unique(agents)? {
                let loaded = file(agent);
                let blocks = parse(loaded.text());
                if blocks.iter().any(|b| b.key == key) {
                    continue;
                }
                let end = lines(loaded.text()).len();
                planned.push((agent, insert(loaded, &blocks, (0, end), &text, true)?));
            }
            if planned.is_empty() {
                return Err(Error::Conflict(
                    "This instruction is already there: nothing to add".into(),
                ));
            }
        }
        InstructionChange::Share { text, from } => {
            let source = file(*from);
            let block = find(source, text)?;
            let agent = match from {
                InstructionAgent::Claude => InstructionAgent::Codex,
                InstructionAgent::Codex => InstructionAgent::Claude,
            };
            let target = file(agent);
            let blocks = parse(target.text());
            if blocks.iter().any(|b| b.key == block.key) {
                return Err(Error::Conflict(format!(
                    "{} already holds this instruction",
                    target.path
                )));
            }
            let range = section(target.text(), &block.headings);
            planned.push((
                agent,
                insert(target, &blocks, range, &block.text, block.item.is_some())?,
            ));
        }
        InstructionChange::Edit {
            text,
            new_text: replacement,
            agents,
        } => {
            let replacement = new_text(replacement)?;
            for agent in unique(agents)? {
                let loaded = file(agent);
                let block = find(loaded, text)?;
                planned.push((agent, replace(loaded, &block, &replacement)?));
            }
        }
        InstructionChange::Remove { text, agents } => {
            for agent in unique(agents)? {
                let loaded = file(agent);
                let block = find(loaded, text)?;
                planned.push((agent, remove(loaded, &block)?));
            }
        }
    }
    Ok(planned)
}

/// The instruction `text` names in `file`: the first with its words.
fn find(file: &Loaded, text: &str) -> Result<Block> {
    let key = key_of(text);
    parse(file.text())
        .into_iter()
        .find(|block| block.key == key)
        .ok_or_else(|| {
            Error::NotFound(format!(
                "{} no longer holds this instruction: it changed since it was shown",
                file.path
            ))
        })
}

/// A new instruction's text, its line endings `\n`; refused when empty or several paragraphs.
fn new_text(text: &str) -> Result<String> {
    let text = text.replace("\r\n", "\n");
    let lines: Vec<&str> = text.trim().lines().map(str::trim_end).collect();
    if lines.is_empty() {
        return Err(Error::BadRequestWith(
            "An instruction needs a text: type one".into(),
            json!({ "field": "text" }),
        ));
    }
    if lines.iter().any(|line| line.is_empty()) {
        return Err(Error::BadRequestWith(
            "An instruction is one paragraph: remove the blank lines, or add each part as its own instruction".into(),
            json!({ "field": "text" }),
        ));
    }
    Ok(lines.join("\n"))
}

// ---- Reading a file's instructions ----

/// An instruction of a file: lines `start..end`.
#[derive(Clone, Debug, PartialEq)]
struct Block {
    start: usize,
    end: usize,
    /// Its text without the list mark, as shown.
    text: String,
    /// Its words, the same in two files holding the same instruction.
    key: String,
    headings: Vec<String>,
    /// For a list item, what goes before its text on its first line (`- `, `  1. `).
    item: Option<String>,
    /// What goes before each of its other lines.
    indent: String,
}

/// The file's lines, each with its line ending; the last may have none.
fn lines(text: &str) -> Vec<&str> {
    text.split_inclusive('\n').collect()
}

fn content(line: &str) -> &str {
    line.strip_suffix('\n')
        .map(|line| line.strip_suffix('\r').unwrap_or(line))
        .unwrap_or(line)
}

fn indent_of(line: &str) -> usize {
    line.len() - line.trim_start_matches([' ', '\t']).len()
}

fn key_of(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// A heading's level and title.
fn heading(line: &str) -> Option<(usize, String)> {
    if indent_of(line) > 3 {
        return None;
    }
    let rest = line.trim_start();
    let level = rest.chars().take_while(|c| *c == '#').count();
    let after = &rest[level..];
    ((1..=6).contains(&level) && (after.is_empty() || after.starts_with([' ', '\t']))).then(|| {
        let title = after.trim().trim_end_matches('#').trim_end();
        (level, title.to_string())
    })
}

/// A thematic break (`---`, `***`, `___`).
fn rule(line: &str) -> bool {
    let marks: String = line.chars().filter(|c| !c.is_whitespace()).collect();
    indent_of(line) <= 3
        && marks.len() >= 3
        && ["-", "*", "_"]
            .iter()
            .any(|mark| marks.chars().all(|c| c.to_string() == *mark))
}

fn fence(line: &str) -> Option<String> {
    let rest = line.trim_start();
    (indent_of(line) <= 3)
        .then(|| {
            ["```", "~~~"].into_iter().find_map(|mark| {
                rest.starts_with(mark).then(|| {
                    let c = mark.chars().next().expect("a mark");
                    rest.chars().take_while(|x| *x == c).collect::<String>()
                })
            })
        })
        .flatten()
}

/// The length of a list item's mark with its indentation and the space after it.
fn item(line: &str) -> Option<usize> {
    let indent = indent_of(line);
    let rest = &line[indent..];
    let digits = rest.chars().take_while(char::is_ascii_digit).count();
    let mark = if rest.starts_with(['-', '*', '+']) {
        1
    } else if (1..=9).contains(&digits) && rest[digits..].starts_with(['.', ')']) {
        digits + 1
    } else {
        return None;
    };
    let after = &rest[mark..];
    if after.is_empty() {
        return Some(indent + mark);
    }
    let spaces = after.len() - after.trim_start_matches(' ').len();
    (spaces > 0 || after.starts_with('\t')).then(|| indent + mark + spaces.clamp(1, 4))
}

/// What ends a paragraph or a list item's lazy lines.
fn interrupts(line: &str) -> bool {
    line.trim().is_empty()
        || heading(line).is_some()
        || rule(line)
        || fence(line).is_some()
        || item(line).is_some()
        || line.trim_start().starts_with("<!--")
}

fn parse(text: &str) -> Vec<Block> {
    let all = lines(text);
    let line = |i: usize| content(all[i]);
    let mut blocks = Vec::new();
    let mut headings: Vec<(usize, String)> = Vec::new();
    let mut i = 0;
    while i < all.len() {
        let current = line(i);
        if current.trim().is_empty() || rule(current) {
            i += 1;
        } else if let Some((level, title)) = heading(current) {
            headings.retain(|(other, _)| *other < level);
            headings.push((level, title));
            i += 1;
        } else if current.trim_start().starts_with("<!--") {
            while i < all.len() && !line(i).contains("-->") {
                i += 1;
            }
            i += 1;
        } else {
            let start = i;
            let (mark, item_mark) = match (fence(current), item(current)) {
                (Some(mark), _) => {
                    i += 1;
                    while i < all.len() && !line(i).trim_start().starts_with(&mark) {
                        i += 1;
                    }
                    i = (i + 1).min(all.len());
                    (indent_of(current), None)
                }
                (None, Some(mark)) => {
                    let own = indent_of(current);
                    i += 1;
                    while i < all.len() {
                        let next = line(i);
                        let nested = !next.trim().is_empty() && indent_of(next) > own;
                        if !(nested || !interrupts(next)) {
                            break;
                        }
                        i += 1;
                    }
                    // An empty item (`-`) has no space after its mark: the text it gets needs one.
                    let item = current[..mark.min(current.len())].to_string();
                    let item = if item.ends_with([' ', '\t']) {
                        item
                    } else {
                        format!("{item} ")
                    };
                    (mark, Some(item))
                }
                (None, None) => {
                    i += 1;
                    while i < all.len() && !interrupts(line(i)) {
                        i += 1;
                    }
                    (indent_of(current), None)
                }
            };
            let text = (start..i)
                .map(|n| {
                    let raw = line(n);
                    let cut = if n == start {
                        mark.min(raw.len())
                    } else {
                        indent_of(raw).min(mark)
                    };
                    raw[cut..].trim_end()
                })
                .collect::<Vec<_>>()
                .join("\n");
            blocks.push(Block {
                start,
                end: i,
                key: key_of(&text),
                text,
                headings: headings.iter().map(|(_, title)| title.clone()).collect(),
                indent: match &item_mark {
                    Some(_) => " ".repeat(mark),
                    None => current[..indent_of(current)].to_string(),
                },
                item: item_mark,
            });
        }
    }
    blocks
}

/// The lines under the deepest of `headings` that the text has too, else the whole text.
fn section(text: &str, headings: &[String]) -> (usize, usize) {
    let all = lines(text);
    let found: Vec<(usize, usize, String)> = all
        .iter()
        .enumerate()
        .filter_map(|(n, line)| heading(content(line)).map(|(level, title)| (n, level, title)))
        .collect();
    for wanted in headings.iter().rev() {
        if let Some((n, level, _)) = found.iter().find(|(_, _, title)| title == wanted) {
            let end = found
                .iter()
                .find(|(other, l, _)| other > n && l <= level)
                .map_or(all.len(), |(other, _, _)| *other);
            return (n + 1, end);
        }
    }
    (0, all.len())
}

// ---- Changing a file's text ----

fn eol(text: &str) -> &'static str {
    if text.contains("\r\n") { "\r\n" } else { "\n" }
}

/// `text` written as an instruction: `first` before its first line, `rest` before the others,
/// each line ending with `eol`.
fn render(text: &str, first: &str, rest: &str, eol: &str) -> String {
    text.lines()
        .enumerate()
        .map(|(n, line)| format!("{}{line}{eol}", if n == 0 { first } else { rest }))
        .collect()
}

/// The text with `text` added in the lines `range`: after the last list item there when it is
/// added as one, else after the last line there that is not blank, apart from what surrounds it.
fn insert(
    file: &Loaded,
    blocks: &[Block],
    range: (usize, usize),
    text: &str,
    as_item: bool,
) -> Result<String> {
    let old = file.text();
    let all = lines(old);
    let eol = eol(old);
    let last = blocks
        .iter()
        .rfind(|b| b.start >= range.0 && b.end <= range.1);
    let (at, mut new) = match last {
        Some(Block {
            item: Some(mark),
            end,
            ..
        }) if as_item => {
            let mark = next_mark(mark);
            (*end, render(text, &mark, &" ".repeat(mark.len()), eol))
        }
        _ => {
            let mut at = range.1;
            while at > range.0 && content(all[at - 1]).trim().is_empty() {
                at -= 1;
            }
            let new = if as_item {
                render(text, "- ", "  ", eol)
            } else {
                render(text, "", "", eol)
            };
            let before = if at > 0 && !content(all[at - 1]).trim().is_empty() {
                eol
            } else {
                ""
            };
            let after = if at < all.len() && !content(all[at]).trim().is_empty() {
                eol
            } else {
                ""
            };
            (at, format!("{before}{new}{after}"))
        }
    };
    // The line before ends without a line break: it gets one, the only byte of it that changes.
    if at > 0 && !all[at - 1].ends_with('\n') {
        new = format!("{eol}{new}");
    }
    let spliced = splice(&all, at, at, &new);
    let index = blocks.iter().filter(|b| b.start < at).count();
    let mut expected = keys(blocks);
    expected.insert(index, key_of(text));
    checked(file, spliced, expected)
}

/// The mark of the item after one marked `mark`: the same, or the next number.
fn next_mark(mark: &str) -> String {
    let indent = indent_of(mark);
    let digits: String = mark[indent..]
        .chars()
        .take_while(char::is_ascii_digit)
        .collect();
    match digits.parse::<u64>() {
        Ok(n) => {
            let number = (n + 1).to_string();
            let rest = &mark[indent + digits.len()..];
            // The text keeps its column when the number gains a digit and the space allows it.
            let rest = if number.len() > digits.len() && rest.len() > 2 {
                &rest[..rest.len() - 1]
            } else {
                rest
            };
            format!("{}{number}{rest}", &mark[..indent])
        }
        Err(_) => mark.to_string(),
    }
}

/// The text with `block` holding `text` instead, as the same kind of instruction.
fn replace(file: &Loaded, block: &Block, text: &str) -> Result<String> {
    let old = file.text();
    let all = lines(old);
    let first = block.item.clone().unwrap_or_else(|| block.indent.clone());
    let mut new = render(text, &first, &block.indent, eol(old));
    // An instruction ending the file without a line break still ends it without one.
    if !all[block.end - 1].ends_with('\n') {
        new.truncate(new.trim_end_matches(['\r', '\n']).len());
    }
    let blocks = parse(old);
    let expected = blocks
        .iter()
        .map(|b| {
            if b.start == block.start {
                key_of(text)
            } else {
                b.key.clone()
            }
        })
        .collect();
    checked(file, splice(&all, block.start, block.end, &new), expected)
}

/// The text without `block`, and without the blank line that set it apart.
fn remove(file: &Loaded, block: &Block) -> Result<String> {
    let old = file.text();
    let all = lines(old);
    let blank = |n: usize| content(all[n]).trim().is_empty();
    let (mut start, mut end) = (block.start, block.end);
    if (start == 0 || blank(start - 1)) && end < all.len() && blank(end) {
        end += 1;
    } else if end == all.len() && start > 0 && blank(start - 1) {
        start -= 1;
    }
    let blocks = parse(old);
    let expected = blocks
        .iter()
        .filter(|b| b.start != block.start)
        .map(|b| b.key.clone())
        .collect();
    checked(file, splice(&all, start, end, ""), expected)
}

fn splice(all: &[&str], start: usize, end: usize, new: &str) -> String {
    let mut out: String = all[..start].concat();
    out.push_str(new);
    out.push_str(&all[end..].concat());
    out
}

fn keys(blocks: &[Block]) -> Vec<String> {
    blocks.iter().map(|b| b.key.clone()).collect()
}

/// `new`, once it reads back as the instructions expected: a text that would merge with its
/// neighbours, or split, is refused rather than written.
fn checked(file: &Loaded, new: String, expected: Vec<String>) -> Result<String> {
    if keys(&parse(&new)) != expected {
        return Err(Error::BadRequestWith(
            format!(
                "This text would not read back as one instruction in {} (a heading, a list or a \
                 code fence in it, maybe): write it as plain sentences",
                file.path
            ),
            json!({ "field": "text" }),
        ));
    }
    Ok(new)
}

// ---- Writing ----

/// Writes `text` to the file as a whole, only if it is still the text it was read with: through
/// a temporary file of its folder, synced, then renamed over it (or linked to its name when
/// there was none, which fails if one appeared). A reader sees the old file or the new one.
fn write(file: &mut Loaded, text: &str) -> Result<()> {
    static MADE: AtomicU64 = AtomicU64::new(0);
    let folder = file.folder.as_ref().context("the folder was not opened")?;
    let (was, mode) = match &file.state {
        State::Text { text, mode } => (Some(version(text)), *mode),
        State::Missing => (None, 0o644),
        State::Problem(why) => return Err(Error::Conflict(why.clone())),
    };
    let still = |folder: &File| -> Result<()> {
        let now = match read_at(folder, file.name, &file.path) {
            State::Text { text, .. } => Some(version(&text)),
            State::Missing => None,
            State::Problem(why) => return Err(Error::Conflict(why)),
        };
        if now != was {
            return Err(changed(file));
        }
        Ok(())
    };
    let temp = format!(
        ".{}.chauffeur-{}-{}",
        file.name,
        std::process::id(),
        MADE.fetch_add(1, Ordering::Relaxed)
    );
    let mut out = open_at(
        folder,
        &temp,
        libc::O_WRONLY | libc::O_CREAT | libc::O_EXCL,
        mode,
    )
    .with_context(|| format!("could not write beside {}", file.path))?;
    let from = c_name(&temp).context("a temporary name")?;
    let to = c_name(file.name).context("a file name")?;
    let done = (|| -> Result<()> {
        // The mode the file had, whatever the umask made of it at creation.
        if was.is_some() {
            out.set_permissions(std::fs::Permissions::from_mode(mode))
                .context("could not keep the file's mode")?;
        }
        out.write_all(text.as_bytes())
            .and_then(|()| out.sync_all())
            .with_context(|| format!("could not write {}", file.path))?;
        still(folder)?;
        // SAFETY: both names are NUL-terminated strings that outlive the calls.
        let moved = unsafe {
            if was.is_some() {
                libc::renameat(
                    folder.as_raw_fd(),
                    from.as_ptr(),
                    folder.as_raw_fd(),
                    to.as_ptr(),
                )
            } else {
                libc::linkat(
                    folder.as_raw_fd(),
                    from.as_ptr(),
                    folder.as_raw_fd(),
                    to.as_ptr(),
                    0,
                )
            }
        };
        if moved < 0 {
            let error = io::Error::last_os_error();
            if error.kind() == io::ErrorKind::AlreadyExists {
                return Err(changed(file));
            }
            return Err(anyhow::Error::from(error)
                .context(format!("could not replace {}", file.path))
                .into());
        }
        Ok(())
    })();
    // SAFETY: `from` names the temporary file created exclusively above; once renamed, nothing
    // has that name and this fails harmlessly.
    unsafe { libc::unlinkat(folder.as_raw_fd(), from.as_ptr(), 0) };
    done?;
    let _ = folder.sync_all();
    Ok(())
}

pub fn get_for(daemon: &Daemon) -> Result<GlobalInstructions> {
    Ok(get(&Homes::of(daemon)?))
}

pub fn change_for(daemon: &Daemon, params: &InstructionChangeParams) -> Result<GlobalInstructions> {
    change(&Homes::of(daemon)?, params)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    struct Fixture {
        _dir: tempfile::TempDir,
        homes: Homes,
    }

    fn fixture() -> Fixture {
        let dir = tempfile::tempdir().unwrap();
        let homes = Homes {
            claude: dir.path().join(".claude"),
            codex: dir.path().join("codex-home"),
            home: Some(dir.path().to_path_buf()),
        };
        std::fs::create_dir(&homes.claude).unwrap();
        std::fs::create_dir(&homes.codex).unwrap();
        Fixture { _dir: dir, homes }
    }

    impl Fixture {
        fn claude(&self) -> PathBuf {
            self.homes.claude.join(CLAUDE_FILE)
        }
        fn codex(&self) -> PathBuf {
            self.homes.codex.join(CODEX_FILE)
        }
        fn change(&self, change: InstructionChange) -> Result<GlobalInstructions> {
            let shown = get(&self.homes);
            change_with(&self.homes, &shown, change)
        }
    }

    fn change_with(
        homes: &Homes,
        shown: &GlobalInstructions,
        change: InstructionChange,
    ) -> Result<GlobalInstructions> {
        super::change(
            homes,
            &InstructionChangeParams {
                change,
                claude_version: shown.claude.version.clone(),
                codex_version: shown.codex.version.clone(),
            },
        )
    }

    fn read(path: &Path) -> String {
        std::fs::read_to_string(path).unwrap()
    }

    fn parts(all: &GlobalInstructions) -> (Vec<&str>, Vec<&str>, Vec<&str>) {
        let pick = |claude: bool, codex: bool| {
            all.instructions
                .iter()
                .filter(|i| i.claude.is_some() == claude && i.codex.is_some() == codex)
                .map(|i| i.text.as_str())
                .collect()
        };
        (pick(true, true), pick(true, false), pick(false, true))
    }

    use InstructionAgent::{Claude, Codex};

    fn both() -> Vec<InstructionAgent> {
        vec![Claude, Codex]
    }

    #[test]
    fn the_page_shows_what_both_files_hold_and_what_one_holds_alone() {
        let f = fixture();
        std::fs::write(
            f.claude(),
            "# Memory\n\n- Answer in French.\n- Render with   concurrency 1.\n\n## Git\n\nNever force push\nto main.\n",
        )
        .unwrap();
        std::fs::write(
            f.codex(),
            "# Rules\n\n* Never force push to main.\n* Answer in French.\n\nRefuse PRs against main.\n",
        )
        .unwrap();
        let all = get(&f.homes);
        assert_eq!(
            parts(&all),
            (
                vec!["Answer in French.", "Never force push\nto main."],
                vec!["Render with   concurrency 1."],
                vec!["Refuse PRs against main."],
            )
        );
        let git = all
            .instructions
            .iter()
            .find(|i| i.text.starts_with("Never"))
            .unwrap();
        assert_eq!(git.claude, Some(vec!["Memory".into(), "Git".into()]));
        assert_eq!(git.codex, Some(vec!["Rules".into()]));
        assert_eq!(all.claude.path, "~/.claude/CLAUDE.md");
        assert_eq!(all.codex.path, "~/codex-home/AGENTS.md");
    }

    #[test]
    fn layout_is_never_taken_for_an_instruction_and_a_code_block_or_sub_list_stays_whole() {
        let blocks = parse(
            "<!-- a comment\n\nover lines -->\n# Title\n---\n- Parent\n  - child one\n\n  - child two\n- Next\n  lazy\n\n```sh\nmake\n\nmake test\n```\n1. First\n2) Second\n",
        );
        let texts: Vec<&str> = blocks.iter().map(|b| b.text.as_str()).collect();
        assert_eq!(
            texts,
            vec![
                "Parent\n- child one",
                "child two",
                "Next\nlazy",
                "```sh\nmake\n\nmake test\n```",
                "First",
                "Second"
            ]
        );
    }

    #[test]
    fn adding_to_both_appends_to_their_lists_and_leaves_every_other_byte() {
        let f = fixture();
        let claude = "# Memory\r\n\r\n<!-- mine -->\r\n- Answer in French.\r\n\r\n";
        let codex = "Intro paragraph.\n\n- One\n- Two";
        std::fs::write(f.claude(), claude).unwrap();
        std::fs::write(f.codex(), codex).unwrap();
        let all = f
            .change(InstructionChange::Add {
                text: "Run the tests\r\nbefore a commit.  ".into(),
                agents: both(),
            })
            .unwrap();
        assert_eq!(
            read(&f.claude()),
            "# Memory\r\n\r\n<!-- mine -->\r\n- Answer in French.\r\n- Run the tests\r\n  before a commit.\r\n\r\n"
        );
        assert_eq!(
            read(&f.codex()),
            "Intro paragraph.\n\n- One\n- Two\n- Run the tests\n  before a commit.\n"
        );
        assert_eq!(parts(&all).0, vec!["Run the tests\nbefore a commit."]);
    }

    #[test]
    fn a_file_is_created_only_when_something_is_added_to_it() {
        let f = fixture();
        let all = get(&f.homes);
        assert_eq!(
            (all.claude.version.as_ref(), all.claude.problem.as_ref()),
            (None, None)
        );
        assert!(!f.claude().exists() && !f.codex().exists());
        f.change(InstructionChange::Add {
            text: "Answer in French.".into(),
            agents: vec![Codex],
        })
        .unwrap();
        assert!(!f.claude().exists());
        assert_eq!(read(&f.codex()), "- Answer in French.\n");
        let mode = std::fs::metadata(f.codex()).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode & 0o600, 0o600, "{mode:o}");
        assert_eq!(mode & 0o022, 0, "{mode:o}");
    }

    #[test]
    fn an_instruction_already_there_is_added_only_where_it_is_missing() {
        let f = fixture();
        std::fs::write(f.claude(), "- Answer  in French.\n").unwrap();
        f.change(InstructionChange::Add {
            text: "Answer in French.".into(),
            agents: both(),
        })
        .unwrap();
        assert_eq!(read(&f.claude()), "- Answer  in French.\n");
        assert_eq!(read(&f.codex()), "- Answer in French.\n");
        assert!(matches!(
            f.change(InstructionChange::Add {
                text: "Answer in French.".into(),
                agents: both(),
            }),
            Err(Error::Conflict(_))
        ));
    }

    #[test]
    fn sharing_puts_the_instruction_under_the_same_heading_in_the_other_file() {
        let f = fixture();
        std::fs::write(
            f.claude(),
            "# Memory\n\n## Git\n\n- Rebase, never merge main.\n",
        )
        .unwrap();
        let codex = "# Codex\n\n## Git\n\n- Sign commits.\n\n## Other\n\nSomething.\n";
        std::fs::write(f.codex(), codex).unwrap();
        let all = f
            .change(InstructionChange::Share {
                text: "Rebase, never merge main.".into(),
                from: Claude,
            })
            .unwrap();
        assert_eq!(
            read(&f.codex()),
            "# Codex\n\n## Git\n\n- Sign commits.\n- Rebase, never merge main.\n\n## Other\n\nSomething.\n"
        );
        assert_eq!(parts(&all).0, vec!["Rebase, never merge main."]);
        // A paragraph, where no heading matches: at the end, apart.
        std::fs::write(f.codex(), "Keep answers short.").unwrap();
        f.change(InstructionChange::Share {
            text: "Keep answers short.".into(),
            from: Codex,
        })
        .unwrap();
        assert_eq!(
            read(&f.claude()),
            "# Memory\n\n## Git\n\n- Rebase, never merge main.\n\nKeep answers short.\n"
        );
    }

    #[test]
    fn editing_a_shared_instruction_changes_its_lines_in_both_files_and_nothing_else() {
        let f = fixture();
        std::fs::write(
            f.claude(),
            "# A\n\n  1. Answer in\n     French.\n  2. Be brief.\n",
        )
        .unwrap();
        std::fs::write(f.codex(), "Intro.\r\n\r\nAnswer in French.").unwrap();
        f.change(InstructionChange::Edit {
            text: "Answer in French.".into(),
            new_text: "Answer in French,\nwhatever the language asked in.".into(),
            agents: both(),
        })
        .unwrap();
        assert_eq!(
            read(&f.claude()),
            "# A\n\n  1. Answer in French,\n     whatever the language asked in.\n  2. Be brief.\n"
        );
        assert_eq!(
            read(&f.codex()),
            "Intro.\r\n\r\nAnswer in French,\r\nwhatever the language asked in."
        );
    }

    #[test]
    fn removing_takes_the_instruction_and_the_blank_line_that_set_it_apart() {
        let f = fixture();
        std::fs::write(f.claude(), "# A\n\nFirst.\n\nSecond.\n\n- a\n- b\n- c\n").unwrap();
        f.change(InstructionChange::Remove {
            text: "Second.".into(),
            agents: vec![Claude],
        })
        .unwrap();
        assert_eq!(read(&f.claude()), "# A\n\nFirst.\n\n- a\n- b\n- c\n");
        f.change(InstructionChange::Remove {
            text: "b".into(),
            agents: vec![Claude],
        })
        .unwrap();
        assert_eq!(read(&f.claude()), "# A\n\nFirst.\n\n- a\n- c\n");
        std::fs::write(f.codex(), "Keep.\n\nLast").unwrap();
        f.change(InstructionChange::Remove {
            text: "Last".into(),
            agents: vec![Codex],
        })
        .unwrap();
        assert_eq!(read(&f.codex()), "Keep.\n");
    }

    #[test]
    fn a_file_changed_since_it_was_shown_is_not_written_and_no_other_is() {
        let f = fixture();
        std::fs::write(f.claude(), "- One\n").unwrap();
        std::fs::write(f.codex(), "- One\n").unwrap();
        let shown = get(&f.homes);
        std::fs::write(f.codex(), "- One\n- Typed in an editor\n").unwrap();
        let refused = change_with(
            &f.homes,
            &shown,
            InstructionChange::Remove {
                text: "One".into(),
                agents: both(),
            },
        );
        assert!(
            matches!(&refused, Err(Error::ConflictWith(message, _)) if message.contains("AGENTS.md changed")),
            "{refused:?}"
        );
        assert_eq!(read(&f.claude()), "- One\n");
        assert_eq!(read(&f.codex()), "- One\n- Typed in an editor\n");
        // A file made since it was shown as missing is not replaced either.
        let f = fixture();
        let shown = get(&f.homes);
        std::fs::write(f.claude(), "Mine.\n").unwrap();
        assert!(
            change_with(
                &f.homes,
                &shown,
                InstructionChange::Add {
                    text: "x".into(),
                    agents: vec![Claude]
                }
            )
            .is_err()
        );
        assert_eq!(read(&f.claude()), "Mine.\n");
    }

    #[test]
    fn a_file_changed_during_the_write_is_kept_and_the_change_refused() {
        let f = fixture();
        std::fs::write(f.claude(), "- One\n").unwrap();
        let mut loaded = load(&f.homes, Claude);
        std::fs::write(f.claude(), "- One\n- Two\n").unwrap();
        assert!(matches!(
            write(&mut loaded, "- Zero\n"),
            Err(Error::ConflictWith(..))
        ));
        assert_eq!(read(&f.claude()), "- One\n- Two\n");
        let leftovers: Vec<_> = std::fs::read_dir(&f.homes.claude)
            .unwrap()
            .map(|e| e.unwrap().file_name())
            .collect();
        assert_eq!(leftovers, vec![std::ffi::OsString::from(CLAUDE_FILE)]);
    }

    #[test]
    fn a_link_a_hard_link_a_fifo_a_huge_file_or_bytes_not_utf8_are_shown_as_such_and_never_written()
    {
        let f = fixture();
        let elsewhere = f.homes.home.as_ref().unwrap().join("dotfiles.md");
        std::fs::write(&elsewhere, "- Mine\n").unwrap();
        type Make<'a> = Box<dyn Fn(&Path) + 'a>;
        let cases: Vec<(&str, Make)> = vec![
            (
                "symbolic link",
                Box::new(|p| std::os::unix::fs::symlink(&elsewhere, p).unwrap()),
            ),
            (
                "hard link",
                Box::new(|p| std::fs::hard_link(&elsewhere, p).unwrap()),
            ),
            (
                "not a regular file",
                Box::new(|p| {
                    let c = CString::new(p.to_str().unwrap()).unwrap();
                    // SAFETY: a NUL-terminated path.
                    assert_eq!(unsafe { libc::mkfifo(c.as_ptr(), 0o600) }, 0);
                }),
            ),
            (
                "larger than",
                Box::new(|p| std::fs::write(p, vec![b'a'; MAX_BYTES as usize + 1]).unwrap()),
            ),
            (
                "not UTF-8",
                Box::new(|p| std::fs::write(p, b"- caf\xe9\n").unwrap()),
            ),
        ];
        for (why, make) in cases {
            let _ = std::fs::remove_file(f.claude());
            make(&f.claude());
            let shown = get(&f.homes);
            let problem = shown.claude.problem.clone().unwrap_or_default();
            assert!(problem.contains(why), "{why}: {problem}");
            assert_eq!(shown.claude.version, None);
            let refused = f.change(InstructionChange::Add {
                text: "Answer in French.".into(),
                agents: both(),
            });
            assert!(
                matches!(refused, Err(Error::Conflict(_))),
                "{why}: {refused:?}"
            );
            assert!(
                !f.codex().exists(),
                "{why}: nothing written when one file is refused"
            );
            assert_eq!(read(&elsewhere), "- Mine\n");
        }
    }

    #[test]
    fn a_write_keeps_the_files_mode() {
        let f = fixture();
        std::fs::write(f.claude(), "- One\n").unwrap();
        std::fs::set_permissions(f.claude(), std::fs::Permissions::from_mode(0o600)).unwrap();
        f.change(InstructionChange::Add {
            text: "Two".into(),
            agents: vec![Claude],
        })
        .unwrap();
        assert_eq!(read(&f.claude()), "- One\n- Two\n");
        let mode = std::fs::metadata(f.claude()).unwrap().permissions().mode() & 0o7777;
        assert_eq!(mode, 0o600);
    }

    #[test]
    fn codex_s_override_is_the_file_shown_and_edited_when_it_holds_anything() {
        let f = fixture();
        std::fs::write(f.codex(), "- From AGENTS\n").unwrap();
        let over = f.homes.codex.join(CODEX_OVERRIDE);
        std::fs::write(&over, " \n").unwrap();
        let all = get(&f.homes);
        assert_eq!(
            (all.codex.path.as_str(), all.codex.replaces.as_deref()),
            ("~/codex-home/AGENTS.md", None)
        );
        std::fs::write(&over, "- From the override\n").unwrap();
        let all = f
            .change(InstructionChange::Add {
                text: "Added".into(),
                agents: vec![Codex],
            })
            .unwrap();
        assert_eq!(all.codex.path, "~/codex-home/AGENTS.override.md");
        assert_eq!(
            all.codex.replaces.as_deref(),
            Some("~/codex-home/AGENTS.md")
        );
        assert_eq!(read(&over), "- From the override\n- Added\n");
        assert_eq!(read(&f.codex()), "- From AGENTS\n");
    }

    #[test]
    fn an_agent_without_its_folder_is_said_so_and_nothing_is_created_for_it() {
        let f = fixture();
        std::fs::remove_dir(&f.homes.codex).unwrap();
        let all = get(&f.homes);
        assert!(
            all.codex
                .problem
                .unwrap()
                .contains("has not run on this machine")
        );
        assert!(
            f.change(InstructionChange::Add {
                text: "x".into(),
                agents: both()
            })
            .is_err()
        );
        assert!(!f.homes.codex.exists() && !f.claude().exists());
    }

    #[test]
    fn a_text_that_would_not_read_back_as_one_instruction_is_refused() {
        let f = fixture();
        std::fs::write(f.claude(), "First.\n\nSecond.\n").unwrap();
        for text in [
            "Line\n- a list",
            "Two\n\nparagraphs",
            "  ",
            "Line\n# Heading",
        ] {
            let refused = f.change(InstructionChange::Edit {
                text: "First.".into(),
                new_text: text.into(),
                agents: vec![Claude],
            });
            assert!(
                matches!(refused, Err(Error::BadRequestWith(..))),
                "{text:?}: {refused:?}"
            );
        }
        assert_eq!(read(&f.claude()), "First.\n\nSecond.\n");
    }

    #[test]
    fn an_empty_item_is_no_instruction_and_the_next_one_still_gets_its_space() {
        let f = fixture();
        std::fs::write(f.claude(), "- One\n-\n").unwrap();
        let all = f
            .change(InstructionChange::Add {
                text: "Two".into(),
                agents: vec![Claude],
            })
            .unwrap();
        assert_eq!(read(&f.claude()), "- One\n-\n- Two\n");
        assert_eq!(parts(&all).1, vec!["One", "Two"]);
    }

    #[test]
    fn an_ordered_list_gets_its_next_number() {
        assert_eq!(next_mark("1. "), "2. ");
        assert_eq!(next_mark("  9.  "), "  10. ");
        assert_eq!(next_mark("9. "), "10. ");
        assert_eq!(next_mark("* "), "* ");
    }
}
