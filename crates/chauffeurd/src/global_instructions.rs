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
//! link, a file that is not regular or not UTF-8 is neither read nor written. Reviews writes
//! through here too: the instructions a subject adds and removes, and the allow rules of Claude
//! Code's `settings.json`, with the same checks. Nothing else of Claude Code's or Codex's folders
//! is read or written.

use std::collections::{HashMap, VecDeque};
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
    GlobalInstructions, Instruction, InstructionAgent, InstructionAt, InstructionChange,
    InstructionChangeParams, InstructionFile, InstructionPlace,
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
    /// The agent's folder does not exist: it has not run on this machine.
    no_folder: bool,
    /// The folder's device and inode: a dotfiles link pointed elsewhere is another file.
    place: Option<(u64, u64)>,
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

    /// A missing file has one too, bound to its folder: no file in another profile's folder is
    /// not the absence shown.
    fn version(&self) -> Option<String> {
        match &self.state {
            State::Text { text, .. } => Some(version(self.place, self.name, Some(text))),
            State::Missing => Some(version(self.place, self.name, None)),
            State::Problem(_) => None,
        }
    }

    fn info(&self) -> InstructionFile {
        InstructionFile {
            agent: self.agent,
            path: self.path.clone(),
            replaces: self.replaces.clone(),
            version: self.version(),
            missing: matches!(self.state, State::Missing),
            problem: match &self.state {
                State::Problem(why) => Some(why.clone()),
                _ => None,
            },
        }
    }
}

/// The file's folder and name are part of its version: Codex's file shown as `AGENTS.md` is not
/// the same file once an `AGENTS.override.md` takes its place, nor is a file whose folder is a
/// link now pointed at another profile, whatever they hold.
fn version(place: Option<(u64, u64)>, name: &str, text: Option<&str>) -> String {
    let mut hash = Sha256::new();
    if let Some((dev, ino)) = place {
        hash.update(format!("{dev}:{ino}/").as_bytes());
    }
    hash.update(name.as_bytes());
    match text {
        Some(text) => {
            hash.update([0]);
            hash.update(text.as_bytes());
        }
        None => hash.update([1]),
    }
    hex::encode(hash.finalize())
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
    let too_large = || {
        State::Problem(format!(
            "{shown} is larger than {} KB: Chauffeur leaves it to your editor",
            MAX_BYTES / 1024
        ))
    };
    if meta.len() > MAX_BYTES {
        return too_large();
    }
    let mut bytes = Vec::new();
    if let Err(error) = file.take(MAX_BYTES + 1).read_to_end(&mut bytes) {
        return State::Problem(format!("{shown} could not be read: {error}"));
    }
    // It grew since its size was read.
    if bytes.len() as u64 > MAX_BYTES {
        return too_large();
    }
    match String::from_utf8(bytes) {
        Ok(text) => match unreadable(&text) {
            Some(why) => {
                State::Problem(format!("{shown} {why}: Chauffeur leaves it to your editor"))
            }
            None => State::Text {
                text,
                mode: meta.mode() & 0o7777,
            },
        },
        Err(_) => State::Problem(format!(
            "{shown} is not UTF-8 text: Chauffeur leaves it as it is. Save it as UTF-8 in your editor"
        )),
    }
}

