//! A repository renamed on GitHub is followed under its new name when nothing here is ambiguous: no
//! other repo known here, whoever owns it, has its old short name nor its new one
//! (docs/adr/renamed-repositories.md). Otherwise nothing changes.
//!
//! GitHub is asked when it lists repos and before a clone is made. Once a renaming is followed, the
//! names the daemon keeps change in the store, and those people write are read as the current ones
//! where they come in: the settings, a request, a routine's file, a ticket. Without a namesake, a
//! name alone says which repo it is.

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

use anyhow::Context;
use chauffeur_protocol::client::{ClientCall, Forge};
use rusqlite::params;
use serde_json::Value;
use tokio::process::Command;

use super::{RepoRegistry, main_owner, origin_repo, origin_url, parse_repo_ref, repo_folder};
use crate::Result;
use crate::git::Git;
use crate::settings::{UserSettings, expand_home, overlay};
use crate::shellenv::ShellEnv;
use crate::store::{CachedRepo, Store};

/// Names asked about in one call at most.
const NAMES_PER_CALL: usize = 100;
const ANSWER_TIMEOUT: Duration = Duration::from_secs(10);
/// Before a clone, GitHub is not asked twice the same within that time, nor again if it was silent.
const LATELY: Duration = Duration::from_secs(60);

/// Where the store keeps repos' short names, in a column `repo`.
const TABLES: &str = "worktrees memory_given memory_notes_written memory_pass_reads \
    memory_refusals memory_take_up_reads memory_take_up_tries memory_take_up failed_setups";
/// The JSON it keeps of pull requests as `name#number`, in lists and as keys.
const PULL_REQUESTS: &str = "kv WHERE key GLOB 'merged_prs.states.*' \
    OR key GLOB 'pr_conflicts.clear.*' OR key GLOB 'released_prs.waiting.*'";
/// The keys of `kv` that a repo's name ends, or a line break and a branch after it.
const KEYS: &str = "memory_pass.last. memory_take_up.last. claudecode_branch: \
    claudecode_changes: claudecode_history: setup_seen:";

/// A renaming followed: `owner/name` as it was, and as it is.
#[derive(Clone, Debug, PartialEq)]
pub(super) struct Rename {
    pub(super) was: String,
    pub(super) now: String,
    /// Another repo has the old name since, which is that one's again.
    taken: bool,
}

/// What GitHub was last asked about renamed repos.
#[derive(Default)]
pub(super) struct Asked {
    at: Option<Instant>,
    /// In lower case.
    names: HashSet<String>,
    silent: bool,
}

/// The renamings followed.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Renames(Vec<Rename>);

/// A short name that a repo has here.
struct Name {
    name: String,
    /// The repo it stands for, `owner/name` now; none when nothing says which.
    repo: Option<String>,
}

/// Whether another repo than the one renamed has one of its two names here, or may have.
fn is_ambiguous(here: &[Name], was: &str, now: &str) -> bool {
    let short = |name: &str| same_name(name, repo_folder(was)) || same_name(name, repo_folder(now));
    let full = |repo: &String| same_name(repo, was) || same_name(repo, now);
    let mut named = here.iter().filter(|here| short(&here.name));
    named.any(|here| !here.repo.as_ref().is_some_and(full))
}

impl Renames {
    pub(super) fn active(&self) -> impl Iterator<Item = &Rename> {
        self.0.iter().filter(|rename| !rename.taken)
    }

    /// `owner/name` of a repo now, given one it has or had.
    pub(super) fn now<'a>(&'a self, full_name: &'a str) -> &'a str {
        let renamed = self.active().find(|r| same_name(&r.was, full_name));
        renamed.map_or(full_name, |rename| &rename.now)
    }

    /// The short names that a repo had, given its name now: `owner/name`, or a worktree's `name`.
    pub fn former(&self, name: &str) -> Vec<&str> {
        let is = |now: &str| same_name(now, name) || same_name(repo_folder(now), name);
        let its = self.active().filter(|rename| is(&rename.now));
        its.map(|rename| repo_folder(&rename.was)).collect()
    }

