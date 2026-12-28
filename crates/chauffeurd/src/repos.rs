//! The repos a workspace can include: those of every GitHub owner the account reaches (its own,
//! its organizations', the ones it collaborates on; listed with `gh`, cached) and the clones found
//! under the clone roots. Each resolves to a local clone: an override from settings, an existing
//! clone, or one Chauffeur makes in `~/chauffeur/repos` on first use. The main organization's
//! repos are named by their short name, the others' by `owner/name`.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Weak};

use anyhow::Context;
use chauffeur_protocol::client::{CreateRepoParams, Forge};
use chauffeur_protocol::model::RepoInfo;
use tokio::process::Command;
use tokio::sync::Mutex;

use crate::git::Git;
use crate::paths::Paths;
use crate::settings::{LiveSettings, RepoOverride, UserSettings, expand_home};
use crate::shellenv::ShellEnv;
use crate::store::{CachedRepo, Store};
use crate::{Daemon, Error, Result};

mod found;
mod gitlab;
mod picker;
mod renames;

pub(crate) use found::{clone_holding, clones_under};
pub use renames::Renames;
use renames::{Asked, Rename};

const REFRESHED_AT: &str = "repos_refreshed_at";
/// What the cache was listed for (the main organization, every owner or not): another setting
/// lists again.
const LISTED_FOR: &str = "repos_listed_for";
/// Why the cache lacks an owner's repos, which could not be listed with the others', until a whole
/// list comes: a repo it lacks may be there.
const LISTED_IN_PART: &str = "repos_listed_in_part";

pub struct RepoRegistry {
    /// Told of the repos renamed.
    daemon: Weak<Daemon>,
    paths: Paths,
    settings: Arc<LiveSettings>,
    store: Store,
    /// One lock per clone: worktrees of a clone share its `.git`, and git's own lock files make
    /// concurrent fetches and worktree operations fail.
    locks: std::sync::Mutex<HashMap<PathBuf, Arc<Mutex<()>>>>,
    /// Why GitHub last failed to list the repos, until a listing succeeds.
    github_error: std::sync::Mutex<Option<String>>,
    asked: Mutex<Asked>,
    picker: picker::Picker,
}

/// The pickable repos, with how their GitHub listing went.
#[derive(Clone, Debug, Default)]
pub struct RepoListing {
    pub repos: Vec<RepoInfo>,
    /// When GitHub last listed them (RFC 3339).
    pub refreshed_at: Option<String>,
    /// Why GitHub could not list them the last time it was asked: the repos are then the cached
    /// ones and the clones found here.
    pub github_error: Option<String>,
}

/// A repo resolved to a local clone.
#[derive(Clone, Debug)]
pub struct ResolvedRepo {
    /// The short name: the worktree's folder.
    pub name: String,
    pub full_name: String,
    pub clone_path: PathBuf,
    pub default_branch: String,
}

impl RepoRegistry {
    pub fn new(
        daemon: Weak<Daemon>,
        paths: Paths,
        settings: Arc<LiveSettings>,
        store: Store,
    ) -> RepoRegistry {
        match store.renames() {
            Ok(renames) => settings.rename_repos(renames),
            Err(error) => tracing::warn!(%error, "could not read the repos renamed"),
        }
        RepoRegistry {
            daemon,
            paths,
            settings,
            store,
            locks: Default::default(),
            github_error: Default::default(),
            asked: Default::default(),
            picker: Default::default(),
        }
    }

    pub fn lock_for(&self, clone: &Path) -> Arc<Mutex<()>> {
        self.locks
            .lock()
            .unwrap()
            .entry(clone.to_path_buf())
            .or_default()
            .clone()
    }

    /// Every pickable repo: the GitHub owners', the clones found under the clone roots that no
    /// owner lists, and the ones declared in settings.
    pub async fn list(&self, refresh: bool, env: &ShellEnv) -> Result<Vec<RepoInfo>> {
        Ok(self.listing(refresh, env).await?.repos)
    }

    /// The pickable repos (`list`), with when GitHub last listed them and why it could not.
    pub async fn listing(&self, refresh: bool, env: &ShellEnv) -> Result<RepoListing> {
        let settings = self.settings.get();
        let main = main_owner(&settings);
        let listed = !main.is_empty() || settings.github_sources;
        let listed_for = match settings.forge {
            Forge::Github => format!("{}|{}", main.to_lowercase(), settings.github_sources),
            Forge::Gitlab => format!(
                "gitlab|{}|{}|{}",
                settings.gitlab_host,
                main.to_lowercase(),
                settings.github_sources
            ),
        };
        let was = self.store.kv_get(LISTED_FOR)?;
        let changed = was.as_ref().is_some_and(|was| *was != listed_for);
        // Another forge, or another GitLab: what was listed there is not to be picked here, even
        // while the new listing fails.
        if changed
            && [was.as_deref().unwrap_or(""), listed_for.as_str()]
                .iter()
                .any(|scope| scope.starts_with("gitlab|"))
        {
            self.store.replace_repos_cache(&[])?;
            self.store.kv_delete(REFRESHED_AT)?;
            self.store.kv_set(LISTED_FOR, &listed_for)?;
            self.picker.clear();
        }
        let cached = self.cached(&settings)?;
        let stale = self
            .store
            .kv_get(REFRESHED_AT)?
            .and_then(|at| chrono::DateTime::parse_from_rfc3339(&at).ok())
            .is_none_or(|at| chrono::Utc::now().signed_duration_since(at).num_hours() >= 24);
        if listed && (refresh || stale || changed || cached.is_empty()) {
            let fetched = match settings.forge {
                Forge::Github => fetch_repos(main, settings.github_sources, env).await,
                Forge::Gitlab => {
                    gitlab::fetch_repos(&settings.gitlab_host, main, settings.github_sources, env)
                        .await
                }
            };
            match fetched {
                Ok((repos, missed)) => {
                    self.store.replace_repos_cache(&repos)?;
                    self.store.kv_set(REFRESHED_AT, &crate::store::now())?;
                    self.store.kv_set(LISTED_FOR, &listed_for)?;
                    match missed {
                        Some(why) => self.store.kv_set(LISTED_IN_PART, &why)?,
                        None => self.store.kv_delete(LISTED_IN_PART)?,
                    }
                    self.picker.clear();
                    *self.github_error.lock().unwrap() = None;
                    self.follow_renames(&repos, &[], env).await;
                }
                Err(error) => {
                    tracing::warn!(%error, "could not list the forge's repos");
                    *self.github_error.lock().unwrap() = Some(format!("{error:#}"));
                }
            }
        } else if !listed {
            self.store.kv_delete(LISTED_IN_PART)?;
            *self.github_error.lock().unwrap() = None;
        }
        self.cached_listing()
    }

    pub fn cached_listing(&self) -> Result<RepoListing> {
        let settings = self.settings.get();
        let cached = self.cached(&settings)?;
        self.listing_from(cached, &settings)
    }

    fn listing_from(
        &self,
        cached: Vec<CachedRepo>,
        settings: &UserSettings,
    ) -> Result<RepoListing> {
        let listed = !main_owner(settings).is_empty() || settings.github_sources;
        let last_use = self.store.last_use_by_clone()?;
        let mut by_key: BTreeMap<String, RepoInfo> = BTreeMap::new();
        for repo in cached {
            let info = self.repo_info(repo, settings);
            by_key.insert(info.key.clone(), info);
        }
        // The clones no owner lists: a repo of nowhere, or of an owner the account does not reach.
        // A folder named like another owner's repo is still shown when it is not its clone.
        let cloned: HashSet<String> = by_key
            .values()
            .filter_map(|r| r.clone_path.clone())
            .collect();
        for root in &settings.clone_roots {
            let Ok(entries) = std::fs::read_dir(expand_home(root)) else {
                continue;
            };
            for entry in entries.flatten() {
                let path = entry.path();
                let folder = entry.file_name().to_string_lossy().into_owned();
                let name = settings.current_repo(&folder);
                if path.join(".git").is_dir()
                    && validate_repo_name(&name).is_ok()
                    && !cloned.contains(&display(path.clone()))
                    && !by_key.contains_key(&name)
                {
                    by_key.insert(
                        name.clone(),
                        RepoInfo {
                            key: name.clone(),
                            full_name: name.clone(),
                            owner: String::new(),
                            owner_is_org: false,
                            private: false,
                            local: true,
                            clone_path: Some(display(path)),
                            default_branch: None,
                            description: None,
                            pushed_at: None,
                            last_used: None,
                            is_default: settings.default_repos.contains(&name),
                            former_names: Vec::from_iter((folder != name).then_some(folder)),
                            name,
                        },
                    );
                }
            }
        }
        let its_own = |(name, _): &(&String, _)| settings.current_repo(name) == **name;
        // Those of the main organization; another owner's come below, with the default ones.
        let short = |(name, _): &(&String, _)| !name.contains('/');
        for (name, over) in settings.repos.iter().filter(its_own).filter(short) {
            let clone = over.path.as_ref().and_then(|_| self.find_clone(name));
            // A folder with no remote is nobody's on the forge.
            let only_here = clone
                .as_deref()
                .is_some_and(|clone| origin_url(clone).is_none());
            let owner = if only_here { "" } else { main_owner(settings) };
            let entry = by_key.entry(name.clone()).or_insert_with(|| RepoInfo {
                name: name.clone(),
                key: name.clone(),
                full_name: if only_here {
                    name.clone()
                } else {
                    format!("{owner}/{name}")
                },
                owner: owner.to_string(),
                owner_is_org: false,
                private: false,
                local: only_here,
                clone_path: None,
                default_branch: None,
                description: None,
                pushed_at: None,
                last_used: None,
                is_default: settings.default_repos.contains(name),
                former_names: Vec::new(),
            });
            if over.path.is_some() {
                entry.clone_path = clone.map(display);
                entry.local &= only_here;
            }
            if over.default_branch.is_some() {
                entry.default_branch = over.default_branch.clone();
            }
        }
        let owned = settings.repos.keys().filter(|name| name.contains('/'));
        for key in settings.default_repos.iter().chain(owned) {
            let Ok((owner, name)) = parse_repo_ref(settings.forge, key) else {
                continue;
            };
            let owner = owner.unwrap_or(main_owner(settings));
            let info = self.repo_info(
                CachedRepo {
                    name: name.to_string(),
                    full_name: format!("{owner}/{name}"),
                    ..Default::default()
                },
                settings,
            );
            let table = owned_table(settings, &info.full_name);
            let entry = by_key.entry(info.key.clone()).or_insert(info);
            if let Some(branch) = table.and_then(|table| table.default_branch.clone()) {
                entry.default_branch = Some(branch);
            }
        }
        let mut repos: Vec<RepoInfo> = by_key.into_values().collect();
        for repo in &mut repos {
            repo.last_used = repo
                .clone_path
                .as_ref()
                .and_then(|path| last_use.get(path))
                .cloned();
        }
        repos.sort_by(|a, b| {
            let rank = |key: &str| {
                settings
                    .repo_order
                    .iter()
                    .position(|repo| repo == key)
                    .unwrap_or(usize::MAX)
            };
            rank(&a.key)
                .cmp(&rank(&b.key))
                .then(b.is_default.cmp(&a.is_default))
                .then(b.pushed_at.cmp(&a.pushed_at))
                .then(a.key.cmp(&b.key))
        });
        Ok(RepoListing {
            repos,
            refreshed_at: self.store.kv_get(REFRESHED_AT)?.filter(|_| listed),
            github_error: self.github_error.lock().unwrap().clone().filter(|_| listed),
        })
    }