/// What makes a file's text one the page does not read: the same for what it would write.
fn unreadable(text: &str) -> Option<&'static str> {
    if text.len() as u64 > MAX_BYTES {
        Some("is larger than 1024 KB")
    } else if text.starts_with('\u{feff}') {
        // A byte order mark hides what starts the first line from the reading here.
        Some("starts with a byte order mark")
    } else if text.replace("\r\n", "").contains('\r') {
        // Lines ended by a lone CR read as one line here, and as several in Markdown.
        Some("ends lines with a lone carriage return")
    } else {
        None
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

/// Whether Codex reads `AGENTS.override.md` in `folder`: when it holds anything but blanks, or
/// cannot be read (Codex might).
fn codex_reads_override(folder: &File, shown: &str) -> Option<State> {
    let state = read_at(folder, CODEX_OVERRIDE, shown);
    let empty = matches!(&state, State::Missing)
        || matches!(&state, State::Text { text, .. } if text.trim().is_empty());
    (!empty).then_some(state)
}

fn load(homes: &Homes, agent: InstructionAgent) -> Loaded {
    let (folder_path, name) = match agent {
        InstructionAgent::Claude => (&homes.claude, CLAUDE_FILE),
        InstructionAgent::Codex => (&homes.codex, CODEX_FILE),
    };
    let mut loaded = load_at(homes, agent, folder_path, name);
    let shown = |name: &str| homes.shown(&folder_path.join(name));
    if agent == InstructionAgent::Codex
        && let Some(folder) = &loaded.folder
        && let Some(state) = codex_reads_override(folder, &shown(CODEX_OVERRIDE))
    {
        loaded.name = CODEX_OVERRIDE;
        loaded.path = shown(CODEX_OVERRIDE);
        loaded.replaces = Some(shown(CODEX_FILE));
        loaded.state = state;
    }
    loaded
}

/// The file `name` of an agent's folder, as read now.
fn load_at(
    homes: &Homes,
    agent: InstructionAgent,
    folder_path: &Path,
    name: &'static str,
) -> Loaded {
    let mut loaded = Loaded {
        agent,
        folder: None,
        no_folder: false,
        place: None,
        name,
        path: homes.shown(&folder_path.join(name)),
        replaces: None,
        state: State::Missing,
    };
    let folder = match open_folder(folder_path) {
        Ok(Some(folder)) => folder,
        Ok(None) => {
            loaded.no_folder = true;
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
    loaded.place = folder.metadata().ok().map(|meta| (meta.dev(), meta.ino()));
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

/// A file's instructions with their places; an empty list item (`-` alone) holds none.
fn placed(text: &str) -> Vec<(Block, InstructionPlace)> {
    let mut seen: HashMap<String, u32> = HashMap::new();
    parse(text)
        .blocks
        .into_iter()
        .filter(|b| !b.key.is_empty())
        .map(|block| {
            let nth = seen.entry(block.key.clone()).or_default();
            let place = InstructionPlace {
                headings: block.headings.clone(),
                nth: *nth,
            };
            *nth += 1;
            (block, place)
        })
        .collect()
}

fn listed(claude: &Loaded, codex: &Loaded) -> GlobalInstructions {
    let ours = placed(claude.text());
    let theirs = placed(codex.text());
    let mut count: HashMap<&str, [u32; 2]> = HashMap::new();
    for (side, list) in [&ours, &theirs].into_iter().enumerate() {
        for (block, _) in list {
            count.entry(&block.key).or_default()[side] += 1;
        }
    }
    let repeated = |key: &str| count.get(key).is_some_and(|[a, b]| *a > 1 || *b > 1);
    let mut unmatched: HashMap<&str, VecDeque<usize>> = HashMap::new();
    for (i, (block, _)) in theirs.iter().enumerate() {
        unmatched.entry(&block.key).or_default().push_back(i);
    }
    let mut matched = vec![false; theirs.len()];
    let mut instructions: Vec<Instruction> = ours
        .iter()
        .map(|(block, place)| {
            let codex = unmatched
                .get_mut(block.key.as_str())
                .and_then(VecDeque::pop_front)
                .map(|i| {
                    matched[i] = true;
                    theirs[i].1.clone()
                });
            Instruction {
                text: block.text.clone(),
                claude: Some(place.clone()),
                codex,
                repeated: repeated(&block.key),
            }
        })
        .collect();
    instructions.extend(
        theirs
            .iter()
            .zip(&matched)
            .filter(|(_, matched)| !**matched)
            .map(|((block, place), _)| Instruction {
                text: block.text.clone(),
                claude: None,
                codex: Some(place.clone()),
                repeated: repeated(&block.key),
            }),
    );
    GlobalInstructions {
        claude: claude.info(),
        codex: codex.info(),
        instructions,
    }
}

/// Applies `params.change` to the files it touches, each only if it is still the version shown,
/// and returns both files read again. Both new files are made before either is put in place.
pub fn change(homes: &Homes, params: &InstructionChangeParams) -> Result<GlobalInstructions> {
    let _writes = WRITES.lock().unwrap();
    let files = [
        load(homes, InstructionAgent::Claude),
        load(homes, InstructionAgent::Codex),
    ];
    let file = |agent| {
        files
            .iter()
            .find(|f| f.agent == agent)
            .expect("both loaded")
    };
    let shown_version = |agent| match agent {
        InstructionAgent::Claude => params.claude_version.as_deref(),
        InstructionAgent::Codex => params.codex_version.as_deref(),
    };
    // The versions first: an instruction gone from a file changed meanwhile is that change. A
    // shared instruction's file is checked too: where it sits there says where it goes.
    let mut read = touched(&params.change);
    if let InstructionChange::Share { from, .. } = &params.change {
        read.push(from.agent);
    }
    for agent in read {
        let file = file(agent);
        if file.version().as_deref() != shown_version(agent) {
            return Err(changed(file));
        }
        if let State::Problem(why) = &file.state {
            return Err(Error::ConflictWith(
                why.clone(),
                json!({ "changed": file.agent }),
            ));
        }
    }
    let planned = plan(&files, &params.change)?;
    let first = planned.first().map(|(agent, _)| *agent);
    let left = write(
        planned
            .into_iter()
            .map(|(agent, text)| (file(agent), text))
            .collect(),
    )?;
    if !left.is_empty() {
        return Err(Error::ConflictWith(
            format!(
                "The change was made, but Chauffeur could not remove its temporary file {}: \
                 remove it by hand",
                left.join(" and ")
            ),
            json!({ "changed": first }),
        ));
    }
    Ok(get(homes))
}

/// Writes each file its new text: all are staged before any is put in place, and a file that
/// cannot be puts the ones before back as they were.
/// Returns, the change being made, the temporary files it could not remove.
fn write(planned: Vec<(&Loaded, String)>) -> Result<Vec<String>> {
    let mut staged: Vec<(&Loaded, Staged)> = Vec::new();
    for (file, text) in planned {
        match stage(file, text) {
            Ok(one) => staged.push((file, one)),
            Err(error) => {
                for (file, one) in &staged {
                    discard(file, &one.temp);
                }
                return Err(error);
            }
        }
    }
    // Each file is put in place, its former version kept aside until every file is: a file that
    // cannot be puts the ones before back as they were.
    let mut done: Vec<(&Loaded, Staged, Done)> = Vec::new();
    let mut staged = staged.into_iter();
    while let Some((file, one)) = staged.next() {
        match commit(file, &one) {
            Ok(how) => done.push((file, one, how)),
            Err(error) => {
                for (file, one) in staged.by_ref() {
                    discard(file, &one.temp);
                }
                let mut kept = Vec::new();
                for (file, one, how) in done.into_iter().rev() {
                    if let Err(undone) = undo(file, &one, how) {
                        kept.push(undone.to_string());
                    }
                }
                if kept.is_empty() {
                    return Err(error);
                }
                return Err(Error::ConflictWith(
                    format!("{error}. {}", kept.join(". ")),
                    json!({ "changed": file.agent, "kept": true }),
                ));
            }
        }
    }
    Ok(done
        .iter()
        .filter_map(|(file, one, _)| finish(file, one))
        .collect())
}

/// The files a change may write.
fn touched(change: &InstructionChange) -> Vec<InstructionAgent> {
    let mut agents: Vec<InstructionAgent> = match change {
        InstructionChange::Add { agents, .. } => agents.clone(),
        InstructionChange::Share { from, .. } => vec![other(from.agent)],
        InstructionChange::Edit { at, .. } | InstructionChange::Remove { at, .. } => {
            at.iter().map(|at| at.agent).collect()
        }
    };
    agents.sort_by_key(|agent| *agent == InstructionAgent::Codex);
    agents.dedup();
    agents
}

fn other(agent: InstructionAgent) -> InstructionAgent {
    match agent {
        InstructionAgent::Claude => InstructionAgent::Codex,
        InstructionAgent::Codex => InstructionAgent::Claude,
    }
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
    let mut planned = Vec::new();
    match change {
        InstructionChange::Add { text, .. } => {
            let text = new_text(text)?;
            let key = key_of(&text);
            for agent in touched(change) {
                let loaded = file(agent);
                let parsed = parse(loaded.text());
                if parsed.blocks.iter().any(|b| b.key == key) {
                    continue;
                }
                let end = lines(loaded.text()).len();
                planned.push((agent, insert(loaded, &parsed, (0, end), &text, true)?));
            }
            if planned.is_empty() {
                return Err(Error::Conflict(
                    "This instruction is already there: nothing to add".into(),
                ));
            }
        }
        InstructionChange::Share { text, from } => {
            let block = find(file(from.agent), text, from.nth)?;
            let target = file(other(from.agent));
            let parsed = parse(target.text());
            if parsed.blocks.iter().any(|b| b.key == block.key) {
                return Err(Error::Conflict(format!(
                    "{} already holds this instruction",
                    target.path
                )));
            }
            let range = section(target.text(), &parsed, &block.headings);
            planned.push((
                target.agent,
                insert(target, &parsed, range, &block.text, block.item.is_some())?,
            ));
        }
        InstructionChange::Edit {
            text,
            new_text: replacement,
            ..
        } => {
            let replacement = new_text(replacement)?;
            for at in places(change)? {
                let loaded = file(at.agent);
                let block = changeable(find(loaded, text, at.nth)?, loaded)?;
                planned.push((at.agent, replace(loaded, &block, &replacement)?));
            }
        }
        InstructionChange::Remove { text, .. } => {
            for at in places(change)? {
                let loaded = file(at.agent);
                let block = changeable(find(loaded, text, at.nth)?, loaded)?;
                planned.push((at.agent, remove(loaded, &block)?));
            }
        }
    }
    // What is written is a file the page reads again.
    for (agent, text) in &planned {
        if let Some(why) = unreadable(text) {
            return Err(Error::BadRequest(format!(
                "After this change {} {why}: make it in your editor",
                file(*agent).path
            )));
        }
    }
    Ok(planned)
}

/// The places an edit or a removal names, one per file.
fn places(change: &InstructionChange) -> Result<Vec<InstructionAt>> {
    let (InstructionChange::Edit { at, .. } | InstructionChange::Remove { at, .. }) = change else {
        return Ok(Vec::new());
    };
    let agents = touched(change);
    if agents.is_empty() || agents.len() != at.len() {
        return Err(Error::BadRequest(
            "Name the instruction once in each file it changes".into(),
        ));
    }
    Ok(agents
        .into_iter()
        .filter_map(|agent| at.iter().find(|at| at.agent == agent).copied())
        .collect())
}

/// The `nth` instruction of `file` with the words of `text`.
fn find(file: &Loaded, text: &str, nth: u32) -> Result<Block> {
    let key = key_of(text);
    parse(file.text())
        .blocks
        .into_iter()
        .filter(|block| block.key == key)
        .nth(nth as usize)
        .ok_or_else(|| {
            Error::ConflictWith(
                format!(
                    "{} no longer holds this instruction: here it is as it is now",
                    file.path
                ),
                json!({ "changed": file.agent }),
            )
        })
}

/// `block`, when the page can change it surely: CommonMark itself reads its lines as one
/// paragraph of the document, or one list item of a list of the document holding one paragraph
/// and nothing else, without HTML or a comment. Anything else (a block inside another, code, a
/// quote, a table, HTML, a span the reading here bounded otherwise) is left to the editor.
fn changeable(block: Block, file: &Loaded) -> Result<Block> {
    if block.unsure || !confirmed(file.text(), block.start, block.end) {
        return Err(Error::BadRequest(format!(
            "This instruction holds more than plain text in {} (a comment, a quote, HTML, a table, \
             code, a sub-list, or a line not indented under it): change it in your editor",
            file.path
        )));
    }
    Ok(block)
}

/// Whether CommonMark reads the lines `start..end` of `text` as one plain paragraph or one plain
/// list item at the document's top level. Ranges are compared without the indentation before
/// them and the line endings and blank lines after them.
fn confirmed(text: &str, start: usize, end: usize) -> bool {
    use pulldown_cmark::{Event, Options, Parser, Tag, TagEnd};
    let all = lines(text);
    let offset = |line: usize| all[..line].iter().map(|l| l.len()).sum::<usize>();
    let span = |from: usize, to: usize| {
        let from =
            from + text[from..to].len() - text[from..to].trim_start_matches([' ', '\t']).len();
        let to = from
            + text[from..to]
                .trim_end_matches([' ', '\t', '\r', '\n'])
                .len();
        (from, to)
    };
    let wanted = span(offset(start), offset(end));
    /// The top-level paragraph or item being read.
    struct Reading {
        span: (usize, usize),
        item: bool,
        plain: bool,
        paragraphs: usize,
        /// The bytes CommonMark says what they are, inside an item.
        covered: Vec<std::ops::Range<usize>>,
    }
    let mut depth = 0usize;
    let mut current: Option<Reading> = None;
    for (event, range) in Parser::new_ext(text, Options::ENABLE_TABLES).into_offset_iter() {
        // Inside the item: a start or a leaf at depth 2 or more, an end below its own.
        let inside = match event {
            Event::End(_) => depth > 2,
            _ => depth > 1,
        };
        if let Some(reading) = current.as_mut()
            && inside
        {
            reading.covered.push(range.clone());
        }
        match event {
            Event::Start(tag) => {
                let top_paragraph = depth == 0 && matches!(tag, Tag::Paragraph);
                let top_item = depth == 1 && matches!(tag, Tag::Item) && current.is_none();
                if top_paragraph || top_item {
                    current = Some(Reading {
                        span: span(range.start, range.end),
                        item: top_item,
                        plain: true,
                        paragraphs: 0,
                        covered: Vec::new(),
                    });
                } else if let Some(reading) = current.as_mut() {
                    // Inside an item, one paragraph and nothing else.
                    match tag {
                        Tag::Paragraph if depth == 2 => reading.paragraphs += 1,
                        Tag::Emphasis | Tag::Strong | Tag::Strikethrough | Tag::Link { .. } => {}
                        _ => reading.plain = false,
                    }
                    if reading.paragraphs > 1 {
                        reading.plain = false;
                    }
                }
                depth += 1;
            }
            Event::End(tag) => {
                depth -= 1;
                let closes = (depth == 0 && matches!(tag, TagEnd::Paragraph))
                    || (depth == 1 && matches!(tag, TagEnd::Item));
                if closes
                    && let Some(reading) = current.take()
                    && reading.span == wanted
                {
                    return reading.plain && (!reading.item || covered(text, &reading));
                }
            }
            Event::Html(_) | Event::InlineHtml(_) => {
                if let Some(reading) = current.as_mut() {
                    reading.plain = false;
                }
            }
            _ => {}
        }
    }
    return false;

    /// Every byte of an item after its mark that is not blank is one CommonMark placed in it:
    /// a link definition, which it reads apart, is not.
    fn covered(text: &str, reading: &Reading) -> bool {
        let (from, to) = reading.span;
        let line_end = text[from..].find('\n').map_or(to, |n| from + n);
        let mark = item(&text[from..line_end]).map_or(0, |(_, bytes)| bytes);
        let mut ranges = reading.covered.clone();
        ranges.sort_by_key(|range| range.start);
        // One pass: the ranges sorted by start, the furthest end reached so far.
        let mut next = ranges.iter().peekable();
        let mut reach = 0;
        (from + mark..to).all(|at| {
            while let Some(range) = next.next_if(|range| range.start <= at) {
                reach = reach.max(range.end);
            }
            text.as_bytes()[at].is_ascii_whitespace() || at < reach
        })
    }
}

/// A new instruction's text, its line endings `\n`; refused when empty, several paragraphs, or
/// holding what the file would read as its layout.
fn new_text(text: &str) -> Result<String> {
    let refused = |message: &str| {
        Err(Error::BadRequestWith(
            message.into(),
            json!({ "field": "text" }),
        ))
    };
    let text = text.replace("\r\n", "\n");
    if text.contains('\r') {
        return refused(
            "An instruction cannot hold a lone carriage return: end its lines with Enter",
        );
    }
    let lines: Vec<&str> = text
        .trim_matches(|c| matches!(c, ' ' | '\t' | '\n'))
        .split('\n')
        .map(|line| line.trim_end_matches([' ', '\t']))
        .collect();
    if lines.iter().all(|line| line.is_empty()) {
        return refused("An instruction needs a text: type one");
    }
    if lines.iter().any(|line| line.is_empty()) {
        return refused(
            "An instruction is one paragraph: remove the blank lines, or add each part as its own instruction",
        );
    }
    if lines.iter().map(|line| line.trim_start()).any(|line| {
        heading(line).is_some()
            || fence(line).is_some()
            || rule(line)
            || underline(line).is_some()
            || line.contains("<!--")
    }) {
        return refused(
            "An instruction cannot hold a heading, a rule, a code fence or a comment: edit the file in your editor for that",
        );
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
    /// Where it ends follows Markdown rules the page does not: an HTML block, a fence never
    /// closed, a list item running on a line not indented under its text. Left to the editor.
    unsure: bool,
}

/// A heading of a file: its line, level and title.
#[derive(Clone, Debug, PartialEq)]
struct Heading {
    line: usize,
    level: usize,
    title: String,
}

struct Parsed {
    blocks: Vec<Block>,
    headings: Vec<Heading>,
}

/// The file's lines, each with its line ending; the last may have none.
fn lines(text: &str) -> Vec<&str> {
    text.split_inclusive('\n').collect()
}

/// A blank line, as Markdown has it: spaces and tabs only (a no-break space is text).
fn blank(line: &str) -> bool {
    line.chars().all(|c| matches!(c, ' ' | '\t' | '\r' | '\n'))
}

fn content(line: &str) -> &str {
    line.strip_suffix('\n')
        .map(|line| line.strip_suffix('\r').unwrap_or(line))
        .unwrap_or(line)
}

/// The bytes of a line's indentation.
fn indent_of(line: &str) -> usize {
    line.len() - line.trim_start_matches([' ', '\t']).len()
}

/// The columns of a line's indentation, a tab reaching the next multiple of 4.
fn width(line: &str) -> usize {
    line.chars()
        .take_while(|c| matches!(c, ' ' | '\t'))
        .fold(0, |col, c| {
            if c == '\t' {
                col + 4 - col % 4
            } else {
                col + 1
            }
        })
}

/// The byte where `columns` of a line's indentation end (or its indentation does).
fn after_columns(line: &str, columns: usize) -> usize {
    let mut col = 0;
    for (i, c) in line.char_indices() {
        if col >= columns || !matches!(c, ' ' | '\t') {
            return i;
        }
        col = if c == '\t' {
            col + 4 - col % 4
        } else {
            col + 1
        };
    }
    line.len()
}

fn key_of(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// An ATX heading's level and title.
fn heading(line: &str) -> Option<(usize, String)> {
    if width(line) > 3 {
        return None;
    }
    let rest = line.trim_start_matches([' ', '\t']);
    let level = rest.chars().take_while(|c| *c == '#').count();
    let after = &rest[level..];
    ((1..=6).contains(&level) && (after.is_empty() || after.starts_with([' ', '\t']))).then(|| {
        let title = after
            .trim_matches([' ', '\t'])
            .trim_end_matches('#')
            .trim_end_matches([' ', '\t']);
        (level, title.to_string())
    })
}

/// A setext heading's underline under a paragraph (`===` or `---`): its level.
fn underline(line: &str) -> Option<usize> {
    let marks = line.trim_matches([' ', '\t']);
    if width(line) > 3 || marks.is_empty() {
        return None;
    }
    if marks.chars().all(|c| c == '=') {
        Some(1)
    } else if marks.chars().all(|c| c == '-') {
        Some(2)
    } else {
        None
    }
}

/// A thematic break (`---`, `***`, `_ _ _`).
fn rule(line: &str) -> bool {
    let marks: String = line.chars().filter(|c| !matches!(c, ' ' | '\t')).collect();
    width(line) <= 3
        && marks.len() >= 3
        && ['-', '*', '_']
            .iter()
            .any(|mark| marks.chars().all(|c| c == *mark))
}

/// An opening code fence: its mark (```` ``` ````, `~~~~`...).
fn fence(line: &str) -> Option<String> {
    if width(line) > 3 {
        return None;
    }
    let rest = line.trim_start_matches([' ', '\t']);
    ['`', '~'].into_iter().find_map(|c| {
        let mark: String = rest.chars().take_while(|x| *x == c).collect();
        // A backtick fence's info string holds no backtick: "```code``` text" is a paragraph.
        let info = &rest[mark.len()..];
        (mark.len() >= 3 && !(c == '`' && info.contains('`'))).then_some(mark)
    })
}

/// The start of an HTML block, and what ends it when it runs across blank lines (else a blank
/// line does).
fn html(line: &str) -> Option<Option<HtmlEnd>> {
    let rest = line.trim_start_matches([' ', '\t']);
    if width(line) > 3 || !rest.starts_with('<') || comment(line) {
        return None;
    }
    let after = &rest[1..];
    if after.starts_with("![CDATA[") {
        return Some(Some(HtmlEnd::Text("]]>")));
    }
    if after.starts_with('?') {
        return Some(Some(HtmlEnd::Text("?>")));
    }
    if after.starts_with('!') && after[1..].starts_with(|c: char| c.is_ascii_alphabetic()) {
        return Some(Some(HtmlEnd::Text(">")));
    }
    if !after.starts_with(|c: char| c.is_ascii_alphabetic() || c == '/') {
        return None;
    }
    let name: String = after
        .chars()
        .take_while(char::is_ascii_alphanumeric)
        .collect::<String>()
        .to_ascii_lowercase();
    Some(
        ["pre", "script", "style", "textarea"]
            .contains(&name.as_str())
            .then_some(HtmlEnd::Tag(name)),
    )
}

enum HtmlEnd {
    /// `</name>` exactly, in any case.
    Tag(String),
    Text(&'static str),
}

impl HtmlEnd {
    fn on(&self, line: &str) -> bool {
        match self {
            HtmlEnd::Text(end) => line.contains(end),
            HtmlEnd::Tag(name) => line.to_ascii_lowercase().contains(&format!("</{name}>")),
        }
    }
}

/// Whether `line` closes a fence opened with `mark`: the same character at least as many times,
/// and nothing after it.
fn closes(line: &str, mark: &str) -> bool {
    let c = mark.chars().next().expect("a fence has a mark");
    let rest = line.trim_start_matches([' ', '\t']);
    let run = rest.chars().take_while(|x| *x == c).count();
    width(line) <= 3 && run >= mark.len() && blank(&rest[run..])
}

fn comment(line: &str) -> bool {
    line.trim_start_matches([' ', '\t']).starts_with("<!--")
}

/// A link reference definition (`[label]: destination`).
fn definition(line: &str) -> bool {
    let rest = line.trim_start_matches([' ', '\t']);
    width(line) <= 3
        && rest.starts_with('[')
        && rest
            .find("]:")
            .is_some_and(|end| end > 1 && !rest[1..end].contains(']'))
}

fn quote(line: &str) -> bool {
    width(line) <= 3 && line.trim_start_matches([' ', '\t']).starts_with('>')
}

/// Where a list item's text starts, after its indentation, its mark and the space after it: its
/// column, and its byte.
fn item(line: &str) -> Option<(usize, usize)> {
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
    let column = width(line) + mark;
    if blank(after) {
        return Some((column + 1, line.len()));
    }
    if !after.starts_with([' ', '\t']) {
        return None;
    }
    // The whitespace after the mark, in columns, a tab reaching the next multiple of 4: up to 4
    // columns of it lead to the text; more, and the text is indented code one column on.
    let (mut col, mut bytes) = (column, indent + mark);
    for c in after.chars().take_while(|c| matches!(c, ' ' | '\t')) {
        col = if c == '\t' {
            col + 4 - col % 4
        } else {
            col + 1
        };
        bytes += 1;
    }
    if col - column > 4 {
        return Some((column + 1, indent + mark + 1));
    }
    Some((col, bytes))
}

/// A list item that may interrupt a paragraph: one with text, numbered from 1 when numbered.
fn starts_list(line: &str) -> bool {
    item(line).is_some_and(|(_, bytes)| {
        let rest = line.trim_start_matches([' ', '\t']);
        !blank(&line[bytes.min(line.len())..])
            && (rest.starts_with(['-', '*', '+'])
                || rest.starts_with("1.")
                || rest.starts_with("1)"))
    })
}

/// What ends a list item's lazy lines.
fn interrupts(line: &str) -> bool {
    blank(line)
        || heading(line).is_some()
        || rule(line)
        || fence(line).is_some()
        || item(line).is_some()
        || comment(line)
        || quote(line)
        || html(line).is_some()
}

/// What ends a paragraph: a numbered line other than 1 does not.
fn ends_paragraph(line: &str) -> bool {
    blank(line)
        || heading(line).is_some()
        || rule(line)
        || fence(line).is_some()
        || starts_list(line)
        || comment(line)
        || quote(line)
        || html(line).is_some()
}

fn parse(text: &str) -> Parsed {
    let all = lines(text);
    let line = |i: usize| content(all[i]);
    let mut blocks = Vec::new();
    let mut found = Vec::new();
    let mut headings: Vec<(usize, String)> = Vec::new();
    let mut enter = |found: &mut Vec<Heading>, at: usize, level: usize, title: String| {
        headings.retain(|(other, _)| *other < level);
        headings.push((level, title.clone()));
        found.push(Heading {
            line: at,
            level,
            title,
        });
        headings
            .iter()
            .map(|(_, title)| title.clone())
            .collect::<Vec<_>>()
    };
    let mut under: Vec<String> = Vec::new();
    let mut i = 0;
    while i < all.len() {
        let current = line(i);
        if blank(current) || rule(current) {
            i += 1;
        } else if let Some((level, title)) = heading(current) {
            under = enter(&mut found, i, level, title);
            i += 1;
        } else if comment(current) {
            while i < all.len() && !line(i).contains("-->") {
                i += 1;
            }
            i += 1;
        } else {
            let start = i;
            let mut unsure = false;
            let (column, item_mark) = if let Some(end) = html(current) {
                // Read whole, and left to the editor: HTML ends by its own rules.
                unsure = true;
                match end {
                    Some(end) => {
                        while i < all.len() && !end.on(line(i)) {
                            i += 1;
                        }
                        i = (i + 1).min(all.len());
                    }
                    None => {
                        while i < all.len() && !blank(line(i)) {
                            i += 1;
                        }
                    }
                }
                (None, None)
            } else if width(current) >= 4 {
                // Indented code, up to the first line less indented: left to the editor.
                unsure = true;
                i += 1;
                while i < all.len() {
                    let next = (i..all.len()).find(|&n| !blank(line(n)));
                    match next {
                        Some(n) if width(line(n)) >= 4 => i = n + 1,
                        _ => break,
                    }
                }
                (None, None)
            } else if definition(current) {
                // A link definition: a line of its own, left to the editor.
                unsure = true;
                i += 1;
                (None, None)
            } else if let Some(mark) = fence(current) {
                i += 1;
                while i < all.len() && !closes(line(i), &mark) {
                    i += 1;
                }
                // A fence never closed runs to the end of the file: left to the editor.
                unsure = i == all.len();
                i = (i + 1).min(all.len());
                (None, None)
            } else if let Some((column, bytes)) = item(current) {
                // A fence opened inside the item, and whether its last line was paragraph text,
                // which alone continues on a line less indented (a lazy line).
                let mut open: Option<String> = None;
                let mut ran_on = false;
                let mut lazy = follow(&mut open, &current[bytes.min(current.len())..]);
                i += 1;
                while i < all.len() {
                    let next = line(i);
                    if blank(next) {
                        // A blank line inside the item when what follows is indented under it.
                        let after = (i..all.len()).find(|&n| !blank(line(n)));
                        match after {
                            Some(n) if width(line(n)) >= column => i = n,
                            _ => break,
                        }
                        // No lazy line after a blank one.
                        lazy = false;
                    } else if width(next) >= column {
                        // Indented under its text, a comment or a fence line is the item's own.
                        lazy = follow(&mut open, &next[after_columns(next, column)..]);
                        i += 1;
                    } else if !lazy || interrupts(next) {
                        break;
                    } else {
                        ran_on = true;
                        i += 1;
                    }
                }
                // An empty item (`-`) has no space after its mark: the text it gets needs one.
                let mark = &current[..bytes.min(current.len())];
                let mark = if mark.ends_with([' ', '\t']) {
                    mark.to_string()
                } else {
                    format!("{mark} ")
                };
                (Some((column, bytes, ran_on)), Some(mark))
            } else {
                i += 1;
                let mut setext = None;
                while i < all.len() {
                    if let Some(level) = underline(line(i)) {
                        setext = Some(level);
                        break;
                    }
                    if ends_paragraph(line(i)) {
                        break;
                    }
                    i += 1;
                }
                if let Some(level) = setext {
                    let title = key_of(&(start..i).map(line).collect::<Vec<_>>().join(" "));
                    under = enter(&mut found, start, level, title);
                    i += 1;
                    continue;
                }
                (None, None)
            };
            // A list item's lines lose the columns of its mark; a paragraph's, those of its first.
            let columns = column.map_or(width(current), |(columns, _, _)| columns);
            let text = (start..i)
                .map(|n| {
                    let raw = line(n);
                    let cut = match (n == start, column) {
                        (true, Some((_, bytes, _))) => bytes.min(raw.len()),
                        _ => after_columns(raw, columns),
                    };
                    raw[cut..].trim_end_matches([' ', '\t'])
                })
                .collect::<Vec<_>>()
                .join("\n");
            blocks.push(Block {
                start,
                end: i,
                key: key_of(&text),
                text,
                headings: under.clone(),
                indent: match column {
                    Some((columns, _, _)) => " ".repeat(columns),
                    None => current[..indent_of(current)].to_string(),
                },
                unsure: unsure || column.is_some_and(|(_, _, ran_on)| ran_on),
                item: item_mark,
            });
        }
    }
    Parsed {
        blocks,
        headings: found,
    }
}

/// Follows the fences of an item's own text, line by line (`own`, without the item's
/// indentation): whether the line is paragraph text, which a lazy line may continue.
fn follow(open: &mut Option<String>, own: &str) -> bool {
    match open.take() {
        Some(mark) if closes(own, &mark) => false,
        Some(mark) => {
            *open = Some(mark);
            false
        }
        None => {
            *open = fence(own);
            // Paragraph text alone: not a fence, a heading, a rule, a comment or indented code.
            open.is_none()
                && heading(own).is_none()
                && underline(own).is_none()
                && !rule(own)
                && !comment(own)
                && !quote(own)
                && width(own) < 4
        }
    }
}

/// The lines under the deepest of `headings` that the text has too, else the whole text.
fn section(text: &str, parsed: &Parsed, headings: &[String]) -> (usize, usize) {
    let total = lines(text).len();
    for wanted in headings.iter().rev() {
        if let Some(found) = parsed.headings.iter().find(|h| &h.title == wanted) {
            let end = parsed
                .headings
                .iter()
                .find(|h| h.line > found.line && h.level <= found.level)
                .map_or(total, |h| h.line);
            return (found.line + 1, end);
        }
    }
    (0, total)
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

/// The text with `text` added at the end of the lines `range`: right after the list item that
/// ends them when it is added as one, else after their last line that is not blank, apart from
/// what surrounds it.
fn insert(
    file: &Loaded,
    parsed: &Parsed,
    range: (usize, usize),
    text: &str,
    as_item: bool,
) -> Result<String> {
    inserting(file, parsed, range, text, as_item).map(|(new, _)| new)
}

/// [`insert`], with the bytes it inserts.
fn inserting(
    file: &Loaded,
    parsed: &Parsed,
    range: (usize, usize),
    text: &str,
    as_item: bool,
) -> Result<(String, String)> {
    let old = file.text();
    let all = lines(old);
    let eol = eol(old);
    let mut at = range.1;
    while at > range.0 && blank(content(all[at - 1])) {
        at -= 1;
    }
    let last = parsed
        .blocks
        .iter()
        .find(|b| b.end == at && b.start >= range.0);
    let mut new = match last {
        Some(Block {
            item: Some(mark), ..
        }) if as_item => {
            let mark = next_mark(mark);
            render(text, &mark, &" ".repeat(mark.len()), eol)
        }
        _ => {
            let new = if as_item {
                render(text, "- ", "  ", eol)
            } else {
                render(text, "", "", eol)
            };
            let before = if at > 0 && !blank(content(all[at - 1])) {
                eol
            } else {
                ""
            };
            let after = if at < all.len() && !blank(content(all[at])) {
                eol
            } else {
                ""
            };
            format!("{before}{new}{after}")
        }
    };
    // The line before ends without a line break: it gets one, the only byte of it that changes.
    if at > 0 && !all[at - 1].ends_with('\n') {
        new = format!("{eol}{new}");
    }
    let index = parsed.blocks.iter().filter(|b| b.start < at).count();
    let mut expected = keys(&parsed.blocks);
    expected.insert(index, key_of(text));
    checked(file, parsed, splice(&all, at, at, &new), expected).map(|text| (text, new))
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
    let parsed = parse(old);
    let expected = parsed
        .blocks
        .iter()
        .map(|b| {
            if b.start == block.start {
                key_of(text)
            } else {
                b.key.clone()
            }
        })
        .collect();
    let new = checked(
        file,
        &parsed,
        splice(&all, block.start, block.end, &new),
        expected,
    )?;
    // The new text reads, as CommonMark has it, as the same plain instruction.
    let now = parse(&new)
        .blocks
        .into_iter()
        .find(|b| b.start == block.start);
    if !now.is_some_and(|b| !b.unsure && confirmed(&new, b.start, b.end)) {
        return Err(Error::BadRequestWith(
            format!(
                "This text would not read as one plain instruction in {}: write it as plain \
                 sentences",
                file.path
            ),
            json!({ "field": "text" }),
        ));
    }
    Ok(new)
}

/// The text without `block`, and without the blank line that set it apart.
fn remove(file: &Loaded, block: &Block) -> Result<String> {
    let old = file.text();
    let all = lines(old);
    let blank = |n: usize| blank(content(all[n]));
    let (mut start, mut end) = (block.start, block.end);
    if (start == 0 || blank(start - 1)) && end < all.len() && blank(end) {
        end += 1;
    } else if end == all.len() && start > 0 && blank(start - 1) {
        start -= 1;
    }
    let parsed = parse(old);
    let expected = parsed
        .blocks
        .iter()
        .filter(|b| b.start != block.start)
        .map(|b| b.key.clone())
        .collect();
    checked(file, &parsed, splice(&all, start, end, ""), expected)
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

/// `new`, once it reads back as the file did with only the instruction changed: the same
/// headings, and the instructions expected. A text that would merge with its neighbours, split,
/// or turn into a heading is refused rather than written.
fn checked(file: &Loaded, old: &Parsed, new: String, expected: Vec<String>) -> Result<String> {
    let parsed = parse(&new);
    let titles = |p: &Parsed| -> Vec<(usize, String)> {
        p.headings
            .iter()
            .map(|h| (h.level, h.title.clone()))
            .collect()
    };
    if keys(&parsed.blocks) != expected || titles(&parsed) != titles(old) {
        return Err(Error::BadRequestWith(
            format!(
                "This change would not read back as meant in {}: the instructions around it would \
                 change too. Make it in your editor",
                file.path
            ),
            json!({ "field": "text" }),
        ));
    }
    Ok(new)
}

// ---- Writing ----

/// A new version of a file, written whole and synced under a temporary name of its folder.
struct Staged {
    temp: String,
    text: String,
    /// The mode it was given: the file's, or the umask's for a new one.
    mode: Option<u32>,
}

/// How a staged file was put in place.
#[derive(Clone, Copy)]
enum Done {
    /// Exchanged with the file, whose former version now bears the temporary name.
    Exchanged,
    /// Linked to the name, where there was no file; the temporary name is a second link to it.
    Linked,
}

#[cfg(test)]
type Hook = Box<dyn FnMut(&str)>;

#[cfg(test)]
thread_local! {
    /// Tests: what happens right before the exchange, and right before an exchange is undone.
    static BEFORE: std::cell::RefCell<Option<Hook>> = const { std::cell::RefCell::new(None) };
}

fn before(step: &str) {
    #[cfg(test)]
    BEFORE.with(|hook| {
        if let Some(hook) = hook.borrow_mut().as_mut() {
            hook(step);
        }
    });
    #[cfg(not(test))]
    let _ = step;
}

/// A temporary file of the folder holding `text`, written whole and synced, with the mode of
/// the file it will replace (a new file's comes from the umask).
fn stage(file: &Loaded, text: String) -> Result<Staged> {
    static MADE: AtomicU64 = AtomicU64::new(0);
    let folder = file.folder.as_ref().context("the folder was not opened")?;
    let mode = match &file.state {
        State::Text { mode, .. } => Some(*mode),
        State::Missing => None,
        State::Problem(why) => return Err(Error::Conflict(why.clone())),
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
        mode.unwrap_or(0o644),
    )
    .with_context(|| format!("could not write beside {}", file.path))?;
    let written = (|| -> io::Result<u32> {
        if let Some(mode) = mode {
            out.set_permissions(std::fs::Permissions::from_mode(mode))?;
        }
        out.write_all(text.as_bytes())?;
        out.sync_all()?;
        // A new file's mode is what the umask made of it.
        Ok(out.metadata()?.mode() & 0o7777)
    })();
    match written {
        Ok(mode) => Ok(Staged {
            temp,
            text,
            mode: Some(mode),
        }),
        Err(error) => {
            discard(file, &temp);
            Err(anyhow::Error::from(error)
                .context(format!("could not write {}", file.path))
                .into())
        }
    }
}

/// Removes a temporary name of the folder. Called only on a name known to hold Chauffeur's own
/// staged text, or the former version of a file once its new one is in place.
fn discard(file: &Loaded, temp: &str) {
    let (Some(folder), Ok(name)) = (file.folder.as_ref(), c_name(temp)) else {
        return;
    };
    // SAFETY: `name` is a NUL-terminated string that outlives the call.
    unsafe { libc::unlinkat(folder.as_raw_fd(), name.as_ptr(), 0) };
}

/// Whether `name` in the folder is the staged file as written: its text, as a regular file,
/// with the mode it was given.
fn holds(file: &Loaded, folder: &File, name: &str, staged: &Staged) -> bool {
    matches!(
        read_at(folder, name, &file.path),
        State::Text { text, mode } if text == staged.text && staged.mode.is_none_or(|m| m == mode)
    )
}

/// Exchanges the two names of the folder at once. Refused where the system cannot: a rename
/// over the file would lose what an editor saved after the last check.
fn swap(file: &Loaded, folder: &File, a: &CString, b: &CString) -> Result<()> {
    #[cfg(target_os = "macos")]
    // SAFETY: both names are NUL-terminated strings that outlive the call.
    let done = unsafe {
        libc::renameatx_np(
            folder.as_raw_fd(),
            a.as_ptr(),
            folder.as_raw_fd(),
            b.as_ptr(),
            libc::RENAME_SWAP,
        )
    };
    #[cfg(all(target_os = "linux", target_env = "gnu"))]
    // SAFETY: both names are NUL-terminated strings that outlive the call.
    let done = unsafe {
        libc::renameat2(
            folder.as_raw_fd(),
            a.as_ptr(),
            folder.as_raw_fd(),
            b.as_ptr(),
            libc::RENAME_EXCHANGE,
        )
    };
    #[cfg(not(any(target_os = "macos", all(target_os = "linux", target_env = "gnu"))))]
    let done = {
        let _ = (folder, a, b);
        -1
    };
    if done == 0 {
        return Ok(());
    }
    let error = io::Error::last_os_error();
    Err(match error.raw_os_error() {
        // Removed since the last check: an editor's change like any other.
        Some(libc::ENOENT) => changed(file),
        Some(libc::ENOTSUP) | Some(libc::EINVAL) | Some(libc::ENOSYS) | None => {
            Error::Unavailable(format!(
                "The file system of {} cannot replace a file in one step, so Chauffeur could lose \
                 what an editor saves meanwhile: edit it in your editor",
                file.path
            ))
        }
        _ => anyhow::Error::from(error)
            .context(format!("could not replace {}", file.path))
            .into(),
    })
}

/// Whether `name` in the folder is what the file was read as: the same text, mode and kind, and
/// for Codex the file it reads.
fn still(file: &Loaded, folder: &File, name: &str) -> bool {
    let same = match (&file.state, read_at(folder, name, &file.path)) {
        (
            State::Text { text, mode },
            State::Text {
                text: now,
                mode: was,
            },
        ) => *text == now && *mode == was,
        (State::Missing, State::Missing) => true,
        _ => false,
    };
    same && read_by_codex(file, folder)
}

/// Codex reads `AGENTS.md` only while no override holds anything.
fn read_by_codex(file: &Loaded, folder: &File) -> bool {
    file.agent != InstructionAgent::Codex
        || file.name == CODEX_OVERRIDE
        || codex_reads_override(folder, CODEX_OVERRIDE).is_none()
}

/// Puts the staged file in place of the file, only if the file is still what it was read as.
/// An existing file is exchanged with the staged one in one step, then the file taken out is
/// checked: changed in the meantime (an editor saving, a chmod, a link put there), it is put
/// back and the change refused. A missing file is linked to its name, which fails if one
/// appeared. A reader sees the old file or the new one, whole. On an error, the temporary name
/// is removed only when it holds Chauffeur's own text; else the error names it.
fn commit(file: &Loaded, staged: &Staged) -> Result<Done> {
    let folder = file.folder.as_ref().context("the folder was not opened")?;
    let from = c_name(&staged.temp).context("a temporary name")?;
    let to = c_name(file.name).context("a file name")?;
    let refuse = |error: Error| {
        discard(file, &staged.temp);
        Err(error)
    };
    if !still(file, folder, file.name) {
        return refuse(changed(file));
    }
    before("exchange");
    if let State::Missing = file.state {
        // SAFETY: both names are NUL-terminated strings that outlive the call.
        let linked = unsafe {
            libc::linkat(
                folder.as_raw_fd(),
                from.as_ptr(),
                folder.as_raw_fd(),
                to.as_ptr(),
                0,
            )
        };
        if linked < 0 {
            let error = io::Error::last_os_error();
            return refuse(if error.kind() == io::ErrorKind::AlreadyExists {
                changed(file)
            } else {
                anyhow::Error::from(error)
                    .context(format!("could not create {}", file.path))
                    .into()
            });
        }
        if !read_by_codex(file, folder) {
            // An override appeared: what was made is undone, Codex reads the other file.
            undo(file, staged, Done::Linked)?;
            return Err(changed(file));
        }
        return Ok(Done::Linked);
    }
    if let Err(error) = swap(file, folder, &from, &to) {
        return refuse(error);
    }
    // What was taken out now bears the temporary name.
    if still(file, folder, &staged.temp) {
        return Ok(Done::Exchanged);
    }
    undo(file, staged, Done::Exchanged)?;
    Err(changed(file))
}

/// Puts back what the file was before `commit`, as long as nothing changed the new version
/// since; else keeps both and says where.
fn undo(file: &Loaded, staged: &Staged, how: Done) -> Result<()> {
    let folder = file.folder.as_ref().context("the folder was not opened")?;
    let kept = || {
        Error::ConflictWith(
            format!(
                "{} changed while Chauffeur wrote it: it is kept as it now is, and its version \
                 from before is kept as {} in the same folder",
                file.path, staged.temp
            ),
            json!({ "changed": file.agent, "kept": true }),
        )
    };
    before("undo");
    match how {
        Done::Linked => {
            // The file at its name is moved aside in one step before anything is removed: an
            // editor saving at that moment is moved aside and put back, never removed.
            let aside = format!("{}.undo", staged.temp);
            let (name, moved) = (c_name(file.name), c_name(&aside));
            let (Ok(name), Ok(moved)) = (name, moved) else {
                return Err(kept());
            };
            match move_new(folder, &name, &moved) {
                Ok(()) => {}
                Err(error) if error.kind() == io::ErrorKind::NotFound => {
                    // Gone already: the staged file is Chauffeur's alone again.
                    discard_if_ours(file, folder, staged, &staged.temp);
                    return Err(changed(file));
                }
                // The name aside is taken, or the system cannot move without replacing: what
                // was made stays, said, without the second name staging gave it.
                Err(_) => {
                    discard(file, &staged.temp);
                    return Err(Error::ConflictWith(
                        format!(
                            "{} was made, but could not be taken back after the other file \
                             changed: check it in your editor",
                            file.path
                        ),
                        json!({ "changed": file.agent, "kept": true }),
                    ));
                }
            }
            let made = stat_of(folder, &staged.temp);
            if made.is_some()
                && stat_of(folder, &aside) == made
                && made.map(|(_, _, mode)| mode) == staged.mode
                && raw_holds(folder, &staged.temp, &staged.text)
            {
                discard(file, &aside);
                discard(file, &staged.temp);
                return Ok(());
            }
            // Someone else's file: back to its name, unless yet another took it.
            // SAFETY: both names are NUL-terminated strings that outlive the call.
            let back = unsafe {
                libc::linkat(
                    folder.as_raw_fd(),
                    moved.as_ptr(),
                    folder.as_raw_fd(),
                    name.as_ptr(),
                    0,
                )
            } == 0;
            if back {
                discard(file, &aside);
            }
            discard_if_ours(file, folder, staged, &staged.temp);
            if back {
                Err(changed(file))
            } else {
                Err(Error::ConflictWith(
                    format!(
                        "{} changed while Chauffeur wrote it: it is kept as it now is, and an \
                         earlier version is kept as {aside} in the same folder",
                        file.path
                    ),
                    json!({ "changed": file.agent, "kept": true }),
                ))
            }
        }
        Done::Exchanged => {
            if !holds(file, folder, file.name, staged) {
                return Err(kept());
            }
            let from = c_name(&staged.temp).context("a temporary name")?;
            let to = c_name(file.name).context("a file name")?;
            if swap(file, folder, &from, &to).is_err() {
                return Err(kept());
            }
            // Chauffeur's text is back under the temporary name, unless something saved again
            // between the check and the exchange: that save goes back to the file's name, the
            // version from before staying under the temporary one.
            if holds(file, folder, &staged.temp, staged) {
                discard(file, &staged.temp);
                Ok(())
            } else if swap(file, folder, &from, &to).is_ok() {
                Err(kept())
            } else {
                Err(Error::ConflictWith(
                    format!(
                        "{} changed while Chauffeur wrote it: its version from before is back at \
                         its name, and what was saved meanwhile is kept as {} in the same folder",
                        file.path, staged.temp
                    ),
                    json!({ "changed": file.agent, "kept": true }),
                ))
            }
        }
    }
}

/// The device, inode and mode of what `name` in the folder names, not following a link.
// `st_mode` is a u16 on macOS and a u32 on Linux: the conversion is needed on one only.
#[allow(clippy::useless_conversion)]
fn stat_of(folder: &File, name: &str) -> Option<(libc::dev_t, libc::ino_t, u32)> {
    let at = c_name(name).ok()?;
    let mut stat = std::mem::MaybeUninit::<libc::stat>::uninit();
    // SAFETY: a NUL-terminated name, and a buffer the call fills.
    let ok = unsafe {
        libc::fstatat(
            folder.as_raw_fd(),
            at.as_ptr(),
            stat.as_mut_ptr(),
            libc::AT_SYMLINK_NOFOLLOW,
        )
    } == 0;
    // SAFETY: filled by a successful call.
    ok.then(|| unsafe { stat.assume_init() })
        .map(|stat| (stat.st_dev, stat.st_ino, u32::from(stat.st_mode) & 0o7777))
}

/// Moves `from` to `to` in the folder in one step, failing when `to` exists.
fn move_new(folder: &File, from: &CString, to: &CString) -> io::Result<()> {
    #[cfg(target_os = "macos")]
    // SAFETY: both names are NUL-terminated strings that outlive the call.
    let done = unsafe {
        libc::renameatx_np(
            folder.as_raw_fd(),
            from.as_ptr(),
            folder.as_raw_fd(),
            to.as_ptr(),
            libc::RENAME_EXCL,
        )
    };
    #[cfg(all(target_os = "linux", target_env = "gnu"))]
    // SAFETY: both names are NUL-terminated strings that outlive the call.
    let done = unsafe {
        libc::renameat2(
            folder.as_raw_fd(),
            from.as_ptr(),
            folder.as_raw_fd(),
            to.as_ptr(),
            libc::RENAME_NOREPLACE,
        )
    };
    #[cfg(not(any(target_os = "macos", all(target_os = "linux", target_env = "gnu"))))]
    let done = {
        let _ = (folder, from, to);
        return Err(io::Error::from(io::ErrorKind::Unsupported));
    };
    if done == 0 {
        Ok(())
    } else {
        Err(io::Error::last_os_error())
    }
}

/// Whether `name` holds `text`, read past the guard against hard links: a file just linked to
/// its name has two.
fn raw_holds(folder: &File, name: &str, text: &str) -> bool {
    open_at(folder, name, libc::O_RDONLY | libc::O_NONBLOCK, 0)
        .ok()
        .and_then(|file| {
            let mut now = String::new();
            file.take(MAX_BYTES + 1).read_to_string(&mut now).ok()?;
            Some(now == text)
        })
        .unwrap_or(false)
}

fn discard_if_ours(file: &Loaded, folder: &File, staged: &Staged, name: &str) {
    if raw_holds(folder, name, &staged.text) {
        discard(file, name);
    }
}

/// Drops what a commit kept aside, once every file is in place; what could not be dropped is
/// named, the change being made.
fn finish(file: &Loaded, staged: &Staged) -> Option<String> {
    let folder = file.folder.as_ref()?;
    let name = c_name(&staged.temp).ok()?;
    // SAFETY: `name` is a NUL-terminated string that outlives the call.
    let removed = unsafe { libc::unlinkat(folder.as_raw_fd(), name.as_ptr(), 0) } == 0
        || io::Error::last_os_error().kind() == io::ErrorKind::NotFound;
    let _ = folder.sync_all();
    (!removed).then(|| format!("{} in the folder of {}", staged.temp, file.path))
}

// ---- Reviews' writes (docs/adr/reviews-subjects-and-decisions.md) ----
//
// Each of them plans its change whole, then calls `ready` with what it will write before writing
// anything: the caller records it there, so that a write is never made without its record. A
// `ready` that fails writes nothing.

/// Whether a write that failed may have left its new text in a file: one could not be put back.
pub(crate) fn kept(error: &Error) -> bool {
    matches!(error, Error::ConflictWith(_, data) if data.get("kept") == Some(&json!(true)))
}

/// Claude Code's settings, where its allow rules are.
const CLAUDE_SETTINGS: &str = "settings.json";

/// A file Reviews writes: as the user would type it, and its folder's identity, so that a folder
/// linked to another profile since is another file.
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct FileAt {
    pub path: String,
    pub place: String,
}

impl Loaded {
    fn at(&self) -> FileAt {
        FileAt {
            path: self.path.clone(),
            place: self
                .place
                .map(|(dev, ino)| format!("{dev}:{ino}"))
                .unwrap_or_default(),
        }
    }
}

/// An instruction Reviews added to one file.
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct Added {
    pub agent: InstructionAgent,
    pub file: FileAt,
    /// The instruction.
    pub text: String,
    /// The bytes inserted, exactly: its lines with their list mark and line endings, and the
    /// line breaks set around them.
    pub inserted: String,
}

/// What becomes of an instruction or a rule Reviews takes back.
#[derive(Clone, Debug, PartialEq)]
pub(crate) enum Taken {
    Removed,
    /// The file is left as it is, for this reason.
    Left(String),
}

fn index(agent: InstructionAgent) -> usize {
    match agent {
        InstructionAgent::Claude => 0,
        InstructionAgent::Codex => 1,
    }
}

/// `file` as if it held `text`, to plan a second change on top of a first: never written.
fn holding(file: &Loaded, text: &str) -> Loaded {
    Loaded {
        agent: file.agent,
        folder: None,
        no_folder: file.no_folder,
        place: file.place,
        name: file.name,
        path: file.path.clone(),
        replaces: file.replaces.clone(),
        state: State::Text {
            text: text.to_string(),
            mode: 0,
        },
    }
}

/// Checks the files' new texts read as files the page can show.
fn readable(files: &[&Loaded], texts: &[Option<String>]) -> Result<()> {
    for (file, text) in files.iter().zip(texts) {
        if let Some(why) = text.as_deref().and_then(unreadable) {
            return Err(Error::BadRequest(format!(
                "After this change {} {why}: make it in your editor",
                file.path
            )));
        }
    }
    Ok(())
}

/// Writes the planned texts; the change being made, a temporary file left behind is only logged.
fn write_planned(files: &[&Loaded], texts: Vec<Option<String>>) -> Result<()> {
    let planned: Vec<(&Loaded, String)> = files
        .iter()
        .zip(texts)
        .filter_map(|(file, text)| Some((*file, text?)))
        .collect();
    for left in write(planned)? {
        tracing::warn!(file = %left, "could not remove a temporary file after a review's write");
    }
    Ok(())
}

/// Adds each instruction as a list item at the end of the files of its agents that do not hold
/// its words yet: one write per file, every file or none. An agent that has not run on this
/// machine is passed over, unless none of the instruction's has; any other file that cannot be
/// written refuses them all, and so does an instruction that would not read as plain text there,
/// which its undo could not take back. `ready` gets, for each instruction, where it will be added:
/// nowhere when its files already hold it.
pub(crate) fn add_instructions(
    homes: &Homes,
    wanted: &[(String, Vec<InstructionAgent>)],
    ready: &mut dyn FnMut(&[Vec<Added>]) -> Result<()>,
) -> Result<()> {
    let _writes = WRITES.lock().unwrap();
    let files = [
        load(homes, InstructionAgent::Claude),
        load(homes, InstructionAgent::Codex),
    ];
    let mut texts: Vec<Option<String>> = vec![None, None];
    let mut out = Vec::new();
    for (text, agents) in wanted {
        let text = new_text(text)?;
        let key = key_of(&text);
        let mut added: Vec<Added> = Vec::new();
        let mut absent = Vec::new();
        for &agent in agents {
            let i = index(agent);
            let file = &files[i];
            if file.no_folder {
                if let State::Problem(why) = &file.state {
                    absent.push(why.clone());
                }
                continue;
            }
            if let State::Problem(why) = &file.state {
                return Err(Error::Conflict(why.clone()));
            }
            if added.iter().any(|a| a.agent == agent) {
                continue;
            }
            let now = holding(file, texts[i].as_deref().unwrap_or(file.text()));
            let parsed = parse(now.text());
            if parsed.blocks.iter().any(|b| b.key == key) {
                continue;
            }
            let end = lines(now.text()).len();
            let (new, chunk) = inserting(&now, &parsed, (0, end), &text, true)?;
            let plain = parse(&new)
                .blocks
                .into_iter()
                .find(|b| b.key == key)
                .is_some_and(|b| !b.unsure && b.text == text && confirmed(&new, b.start, b.end));
            if !plain {
                return Err(Error::BadRequest(format!(
                    "“{text}” would not read as one plain instruction in {} (HTML, a link \
                     definition or a quote): add it in your editor",
                    file.path
                )));
            }
            added.push(Added {
                agent,
                file: file.at(),
                text: text.clone(),
                inserted: chunk,
            });
            texts[i] = Some(new);
        }
        if !absent.is_empty() && absent.len() == agents.len() {
            return Err(Error::Unavailable(absent.join("; ")));
        }
        out.push(added);
    }
    let files: Vec<&Loaded> = files.iter().collect();
    readable(&files, &texts)?;
    ready(&out)?;
    write_planned(&files, texts)
}

/// Removes each instruction Reviews added, only where the file its agent reads now is the one it
/// was added to and holds its words once, with the same text, as a plain instruction: anything
/// else is the user's, and the file is left as it is, saying why. One write per file, every file
/// or none; a file that cannot be read refuses them all. `ready` gets what will become of each.
pub(crate) fn remove_instructions(
    homes: &Homes,
    added: &[Added],
    ready: &mut dyn FnMut(&[Taken]) -> Result<()>,
) -> Result<()> {
    let _writes = WRITES.lock().unwrap();
    let files = [
        load(homes, InstructionAgent::Claude),
        load(homes, InstructionAgent::Codex),
    ];
    let mut texts: Vec<Option<String>> = vec![None, None];
    let mut out = Vec::new();
    // Last added first: each is taken back from the file as it was right after it was added.
    for one in added.iter().rev() {
        let i = index(one.agent);
        let file = &files[i];
        let taken = if file.path != one.file.path {
            Taken::Left(format!(
                "{} reads {} now: {} was left as it is",
                agent_name(one.agent),
                file.path,
                one.file.path
            ))
        } else {
            match &file.state {
                State::Problem(_) if file.no_folder => {
                    Taken::Left(format!("{} is gone with its folder", one.file.path))
                }
                State::Problem(why) => return Err(Error::Conflict(why.clone())),
                _ if file.at().place != one.file.place => Taken::Left(format!(
                    "The folder of {} is another one now (a link pointed elsewhere?): it was left \
                     as it is",
                    one.file.path
                )),
                State::Missing => Taken::Left(format!("{} is gone", one.file.path)),
                State::Text { .. } => {
                    let now = holding(file, texts[i].as_deref().unwrap_or(file.text()));
                    match removal(&now, &one.inserted) {
                        Ok(text) => {
                            texts[i] = Some(text);
                            Taken::Removed
                        }
                        Err(why) => Taken::Left(why),
                    }
                }
            }
        };
        out.push(taken);
    }
    out.reverse();
    let files: Vec<&Loaded> = files.iter().collect();
    readable(&files, &texts)?;
    ready(&out)?;
    write_planned(&files, texts)
}

/// `file`'s text without the bytes `inserted` added around one instruction, when they are all
/// still there, around it and unchanged; else why it stays.
fn removal(file: &Loaded, inserted: &str) -> std::result::Result<String, String> {
    let Some(key) = parse(inserted).blocks.first().map(|b| b.key.clone()) else {
        return Err(format!("{} was left as it is", file.path));
    };
    let text = file.text();
    let parsed = parse(text);
    let same: Vec<&Block> = parsed.blocks.iter().filter(|b| b.key == key).collect();
    let [block] = same.as_slice() else {
        return Err(if same.is_empty() {
            format!(
                "{} no longer holds it: you changed or removed it",
                file.path
            )
        } else {
            format!(
                "{} holds it {} times now: remove the copy you do not want in Settings › Global \
                 instructions",
                file.path,
                same.len()
            )
        });
    };
    let all = lines(text);
    let offset = |line: usize| all[..line].iter().map(|l| l.len()).sum::<usize>();
    let (start, end) = (offset(block.start), offset(block.end));
    let from = inserted
        .find(&text[start..end])
        .and_then(|before| start.checked_sub(before));
    let Some(from) = from.filter(|&from| text.get(from..from + inserted.len()) == Some(inserted))
    else {
        return Err(format!(
            "{} holds it as you rewrote it: left as you wrote it",
            file.path
        ));
    };
    let among = || {
        format!(
            "{} holds it among text Chauffeur does not change (a quote, a sub-list, HTML): left \
             as it is",
            file.path
        )
    };
    changeable((*block).clone(), file).map_err(|_| among())?;
    let expected = parsed
        .blocks
        .iter()
        .filter(|b| b.start != block.start)
        .map(|b| b.key.clone())
        .collect();
    // The line break that ended a last line without one stays once text follows: it is that
    // text's line break now.
    let to = from + inserted.len();
    let ended = if !text[..from].ends_with('\n') && to < text.len() {
        ["\r\n", "\n"]
            .into_iter()
            .find(|eol| inserted.starts_with(eol))
            .map_or(0, str::len)
    } else {
        0
    };
    let new = format!("{}{}", &text[..from + ended], &text[to..]);
    checked(file, &parsed, new, expected).map_err(|_| among())
}

/// Rewrites Claude Code's `settings.json` as the instruction files are written: never through
/// a link, only while it is what was read, exchanged in one step. `edit` gets the file and its
/// text (None when there is none) and returns its new text, or None to leave it; `ready` is
/// called once `edit` is done, before anything is written.
pub(crate) fn rewrite_claude_settings(
    homes: &Homes,
    edit: impl FnOnce(&FileAt, Option<&str>) -> Result<Option<String>>,
    ready: impl FnOnce() -> Result<()>,
) -> Result<()> {
    let _writes = WRITES.lock().unwrap();
    let file = load_at(
        homes,
        InstructionAgent::Claude,
        &homes.claude,
        CLAUDE_SETTINGS,
    );
    let text = match &file.state {
        State::Text { text, .. } => Some(text.as_str()),
        State::Missing => None,
        State::Problem(why) => return Err(Error::Conflict(why.clone())),
    };
    let new = edit(&file.at(), text)?;
    readable(&[&file], std::slice::from_ref(&new))?;
    ready()?;
    write_planned(&[&file], vec![new])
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

    fn at(agent: InstructionAgent) -> InstructionAt {
        InstructionAt { agent, nth: 0 }
    }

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
        assert_eq!(
            git.claude.as_ref().map(|p| p.headings.clone()),
            Some(vec!["Memory".into(), "Git".into()])
        );
        assert_eq!(
            git.codex.as_ref().map(|p| p.headings.clone()),
            Some(vec!["Rules".into()])
        );
        assert_eq!(all.claude.path, "~/.claude/CLAUDE.md");
        assert_eq!(all.codex.path, "~/codex-home/AGENTS.md");
    }

    #[test]
    fn layout_is_never_taken_for_an_instruction_and_a_code_block_or_sub_list_stays_whole() {
        let blocks = parse(
            "<!-- a comment\n\nover lines -->\n# Title\n---\n- Parent\n  - child one\n\n  - child two\n- Next\n  lazy\n\n```sh\nmake\n\nmake test\n```\n1. First\n2) Second\n",
        );
        let texts: Vec<&str> = blocks.blocks.iter().map(|b| b.text.as_str()).collect();
        assert_eq!(
            texts,
            vec![
                "Parent\n- child one\n\n- child two",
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
        assert!(all.claude.missing && all.claude.version.is_some() && all.claude.problem.is_none());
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
                from: at(Claude),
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
            from: at(Codex),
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
            at: vec![at(Claude), at(Codex)],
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
            at: vec![at(Claude)],
        })
        .unwrap();
        assert_eq!(read(&f.claude()), "# A\n\nFirst.\n\n- a\n- b\n- c\n");
        f.change(InstructionChange::Remove {
            text: "b".into(),
            at: vec![at(Claude)],
        })
        .unwrap();
        assert_eq!(read(&f.claude()), "# A\n\nFirst.\n\n- a\n- c\n");
        std::fs::write(f.codex(), "Keep.\n\nLast").unwrap();
        f.change(InstructionChange::Remove {
            text: "Last".into(),
            at: vec![at(Codex)],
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
                at: vec![at(Claude), at(Codex)],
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

    fn entries(dir: &Path) -> Vec<String> {
        let mut names: Vec<String> = std::fs::read_dir(dir)
            .unwrap()
            .map(|e| e.unwrap().file_name().into_string().unwrap())
            .collect();
        names.sort();
        names
    }

    /// Runs `hook` at each step of the next writes of this thread.
    fn at_step(hook: impl FnMut(&str) + 'static) {
        BEFORE.with(|before| *before.borrow_mut() = Some(Box::new(hook)));
    }

    fn no_step() {
        BEFORE.with(|before| *before.borrow_mut() = None);
    }

    #[test]
    fn a_file_changed_or_chmoded_once_read_is_kept_and_the_change_refused_leaving_nothing_behind() {
        let f = fixture();
        std::fs::write(f.claude(), "- One\n").unwrap();
        let loaded = load(&f.homes, Claude);
        let staged = stage(&loaded, "- Zero\n".into()).unwrap();
        std::fs::write(f.claude(), "- One\n- Two\n").unwrap();
        assert!(matches!(
            commit(&loaded, &staged),
            Err(Error::ConflictWith(..))
        ));
        assert_eq!(read(&f.claude()), "- One\n- Two\n");
        assert_eq!(entries(&f.homes.claude), vec![CLAUDE_FILE]);
        // Only its mode changed: refused too, rather than putting the old mode back.
        let loaded = load(&f.homes, Claude);
        let staged = stage(&loaded, "- Zero\n".into()).unwrap();
        std::fs::set_permissions(f.claude(), std::fs::Permissions::from_mode(0o600)).unwrap();
        assert!(commit(&loaded, &staged).is_err());
        assert_eq!(read(&f.claude()), "- One\n- Two\n");
        let mode = std::fs::metadata(f.claude()).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600);
        assert_eq!(entries(&f.homes.claude), vec![CLAUDE_FILE]);
    }

    #[test]
    fn an_editor_saving_right_before_the_exchange_keeps_its_save() {
        let f = fixture();
        std::fs::write(f.claude(), "- One\n").unwrap();
        let path = f.claude();
        at_step(move |step| {
            if step == "exchange" {
                std::fs::write(&path, "- One\n- Saved by an editor\n").unwrap();
            }
        });
        let refused = f.change(InstructionChange::Add {
            text: "Two".into(),
            agents: vec![Claude],
        });
        no_step();
        assert!(
            matches!(refused, Err(Error::ConflictWith(..))),
            "{refused:?}"
        );
        assert_eq!(read(&f.claude()), "- One\n- Saved by an editor\n");
        assert_eq!(entries(&f.homes.claude), vec![CLAUDE_FILE]);
    }

    #[test]
    fn an_editor_saving_twice_around_the_exchange_loses_neither_save() {
        let f = fixture();
        std::fs::write(f.claude(), "- One\n").unwrap();
        let path = f.claude();
        at_step(move |step| {
            let text = match step {
                "exchange" => "- First save\n",
                _ => "- Second save\n",
            };
            std::fs::write(&path, text).unwrap();
        });
        let refused = f.change(InstructionChange::Add {
            text: "Two".into(),
            agents: vec![Claude],
        });
        no_step();
        let message = format!("{refused:?}");
        assert!(message.contains("kept as"), "{message}");
        assert_eq!(read(&f.claude()), "- Second save\n");
        let kept: Vec<String> = entries(&f.homes.claude)
            .into_iter()
            .filter(|name| name != CLAUDE_FILE)
            .collect();
        assert_eq!(kept.len(), 1, "{kept:?}");
        assert_eq!(read(&f.homes.claude.join(&kept[0])), "- First save\n");
    }

    #[test]
    fn a_change_to_both_files_is_undone_in_the_first_when_the_second_changed_meanwhile() {
        let f = fixture();
        std::fs::write(f.claude(), "- One\n").unwrap();
        std::fs::write(f.codex(), "- One\n").unwrap();
        let codex = f.codex();
        let mut steps = 0;
        at_step(move |step| {
            steps += 1;
            // The second file's exchange: an editor saved it meanwhile.
            if step == "exchange" && steps == 2 {
                std::fs::write(&codex, "- One\n- Typed\n").unwrap();
            }
        });
        let refused = f.change(InstructionChange::Remove {
            text: "One".into(),
            at: vec![at(Claude), at(Codex)],
        });
        no_step();
        assert!(
            matches!(refused, Err(Error::ConflictWith(..))),
            "{refused:?}"
        );
        assert_eq!(read(&f.claude()), "- One\n");
        assert_eq!(read(&f.codex()), "- One\n- Typed\n");
        assert_eq!(entries(&f.homes.claude), vec![CLAUDE_FILE]);
        assert_eq!(entries(&f.homes.codex), vec![CODEX_FILE]);
    }

    #[test]
    fn codex_s_file_is_not_created_once_an_override_appears() {
        let f = fixture();
        let over = f.homes.codex.join(CODEX_OVERRIDE);
        let made = over.clone();
        at_step(move |step| {
            if step == "exchange" {
                std::fs::write(&made, "- Override\n").unwrap();
            }
        });
        let refused = f.change(InstructionChange::Add {
            text: "New".into(),
            agents: vec![Codex],
        });
        no_step();
        assert!(
            matches!(refused, Err(Error::ConflictWith(..))),
            "{refused:?}"
        );
        assert!(!f.codex().exists());
        assert_eq!(read(&over), "- Override\n");
        assert_eq!(entries(&f.homes.codex), vec![CODEX_OVERRIDE]);
    }

    #[test]
    fn a_file_made_then_undone_keeps_an_editor_save_made_meanwhile() {
        let f = fixture();
        let (over, codex) = (f.homes.codex.join(CODEX_OVERRIDE), f.codex());
        at_step(move |step| match step {
            "exchange" => std::fs::write(&over, "- Override\n").unwrap(),
            // An editor saves AGENTS.md as it is being taken back.
            _ => {
                let saved = codex.with_file_name("saved");
                std::fs::write(&saved, "- Saved by an editor\n").unwrap();
                std::fs::rename(&saved, &codex).unwrap();
            }
        });
        let refused = f.change(InstructionChange::Add {
            text: "New".into(),
            agents: vec![Codex],
        });
        no_step();
        assert!(
            matches!(refused, Err(Error::ConflictWith(..))),
            "{refused:?}"
        );
        assert_eq!(read(&f.codex()), "- Saved by an editor\n");
        assert_eq!(entries(&f.homes.codex), vec![CODEX_FILE, CODEX_OVERRIDE]);
    }

    #[test]
    fn a_change_is_not_undone_over_a_file_whose_mode_the_user_changed() {
        let f = fixture();
        std::fs::write(f.claude(), "- One\n").unwrap();
        std::fs::write(f.codex(), "- One\n").unwrap();
        let (claude, codex) = (f.claude(), f.codex());
        let mut steps = 0;
        at_step(move |step| {
            steps += 1;
            if step == "exchange" && steps == 2 {
                std::fs::set_permissions(&claude, std::fs::Permissions::from_mode(0o600)).unwrap();
                std::fs::write(&codex, "- One\n- Typed\n").unwrap();
            }
        });
        let refused = f.change(InstructionChange::Remove {
            text: "One".into(),
            at: vec![at(Claude), at(Codex)],
        });
        no_step();
        assert!(format!("{refused:?}").contains("kept as"), "{refused:?}");
        // Claude's file keeps the user's mode and the change; its former version is kept aside.
        assert_eq!(read(&f.claude()), "");
        let mode = std::fs::metadata(f.claude()).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600);
        assert_eq!(entries(&f.homes.claude).len(), 2);
    }

    #[test]
    fn a_file_just_made_is_not_taken_back_once_the_user_changed_its_mode() {
        let f = fixture();
        std::fs::write(f.codex(), "- One\n").unwrap();
        let (claude, codex) = (f.claude(), f.codex());
        let mut steps = 0;
        at_step(move |step| {
            steps += 1;
            if step == "exchange" && steps == 2 {
                std::fs::set_permissions(&claude, std::fs::Permissions::from_mode(0o600)).unwrap();
                std::fs::write(&codex, "- One\n- Typed\n").unwrap();
            }
        });
        let refused = f.change(InstructionChange::Add {
            text: "New".into(),
            agents: vec![Claude, Codex],
        });
        no_step();
        assert!(
            matches!(refused, Err(Error::ConflictWith(..))),
            "{refused:?}"
        );
        assert_eq!(read(&f.claude()), "- New\n");
        let mode = std::fs::metadata(f.claude()).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600);
        assert_eq!(read(&f.codex()), "- One\n- Typed\n");
    }

    #[test]
    fn sharing_from_a_file_changed_since_it_was_shown_is_refused() {
        let f = fixture();
        std::fs::write(f.claude(), "# Local\n\n- Run tests\n").unwrap();
        std::fs::write(f.codex(), "# Local\n\n# CI\n").unwrap();
        let shown = get(&f.homes);
        std::fs::write(f.claude(), "# CI\n\n- Run tests\n").unwrap();
        let refused = change_with(
            &f.homes,
            &shown,
            InstructionChange::Share {
                text: "Run tests".into(),
                from: at(Claude),
            },
        );
        assert!(
            matches!(refused, Err(Error::ConflictWith(..))),
            "{refused:?}"
        );
        assert_eq!(read(&f.codex()), "# Local\n\n# CI\n");
    }

    #[test]
    fn an_instruction_holding_a_comment_is_left_to_the_editor() {
        let f = fixture();
        std::fs::write(f.claude(), "- Rule <!-- keep this note -->\n").unwrap();
        let refused = f.change(InstructionChange::Remove {
            text: "Rule <!-- keep this note -->".into(),
            at: vec![at(Claude)],
        });
        assert!(matches!(refused, Err(Error::BadRequest(_))), "{refused:?}");
        assert_eq!(read(&f.claude()), "- Rule <!-- keep this note -->\n");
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
            assert!(shown.claude.version.is_none() && !shown.claude.missing);
            let refused = f.change(InstructionChange::Add {
                text: "Answer in French.".into(),
                agents: both(),
            });
            assert!(
                matches!(refused, Err(Error::ConflictWith(..))),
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
                at: vec![at(Claude)],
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
    fn of_an_instruction_written_twice_the_one_shown_is_the_one_changed() {
        let f = fixture();
        std::fs::write(
            f.claude(),
            "# Local\n\n- Run tests\n\n# CI\n\n- Run tests\n",
        )
        .unwrap();
        let all = get(&f.homes);
        let places: Vec<_> = all
            .instructions
            .iter()
            .map(|i| i.claude.clone().unwrap())
            .collect();
        assert_eq!(
            places,
            vec![
                InstructionPlace {
                    headings: vec!["Local".into()],
                    nth: 0
                },
                InstructionPlace {
                    headings: vec!["CI".into()],
                    nth: 1
                },
            ]
        );
        f.change(InstructionChange::Remove {
            text: "Run tests".into(),
            at: vec![InstructionAt {
                agent: Claude,
                nth: 1,
            }],
        })
        .unwrap();
        assert!(all.instructions.iter().all(|i| i.repeated));
        assert_eq!(read(&f.claude()), "# Local\n\n- Run tests\n\n# CI\n");
    }

    #[test]
    fn markdown_shapes_are_split_where_markdown_splits_them() {
        let texts = |text: &str| -> Vec<String> {
            parse(text).blocks.into_iter().map(|b| b.text).collect()
        };
        // A line that only starts like a fence does not close it.
        assert_eq!(
            texts("```text\n```not-a-close\nExample command\n```\nAfter.\n"),
            vec!["```text\n```not-a-close\nExample command\n```", "After."]
        );
        // A setext heading is a heading.
        let parsed = parse("Title\n---\n\n- Keep\n");
        assert_eq!(texts("Title\n---\n\n- Keep\n"), vec!["Keep"]);
        assert_eq!(parsed.headings[0].title, "Title");
        assert_eq!(parsed.blocks[0].headings, vec!["Title".to_string()]);
        // Items indented less than the text of the one above are its siblings.
        assert_eq!(texts("- First\n - Second\n"), vec!["First", "Second"]);
        // A sub-list after a blank line stays with its item.
        assert_eq!(
            texts("- Parent\n\n  - Child\n- Next\n"),
            vec!["Parent\n\n- Child", "Next"]
        );
        // A tab indents a sub-item under its parent.
        assert_eq!(texts("- Parent\n\t- Child\n"), vec!["Parent\n- Child"]);
        // Only a list numbered from 1 interrupts a paragraph.
        assert_eq!(
            texts("Paragraph\n2. continued\n"),
            vec!["Paragraph\n2. continued"]
        );
        assert_eq!(texts("Paragraph\n1. a list\n"), vec!["Paragraph", "a list"]);
        // Only paragraph text in an item continues on a line less indented.
        assert_eq!(
            texts("- # Local\nOutside paragraph\n"),
            vec!["# Local", "Outside paragraph"]
        );
        assert_eq!(
            texts("-     echo keep\nOutside paragraph\n"),
            vec!["    echo keep", "Outside paragraph"]
        );
        // Inline code is no fence; HTML is one block, blank lines and all.
        assert_eq!(
            texts("```example``` is a literal marker.\n\n# Keep\n\n- Separate\n"),
            vec!["```example``` is a literal marker.", "Separate"]
        );
        assert_eq!(
            texts("<pre>\n\necho keep\n\n</pre>\nAfter.\n"),
            vec!["<pre>\n\necho keep\n\n</pre>", "After."]
        );
        // An underline in an item makes a heading there, and a quote is a block of its own.
        assert_eq!(
            texts("- Parent\n  ===\nOutside paragraph\n"),
            vec!["Parent\n===", "Outside paragraph"]
        );
        assert_eq!(
            texts("- Rule\n> Separate note\n"),
            vec!["Rule", "> Separate note"]
        );
        assert_eq!(
            texts("Paragraph\n> Separate note\n"),
            vec!["Paragraph", "> Separate note"]
        );
        // Spaces then a tab after the mark: the text is at column 4, the line below a sibling.
        assert_eq!(
            texts("- \tParent\n   - Sibling\n"),
            vec!["Parent", "Sibling"]
        );
        // After a fence inside an item closes, a line less indented is a paragraph of its own.
        assert_eq!(
            texts("- ```sh\n  echo keep\n  ```\nOutside paragraph\n"),
            vec!["```sh\necho keep\n```", "Outside paragraph"]
        );
        // A tab after the mark sets the item's text column: the line below is its sibling.
        assert_eq!(texts("-\tParent\n   - Child\n"), vec!["Parent", "Child"]);
        // A comment at the item's own column ends it; indented under its text, it is the item's.
        assert_eq!(
            texts("- Keep\n<!-- a note -->\n- Next\n"),
            vec!["Keep", "Next"]
        );
        assert_eq!(
            texts("- ```sh\n  echo x\n  <!-- literal -->\n  echo y\n  ```\n- Next\n"),
            vec!["```sh\necho x\n<!-- literal -->\necho y\n```", "Next"]
        );
    }

    #[test]
    fn removing_an_item_leaves_its_neighbours_and_refuses_one_holding_a_comment() {
        let f = fixture();
        let text = "- First\n - Second\n- Keep\n  <!-- preserve -->\n- Next\n";
        std::fs::write(f.claude(), text).unwrap();
        f.change(InstructionChange::Remove {
            text: "First".into(),
            at: vec![at(Claude)],
        })
        .unwrap();
        let refused = f.change(InstructionChange::Remove {
            text: "Keep\n<!-- preserve -->".into(),
            at: vec![at(Claude)],
        });
        assert!(matches!(refused, Err(Error::BadRequest(_))), "{refused:?}");
        assert_eq!(
            read(&f.claude()),
            " - Second\n- Keep\n  <!-- preserve -->\n- Next\n"
        );
    }

    #[test]
    fn a_new_instruction_goes_at_the_end_of_the_file_after_its_last_heading() {
        let f = fixture();
        std::fs::write(f.claude(), "# A\n- Existing\n\n# B\n").unwrap();
        f.change(InstructionChange::Add {
            text: "New".into(),
            agents: vec![Claude],
        })
        .unwrap();
        assert_eq!(read(&f.claude()), "# A\n- Existing\n\n# B\n\n- New\n");
        // A heading inside a code block is no section to share into.
        std::fs::write(f.codex(), "# Rules\n\n- Shared rule\n").unwrap();
        std::fs::write(f.claude(), "```md\n# Rules\n```\n\n# Other\n\nText.\n").unwrap();
        f.change(InstructionChange::Share {
            text: "Shared rule".into(),
            from: at(Codex),
        })
        .unwrap();
        assert_eq!(
            read(&f.claude()),
            "```md\n# Rules\n```\n\n# Other\n\nText.\n\n- Shared rule\n"
        );
    }

    #[test]
    fn a_text_holding_a_heading_a_fence_or_a_comment_is_refused() {
        let f = fixture();
        for text in [
            "Rule\n# Hidden heading",
            "Rule\n```",
            "Rule\n<!-- x -->",
            "Rule\n===",
        ] {
            let refused = f.change(InstructionChange::Add {
                text: text.into(),
                agents: both(),
            });
            assert!(
                matches!(refused, Err(Error::BadRequestWith(..))),
                "{text:?}: {refused:?}"
            );
        }
        assert!(!f.claude().exists() && !f.codex().exists());
    }

    #[test]
    fn codex_s_file_shown_is_not_written_once_an_override_takes_its_place() {
        let f = fixture();
        std::fs::write(f.codex(), "- One\n").unwrap();
        let shown = get(&f.homes);
        // The same bytes, in the file Codex now reads instead.
        let over = f.homes.codex.join(CODEX_OVERRIDE);
        std::fs::write(&over, "- One\n").unwrap();
        let refused = change_with(
            &f.homes,
            &shown,
            InstructionChange::Add {
                text: "Two".into(),
                agents: vec![Codex],
            },
        );
        assert!(
            matches!(refused, Err(Error::ConflictWith(..))),
            "{refused:?}"
        );
        assert_eq!(read(&over), "- One\n");
        assert_eq!(read(&f.codex()), "- One\n");
    }

    #[test]
    fn a_file_that_cannot_be_staged_leaves_the_other_unwritten() {
        let f = fixture();
        std::fs::write(f.claude(), "- One\n").unwrap();
        std::fs::write(f.codex(), "- One\n").unwrap();
        std::fs::set_permissions(&f.homes.codex, std::fs::Permissions::from_mode(0o500)).unwrap();
        let refused = f.change(InstructionChange::Remove {
            text: "One".into(),
            at: vec![at(Claude), at(Codex)],
        });
        std::fs::set_permissions(&f.homes.codex, std::fs::Permissions::from_mode(0o700)).unwrap();
        assert!(refused.is_err());
        assert_eq!(read(&f.claude()), "- One\n");
        assert_eq!(read(&f.codex()), "- One\n");
        assert_eq!(std::fs::read_dir(&f.homes.claude).unwrap().count(), 1);
    }

    #[test]
    fn a_change_that_would_take_a_file_past_its_limit_is_refused() {
        let f = fixture();
        let big = format!("- {}\n", "a".repeat(MAX_BYTES as usize - 10));
        std::fs::write(f.claude(), &big).unwrap();
        let refused = f.change(InstructionChange::Add {
            text: "Another rule".into(),
            agents: vec![Claude],
        });
        assert!(matches!(refused, Err(Error::BadRequest(_))), "{refused:?}");
        assert_eq!(read(&f.claude()), big);
    }

    #[test]
    fn an_instruction_the_page_cannot_bound_surely_is_left_to_the_editor() {
        let f = fixture();
        let text = "    indented code\n\n[docs]: https://example.test/\n\n- Item\nrunning on\n\n> A quote\n\n<pre>\n\necho keep\n\n</pre>\n\n```\nnever closed\n";
        std::fs::write(f.claude(), text).unwrap();
        for words in [
            "Item\nrunning on",
            "> A quote",
            "<pre>\n\necho keep\n\n</pre>",
            "```\nnever closed",
        ] {
            let refused = f.change(InstructionChange::Remove {
                text: words.into(),
                at: vec![at(Claude)],
            });
            assert!(
                matches!(refused, Err(Error::BadRequest(_))),
                "{words:?}: {refused:?}"
            );
        }
        assert_eq!(read(&f.claude()), text);
    }

    #[test]
    fn a_folder_pointed_at_another_profile_since_it_was_shown_is_not_written() {
        let f = fixture();
        let root = f.homes.home.clone().unwrap();
        for profile in ["a", "b"] {
            std::fs::create_dir(root.join(profile)).unwrap();
            std::fs::write(root.join(profile).join(CLAUDE_FILE), "- Same\n").unwrap();
        }
        let homes = Homes {
            claude: root.join("profile"),
            ..f.homes.clone()
        };
        std::os::unix::fs::symlink(root.join("a"), &homes.claude).unwrap();
        let shown = get(&homes);
        std::fs::remove_file(&homes.claude).unwrap();
        std::os::unix::fs::symlink(root.join("b"), &homes.claude).unwrap();
        let refused = change_with(
            &homes,
            &shown,
            InstructionChange::Add {
                text: "New".into(),
                agents: vec![Claude],
            },
        );
        assert!(
            matches!(refused, Err(Error::ConflictWith(..))),
            "{refused:?}"
        );
        assert_eq!(read(&root.join("b").join(CLAUDE_FILE)), "- Same\n");
    }

    #[test]
    fn a_missing_file_in_a_folder_pointed_elsewhere_since_is_not_created_and_lone_crs_are_left_alone()
     {
        let f = fixture();
        let root = f.homes.home.clone().unwrap();
        for profile in ["a", "b"] {
            std::fs::create_dir(root.join(profile)).unwrap();
        }
        let homes = Homes {
            claude: root.join("profile"),
            ..f.homes.clone()
        };
        std::os::unix::fs::symlink(root.join("a"), &homes.claude).unwrap();
        let shown = get(&homes);
        std::fs::remove_file(&homes.claude).unwrap();
        std::os::unix::fs::symlink(root.join("b"), &homes.claude).unwrap();
        let refused = change_with(
            &homes,
            &shown,
            InstructionChange::Add {
                text: "New".into(),
                agents: vec![Claude],
            },
        );
        assert!(
            matches!(refused, Err(Error::ConflictWith(..))),
            "{refused:?}"
        );
        assert!(!root.join("b").join(CLAUDE_FILE).exists());
        std::fs::write(f.claude(), "- First\r- Second\r").unwrap();
        let all = get(&f.homes);
        assert!(all.claude.problem.unwrap().contains("lone carriage return"));
        std::fs::write(f.claude(), "\u{feff}<pre>\n\necho keep\n\n</pre>\n").unwrap();
        let all = get(&f.homes);
        assert!(all.claude.problem.unwrap().contains("byte order mark"));
    }

    #[test]
    fn a_change_after_which_the_file_could_not_be_read_again_is_refused() {
        let f = fixture();
        let text = "Remove me\n\n\u{feff}Keep me\n";
        std::fs::write(f.claude(), text).unwrap();
        let refused = f.change(InstructionChange::Remove {
            text: "Remove me".into(),
            at: vec![at(Claude)],
        });
        assert!(matches!(refused, Err(Error::BadRequest(_))), "{refused:?}");
        assert_eq!(read(&f.claude()), text);
    }

    /// The source of each block CommonMark reads at the top of a document, a list's items one
    /// by one, without the line endings after them.
    fn commonmark_blocks(text: &str) -> Vec<String> {
        use pulldown_cmark::{Event, Options, Parser, Tag};
        let mut depth = 0;
        let mut out = Vec::new();
        for (event, range) in Parser::new_ext(text, Options::ENABLE_TABLES).into_offset_iter() {
            match event {
                Event::Start(tag) => {
                    let list = matches!(tag, Tag::List(_));
                    if (depth == 0 && !list) || (depth == 1 && matches!(tag, Tag::Item)) {
                        out.push(
                            text[range]
                                .trim_end()
                                .trim_start_matches([' ', '\t'])
                                .to_string(),
                        );
                    }
                    depth += 1;
                }
                Event::End(_) => depth -= 1,
                Event::Html(html) if depth == 0 => out.push(html.trim_end().to_string()),
                _ => {}
            }
        }
        out
    }

    #[test]
    fn removing_any_row_offered_takes_one_commonmark_block_and_leaves_the_others_byte_for_byte() {
        let documents = [
            "- Parent\n\t- Child\n",
            "Paragraph\n2. continued\n",
            "- Rule <!-- Keep this note -->\n",
            "- Parent\n  ===\nOutside paragraph\n",
            "- Rule\n> Separate note\n",
            "```example``` is a literal marker.\n\n# Keep\n\n- Separate instruction\n",
            "<pre>\n\necho keep\n\n</pre>\n",
            "<pre>\n</prefix>\n\necho keep\n\n</pre>\n",
            "<![CDATA[\n\nkeep me\n\n]]>\n",
            "- First\n - Second\n",
            "- Parent\n\n  - Child\n",
            "- Keep\n  <!-- preserve this note -->\n- Next\n",
            "-\tParent\n   - Child\n",
            "- ```sh\n  echo x\n  <!-- literal -->\n  echo y\n  ```\n- Next\n",
            "- \tParent\n   - Sibling\n",
            "- ```sh\n  echo keep\n  ```\nOutside paragraph\n",
            "- # Local\nOutside paragraph\n",
            "-     echo keep\nOutside paragraph\n",
            "<pre>\n</pre >\n\necho keep\n\n</pre>\n",
            "```\ncode\n```\n\u{a0}\n",
            "```\necho start\n\u{a0}```\necho keep\n```\n",
            "    echo keep\nOutside paragraph\n",
            "[docs]: https://example.test/\nRead [docs].\n",
            "Title\n---\n\n- Keep\n",
            "# A\n\nOne.\n\n- a\n- b\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\nTwo\nlines.\n",
            "1. x\n\n   y\n2. z\n",
            "- Rule.\n\n  [docs]: /guide\n\nRead [docs].\n",
            "- [docs]: /guide\n\nRead [docs].\n",
        ];
        let mut allowed: Vec<String> = Vec::new();
        for document in documents {
            let f = fixture();
            std::fs::write(f.claude(), document).unwrap();
            let before = commonmark_blocks(document);
            for row in get(&f.homes).instructions {
                std::fs::write(f.claude(), document).unwrap();
                let removed = f.change(InstructionChange::Remove {
                    text: row.text.clone(),
                    at: vec![InstructionAt {
                        agent: Claude,
                        nth: row.claude.as_ref().unwrap().nth,
                    }],
                });
                if removed.is_err() {
                    continue;
                }
                allowed.push(row.text.clone());
                let after = commonmark_blocks(&read(&f.claude()));
                assert_eq!(
                    after.len() + 1,
                    before.len(),
                    "{document:?} without {:?}",
                    row.text
                );
                assert!(
                    (0..before.len()).any(|gone| {
                        let mut kept = before.clone();
                        kept.remove(gone);
                        kept == after
                    }),
                    "{document:?} without {:?}: {after:?} from {before:?}",
                    row.text
                );
            }
        }
        // A link definition inside an item, which CommonMark reads apart, keeps it read-only.
        for (document, row) in [
            (
                "- Rule.\n\n  [docs]: /guide\n\nRead [docs].\n",
                "Rule.\n\n[docs]: /guide",
            ),
            ("- [docs]: /guide\n\nRead [docs].\n", "[docs]: /guide"),
        ] {
            assert!(!allowed.iter().any(|text| text == row), "{document:?}");
        }
        // Plain paragraphs and items stay removable.
        for plain in [
            "One.",
            "a",
            "b",
            "Two\nlines.",
            "Separate instruction",
            "Keep",
            "z",
        ] {
            assert!(
                allowed.iter().any(|text| text == plain),
                "{plain:?} in {allowed:?}"
            );
        }
    }

    #[test]
    fn an_ordered_list_gets_its_next_number() {
        assert_eq!(next_mark("1. "), "2. ");
        assert_eq!(next_mark("  9.  "), "  10. ");
        assert_eq!(next_mark("9. "), "10. ");
        assert_eq!(next_mark("* "), "* ");
    }
}