    /// The folders a clone of `full_name` may be in: of its name, then of those it had, taken since
    /// or not.
    pub(super) fn folders<'a>(&'a self, full_name: &'a str) -> Vec<&'a str> {
        let mut folders = vec![repo_folder(full_name)];
        let had = self.0.iter().filter(|r| same_name(&r.now, full_name));
        folders.extend(had.map(|rename| repo_folder(&rename.was)));
        folders
    }

    /// The settings of a file's `text`, the repos they name under their current names. The table of
    /// an old name completes the one of the new, and stays for another repo of that name.
    pub(crate) fn applied_to(self: &Arc<Self>, text: &str) -> anyhow::Result<UserSettings> {
        let mut file: toml::Table = toml::from_str(text)?;
        if let Some(toml::Value::Table(tables)) = file.get_mut("repos") {
            for Rename { was, now, .. } in self.active() {
                if let Some(old) = tables.get(repo_folder(was)).cloned() {
                    let old = toml::Table::from_iter([(repo_folder(now).to_string(), old)]);
                    *tables = overlay(old, std::mem::take(tables));
                }
            }
        }
        let mut settings = crate::settings::parse(&toml::to_string(&file)?)?;
        settings.renames = self.clone();
        let names = settings.clone();
        let its = settings.default_repos.iter_mut();
        let its = its.chain(&mut settings.repo_order);
        for name in its.chain(&mut settings.office.board_repos) {
            *name = names.current_repo(name);
        }
        Ok(settings)
    }
}

impl UserSettings {
    /// Whether a clone found under `name` is of `full_name`. Between two repos that had one name, it
    /// is whose its `origin` says, as Git has it; one that does not say is of its name's.
    pub(super) fn is_clone_of(&self, clone: &Path, name: &str, full_name: &str) -> bool {
        let mut taken = self.renames.0.iter().filter(|rename| rename.taken);
        if !taken.any(|r| same_name(&r.was, full_name) || same_name(&r.now, full_name)) {
            return true;
        }
        match origin_repo(self, clone) {
            Some(repo) => same_name(self.renames.now(&repo), full_name),
            None => same_name(name, repo_folder(full_name)),
        }
    }

    /// A repo as people name it (`name` in the main organization, `owner/name` elsewhere) under its
    /// current name, written the same way.
    pub fn current_repo(&self, reference: &str) -> String {
        let name = repo_folder(reference);
        let owner = reference.strip_suffix(name).unwrap_or_default();
        let now = full_name(self, reference);
        format!("{owner}{}", repo_folder(self.renames.now(&now)))
    }
}

/// `owner/name` of a repo as people name it.
fn full_name(settings: &UserSettings, reference: &str) -> String {
    match reference.contains('/') {
        true => reference.to_string(),
        false => format!("{}/{reference}", main_owner(settings)),
    }
}

/// GitHub's names ignore case.
fn same_name(a: &str, b: &str) -> bool {
    a.eq_ignore_ascii_case(b)
}

/// The owner of a repo given as `owner/name`.
fn owner(full_name: &str) -> &str {
    full_name.split('/').next().unwrap_or(full_name)
}

/// JSON with the texts that `renamed` gives, by the field each is in; a key is in none.
fn rename_in(value: Value, field: &str, renamed: &dyn Fn(&str, &str) -> Option<String>) -> Value {
    match value {
        Value::String(text) => renamed(field, &text).unwrap_or(text).into(),
        Value::Array(items) => {
            let items = items.into_iter();
            items.map(|item| rename_in(item, field, renamed)).collect()
        }
        Value::Object(fields) => {
            let fields = fields.into_iter().map(|(key, value)| {
                let value = rename_in(value, &key, renamed);
                (renamed("", &key).unwrap_or(key), value)
            });
            Value::Object(fields.collect())
        }
        other => other,
    }
}