    /// The cached GitHub repos the settings show: every owner's, or the main organization's only.
    fn cached(&self, settings: &UserSettings) -> Result<Vec<CachedRepo>> {
        let mut repos: HashMap<String, CachedRepo> = self
            .store
            .repos_cache()?
            .into_iter()
            .map(|repo| (repo.full_name.to_lowercase(), repo))
            .collect();
        repos.extend(self.picker.known(settings));
        // One listed before it was renamed.
        for Rename { was, now, .. } in settings.renames.active() {
            if let Some(mut repo) = repos.remove(&was.to_lowercase()) {
                (repo.name, repo.full_name) = (repo_folder(now).to_string(), now.clone());
                repos.entry(now.to_lowercase()).or_insert(repo);
            }
        }
        Ok(repos
            .into_values()
            .filter(|repo| is_main(settings, repo.owner()) || settings.github_sources)
            .collect())
    }

    fn repo_info(&self, repo: CachedRepo, settings: &UserSettings) -> RepoInfo {
        let owner = repo.owner().to_string();
        let main_owned = is_main(settings, &owner);
        let key = if main_owned || owner.is_empty() {
            repo.name.clone()
        } else {
            repo.full_name.clone()
        };
        let former = settings.renames.former(&repo.full_name).into_iter();
        let before = key.strip_suffix(&repo.name).unwrap_or_default();
        let former_names = former.map(|was| format!("{before}{was}")).collect();
        let clone_path = if main_owned || owner.is_empty() {
            self.find_clone(&repo.name)
        } else {
            self.find_owned_clone(&owner, &repo.name)
        };
        RepoInfo {
            is_default: settings.default_repos.contains(&key)
                || settings.default_repos.contains(&repo.full_name),
            key,
            clone_path: clone_path.map(display),
            former_names,
            owner,
            owner_is_org: repo.owner_is_org,
            private: repo.private,
            local: false,
            name: repo.name,
            full_name: repo.full_name,
            default_branch: repo.default_branch,
            description: repo.description,
            pushed_at: repo.pushed_at,
            last_used: None,
        }
    }

    /// Creates `owner/name` on GitHub with a README (a worktree needs a commit to branch from)
    /// and caches it, so that the picker lists it and a workspace clones it on first use.
    /// `account` is the login `gh` is signed in to: another owner is one of its organizations.
    /// A repo the cache or a clone already knows is refused before GitHub is asked; one only GitHub
    /// knows is refused by it, also as a `Conflict`.
    pub async fn create(
        &self,
        params: CreateRepoParams,
        account: Option<&str>,
        env: &ShellEnv,
    ) -> Result<RepoInfo> {
        let settings = self.settings.get();
        if settings.forge == Forge::Gitlab {
            return Err(Error::BadRequest(
                "Chauffeur creates repos on GitHub only: create the project on your GitLab, then pick it"
                    .into(),
            ));
        }
        validate_owner(Forge::Github, &params.owner)?;
        validate_repo_name(&params.name)?;
        let full_name = format!("{}/{}", params.owner, params.name);
        if self
            .cached(&settings)?
            .iter()
            .any(|repo| repo.full_name.eq_ignore_ascii_case(&full_name))
        {
            return Err(Error::Conflict(format!(
                "{full_name} already exists: pick it from the list, or choose another name"
            )));
        }
        if let Some(clone) = self.existing_clone(&full_name) {
            return Err(Error::Conflict(format!(
                "a clone named {} is already at {}: choose another name",
                params.name,
                clone.display()
            )));
        }
        let description = params
            .description
            .map(|d| d.trim().to_string())
            .filter(|d| !d.is_empty());
        create_on_github(&full_name, params.private, description.as_deref(), env).await?;
        let repo = CachedRepo {
            name: params.name,
            owner_is_org: is_main(&settings, &params.owner)
                || account.is_some_and(|login| !login.eq_ignore_ascii_case(&params.owner)),
            full_name,
            private: params.private,
            default_branch: None,
            description,
            pushed_at: Some(crate::store::now()),
        };
        self.store.cache_repo(&repo)?;
        Ok(self.repo_info(repo, &settings))
    }

    /// Names of every repo known from the main organization's cache and the settings.
    pub fn known_names(&self) -> Result<std::collections::HashSet<String>> {
        let settings = self.settings.get();
        let mut names: std::collections::HashSet<String> = self
            .store
            .repos_cache()?
            .into_iter()
            .filter(|repo| is_main(&settings, repo.owner()))
            .map(|repo| settings.current_repo(&repo.name))
            .collect();
        names.extend(settings.repos.keys().cloned());
        Ok(names)
    }

    /// Like [`RepoRegistry::known_names`], listing the organization first when nothing is cached
    /// yet (a fresh install).
    pub async fn known_names_loaded(
        &self,
        env: &ShellEnv,
    ) -> Result<std::collections::HashSet<String>> {
        let settings = self.settings.get();
        let known = self.known_names()?;
        if !known.is_empty() || main_owner(&settings).is_empty() {
            return Ok(known);
        }
        self.list(false, env).await?;
        self.known_names()
    }

    /// An existing local clone of `name`.
    pub fn find_clone(&self, name: &str) -> Option<PathBuf> {
        // Joined into paths below: a name like `../../x` must never get that far.
        validate_repo_name(name).ok()?;
        let settings = self.settings.get();
        let repo = format!("{}/{name}", main_owner(&settings));
        settings
            .renames
            .folders(&repo)
            .into_iter()
            .find_map(|name| {
                let declared = settings.repos.get(name).and_then(|o| o.path.as_deref());
                let declared = declared.map(expand_home).into_iter();
                let mut clones = declared.chain(self.clones_in(&settings, name));
                clones.find(|clone| settings.is_clone_of(clone, name, &repo))
            })
    }

    /// The clones in a folder of that name, in the clone folders and Chauffeur's own.
    fn clones_in(&self, settings: &UserSettings, name: &str) -> Vec<PathBuf> {
        let roots = settings.clone_roots.iter().map(|root| expand_home(root));
        let clones = roots
            .chain([self.paths.repos_dir.clone()])
            .map(|root| root.join(name));
        clones.filter(|clone| clone.join(".git").is_dir()).collect()
    }

    /// An existing local clone of a repo as a request names it (`name` or `owner/name`).
    pub fn existing_clone(&self, reference: &str) -> Option<PathBuf> {
        let settings = self.settings.get();
        let reference = &settings.current_repo(reference);
        let (owner, name) = parse_repo_ref(settings.forge, reference).ok()?;
        match owner.filter(|owner| !is_main(&settings, owner)) {
            Some(owner) => self.find_owned_clone(owner, name),
            None => self.find_clone(name),
        }
    }

