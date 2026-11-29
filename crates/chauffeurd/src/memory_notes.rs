//! The notes a workspace's Claude chats save in its own auto memory, copied within minutes to the
//! memory Claude Code keeps for the clone of the repo they are about, marked as not checked yet
//! (docs/adr/memory-in-the-agents-own-files.md, "Within minutes").
//!
//! Only lasting facts (`project`, `reference`) are copied: preferences (`user`, `feedback`) are
//! instructions, never a repo's memory. A note Chauffeur did not write is never touched, and one
//! the user deleted is never written again. It neither checks nor removes a note: the night's pass
//! does.

use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{LazyLock, Mutex};

use regex::Regex;

use crate::store::Store;

/// The index Claude Code keeps beside the notes of a memory folder.
const INDEX: &str = "MEMORY.md";
/// What a note's file says when Chauffeur wrote it; Chauffeur edits no other.
const WRITTEN_BY: &str = "written_by: Chauffeur";
const NOT_CHECKED: &str = "(not checked yet)";

/// A repo of the workspace, as the notes may be copied to it.
pub struct Repo {
    /// Chauffeur's name of the repo.
    pub name: String,
    /// The workspace's worktree of it: a note naming a path inside it is about the repo.
    pub worktree: PathBuf,
    /// The memory folder Claude Code keeps for its clone; none without a clone.
    pub memory: Option<PathBuf>,
    /// Whether the user lets Chauffeur write there (`clone_claude_memory_writes`).
    pub writes: bool,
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
    by_chauffeur: bool,
}

/// Copies the notes of the workspace's memory folder `source` that are new or changed to the
/// memory of the repo each is about. Returns the files written, as `(repo, file)`.
pub fn copy_notes(
    source: &Path,
    repos: &[Repo],
    origin: &Origin,
    store: &Store,
) -> Vec<(String, String)> {
    // One look at a time: two chats ending a turn together would both add a note's index line.
    static ONE_AT_A_TIME: Mutex<()> = Mutex::new(());
    let _one = ONE_AT_A_TIME.lock().unwrap();
    let Ok(entries) = std::fs::read_dir(source) else {
        return Vec::new();
    };
    let mut files: Vec<String> = entries
        .flatten()
        .filter(|entry| entry.file_type().is_ok_and(|kind| kind.is_file()))
        .filter_map(|entry| entry.file_name().into_string().ok())
        .filter(|file| file.ends_with(".md") && file != INDEX)
        .collect();
    files.sort();
    let index = std::fs::read_to_string(source.join(INDEX)).unwrap_or_default();
    let mut written = Vec::new();
    for file in files {
        match copy_note(source, &file, &index, repos, origin, store) {
            Ok(Some(repo)) => written.push((repo, file)),
            Ok(None) => {}
            Err(error) => {
                tracing::warn!(%error, file, "could not copy a memory note to its repo's memory");
            }
        }
    }
    written
}

/// Copies one note when it should be; the repo it was written to, if it was.
fn copy_note(
    source: &Path,
    file: &str,
    index: &str,
    repos: &[Repo],
    origin: &Origin,
    store: &Store,
) -> anyhow::Result<Option<String>> {
    let path = source.join(file);
    let text = std::fs::read_to_string(&path)?;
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
    let Some(memory) = repo.memory.as_ref().filter(|_| repo.writes) else {
        return Ok(None);
    };
    let from = path.display().to_string();
    let target = memory.join(file);
    match store.memory_note_source(&repo.name, file)? {
        // Another workspace's note of the same name: the night's pass merges them.
        Some(other) if other != from => return Ok(None),
        Some(_) => {
            // Deleted by the user: never written again.
            let Ok(there) = std::fs::read_to_string(&target) else {
                return Ok(None);
            };
            match parse(&there) {
                Some(there) if there.by_chauffeur && !same(&there, &note) => {}
                _ => return Ok(None),
            }
        }
        None => {
            if target.exists() || named_there(memory, &note.name) {
                return Ok(None);
            }
        }
    }
    std::fs::create_dir_all(memory)?;
    replace(&target, &render(&note, origin))?;
    let line = index_line(index, file, &note);
    let there = std::fs::read_to_string(memory.join(INDEX)).unwrap_or_default();
    replace(&memory.join(INDEX), &indexed(&there, file, &line))?;
    store.record_memory_note(&repo.name, file, &from)?;
    Ok(Some(repo.name.clone()))
}