impl RepoRegistry {
    /// A request with the repos it names under their current names. A name that a worktree has is
    /// that one's: another repo's of the old name, added since.
    pub fn under_current_names(&self, call: ClientCall) -> ClientCall {
        let settings = self.settings.get();
        if settings.renames.active().next().is_none() {
            return call;
        }
        let worktrees = self.store.with(|c| {
            c.prepare("SELECT DISTINCT repo FROM worktrees WHERE NOT removed")?
                .query_map([], |r| r.get(0))?
                .collect::<rusqlite::Result<HashSet<String>>>()
        });
        let (Ok(worktrees), Ok(asked)) = (worktrees, serde_json::to_value(&call)) else {
            return call;
        };
        let renamed = |field: &str, name: &str| {
            let now = settings.current_repo(name);
            let is_old = matches!(field, "repo" | "repos") && now != name;
            (is_old && !worktrees.contains(name)).then_some(now)
        };
        let now = rename_in(asked.clone(), "", &renamed);
        // One that names none is left as it came.
        if now == asked {
            return call;
        }
        serde_json::from_value(now).unwrap_or(call)
    }

    /// Puts references to repos under their current names. GitHub is asked first when one has no
    /// clone here, since a clone is to be made of it: one question for all.
    pub async fn before_cloning(&self, references: &mut [String], env: &ShellEnv) {
        let mut wanted = references.to_vec();
        wanted.retain(|reference| self.existing_clone(reference).is_none());
        if !wanted.is_empty() {
            self.follow_renames(&[], &wanted, env).await;
        }
        let settings = self.settings.get();
        for reference in references {
            *reference = settings.current_repo(reference);
        }
    }

    /// Follows the repos GitHub renamed: as it just listed `listed`, or, with none, before clones are
    /// made of `wanted`. A name it lists is that repo's; about these and the others here it is asked,
    /// in one question, what they are called now. Without an answer nothing changes.
    pub(super) async fn follow_renames(
        &self,
        listed: &[CachedRepo],
        wanted: &[String],
        env: &ShellEnv,
    ) {
        if self.settings.get().forge != Forge::Github {
            return;
        }
        // Held meanwhile: the repos cloned at once wait for one answer.
        let mut asked = self.asked.lock().await;
        if !listed.is_empty() || asked.at.is_none_or(|at| at.elapsed() > LATELY) {
            *asked = Asked::default();
            asked.at = Some(Instant::now());
        }
        if asked.silent {
            return;
        }
        let followed = self.follow(listed, wanted, &mut asked.names, env);
        if let Err(error) = followed.await {
            asked.silent = true;
            let error = format!("{error:#}");
            tracing::warn!(error, "could not follow renamed repos");
        }
    }

    async fn follow(
        &self,
        listed: &[CachedRepo],
        wanted: &[String],
        known: &mut HashSet<String>,
        env: &ShellEnv,
    ) -> anyhow::Result<()> {
        let is_listed = |name: &str| listed.iter().any(|repo| same_name(&repo.full_name, name));
        let mut here = self.names_here()?;
        for Rename { was, now, .. } in self.settings.get().renames.active() {
            if is_listed(was) {
                let taken = "UPDATE repo_renames SET taken = 1 WHERE was = ?1";
                self.store.with(|c| c.execute(taken, [was]))?;
                self.settings.rename_repos(self.store.renames()?);
            } else if !is_ambiguous(&here, was, now) {
                // What came under the old name since, with a workspace restored from a backup say.
                self.rename(was, now)?;
            }
        }
        let settings = self.settings.get();
        let current = |name: &String| full_name(&settings, &settings.current_repo(name));
        let mut asked: Vec<String> = wanted.iter().map(current).collect();
        asked.extend(here.iter().filter_map(|here| here.repo.clone()));
        asked.retain(|name| parse_repo_ref(Forge::Github, name).is_ok() && !is_listed(name));
        asked.retain(|name| known.insert(name.to_lowercase()));
        let listed = self.store.repos_cache()?.into_iter();
        let listed = listed.chain(self.picker.known(&settings).into_values());
        here.extend(listed.map(|repo| Name {
            name: repo.name,
            repo: Some(repo.full_name),
        }));
        for (was, now) in names_now(&asked, env).await? {
            // In another case only, it is the same name; given to another owner, it is not followed.
            let renamed = !same_name(&was, &now)
                && same_name(owner(&was), owner(&now))
                && parse_repo_ref(Forge::Github, &now).is_ok();
            if renamed && !is_ambiguous(&here, &was, &now) {
                self.rename(&was, &now)?;
            }
        }
        self.point_own_clones(env).await;
        Ok(())
    }