    pub(crate) fn section_repo_key<'a>(&self, reference: &'a str) -> &'a str {
        let settings = self.settings.get();
        match parse_repo_ref(settings.forge, reference) {
            Ok((Some(owner), name)) if is_main(&settings, owner) => name,
            _ => reference,
        }
    }

    /// What `resolve` takes for the repo a worktree was made from, by what was recorded with it:
    /// its folder in the workspace and its clone. That is the folder's name when it finds the clone,
    /// else `owner/name`, as the clone's `origin` says or its place among Chauffeur's own
    /// (`~/chauffeur/repos/<owner>/<name>`), once it is gone or when that finds it again (an
    /// `origin` under an SSH alias). `NotFound` when nothing says whose repo it was, or when that
    /// name finds another: a namesake is never taken for it.
    pub(crate) fn reference_of(&self, folder: &str, clone: &Path) -> Result<String> {
        if self
            .existing_clone(folder)
            .is_some_and(|found| same_repo(&found, clone))
        {
            return Ok(folder.to_string());
        }
        let settings = self.settings.get();
        let here = is_repository(clone);
        let by_place = self.name_by_place(settings.forge, clone);
        let recorded = if here {
            origin_url(clone)
                .and_then(|url| forge_repo(&settings, &url))
                .map(|(owner, name)| format!("{owner}/{name}"))
                .or(by_place.filter(|full_name| {
                    self.existing_clone(full_name)
                        .is_some_and(|found| same_repo(&found, clone))
                }))
        } else {
            by_place
        };
        recorded
            .filter(|full_name| {
                self.existing_clone(full_name).is_none_or(|found| {
                    same_repo(&found, clone)
                        || origin_is(&found, forge_host(&settings), full_name)
                })
            })
            .ok_or_else(|| {
                let path = clone.display();
                Error::NotFound(if here {
                    format!("the name {folder} no longer finds the clone at {path}: give its path in the settings")
                } else {
                    format!("the clone of {folder} is no longer at {path}, and its name alone may be another repo's: clone it there again")
                })
            })
    }

    /// The `owner/name` of the repo Chauffeur cloned at `clone`, by the folder it chose for it. None
    /// for one of the main organization: its folder names no owner, and the settings may name
    /// another organization since.
    fn name_by_place(&self, forge: Forge, clone: &Path) -> Option<String> {
        let place = clone.strip_prefix(&self.paths.repos_dir).ok()?.to_str()?;
        matches!(parse_repo_ref(forge, place), Ok((Some(_), _))).then(|| place.to_string())
    }

    pub(crate) fn clone_matches(&self, clone: &Path, reference: &str) -> bool {
        let settings = self.settings.get();
        let Ok((owner, name)) = parse_repo_ref(settings.forge, reference) else {
            return false;
        };
        let owner = owner.unwrap_or_else(|| main_owner(&settings));
        self.existing_clone(reference)
            .is_some_and(|found| same_repo(&found, clone))
            || (!owner.is_empty()
                && origin_is(clone, forge_host(&settings), &format!("{owner}/{name}")))
    }

    /// An existing local clone of `owner/name`, a repo outside the main organization: the one the
    /// settings name (`[repos."<owner>/<name>"] path`), the one Chauffeur made
    /// (`~/chauffeur/repos/<owner>/<name>`), else a clone of that name under the clone roots whose
    /// `origin` is that repo (a folder name alone may be another owner's).
    pub fn find_owned_clone(&self, owner: &str, name: &str) -> Option<PathBuf> {
        self.owned_clone(owner, name).ok().flatten()
    }

    fn owned_clone(&self, owner: &str, name: &str) -> Result<Option<PathBuf>> {
        let settings = self.settings.get();
        validate_owner(settings.forge, owner)?;
        validate_repo_name(name)?;
        let full_name = format!("{owner}/{name}");
        let table = owned_table(&settings, &full_name);
        // None when its origin says nothing of it: there is none, or it goes by another host.
        let is_it = |clone: &Path| {
            let origin = origin_repo(&settings, clone)?;
            Some(
                settings
                    .renames
                    .now(&origin)
                    .eq_ignore_ascii_case(&full_name),
            )
        };
        if let Some(path) = table.and_then(|table| table.path.as_deref()) {
            let path = expand_home(path);
            // The user chose this folder. Another repo there now is not taken for it, nor is
            // another clone used, or made, without a word.
            if is_it(&path) == Some(false) {
                return Err(Error::Conflict(format!(
                    "The origin at {} does not match {full_name}: restore its clone there or change its path in settings.toml",
                    path.display()
                )));
            }
            return Ok(Some(path));
        }
        let folders = settings.renames.folders(&full_name);
        for folder in &folders {
            let own = self.paths.repos_dir.join(owner).join(folder);
            if own.join(".git").is_dir() && settings.is_clone_of(&own, folder, &full_name) {
                return Ok(Some(own));
            }
        }
        let mut clones = folders
            .iter()
            .flat_map(|name| self.clones_in(&settings, name));
        Ok(clones.find(|clone| is_it(clone) == Some(true)))
    }

    /// Resolves a repo (`name`, or `owner/name` outside the main organization) to a local clone,
    /// cloning it if needed. `NotFound` is about this repo (no longer listed, refused by the forge,
    /// its clone's folder without a repository); a forge that did not answer, or not in whole, is
    /// `Unavailable`.
    pub async fn resolve(
        &self,
        reference: &str,
        git: &Git,
        env: &ShellEnv,
    ) -> Result<ResolvedRepo> {
        let mut named = [reference.to_string()];
        self.before_cloning(&mut named, env).await;
        let [reference] = &named;
        let settings = self.settings.get();
        let (owner, name) = parse_repo_ref(settings.forge, reference)?;
        let default_in_main = !main_owner(&settings).is_empty()
            && settings.default_repos.iter().any(|repo| repo == name);
        let mut cache = self.cached(&settings)?;
        let mut in_part = self.store.kv_get(LISTED_IN_PART)?;
        // Without the main organization's own list, another owner's repo of that name is no answer.
        let answers = |repo: &CachedRepo| {
            repo.name == name && (in_part.is_none() || is_main(&settings, repo.owner()))
        };
        if owner.is_none()
            && !cache.iter().any(answers)
            && !settings.repos.contains_key(name)
            && !default_in_main
            && self.find_clone(name).is_none()
        {
            // A name nothing local knows: list GitHub first when the cache is empty (a fresh
            // install, or the one an upgrade emptied) or stale, as the picker would, or when it
            // did not answer in whole the last time.
            let failed = self.github_error.lock().unwrap().is_some();
            self.list(failed || in_part.is_some(), env).await?;
            cache = self.cached(&settings)?;
            in_part = self.store.kv_get(LISTED_IN_PART)?;
        }
        let owner = match owner.filter(|owner| !is_main(&settings, owner)) {
            Some(owner) => Some(owner.to_string()),
            None => {
                let in_main = cache
                    .iter()
                    .any(|repo| repo.name == name && is_main(&settings, repo.owner()));
                if in_main
                    || owner.is_some()
                    || settings.repos.contains_key(name)
                    || default_in_main
                    || self.find_clone(name).is_some()
                {
                    None
                } else {
                    // A short name that neither the main organization, the settings nor a clone
                    // knows: another owner's repo of that name, if only one has it.
                    let others: Vec<&CachedRepo> =
                        cache.iter().filter(|repo| repo.name == name).collect();
                    let named = others
                        .iter()
                        .map(|repo| repo.full_name.as_str())
                        .collect::<Vec<_>>()
                        .join(" or ");
                    // Asked in vain, the last whole list still says who else has one of that name.
                    let failed = self.github_error.lock().unwrap().clone();
                    let unlisted = if others.is_empty() || in_part.is_some() {
                        failed.or(in_part)
                    } else {
                        None
                    };
                    match (others.as_slice(), unlisted) {
                        ([], Some(why)) => {
                            return Err(Error::Unavailable(format!(
                                "could not look for repo {name}: {why}"
                            )));
                        }
                        (_, Some(why)) => {
                            return Err(Error::Unavailable(format!(
                                "could not look for repo {name} everywhere ({why}): name it {named} if you mean that one"
                            )));
                        }
                        ([one], None) => Some(one.owner().to_string()),
                        ([], None) => {
                            return Err(Error::NotFound(format!(
                                "repo {name} is neither in {} nor in the settings",
                                match (main_owner(&settings), settings.forge) {
                                    ("", Forge::Github) => "your GitHub repos",
                                    ("", Forge::Gitlab) => "your GitLab projects",
                                    (main, _) => main,
                                }
                            )));
                        }
                        (_, None) => {
                            return Err(Error::BadRequest(format!(
                                "several owners have a repo named {name}: name it {named}"
                            )));
                        }
                    }
                }
            }
        };
        if let Some(owner) = owner {
            return self.resolve_owned(&owner, name, cache, git, env).await;
        }
        let override_ = settings.repos.get(name);
        let cached = cache
            .into_iter()
            .find(|repo| repo.name == name && is_main(&settings, repo.owner()));
        let full_name = cached
            .as_ref()
            .map(|r| r.full_name.clone())
            .unwrap_or_else(|| format!("{}/{}", main_owner(&settings), name));
        let clone_path = match self.find_clone(name) {
            Some(path) => still_a_clone(name, path)?,
            None => {
                let target = self.paths.repos_dir.join(name);
                self.clone_into(&full_name, &target, env).await?;
                target
            }
        };
        let default_branch = match override_.and_then(|o| o.default_branch.clone()) {
            Some(branch) => branch,
            None => default_branch(git, &clone_path, cached.and_then(|c| c.default_branch)).await,
        };
        Ok(ResolvedRepo {
            name: name.to_string(),
            full_name,
            clone_path,
            default_branch,
        })
    }

    /// Resolves `owner/name`, a repo outside the main organization: listed or not (a URL pasted),
    /// cloned into `~/chauffeur/repos/<owner>/<name>` when no clone of it exists.
    async fn resolve_owned(
        &self,
        owner: &str,
        name: &str,
        cache: Vec<CachedRepo>,
        git: &Git,
        env: &ShellEnv,
    ) -> Result<ResolvedRepo> {
        let asked = format!("{owner}/{name}");
        let cached = cache
            .into_iter()
            .find(|repo| repo.full_name.eq_ignore_ascii_case(&asked));
        // GitHub's own case, when listed: the folder Chauffeur clones into follows it.
        let full_name = cached.as_ref().map_or(asked, |r| r.full_name.clone());
        let (owner, name) = full_name.rsplit_once('/').unwrap_or((owner, name));
        let clone_path = match self.owned_clone(owner, name)? {
            Some(path) => still_a_clone(&full_name, path)?,
            None => {
                let target = self.paths.repos_dir.join(owner).join(name);
                self.clone_into(&full_name, &target, env).await?;
                target
            }
        };
        let settings = self.settings.get();
        let table = owned_table(&settings, &full_name);
        let default_branch = match table.and_then(|table| table.default_branch.clone()) {
            Some(branch) => branch,
            None => default_branch(git, &clone_path, cached.and_then(|c| c.default_branch)).await,
        };
        Ok(ResolvedRepo {
            name: name.to_string(),
            full_name: full_name.clone(),
            clone_path,
            default_branch,
        })
    }

    async fn clone_into(&self, full_name: &str, target: &Path, env: &ShellEnv) -> Result<()> {
        let lock = self.lock_for(target);
        let _guard = lock.lock().await;
        if !target.join(".git").is_dir() {
            // Nothing can be cloned over the files of a clone that lost its repository, and they
            // are the user's to delete.
            if std::fs::read_dir(target).is_ok_and(|mut files| files.next().is_some()) {
                return Err(Error::NotFound(format!(
                    "{} holds files but no repository: Chauffeur clones {full_name} there again once that folder is deleted",
                    target.display()
                )));
            }
            let settings = self.settings.get();
            match settings.forge {
                Forge::Github => clone_repo(full_name, target, env).await?,
                Forge::Gitlab => {
                    gitlab::clone_repo(&settings.gitlab_host, full_name, target, env).await?
                }
            }
        } else if !(self.settings.get()).is_clone_of(target, repo_folder(full_name), full_name) {
            return Err(Error::Conflict(format!(
                "{} is the clone of {}: clone {full_name} yourself in one of your clone folders",
                target.display(),
                origin_url(target).unwrap_or_default()
            )));
        }
        Ok(())
    }
}

/// A clone's default branch, when the settings name none: its fork's parent's (the remote its base
/// is read from), else the one GitHub listed (`listed`, the clone's own repo's), else the clone's.
async fn default_branch(git: &Git, clone: &Path, listed: Option<String>) -> String {
    if let Some(branch) = git.parent_default_branch(clone).await {
        return branch;
    }
    match listed {
        Some(branch) => branch,
        None => git.default_branch(clone).await,
    }
}

/// `owner` is the main organization, or the main group on GitLab (both ignore case).
fn is_main(settings: &UserSettings, owner: &str) -> bool {
    let main = main_owner(settings);
    !main.is_empty() && owner.eq_ignore_ascii_case(main)
}

/// The owner whose repos are named short: GitHub's main organization, or GitLab's main group
/// (docs/adr/gitlab-as-the-forge.md).
fn main_owner(settings: &UserSettings) -> &str {
    match settings.forge {
        Forge::Github => &settings.github_org,
        Forge::Gitlab => &settings.gitlab_group,
    }
}

/// What the settings say of another owner's repo (`[repos."<owner>/<name>"]`), under the name it has
/// or had.
fn owned_table<'a>(settings: &'a UserSettings, full_name: &str) -> Option<&'a RepoOverride> {
    let is_it = |repo: &str| {
        let now = settings.renames.now(repo);
        now.eq_ignore_ascii_case(full_name)
    };
    let mut tables = settings.repos.iter();
    tables.find(|(repo, _)| is_it(repo)).map(|(_, table)| table)
}

/// The host a clone's `origin` names: github.com, or the GitLab's.
fn forge_host(settings: &UserSettings) -> &str {
    match settings.forge {
        Forge::Github => "github.com",
        Forge::Gitlab => &settings.gitlab_host,
    }
}

