//! The clones already on this computer: found for someone new to Chauffeur
//! (docs/adr/first-launch-in-three-steps.md), and used as they are rather than cloned again. They
//! are found by what git keeps in them, without running git, whose macOS stub would open Apple's
//! installer.

use std::path::{Path, PathBuf};
use std::time::SystemTime;

use chauffeur_protocol::client::Forge;
use chauffeur_protocol::first_run::{ChosenRepo, CodeFolder};

use super::{
    RepoRegistry, is_repository, main_owner, origin_repo, parse_repo_ref, repo_folder,
    validate_repo_name,
};
use crate::conductor::implicit_table;
use crate::settings::UserSettings;
use crate::{Error, Result};

/// How far under the home folder a clone is looked for: `~/go/src/github.com/acme/web`.
const DEPTH: usize = 5;
/// Folders opened at most, the nearest first, whatever the home folder holds.
const OPENED_MAX: usize = 4_000;
/// The home folder's own that hold no code, or that macOS asks the user about before an app opens
/// them: a clone in one is found by a conversation held there, or chosen by the user.
const LEFT_OUT: &[&str] = &[
    "Applications",
    "Desktop",
    "Documents",
    "Downloads",
    "Library",
    "Movies",
    "Music",
    "Pictures",
    "Public",
];

/// The clones under the home folder, by their resolved paths, but for what `own` holds
/// (Chauffeur's workspaces and clones).
pub(crate) fn clones_under(home: &Path, own: &[PathBuf]) -> Vec<PathBuf> {
    let own: Vec<PathBuf> = own.iter().flat_map(|own| own.canonicalize()).collect();
    let mut clones = Vec::new();
    let mut level: Vec<PathBuf> = home.canonicalize().into_iter().collect();
    let mut opened = 0;
    for depth in 1..=DEPTH {
        let mut next = Vec::new();
        for folder in level {
            opened += 1;
            if opened > OPENED_MAX {
                return clones;
            }
            for entry in std::fs::read_dir(&folder).into_iter().flatten().flatten() {
                let name = entry.file_name();
                let name = name.to_string_lossy();
                let left_out = name.starts_with('.')
                    || name == "node_modules"
                    || (depth == 1 && LEFT_OUT.contains(&&*name));
                // A link is not followed: what it leads to is found where it is.
                if left_out || !entry.file_type().is_ok_and(|kind| kind.is_dir()) {
                    continue;
                }
                let path = entry.path();
                if own.contains(&path) {
                    continue;
                }
                if path.join(".git").is_dir() {
                    clones.push(path);
                } else {
                    next.push(path);
                }
            }
        }
        level = next;
    }
    clones
}

/// The clone `folder` is in, or the one its worktree was made from. None outside git.
pub(crate) fn clone_holding(folder: &Path) -> Option<PathBuf> {
    let top = folder.ancestors().find(|dir| dir.join(".git").exists())?;
    let git = top.join(".git");
    if git.is_dir() {
        return Some(top.to_path_buf());
    }
    // `<clone>/.git/worktrees/<name>`; a submodule's is under `modules`.
    let link = std::fs::read_to_string(git).ok()?;
    let kept = top.join(link.trim().strip_prefix("gitdir: ")?);
    let worktrees = kept
        .parent()
        .filter(|dir| dir.ends_with(".git/worktrees"))?;
    Some(worktrees.parent()?.parent()?.to_path_buf())
}

/// Whether a clone has a commit for a worktree to start from.
fn has_a_commit(clone: &Path) -> bool {
    let git = clone.join(".git");
    let any =
        |dir: &str| std::fs::read_dir(git.join(dir)).is_ok_and(|mut all| all.next().is_some());
    is_repository(clone)
        && (git.join("logs/HEAD").exists() || git.join("packed-refs").exists() || any("refs/heads"))
}

/// What a folder is called as a repo: the characters `validate_repo_name` refuses give way.
fn as_repo_name(folder: &str) -> String {
    let plain = |c: char| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-');
    let name: String = folder
        .chars()
        .map(|c| if plain(c) { c } else { '-' })
        .collect();
    name.trim_start_matches(['.', '-']).to_string()
}

fn folder_name(clone: &Path) -> String {
    clone
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_default()
}

/// A repo chosen: its owner and name on the forge, its clone here, or both.
struct Chosen {
    repo: Option<(String, String)>,
    clone: Option<PathBuf>,
}

impl Chosen {
    fn read(settings: &UserSettings, one: &ChosenRepo) -> Result<Self> {
        let clone = one.path.as_deref().map(PathBuf::from);
        if let Some(clone) = clone.as_ref().filter(|clone| !has_a_commit(clone)) {
            return Err(Error::NotFound(format!(
                "{} no longer holds a git repository with a commit: choose another folder",
                clone.display()
            )));
        }
        let repo = match (&clone, &one.repo) {
            // A clone says itself whose it is; the forge, how it writes it.
            (Some(clone), named) => origin_repo(settings, clone).map(|origin| match named {
                Some(named) if named.eq_ignore_ascii_case(&origin) => named.clone(),
                _ => origin,
            }),
            (None, Some(repo)) => Some(repo.clone()),
            (None, None) => return Err(Error::BadRequest("name a repo, or a folder".into())),
        };
        let Some(repo) = repo else {
            return Ok(Chosen { repo: None, clone });
        };
        let (Some(owner), name) = parse_repo_ref(settings.forge, &repo)? else {
            return Err(Error::BadRequest(format!("name {repo} with its owner")));
        };
        let repo = Some((owner.to_string(), name.to_string()));
        Ok(Chosen { repo, clone })
    }