    /// Every name a repo has here but in GitHub's list: in the settings, the sections, the
    /// worktrees, the clones' folders and their `origin`s.
    fn names_here(&self) -> Result<Vec<Name>> {
        let settings = self.settings.get();
        let mut here = Vec::new();
        let mut is_here = |name: &str, repo: Option<&String>| {
            here.push(Name {
                name: repo_folder(name).to_string(),
                repo: repo.map(|repo| settings.renames.now(repo).to_string()),
            })
        };
        let mut written = settings.default_repos.clone();
        written.extend(settings.repo_order.clone());
        written.extend(settings.office.board_repos.clone());
        for section in self.store.list_sections()? {
            written.extend(section.repos.unwrap_or_default());
        }
        let mut clones: Vec<(String, PathBuf)> = self.store.with(|c| {
            c.prepare("SELECT DISTINCT repo, clone_path FROM worktrees")?
                .query_map([], |r| Ok((r.get(0)?, r.get::<_, String>(1)?.into())))?
                .collect()
        })?;
        for (name, table) in &settings.repos {
            match &table.path {
                Some(path) => clones.push((name.clone(), expand_home(path))),
                None => written.push(name.clone()),
            }
        }
        for name in written {
            is_here(&name, Some(&full_name(&settings, &name)));
        }
        let own = &self.paths.repos_dir;
        let roots = settings.clone_roots.iter().map(|root| expand_home(root));
        // Another owner's repo is cloned in a folder of its owner's name.
        let folders: Vec<_> = roots.chain([own.clone()]).chain(subfolders(own)).collect();
        for clone in folders.iter().flat_map(|folder| subfolders(folder)) {
            if clone.join(".git").exists() {
                let name = clone.file_name().unwrap_or_default().to_string_lossy();
                clones.push((name.into_owned(), clone));
            }
        }
        for (name, clone) in clones {
            let origin = origin_repo(&settings, &clone);
            // Gone, only its place may still say whose it was.
            let origin = origin.or_else(|| self.name_by_place(settings.forge, &clone));
            if let Some(repo) = &origin {
                is_here(repo, origin.as_ref());
            }
            if origin.is_some() || clone.exists() {
                is_here(&name, origin.as_ref());
            }
        }
        Ok(here)
    }

    /// Follows one renaming, in the store then in what is in force; again, for what came since.
    fn rename(&self, was: &str, now: &str) -> Result<()> {
        let workspaces = self.store.rename_repo(was, now)?;
        self.settings.rename_repos(self.store.renames()?);
        let Some(d) = self.daemon.upgrade() else {
            return Ok(());
        };
        d.search.repo_renamed(repo_folder(was), repo_folder(now));
        for workspace in workspaces {
            tracing::info!(was, now, workspace, "a repo was renamed on GitHub");
            d.workspaces.publish(&workspace);
        }
        crate::sections::publish(&d)?;
        Ok(())
    }

    /// Points the clones Chauffeur made at the new addresses, as GitHub advises. The user's stay as
    /// they are.
    async fn point_own_clones(&self, env: &ShellEnv) {
        let settings = self.settings.get();
        let own = subfolders(&self.paths.repos_dir);
        for clone in own.flat_map(|folder| subfolders(&folder).chain([folder])) {
            let Some(repo) = origin_repo(&settings, &clone) else {
                continue;
            };
            let now = settings.renames.now(&repo);
            if now == repo {
                continue;
            }
            let url = origin_url(&clone)
                .unwrap_or_default()
                .replacen(&repo, now, 1);
            let set = ["remote", "set-url", "origin", &url];
            if let Err(error) = Git::new(env.clone()).run(&clone, &set).await {
                tracing::warn!(error = format!("{error:#}"), "could not update an origin");
            }
        }
    }
}

/// The folders right under `folder`.
fn subfolders(folder: &Path) -> impl Iterator<Item = PathBuf> + use<> {
    let entries = std::fs::read_dir(folder).into_iter().flatten().flatten();
    entries
        .map(|entry| entry.path())
        .filter(|path| path.is_dir())
}