/// A repo as a request names it: `name`, or `owner/name`; on GitLab the owner is a group's path,
/// which may hold subgroups (`team/sub/name`).
pub fn parse_repo_ref(forge: Forge, reference: &str) -> Result<(Option<&str>, &str)> {
    let split = match forge {
        Forge::Github => reference.split_once('/'),
        Forge::Gitlab => reference.rsplit_once('/'),
    };
    match split {
        Some((owner, name)) => {
            validate_owner(forge, owner)?;
            validate_repo_name(name)?;
            Ok((Some(owner), name))
        }
        None => {
            validate_repo_name(reference)?;
            Ok((None, reference))
        }
    }
}

/// The folder a repo (`name` or `owner/name`) gets inside a workspace: its short name.
pub fn repo_folder(reference: &str) -> &str {
    reference
        .rsplit_once('/')
        .map_or(reference, |(_, name)| name)
}

/// Refuses an owner that is not a GitHub login (letters, digits and inner hyphens), or on GitLab
/// a group's path ([`is_gitlab_namespace`]): it is joined into the folder a repo is cloned into.
fn validate_owner(forge: Forge, owner: &str) -> Result<()> {
    match forge {
        Forge::Github => {
            let valid = !owner.is_empty()
                && !owner.starts_with('-')
                && owner.chars().all(|c| c.is_ascii_alphanumeric() || c == '-');
            if valid {
                Ok(())
            } else {
                Err(Error::BadRequest(format!(
                    "{owner:?} is not a GitHub account or organization"
                )))
            }
        }
        Forge::Gitlab if is_gitlab_namespace(owner) => Ok(()),
        Forge::Gitlab => Err(Error::BadRequest(format!(
            "{owner:?} is not a GitLab group or user"
        ))),
    }
}

/// A GitLab namespace path (`team`, `team/sub`): segments of letters, digits, `_`, `-` and `.`,
/// none empty nor starting with `.` or `-`, so every one is a plain folder name.
pub fn is_gitlab_namespace(path: &str) -> bool {
    !path.is_empty()
        && path.split('/').all(|segment| {
            !segment.is_empty()
                && !segment.starts_with(['.', '-'])
                && segment
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.'))
        })
}

/// Whether a repository is in `dir`, by what git keeps in one: git itself is not asked, whose own
/// failure would read as a repository gone.
fn is_repository(dir: &Path) -> bool {
    let git = dir.join(".git");
    match std::fs::read_to_string(&git) {
        // A linked worktree's or a submodule's is a file naming the folder it is kept in.
        Ok(link) => link
            .trim()
            .strip_prefix("gitdir: ")
            .is_some_and(|kept| dir.join(kept).join("HEAD").exists()),
        // A bare one is its own folder.
        Err(_) => [git.as_path(), dir]
            .iter()
            .any(|kept| kept.join("HEAD").exists() && kept.join("objects").is_dir()),
    }
}

/// `clone`, where the settings declare it or a folder is named so, unless no repository is there.
fn still_a_clone(repo: &str, clone: PathBuf) -> Result<PathBuf> {
    if is_repository(&clone) {
        return Ok(clone);
    }
    Err(Error::NotFound(format!(
        "the clone of {repo} is no longer at {}: clone it there again, or change its path in the settings",
        clone.display()
    )))
}

/// The clone's `origin` remote is the repo `full_name` on `host` (`https://github.com/o/n.git`,
/// `git@github.com:o/n`, `ssh://git@gitlab.example.com:2222/team/sub/n.git`, any case).
fn origin_is(clone: &Path, host: &str, full_name: &str) -> bool {
    origin_url(clone).is_some_and(|url| {
        remote_path(&url, host).is_some_and(|path| path.eq_ignore_ascii_case(full_name))
    })
}

/// The `origin` URL a clone's `.git/config` names, as written there.
fn origin_url(clone: &Path) -> Option<String> {
    let config = std::fs::read_to_string(clone.join(".git").join("config")).ok()?;
    let mut in_origin = false;
    for line in config.lines().map(str::trim) {
        if line.starts_with('[') {
            in_origin = line.replace(' ', "") == "[remote\"origin\"]";
            continue;
        }
        if !in_origin {
            continue;
        }
        let Some(url) = line
            .strip_prefix("url")
            .and_then(|rest| rest.trim_start().strip_prefix('='))
        else {
            continue;
        };
        let url = url.trim();
        return (!url.is_empty()).then(|| url.to_string());
    }
    None
}

/// Two clones of one repo: the same folder, or the same `origin`.
fn same_repo(a: &Path, b: &Path) -> bool {
    crate::conductor::same_folder(a, b) || same_origin(a, b)
}

/// Two clones whose `origin` is the same URL (any case, `.git` and a final `/` aside): the same
/// repo, even reached through an SSH alias (`git@github-work:o/n`) or outside the main organization.
fn same_origin(a: &Path, b: &Path) -> bool {
    let normal = |url: String| {
        let url = url.trim_end_matches('/');
        url.strip_suffix(".git").unwrap_or(url).to_ascii_lowercase()
    };
    match (origin_url(a), origin_url(b)) {
        (Some(a), Some(b)) => normal(a) == normal(b),
        _ => false,
    }
}

/// The path a remote URL names on `host` (`o/n`, `team/sub/n`), without `.git`: as
/// `scheme://[user@]host[:port]/path` or `[user@]host:path`. The host is compared whole, in any
/// case and without a port on either side (a GitLab served on `host:8443` is reached over SSH at
/// `host`). None for another host.
fn remote_path<'a>(url: &'a str, host: &str) -> Option<&'a str> {
    let url = url.trim().trim_end_matches('/');
    let url = url.strip_suffix(".git").unwrap_or(url);
    let (authority, path) = match url.split_once("://") {
        Some((_, rest)) => rest.split_once('/')?,
        None => url.split_once(':')?,
    };
    let without_port = |h: &'a str| h.split_once(':').map_or(h, |(name, _)| name);
    let named = without_port(authority.rsplit_once('@').map_or(authority, |(_, h)| h));
    let wanted = host.split_once(':').map_or(host, |(name, _)| name);
    (!wanted.is_empty() && named.eq_ignore_ascii_case(wanted)).then(|| path.trim_start_matches('/'))
}

/// The repo a remote URL names on the installation's forge, as (owner, name): `o/n` on GitHub;
/// on a GitLab, the project's namespace, subgroups included, and its name. None for a remote
/// elsewhere.
pub(crate) fn forge_repo(settings: &UserSettings, url: &str) -> Option<(String, String)> {
    remote_repo(url, forge_host(settings), settings.forge)
}

/// The repo a clone's `origin` is on the user's forge, `owner/name`.
pub(crate) fn origin_repo(settings: &UserSettings, clone: &Path) -> Option<String> {
    let (owner, name) = forge_repo(settings, &origin_url(clone)?)?;
    Some(format!("{owner}/{name}"))
}

/// The repo a remote URL names on `host`, read as `forge` names repos.
pub(crate) fn remote_repo(url: &str, host: &str, forge: Forge) -> Option<(String, String)> {
    let path = remote_path(url, host)?;
    let (owner, name) = match forge {
        Forge::Github => path
            .split_once('/')
            .filter(|(_, name)| !name.contains('/'))?,
        Forge::Gitlab => path
            .rsplit_once('/')
            .filter(|(owner, _)| is_gitlab_namespace(owner))?,
    };
    (!owner.is_empty() && !name.is_empty()).then(|| (owner.to_string(), name.to_string()))
}

/// What a remote on the installation's forge is called, for a clone without one.
pub(crate) fn forge_remote(settings: &UserSettings) -> String {
    match settings.forge {
        Forge::Github => "GitHub remote".to_string(),
        Forge::Gitlab => format!("GitLab remote ({})", settings.gitlab_host),
    }
}

/// The name the repo picker gives `owner/name`: short in the main organization or group, the
/// whole path otherwise.
pub(crate) fn repo_reference(settings: &UserSettings, owner: &str, name: &str) -> String {
    let full_name = format!("{owner}/{name}");
    let name = repo_folder(settings.renames.now(&full_name));
    if is_main(settings, owner) {
        name.to_string()
    } else {
        format!("{owner}/{name}")
    }
}