/// A note's frontmatter (`name`, `description`, `metadata.type`, or a top-level `type`) and body;
/// none for a file without one.
fn parse(text: &str) -> Option<Note> {
    let rest = text.strip_prefix("---\n")?;
    let end = rest.find("\n---")?;
    let (head, body) = (&rest[..end], &rest[end + 4..]);
    let body = body.split_once('\n').map_or("", |(_, body)| body);
    let mut note = Note {
        name: String::new(),
        description: String::new(),
        kind: String::new(),
        body: body.trim().to_string(),
        by_chauffeur: false,
    };
    for line in head.lines() {
        note.by_chauffeur |= line.trim() == WRITTEN_BY;
        let Some((key, value)) = line.split_once(':') else {
            continue;
        };
        let value = value.trim().to_string();
        match key {
            "name" => note.name = value,
            "description" => note.description = value,
            "type" | "  type" => note.kind = value.trim_matches(['"', '\'']).to_string(),
            _ => {}
        }
    }
    (!note.name.is_empty()).then_some(note)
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
    entries.flatten().any(|entry| {
        std::fs::read_to_string(entry.path())
            .ok()
            .and_then(|text| parse(&text))
            .is_some_and(|note| note.name == name)
    })
}

fn render(note: &Note, origin: &Origin) -> String {
    format!(
        "---\nname: {}\ndescription: {}\nmetadata:\n  type: {}\n  {WRITTEN_BY}\n  workspace: {}\n  chat: {}\n  date: {}\n  checked: false\n---\n\n{}\n",
        note.name,
        note.description,
        note.kind,
        origin.workspace,
        origin.chat,
        origin.date,
        note.body
    )
}

/// The index line of a copy: the workspace's own for the note, else one from its frontmatter, said
/// not checked yet.
fn index_line(index: &str, file: &str, note: &Note) -> String {
    let link = format!("]({file})");
    let line = index
        .lines()
        .find(|line| line.contains(&link))
        .map(|line| line.trim().to_string())
        .unwrap_or_else(|| format!("- [{}]({file}) — {}", note.name, note.description));
    format!(
        "{} {NOT_CHECKED}",
        line.trim_end_matches(NOT_CHECKED).trim_end()
    )
}

/// `index` with `line` in place of the one linking `file`, or after its last line: what else it
/// holds stays as it is.
fn indexed(index: &str, file: &str, line: &str) -> String {
    let link = format!("]({file})");
    let mut lines: Vec<&str> = index.lines().collect();
    match lines.iter().position(|old| old.contains(&link)) {
        Some(at) => lines[at] = line,
        None => {
            while lines.last().is_some_and(|last| last.trim().is_empty()) {
                lines.pop();
            }
            lines.push(line);
        }
    }
    lines.join("\n") + "\n"
}

/// Writes `path` whole or not at all: Claude Code may read it at any moment.
fn replace(path: &Path, text: &str) -> anyhow::Result<()> {
    let dir = path.parent().unwrap_or(Path::new("."));
    let mut temp = tempfile::Builder::new()
        .prefix(".chauffeur-")
        .tempfile_in(dir)?;
    temp.write_all(text.as_bytes())?;
    temp.persist(path).map_err(|error| error.error)?;
    Ok(())
}

/// The repo a note is about: the workspace's only repo, else the one repo it names (by its name,
/// or a path inside its worktree); none when it names none or several.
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

fn names(text: &str, repo: &Repo) -> bool {
    let short = repo.name.rsplit('/').next().unwrap_or(&repo.name);
    text.contains(&repo.worktree.display().to_string())
        || has_word(text, &repo.name)
        || has_word(text, short)
}

/// Whether `word` is in `text`, whatever its case, not as a part of a longer name.
fn has_word(text: &str, word: &str) -> bool {
    if word.is_empty() {
        return false;
    }
    let (text, word) = (text.to_lowercase(), word.to_lowercase());
    let part = |c: char| c.is_alphanumeric() || c == '-' || c == '_';
    text.match_indices(&word).any(|(at, _)| {
        !text[..at].chars().next_back().is_some_and(part)
            && !text[at + word.len()..].chars().next().is_some_and(part)
    })
}