impl Store {
    pub(super) fn renames(&self) -> Result<Arc<Renames>> {
        let renames = self.with(|c| {
            c.prepare("SELECT was, now, taken FROM repo_renames ORDER BY was")?
                .query_map([], |r| {
                    let (was, now, taken) = (r.get(0)?, r.get(1)?, r.get(2)?);
                    Ok(Rename { was, now, taken })
                })?
                .collect()
        })?;
        Ok(Arc::new(Renames(renames)))
    }

    /// Keeps a renaming and the repo's new name wherever its old one is kept, all or nothing. The
    /// workspaces that had the old one, but the archived ones.
    fn rename_repo(&self, was: &str, now: &str) -> Result<Vec<String>> {
        let (old, new) = (repo_folder(was), repo_folder(now));
        self.with(|c| {
            let tx = c.unchecked_transaction()?;
            let workspaces = tx
                .prepare(
                    "SELECT DISTINCT w.id FROM worktrees t JOIN workspaces w ON w.id = t.workspace_id
                     WHERE t.repo = ?1 COLLATE NOCASE AND w.state != 'archived'",
                )?
                .query_map([old], |r| r.get(0))?
                .collect::<rusqlite::Result<_>>()?;
            tx.execute("UPDATE repo_renames SET now = ?2 WHERE now = ?1", [was, now])?;
            let kept = "INSERT OR REPLACE INTO repo_renames (was, now) VALUES (?1, ?2)";
            tx.execute(kept, [was, now])?;
            // Named again as it was.
            tx.execute("DELETE FROM repo_renames WHERE was = now", [])?;
            for table in TABLES.split_whitespace() {
                let renamed = format!(
                    "UPDATE OR IGNORE {table} SET repo = ?2 WHERE repo = ?1 COLLATE NOCASE"
                );
                tx.execute(&renamed, [old, new])?;
            }
            let [address, moved] = [was, now].map(|name| format!("/{name}/pull/"));
            let renamed = |field: &str, text: &str| match field {
                "repo" | "repos" if same_name(text, old) => Some(new.to_string()),
                "repo" | "repos" if same_name(text, was) => Some(now.to_string()),
                "url" if text.contains(&address) => Some(text.replacen(&address, &moved, 1)),
                // A pull request by its number.
                "" => Some(format!("{new}#{}", text.strip_prefix(old)?.strip_prefix('#')?)),
                _ => None,
            };
            for (place, column, field) in [
                ("sections WHERE repos NOT NULL", "repos", "repos"),
                ("review_subjects", "json", ""),
                ("review_fixes", "json", ""),
                ("routine_suggestions", "json", ""),
                (PULL_REQUESTS, "value", ""),
            ] {
                let kept: Vec<(i64, String)> = tx
                    .prepare(&format!("SELECT rowid, {column} FROM {place}"))?
                    .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?
                    .collect::<rusqlite::Result<_>>()?;
                let table = place.split(' ').next().unwrap_or(place);
                let put = format!("UPDATE {table} SET {column} = ?1 WHERE rowid = ?2");
                for (row, text) in kept {
                    if !text.to_lowercase().contains(&old.to_lowercase()) {
                        continue;
                    }
                    let Ok(read) = serde_json::from_str::<Value>(&text) else {
                        tracing::warn!(table, row, "unreadable: left under a repo's old name");
                        continue;
                    };
                    let now = rename_in(read.clone(), field, &renamed);
                    if now != read {
                        tx.execute(&put, params![now.to_string(), row])?;
                    }
                }
            }
            // The section made for this repo alone has its name.
            tx.execute(
                "UPDATE sections SET name = ?2 WHERE name = ?1 AND repos IN (json_array(?2), json_array(?3))
                 AND NOT EXISTS (SELECT 1 FROM sections WHERE name = ?2 COLLATE NOCASE)",
                [old, new, now],
            )?;
            for key in KEYS.split_whitespace() {
                for (from, to) in [(old, new), (was, now)] {
                    tx.execute(
                        "UPDATE OR IGNORE kv SET key = ?1 || ?3 || substr(key, length(?1 || ?2) + 1)
                         WHERE key = ?1 || ?2 OR instr(key, ?1 || ?2 || char(10)) = 1",
                        params![key, from, to],
                    )?;
                }
            }
            // What was said of its clone's settings, once per workspace, names it: not to be said again.
            tx.execute(
                "UPDATE OR IGNORE kv SET key = substr(key, 1, length(key) - length(?1)) || ?2,
                   value = replace(replace(value, ?1 || ': ', ?2 || ': '),
                     '[repos.' || ?1 || ']', '[repos.' || ?2 || ']')
                 WHERE key GLOB 'local-settings-notice:*:' || ?1",
                [old, new],
            )?;
            tx.commit()?;
            Ok(workspaces)
        })
    }
}