/// Refuses a repo name that is not a single plain folder name (GitHub's charset, no leading dot):
/// names are joined under the workspace folder and the clone roots.
pub fn validate_repo_name(name: &str) -> Result<()> {
    let bad = |why: &str| Error::BadRequest(format!("repo name {name:?} is not valid: {why}"));
    if name.is_empty() {
        return Err(bad("it is empty"));
    }
    let mut components = Path::new(name).components();
    let single = matches!(
        (components.next(), components.next()),
        (Some(std::path::Component::Normal(_)), None)
    );
    if !single || name.contains('/') {
        return Err(bad("it must be one folder name"));
    }
    if name.starts_with('.') {
        return Err(bad("it starts with ."));
    }
    if let Some(c) = name
        .chars()
        .find(|c| !(c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-')))
    {
        return Err(bad(&format!(
            "it contains {c:?} (letters, digits, ., _ and - only)"
        )));
    }
    Ok(())
}

fn display(path: PathBuf) -> String {
    path.to_string_lossy().into_owned()
}

/// The repos to pick from: the main organization's (`gh repo list`, which also reaches an
/// organization the account is not a member of) and, with `sources`, every repo the account
/// reaches (`user/repos`: its own, its organizations', the ones it collaborates on). Archived ones
/// are left out. Fails only when nothing could be listed; with one list missing, says why.
async fn fetch_repos(
    main: &str,
    sources: bool,
    env: &ShellEnv,
) -> anyhow::Result<(Vec<CachedRepo>, Option<String>)> {
    let (main_listed, sources_listed) = tokio::join!(
        async {
            if main.is_empty() {
                None
            } else {
                Some(fetch_owner_repos(main, env).await)
            }
        },
        async {
            if sources {
                Some(fetch_account_repos(env).await)
            } else {
                None
            }
        },
    );
    let mut by_name: HashMap<String, CachedRepo> = HashMap::new();
    let mut errors = Vec::new();
    // The account's listing last: it knows whether an owner is an organization.
    for listed in [main_listed, sources_listed].into_iter().flatten() {
        match listed {
            Ok(repos) => {
                for repo in repos {
                    by_name.insert(repo.full_name.to_lowercase(), repo);
                }
            }
            Err(error) => errors.push(error),
        }
    }
    // The main organization's failure first: it is the one that says which repos are missing.
    let mut missed = None;
    if let Some(error) = errors.into_iter().next() {
        if by_name.is_empty() {
            return Err(error);
        }
        tracing::warn!(%error, "some GitHub repos could not be listed");
        missed = Some(format!("{error:#}"));
    }
    Ok((by_name.into_values().collect(), missed))
}

async fn gh_output(args: &[&str], env: &ShellEnv) -> anyhow::Result<Vec<u8>> {
    let output = gh_ran(args, env).await?;
    succeeded(args, &output)?;
    Ok(output.stdout)
}

async fn gh_ran(args: &[&str], env: &ShellEnv) -> anyhow::Result<std::process::Output> {
    // It lists by pages, and an account may reach thousands of repos.
    const LIMIT: std::time::Duration = std::time::Duration::from_secs(600);
    let mut gh = Command::new("gh");
    let gh = gh.args(args).env_clear().envs(env.vars());
    crate::github::cli_output_within(gh, LIMIT)
        .await
        .with_context(|| format!("running gh {}", args[..2].join(" ")))
}

fn succeeded(args: &[&str], output: &std::process::Output) -> anyhow::Result<()> {
    anyhow::ensure!(
        output.status.success(),
        "gh {} failed: {}",
        args[..2].join(" "),
        String::from_utf8_lossy(&output.stderr).trim()
    );
    Ok(())
}

async fn fetch_owner_repos(owner: &str, env: &ShellEnv) -> anyhow::Result<Vec<CachedRepo>> {
    let stdout = gh_output(
        &[
            "repo",
            "list",
            owner,
            "--limit",
            "300",
            "--no-archived",
            "--json",
            "name,nameWithOwner,defaultBranchRef,description,pushedAt,isPrivate,isInOrganization",
        ],
        env,
    )
    .await?;
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct GhRepo {
        name: String,
        name_with_owner: String,
        default_branch_ref: Option<GhRef>,
        description: Option<String>,
        pushed_at: Option<String>,
        #[serde(default)]
        is_private: bool,
        #[serde(default)]
        is_in_organization: bool,
    }
    #[derive(serde::Deserialize)]
    struct GhRef {
        name: String,
    }
    let repos: Vec<GhRepo> = serde_json::from_slice(&stdout)?;
    Ok(repos
        .into_iter()
        .map(|repo| CachedRepo {
            name: repo.name,
            full_name: repo.name_with_owner,
            owner_is_org: repo.is_in_organization,
            private: repo.is_private,
            default_branch: repo.default_branch_ref.map(|r| r.name),
            description: repo.description.filter(|d| !d.is_empty()),
            pushed_at: repo.pushed_at,
        })
        .collect())
}

/// Every repo the account reaches, one JSON object per line (`gh api --paginate --jq`).
async fn fetch_account_repos(env: &ShellEnv) -> anyhow::Result<Vec<CachedRepo>> {
    let stdout = gh_output(
        &[
            "api",
            "--paginate",
            "user/repos?per_page=100&sort=pushed&affiliation=owner,collaborator,organization_member",
            "--jq",
            ".[] | select(.archived | not) | {name, full_name, private, owner_type: .owner.type, default_branch, description, pushed_at}",
        ],
        env,
    )
    .await?;
    #[derive(serde::Deserialize)]
    struct GhRepo {
        name: String,
        full_name: String,
        #[serde(default)]
        private: bool,
        owner_type: Option<String>,
        default_branch: Option<String>,
        description: Option<String>,
        pushed_at: Option<String>,
    }
    serde_json::Deserializer::from_slice(&stdout)
        .into_iter::<GhRepo>()
        .map(|repo| {
            let repo = repo?;
            Ok(CachedRepo {
                name: repo.name,
                full_name: repo.full_name,
                owner_is_org: repo.owner_type.as_deref() == Some("Organization"),
                private: repo.private,
                default_branch: repo.default_branch,
                description: repo.description.filter(|d| !d.is_empty()),
                pushed_at: repo.pushed_at,
            })
        })
        .collect()
}

async fn create_on_github(
    full_name: &str,
    private: bool,
    description: Option<&str>,
    env: &ShellEnv,
) -> Result<()> {
    let mut command = Command::new("gh");
    command
        .args(["repo", "create", full_name, "--add-readme"])
        .arg(if private { "--private" } else { "--public" });
    if let Some(description) = description {
        command.args(["--description", description]);
    }
    let output = command
        .env_clear()
        .envs(env.vars())
        .env("GH_PROMPT_DISABLED", "1")
        .kill_on_drop(true)
        .output()
        .await
        .map_err(|error| match error.kind() {
            std::io::ErrorKind::NotFound => Error::Unavailable(format!(
                "could not create {full_name}: {}",
                crate::github::NOT_CONNECTED
            )),
            _ => anyhow::Error::from(error)
                .context("running gh repo create")
                .into(),
        })?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        let message = format!("could not create {full_name} on GitHub: {}", stderr.trim());
        // A name taken on GitHub (a repo the cache does not list yet) is the client's to change,
        // like one the cache knows; anything else is GitHub's or gh's.
        return Err(if stderr.contains("already exists") {
            Error::Conflict(message)
        } else {
            Error::Unavailable(message)
        });
    }
    Ok(())
}

async fn clone_repo(full_name: &str, target: &Path, env: &ShellEnv) -> Result<()> {
    if let Some(parent) = target.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let output = Command::new("gh")
        .args(["repo", "clone", full_name])
        .arg(target)
        .env_clear()
        .envs(env.vars())
        .env("GIT_TERMINAL_PROMPT", "0")
        .output()
        .await
        .map_err(|error| match error.kind() {
            std::io::ErrorKind::NotFound => Error::Unavailable(format!(
                "could not clone {full_name}: {}",
                crate::github::NOT_CONNECTED
            )),
            _ => anyhow::Error::from(error)
                .context("running gh repo clone")
                .into(),
        })?;
    if !output.status.success() {
        return Err(clone_failed(
            full_name,
            &output.stderr,
            "Could not resolve to a Repository",
        ));
    }
    Ok(())
}

/// Why a clone failed: `NotFound` when the forge answered `gone`, that it has no such repo for
/// this account; anything else may pass (the network, a login that expired).
fn clone_failed(full_name: &str, stderr: &[u8], gone: &str) -> Error {
    let stderr = String::from_utf8_lossy(stderr);
    let message = format!("could not clone {full_name}: {}", stderr.trim());
    if stderr.contains(gone) {
        Error::NotFound(message)
    } else {
        Error::Unavailable(message)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cached(full_name: &str) -> CachedRepo {
        CachedRepo {
            name: full_name.split_once('/').unwrap().1.into(),
            full_name: full_name.into(),
            owner_is_org: full_name.starts_with("example/"),
            default_branch: Some("main".into()),
            ..Default::default()
        }
    }

    /// A registry over `repos`, listed just now: nothing asks GitHub.
    fn registry(dir: &Path, repos: &[CachedRepo]) -> (RepoRegistry, Arc<LiveSettings>) {
        let paths = Paths::new(dir.join("home"), dir.join("workspaces"), dir.join("repos"));
        let settings = Arc::new(LiveSettings::load(&paths).unwrap());
        let store = Store::open_in_memory().unwrap();
        store.replace_repos_cache(repos).unwrap();
        store.kv_set(REFRESHED_AT, &crate::store::now()).unwrap();
        let registry = RepoRegistry::new(Weak::new(), paths, settings.clone(), store);
        (registry, settings)
    }

    fn git_repo(path: &Path, origin: &str) {
        std::fs::create_dir_all(path.join(".git/objects")).unwrap();
        std::fs::write(path.join(".git/HEAD"), "ref: refs/heads/main\n").unwrap();
        std::fs::write(
            path.join(".git/config"),
            format!("[core]\n\tbare = false\n[remote \"origin\"]\n\turl = {origin}\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n"),
        )
        .unwrap();
    }

    #[tokio::test]
    async fn the_main_organization_names_its_repos_short_and_the_others_by_owner() {
        let dir = tempfile::tempdir().unwrap();
        let (registry, settings) = registry(
            dir.path(),
            &[
                cached("example/my-app"),
                cached("example/blog"),
                cached("someone/blog"),
                cached("someone/dotfiles"),
            ],
        );
        let keys = |repos: Vec<RepoInfo>| {
            let mut keys: Vec<String> = repos.into_iter().map(|r| r.key).collect();
            keys.sort();
            keys
        };
        let env = ShellEnv::new();
        // No main organization: every repo by its owner.
        assert_eq!(
            keys(registry.list(false, &env).await.unwrap()),
            [
                "example/blog",
                "example/my-app",
                "someone/blog",
                "someone/dotfiles"
            ]
        );
        assert!(registry.known_names().unwrap().is_empty());
        settings
            .update(|doc| doc["github_org"] = toml_edit::value("EXAMPLE"))
            .unwrap();
        let listed = registry.list(false, &env).await.unwrap();
        let blog = listed.iter().find(|r| r.key == "someone/blog").unwrap();
        assert_eq!(
            (blog.name.as_str(), blog.owner.as_str()),
            ("blog", "someone")
        );
        assert!(!blog.owner_is_org);
        assert_eq!(
            keys(listed),
            ["blog", "my-app", "someone/blog", "someone/dotfiles"]
        );
        assert!(registry.known_names().unwrap().contains("my-app"));
        assert!(!registry.known_names().unwrap().contains("dotfiles"));
        // Only the main organization's.
        settings
            .update(|doc| doc["github_sources"] = toml_edit::value(false))
            .unwrap();
        assert_eq!(
            keys(registry.list(false, &env).await.unwrap()),
            ["blog", "my-app"]
        );
        settings
            .update(|doc| doc["github_org"] = toml_edit::value("another-team"))
            .unwrap();
        assert!(registry.known_names().unwrap().is_empty());
    }

    #[tokio::test]
    async fn a_repo_resolves_to_the_clone_of_its_owner() {
        let dir = tempfile::tempdir().unwrap();
        let (registry, settings) = registry(
            dir.path(),
            &[
                cached("example/blog"),
                cached("someone/blog"),
                cached("someone/dotfiles"),
                cached("other/dotfiles"),
                cached("someone/notes"),
                cached("someone/tool"),
            ],
        );
        let code = dir.path().join("code");
        git_repo(&code.join("blog"), "git@github.com:example/blog.git");
        git_repo(&code.join("notes"), "https://github.com/Someone/Notes");
        git_repo(
            &dir.path().join("repos/someone/blog"),
            "https://github.com/someone/blog.git",
        );
        git_repo(
            &dir.path().join("repos/someone/tool"),
            "https://github.com/someone/tool.git",
        );
        settings
            .update(|doc| {
                doc["github_org"] = toml_edit::value("example");
                doc["clone_roots"] = toml_edit::value(toml_edit::Array::from_iter([code
                    .to_string_lossy()
                    .as_ref()]));
            })
            .unwrap();
        let git = Git::new(ShellEnv::new());
        let env = ShellEnv::new();
        let resolve = |reference: &'static str| {
            let (git, env, registry) = (&git, &env, &registry);
            async move { registry.resolve(reference, git, env).await }
        };
        // The main organization's by its name; another owner's by `owner/name`, never by a
        // folder of that name that is someone else's.
        assert_eq!(resolve("blog").await.unwrap().clone_path, code.join("blog"));
        let theirs = resolve("someone/blog").await.unwrap();
        assert_eq!(theirs.clone_path, dir.path().join("repos/someone/blog"));
        assert_eq!(
            (theirs.name.as_str(), theirs.full_name.as_str()),
            ("blog", "someone/blog")
        );
        assert_eq!(
            resolve("Example/blog").await.unwrap().clone_path,
            code.join("blog")
        );
        // A clone under the clone roots is reused when its origin is that repo.
        assert_eq!(
            resolve("someone/notes").await.unwrap().clone_path,
            code.join("notes")
        );
        // A short name outside the main organization: the one owner that has it, else refused.
        let tool = resolve("tool").await.unwrap();
        assert_eq!(
            (tool.full_name.as_str(), tool.clone_path.clone()),
            ("someone/tool", dir.path().join("repos/someone/tool"))
        );
        let error = resolve("dotfiles").await.unwrap_err();
        assert!(
            error
                .to_string()
                .contains("other/dotfiles or someone/dotfiles")
                || error
                    .to_string()
                    .contains("someone/dotfiles or other/dotfiles"),
            "{error}"
        );
        assert!(matches!(resolve("../x").await, Err(Error::BadRequest(_))));
        assert!(matches!(resolve("-x/y").await, Err(Error::BadRequest(_))));

        // The listing says where each is cloned, and that a clone no owner lists is local.
        git_repo(&code.join("scratch"), "https://gitlab.com/me/scratch.git");
        let listed = registry.list(false, &env).await.unwrap();
        let find = |key: &str| {
            listed
                .iter()
                .find(|r| r.key == key)
                .unwrap_or_else(|| panic!("{key}"))
        };
        assert_eq!(
            find("someone/blog").clone_path.as_deref(),
            Some(
                dir.path()
                    .join("repos/someone/blog")
                    .to_string_lossy()
                    .as_ref()
            )
        );
        assert_eq!(find("someone/dotfiles").clone_path, None);
        assert!(find("scratch").local);
        assert!(!find("blog").local);
        assert_eq!(listed.iter().filter(|r| r.name == "notes").count(), 1);
    }

    #[tokio::test]
    async fn on_gitlab_the_main_group_names_its_projects_short_and_clones_are_found_by_origin() {
        let dir = tempfile::tempdir().unwrap();
        let project = |full_name: &str| CachedRepo {
            name: full_name.rsplit_once('/').unwrap().1.into(),
            full_name: full_name.into(),
            owner_is_org: true,
            default_branch: Some("main".into()),
            ..Default::default()
        };
        let (registry, settings) = registry(dir.path(), &[]);
        let code = dir.path().join("code");
        settings
            .update(|doc| {
                doc["forge"] = toml_edit::value("gitlab");
                doc["gitlab_host"] = toml_edit::value("gitlab.example.com");
                doc["gitlab_group"] = toml_edit::value("Team");
                doc["github_sources"] = toml_edit::value(true);
                let mut roots = toml_edit::Array::new();
                roots.push(code.to_string_lossy().as_ref());
                doc["clone_roots"] = toml_edit::value(roots);
            })
            .unwrap();
        // What GitLab listed, as `fetch_repos` caches it.
        registry
            .store
            .replace_repos_cache(&[
                project("team/web"),
                project("team/shop/api"),
                project("other/tool"),
            ])
            .unwrap();
        registry
            .store
            .kv_set(REFRESHED_AT, &crate::store::now())
            .unwrap();
        registry
            .store
            .kv_set(LISTED_FOR, "gitlab|gitlab.example.com|team|true")
            .unwrap();
        git_repo(&code.join("web"), "https://gitlab.example.com/team/web.git");
        git_repo(
            &code.join("api"),
            "git@gitlab.example.com:team/shop/api.git",
        );
        git_repo(
            &code.join("tool"),
            "ssh://git@gitlab.example.com:2222/other/tool.git",
        );
        let listed = registry.list(false, &ShellEnv::new()).await.unwrap();
        let find = |key: &str| listed.iter().find(|r| r.key == key).unwrap();
        assert_eq!(find("web").clone_path, Some(display(code.join("web"))));
        assert_eq!(
            (
                find("team/shop/api").owner.as_str(),
                find("team/shop/api").clone_path.clone()
            ),
            ("team/shop", Some(display(code.join("api"))))
        );
        assert_eq!(
            find("other/tool").clone_path,
            Some(display(code.join("tool")))
        );
        assert_eq!(
            registry.existing_clone("team/shop/api"),
            Some(code.join("api"))
        );
        // Chauffeur's own clone of it, gone, is known by its place.
        let gone = dir.path().join("repos/team/shop/api");
        let named = registry.reference_of("api", &gone).unwrap();
        assert_eq!(named, "team/shop/api");
        // Back on GitHub (nothing listed there, so nothing asked of `gh`), what the GitLab listed
        // is no longer offered.
        settings
            .update(|doc| {
                doc["forge"] = toml_edit::value("github");
                doc["github_sources"] = toml_edit::value(false);
            })
            .unwrap();
        registry.list(false, &ShellEnv::new()).await.unwrap();
        assert!(registry.store.repos_cache().unwrap().is_empty());
    }

    #[test]
    fn a_gitlab_reference_may_name_subgroups_a_github_one_may_not() {
        assert_eq!(
            parse_repo_ref(Forge::Gitlab, "team/shop/api").unwrap(),
            (Some("team/shop"), "api")
        );
        assert_eq!(parse_repo_ref(Forge::Gitlab, "web").unwrap(), (None, "web"));
        for bad in [
            "team/../api",
            "team//api",
            ".team/api",
            "team/-x/api",
            "team/sh op/api",
        ] {
            assert!(parse_repo_ref(Forge::Gitlab, bad).is_err(), "{bad}");
        }
        assert!(parse_repo_ref(Forge::Github, "team/shop/api").is_err());
        assert!(parse_repo_ref(Forge::Github, "my.org/api").is_err());
    }

    #[test]
    fn origins_match_gitlab_projects_and_github_keeps_its_reading() {
        let dir = tempfile::tempdir().unwrap();
        let host = "gitlab.example.com";
        for (url, full_name, matches) in [
            (
                "https://gitlab.example.com/team/shop/api.git",
                "team/shop/api",
                true,
            ),
            (
                "git@gitlab.example.com:Team/Shop/API.git",
                "team/shop/api",
                true,
            ),
            (
                "ssh://git@gitlab.example.com:2222/team/shop/api.git",
                "team/shop/api",
                true,
            ),
            (
                "https://gitlab.example.com/team/api.git",
                "team/shop/api",
                false,
            ),
            ("https://github.com/team/shop.git", "team/shop", false),
        ] {
            let clone = dir.path().join(format!("g{}", url.len()));
            git_repo(&clone, url);
            assert_eq!(origin_is(&clone, host, full_name), matches, "{url}");
        }
        // A GitHub owner of digits is an owner, not a port.
        let clone = dir.path().join("digits");
        git_repo(&clone, "git@github.com:1234/repo.git");
        assert!(origin_is(&clone, "github.com", "1234/repo"));
        assert!(!origin_is(&clone, "", "1234/repo"));
    }

    #[test]
    fn origins_match_github_repos_in_any_form() {
        let dir = tempfile::tempdir().unwrap();
        for (url, full_name, matches) in [
            ("https://github.com/owner/repo.git", "owner/repo", true),
            ("git@github.com:Owner/Repo", "owner/repo", true),
            ("ssh://git@github.com/owner/repo/", "owner/repo", true),
            ("https://github.com/owner/repo-2.git", "owner/repo", false),
            ("https://gitlab.com/owner/repo.git", "owner/repo", false),
        ] {
            let clone = dir.path().join(format!("c{}", url.len()));
            git_repo(&clone, url);
            assert_eq!(origin_is(&clone, "github.com", full_name), matches, "{url}");
        }
        assert_eq!(repo_folder("owner/repo"), "repo");
        assert_eq!(repo_folder("repo"), "repo");
        assert!(parse_repo_ref(Forge::Github, "owner/repo/x").is_err());
        assert_eq!(
            parse_repo_ref(Forge::Github, "o-1/r.x").unwrap(),
            (Some("o-1"), "r.x")
        );
    }

    #[test]
    fn a_remote_names_its_repo_on_the_installation_s_forge_only() {
        let github = UserSettings {
            github_org: "acme".into(),
            ..UserSettings::default()
        };
        let gitlab = UserSettings {
            forge: Forge::Gitlab,
            gitlab_host: "gitlab.example.com".into(),
            gitlab_group: "team".into(),
            ..UserSettings::default()
        };
        let named = |owner: &str, name: &str| Some((owner.to_string(), name.to_string()));
        for url in [
            "git@github.com:acme/web.git",
            "https://github.com/acme/web",
            "https://github.com/acme/web.git/",
            "ssh://git@github.com/acme/web.git",
        ] {
            assert_eq!(forge_repo(&github, url), named("acme", "web"), "{url}");
            assert_eq!(forge_repo(&gitlab, url), None, "{url}");
            // A PR's GitHub repo is read whatever the forge.
            assert_eq!(
                crate::github::github_repo(url),
                named("acme", "web"),
                "{url}"
            );
        }
        for (url, owner, name) in [
            ("https://gitlab.example.com/team/web.git", "team", "web"),
            (
                "git@gitlab.example.com:team/shop/api.git",
                "team/shop",
                "api",
            ),
            (
                "ssh://git@gitlab.example.com:2222/team/sub/api.git",
                "team/sub",
                "api",
            ),
            ("https://gitlab.example.com/other/tool/", "other", "tool"),
        ] {
            assert_eq!(forge_repo(&gitlab, url), named(owner, name), "{url}");
            assert_eq!(forge_repo(&github, url), None, "{url}");
        }
        // The host whole, in any case, a port on either side left out.
        let on_a_port = UserSettings {
            gitlab_host: "gitlab.example.com:8443".into(),
            ..gitlab.clone()
        };
        for url in [
            "git@GitLab.Example.com:team/web.git",
            "ssh://git@gitlab.example.com:2222/team/web.git",
            "https://oauth2:token@gitlab.example.com:8443/team/web",
        ] {
            assert_eq!(forge_repo(&gitlab, url), named("team", "web"), "{url}");
            assert_eq!(forge_repo(&on_a_port, url), named("team", "web"), "{url}");
        }
        for nothing in [
            "https://github.com/acme",
            "https://github.com/acme/web/extra",
            "https://gitlab.example.com/web.git",
            "https://gitlab.com/team/web.git",
            "https://gitlab.example.com/team/.hidden/web.git",
            "https://staging-gitlab.example.com/team/web.git",
            "https://gitlab.example.community/team/web.git",
            "https://other.org/gitlab.example.com/team/web",
            "https://other.org/github.com/acme/web",
            "/code/web",
        ] {
            assert_eq!(forge_repo(&github, nothing), None, "{nothing}");
            assert_eq!(forge_repo(&gitlab, nothing), None, "{nothing}");
        }
        // Named as the picker names it: short in the main organization or group only.
        assert_eq!(repo_reference(&github, "Acme", "web"), "web");
        assert_eq!(repo_reference(&github, "other", "web"), "other/web");
        assert_eq!(repo_reference(&gitlab, "team", "web"), "web");
        assert_eq!(repo_reference(&gitlab, "team/shop", "api"), "team/shop/api");
        assert_eq!(forge_remote(&github), "GitHub remote");
        assert_eq!(forge_remote(&gitlab), "GitLab remote (gitlab.example.com)");
    }

    /// A section names `epoia`; the workspace's clone is that repo though its origin is neither
    /// on github.com nor in the main organization, or though its path goes through a link.
    #[cfg(unix)]
    #[test]
    fn a_clone_matches_its_repo_by_origin_or_through_a_link() {
        let dir = tempfile::tempdir().unwrap();
        let (registry, _) = registry(dir.path(), &[]);
        let alias = "git@github-perso:someone/epoia.git";
        git_repo(&dir.path().join("repos/epoia"), alias);
        // Another clone of the same repo, by the same SSH alias.
        let other = dir.path().join("code/epoia");
        git_repo(&other, alias);
        assert!(registry.clone_matches(&other, "epoia"));
        // A clone of that name whose origin is another repo.
        let fork = dir.path().join("forks/epoia");
        git_repo(&fork, "git@github-perso:someone-else/epoia.git");
        assert!(!registry.clone_matches(&fork, "epoia"));
        // A clone without origin matches only itself, reached through a symbolic link too.
        git_repo(&dir.path().join("repos/notes"), "");
        git_repo(&dir.path().join("code/notes"), "");
        assert!(!registry.clone_matches(&dir.path().join("code/notes"), "notes"));
        std::os::unix::fs::symlink(dir.path().join("repos"), dir.path().join("link")).unwrap();
        assert!(registry.clone_matches(&dir.path().join("link/notes"), "notes"));
    }

    /// An environment where `tool` is a script running `body`.
    #[cfg(unix)]
    fn with_tool(dir: &Path, tool: &str, body: &str) -> ShellEnv {
        use std::os::unix::fs::PermissionsExt;
        let bin = dir.join("bin");
        std::fs::create_dir_all(&bin).unwrap();
        std::fs::write(bin.join(tool), format!("#!/bin/sh\n{body}\n")).unwrap();
        std::fs::set_permissions(bin.join(tool), std::fs::Permissions::from_mode(0o755)).unwrap();
        let env = ShellEnv::new();
        env.set_vars(BTreeMap::from([(
            "PATH".into(),
            format!("{}:/usr/bin:/bin", bin.display()),
        )]));
        env
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_name_nothing_knows_is_gone_only_once_the_forge_answered() {
        let dir = tempfile::tempdir().unwrap();
        let (registry, settings) = registry(dir.path(), &[]);
        settings
            .update(|doc| {
                doc["forge"] = toml_edit::value("gitlab");
                doc["gitlab_host"] = toml_edit::value("gitlab.example.com");
            })
            .unwrap();
        let git = Git::new(ShellEnv::new());
        let down = with_tool(dir.path(), "glab", "echo 'no such host' >&2; exit 1");
        let error = registry.resolve("shop", &git, &down).await.unwrap_err();
        assert!(matches!(error, Error::Unavailable(_)), "{error:?}");
        assert!(error.to_string().contains("no such host"), "{error}");

        let answers = r#"echo '[{"path":"web","path_with_namespace":"team/web"}]'"#;
        let up = with_tool(dir.path(), "glab", answers);
        let error = registry.resolve("shop", &git, &up).await.unwrap_err();
        assert!(matches!(error, Error::NotFound(_)), "{error:?}");
        // Listed today, but asked again in vain since: asked once more before it is said gone.
        let down = with_tool(dir.path(), "glab", "echo 'no such host' >&2; exit 1");
        registry.list(true, &down).await.unwrap();
        let error = registry.resolve("shop", &git, &down).await.unwrap_err();
        assert!(matches!(error, Error::Unavailable(_)), "{error:?}");
        let up = with_tool(dir.path(), "glab", answers);
        let error = registry.resolve("shop", &git, &up).await.unwrap_err();
        assert!(matches!(error, Error::NotFound(_)), "{error:?}");
    }

    /// The main organization's list and the account's come apart: one may fail alone.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_name_missing_from_a_list_cut_short_is_not_said_gone_nor_taken_for_another_s() {
        for forge in ["github", "gitlab"] {
            let dir = tempfile::tempdir().unwrap();
            let paths = Paths::new(
                dir.path().join("home"),
                dir.path().join("workspaces"),
                dir.path().join("repos"),
            );
            let settings = Arc::new(LiveSettings::load(&paths).unwrap());
            settings
                .update(|doc| {
                    doc["forge"] = toml_edit::value(forge);
                    doc["github_org"] = toml_edit::value("team");
                    doc["gitlab_group"] = toml_edit::value("team");
                    doc["gitlab_host"] = toml_edit::value("gitlab.example.com");
                })
                .unwrap();
            let store = Store::open_in_memory().unwrap();
            // As after a restart each time: what is known of the last list is what was kept.
            let resolve = |reference: &'static str, env: ShellEnv| {
                let registry =
                    RepoRegistry::new(Weak::new(), paths.clone(), settings.clone(), store.clone());
                async move {
                    let git = Git::new(env.clone());
                    registry.resolve(reference, &git, &env).await.unwrap_err()
                }
            };
            // The account reaches one repo, of the name asked; the organization's list `answers`.
            let env = |answers: &str| {
                let account = match forge {
                    "github" => r#"echo '{"name":"shop","full_name":"other/shop"}'"#,
                    _ => r#"echo '[{"path":"shop","path_with_namespace":"other/shop"}]'"#,
                };
                let body = format!(
                    r#"case "$*" in
  "repo list team"*|*groups/team/*) {answers} ;;
  "repo clone"*) echo "GraphQL: Could not resolve to a Repository" >&2; exit 1 ;;
  *) {account} ;;
esac"#
                );
                let tool = if forge == "github" { "gh" } else { "glab" };
                with_tool(dir.path(), tool, &body)
            };
            let cut_short = "echo 'denied by the organization' >&2; exit 1";
            for (reference, named) in [("shop", true), ("tool", false)] {
                let error = resolve(reference, env(cut_short)).await;
                assert!(matches!(error, Error::Unavailable(_)), "{error:?}");
                let said = error.to_string();
                assert!(said.contains("denied by the organization"), "{said}");
                // The account's is there for who means it.
                assert_eq!(said.contains("name it other/shop"), named, "{said}");
            }
            // Listed whole, at the next ask: the organization has no `tool`.
            let error = resolve("tool", env("echo '[]'")).await;
            assert!(matches!(error, Error::NotFound(_)), "{error:?}");
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_repo_that_cannot_be_cloned_is_gone_only_when_the_forge_says_so() {
        let gone = "GraphQL: Could not resolve to a Repository with the name 'example/old'.";
        let gone_on_gitlab = "remote: The project you were looking for could not be found or you don't have permission to view it.";
        for (forge, tool, stderr, is_gone) in [
            ("github", "gh", gone, true),
            ("github", "gh", "error connecting to api.github.com", false),
            ("gitlab", "git", gone_on_gitlab, true),
            ("gitlab", "git", "fatal: Could not resolve host", false),
        ] {
            let dir = tempfile::tempdir().unwrap();
            let (registry, settings) = registry(dir.path(), &[]);
            settings
                .update(|doc| {
                    doc["forge"] = toml_edit::value(forge);
                    doc["gitlab_host"] = toml_edit::value("gitlab.example.com");
                })
                .unwrap();
            let env = with_tool(
                dir.path(),
                tool,
                &format!("cat >&2 <<'EOF'\n{stderr}\nEOF\nexit 128"),
            );
            let error = registry
                .resolve("example/old", &Git::new(env.clone()), &env)
                .await
                .unwrap_err();
            assert_eq!(matches!(error, Error::NotFound(_)), is_gone, "{error:?}");
            assert_eq!(
                matches!(error, Error::Unavailable(_)),
                !is_gone,
                "{error:?}"
            );
            assert!(error.to_string().contains(stderr), "{error}");
        }
    }

    #[test]
    fn an_adopted_clone_follows_its_old_origin_only_until_the_name_is_taken() {
        let dir = tempfile::tempdir().unwrap();
        let (registry, settings) = registry(dir.path(), &[]);
        let clone = dir.path().join("tool");
        git_repo(&clone, "");
        registry.adopt("friend/new", &clone).unwrap();
        git_repo(&clone, "git@github.com:Friend/Tool.git");
        for taken in [false, true] {
            registry.store.with(|c| c.execute(
                "INSERT OR REPLACE INTO repo_renames (was, now, taken) VALUES ('friend/tool', 'friend/new', ?1)",
                [taken],
            )).unwrap();
            settings.rename_repos(registry.store.renames().unwrap());
            assert_eq!(
                registry.existing_clone("friend/new").as_ref(),
                (!taken).then_some(&clone)
            );
        }
    }

    #[tokio::test]
    async fn an_adopted_clone_cannot_be_replaced_by_another_owners_repo() {
        let dir = tempfile::tempdir().unwrap();
        let (registry, _) = registry(dir.path(), &[cached("friend/tool")]);
        let clone = dir.path().join("code/tool");
        let env = ShellEnv::new();
        env.set_vars(std::collections::BTreeMap::from([
            ("PATH".into(), "/usr/bin:/bin".into()),
            ("HOME".into(), dir.path().to_string_lossy().into_owned()),
        ]));
        let git = Git::new(env.clone());
        git_repo(&clone, "");
        registry.adopt("friend/tool", &clone).unwrap();
        assert_eq!(
            registry
                .resolve("friend/tool", &git, &env)
                .await
                .unwrap()
                .clone_path,
            clone
        );
        // An SSH alias of the host, as of someone with two accounts, names no other repo.
        git_repo(&clone, "git@github-work:friend/tool.git");
        assert_eq!(registry.existing_clone("friend/tool"), Some(clone.clone()));
        git_repo(&clone, "git@github.com:other/tool.git");
        let error = registry
            .resolve("friend/tool", &git, &env)
            .await
            .unwrap_err();
        assert!(error.to_string().contains("friend/tool"), "{error}");
        assert!(registry.existing_clone("friend/tool").is_none());
    }

    #[tokio::test]
    async fn a_declared_clone_that_left_its_folder_is_gone() {
        let dir = tempfile::tempdir().unwrap();
        let (registry, settings) = registry(dir.path(), &[]);
        let clone = dir.path().join("code/notes");
        settings
            .update(|doc| {
                doc["repos"]["notes"]["path"] = toml_edit::value(clone.to_string_lossy().as_ref());
            })
            .unwrap();
        git_repo(&clone, "");
        let env = ShellEnv::new();
        let git = Git::new(env.clone());
        assert_eq!(
            registry
                .resolve("notes", &git, &env)
                .await
                .unwrap()
                .clone_path,
            clone
        );
        // Its files left behind without their repository, then its folder gone.
        std::fs::remove_dir_all(clone.join(".git")).unwrap();
        for _ in 0..2 {
            let error = registry.resolve("notes", &git, &env).await.unwrap_err();
            assert!(matches!(error, Error::NotFound(_)), "{error:?}");
            assert!(error.to_string().contains("code/notes"), "{error}");
            let _ = std::fs::remove_dir_all(&clone);
        }
    }

    #[test]
    fn a_folder_is_a_repository_by_what_git_keeps_in_it() {
        let dir = tempfile::tempdir().unwrap();
        let at = |name: &str| dir.path().join(name);
        git_repo(&at("clone"), "");
        // A bare one is its own folder; a linked worktree's `.git` names where it is kept.
        std::fs::rename(at("clone/.git"), at("bare")).unwrap();
        git_repo(&at("clone"), "");
        std::fs::create_dir_all(at("linked")).unwrap();
        std::fs::write(at("linked/.git"), "gitdir: ../clone/.git\n").unwrap();
        for there in ["clone", "bare", "linked"] {
            assert!(is_repository(&at(there)), "{there}");
        }
        std::fs::create_dir_all(at("emptied/.git")).unwrap();
        std::fs::remove_dir_all(at("clone/.git")).unwrap();
        for gone in ["clone", "linked", "emptied", "nowhere"] {
            assert!(!is_repository(&at(gone)), "{gone}");
        }
    }

    #[test]
    fn a_checkout_s_repo_is_named_as_it_resolves_to_its_clone() {
        let dir = tempfile::tempdir().unwrap();
        let (registry, settings) = registry(dir.path(), &[]);
        let code = dir.path().join("code");
        settings
            .update(|doc| {
                doc["github_org"] = toml_edit::value("example");
                doc["clone_roots"] = toml_edit::value(toml_edit::Array::from_iter([code
                    .to_string_lossy()
                    .as_ref()]));
            })
            .unwrap();
        let at = |path: &str| dir.path().join(path);
        let clone = |path: &str, origin: &str| {
            git_repo(&at(path), origin);
            at(path)
        };
        let main = clone("repos/api", "https://github.com/example/api.git");
        let theirs = clone("repos/someone/api", "https://github.com/someone/api.git");
        let local = clone("code/scratch", "");
        let renamed = clone("code/my-tool", "git@github.com:someone/tool.git");
        let aliased = |path| clone(path, "git@github-work:someone/tool.git");
        for (folder, clone, reference) in [
            ("api", &main, "api"),
            // Another owner's, whose folder alone is the main organization's repo.
            ("api", &theirs, "someone/api"),
            ("scratch", &local, "scratch"),
            // Found by its folder, not by its repo's name.
            ("my-tool", &renamed, "my-tool"),
            // Its origin under an SSH alias says nothing, its place does.
            ("tool", &aliased("repos/someone/tool"), "someone/tool"),
            // Gone, its place among Chauffeur's own clones says whose it was.
            ("api", &at("repos/other/api"), "other/api"),
        ] {
            let named = registry.reference_of(folder, clone).unwrap();
            assert_eq!(named, reference, "{}", clone.display());
        }
        let unknown = |folder: &str, clone: &Path, remedy: &str| {
            let named = registry.reference_of(folder, clone);
            let told = matches!(&named, Err(Error::NotFound(why)) if why.contains(remedy));
            assert!(told, "{named:?}");
        };
        // Gone from the user's own folders: another of its name does not stand for it.
        unknown("api", &at("mine/api"), "clone it there again");
        // The main organization's, there then gone, whose name finds the user's own.
        let shadowed = clone("repos/scratch", "https://github.com/example/scratch.git");
        unknown("scratch", &shadowed, "give its path in the settings");
        std::fs::remove_dir_all(&shadowed).unwrap();
        unknown("scratch", &shadowed, "clone it there again");
        // The main organization's, whose folder does not say which organization that was.
        unknown("old", &at("repos/old"), "clone it there again");
        // A place whose name does not find the clone again.
        let astray = aliased("repos/example/tool");
        unknown("tool", &astray, "give its path in the settings");
    }

    #[test]
    fn repo_names_are_single_plain_folder_names() {
        for ok in ["web", "repo_1", "a.b", "x", "My-API"] {
            assert!(validate_repo_name(ok).is_ok(), "{ok} should be accepted");
        }
        for bad in [
            "",
            ".",
            "..",
            "../x",
            "../../x",
            "a/b",
            "/etc",
            "a/",
            ".git",
            ".chauffeur",
            "a b",
            "a\0b",
            "a:b",
            "é",
        ] {
            let error = validate_repo_name(bad).expect_err(bad);
            assert!(matches!(error, Error::BadRequest(_)), "{bad}");
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_failed_github_listing_says_why_and_keeps_the_cached_repos_and_the_clones() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let (registry, settings) = registry(dir.path(), &[cached("example/my-app")]);
        let clones = dir.path().join("clones");
        git_repo(&clones.join("notes"), "");
        let roots = clones.display().to_string();
        settings
            .update(|doc| {
                doc["github_org"] = toml_edit::value("example");
                doc["clone_roots"] =
                    toml_edit::value(toml_edit::Array::from_iter([roots.as_str()]));
            })
            .unwrap();
        let bin = dir.path().join("bin");
        std::fs::create_dir_all(&bin).unwrap();
        let gh = bin.join("gh");
        std::fs::write(
            &gh,
            "#!/bin/sh\necho 'authentication token expired' >&2\nexit 1\n",
        )
        .unwrap();
        std::fs::set_permissions(&gh, std::fs::Permissions::from_mode(0o755)).unwrap();
        let env = ShellEnv::new();
        env.set_vars(BTreeMap::from([(
            "PATH".to_string(),
            format!("{}:/usr/bin:/bin", bin.display()),
        )]));

        let listing = registry.listing(true, &env).await.unwrap();
        let keys: Vec<&str> = listing.repos.iter().map(|r| r.key.as_str()).collect();
        assert!(
            keys.contains(&"my-app") && keys.contains(&"notes"),
            "{keys:?}"
        );
        assert!(listing.refreshed_at.is_some());
        let error = listing.github_error.expect("the failure is told");
        assert!(error.contains("authentication token expired"), "{error}");

        // Asked again without a refresh, the failure is still told until a listing succeeds.
        let again = registry.listing(false, &env).await.unwrap();
        assert!(again.github_error.is_some());
    }

    #[tokio::test]
    async fn a_created_repo_is_listed_at_once_and_one_that_exists_is_refused() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let (registry, settings) = registry(dir.path(), &[cached("someone/blog")]);
        settings
            .update(|doc| doc["github_org"] = toml_edit::value("example"))
            .unwrap();
        let bin = dir.path().join("bin");
        std::fs::create_dir_all(&bin).unwrap();
        let gh = bin.join("gh");
        let log = dir.path().join("gh.log");
        std::fs::write(
            &gh,
            format!(
                "#!/bin/sh\necho \"$*\" >> '{}'\ncase \"$3\" in *taken*) echo 'Name already exists on this account' >&2; exit 1;; esac\n",
                log.display()
            ),
        )
        .unwrap();
        std::fs::set_permissions(&gh, std::fs::Permissions::from_mode(0o755)).unwrap();
        let env = ShellEnv::new();
        env.set_vars(BTreeMap::from([(
            "PATH".to_string(),
            format!("{}:/usr/bin:/bin", bin.display()),
        )]));
        let params =
            |owner: &str, name: &str, private: bool, description: Option<&str>| CreateRepoParams {
                owner: owner.into(),
                name: name.into(),
                private,
                description: description.map(Into::into),
            };

        let mine = registry
            .create(
                params("someone", "fresh", true, Some(" A new app ")),
                Some("someone"),
                &env,
            )
            .await
            .unwrap();
        assert_eq!(mine.key, "someone/fresh");
        assert!(mine.private && !mine.owner_is_org);
        assert_eq!(mine.description.as_deref(), Some("A new app"));
        let org = registry
            .create(
                params("example", "tool", false, None),
                Some("someone"),
                &env,
            )
            .await
            .unwrap();
        assert_eq!(
            org.key, "tool",
            "the main organization's repo is named short"
        );
        assert!(org.owner_is_org && !org.private);
        assert_eq!(
            std::fs::read_to_string(&log).unwrap(),
            "repo create someone/fresh --add-readme --private --description A new app\n\
             repo create example/tool --add-readme --public\n"
        );
        let keys: Vec<String> = registry
            .picker_listing()
            .unwrap()
            .repos
            .into_iter()
            .map(|r| r.key)
            .collect();
        assert!(
            keys.contains(&"someone/fresh".to_string()) && keys.contains(&"tool".to_string()),
            "{keys:?}"
        );

        for existing in ["someone/BLOG", "someone/fresh"] {
            let (owner, name) = existing.split_once('/').unwrap();
            let refused = registry
                .create(params(owner, name, true, None), Some("someone"), &env)
                .await;
            assert!(matches!(refused, Err(Error::Conflict(_))), "{refused:?}");
        }
        let clone = dir.path().join("repos").join("local-only");
        git_repo(&clone, "");
        let refused = registry
            .create(params("example", "local-only", true, None), None, &env)
            .await;
        assert!(matches!(refused, Err(Error::Conflict(_))), "{refused:?}");
        assert!(matches!(
            registry
                .create(params("some one", "x", true, None), None, &env)
                .await,
            Err(Error::BadRequest(_))
        ));
        assert_eq!(std::fs::read_to_string(&log).unwrap().lines().count(), 2);

        // A name only GitHub knows is refused by it, as a conflict too.
        let Err(Error::Conflict(error)) = registry
            .create(params("someone", "taken", true, None), None, &env)
            .await
        else {
            panic!("GitHub's refusal is told");
        };
        assert!(error.contains("Name already exists"), "{error}");
        let org = registry
            .create(params("example", "unknown-account", true, None), None, &env)
            .await
            .unwrap();
        assert!(
            org.owner_is_org,
            "the main organization is one, whatever gh says of the account"
        );
        assert!(
            !registry
                .cached_listing()
                .unwrap()
                .repos
                .iter()
                .any(|r| r.name == "taken")
        );
    }
}