/// Whether a note seems to hold a credential: a key of a known form, a private key, a URL with a
/// password, or a password, token or key set to a value with letters and digits.
fn looks_secret(text: &str) -> bool {
    static FORMS: LazyLock<Vec<Regex>> = LazyLock::new(|| {
        [
            r"\bgh[pousr]_[A-Za-z0-9]{16,}",
            r"\bgithub_pat_[A-Za-z0-9_]{16,}",
            r"\blin_(?:api|oauth)_[A-Za-z0-9]{16,}",
            r"\bxox[abeoprs]-[A-Za-z0-9-]{8,}",
            r"\bsk-[A-Za-z0-9_-]{16,}",
            r"\b(?:AKIA|ASIA)[0-9A-Z]{16}\b",
            r"\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]+",
            r"-----BEGIN [A-Z ]*PRIVATE KEY-----",
            r"(?i)\b[a-z][a-z0-9+.-]*://[^/\s:@]+:[^/\s@]+@",
        ]
        .into_iter()
        .map(|pattern| Regex::new(pattern).expect("a valid pattern"))
        .collect()
    });
    static SET: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(
            r#"(?i)\b[a-z_]*(?:token|secret|password|passwd|api_?key|access_?key)[a-z_]*["']?\s*[=:]\s*["']?([^\s"'`,;]{8,})"#,
        )
        .expect("a valid pattern")
    });
    FORMS.iter().any(|form| form.is_match(text))
        || SET.captures_iter(text).any(|set| {
            let value = &set[1];
            value.chars().any(|c| c.is_ascii_digit())
                && value.chars().any(|c| c.is_ascii_alphabetic())
        })
}