/// What GitHub calls each repo of `names` (`owner/name`) now, which answers for a renamed one under
/// the name it had. The ones it does not know, or that the account may not see, are left out.
async fn names_now(names: &[String], env: &ShellEnv) -> anyhow::Result<Vec<(String, String)>> {
    let mut answers = Vec::new();
    for names in names.chunks(NAMES_PER_CALL) {
        let mut query = String::from("query=query {");
        for (i, full_name) in names.iter().enumerate() {
            let (owner, name) = full_name.split_once('/').unwrap_or_default();
            query.push_str(&format!(
                " r{i}: repository(owner: \"{owner}\", name: \"{name}\") {{ nameWithOwner }}"
            ));
        }
        query.push_str(" }");
        let mut gh = Command::new("gh");
        gh.args(["api", "graphql", "-f", &query]);
        gh.env_clear().envs(env.vars());
        let output = crate::github::cli_output_within(&mut gh, ANSWER_TIMEOUT);
        let output = output.await.context("running gh api graphql")?;
        // It fails as soon as one name is no repo's, its answer for the others printed whole.
        let answer: Value = serde_json::from_slice(&output.stdout).with_context(|| {
            let why = String::from_utf8_lossy(&output.stderr);
            format!("gh api graphql: {}", why.trim())
        })?;
        for (i, full_name) in names.iter().enumerate() {
            if let Some(now) = answer["data"][format!("r{i}")]["nameWithOwner"].as_str() {
                answers.push((full_name.clone(), now.to_string()));
            }
        }
    }
    Ok(answers)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_settings_are_read_under_the_current_names_and_the_two_tables_of_a_repo_as_one() {
        let renames = [
            ("acme/shop-api", "acme/shop-data", false),
            ("bob/old", "bob/new", false),
            ("acme/back", "acme/gone", true),
        ];
        let renames = renames.map(|(was, now, taken)| Rename {
            was: was.into(),
            now: now.into(),
            taken,
        });
        let file = r#"
            github_org = "acme"
            default_repos = ["shop-api", "Bob/Old", "back"]
            repo_order = ["acme/shop-api"]
            [repos.shop-api]
            clone_claude_memory = false
            default_branch = "develop"
            [repos.shop-data]
            default_branch = "main"
        "#;
        let read = Arc::new(Renames(renames.into())).applied_to(file).unwrap();
        assert_eq!(read.default_repos, ["shop-data", "Bob/new", "back"]);
        assert_eq!(read.repo_order, ["acme/shop-data"]);
        let branch = read.repos["shop-data"].default_branch.as_deref();
        assert_eq!(branch, Some("main"), "the table of its name now wins");
        let refused = !read.clone_claude_memory_of("shop-data");
        assert!(refused, "as it was under the old name");
        let by_address = crate::repos::repo_reference(&read, "Acme", "shop-api");
        assert_eq!(by_address, "shop-data");
    }

    #[test]
    fn every_table_with_a_repo_s_name_follows() {
        let named = "SELECT m.name FROM sqlite_master m, pragma_table_info(m.name) c
            WHERE m.type = 'table' AND c.name = 'repo'";
        let read =
            |c: &rusqlite::Connection| c.prepare(named)?.query_map([], |r| r.get(0))?.collect();
        let tables: HashSet<String> = Store::open_in_memory().unwrap().with(read).unwrap();
        assert_eq!(
            tables,
            TABLES.split_whitespace().map(String::from).collect()
        );
    }
}