    /// Its name for Chauffeur: short in the `main` organization, with its owner elsewhere, its
    /// folder's when the forge does not know it.
    fn name(&self, main: &str) -> String {
        match &self.repo {
            Some((owner, name)) if owner.eq_ignore_ascii_case(main) => name.clone(),
            Some((owner, name)) => format!("{owner}/{name}"),
            None => as_repo_name(&self.clone.as_deref().map(folder_name).unwrap_or_default()),
        }
    }
}

/// The owner most of these repos have, the first chosen of those that have as many.
fn shared_owner(chosen: &[Chosen]) -> Option<&str> {
    let owners: Vec<&str> = chosen
        .iter()
        .filter_map(|one| Some(one.repo.as_ref()?.0.as_str()))
        .collect();
    let shared = |owner: &str| {
        let same = owners
            .iter()
            .filter(|other| other.eq_ignore_ascii_case(owner));
        same.count()
    };
    // `max_by_key` keeps the last of those equal.
    owners
        .iter()
        .rev()
        .copied()
        .max_by_key(|owner| shared(owner))
}

impl RepoRegistry {
    /// What there is to say of a clone for the user to pick it; `talked` is when a conversation was
    /// last held there. None for one with nothing committed yet: no worktree can be made from it.
    pub(crate) fn code_folder(
        &self,
        clone: &Path,
        talked: Option<SystemTime>,
    ) -> Option<CodeFolder> {
        if !has_a_commit(clone) {
            return None;
        }
        let settings = self.settings.get();
        let repo =
            origin_repo(&settings, clone).map(|repo| settings.renames.now(&repo).to_string());
        // Every commit, checkout and pull there adds a line to it.
        let moved = std::fs::metadata(clone.join(".git/logs/HEAD"))
            .and_then(|log| log.modified())
            .ok();
        Some(CodeFolder {
            path: clone.to_string_lossy().into_owned(),
            name: match &repo {
                Some(repo) => repo_folder(repo).to_string(),
                None => folder_name(clone),
            },
            repo,
            worked_at: moved.max(talked).map(|at| {
                chrono::DateTime::<chrono::Utc>::from(at)
                    .to_rfc3339_opts(chrono::SecondsFormat::Secs, true)
            }),
        })
    }

    /// Makes these the default repos, each with its clone here when it has one. With no main
    /// organization yet, the owner most of them share becomes it, else the forge's `account`.
    pub(crate) fn choose(&self, chosen: &[ChosenRepo], account: Option<&str>) -> Result<()> {
        let settings = self.settings.get();
        let chosen = chosen
            .iter()
            .map(|one| Chosen::read(&settings, one))
            .collect::<Result<Vec<_>>>()?;
        if chosen.is_empty() {
            return Err(Error::BadRequest("choose at least one repo".into()));
        }
        let mut main = main_owner(&settings);
        let first_owner = main.is_empty() && settings.forge == Forge::Github;
        if first_owner {
            main = shared_owner(&chosen).or(account).unwrap_or_default();
        }

        let mut names: Vec<String> = Vec::new();
        for one in &chosen {
            let name = one.name(main);
            validate_repo_name(repo_folder(&name))?;
            let same =
                |other: &&String| repo_folder(other).eq_ignore_ascii_case(repo_folder(&name));
            if let Some(other) = names.iter().find(same) {
                return Err(Error::Conflict(format!(
                    "{other} and {name} have the same name, and a workspace holds one repo of each: keep one"
                )));
            }
            names.push(name);
        }

        let written = |error: anyhow::Error| Error::Internal(error.context("saving your repos"));
        if first_owner && !main.is_empty() {
            self.settings
                .update(|doc| doc["github_org"] = toml_edit::value(main))
                .map_err(written)?;
        }
        for (name, one) in names.iter().zip(&chosen) {
            if let Some(clone) = &one.clone {
                self.adopt(name, clone)?;
            }
        }
        let names: toml_edit::Array = names.iter().map(String::as_str).collect();
        self.settings
            .update(|doc| doc["default_repos"] = toml_edit::value(names))
            .map_err(written)?;
        self.picker.clear();
        Ok(())
    }

    /// Makes `clone`, the user's, Chauffeur's clone of `repo`, which has none: named in the settings
    /// for it alone (`[repos.<repo>] path`). The folder it is in may hold other owners' repos, named
    /// as some of the main organization: it does not become one where clones are looked for.
    pub(crate) fn adopt(&self, repo: &str, clone: &Path) -> Result<PathBuf> {
        let path = clone.to_string_lossy();
        self.settings
            .update(|doc| {
                let repos = implicit_table(doc.as_table_mut(), "repos");
                implicit_table(repos, repo).insert("path", toml_edit::value(&*path));
            })
            .map_err(|e| {
                Error::Internal(e.context(format!("naming {repo}'s clone in the settings")))
            })?;
        self.existing_clone(repo)
            .ok_or_else(|| Error::not_found(format!("{repo}'s clone at {path}")))
    }
}