#[cfg(test)]
mod tests {
    use super::*;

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
        let source = temp.path().join("workspace-memory");
        std::fs::create_dir_all(&source).unwrap();
        Fixture {
            root: temp.path().to_path_buf(),
            source,
            _temp: temp,
            store: Store::open_in_memory().unwrap(),
        }
    }

    impl Fixture {
        fn repo(&self, name: &str) -> Repo {
            Repo {
                name: name.to_string(),
                worktree: self.root.join("ws").join(name),
                memory: Some(self.root.join("clones").join(name).join("memory")),
                writes: true,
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
            copy_notes(&self.source, repos, &ORIGIN, &self.store)
        }
    }

    fn read(repo: &Repo, file: &str) -> Option<String> {
        std::fs::read_to_string(repo.memory.as_ref().unwrap().join(file)).ok()
    }

    #[test]
    fn a_lasting_fact_is_copied_to_the_only_repo_saying_who_wrote_it_and_not_checked_yet() {
        let f = fixture();
        let web = f.repo("web");
        f.note("project_deploys.md", "project", "Staging deploys first.");
        f.note("reference_board.md", "reference", "Bugs are on the board.");
        f.note("user_lang.md", "user", "Answer in French.");
        f.note("feedback_tests.md", "feedback", "Run the tests first.");
        std::fs::write(
            f.source.join("MEMORY.md"),
            "- [Deploys](project_deploys.md) — staging first\n",
        )
        .unwrap();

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
            "- [Deploys](project_deploys.md) — staging first (not checked yet)\n- [reference_board](reference_board.md) — about reference_board (not checked yet)\n"
        );
        assert!(read(&web, "user_lang.md").is_none());
        assert!(read(&web, "feedback_tests.md").is_none());
        // Nothing new: nothing written again.
        assert!(f.copy(std::slice::from_ref(&web)).is_empty());
    }

    #[test]
    fn the_index_is_merged_with_what_a_terminal_session_wrote_there() {
        let f = fixture();
        let web = f.repo("web");
        let memory = web.memory.clone().unwrap();
        std::fs::create_dir_all(&memory).unwrap();
        std::fs::write(
            memory.join("MEMORY.md"),
            "# Memory\n- [Ci](ci.md) — slow\n\n",
        )
        .unwrap();
        f.note("project_deploys.md", "project", "Staging first.");

        f.copy(std::slice::from_ref(&web));
        assert_eq!(
            read(&web, "MEMORY.md").unwrap(),
            "# Memory\n- [Ci](ci.md) — slow\n- [project_deploys](project_deploys.md) — about project_deploys (not checked yet)\n"
        );
    }

    #[test]
    fn a_changed_note_updates_its_copy_and_a_deleted_copy_never_comes_back() {
        let f = fixture();
        let web = f.repo("web");
        f.note("project_deploys.md", "project", "Staging first.");
        f.copy(std::slice::from_ref(&web));

        f.note("project_deploys.md", "project", "Staging, then canary.");
        assert_eq!(f.copy(std::slice::from_ref(&web)).len(), 1);
        assert!(
            read(&web, "project_deploys.md")
                .unwrap()
                .ends_with("Staging, then canary.\n")
        );
        assert_eq!(read(&web, "MEMORY.md").unwrap().lines().count(), 1);

        std::fs::remove_file(web.memory.as_ref().unwrap().join("project_deploys.md")).unwrap();
        f.note("project_deploys.md", "project", "Canary only.");
        assert!(f.copy(std::slice::from_ref(&web)).is_empty());
        assert!(read(&web, "project_deploys.md").is_none());
    }

    #[test]
    fn a_note_written_from_a_terminal_is_never_touched() {
        let f = fixture();
        let web = f.repo("web");
        let memory = web.memory.clone().unwrap();
        std::fs::create_dir_all(&memory).unwrap();
        let theirs =
            "---\nname: deploys\ndescription: mine\nmetadata:\n  type: project\n---\n\nMine.\n";
        std::fs::write(memory.join("project_deploys.md"), theirs).unwrap();
        std::fs::write(memory.join("deploys.md"), theirs).unwrap();
        // The same file name, and the same note name in another file.
        f.note("project_deploys.md", "project", "Staging first.");
        std::fs::write(
            f.source.join("other.md"),
            "---\nname: deploys\ndescription: d\nmetadata:\n  type: project\n---\nX\n",
        )
        .unwrap();

        assert!(f.copy(std::slice::from_ref(&web)).is_empty());
        assert_eq!(read(&web, "project_deploys.md").unwrap(), theirs);
        assert!(read(&web, "other.md").is_none());

        // Nor is a copy the user overwrote from a terminal, once it no longer says Chauffeur's.
        f.note("project_ci.md", "project", "CI is slow.");
        f.copy(std::slice::from_ref(&web));
        std::fs::write(memory.join("project_ci.md"), theirs).unwrap();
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
        assert!(copy_notes(&other, std::slice::from_ref(&web), &ORIGIN, &f.store).is_empty());
        assert!(
            read(&web, "project_deploys.md")
                .unwrap()
                .ends_with("Staging first.\n")
        );
    }

    #[test]
    fn with_several_repos_a_note_goes_to_the_one_it_names_and_else_nowhere() {
        let f = fixture();
        let (web, api) = (f.repo("acme/web"), f.repo("api"));
        f.note("project_a.md", "project", "The web repo builds with Vite.");
        let path = api.worktree.join("src/main.rs").display().to_string();
        f.note("project_b.md", "project", &format!("Entry point: {path}."));
        f.note(
            "project_c.md",
            "project",
            "The webhook and the api-gateway.",
        );
        f.note("project_d.md", "project", "web calls api.");
        let repos = [web, api];

        assert_eq!(
            f.copy(&repos),
            [
                ("acme/web".to_string(), "project_a.md".to_string()),
                ("api".to_string(), "project_b.md".to_string()),
            ]
        );
    }

    #[test]
    fn nothing_is_written_to_a_repo_whose_writes_are_off_nor_to_a_named_repo_without_a_clone() {
        let f = fixture();
        let mut web = f.repo("web");
        web.writes = false;
        let mut api = f.repo("api");
        api.memory = None;
        f.note("project_a.md", "project", "Web builds with Vite.");
        f.note("project_b.md", "project", "api is in Rust.");
        assert!(f.copy(&[web, api]).is_empty());
    }

    #[test]
    fn a_note_that_seems_to_hold_a_secret_is_left_alone() {
        for secret in [
            "The bot token is xoxb-1234-5678-abcdefgh.",
            "STAGING_PASSWORD=hunter22",
            "api_key: \"a1b2c3d4e5f6\"",
            "Clone with https://bot:s3cret@git.example.com/x.git",
            "-----BEGIN OPENSSH PRIVATE KEY-----",
            "Use ghp_ABCDEFGHIJKLMNOPQRSTUVWX for CI.",
        ] {
            assert!(looks_secret(secret), "{secret}");
        }
        for fine in [
            "The API key lives in the keychain, never in the repo.",
            "password: see the team vault",
            "Tokens expire after 12 hours.",
            "git@github.com:acme/web.git",
        ] {
            assert!(!looks_secret(fine), "{fine}");
        }
    }
}
