//! Workspaces: creation (one worktree per repo, ports, files to copy, generated config, setup
//! scripts), agent worktree groups, child workspaces, archive (everything stopped, snapshotted and
//! removed) and restore.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Weak};
use std::time::{Duration, Instant};

use chauffeur_protocol::client::{
    AddWorktreeParams, AddWorktreeResult, CreateChatParams, CreateWorkspaceParams,
    CreateWorkspaceResult, Forge, OpenRequest, ProcessInfo, ProcessesResult, PromoteLeftovers,
    RemoveWorktreeResult, RepoLeftovers, SectionChoice, SetTicketsResult, WaitResult,
    WorkspaceDesign, WorktreeSetupsParams, WorktreeSetupsResult,
};
use chauffeur_protocol::events::{ProcessKind, RegistryEvent, WorkspaceEvent};
use chauffeur_protocol::model::{
    Activity, ChatInfo, ChatKind, ChatStatus, LoadoutEntry, SectionInfo, TicketRef, WorkspaceInfo,
    WorkspaceState, WorktreeInfo, WorktreeOrigin,
};
use globset::{Glob, GlobSetBuilder};

use crate::git::{Git, validate_branch_name};
use crate::models::ModelRoute;
use crate::paths::{AGENT_WORKTREES_DIR, NOTES_DIR};
use crate::procs::{self, ScriptSpec};
use crate::repos::{ResolvedRepo, parse_repo_ref, repo_folder};
use crate::settings::RepoSettings;
use crate::slug;
use crate::store::{Place, TitleSource, WorkspaceRow, WorktreeRow, now, ticket_title};
use crate::{Daemon, Error, Result, genconfig};

pub struct WorkspaceManager {
    daemon: Weak<Daemon>,
    /// Clones fetched in the last moments: a creation fetches each repo once (see prefetch).
    fetched: std::sync::Mutex<HashMap<PathBuf, Instant>>,
    /// One change of a workspace's tickets at a time, by workspace.
    ticket_locks: std::sync::Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>,
    /// Tests: Docker's timeouts, instead of 10 s and the archive scripts' timeout.
    compose_timeouts: std::sync::Mutex<Option<procs::ComposeTimeouts>>,
}

/// How long a new workspace's worktrees wait for its name before keeping the generated one; the
/// repos are fetched meanwhile.
const NAMING_WAIT: Duration = Duration::from_secs(15);
/// `kv` key prefix of an exploration's reactivations (`Reactivations`), by workspace.
pub const REACTIVATION_KEY: &str = "reactivated:";
/// `kv` key prefix, by chat: the `at` of the last reactivation its agent was told about.
const REACTIVATION_TOLD_KEY: &str = "reactivation_told:";

/// One reactivation of an exploration: when, when it had been archived, and the commit each
/// checkout was at before, by worktree id (none: not recorded).
#[derive(Clone, serde::Serialize, serde::Deserialize)]
struct Reactivation {
    at: String,
    #[serde(default)]
    archived_at: Option<String>,
    commits: BTreeMap<String, Option<String>>,
}

/// An exploration's reactivations: the last, whether it ended, and the ones before it, for a
/// chat that said nothing since one of them.
#[derive(serde::Serialize, serde::Deserialize)]
struct Reactivations {
    #[serde(flatten)]
    last: Reactivation,
    done: bool,
    #[serde(default)]
    earlier: Vec<Reactivation>,
}

/// What a reactivated exploration's chat is told (`WorkspaceManager::moved_since_archive`), and
/// the reactivation it is for.
pub struct MovedNote {
    pub note: String,
    pub at: String,
}
/// `kv` key prefix of the last local-settings notice said, by workspace and repo.
const LOCAL_SETTINGS_NOTICE_KEY: &str = "local-settings-notice:";
/// A fetch this recent is not repeated.
const FETCH_FRESH: Duration = Duration::from_secs(20);
/// How long a change of tickets waits for Linear.
const TICKETS_FETCH: Duration = Duration::from_secs(60);
/// How long an agent session's start waits for Linear when its workspace's tickets were never
/// read.
const BRIEFING_FETCH: Duration = Duration::from_secs(10);

/// What `update_tickets` did.
struct TicketsUpdate {
    warnings: Vec<String>,
    /// Tickets attached by this update, as Linear described them.
    attached: Vec<crate::linear::IssueDetails>,
    /// The briefing or the tickets' line of the generated config changed.
    changed: bool,
}

/// Tickets of a workspace whose content its agents do not have, and why.
pub struct UnreadTickets {
    pub tickets: Vec<String>,
    pub reason: String,
}

/// What `create` decided, handed to `finish_create` (inline or in the background).
struct Creation {
    route: ModelRoute,
    shared: Option<crate::workspace_share::SharedWorkspaceCopy>,
    row: WorkspaceRow,
    params: CreateWorkspaceParams,
    repo_names: Vec<String>,
    tickets: Vec<TicketRef>,
    issues: Vec<crate::linear::IssueDetails>,
    parent: Option<WorkspaceRow>,
    /// The design chat a picked design goes into once the workspace's folder exists.
    design: Option<(ChatInfo, DesignSource)>,
}

/// Where a design picked at creation is copied from.
enum DesignSource {
    Claude(Box<crate::claude_artifact::Imported>),
    Share(Box<crate::share::SharedCopy>),
    /// One of the user's design chats: its folder.
    Folder(PathBuf),
}

impl WorkspaceManager {
    pub fn new(daemon: Weak<Daemon>) -> WorkspaceManager {
        WorkspaceManager {
            daemon,
            fetched: std::sync::Mutex::new(HashMap::new()),
            ticket_locks: Default::default(),
            compose_timeouts: Default::default(),
        }
    }

    /// Tests: shorter timeouts for Docker.
    pub fn set_compose_timeouts(&self, timeouts: procs::ComposeTimeouts) {
        *self.compose_timeouts.lock().unwrap() = Some(timeouts);
    }

    fn d(&self) -> Arc<Daemon> {
        self.daemon.upgrade().expect("daemon alive")
    }

    fn git(&self) -> Git {
        Git::new(self.d().shell_env.clone())
    }

    // --- reading ---

    pub fn row(&self, key: &str) -> Result<WorkspaceRow> {
        self.d()
            .store
            .find_workspace(key)?
            .ok_or_else(|| Error::not_found(format!("workspace {key}")))
    }

    /// The workspace's notes folder: in its folder while it lives, moved to the archive's once it
    /// is archived (or being archived, or its cleanup failed after the move).
    pub(crate) fn notes_dir(&self, row: &WorkspaceRow) -> PathBuf {
        let live = Path::new(&row.path).join(NOTES_DIR);
        let archived = self.d().paths.archive_dir.join(&row.slug);
        let archived_source = matches!(
            row.state,
            WorkspaceState::Archived | WorkspaceState::CleanupFailed | WorkspaceState::Archiving
        );
        if archived_source && archived.exists() {
            archived
        } else {
            live
        }
    }

    pub fn info(&self, row: &WorkspaceRow) -> Result<WorkspaceInfo> {
        let d = self.d();
        let worktrees = d
            .store
            .worktrees_of(&row.id)?
            .into_iter()
            .map(worktree_info)
            .collect();
        let block = d.store.port_block(&row.id)?;
        let chats = d.store.chats_of(&row.id)?;
        let moved_to = crate::cloud_transfer_driver::moved_to(&d, &row.id);
        // Moved: its chats run on that machine, and show what they do there.
        let remote = moved_to
            .as_ref()
            .and_then(|_| d.relay.remote_state(&row.id));
        let section = match &row.section_id {
            Some(id) => d
                .store
                .list_sections()?
                .into_iter()
                .find(|s| &s.id == id)
                .map(|s| s.name),
            None => None,
        };
        let review = d.store.review_day(&row.id)?;
        Ok(WorkspaceInfo {
            id: row.id.clone(),
            slug: row.slug.clone(),
            title: row.title.clone(),
            path: row.path.clone(),
            branch: row.branch.clone(),
            parent_id: row.parent_id.clone(),
            state: row.state,
            activity: remote.as_ref().map_or_else(
                || activity(chats.iter().filter(|c| !c.closed).map(|c| c.status)),
                |r| r.activity,
            ),
            explore: row.explore,
            daily_review_date: review.as_ref().map(|(day, _)| day.clone()),
            weekly_review: review.as_ref().is_some_and(|(_, weekly)| *weekly),
            tickets: row.tickets.clone(),
            worktrees,
            port_base: block.as_ref().map(|b| b.base).unwrap_or(0),
            port_count: block.as_ref().map(|b| b.size).unwrap_or(0),
            created_at: row.created_at.clone(),
            archived_at: row.archived_at.clone(),
            last_error: row.last_error.clone(),
            unread: remote.as_ref().map_or_else(|| row.unread(), |r| r.unread),
            seen_at: remote
                .as_ref()
                .map_or_else(|| row.seen_at.clone(), |r| r.seen_at.clone()),
            pinned: row.pinned,
            position: row.position,
            house_position: row.house_position,
            running_tasks: remote.as_ref().map_or_else(
                || chats.iter().map(|c| d.chats.running_tasks(&c.id)).sum(),
                |r| r.running_tasks,
            ),
            // A moved workspace's board is on its machine; the copy here is the one it left.
            board_progress: match &moved_to {
                Some(_) => remote.as_ref().and_then(|r| r.board_progress),
                None => crate::board::progress(&d, row),
            },
            section_id: section.as_ref().and(row.section_id.clone()),
            section,
            idle_since: moved_to
                .as_ref()
                .and_then(|_| d.idle_reminders.idle_since(&row.id)),
            backup: crate::cloud_workspace_backup::shown(&d, &row.id, moved_to.is_some())
                .map(Box::new),
            failed_setups: crate::setups::failed(
                &d,
                &row.id,
                remote.as_ref().map(|r| r.failed_setups.as_slice()),
            )?,
            relayed_ports: moved_to.is_some().then(|| d.relay.ports(&row.id)),
            moved_to,
        })
    }

    pub fn get(&self, key: &str) -> Result<WorkspaceInfo> {
        self.info(&self.row(key)?)
    }

    /// In the sidebar's order: pinned first, then by section, then the others, each in the user's
    /// order; archived workspaces last, unsectioned.
    pub fn list(&self, include_archived: bool, parent: Option<&str>) -> Result<Vec<WorkspaceInfo>> {
        let d = self.d();
        let parent_id = match parent {
            Some(key) => Some(self.row(key)?.id),
            None => None,
        };
        let sections: HashMap<String, usize> = d
            .store
            .list_sections()?
            .into_iter()
            .enumerate()
            .map(|(i, s)| (s.id, i))
            .collect();
        let mut rows = d.store.list_workspaces()?;
        // The daemon's own (the brands' chats) are never shown as workspaces.
        rows.retain(|row| !d.store.is_internal_workspace(&row.id).unwrap_or(false));
        rows.sort_by_key(|row| {
            let archived = row.state == WorkspaceState::Archived;
            let section = match (&row.section_id, row.pinned || archived) {
                (_, true) => 0,
                (Some(id), false) => sections.get(id).map_or(usize::MAX, |i| i + 1),
                (None, false) => usize::MAX,
            };
            (archived, !row.pinned, section)
        });
        rows.into_iter()
            .filter(|row| include_archived || row.state != WorkspaceState::Archived)
            .filter(|row| parent_id.is_none() || row.parent_id == parent_id)
            .map(|row| self.info(&row))
            .collect()
    }

    /// Names a workspace still waiting for a title after `prompt`: its title, and its folder and
    /// branch while they exist nowhere yet. None when it waits no more or no title came.
    async fn name_from(&self, row: &WorkspaceRow, prompt: &str) -> Option<WorkspaceRow> {
        let d = self.d();
        if !d.store.take_auto_title(&row.id).ok()? {
            return None;
        }
        // The worktrees wait for the name a few seconds at most; a later title is only shown.
        let mut asking = {
            let (d, prompt) = (d.clone(), prompt.to_string());
            tokio::spawn(async move { d.chats.title_for(&prompt).await })
        };
        let title = match tokio::time::timeout(NAMING_WAIT, &mut asking).await {
            Ok(answer) => answer.ok().flatten()?,
            Err(_) => {
                let (d, id) = (d.clone(), row.id.clone());
                tokio::spawn(async move {
                    if let Ok(Some(title)) = asking.await
                        && d.store.set_message_title(&id, &title).unwrap_or(false)
                    {
                        d.workspaces.publish(&id);
                    }
                });
                return None;
            }
        };
        let base = slug::slugify(&title, 40);
        let mut renamed = row.clone();
        renamed.title = Some(title);
        renamed.auto_title = false;
        if !base.is_empty() {
            let workspaces_dir = d.paths.workspaces_dir.clone();
            let slug = slug::unique(&base, |candidate| {
                d.store.slug_exists(candidate).unwrap_or(true)
                    || workspaces_dir.join(candidate).exists()
            });
            // A generated branch follows the name; a chosen one stays.
            if let Some(prefix) = row.branch.strip_suffix(&format!("/{}", row.slug)) {
                renamed.branch = format!("{prefix}/{slug}");
            }
            renamed.path = d.paths.workspace_dir(&slug).to_string_lossy().into_owned();
            renamed.slug = slug;
        }
        // The first message's images are already in the folder: it moves with the name.
        if renamed.path != row.path
            && Path::new(&row.path).exists()
            && let Err(error) = std::fs::rename(&row.path, &renamed.path)
        {
            tracing::warn!(%error, workspace = row.slug, "could not move the workspace folder");
            return None;
        }
        if let Err(error) = d.store.rename_workspace(&renamed) {
            tracing::warn!(%error, workspace = row.slug, "could not name the workspace");
            return None;
        }
        self.publish(&row.id);
        // The title stays its tickets' when they gave it one.
        Some(self.row(&row.id).unwrap_or(renamed))
    }

    /// Turns an exploration into a workspace: a branch per repo from the commit it reads, the
    /// files to copy, a port block and the setup scripts; its chats can write from their next
    /// message, their conversation kept. Refused while one of its agents works, and while a
    /// checkout holds files its commit does not (what the exploration's commands wrote, which
    /// must not slip into the workspace's commits), unless `discard`: the user's say-so to put
    /// each checkout back at its commit first. Its temporary folder goes once its sessions stop.
    pub async fn promote(&self, key: &str, discard: bool) -> Result<WorkspaceInfo> {
        let d = self.d();
        let row = self.row(key)?;
        let _admission = d.execution.admit(&row.id)?;
        if !row.explore {
            return Err(Error::BadRequest(format!(
                "{} is already a workspace",
                row.slug
            )));
        }
        if row.state != WorkspaceState::Ready {
            return Err(Error::BadRequest(format!(
                "{} is not ready; wait until it is",
                row.slug
            )));
        }
        let chats = d.store.chats_of(&row.id)?;
        if chats.iter().any(|chat| {
            matches!(
                chat.status,
                ChatStatus::Working | ChatStatus::NeedsInput | ChatStatus::Starting
            )
        }) {
            return Err(Error::BadRequest(format!(
                "an agent of {} is working; wait for the end of its turn, or stop it",
                row.slug
            )));
        }
        let git = self.git();
        let worktrees: Vec<WorktreeRow> = d
            .store
            .worktrees_of(&row.id)?
            .into_iter()
            .filter(|w| !w.removed && w.origin == WorktreeOrigin::Workspace)
            .collect();
        let leftovers = self.leftovers(&worktrees).await?;
        if !leftovers.is_empty() {
            if !discard {
                return Err(leftovers_refusal(&row.slug, leftovers));
            }
            for left in &leftovers {
                let Some(w) = worktrees.iter().find(|w| w.repo == left.repo) else {
                    continue;
                };
                self.progress(
                    &row.id,
                    format!(
                        "discarding what the exploration left in {}: {}",
                        w.repo,
                        files_line(&left.files)
                    ),
                );
                git.discard_leftovers(Path::new(&w.path))
                    .await
                    .map_err(|e| Error::Internal(e.context(format!("discarding in {}", w.repo))))?;
            }
            // Written again meanwhile (a command still running): nothing is carried over unseen.
            let still = self.leftovers(&worktrees).await?;
            if !still.is_empty() {
                return Err(leftovers_refusal(&row.slug, still));
            }
        }
        // A branch no repo has yet.
        let base = format!("{}/{}", self.branch_prefix().await, row.slug);
        let mut branch = base.clone();
        for n in 2.. {
            let mut taken = false;
            for w in &worktrees {
                taken |= git.branch_exists(Path::new(&w.clone_path), &branch).await;
            }
            if !taken {
                break;
            }
            branch = format!("{base}-{n}");
        }
        let mut switched: Vec<&WorktreeRow> = Vec::new();
        for w in &worktrees {
            if let Err(error) = git
                .run(
                    Path::new(&w.path),
                    &["switch", "-c", &branch, "--end-of-options"],
                )
                .await
            {
                // Back to the exploration as it was.
                for done in switched {
                    let _ = git
                        .run(Path::new(&done.path), &["switch", "--detach"])
                        .await;
                    let _ = git
                        .delete_branch(Path::new(&done.clone_path), &branch)
                        .await;
                }
                return Err(Error::Internal(
                    error.context(format!("branch {branch} in {}", w.repo)),
                ));
            }
            switched.push(w);
        }
        for w in &worktrees {
            d.store.set_worktree_branch(&w.id, &branch)?;
            match self.repo_settings(&w.repo, Path::new(&w.clone_path), Path::new(&w.path)) {
                Ok(settings) => {
                    if let Err(error) = copy_files(
                        &git,
                        Path::new(&w.clone_path),
                        Path::new(&w.path),
                        &settings.files_to_copy,
                    )
                    .await
                    {
                        self.warn(&row.id, format!("files to copy of {}: {error:#}", w.repo));
                    }
                }
                Err(error) => self.warn(&row.id, format!("settings of {}: {error:#}", w.repo)),
            }
        }
        crate::ports::allocate(
            &d.store,
            &row.id,
            &row.id,
            d.settings.get().port_range_start,
            d.settings.get().port_block_size,
        )?;
        d.store.promote_workspace(&row.id, &branch)?;
        if let Err(error) = self.regenerate_config(&row.id) {
            self.warn(&row.id, format!("workspace config: {error:#}"));
        }
        self.progress(&row.id, format!("now a workspace on branch {branch}"));
        d.chats.workspace_promoted(&row.id, &branch).await;
        if let Err(error) = crate::explore_tmp::remove(&d.paths.explore_tmp_root, &row.id) {
            self.warn(
                &row.id,
                format!("the exploration's temporary folder: {error}"),
            );
        }
        self.start_setup_scripts(&row.id, None)?;
        self.publish(&row.id);
        self.info(&self.row(&row.id)?)
    }

    /// Keeps a workspace at the top of the sidebar, or lets it go back in its place.
    pub fn pin(&self, key: &str, pinned: bool) -> Result<WorkspaceInfo> {
        let row = self.row(key)?;
        self.d().store.set_workspace_pinned(&row.id, pinned)?;
        self.publish(&row.id);
        self.info(&self.row(&row.id)?)
    }

    /// Moves a workspace in the sidebar: above `before`, or last of its group, among the pinned
    /// workspaces or the others of `section` (id or name; none: the "Workspaces" list). A pinned
    /// workspace keeps its section. Only top-level workspaces move; children follow their parent.
    pub fn move_to(
        &self,
        key: &str,
        before: Option<&str>,
        pinned: bool,
        section: Option<&str>,
    ) -> Result<WorkspaceInfo> {
        let d = self.d();
        let row = self.row(key)?;
        let before = before.map(|b| self.row(b)).transpose()?.map(|b| b.id);
        let section = if pinned {
            row.section_id.clone()
        } else {
            section
                .map(|s| crate::sections::resolve(&d, s))
                .transpose()?
                .map(|s| {
                    self.check_section_repos(&row, &s)?;
                    Ok::<_, Error>(s)
                })
                .transpose()?
                .map(|s| s.id)
        };
        if before.as_deref() == Some(row.id.as_str()) {
            return self.info(&row);
        }
        let rows = d.store.list_workspaces()?;
        let group = sidebar_group(&rows, pinned, section.as_deref());
        if before
            .as_deref()
            .is_some_and(|b| !group.iter().any(|(id, _)| id == b))
        {
            return Err(Error::BadRequest(
                "a workspace moves above another one of the same group, shown in the sidebar"
                    .into(),
            ));
        }
        let renumbered = d.store.move_workspace(
            &row.id,
            &group,
            before.as_deref(),
            pinned,
            section.as_deref(),
        )?;
        // Its children follow it into the section.
        if row.section_id != section {
            d.store.set_workspace_section(&row.id, section.as_deref())?;
        }
        let moved_children = row.section_id != section;
        for other in rows.iter().filter(|r| r.id != row.id) {
            if renumbered || (moved_children && other.parent_id.as_deref() == Some(&row.id)) {
                self.publish(&other.id);
            }
        }
        self.publish(&row.id);
        self.info(&self.row(&row.id)?)
    }

    /// Moves a workspace's house in the Office before `before`'s, or last. Every live workspace
    /// is numbered (sub-workspaces too, which keep their order beside their house), so that the
    /// order no longer depends on when they were made.
    pub fn move_house(
        &self,
        key: &str,
        before: Option<&str>,
        by_house: fn(&WorkspaceRow, &WorkspaceRow) -> std::cmp::Ordering,
    ) -> Result<WorkspaceInfo> {
        let d = self.d();
        let row = self.row(key)?;
        let before = before.map(|b| self.row(b)).transpose()?.map(|b| b.id);
        if before.as_deref() == Some(row.id.as_str()) {
            return self.info(&row);
        }
        let mut rows = d.store.list_workspaces()?;
        rows.retain(|r| matches!(r.state, WorkspaceState::Creating | WorkspaceState::Ready));
        rows.sort_by(by_house);
        let order = crate::chats::moved_before(
            rows.iter().map(|r| r.id.clone()).collect(),
            &row.id,
            before.as_deref(),
        );
        d.store.order_houses(&order)?;
        for (i, id) in order.iter().enumerate() {
            let was = rows
                .iter()
                .find(|r| &r.id == id)
                .and_then(|r| r.house_position);
            if was != Some(i as u32) {
                self.publish(id);
            }
        }
        self.info(&self.row(&row.id)?)
    }

    /// Files a workspace in a section (id or name), or in none: on top of it when the workspace
    /// is shown among the others; a pinned one stays pinned, its section kept for when it is
    /// unpinned. Its children follow it.
    pub fn set_section(&self, key: &str, section: Option<&str>) -> Result<WorkspaceInfo> {
        let d = self.d();
        let row = self.row(key)?;
        let section = section
            .map(|s| crate::sections::resolve(&d, s))
            .transpose()?;
        let section_id = section.as_ref().map(|s| s.id.as_str());
        let rows = d.store.list_workspaces()?;
        let top_level = sidebar_group(&rows, false, row.section_id.as_deref())
            .iter()
            .any(|(id, _)| *id == row.id);
        if top_level {
            let group = sidebar_group(&rows, false, section_id);
            let first = group.iter().map(|(id, _)| id).find(|id| **id != row.id);
            return self.move_to(&row.id, first.map(String::as_str), false, section_id);
        }
        if let Some(section) = &section {
            self.check_section_repos(&row, section)?;
        }
        d.store.set_workspace_section(&row.id, section_id)?;
        for child in rows
            .iter()
            .filter(|r| r.parent_id.as_deref() == Some(&row.id))
        {
            self.publish(&child.id);
        }
        self.publish(&row.id);
        self.info(&self.row(&row.id)?)
    }

    pub(crate) fn check_section_repos(
        &self,
        row: &WorkspaceRow,
        section: &SectionInfo,
    ) -> Result<()> {
        let Some(repos) = section.repos.as_ref().filter(|repos| !repos.is_empty()) else {
            return Ok(());
        };
        if row.section_id.as_deref() == Some(&section.id) {
            return Ok(());
        }
        if row.state == WorkspaceState::Creating {
            return Err(Error::Conflict(format!(
                "{} is still being created; move it to {} once its repos are ready",
                row.slug, section.name
            )));
        }
        let d = self.d();
        let worktrees: Vec<_> = d
            .store
            .worktrees_of(&row.id)?
            .into_iter()
            .filter(|w| w.origin == WorktreeOrigin::Workspace && !w.removed)
            .collect();
        if repos.len() != worktrees.len()
            || !repos.iter().all(|repo| {
                worktrees.iter().any(|w| {
                    w.repo.eq_ignore_ascii_case(repo_folder(repo))
                        && d.repos.clone_matches(Path::new(&w.clone_path), repo)
                })
            })
        {
            return Err(crate::sections::repo_mismatch(section));
        }
        Ok(())
    }

    /// Shows a workspace as unread again, as when a chat of it finishes.
    pub fn mark_unread(&self, key: &str) -> Result<WorkspaceInfo> {
        let row = self.row(key)?;
        self.d().store.set_workspace_attention(&row.id)?;
        self.publish(&row.id);
        self.info(&self.row(&row.id)?)
    }

    pub fn rename(&self, key: &str, title: &str) -> Result<WorkspaceInfo> {
        let d = self.d();
        let row = self.row(key)?;
        let _admission = d.execution.admit(&row.id)?;
        let title: String = title.split_whitespace().collect::<Vec<_>>().join(" ");
        let title = (!title.is_empty() && title != row.slug)
            .then(|| title.chars().take(120).collect::<String>());
        d.store.set_workspace_title(&row.id, title.as_deref())?;
        self.publish(&row.id);
        self.info(&self.row(&row.id)?)
    }

    /// Publishes the workspace's current state to registry subscribers.
    pub fn publish(&self, id: &str) {
        let d = self.d();
        if d.store.is_internal_workspace(id).unwrap_or(false) {
            return;
        }
        match d
            .store
            .find_workspace(id)
            .map(|row| row.map(|r| self.info(&r)))
        {
            Ok(Some(Ok(workspace))) => {
                d.events
                    .registry(RegistryEvent::WorkspaceUpserted { workspace });
            }
            Ok(_) => {}
            Err(error) => tracing::warn!(%error, "could not publish workspace {id}"),
        }
    }

    pub(crate) fn set_state(
        &self,
        id: &str,
        state: WorkspaceState,
        error: Option<String>,
    ) -> Result<()> {
        let d = self.d();
        d.store.set_workspace_state(id, state, error.as_deref())?;
        d.events
            .workspace(id, WorkspaceEvent::StateChanged { state, error });
        self.publish(id);
        Ok(())
    }

    pub fn progress(&self, id: &str, message: impl Into<String>) {
        self.d().events.workspace(
            id,
            WorkspaceEvent::Progress {
                message: message.into(),
            },
        );
    }

    pub fn warn(&self, id: &str, message: impl Into<String>) {
        let message = message.into();
        tracing::warn!(workspace = id, "{message}");
        self.d()
            .events
            .workspace(id, WorkspaceEvent::Warning { message });
    }

    // --- creation ---

    pub async fn create(&self, mut params: CreateWorkspaceParams) -> Result<CreateWorkspaceResult> {
        if params.parent.is_some() && (params.section.is_some() || params.section_choice.is_some())
        {
            return Err(Error::BadRequest(
                "a child workspace uses its parent's section".into(),
            ));
        }
        if let Some(key) = params.section.take() {
            if params.section_choice.is_some() {
                return Err(Error::BadRequest(
                    "choose section or section_choice, not both".into(),
                ));
            }
            let section = crate::sections::resolve(&self.d(), &key)?;
            if params.repos.is_empty() && !params.no_repos {
                params.repos = section.repos.ok_or_else(|| {
                    Error::BadRequest(format!(
                        "{} has no default repos: pick repos or edit the section",
                        section.name
                    ))
                })?;
            }
            params.section_choice = Some(Box::new(SectionChoice::Section { id: section.id }));
        }
        if let Some(SectionChoice::New { name, repos }) = params.section_choice.as_deref_mut() {
            *name = crate::sections::clean_name(name)?;
            check_repo_refs(self.d().settings.get().forge, repos)?;
        }
        self.create_for_review(params, None, None).await
    }

    /// The workspace the daemon keeps for `purpose` in `path`, made the first time: an exploration
    /// without repos, ready at once, that no list, event or search shows the user.
    pub(crate) async fn internal(
        &self,
        purpose: &str,
        path: &Path,
        title: &str,
    ) -> Result<WorkspaceRow> {
        static MAKING: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
        let _making = MAKING.lock().await;
        let d = self.d();
        if let Some(id) = d.store.internal_workspace(purpose)? {
            let row = self.row(&id)?;
            if row.state == WorkspaceState::Ready {
                return Ok(row);
            }
            // Archived or stranded by hand (the CLI reaches it by id): made again.
            self.rollback(&row).await;
            d.store.delete_workspace(&row.id)?;
        }
        let store = d.store.clone();
        let slug = slug::unique(&format!("chauffeur-{purpose}"), |candidate| {
            store.slug_exists(candidate).unwrap_or(true)
        });
        let row = WorkspaceRow {
            id: uuid::Uuid::now_v7().to_string(),
            slug,
            path: path.to_string_lossy().into_owned(),
            branch: String::new(),
            parent_id: None,
            state: WorkspaceState::Creating,
            tickets: Vec::new(),
            created_at: now(),
            archived_at: None,
            last_error: None,
            attention_at: None,
            seen_at: None,
            explore: true,
            auto_title: false,
            pinned: false,
            position: 0.0,
            title: Some(title.to_string()),
            title_source: Some(TitleSource::User),
            section_id: None,
            house_position: None,
        };
        d.store.insert_internal_workspace(&row, purpose)?;
        if let Err(error) = self.populate(&row, &[]).await {
            let _ = d.store.delete_workspace(&row.id);
            return Err(error);
        }
        d.store
            .set_workspace_state(&row.id, WorkspaceState::Ready, None)?;
        self.row(&row.id)
    }

    /// Claims what the workspace is for (a daily or weekly review, a code subject's fix)
    /// atomically with its insertion, filed in `section`.
    pub(crate) async fn create_for_review(
        &self,
        mut params: CreateWorkspaceParams,
        claim: Option<crate::store::Claim<'_>>,
        section: Option<String>,
    ) -> Result<CreateWorkspaceResult> {
        let d = self.d();
        let mut shared = match params.workspace_share.as_deref() {
            Some(url) => Some(d.workspace_shares.read_copy(url).await?),
            None => None,
        };
        if params
            .name
            .as_deref()
            .is_none_or(|name| name.trim().is_empty())
            && let Some(copy) = &shared
        {
            params.name = Some(format!("{} (fork)", copy.snapshot.title));
        }
        // They reach the workspace's CLAUDE.md and AGENTS.md, and name its folder and branch.
        params.tickets = params
            .tickets
            .iter()
            .filter(|t| !t.trim().is_empty())
            .map(|t| crate::linear::ticket_identifier(t))
            .collect::<Result<_>>()?;
        // Before a milestone's issues and parents' sub-issues join them.
        let picked_tickets = params.tickets.len();
        if let Some(milestone) = params.milestone.clone().filter(|m| !m.trim().is_empty()) {
            if !d.settings.get().linear_enabled {
                return Err(Error::Unavailable(
                    "Linear is turned off in the settings".into(),
                ));
            }
            params
                .tickets
                .extend(d.linear.milestone_issues(&milestone).await?);
        }
        if params.explore && params.parent.is_some() {
            return Err(Error::BadRequest(
                "an exploration cannot be a child workspace".into(),
            ));
        }
        if params.explore
            && params
                .branch
                .as_deref()
                .is_some_and(|b| !b.trim().is_empty())
        {
            return Err(Error::BadRequest(
                "an exploration has no branch: each repo is checked out at its base branch".into(),
            ));
        }
        let (tickets, issues, ticket_warnings) = self.fetch_tickets(&params.tickets).await;
        if params.no_repos && !params.repos.is_empty() {
            return Err(Error::BadRequest(
                "choose repos or no_repos, not both".into(),
            ));
        }
        // A review whose day has no repo left still has conversations to read.
        let review = matches!(claim, Some(crate::store::Claim::Review(..)));
        if params.no_repos && params.chat_kind != Some(ChatKind::Design) && !review {
            return Err(Error::BadRequest(
                "only a design can be created without repos: pick at least one repo".into(),
            ));
        }
        let mut repo_names = if params.no_repos {
            Vec::new()
        } else if params.repos.is_empty() {
            // The default set, plus the repos the tickets name in their `## Repo` section.
            let known = d.repos.known_names_loaded(&d.shell_env).await?;
            let settings = d.settings.get();
            let mut names = settings.default_repos.clone();
            for issue in &issues {
                names.extend(
                    issue
                        .issue
                        .repos
                        .iter()
                        .map(|repo| settings.current_repo(repo))
                        .filter(|repo| known.is_empty() || known.contains(repo)),
                );
            }
            names
        } else {
            params.repos.clone()
        };
        d.repos.before_cloning(&mut repo_names, &d.shell_env).await;
        dedup(&mut repo_names);
        if repo_names.is_empty() && !params.no_repos {
            return Err(Error::BadRequest(
                "pick at least one repo (no default repos are configured)".into(),
            ));
        }
        check_repo_refs(self.d().settings.get().forge, &repo_names)?;

        let parent = match &params.parent {
            Some(key) => Some(self.check_parent(key)?),
            None => None,
        };
        let mut route = match &parent {
            Some(parent) => Box::pin(self.apply_child_model(&parent.id, &mut params)).await?,
            None => ModelRoute::Ordinary,
        };
        // Read before anything exists: a link that cannot be read refuses the creation.
        let design = match &params.design {
            Some(design) => Some(self.read_design(design).await?),
            None => None,
        };

        let single_ticket = naming_ticket(picked_tickets, &tickets);
        let named = params.name.as_deref().is_some_and(|n| !n.trim().is_empty());
        // Neither a name nor a ticket: the name is generated, then the first message names the
        // workspace (its folder and branch too when it comes with the creation, see name_from).
        let unnamed = !named && single_ticket.is_none();
        // The name shown: the one given, else the first ticket picked's title (filled when Linear
        // reads it, if it could not now).
        let (title, title_source) = if named {
            (None, Some(TitleSource::User))
        } else {
            match ticket_title(&tickets).filter(|_| picked_tickets > 0) {
                Some(title) => (Some(title.to_string()), Some(TitleSource::Ticket)),
                None => (None, None),
            }
        };
        let base_slug = slug::workspace_slug(
            params.name.as_deref(),
            single_ticket.map(|t| (t.identifier.as_str(), t.title.as_deref())),
        );
        let store = d.store.clone();
        let workspaces_dir = d.paths.workspaces_dir.clone();
        let slug = slug::unique(&base_slug, |candidate| {
            store.slug_exists(candidate).unwrap_or(true) || workspaces_dir.join(candidate).exists()
        });
        let linear_branch = single_ticket
            .and_then(|t| issues.iter().find(|i| i.issue.identifier == t.identifier))
            .and_then(|i| i.issue.branch_name.clone());
        let branch = match params.branch.clone().filter(|b| !b.trim().is_empty()) {
            _ if params.explore => String::new(),
            Some(branch) => branch,
            None => match (&parent, single_ticket) {
                // Children follow implement-ticket's convention: `<ID>/<title>`.
                (Some(_), Some(ticket)) => match &ticket.title {
                    Some(title) => format!("{}/{}", ticket.identifier, slug::slugify(title, 50)),
                    None => ticket.identifier.clone(),
                },
                (None, Some(_)) if linear_branch.is_some() => linear_branch.clone().unwrap(),
                _ => format!("{}/{}", self.branch_prefix().await, slug),
            },
        };
        // Chosen or derived from a ticket id given on the command line: checked before any git
        // command sees it.
        if !params.explore {
            validate_branch_name(&branch).map_err(|error| match error {
                Error::BadRequest(message) => {
                    Error::BadRequestWith(message, serde_json::json!({ "field": "branch" }))
                }
                other => other,
            })?;
            self.check_branch_free(&branch, &repo_names).await?;
        }
        let row = WorkspaceRow {
            id: uuid::Uuid::now_v7().to_string(),
            slug: slug.clone(),
            path: d.paths.workspace_dir(&slug).to_string_lossy().into_owned(),
            branch,
            parent_id: parent.as_ref().map(|p| p.id.clone()),
            state: WorkspaceState::Creating,
            tickets: tickets.clone(),
            created_at: now(),
            archived_at: None,
            last_error: None,
            attention_at: None,
            seen_at: None,
            explore: params.explore,
            auto_title: unnamed,
            pinned: false,
            position: 0.0,
            title,
            title_source,
            // Given as it is inserted, below.
            section_id: None,
            house_position: None,
        };
        let made_section =
            d.store
                .insert_placed_workspace(&row, claim, |sections| match (&parent, section) {
                    // Children follow their parent; the daemon files its own workspaces.
                    (Some(parent), _) => Ok(Place::In(parent.section_id.clone())),
                    (None, Some(section)) => Ok(Place::In(Some(section))),
                    (None, None) => {
                        self.place(sections, params.section_choice.as_deref(), &repo_names)
                    }
                })?;
        // The sidebar knows the section before the workspace in it.
        if made_section {
            let _ = crate::sections::publish(&d);
        }
        self.publish(&row.id);
        for warning in ticket_warnings {
            self.warn(&row.id, warning);
        }
        // The design's chat comes first, so that the first prompt names its folder; its files
        // follow once the workspace's folder exists.
        // A new design from an imported one (Design in the creation dialog): that design's chat
        // is the first chat, with the first prompt, the model and the images; no second one.
        let design_first = design.is_some() && params.chat_kind == Some(ChatKind::Design);
        let mut first_made_chat = None;
        let design = match design {
            Some((title, source)) => {
                let mut chat_params = CreateChatParams {
                    workspace: row.id.clone(),
                    kind: Some(ChatKind::Design),
                    title: Some(title.clone()),
                    ..CreateChatParams::default()
                };
                if design_first {
                    chat_params.agent = params.agent;
                    chat_params.model = params.model.clone();
                    chat_params.effort = params.effort.clone();
                    chat_params.fast = params.fast;
                    chat_params.ultracode = params.ultracode;
                }
                let created = d.chats.create(chat_params).await;
                match created {
                    Ok(chat) => {
                        let prompt = with_design(
                            params.prompt.as_deref(),
                            &title,
                            &design_folder(&row.path, &chat.id),
                        );
                        if design_first {
                            let has_prompt = params
                                .prompt
                                .as_deref()
                                .is_some_and(|p| !p.trim().is_empty());
                            params.prompt = None;
                            params.chat_kind = None;
                            let images = params.images.take().unwrap_or_default();
                            let starts_agent = !matches!(&source, DesignSource::Claude(_))
                                || has_prompt
                                || !images.is_empty();
                            if let Err(error) = d.chats.hold_first(
                                &chat,
                                starts_agent.then_some(prompt),
                                &images,
                                std::mem::take(&mut route),
                            ) {
                                return Err(self.abandon(&row, error).await);
                            }
                            first_made_chat = Some(chat.clone());
                        } else {
                            params.prompt = Some(prompt);
                        }
                        Some((chat, source))
                    }
                    Err(error) => return Err(self.abandon(&row, error).await),
                }
            }
            None => None,
        };
        // A share of one chat imported with a first message: the message continues that chat
        // instead of opening a second one beside it.
        let has_first_message = params
            .prompt
            .as_deref()
            .is_some_and(|p| !p.trim().is_empty())
            || params.images.as_ref().is_some_and(|i| !i.is_empty());
        if has_first_message
            && params.chat_kind != Some(ChatKind::Design)
            && let Some((source, history, owner)) =
                shared.as_mut().and_then(|copy| copy.take_single())
        {
            let chat_params = CreateChatParams {
                workspace: row.id.clone(),
                agent: params.agent.or(Some(source.agent)),
                model: params.model.clone(),
                effort: params.effort.clone(),
                fast: params.fast,
                ultracode: params.ultracode,
                permission_mode: params.permission_mode,
                title: source.title,
                ..Default::default()
            };
            let prompt = params.prompt.take().unwrap_or_default();
            let images = params.images.take().unwrap_or_default();
            let imported =
                d.workspace_shares
                    .import_chat(chat_params, &history, source.kind, &owner);
            let continued = match imported.await {
                Ok(chat) => d
                    .chats
                    .hold_first(&chat, Some(prompt), &images, std::mem::take(&mut route))
                    .map(|()| chat),
                Err(error) => Err(error),
            };
            match continued {
                Ok(chat) => first_made_chat = Some(chat),
                Err(error) => return Err(self.abandon(&row, error).await),
            }
        }

        let mut job = Creation {
            route,
            shared,
            row: row.clone(),
            params,
            repo_names,
            tickets,
            issues,
            parent,
            design,
        };
        if job.params.background {
            // The first message shows in its chat at once; the agent gets it once the workspace
            // is ready (see ChatManager::workspace_ready).
            let chat = match self.first_chat(&job) {
                Some(params) => match d
                    .chats
                    .create_first(params, std::mem::take(&mut job.route))
                    .await
                {
                    Ok(chat) => Some(chat),
                    Err(error) => return Err(self.abandon(&row, error).await),
                },
                None => first_made_chat,
            };
            // Read before the creation goes on: one that fails at once takes the workspace away,
            // and the caller learns it from the events, not from a missing workspace here.
            let workspace = self.get(&row.id)?;
            let daemon = d.clone();
            tokio::spawn(async move {
                if let Err(error) = daemon.workspaces.finish_create(job).await {
                    tracing::warn!(%error, "background creation failed");
                }
            });
            return Ok(CreateWorkspaceResult { workspace, chat });
        }
        let chat = self.finish_create(job).await?.or(first_made_chat);
        Ok(CreateWorkspaceResult {
            workspace: self.get(&row.id)?,
            chat,
        })
    }

    /// Where a new top-level workspace of `repo_names` goes in the sidebar: as the user chose;
    /// without a choice, or once the section chosen is deleted, in the first one with exactly
    /// these repos.
    fn place(
        &self,
        sections: &[SectionInfo],
        choice: Option<&SectionChoice>,
        repo_names: &[String],
    ) -> Result<Place> {
        let d = self.d();
        let repo_set = |repos: &[String]| -> HashSet<String> {
            repos
                .iter()
                .map(|repo| d.repos.section_repo_key(repo).to_ascii_lowercase())
                .collect()
        };
        let wanted = repo_set(repo_names);
        let matches = |s: &SectionInfo| {
            s.repos.as_ref().is_some_and(|repos| {
                !repos.is_empty() && repos.len() == repo_names.len() && repo_set(repos) == wanted
            })
        };
        let takes = |s: &SectionInfo| {
            let any = s.repos.as_ref().is_none_or(|repos| repos.is_empty());
            if any || matches(s) {
                Ok(())
            } else {
                Err(crate::sections::repo_mismatch(s))
            }
        };
        let there = match choice {
            Some(SectionChoice::None) => return Ok(Place::In(None)),
            Some(SectionChoice::Section { id }) => sections.iter().find(|s| s.id == *id),
            Some(SectionChoice::New { name, .. }) => {
                sections.iter().find(|s| crate::sections::is_named(s, name))
            }
            None => None,
        };
        if let Some(section) = there {
            takes(section)?;
            return Ok(Place::In(Some(section.id.clone())));
        }
        if let Some(SectionChoice::New { name, repos }) = choice {
            let section = SectionInfo {
                id: uuid::Uuid::now_v7().to_string(),
                name: name.clone(),
                folded: false,
                repos: Some(repos.clone()),
                reviews: None,
            };
            takes(&section)?;
            return Ok(Place::New(section));
        }
        let matching = sections.iter().find(|s| matches(s));
        Ok(Place::In(matching.map(|s| s.id.clone())))
    }

    /// Worktrees, config, setup, Linear and the first chat of a workspace just inserted.
    async fn finish_create(&self, job: Creation) -> Result<Option<ChatInfo>> {
        let d = self.d();
        let Creation {
            route,
            shared,
            row,
            params,
            repo_names,
            tickets,
            issues,
            parent,
            design,
        } = job;
        // Named after its first message before anything of it exists on disk, the repos being
        // fetched meanwhile.
        let row = match params.prompt.as_deref().filter(|p| !p.trim().is_empty()) {
            Some(prompt) => {
                let (named, ()) = tokio::join!(
                    self.name_from(&row, prompt),
                    self.prefetch(&row, &repo_names)
                );
                named.unwrap_or(row)
            }
            None => row,
        };
        if let Err(error) = self.populate(&row, &repo_names).await {
            self.rollback(&row).await;
            // The full chain: "worktree of alpha: git worktree add failed …", not just the context.
            let message = error.to_rpc().message;
            // Whoever follows the creation learns why it failed; then nothing of it is kept, so
            // the same name can be used again.
            d.events.workspace(
                &row.id,
                WorkspaceEvent::StateChanged {
                    state: WorkspaceState::Archived,
                    error: Some(message.clone()),
                },
            );
            self.forget(&row);
            d.events.registry(RegistryEvent::WorkspaceRemoved {
                workspace_id: row.id.clone(),
                slug: row.slug.clone(),
                error: Some(message),
            });
            return Err(error);
        }
        if let Some(shared) = shared
            && let Err(error) = d.workspace_shares.copy_into(&row, shared).await
        {
            return Err(self.abandon(&row, error).await);
        }
        if let Some(parent) = &parent {
            self.attach_tickets(&parent.id, &tickets)?;
        }
        // Before any agent starts: the first one reads it at once. A copy that fails leaves the
        // design chat empty and says so, the workspace goes on.
        if let Some((chat, source)) = design
            && let Err(error) = self.copy_design(&row, &chat, &source).await
        {
            if matches!(source, DesignSource::Claude(_)) {
                return Err(self.abandon(&row, error).await);
            }
            self.warn(&row.id, format!("could not copy the design: {error}"));
        }
        self.write_ticket_briefing(&row, &issues);
        self.set_state(&row.id, WorkspaceState::Ready, None)?;
        // An exploration runs nothing and starts no ticket.
        if !row.explore {
            self.start_setup_scripts(&row.id, None)?;
        }
        // The chats opened meanwhile (the first one, in the background) start their agents.
        d.chats.workspace_ready(&row.id).await;
        if d.settings.get().linear_start_tickets && !row.explore {
            for details in issues.iter().filter(|i| {
                params
                    .tickets
                    .iter()
                    .any(|t| t.eq_ignore_ascii_case(&i.issue.identifier))
            }) {
                match d.linear.start(details).await {
                    Ok(Some(updated_at)) => {
                        self.stamp_ticket(&row.id, &details.issue.identifier, updated_at)
                            .await;
                        self.progress(
                            &row.id,
                            format!("{} moved to In Progress", details.issue.identifier),
                        )
                    }
                    Ok(None) => {}
                    Err(error) => self.warn(
                        &row.id,
                        format!("could not start {}: {error}", details.issue.identifier),
                    ),
                }
            }
        }

        // A creation waited on starts its first chat now.
        if params.background {
            return Ok(None);
        }
        let chat = match first_chat_params(&row.id, &params) {
            Some(chat) => Some(d.chats.create_first(chat, route).await?),
            None => None,
        };
        Ok(chat)
    }

    fn first_chat(&self, job: &Creation) -> Option<CreateChatParams> {
        first_chat_params(&job.row.id, &job.params)
    }

    /// A creation given up before its folder was made: nothing of it is kept.
    pub(crate) async fn abandon(&self, row: &WorkspaceRow, error: Error) -> Error {
        let d = self.d();
        self.rollback(row).await;
        self.forget(row);
        d.events.registry(RegistryEvent::WorkspaceRemoved {
            workspace_id: row.id.clone(),
            slug: row.slug.clone(),
            error: Some(error.to_string()),
        });
        error
    }

    /// Nothing is kept of a creation that failed, the section made with it included. The sidebar
    /// learns of that one before the workspace goes: the form that comes back with the error
    /// finds its name free.
    fn forget(&self, row: &WorkspaceRow) {
        let d = self.d();
        match d.store.delete_workspace(&row.id) {
            Ok(true) => {
                let _ = crate::sections::publish(&d);
            }
            Ok(false) => {}
            Err(error) => {
                tracing::error!(%error, workspace = row.id, "could not forget a failed creation");
            }
        }
        // Once its chats are gone: a chat opened later cannot hold a first message any more.
        d.chats.forget_creation(&row.id);
    }

    /// At daemon start: a creation or a restore the previous daemon did not finish stays
    /// `creating` for good (its task went with it, and a `creating` workspace cannot be archived).
    /// A creation is given up like a failed one, so its name can be used again; a restore leaves
    /// the workspace archived for another try.
    ///
    /// An archive cut short stays `archiving` for good too, refused by any other archive, its
    /// parent's included: it is given back `cleanup_failed`, to archive again.
    pub fn recover_after_restart(&self) {
        let d = self.d();
        let rows = match d.store.list_workspaces() {
            Ok(rows) => rows,
            Err(error) => {
                tracing::error!(%error, "could not look for unfinished creations and archives");
                return;
            }
        };
        for row in rows
            .iter()
            .filter(|row| row.state == WorkspaceState::Archiving)
        {
            tracing::warn!(
                workspace = row.slug,
                "giving back an archive the last daemon left"
            );
            let _ = self.set_state(
                &row.id,
                WorkspaceState::CleanupFailed,
                Some("archive interrupted when Chauffeur stopped: archive it again".into()),
            );
        }
        let stranded: Vec<WorkspaceRow> = rows
            .into_iter()
            .filter(|row| row.state == WorkspaceState::Creating)
            .collect();
        if stranded.is_empty() {
            return;
        }
        tokio::spawn(async move {
            for row in stranded {
                tracing::warn!(
                    workspace = row.slug,
                    "giving up a creation the last daemon left"
                );
                if row.archived_at.is_some() {
                    let _ = d.workspaces.set_state(
                        &row.id,
                        WorkspaceState::CleanupFailed,
                        Some("restore interrupted when Chauffeur stopped: restore it again".into()),
                    );
                    // The chats opened meanwhile, read-only with the others.
                    d.chats.close_workspace(&row.id).await;
                } else {
                    d.workspaces
                        .abandon(
                            &row,
                            Error::Unavailable(format!(
                                "Chauffeur stopped before {} was ready: create it again",
                                row.slug
                            )),
                        )
                        .await;
                }
            }
        });
    }

    /// The design picked for a new workspace, read: its title and where its files come from.
    async fn read_design(&self, design: &WorkspaceDesign) -> Result<(String, DesignSource)> {
        let d = self.d();
        match design {
            WorkspaceDesign::Claude { url } => {
                let imported = crate::claude_artifact::read(&d, url).await?;
                Ok((
                    imported.preview.title.clone(),
                    DesignSource::Claude(Box::new(imported)),
                ))
            }
            WorkspaceDesign::Share { url } => {
                let share = d.shares.read(url).await?;
                Ok((
                    share.snapshot.title.clone(),
                    DesignSource::Share(Box::new(share)),
                ))
            }
            WorkspaceDesign::Chat { chat } => {
                let chat = d.chats.resolve(chat)?;
                if chat.kind != ChatKind::Design {
                    return Err(Error::BadRequest(format!(
                        "{} is not a design chat",
                        chat.title.as_deref().unwrap_or(&chat.id)
                    )));
                }
                let workspace = self.row(&chat.workspace_id)?;
                let dir =
                    crate::design::design_dir(&workspace.path, &chat.id).map_err(|error| {
                        Error::Internal(anyhow::anyhow!("the design folder: {error}"))
                    })?;
                let title = chat.title.unwrap_or_else(|| "Design".into());
                Ok((title, DesignSource::Folder(PathBuf::from(dir))))
            }
        }
    }

    async fn copy_design(
        &self,
        row: &WorkspaceRow,
        chat: &ChatInfo,
        source: &DesignSource,
    ) -> Result<()> {
        let dir = crate::design::design_dir(&row.path, &chat.id)
            .map_err(|error| Error::Internal(anyhow::anyhow!("the design folder: {error}")))?;
        let dir = Path::new(&dir);
        let left_out = match source {
            DesignSource::Claude(imported) => {
                imported.write(dir)?;
                imported.left_out
            }
            DesignSource::Share(share) => self.d().shares.copy(share, dir).await?,
            DesignSource::Folder(from) => return crate::design::copy(from, dir),
        };
        crate::imported::tell(&self.d(), chat, left_out);
        Ok(())
    }

    /// Reads the tickets from Linear: titles and urls for the refs, sub-issues of parent tickets
    /// attached too. Without Linear (no key, offline) the identifiers are kept as given.
    async fn fetch_tickets(
        &self,
        identifiers: &[String],
    ) -> (
        Vec<TicketRef>,
        Vec<crate::linear::IssueDetails>,
        Vec<String>,
    ) {
        let d = self.d();
        let mut refs: Vec<TicketRef> = Vec::new();
        let mut details = Vec::new();
        let mut warnings = Vec::new();
        if identifiers.is_empty() {
            return (refs, details, warnings);
        }
        let configured = d.settings.get().linear_enabled && d.linear.is_configured();
        if d.settings.get().linear_enabled && !configured {
            warnings.push(
                "Linear is not configured (`chauffeur linear login`): tickets are attached by identifier only"
                    .to_string(),
            );
        }
        for identifier in identifiers {
            let identifier = identifier.trim().to_uppercase();
            if identifier.is_empty() || refs.iter().any(|t| t.identifier == identifier) {
                continue;
            }
            let fetched = if configured {
                match d.linear.issue(&identifier).await {
                    Ok(issue) => Some(issue),
                    Err(error) => {
                        warnings.push(format!("{identifier}: {error}"));
                        None
                    }
                }
            } else {
                None
            };
            match fetched {
                Some(issue) => {
                    refs.push(TicketRef {
                        identifier: issue.issue.identifier.clone(),
                        title: Some(issue.issue.title.clone()),
                        url: Some(issue.issue.url.clone()),
                        updated_at: issue.updated_at.clone(),
                    });
                    for child in &issue.issue.children {
                        if !refs.iter().any(|t| t.identifier == child.identifier) {
                            refs.push(child.clone());
                        }
                    }
                    details.push(issue);
                }
                None => refs.push(TicketRef {
                    identifier,
                    title: None,
                    url: None,
                    updated_at: None,
                }),
            }
        }
        (refs, details, warnings)
    }

    /// Writes the tickets' briefing to the notes folder, where agents read it.
    fn write_ticket_briefing(&self, row: &WorkspaceRow, issues: &[crate::linear::IssueDetails]) {
        if issues.is_empty() {
            return;
        }
        let path = PathBuf::from(&row.path).join(NOTES_DIR).join("tickets.md");
        if let Err(error) = std::fs::write(&path, crate::linear::briefing(issues)) {
            self.warn(
                &row.id,
                format!("could not write {}: {error}", path.display()),
            );
        }
    }

    async fn apply_child_model(
        &self,
        parent_id: &str,
        params: &mut CreateWorkspaceParams,
    ) -> Result<ModelRoute> {
        let d = self.d();
        let settings = d.settings.get();
        let children = &settings.child_models;
        if !children.enabled || params.agent.is_some() || params.model.is_some() {
            return Ok(ModelRoute::Ordinary);
        }
        let chat = params
            .parent_chat_id
            .as_deref()
            .map(|id| d.store.chat(id))
            .transpose()?
            .flatten()
            .filter(|chat| chat.workspace_id == parent_id);
        let rule = match chat {
            Some(chat) => d.models.child_rule(&d, &children.rules, &chat).await,
            None => None,
        };
        let (primary, fallbacks) = if let Some(rule) = rule {
            (
                LoadoutEntry {
                    agent: rule.child_agent,
                    model: rule.child_model.clone(),
                    effort: rule.effort.clone(),
                    fast: rule.fast.unwrap_or(false),
                },
                rule.fallbacks.as_deref(),
            )
        } else if let Some(default) = &children.default {
            (default.clone(), children.fallbacks.as_deref())
        } else {
            return Ok(ModelRoute::Ordinary);
        };
        let mut choices = vec![primary];
        choices.extend(fallbacks.unwrap_or_default().iter().cloned());
        let (at, route) = match d.models.first_available(&d, &choices, &[]).await {
            Ok(found) => (
                found.at,
                ModelRoute::Selected(crate::models::used(&found.name, &found.passed)),
            ),
            Err(why) => (
                0,
                ModelRoute::Unavailable(format!(
                    "No child model is available ({}). Choose another model, then try again.",
                    why.join(", ")
                )),
            ),
        };
        let entry = choices.swap_remove(at);
        params.agent = Some(entry.agent);
        params.model = Some(entry.model);
        params.effort = params.effort.take().or(entry.effort);
        params.fast = params.fast.or(Some(entry.fast));
        Ok(route)
    }

    fn check_parent(&self, key: &str) -> Result<WorkspaceRow> {
        let parent = self.row(key)?;
        read_only(&parent, "it starts no child workspace")?;
        if parent.state != WorkspaceState::Ready {
            return Err(Error::Conflict(format!(
                "parent workspace {} is {}",
                parent.slug,
                parent.state.as_str()
            )));
        }
        if parent.parent_id.is_some() {
            return Err(Error::Conflict(format!(
                "{} is itself a child workspace: children cannot have children",
                parent.slug
            )));
        }
        Ok(parent)
    }

    pub(crate) fn attach_tickets(&self, workspace_id: &str, tickets: &[TicketRef]) -> Result<()> {
        if tickets.is_empty() {
            return Ok(());
        }
        let d = self.d();
        let row = self.row(workspace_id)?;
        let mut merged = row.tickets.clone();
        for ticket in tickets {
            if !merged.iter().any(|t| t.identifier == ticket.identifier) {
                merged.push(ticket.clone());
            }
        }
        d.store.set_workspace_tickets(workspace_id, &merged)?;
        d.store.take_ticket_title(workspace_id, &merged)?;
        self.publish(workspace_id);
        Ok(())
    }

    /// Records Linear's `updatedAt` after Chauffeur itself changed the ticket (its move to In
    /// Progress), so that its own write never reads as a change the agents have not seen. Under
    /// the workspace's ticket lock, taken again after the Linear call: an edit of the tickets
    /// meanwhile is read here, never overwritten by a list read before it.
    async fn stamp_ticket(&self, workspace_id: &str, identifier: &str, updated_at: String) {
        if updated_at.is_empty() {
            return;
        }
        let d = self.d();
        let lock = self.ticket_lock(workspace_id);
        let _guard = lock.lock().await;
        let stamped = (|| -> Result<()> {
            let mut tickets = self.row(workspace_id)?.tickets;
            let Some(ticket) = tickets.iter_mut().find(|t| t.identifier == identifier) else {
                return Ok(());
            };
            ticket.updated_at = Some(updated_at);
            d.store.set_workspace_tickets(workspace_id, &tickets)?;
            self.publish(workspace_id);
            Ok(())
        })();
        if let Err(error) = stamped {
            tracing::warn!(%error, identifier, "could not record the ticket's last change");
        }
    }

    fn ticket_lock(&self, workspace_id: &str) -> Arc<tokio::sync::Mutex<()>> {
        self.ticket_locks
            .lock()
            .unwrap()
            .entry(workspace_id.to_string())
            .or_default()
            .clone()
    }

    /// Replaces a workspace's tickets with `identifiers`, all read from Linear again (the same list
    /// refreshes them): their refs, the agents' briefing and the generated config. A ticket newly
    /// attached is moved to In Progress as at creation. The agents' idle sessions close, so that
    /// their next message resumes them with the new briefing.
    pub async fn set_tickets(&self, key: &str, identifiers: &[String]) -> Result<SetTicketsResult> {
        let d = self.d();
        let row = self.row(key)?;
        let _admission = d.execution.admit(&row.id)?;
        if row.state != WorkspaceState::Ready {
            return Err(Error::Conflict(format!(
                "{} is {}",
                row.slug,
                row.state.as_str()
            )));
        }
        let mut requested: Vec<String> = Vec::new();
        for identifier in identifiers {
            let identifier = crate::linear::ticket_identifier(identifier)?;
            if !requested.contains(&identifier) {
                requested.push(identifier);
            }
        }
        let lock = self.ticket_lock(&row.id);
        let guard = lock.lock().await;
        let row = self.row(&row.id)?;
        let mut update = self.update_tickets(&row, &requested, TICKETS_FETCH).await?;
        drop(guard);
        if update.changed {
            d.chats.briefing_changed(&row.id, true).await;
        }
        // As at creation: only what the user attaches, never in an exploration.
        if d.settings.get().linear_start_tickets && !row.explore {
            for details in &update.attached {
                match d.linear.start(details).await {
                    Ok(Some(updated_at)) => {
                        self.stamp_ticket(&row.id, &details.issue.identifier, updated_at)
                            .await;
                        self.progress(
                            &row.id,
                            format!("{} moved to In Progress", details.issue.identifier),
                        )
                    }
                    Ok(None) => {}
                    Err(error) => {
                        let warning =
                            format!("could not start {}: {error}", details.issue.identifier);
                        self.warn(&row.id, warning.clone());
                        update.warnings.push(warning);
                    }
                }
            }
        }
        Ok(SetTicketsResult {
            workspace: self.get(&row.id)?,
            warnings: update.warnings,
        })
    }

    /// Before an agent session starts: reads from Linear, within a few seconds, the tickets of a
    /// workspace whose briefing is missing or that Linear never described (Linear failed or was
    /// off when they were attached). Never twice for a briefing already written. Returns the
    /// tickets still unread, and why.
    pub async fn ensure_briefing(&self, workspace_id: &str) -> Option<UnreadTickets> {
        let d = self.d();
        let lock = self.ticket_lock(workspace_id);
        let guard = lock.lock().await;
        let row = self.row(workspace_id).ok()?;
        let unread = unread_tickets(&row);
        if unread.is_empty() {
            return None;
        }
        let settings = d.settings.get();
        let reason = if !settings.linear_enabled {
            "Linear is turned off in the settings".to_string()
        } else if !d.linear.is_configured() {
            "no Linear API key: save one in Settings › Connections › Linear tickets, or run `chauffeur linear login`"
                .to_string()
        } else {
            let identifiers: Vec<String> =
                row.tickets.iter().map(|t| t.identifier.clone()).collect();
            let update = self
                .update_tickets(&row, &identifiers, BRIEFING_FETCH)
                .await;
            let row = self.row(workspace_id).ok()?;
            drop(guard);
            if update.as_ref().is_ok_and(|u| u.changed) {
                d.chats.briefing_changed(workspace_id, false).await;
            }
            let tickets = unread_tickets(&row);
            if tickets.is_empty() {
                return None;
            }
            let reason = match update {
                Ok(u) if !u.warnings.is_empty() => u.warnings.join("; "),
                Ok(_) => "Linear did not describe them".to_string(),
                Err(error) => error.to_string(),
            };
            return Some(UnreadTickets { tickets, reason });
        };
        Some(UnreadTickets {
            tickets: unread,
            reason,
        })
    }

    /// Reads `requested` from Linear and makes them the workspace's tickets: refs in the store,
    /// briefing in the notes folder (none when Linear described no ticket), generated config. A
    /// ticket Linear does not return keeps what was known of it. The caller holds the ticket lock.
    async fn update_tickets(
        &self,
        row: &WorkspaceRow,
        requested: &[String],
        limit: Duration,
    ) -> Result<TicketsUpdate> {
        let d = self.d();
        let old = &row.tickets;
        let was_attached = |id: &str| old.iter().any(|t| t.identifier == id);
        let mut warnings = Vec::new();
        if !requested.is_empty() && !d.settings.get().linear_enabled {
            warnings.push(
                "Linear is turned off in the settings: tickets are attached by identifier only"
                    .to_string(),
            );
        }
        let (mut refs, details, fetch_warnings) =
            match tokio::time::timeout(limit, self.fetch_tickets(requested)).await {
                Ok(fetched) => fetched,
                Err(_) => (
                    requested
                        .iter()
                        .map(|identifier| TicketRef {
                            identifier: identifier.clone(),
                            title: None,
                            url: None,
                            updated_at: None,
                        })
                        .collect(),
                    Vec::new(),
                    vec![format!(
                        "Linear did not answer within {} s",
                        limit.as_secs()
                    )],
                ),
            };
        warnings.extend(fetch_warnings);
        // The sub-issues of a ticket already attached stay only while asked for: removing one
        // sticks.
        let dropped: HashSet<String> = details
            .iter()
            .filter(|d| was_attached(&d.issue.identifier))
            .flat_map(|d| d.issue.children.iter().map(|c| c.identifier.clone()))
            .filter(|id| !requested.contains(id))
            .collect();
        refs.retain(|t| !dropped.contains(&t.identifier));

        // A ticket Linear did not describe keeps its title and its part of the briefing.
        let path = PathBuf::from(&row.path).join(NOTES_DIR).join("tickets.md");
        let before = std::fs::read_to_string(&path).ok();
        let old_ids: Vec<String> = old.iter().map(|t| t.identifier.clone()).collect();
        let previous = before
            .as_deref()
            .map(|text| crate::linear::briefing_sections(text, &old_ids))
            .unwrap_or_default();
        let mut sections = Vec::new();
        for ticket in &mut refs {
            match details
                .iter()
                .find(|d| d.issue.identifier == ticket.identifier)
            {
                Some(fetched) => sections.push(crate::linear::briefing_section(fetched)),
                None => {
                    if ticket.title.is_none()
                        && let Some(known) = old.iter().find(|t| t.identifier == ticket.identifier)
                    {
                        *ticket = known.clone();
                    }
                    if let Some(section) = previous.get(&ticket.identifier) {
                        sections.push(section.clone());
                    }
                }
            }
        }
        let after = (!sections.is_empty()).then(|| crate::linear::briefing_of(&sections));
        if after != before {
            let written = match &after {
                Some(text) => std::fs::create_dir_all(PathBuf::from(&row.path).join(NOTES_DIR))
                    .and_then(|()| std::fs::write(&path, text)),
                None => std::fs::remove_file(&path),
            };
            if let Err(error) = written {
                warnings.push(format!("could not write {}: {error}", path.display()));
            }
        }
        let refs_changed = refs != *old;
        d.store.set_workspace_tickets(&row.id, &refs)?;
        d.store.take_ticket_title(&row.id, &refs)?;
        if refs_changed && let Err(error) = self.regenerate_config(&row.id) {
            warnings.push(format!("workspace config: {error:#}"));
        }
        for warning in &warnings {
            self.warn(&row.id, warning.clone());
        }
        self.publish(&row.id);
        let attached = details
            .into_iter()
            .filter(|d| {
                requested.contains(&d.issue.identifier) && !was_attached(&d.issue.identifier)
            })
            .collect();
        Ok(TicketsUpdate {
            warnings,
            attached,
            changed: refs_changed || after != before,
        })
    }

    pub(crate) async fn branch_prefix(&self) -> String {
        let prefix = self.d().settings.get().branch_prefix.clone();
        if !prefix.is_empty() {
            return prefix;
        }
        self.github_login()
            .await
            .unwrap_or_else(|| "chauffeur".into())
    }

    /// The user's login on the forge, the branch prefix when none is set: GitHub's, asked of `gh`
    /// once, or on a GitLab installation the username `glab` is signed in as there.
    pub async fn github_login(&self) -> Option<String> {
        let d = self.d();
        let settings = d.settings.get();
        if settings.forge == Forge::Gitlab {
            return crate::gitlab::login(&d, &settings.gitlab_host).await;
        }
        if let Ok(Some(login)) = d.store.kv_get("gh_login") {
            return Some(login);
        }
        let mut gh = tokio::process::Command::new("gh");
        gh.args(["api", "user", "--jq", ".login"])
            .env_clear()
            .envs(d.shell_env.vars());
        let login = crate::github::cli_output(&mut gh)
            .await
            .ok()
            .filter(|o| o.status.success())
            .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
            .filter(|l| !l.is_empty())?;
        let _ = d.store.kv_set("gh_login", &login);
        Some(login)
    }

    /// Creates the folder, the port block and one worktree per repo, then the generated config.
    async fn populate(&self, row: &WorkspaceRow, repo_names: &[String]) -> Result<()> {
        let d = self.d();
        let root = PathBuf::from(&row.path);
        std::fs::create_dir_all(root.join(NOTES_DIR))?;
        // An exploration runs no server: no ports.
        if !row.explore {
            crate::ports::allocate(
                &d.store,
                &row.id,
                &row.id,
                d.settings.get().port_range_start,
                d.settings.get().port_block_size,
            )?;
        }
        let targets: Vec<(&String, PathBuf)> = repo_names
            .iter()
            .map(|name| (name, root.join(repo_folder(name))))
            .collect();
        let results = futures_util::future::join_all(targets.iter().map(|(name, path)| {
            self.add_worktree(
                row,
                name,
                path,
                &row.branch,
                None,
                WorktreeOrigin::Workspace,
                None,
            )
        }))
        .await;
        let made = results.into_iter().collect::<Result<Vec<_>>>()?;
        // Made side by side, they finish in any order: listed (the app, CLAUDE.md, the repo whose
        // memory chats read) in the order asked.
        let ids: Vec<&str> = made.iter().map(|w| w.id.as_str()).collect();
        d.store.date_worktrees_in_order(&ids, chrono::Utc::now())?;
        self.regenerate_config(&row.id)?;
        Ok(())
    }

    /// Fetches each repo's base branch, ahead of its worktree (while the workspace is named).
    async fn prefetch(&self, row: &WorkspaceRow, repo_names: &[String]) {
        let d = self.d();
        let git = self.git();
        futures_util::future::join_all(repo_names.iter().map(|name| {
            let (d, git) = (&d, &git);
            async move {
                let Ok(repo) = d.repos.resolve(name, git, &d.shell_env).await else {
                    return;
                };
                let lock = d.repos.lock_for(&repo.clone_path);
                let _guard = lock.lock().await;
                self.progress(&row.id, format!("fetching {}", repo.name));
                let remote = git.base_remote(&repo.clone_path).await;
                if git
                    .fetch(&repo.clone_path, &remote, &repo.default_branch)
                    .await
                    .is_ok()
                {
                    self.mark_fetched(&repo.clone_path);
                }
            }
        }))
        .await;
    }

    fn fetched_lately(&self, clone: &Path) -> bool {
        let fetched = self.fetched.lock().unwrap();
        fetched
            .get(clone)
            .is_some_and(|at| at.elapsed() < FETCH_FRESH)
    }

    fn mark_fetched(&self, clone: &Path) {
        self.fetched
            .lock()
            .unwrap()
            .insert(clone.to_path_buf(), Instant::now());
    }

    /// Creates one worktree, records it and copies the repo's files to copy into it.
    /// Refuses, before anything exists, a branch another worktree of a picked repo's clone has
    /// checked out (git would refuse it mid-creation), suggesting the first free `<branch>-N`.
    /// A branch that only exists, here or on origin, is taken as is: resuming a PR's branch.
    async fn check_branch_free(&self, branch: &str, repos: &[String]) -> Result<()> {
        let d = self.d();
        let git = self.git();
        let mut taken: HashSet<String> = HashSet::new();
        let mut holder = None;
        for repo in repos {
            let Some(clone) = d.repos.existing_clone(repo) else {
                continue;
            };
            let Ok(entries) = git.worktree_list(&clone).await else {
                continue;
            };
            for entry in entries.into_iter().filter(|e| !e.prunable) {
                if let Some(checked_out) = entry.branch {
                    if checked_out == branch && holder.is_none() {
                        holder = Some((repo.clone(), entry.path.clone()));
                    }
                    taken.insert(checked_out);
                }
            }
        }
        let Some((repo, path)) = holder else {
            return Ok(());
        };
        let suggestion = free_branch(branch, &taken);
        Err(Error::ConflictWith(
            format!(
                "Branch {branch} is already checked out in {repo}, at {}. Pick another name, e.g. {suggestion}.",
                path.display()
            ),
            serde_json::json!({ "field": "branch", "suggestion": suggestion }),
        ))
    }

    #[allow(clippy::too_many_arguments)]
    async fn add_worktree(
        &self,
        row: &WorkspaceRow,
        repo_name: &str,
        path: &Path,
        branch: &str,
        start: Option<String>,
        origin: WorktreeOrigin,
        group: Option<String>,
    ) -> Result<WorktreeRow> {
        let d = self.d();
        let git = self.git();
        // A repo the workspace has: the clone its worktree came from, whoever owns the repo.
        let had =
            d.store.worktrees_of(&row.id)?.into_iter().find(|w| {
                !w.removed && w.origin == WorktreeOrigin::Workspace && w.repo == repo_name
            });
        let repo: ResolvedRepo = match had {
            Some(w) => ResolvedRepo {
                full_name: w.repo.clone(),
                name: w.repo,
                clone_path: PathBuf::from(w.clone_path),
                default_branch: w.base_branch,
            },
            None => d.repos.resolve(repo_name, &git, &d.shell_env).await?,
        };
        let lock = d.repos.lock_for(&repo.clone_path);
        let _guard = lock.lock().await;
        let base_remote = git.base_remote(&repo.clone_path).await;
        if !self.fetched_lately(&repo.clone_path) {
            self.fetch_base(
                &row.id,
                &repo.clone_path,
                &repo.name,
                &base_remote,
                &repo.default_branch,
            )
            .await;
        }
        if row.explore {
            return self
                .add_explore_worktree(row, &repo, &base_remote, path)
                .await;
        }
        let start = match start {
            Some(start) => start,
            // An existing remote branch (resuming a PR): start the local branch from it, on
            // origin, where branches are pushed (a fork's own).
            None if !git.branch_exists(&repo.clone_path, branch).await
                && git.fetch(&repo.clone_path, "origin", branch).await.is_ok()
                && git
                    .rev_parse(&repo.clone_path, &format!("origin/{branch}"))
                    .await
                    .is_ok() =>
            {
                format!("origin/{branch}")
            }
            None => {
                let remote = format!("{base_remote}/{}", repo.default_branch);
                if git.rev_parse(&repo.clone_path, &remote).await.is_ok() {
                    remote
                } else {
                    repo.default_branch.clone()
                }
            }
        };
        self.progress(&row.id, format!("creating the {} worktree", repo.name));
        let created_branch = git
            .worktree_add(&repo.clone_path, path, branch, &start)
            .await
            .map_err(|e| Error::Internal(e.context(format!("worktree of {}", repo.name))))?;
        let base_commit = git.rev_parse(path, "HEAD").await.ok();
        let worktree = WorktreeRow {
            id: uuid::Uuid::now_v7().to_string(),
            workspace_id: row.id.clone(),
            repo: repo.name.clone(),
            clone_path: repo.clone_path.to_string_lossy().into_owned(),
            path: path.to_string_lossy().into_owned(),
            branch: branch.to_string(),
            base_branch: repo.default_branch.clone(),
            base_commit,
            origin,
            group,
            removed: false,
            snapshot_ref: None,
            created_at: now(),
            created_branch,
        };
        d.store.insert_worktree(&worktree)?;
        d.events.workspace(
            &row.id,
            WorkspaceEvent::WorktreeAdded {
                worktree: worktree_info(worktree.clone()),
            },
        );
        match self.repo_settings(&repo.name, &repo.clone_path, path) {
            Ok(settings) => {
                if let Err(error) =
                    copy_files(&git, &repo.clone_path, path, &settings.files_to_copy).await
                {
                    self.warn(
                        &row.id,
                        format!("files to copy of {}: {error:#}", repo.name),
                    );
                }
            }
            Err(error) => self.warn(&row.id, format!("settings of {}: {error:#}", repo.name)),
        }
        Ok(worktree)
    }

    /// Whether an exploration's folder is as Chauffeur made it: its checkouts at the commit they
    /// were made on and holding nothing more, no file beside them, no process left inside. Its
    /// archive keeps nothing of all that.
    pub(crate) async fn untouched(&self, id: &str) -> Result<bool> {
        /// What the Finder leaves in a folder it showed.
        const FINDER: &str = ".DS_Store";
        let d = self.d();
        let root = PathBuf::from(d.workspaces.row(id)?.path);
        let mut worktrees = d.store.worktrees_of(id)?;
        worktrees.retain(|w| !w.removed);
        for entry in std::fs::read_dir(&root)? {
            let entry = entry?;
            let name = entry.file_name();
            let known = [NOTES_DIR, FINDER]
                .iter()
                .chain(&crate::cloud_workspace_package::GENERATED)
                .any(|known| name == *known);
            if !known && !worktrees.iter().any(|w| Path::new(&w.path) == entry.path()) {
                return Ok(false);
            }
        }
        let git = self.git();
        for w in &worktrees {
            let head = git.rev_parse(Path::new(&w.path), "HEAD").await?;
            if w.base_commit.as_deref() != Some(head.trim()) {
                return Ok(false);
            }
        }
        let clean = self.leftovers(&worktrees).await?.iter().all(|repo| {
            repo.files.iter().all(|file| {
                Path::new(file)
                    .file_name()
                    .is_some_and(|name| name == FINDER)
            })
        });
        // Processes name their folder with its links resolved.
        let root = root.canonicalize()?;
        Ok(clean && procs::processes_inside(&root).await.is_empty())
    }

    /// What each checkout holds beyond its commit, for the repos that hold anything.
    async fn leftovers(&self, worktrees: &[WorktreeRow]) -> Result<Vec<RepoLeftovers>> {
        let git = self.git();
        let mut repos = Vec::new();
        for w in worktrees {
            let files = git
                .leftovers(Path::new(&w.path))
                .await
                .map_err(|e| Error::Internal(e.context(format!("status of {}", w.repo))))?;
            if !files.is_empty() {
                repos.push(RepoLeftovers {
                    repo: w.repo.clone(),
                    files,
                });
            }
        }
        Ok(repos)
    }

    /// An exploration's checkout: the base branch as just fetched, detached, without the files to
    /// copy (`.env`…): nothing is meant to run there.
    async fn add_explore_worktree(
        &self,
        row: &WorkspaceRow,
        repo: &ResolvedRepo,
        base_remote: &str,
        path: &Path,
    ) -> Result<WorktreeRow> {
        let d = self.d();
        self.progress(
            &row.id,
            format!("checking out {} at {}", repo.name, repo.default_branch),
        );
        let base_commit = self
            .checkout_base_detached(&repo.clone_path, path, base_remote, &repo.default_branch)
            .await
            .map_err(|e| Error::Internal(e.context(format!("checkout of {}", repo.name))))?;
        let worktree = WorktreeRow {
            id: uuid::Uuid::now_v7().to_string(),
            workspace_id: row.id.clone(),
            repo: repo.name.clone(),
            clone_path: repo.clone_path.to_string_lossy().into_owned(),
            path: path.to_string_lossy().into_owned(),
            branch: String::new(),
            base_branch: repo.default_branch.clone(),
            base_commit,
            origin: WorktreeOrigin::Workspace,
            group: None,
            removed: false,
            snapshot_ref: None,
            created_at: now(),
            // Detached: an exploration's checkout makes no branch.
            created_branch: false,
        };
        d.store.insert_worktree(&worktree)?;
        d.events.workspace(
            &row.id,
            WorkspaceEvent::WorktreeAdded {
                worktree: worktree_info(worktree.clone()),
            },
        );
        Ok(worktree)
    }

    /// Fetches a clone's base `branch`; a failure is said, the local state used. One with no remote
    /// is up to date as it is.
    async fn fetch_base(
        &self,
        workspace: &str,
        clone: &Path,
        repo: &str,
        remote: &str,
        branch: &str,
    ) {
        if !self.git().has_remote(clone, remote).await {
            return;
        }
        self.progress(workspace, format!("fetching {repo}"));
        match self.git().fetch(clone, remote, branch).await {
            Ok(_) => self.mark_fetched(clone),
            Err(error) => self.warn(
                workspace,
                format!("could not fetch {repo}, using the local state: {error:#}"),
            ),
        }
    }

    /// Checks a clone's base branch out at `path`, detached, as its remote has it when known: an
    /// exploration's checkout. Returns the commit checked out.
    async fn checkout_base_detached(
        &self,
        clone: &Path,
        path: &Path,
        remote: &str,
        base: &str,
    ) -> anyhow::Result<Option<String>> {
        let git = self.git();
        let remote = format!("{remote}/{base}");
        let start = match git.rev_parse(clone, &remote).await {
            Ok(_) => remote,
            Err(_) => base.to_string(),
        };
        git.worktree_add_detached(clone, path, &start).await?;
        Ok(git.rev_parse(path, "HEAD").await.ok())
    }

    async fn rollback(&self, row: &WorkspaceRow) {
        let d = self.d();
        let git = self.git();
        for worktree in d.store.worktrees_of(&row.id).unwrap_or_default() {
            let _ = git
                .worktree_remove(Path::new(&worktree.clone_path), Path::new(&worktree.path))
                .await;
            // A branch that was there before (the user's, an import's) stays.
            if worktree.created_branch {
                let _ = git
                    .delete_branch(Path::new(&worktree.clone_path), &worktree.branch)
                    .await;
            }
            let _ = d.store.set_worktree_removed(&worktree.id, true, None);
        }
        let _ = std::fs::remove_dir_all(&row.path);
        let _ = d.store.release_port_blocks(&row.id);
    }

    /// Port blocks of this machine for a workspace that arrived from another: its own and each of
    /// its agent worktree groups' (their setup scripts get `CHAUFFEUR_PORT` from them), kept when
    /// it had them (a workspace coming back). An exploration runs no server: no ports.
    pub fn allocate_arrived_ports(&self, workspace_id: &str) -> Result<()> {
        let d = self.d();
        let row = self.row(workspace_id)?;
        if row.explore {
            return Ok(());
        }
        let settings = d.settings.get();
        let mut owners = vec![port_owner(&row.id, None)];
        for worktree in d.store.worktrees_of(&row.id)? {
            if worktree.removed {
                continue;
            }
            let owner = port_owner(&row.id, worktree.group.as_deref());
            if !owners.contains(&owner) {
                owners.push(owner);
            }
        }
        for owner in owners {
            crate::ports::allocate(
                &d.store,
                &owner,
                &row.id,
                settings.port_range_start,
                settings.port_block_size,
            )?;
        }
        Ok(())
    }

    /// The workspace's repos as its generated config reads them: their worktrees, clones and whether
    /// each clone's local Claude settings are read.
    pub fn config_repos(&self, workspace_id: &str) -> Result<Vec<genconfig::RepoEntry>> {
        let d = self.d();
        let settings = d.settings.get();
        Ok(d.store
            .worktrees_of(workspace_id)?
            .into_iter()
            .filter(|w| !w.removed && w.origin == WorktreeOrigin::Workspace)
            .map(|w| genconfig::RepoEntry {
                read_clone_local_settings: settings.clone_local_claude_settings_of(&w.repo),
                repo: w.repo,
                path: PathBuf::from(w.path),
                clone_path: Some(PathBuf::from(w.clone_path)),
                base_branch: w.base_branch,
            })
            .collect())
    }

    /// Rewrites CLAUDE.md, AGENTS.md, `.claude/settings.json` and `.mcp.json` at the root.
    pub fn regenerate_config(&self, workspace_id: &str) -> Result<()> {
        let d = self.d();
        let row = self.row(workspace_id)?;
        let repos = self.config_repos(&row.id)?;
        let block = d.store.port_block(&row.id)?;
        let parent_slug = match &row.parent_id {
            Some(parent) => d.store.find_workspace(parent)?.map(|p| p.slug),
            None => None,
        };
        let cli = cli_path();
        let written = genconfig::write(&genconfig::WorkspaceConfig {
            slug: &row.slug,
            branch: &row.branch,
            root: Path::new(&row.path),
            repos: &repos,
            tickets: &row.tickets,
            port_base: block.as_ref().map(|b| b.base).unwrap_or(0),
            port_count: block.as_ref().map(|b| b.size).unwrap_or(0),
            parent_slug: parent_slug.as_deref(),
            cli: &cli,
            explore: row.explore,
        })?;
        for warning in written.warnings {
            self.warn(&row.id, warning);
        }
        self.announce_local_settings(&row.id, &written.notices);
        Ok(())
    }

    /// Says each repo's local-settings notice the first time, then again only when it changes:
    /// what was last said is kept per workspace and repo in the store, across restarts, even while
    /// a repo has nothing to say (a clone's file caught mid-write would otherwise be said again).
    /// A store error says it again rather than never.
    fn announce_local_settings(&self, workspace: &str, notices: &[genconfig::LocalSettingsNotice]) {
        let store = &self.d().store;
        for notice in notices {
            let key = format!("{LOCAL_SETTINGS_NOTICE_KEY}{workspace}:{}", notice.repo);
            let said = store.kv_get(&key).unwrap_or_else(|error| {
                tracing::warn!(%error, key, "could not read the last local-settings notice");
                None
            });
            if said.as_deref() == Some(notice.message.as_str()) {
                continue;
            }
            self.warn(workspace, notice.message.clone());
            if let Err(error) = store.kv_set(&key, &notice.message) {
                tracing::warn!(%error, key, "could not keep the local-settings notice");
            }
        }
    }

    /// A repo's settings, the user's `[repos.<name>.scripts]` included.
    pub(crate) fn repo_settings(
        &self,
        repo: &str,
        clone: &Path,
        worktree: &Path,
    ) -> anyhow::Result<RepoSettings> {
        let settings = self.d().settings.get();
        let user = settings.repos.get(repo).and_then(|o| o.scripts.as_ref());
        RepoSettings::load(clone, worktree, user)
    }

    // --- environment ---

    /// The user's `[repos.<name>.env]`, but for the variables Chauffeur sets itself.
    fn user_env(&self, repo: &str) -> Vec<(String, String)> {
        let settings = self.d().settings.get();
        settings
            .repos
            .get(repo)
            .map(|o| {
                o.env
                    .0
                    .iter()
                    .filter(|(name, _)| {
                        *name != "PATH"
                            && !name.starts_with("CHAUFFEUR_")
                            && !name.starts_with("CONDUCTOR_")
                    })
                    .map(|(name, value)| (name.clone(), value.clone()))
                    .collect()
            })
            .unwrap_or_default()
    }

    /// Where each of `worktrees` is, by the names its repo had, then by the one it has, which wins.
    pub(crate) fn repo_paths(&self, worktrees: &[WorktreeRow]) -> BTreeMap<String, String> {
        let settings = self.d().settings.get();
        let mut paths = BTreeMap::new();
        for w in worktrees {
            for was in settings.renames.former(&w.repo) {
                paths.insert(repo_path_var(was), w.path.clone());
            }
        }
        let has = |w: &WorktreeRow| (repo_path_var(&w.repo), w.path.clone());
        paths.extend(worktrees.iter().map(has));
        paths
    }

    /// The variables that say which branch each repo starts from, as its clone knows it
    /// (`origin/main`, `upstream/main` in a fork's).
    pub(crate) async fn repo_bases(
        &self,
        repos: &[genconfig::RepoEntry],
    ) -> BTreeMap<String, String> {
        let git = self.git();
        let mut bases = BTreeMap::new();
        for repo in repos {
            let name = format!("CHAUFFEUR_REPO_BASE_{}", variable(&repo.repo));
            let remote = git.base_remote(&repo.path).await;
            bases.insert(name, format!("{remote}/{}", repo.base_branch));
        }
        bases
    }

    /// Variables of a script running in `worktree`. Conductor's names are set too, so that
    /// repos still configured for Conductor keep working.
    pub fn script_env(
        &self,
        row: &WorkspaceRow,
        worktree: &WorktreeRow,
    ) -> Result<BTreeMap<String, String>> {
        let d = self.d();
        let owner = port_owner(&row.id, worktree.group.as_deref());
        let block = d.store.port_block(&owner)?;
        let mut env = self.agent_env(row, false)?;
        // Its own repo's variables win over another repo's of the same name.
        env.extend(self.user_env(&worktree.repo));
        let port = block.map(|b| b.base).unwrap_or(0).to_string();
        let siblings = d
            .store
            .worktrees_of(&row.id)?
            .into_iter()
            .filter(|w| !w.removed && w.group == worktree.group);
        env.extend(self.repo_paths(&siblings.collect::<Vec<_>>()));
        env.insert("CHAUFFEUR_PORT".into(), port.clone());
        env.insert("CHAUFFEUR_REPO".into(), worktree.repo.clone());
        env.insert("CHAUFFEUR_REPO_PATH".into(), worktree.path.clone());
        env.insert("CHAUFFEUR_ROOT_PATH".into(), worktree.clone_path.clone());
        env.insert(
            "CHAUFFEUR_DEFAULT_BRANCH".into(),
            worktree.base_branch.clone(),
        );
        env.insert("CONDUCTOR_WORKSPACE_ID".into(), row.id.clone());
        env.insert("CONDUCTOR_WORKSPACE_NAME".into(), row.slug.clone());
        env.insert("CONDUCTOR_WORKSPACE_PATH".into(), worktree.path.clone());
        env.insert("CONDUCTOR_ROOT_PATH".into(), worktree.clone_path.clone());
        env.insert(
            "CONDUCTOR_DEFAULT_BRANCH".into(),
            worktree.base_branch.clone(),
        );
        env.insert("CONDUCTOR_PORT".into(), port);
        env.insert("CONDUCTOR_IS_LOCAL".into(), "1".into());
        Ok(env)
    }

    /// Variables of an agent session (and its tools) in the workspace.
    /// `confined`: a design chat's agent, which writes its own folder only, gets the CLI no
    /// more than an exploration's.
    pub fn agent_env(
        &self,
        row: &WorkspaceRow,
        confined: bool,
    ) -> Result<BTreeMap<String, String>> {
        let d = self.d();
        let block = d.store.port_block(&row.id)?;
        let mut env = BTreeMap::new();
        for worktree in d.store.worktrees_of(&row.id)? {
            if !worktree.removed && worktree.origin == WorktreeOrigin::Workspace {
                env.extend(self.user_env(&worktree.repo));
            }
        }
        let without_cli = row.explore || confined;
        // The `chauffeur` CLI an agent runs must reach this daemon, whatever its home. Not in an
        // exploration or a design chat: its agent has nothing to ask the daemon, and with the CLI
        // it could create a workspace that edits, or promote its own (the daemon cannot tell who
        // calls it).
        if !without_cli {
            env.insert(
                "CHAUFFEUR_HOME".into(),
                d.paths.home.to_string_lossy().into_owned(),
            );
        }
        env.insert("CHAUFFEUR_WORKSPACE_ID".into(), row.id.clone());
        env.insert("CHAUFFEUR_WORKSPACE_NAME".into(), row.slug.clone());
        env.insert("CHAUFFEUR_WORKSPACE_PATH".into(), row.path.clone());
        if row.explore {
            env.insert("CHAUFFEUR_EXPLORE".into(), "1".into());
        }
        if let Some(block) = block {
            env.insert("CHAUFFEUR_PORT".into(), block.base.to_string());
            env.insert("CHAUFFEUR_PORT_COUNT".into(), block.size.to_string());
        }
        let mut own = d.store.worktrees_of(&row.id)?;
        own.retain(|w| !w.removed && w.origin == WorktreeOrigin::Workspace);
        env.extend(self.repo_paths(&own));
        let base_path = d.shell_env.vars().get("PATH").cloned().unwrap_or_default();
        if without_cli {
            env.insert("PATH".into(), base_path);
        } else {
            let cli_dir = cli_path()
                .parent()
                .map(|p| p.to_string_lossy().into_owned())
                .unwrap_or_default();
            env.insert("PATH".into(), format!("{cli_dir}:{base_path}"));
        }
        Ok(env)
    }

    // --- scripts ---

    /// Starts the setup script of every live worktree (of one group when given), in background.
    /// Starts the setup script of every worktree of a workspace that arrived by transfer, as
    /// for a new workspace; returns the names of those started.
    pub(crate) fn start_arrived_setup(&self, workspace_id: &str) -> Result<Vec<String>> {
        let mut groups: Vec<Option<String>> = self
            .d()
            .store
            .worktrees_of(workspace_id)?
            .into_iter()
            .filter(|w| !w.removed)
            .map(|w| w.group)
            .collect();
        groups.sort();
        groups.dedup();
        let mut started = Vec::new();
        for group in groups {
            started.extend(self.start_setup_scripts(workspace_id, group.as_deref())?);
        }
        Ok(started)
    }

    fn start_setup_scripts(&self, workspace_id: &str, group: Option<&str>) -> Result<Vec<String>> {
        let d = self.d();
        let row = self.row(workspace_id)?;
        let mut started = Vec::new();
        // An exploration runs none, whether it was made here or arrived.
        if row.explore {
            return Ok(started);
        }
        for worktree in d.store.worktrees_of(workspace_id)? {
            if worktree.removed || worktree.group.as_deref() != group {
                continue;
            }
            let settings = self
                .repo_settings(
                    &worktree.repo,
                    Path::new(&worktree.clone_path),
                    Path::new(&worktree.path),
                )
                .unwrap_or_default();
            let Some(command) = settings.setup else {
                continue;
            };
            let name = group.map_or_else(
                || format!("setup {}", worktree.repo),
                |group| format!("setup {} ({group})", worktree.repo),
            );
            started.push(name.clone());
            if let Err(error) = self.start_setup(&row, &worktree, name, command) {
                self.warn(
                    workspace_id,
                    format!("setup of {}: {error:#}", worktree.repo),
                );
            }
        }
        Ok(started)
    }

    /// Starts a worktree's setup, unless it runs already, and keeps how it ends.
    fn start_setup(
        &self,
        row: &WorkspaceRow,
        worktree: &WorktreeRow,
        name: String,
        command: String,
    ) -> Result<ProcessInfo> {
        let d = self.d();
        let folder = PathBuf::from(&worktree.path);
        let (setup, started) = d.procs.spawn_once(ScriptSpec {
            workspace_id: row.id.clone(),
            kind: ProcessKind::Setup,
            repo: Some(worktree.repo.clone()),
            name,
            command,
            cwd: folder.clone(),
            env: self.script_env(row, worktree)?,
        })?;
        if started {
            crate::setups::follow(&d, &setup, &folder);
        }
        Ok(setup)
    }

    /// The workspace's own worktree of `repo`.
    pub(crate) fn worktree_of(&self, row: &WorkspaceRow, repo: &str) -> Result<WorktreeRow> {
        self.d()
            .store
            .worktrees_of(&row.id)?
            .into_iter()
            .find(|w| !w.removed && w.origin == WorktreeOrigin::Workspace && w.repo == repo)
            .ok_or_else(|| Error::not_found(format!("repo {repo} in {}", row.slug)))
    }

    pub fn processes(&self, key: &str) -> Result<ProcessesResult> {
        let d = self.d();
        let row = self.row(key)?;
        let mut commands = Vec::new();
        for worktree in d.store.worktrees_of(&row.id)? {
            if worktree.removed || worktree.origin != WorktreeOrigin::Workspace {
                continue;
            }
            let settings = self
                .repo_settings(
                    &worktree.repo,
                    Path::new(&worktree.clone_path),
                    Path::new(&worktree.path),
                )
                .unwrap_or_default();
            commands.extend(crate::run_commands::of(&worktree.repo, &settings));
        }
        let scripts = commands.iter().map(|c| format!("{}:{}", c.repo, c.name));
        Ok(ProcessesResult {
            processes: crate::setups::processes(&d, &row.id)?,
            scripts: scripts.collect(),
            commands,
        })
    }

    /// Retries the configured setup, retaining the previous process and its log.
    pub fn retry_setup(&self, key: &str, process_id: &str) -> Result<ProcessInfo> {
        let d = self.d();
        let row = self.row(key)?;
        let _admission = d.execution.admit(&row.id)?;
        read_only(&row, "it runs no setup")?;
        if row.state != WorkspaceState::Ready {
            return Err(Error::Conflict(format!(
                "{} is not ready; wait for its transfer to finish",
                row.slug
            )));
        }
        let (previous, cwd) = crate::setups::find(&d, process_id)?
            .filter(|(setup, _)| setup.workspace_id == row.id)
            .ok_or_else(|| Error::not_found("The setup process is no longer available; run the repo's setup in its worktree terminal"))?;
        let worktree = d
            .store
            .worktrees_of(&row.id)?
            .into_iter()
            .find(|w| !w.removed && Path::new(&w.path) == cwd)
            .ok_or_else(|| Error::not_found("The setup's worktree was removed"))?;
        let settings = self.repo_settings(
            &worktree.repo,
            Path::new(&worktree.clone_path),
            Path::new(&worktree.path),
        )?;
        let command = settings
            .setup
            .ok_or_else(|| Error::not_found(format!("setup of {}", worktree.repo)))?;
        let setup = self.start_setup(&row, &worktree, previous.name, command)?;
        // It runs again: whoever shows that it failed says so.
        self.publish(&row.id);
        Ok(setup)
    }

    /// Starts a repo's run script, its default one when none is named. `read` is the command the
    /// user read: another conversation may have changed the script since.
    pub async fn run_script(
        &self,
        key: &str,
        repo: &str,
        name: Option<&str>,
        read: Option<&str>,
    ) -> Result<ProcessInfo> {
        let d = self.d();
        let row = self.row(key)?;
        read_only(&row, "it runs no script")?;
        if row.state != WorkspaceState::Ready {
            return Err(Error::Conflict(format!(
                "{} is {}",
                row.slug,
                row.state.as_str()
            )));
        }
        let worktree = self.worktree_of(&row, repo)?;
        let settings = self.repo_settings(
            &worktree.repo,
            Path::new(&worktree.clone_path),
            Path::new(&worktree.path),
        )?;
        let script = match name {
            Some(name) => settings.run.iter().find(|s| s.name == name),
            None => settings.default_run(),
        }
        .ok_or_else(|| {
            Error::not_found(format!(
                "run script {} of {repo}",
                name.unwrap_or("(default)")
            ))
        })?
        .clone();
        if read.is_some_and(|read| read != script.command) {
            return Err(Error::Conflict(format!(
                "{} of {repo} now runs `{}`: read it before you run it",
                script.name, script.command
            )));
        }
        if !settings.run_concurrent {
            for other in d.procs.running_runs_of_repo(repo) {
                d.procs.stop(&other.id).await;
            }
        }
        let spec = ScriptSpec {
            workspace_id: row.id.clone(),
            kind: ProcessKind::Run,
            repo: Some(repo.to_string()),
            name: format!("{repo}:{}", script.name),
            command: script.command,
            cwd: PathBuf::from(&worktree.path),
            env: self.script_env(&row, &worktree)?,
        };
        let (run, started) = d.procs.spawn_once(spec)?;
        if !started {
            return Err(Error::Conflict(format!(
                "{} of {repo} already runs in {}: stop it first",
                script.name, row.slug
            )));
        }
        if let Some(block) = d.store.port_block(&row.id)? {
            tokio::spawn(crate::workspace_previews::follow(
                d.clone(),
                run.id.clone(),
                block,
            ));
        }
        Ok(run)
    }

    // --- repos and agent worktrees ---

    /// Adds a repo to a workspace, on the workspace's branch.
    pub async fn add_repo(&self, key: &str, repo: &str) -> Result<WorkspaceInfo> {
        Ok(self.add_repo_to(key, repo).await?.0)
    }

    /// Adds a repo to a workspace, on the workspace's branch (a detached checkout in an
    /// exploration), and gives its worktree and whether its setup script was started. The
    /// workspace's agents take it in from their next message.
    pub async fn add_repo_to(
        &self,
        key: &str,
        reference: &str,
    ) -> Result<(WorkspaceInfo, WorktreeRow, bool)> {
        let d = self.d();
        parse_repo_ref(d.settings.get().forge, reference)?;
        // `owner/name` takes the folder `name`, as one of the main organization's would.
        let repo = repo_folder(reference);
        let row = self.row(key)?;
        let _admission = d.execution.admit(&row.id)?;
        if row.state != WorkspaceState::Ready {
            return Err(Error::Conflict(format!(
                "{} is {}",
                row.slug,
                row.state.as_str()
            )));
        }
        let exists = d
            .store
            .worktrees_of(&row.id)?
            .iter()
            .any(|w| !w.removed && w.origin == WorktreeOrigin::Workspace && w.repo == repo);
        if exists {
            return Err(Error::Conflict(format!(
                "{repo} is already in {}",
                row.slug
            )));
        }
        let path = PathBuf::from(&row.path).join(repo);
        let added = self.add_worktree(
            &row,
            reference,
            &path,
            &row.branch,
            None,
            WorktreeOrigin::Workspace,
            None,
        );
        let worktree = added.await?;
        let repo = &worktree.repo;
        self.regenerate_config(&row.id)?;
        // Setup of the new repo only.
        let setup = self
            .repo_settings(&worktree.repo, Path::new(&worktree.clone_path), &path)?
            .setup
            .filter(|_| !row.explore);
        let started = setup.is_some();
        if let Some(command) = setup {
            self.start_setup(&row, &worktree, format!("setup {repo}"), command)?;
        }
        self.publish(&row.id);
        // In the background: closing the other chats' idle sessions need not delay the caller
        // (the agent's `add_repo` tool waits for this answer).
        let (daemon, workspace_id, added) = (d.clone(), row.id.clone(), repo.to_string());
        tokio::spawn(async move { daemon.chats.repo_added(&workspace_id, &added).await });
        Ok((self.get(&row.id)?, worktree, started))
    }

    /// Creates a group of worktrees for an agent, in `<workspace>/.worktrees/<name>/<repo>`, each
    /// cut from the workspace worktree's HEAD (or the base branch for repos outside the workspace).
    /// Idempotent: an existing group with these repos is returned as is.
    pub async fn add_agent_worktrees(
        &self,
        params: AddWorktreeParams,
    ) -> Result<AddWorktreeResult> {
        let d = self.d();
        let row = self.row(&params.workspace)?;
        let _admission = d.execution.admit(&row.id)?;
        read_only(&row, "agents create no worktree there")?;
        if row.state != WorkspaceState::Ready {
            return Err(Error::Conflict(format!(
                "{} is {}",
                row.slug,
                row.state.as_str()
            )));
        }
        let own: Vec<WorktreeRow> = d
            .store
            .worktrees_of(&row.id)?
            .into_iter()
            .filter(|w| !w.removed)
            .collect();
        let mut repos = params.repos.clone();
        if repos.is_empty() {
            repos = own
                .iter()
                .filter(|w| w.origin == WorktreeOrigin::Workspace)
                .map(|w| w.repo.clone())
                .collect();
        }
        dedup(&mut repos);
        check_repo_refs(self.d().settings.get().forge, &repos)?;
        let name = params
            .name
            .as_deref()
            .map(|n| slug::slugify(n, 40))
            .filter(|n| !n.is_empty())
            .unwrap_or_else(|| format!("wt-{}", &uuid::Uuid::now_v7().simple().to_string()[24..]));
        let group_dir = PathBuf::from(&row.path)
            .join(AGENT_WORKTREES_DIR)
            .join(&name);
        let branch = params
            .branch
            .clone()
            .filter(|b| !b.trim().is_empty())
            .unwrap_or_else(|| format!("{}--{name}", row.branch));
        validate_branch_name(&branch)?;
        std::fs::create_dir_all(&group_dir)?;
        crate::ports::allocate(
            &d.store,
            &port_owner(&row.id, Some(&name)),
            &row.id,
            d.settings.get().port_range_start,
            d.settings.get().port_block_size,
        )?;
        let mut created = Vec::new();
        for reference in &repos {
            let repo = repo_folder(reference);
            if let Some(existing) = own
                .iter()
                .find(|w| w.group.as_deref() == Some(name.as_str()) && w.repo == repo)
            {
                created.push(worktree_info(existing.clone()));
                continue;
            }
            let start = own
                .iter()
                .find(|w| w.origin == WorktreeOrigin::Workspace && w.repo == repo)
                .and_then(|w| w.base_commit.clone().map(|_| w.path.clone()));
            let start = match start {
                Some(path) => Some(self.git().rev_parse(Path::new(&path), "HEAD").await?),
                None => None,
            };
            let worktree = self
                .add_worktree(
                    &row,
                    reference,
                    &group_dir.join(repo),
                    &branch,
                    start,
                    WorktreeOrigin::Agent,
                    Some(name.clone()),
                )
                .await?;
            created.push(worktree_info(worktree));
        }
        self.start_setup_scripts(&row.id, Some(&name))?;
        self.publish(&row.id);
        Ok(AddWorktreeResult {
            path: group_dir.to_string_lossy().into_owned(),
            worktrees: created,
        })
    }

    /// The last setup of each folder of a worktree group, or of the workspace's own.
    pub fn worktree_setups(&self, params: &WorktreeSetupsParams) -> Result<WorktreeSetupsResult> {
        let d = self.d();
        let row = self.row(&params.workspace)?;
        let mut folders = d.store.worktrees_of(&row.id)?;
        folders.retain(|w| !w.removed);
        let group = match &params.name {
            None => None,
            Some(name) => {
                let slug = slug::slugify(name, 40);
                let mut groups = folders.iter().filter_map(|w| w.group.as_ref());
                let group = groups.find(|group| *group == name || **group == slug);
                Some(group.cloned().ok_or_else(|| {
                    Error::not_found(format!("worktree group {name} in {}", row.slug))
                })?)
            }
        };
        folders.retain(|w| w.group == group);
        let mut setups = Vec::new();
        for folder in &folders {
            setups.extend(crate::setups::last_of(&d, folder)?);
        }
        Ok(WorktreeSetupsResult { group, setups })
    }

    /// Removes agent worktrees by id, path, group folder or group name.
    pub async fn remove_agent_worktrees(
        &self,
        key: &str,
        target: &str,
    ) -> Result<RemoveWorktreeResult> {
        let d = self.d();
        let row = self.row(key)?;
        let _admission = d.execution.admit(&row.id)?;
        let target_path = PathBuf::from(target);
        let matching: Vec<WorktreeRow> = d
            .store
            .worktrees_of(&row.id)?
            .into_iter()
            .filter(|w| !w.removed && w.origin == WorktreeOrigin::Agent)
            .filter(|w| {
                w.id == target
                    || w.group.as_deref() == Some(target)
                    || Path::new(&w.path) == target_path
                    || Path::new(&w.path).starts_with(&target_path)
            })
            .collect();
        if matching.is_empty() {
            return Err(Error::not_found(format!(
                "agent worktree {target} in {}",
                row.slug
            )));
        }
        let git = self.git();
        let mut removed = Vec::new();
        let mut groups = Vec::new();
        for worktree in matching {
            let path = PathBuf::from(&worktree.path);
            procs::kill_inside(&path, Duration::from_secs(2)).await;
            self.stop_compose_projects(&row.id, &path, &[path.as_path()])
                .await;
            let lock = d.repos.lock_for(Path::new(&worktree.clone_path));
            let _guard = lock.lock().await;
            git.worktree_remove(Path::new(&worktree.clone_path), &path)
                .await?;
            d.store.set_worktree_removed(&worktree.id, true, None)?;
            crate::setups::forget_folder(&d, &worktree.path)?;
            d.events.workspace(
                &row.id,
                WorkspaceEvent::WorktreeRemoved {
                    worktree_id: worktree.id.clone(),
                },
            );
            if let Some(group) = worktree.group.clone() {
                groups.push(group);
            }
            removed.push(worktree.id);
        }
        groups.sort();
        groups.dedup();
        let remaining = d.store.worktrees_of(&row.id)?;
        for group in groups {
            if !remaining
                .iter()
                .any(|w| !w.removed && w.group.as_deref() == Some(group.as_str()))
            {
                d.store
                    .release_port_block(&port_owner(&row.id, Some(&group)))?;
                let dir = PathBuf::from(&row.path)
                    .join(AGENT_WORKTREES_DIR)
                    .join(&group);
                let _ = std::fs::remove_dir_all(dir);
            }
        }
        self.publish(&row.id);
        Ok(RemoveWorktreeResult { removed })
    }

    /// Resolves a workspace from a path inside it (used by Claude's WorktreeRemove hook).
    pub fn find_by_path(&self, path: &Path) -> Result<Option<WorkspaceRow>> {
        Ok(self
            .d()
            .store
            .list_workspaces()?
            .into_iter()
            .find(|row| path.starts_with(&row.path)))
    }

    // --- archive and restore ---

    pub async fn archive(&self, key: &str, force: bool) -> Result<WorkspaceInfo> {
        let row = self.row(key)?;
        if row.state == WorkspaceState::Archived {
            return self.info(&row);
        }
        // A workspace fenced for a transfer keeps its source until the transfer settles.
        let _admission = self.d().execution.admit(&row.id)?;
        self.check_archivable(&row, force)?;
        self.archive_checked(row, force).await
    }

    /// Starts archiving and returns at once, the workspace `archiving`: its state then says how it
    /// went (`archived`, or `cleanup_failed` with the reason), its events what it did.
    pub fn archive_in_background(&self, key: &str, force: bool) -> Result<WorkspaceInfo> {
        let d = self.d();
        let row = self.row(key)?;
        if row.state == WorkspaceState::Archived {
            return self.info(&row);
        }
        let admission = d.execution.admit(&row.id)?;
        self.check_archivable(&row, force)?;
        self.set_state(&row.id, WorkspaceState::Archiving, None)?;
        let info = self.info(&self.row(&row.id)?)?;
        tokio::spawn(async move {
            let _admission = admission;
            let id = row.id.clone();
            if let Err(error) = d.workspaces.archive_checked(row, force).await {
                tracing::warn!(%error, workspace = id, "archive failed");
                let _ = d.workspaces.set_state(
                    &id,
                    WorkspaceState::CleanupFailed,
                    Some(error.to_string()),
                );
            }
        });
        Ok(info)
    }

    fn check_archivable(&self, row: &WorkspaceRow, force: bool) -> Result<()> {
        if matches!(
            row.state,
            WorkspaceState::Creating | WorkspaceState::Archiving
        ) {
            return Err(Error::Conflict(format!(
                "{} is {}",
                row.slug,
                row.state.as_str()
            )));
        }
        if force {
            return Ok(());
        }
        if let Some((who, stop)) = self.at_work(&row.id)? {
            return Err(Error::Conflict(format!(
                "{who} is working in {}: {stop} or archive with force",
                row.slug
            )));
        }
        for child in self.unarchived_children(&row.id)? {
            if let Some((who, stop)) = self.at_work(&child.id)? {
                return Err(Error::Conflict(format!(
                    "{who} is working in {}, archived with {}: {stop} or archive with force",
                    child.slug, row.slug
                )));
            }
        }
        Ok(())
    }

    /// Who works in a workspace, whom archiving it would cut, and what stops them.
    fn at_work(&self, workspace: &str) -> Result<Option<(&'static str, &'static str)>> {
        let d = self.d();
        let chats = d.store.chats_of(workspace)?;
        if chats
            .iter()
            .any(|c| matches!(c.status, ChatStatus::Working | ChatStatus::Starting))
        {
            return Ok(Some(("an agent", "interrupt it")));
        }
        Ok(chats
            .iter()
            .any(|c| d.chats.has_background_subagent(&c.id))
            .then_some(("a subagent", "stop it")))
    }

    /// The children archived with their parent.
    fn unarchived_children(&self, parent: &str) -> Result<Vec<WorkspaceRow>> {
        let mut rows = self.d().store.list_workspaces()?;
        rows.retain(|w| {
            w.parent_id.as_deref() == Some(parent) && w.state != WorkspaceState::Archived
        });
        Ok(rows)
    }

    /// A child of `parent` as it is once the archive running on it, if any, ended: `archived`, or
    /// `cleanup_failed` for the parent's archive to try again. An archive the last daemon left is
    /// `cleanup_failed` from the start (see recover_after_restart), so `archiving` always ends.
    async fn after_its_archive(&self, parent: &str, child: WorkspaceRow) -> Result<WorkspaceRow> {
        let mut child = child;
        if child.state == WorkspaceState::Archiving {
            self.progress(
                parent,
                format!("waiting for {} to finish archiving", child.slug),
            );
        }
        while child.state == WorkspaceState::Archiving {
            tokio::time::sleep(Duration::from_millis(200)).await;
            child = self.row(&child.id)?;
        }
        Ok(child)
    }

    /// Archives a workspace that may be (see check_archivable); `force` archives it even when a
    /// cleanup step failed.
    async fn archive_checked(&self, row: WorkspaceRow, force: bool) -> Result<WorkspaceInfo> {
        let d = self.d();
        d.workspace_shares.stop_for_workspace(&row.id);
        // Children first: archiving the parent archives its children.
        for child in self.unarchived_children(&row.id)? {
            // A child the user is archiving already: its archive ends first, then this one goes on.
            let child = self.after_its_archive(&row.id, child).await?;
            if child.state == WorkspaceState::Archived {
                continue;
            }
            // Moved to another machine, it comes back first and is archived here once back.
            if Box::pin(crate::cloud_transfer_driver::archive_moved(&d, &child.id))
                .await?
                .is_none()
            {
                Box::pin(self.archive(&child.id, true)).await?;
            }
        }

        self.set_state(&row.id, WorkspaceState::Archiving, None)?;
        let mut errors: Vec<String> = Vec::new();
        let root = PathBuf::from(&row.path);
        let git = self.git();

        self.progress(&row.id, "stopping agents and processes");
        d.chats.close_workspace(&row.id).await;
        // An exploration's temporary folder, now that its sessions are stopped.
        if let Err(error) = crate::explore_tmp::remove(&d.paths.explore_tmp_root, &row.id) {
            errors.push(format!("temporary folder: {error}"));
        }
        // The chats' browser downloads and logins: never kept past the workspace.
        if let Err(error) = crate::agent_browser::remove_workspace(&d.paths.home, &row.id) {
            errors.push(format!("browser folder: {error}"));
        }
        d.terminals.close_workspace(&row.id);
        d.procs.stop_workspace(&row.id).await;
        let killed = procs::kill_inside(&root, Duration::from_secs(3)).await;
        if killed > 0 {
            self.progress(&row.id, format!("stopped {killed} leftover processes"));
        }

        if !row.explore
            && let Err(error) = crate::worktree_sync::before_archive(&d, &git, &row).await
        {
            self.set_state(
                &row.id,
                WorkspaceState::CleanupFailed,
                Some(format!("could not inventory worktrees: {error}")),
            )?;
            return self.get(&row.id);
        }
        let mut worktrees: Vec<WorktreeRow> = d
            .store
            .worktrees_of(&row.id)?
            .into_iter()
            .filter(|w| !w.removed)
            .collect();
        // An adopted checkout can be inside another worktree. Snapshot it before removing its parent.
        worktrees.sort_by_key(|w| std::cmp::Reverse(Path::new(&w.path).components().count()));

        for worktree in &worktrees {
            let settings = self
                .repo_settings(
                    &worktree.repo,
                    Path::new(&worktree.clone_path),
                    Path::new(&worktree.path),
                )
                .unwrap_or_default();
            // An exploration ran no setup: nothing for an archive script to undo.
            let Some(command) = settings.archive.filter(|_| !row.explore) else {
                continue;
            };
            self.progress(&row.id, format!("archive script of {}", worktree.repo));
            let spec = ScriptSpec {
                workspace_id: row.id.clone(),
                kind: ProcessKind::Archive,
                repo: Some(worktree.repo.clone()),
                name: format!("archive {}", worktree.repo),
                command,
                cwd: PathBuf::from(&worktree.path),
                env: self.script_env(&row, worktree)?,
            };
            let timeout = Duration::from_secs(d.settings.get().archive_script_timeout_secs);
            match d.procs.run_to_end(spec, timeout).await {
                Ok(0) => {}
                Ok(code) => errors.push(format!(
                    "archive script of {} exited with {code}",
                    worktree.repo
                )),
                Err(error) => {
                    errors.push(format!("archive script of {}: {error:#}", worktree.repo))
                }
            }
        }

        let checkouts: Vec<&Path> = worktrees.iter().map(|w| Path::new(&w.path)).collect();
        self.stop_compose_projects(&row.id, &root, &checkouts).await;

        for worktree in &worktrees {
            let path = Path::new(&worktree.path);
            if !path.exists() {
                d.store.set_worktree_removed(&worktree.id, true, None)?;
                continue;
            }
            // A nested checkout whose snapshot or removal failed must survive with its parent.
            if worktrees.iter().any(|nested| {
                let nested_path = Path::new(&nested.path);
                nested_path != path && nested_path.starts_with(path) && nested_path.exists()
            }) {
                errors.push(format!(
                    "a nested worktree under {} could not be removed",
                    path.display()
                ));
                continue;
            }
            if !row.explore
                && let Ok(count) = git.unpushed_commits(path).await
                && count > 0
            {
                self.warn(
                    &row.id,
                    format!(
                        "{} has {count} commit(s) on {} pushed nowhere; the snapshot keeps them for {} days",
                        worktree.repo, worktree.branch, d.settings.get().snapshot_retention_days
                    ),
                );
            }
            // An exploration's checkouts hold no work to keep.
            let ref_name = (!row.explore)
                .then(|| format!("refs/chauffeur/archive/{}/{}", row.id, worktree.id));
            let clone = Path::new(&worktree.clone_path);
            let lock = d.repos.lock_for(clone);
            let _guard = lock.lock().await;
            // The commit the chats talked about, for their agents to be told what moved once the
            // exploration is reactivated.
            if row.explore
                && let Ok(head) = git.rev_parse(path, "HEAD").await
            {
                d.store.set_base_commit(&worktree.id, head.trim())?;
            }
            if let Some(ref_name) = &ref_name
                && let Err(error) = git.snapshot(path, ref_name).await
            {
                // Never remove a worktree whose work is not saved.
                errors.push(format!("snapshot of {}: {error:#}", worktree.repo));
                continue;
            }
            match git.worktree_remove(clone, path).await {
                Ok(()) => {
                    d.store
                        .set_worktree_removed(&worktree.id, true, ref_name.as_deref())?;
                    d.events.workspace(
                        &row.id,
                        WorkspaceEvent::WorktreeRemoved {
                            worktree_id: worktree.id.clone(),
                        },
                    );
                }
                Err(error) => errors.push(format!("removing {}: {error:#}", worktree.repo)),
            }
        }

        for worktree in worktrees.iter().filter(|_| !row.explore) {
            if worktree.origin == WorktreeOrigin::Workspace
                && pr_is_merged(&d, &git, worktree).await
            {
                let _ = git
                    .delete_branch(Path::new(&worktree.clone_path), &worktree.branch)
                    .await;
            }
        }

        if let Err(error) = self.archive_notes(&row) {
            errors.push(format!("notes: {error:#}"));
        }
        let leftovers = d.store.worktrees_of(&row.id)?.iter().any(|w| !w.removed);
        if !leftovers {
            let _ = std::fs::remove_dir_all(&root);
        }
        d.store.release_port_blocks(&row.id)?;
        d.procs.forget_workspace(&row.id);
        crate::setups::forget(&d, &row.id)?;

        if errors.is_empty() || (force && !leftovers) {
            for error in &errors {
                self.warn(&row.id, error.clone());
            }
            self.set_state(&row.id, WorkspaceState::Archived, None)?;
            crate::memory_pass::after_archive(&d, &row.id);
        } else {
            self.set_state(
                &row.id,
                WorkspaceState::CleanupFailed,
                Some(errors.join("; ")),
            )?;
        }
        self.get(&row.id)
    }

    /// `docker compose down` the compose projects whose files live in `dir`, when one of
    /// `checkouts` tracks a compose file: without one, Docker is not called at all. A compose file
    /// that no repo tracks is missed, an accepted risk: asking Docker costs a call that can hang.
    /// Docker taking too long is a warning, never a failure: archiving goes on without it
    /// (decided with Justin 2026-10-18).
    async fn stop_compose_projects(&self, workspace_id: &str, dir: &Path, checkouts: &[&Path]) {
        let d = self.d();
        if !self.tracks_compose_file(checkouts).await {
            return;
        }
        let timeouts = self
            .compose_timeouts
            .lock()
            .unwrap()
            .unwrap_or(procs::ComposeTimeouts {
                ls: procs::COMPOSE_LS_TIMEOUT,
                down: Duration::from_secs(d.settings.get().archive_script_timeout_secs),
            });
        self.progress(workspace_id, "stopping docker compose projects");
        let outcome = procs::compose_down_inside(dir, &d.shell_env, timeouts).await;
        if !outcome.stopped.is_empty() {
            self.progress(
                workspace_id,
                format!(
                    "stopped docker compose projects: {}",
                    outcome.stopped.join(", ")
                ),
            );
        }
        for timeout in outcome.timed_out {
            self.warn(workspace_id, timeout.to_string());
        }
    }

    /// Whether one of `checkouts` tracks a compose file; when git cannot tell, Docker is asked.
    async fn tracks_compose_file(&self, checkouts: &[&Path]) -> bool {
        let git = self.git();
        for checkout in checkouts.iter().filter(|path| path.exists()) {
            if git.tracks_compose_file(checkout).await.unwrap_or(true) {
                return true;
            }
        }
        false
    }

    /// Moves the notes folder out of the workspace, without worktrees or dependency folders.
    fn archive_notes(&self, row: &WorkspaceRow) -> anyhow::Result<()> {
        let d = self.d();
        // No board written meanwhile (see `board::moving_notes`).
        let _boards = crate::board::moving_notes();
        let notes = PathBuf::from(&row.path).join(NOTES_DIR);
        if !notes.exists() {
            return Ok(());
        }
        strip_heavy(&notes)?;
        let target = d.paths.archive_dir.join(&row.slug);
        if target.exists() {
            std::fs::remove_dir_all(&target)?;
        }
        if let Some(parent) = target.parent() {
            std::fs::create_dir_all(parent)?;
        }
        if std::fs::rename(&notes, &target).is_err() {
            copy_dir(&notes, &target)?;
            std::fs::remove_dir_all(&notes)?;
        }
        Ok(())
    }

    pub async fn restore(&self, key: &str) -> Result<WorkspaceInfo> {
        let d = self.d();
        let row = self.row(key)?;
        if !matches!(
            row.state,
            WorkspaceState::Archived | WorkspaceState::CleanupFailed
        ) {
            return Err(Error::Conflict(format!(
                "{} is {}",
                row.slug,
                row.state.as_str()
            )));
        }
        if row.explore {
            return self.reactivate(row).await;
        }
        let restorable: Vec<WorktreeRow> = d
            .store
            .worktrees_of(&row.id)?
            .into_iter()
            .filter(|w| w.removed && w.snapshot_ref.is_some())
            .collect();
        if restorable.is_empty() && row.state == WorkspaceState::Archived {
            return Err(Error::Conflict(format!(
                "{} has no snapshot left to restore (kept {} days)",
                row.slug,
                d.settings.get().snapshot_retention_days
            )));
        }
        self.set_state(&row.id, WorkspaceState::Creating, None)?;
        // Whatever fails leaves it cleanup_failed, to restore again.
        let restored: Result<(Vec<String>, Vec<WorktreeRow>, Vec<String>)> = async {
            self.bring_back_folder(&row)?;
            crate::ports::allocate(
                &d.store,
                &row.id,
                &row.id,
                d.settings.get().port_range_start,
                d.settings.get().port_block_size,
            )?;
            let git = self.git();
            let mut errors = Vec::new();
            for worktree in &restorable {
                let snapshot = worktree.snapshot_ref.clone().unwrap();
                let clone = Path::new(&worktree.clone_path);
                let path = Path::new(&worktree.path);
                let lock = d.repos.lock_for(clone);
                let _guard = lock.lock().await;
                let result = async {
                    let head = git
                        .run(clone, &["log", "-1", "--format=%B", &snapshot])
                        .await?
                        .lines()
                        .find_map(|l| l.strip_prefix("head ").map(str::to_string))
                        .ok_or_else(|| anyhow::anyhow!("snapshot {snapshot} has no head"))?;
                    if let Some(parent) = path.parent() {
                        std::fs::create_dir_all(parent)?;
                    }
                    git.worktree_add(clone, path, &worktree.branch, &head)
                        .await?;
                    git.restore_snapshot(path, &snapshot).await?;
                    anyhow::Ok(())
                }
                .await;
                match result {
                    Ok(()) => {
                        d.store.set_worktree_removed(&worktree.id, false, None)?;
                        let mut restored = worktree.clone();
                        restored.removed = false;
                        d.events.workspace(
                            &row.id,
                            WorkspaceEvent::WorktreeAdded {
                                worktree: worktree_info(restored),
                            },
                        );
                    }
                    Err(error) => errors.push(format!("{}: {error:#}", worktree.repo)),
                }
            }
            // Every worktree back from its snapshot, those an earlier try brought back included
            // (their snapshots are cleared once the whole restore succeeds): its group gets its
            // port block and, once ready, its setup.
            let brought_back: Vec<WorktreeRow> = d
                .store
                .worktrees_of(&row.id)?
                .into_iter()
                .filter(|w| !w.removed && w.snapshot_ref.is_some())
                .collect();
            let mut groups: Vec<String> = brought_back
                .iter()
                .filter_map(|w| w.group.clone())
                .collect();
            groups.sort();
            groups.dedup();
            for group in &groups {
                crate::ports::allocate(
                    &d.store,
                    &port_owner(&row.id, Some(group)),
                    &row.id,
                    d.settings.get().port_range_start,
                    d.settings.get().port_block_size,
                )?;
            }
            self.regenerate_config(&row.id)?;
            Ok((errors, brought_back, groups))
        }
        .await;
        let (errors, brought_back, groups) =
            restored.unwrap_or_else(|error| (vec![error.to_string()], Vec::new(), Vec::new()));
        if !errors.is_empty() {
            // Failed first: no chat is opened once its chats are closed.
            self.set_state(
                &row.id,
                WorkspaceState::CleanupFailed,
                Some(format!("restore failed: {}", errors.join("; "))),
            )?;
            d.chats.restore_failed(&row.id).await;
            return self.get(&row.id);
        }
        // Snapshots stay until expiry: restoring again after a new archive replaces them.
        for worktree in &brought_back {
            d.store.clear_snapshot_ref(&worktree.id)?;
        }
        // Ready first: a message to a chat back from the archive never waits for a ready state.
        self.set_state(&row.id, WorkspaceState::Ready, None)?;
        let back = (|| {
            self.unarchive_chats(&row.id)?;
            self.start_setup_scripts(&row.id, None)?;
            for group in &groups {
                self.start_setup_scripts(&row.id, Some(group))?;
            }
            Ok::<_, Error>(())
        })();
        // Whatever failed since, the chats opened meanwhile start.
        d.chats.workspace_ready(&row.id).await;
        back?;
        self.get(&row.id)
    }

    /// Brings an archived exploration back (docs/adr/reactivate-archived-explorations.md): its
    /// folder and notes, each repo fetched and checked out detached at its base branch as it is
    /// now, its chats idle; no setup and no ports, as a new exploration. Whatever fails leaves it
    /// `cleanup_failed`, to reactivate again.
    async fn reactivate(&self, row: WorkspaceRow) -> Result<WorkspaceInfo> {
        let d = self.d();
        self.set_state(&row.id, WorkspaceState::Creating, None)?;
        let reactivated: Result<Vec<String>> = async {
            // Every checkout, those a failed archive left in place too.
            let checkouts: Vec<WorktreeRow> = d
                .store
                .worktrees_of(&row.id)?
                .into_iter()
                .filter(|w| w.origin == WorktreeOrigin::Workspace)
                .collect();
            self.bring_back_folder(&row)?;
            let mut record = self.start_reactivation(&row, &checkouts)?;
            self.keep_reactivations(&row.id, &record)?;
            let git = self.git();
            let mut failed = Vec::new();
            for worktree in &checkouts {
                let clone = Path::new(&worktree.clone_path);
                let lock = d.repos.lock_for(clone);
                let _guard = lock.lock().await;
                let base_remote = git.base_remote(clone).await;
                self.fetch_base(
                    &row.id,
                    clone,
                    &worktree.repo,
                    &base_remote,
                    &worktree.base_branch,
                )
                .await;
                let path = Path::new(&worktree.path);
                let checkout = async {
                    if !worktree.removed {
                        git.worktree_remove(clone, path).await?;
                    }
                    // A checkout removed by hand before the archive is still registered.
                    git.run(clone, &["worktree", "prune"]).await?;
                    self.checkout_base_detached(clone, path, &base_remote, &worktree.base_branch)
                        .await
                }
                .await;
                match checkout {
                    Ok(commit) => {
                        d.store
                            .reactivate_worktree(&worktree.id, commit.as_deref())?;
                        let mut back = worktree.clone();
                        back.removed = false;
                        back.base_commit = commit;
                        d.events.workspace(
                            &row.id,
                            WorkspaceEvent::WorktreeAdded {
                                worktree: worktree_info(back),
                            },
                        );
                    }
                    Err(error) => failed.push(format!(
                        "{} could not be checked out again ({error:#})",
                        worktree.repo
                    )),
                }
            }
            self.regenerate_config(&row.id)?;
            if failed.is_empty() {
                record.done = true;
                self.keep_reactivations(&row.id, &record)?;
            }
            Ok(failed)
        }
        .await;
        let failed = reactivated.unwrap_or_else(|error| vec![error.to_string()]);
        if failed.is_empty() {
            // Ready first: a message to a chat back from the archive never waits for a ready state.
            self.set_state(&row.id, WorkspaceState::Ready, None)?;
            let back = self.unarchive_chats(&row.id);
            // Whatever failed since, the chats opened meanwhile start.
            d.chats.workspace_ready(&row.id).await;
            back?;
        } else {
            // Failed first: no chat is opened once its chats are closed.
            self.set_state(
                &row.id,
                WorkspaceState::CleanupFailed,
                Some(format!(
                    "{}: restore the exploration again once it is fixed",
                    failed.join("; ")
                )),
            )?;
            d.chats.restore_failed(&row.id).await;
        }
        self.get(&row.id)
    }

    /// The record of a reactivation that starts: the commits the chats talked about, for their
    /// agents to be told what moved. A try again of one that did not end gets its record back.
    fn start_reactivation(
        &self,
        row: &WorkspaceRow,
        checkouts: &[WorktreeRow],
    ) -> Result<Reactivations> {
        Ok(match self.reactivations(&row.id)? {
            Some(unfinished) if !unfinished.done => unfinished,
            before => Reactivations {
                last: Reactivation {
                    at: now(),
                    archived_at: row.archived_at.clone(),
                    commits: checkouts
                        .iter()
                        .map(|w| (w.id.clone(), w.base_commit.clone()))
                        .collect(),
                },
                done: false,
                earlier: before
                    .map(|before| [before.earlier, vec![before.last]].concat())
                    .unwrap_or_default(),
            },
        })
    }

    fn keep_reactivations(&self, workspace: &str, record: &Reactivations) -> Result<()> {
        self.d().store.kv_set(
            &format!("{REACTIVATION_KEY}{workspace}"),
            &serde_json::to_string(record)?,
        )
    }

    fn reactivations(&self, workspace: &str) -> Result<Option<Reactivations>> {
        let record = self
            .d()
            .store
            .kv_get(&format!("{REACTIVATION_KEY}{workspace}"))?;
        Ok(record.and_then(|text| serde_json::from_str(&text).ok()))
    }

    /// What the agent of a reactivated exploration's chat is told before what it reads next
    /// (docs/adr/reactivate-archived-explorations.md): per repo, the commit its conversation was
    /// about and the one checked out now. None for a chat that talked only since, or was told.
    pub async fn moved_since_archive(&self, chat: &ChatInfo) -> Result<Option<MovedNote>> {
        let d = self.d();
        let Some(record) = self.reactivations(&chat.workspace_id)? else {
            return Ok(None);
        };
        // Its conversation began with its first message (a fork's: in the chat it copied).
        let Some(began) = d.store.first_event_at(&chat.id, "user_message")? else {
            return Ok(None);
        };
        // An agent handed the conversation as text reads it without the notes the chat got.
        let told = if chat.forked_from_agent.is_some() && chat.agent_session_id.is_none() {
            None
        } else {
            d.store
                .kv_get(&format!("{REACTIVATION_TOLD_KEY}{}", chat.id))?
        };
        let since = told.unwrap_or_default().max(began);
        // The first reactivation the chat did not talk since: the code it talked about.
        let Some(missed) = record
            .earlier
            .iter()
            .chain([&record.last])
            .find(|reactivation| reactivation.at > since)
        else {
            return Ok(None);
        };
        let git = self.git();
        let mut lines = Vec::new();
        for worktree in d.store.worktrees_of(&chat.workspace_id)? {
            if let (Some(was), Some(now)) = (
                missed.commits.get(&worktree.id),
                worktree.base_commit.as_deref(),
            ) {
                let archived_at = missed.archived_at.as_deref();
                lines.push(moved_line(&git, &worktree, was.as_deref(), now, archived_at).await);
            }
        }
        if lines.is_empty() {
            return Ok(None);
        }
        let note = format!(
            "(Chauffeur: this exploration was archived, then reactivated on {}: each repo is checked out again at its base branch as it is now, so the code may not be the one this conversation was about.\n{})\n\n",
            day(&record.last.at),
            lines.join("\n")
        );
        Ok(Some(MovedNote {
            note,
            at: record.last.at,
        }))
    }

    /// Keeps that a chat's agent was told of the reactivation at `at`.
    pub fn told_what_moved(&self, chat: &str, at: &str) -> Result<()> {
        self.d()
            .store
            .kv_set(&format!("{REACTIVATION_TOLD_KEY}{chat}"), at)
    }

    /// An archived workspace's folder made again, its notes brought back from the archive.
    fn bring_back_folder(&self, row: &WorkspaceRow) -> Result<()> {
        let d = self.d();
        let root = PathBuf::from(&row.path);
        std::fs::create_dir_all(&root)?;
        let archived_notes = d.paths.archive_dir.join(&row.slug);
        let notes = root.join(NOTES_DIR);
        if archived_notes.exists()
            && !notes.exists()
            && std::fs::rename(&archived_notes, &notes).is_err()
        {
            copy_dir(&archived_notes, &notes)?;
            std::fs::remove_dir_all(&archived_notes)?;
        }
        std::fs::create_dir_all(&notes)?;
        Ok(())
    }

    /// The chats an archive closed, back to idle.
    fn unarchive_chats(&self, workspace: &str) -> Result<()> {
        let d = self.d();
        for chat in d.store.chats_of(workspace)? {
            if chat.status == ChatStatus::Closed {
                d.chats.unarchive(&chat.id)?;
            }
        }
        Ok(())
    }

    /// Deletes archive snapshots past their retention, and the refs an import from Claude Code
    /// saved a checkout's changes in (`--move-changes`), kept as long.
    pub async fn purge_expired_snapshots(&self) -> Result<usize> {
        let d = self.d();
        let cutoff = (chrono::Utc::now()
            - chrono::Duration::days(d.settings.get().snapshot_retention_days))
        .to_rfc3339();
        let expired = d.store.expired_snapshots(&cutoff)?;
        let git = self.git();
        for worktree in &expired {
            if let Some(ref_name) = &worktree.snapshot_ref {
                let _ = git
                    .delete_ref(Path::new(&worktree.clone_path), ref_name)
                    .await;
            }
            d.store.clear_snapshot_ref(&worktree.id)?;
        }
        let moved = crate::claudecode::moved::purge(&d, &git, &cutoff).await?;
        Ok(expired.len() + moved)
    }

    // --- waiting ---

    /// Waits until no agent of the workspace is working (or the timeout); given a chat's id, until
    /// that chat's agent is not.
    pub async fn wait(&self, key: &str, timeout: Option<Duration>) -> Result<WaitResult> {
        let d = self.d();
        if let Some(chat) = d.store.chat(key)? {
            let (chat, timed_out) = d.chats.wait_settled(&chat.id, false, timeout).await?;
            let chats = vec![chat];
            return Ok(WaitResult {
                workspace: self.get(&chats[0].workspace_id)?,
                last_text: d.chats.last_text(&chats[0].id)?,
                open_requests: open_requests_of(&d.store, &chats),
                chats,
                timed_out,
            });
        }
        let row = self.row(key)?;
        let mut rx = d.events.subscribe();
        let deadline = timeout.map(|t| tokio::time::Instant::now() + t);
        let timed_out = loop {
            let current = self.row(&row.id)?;
            let chats = d.store.chats_of(&row.id)?;
            // A chat just given a message counts too: its agent reports the turn a moment later.
            let busy = matches!(
                current.state,
                WorkspaceState::Creating | WorkspaceState::Archiving
            ) || chats
                .iter()
                .any(|c| !d.chats.chat_settled(c, false).unwrap_or(true));
            if !busy {
                break false;
            }
            let next = rx.recv();
            match deadline {
                Some(deadline) => match tokio::time::timeout_at(deadline, next).await {
                    Ok(_) => {}
                    Err(_) => break true,
                },
                None => {
                    let _ = next.await;
                }
            }
        };
        // As the list gives them: the store knows neither when a chat last said something nor what
        // still runs behind it, and the phone reads both here.
        let chats = d.chats.list(&row.id, true)?;
        let last_text = match chats.iter().find(|chat| !chat.closed).or(chats.first()) {
            Some(chat) => d.chats.last_text(&chat.id)?,
            None => None,
        };
        Ok(WaitResult {
            workspace: self.get(&row.id)?,
            open_requests: open_requests_of(&d.store, &chats),
            chats,
            last_text,
            timed_out,
        })
    }
}

/// What the chats that need input wait on, chat by chat.
fn open_requests_of(store: &crate::store::Store, chats: &[ChatInfo]) -> Vec<OpenRequest> {
    chats
        .iter()
        .filter(|chat| chat.status == ChatStatus::NeedsInput)
        .flat_map(|chat| {
            crate::chats::open_request_events(store, &chat.id, &chat.open_requests)
                .into_iter()
                .map(|request| OpenRequest {
                    chat_id: chat.id.clone(),
                    request,
                })
        })
        .collect()
}

/// A group of the sidebar as it shows it, in its order: the top-level workspaces shown (not
/// archived, their parent not shown), pinned or not, and when not pinned, of `section`.
fn sidebar_group(rows: &[WorkspaceRow], pinned: bool, section: Option<&str>) -> Vec<(String, f64)> {
    let shown = |r: &WorkspaceRow| {
        !matches!(
            r.state,
            WorkspaceState::Archived | WorkspaceState::Archiving
        )
    };
    let shown_ids: HashSet<&str> = rows
        .iter()
        .filter(|r| shown(r))
        .map(|r| r.id.as_str())
        .collect();
    let mut group: Vec<(String, f64)> = rows
        .iter()
        .filter(|r| shown(r) && r.pinned == pinned)
        .filter(|r| pinned || r.section_id.as_deref() == section)
        .filter(|r| {
            r.parent_id
                .as_deref()
                .is_none_or(|p| !shown_ids.contains(p))
        })
        .map(|r| (r.id.clone(), r.position))
        .collect();
    group.sort_by(|a, b| b.1.total_cmp(&a.1));
    group
}

pub fn activity(statuses: impl Iterator<Item = ChatStatus>) -> Activity {
    let statuses: Vec<ChatStatus> = statuses.collect();
    if statuses.contains(&ChatStatus::NeedsInput) {
        Activity::NeedsInput
    } else if statuses
        .iter()
        .any(|s| matches!(s, ChatStatus::Working | ChatStatus::Starting))
    {
        Activity::Working
    } else if statuses.contains(&ChatStatus::Error) {
        Activity::Error
    } else {
        Activity::Idle
    }
}

/// What moved in one repo since its archive (`archived_at`): the commit then (`was`), the one
/// checked out now, and how to read the commits between them.
async fn moved_line(
    git: &Git,
    worktree: &WorktreeRow,
    was: Option<&str>,
    now: &str,
    archived_at: Option<&str>,
) -> String {
    let (repo, branch) = (&worktree.repo, &worktree.base_branch);
    let Some(was) = was else {
        let archived = archived_at.map_or("its archive date is unknown too".to_string(), |at| {
            format!("archived on {}", day(at))
        });
        return format!(
            "- `{repo}`: its commit at archive was not recorded ({archived}); it is now at `{now}` on `{branch}`"
        );
    };
    if was == now {
        return format!("- `{repo}` is still at `{now}` on `{branch}`, as at archive");
    }
    let range = format!("{was}..{now}");
    let count = git
        .run(
            Path::new(&worktree.clone_path),
            &["rev-list", "--count", &range],
        )
        .await
        .ok()
        .and_then(|count| count.trim().parse::<u64>().ok());
    let later = match count {
        Some(1) => ", 1 commit later".to_string(),
        Some(count) => format!(", {count} commits later"),
        None => String::new(),
    };
    format!(
        "- `{repo}` was at `{was}` at archive; it is now at `{now}` on `{branch}`{later}: `git -C {} log {range}` shows them",
        worktree.path
    )
}

/// The day of an RFC 3339 time.
fn day(at: &str) -> &str {
    at.get(..10).unwrap_or(at)
}

fn worktree_info(row: WorktreeRow) -> WorktreeInfo {
    WorktreeInfo {
        id: row.id,
        repo: row.repo,
        path: row.path,
        branch: row.branch,
        base_commit: row.base_commit,
        base_branch: row.base_branch,
        origin: row.origin,
        group: row.group,
        removed: row.removed,
    }
}

fn port_owner(workspace_id: &str, group: Option<&str>) -> String {
    match group {
        Some(group) => format!("{workspace_id}:{group}"),
        None => workspace_id.to_string(),
    }
}

pub fn repo_path_var(repo: &str) -> String {
    format!("CHAUFFEUR_REPO_PATH_{}", variable(repo))
}

fn variable(repo: &str) -> String {
    repo.chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() {
                c.to_ascii_uppercase()
            } else {
                '_'
            }
        })
        .collect()
}

/// The ticket that names a workspace and its branch: the one the user picked, when they picked one,
/// even with its sub-issues attached alongside (they come after it).
/// `<branch>-2`, `-3`… the first that none of `taken` is.
fn free_branch(branch: &str, taken: &HashSet<String>) -> String {
    (2..)
        .map(|n| format!("{branch}-{n}"))
        .find(|candidate| !taken.contains(candidate))
        .expect("a free suffix")
}

fn naming_ticket(picked: usize, tickets: &[TicketRef]) -> Option<&TicketRef> {
    (picked == 1).then(|| tickets.first()).flatten()
}

/// The tickets of a workspace its agents have no content of: every one when the briefing is
/// missing, else those Linear never described (no title).
fn unread_tickets(row: &WorkspaceRow) -> Vec<String> {
    let briefing = Path::new(&row.path)
        .join(NOTES_DIR)
        .join("tickets.md")
        .exists();
    row.tickets
        .iter()
        .filter(|t| !briefing || t.title.is_none())
        .map(|t| t.identifier.clone())
        .collect()
}

/// A promote refused for what the checkouts hold: the files in the message (for the CLI) and in
/// the data (for the app, which asks the user before discarding them).
fn leftovers_refusal(slug: &str, repos: Vec<RepoLeftovers>) -> Error {
    let list: Vec<String> = repos
        .iter()
        .map(|r| format!("{}: {}", r.repo, files_line(&r.files)))
        .collect();
    let message = format!(
        "{slug}'s checkouts hold files their commit does not, left by the exploration's commands or by hand ({}); they would be carried into the workspace. To continue, discard them (`chauffeur promote {slug} --discard`, which deletes them for good); to keep them, leave it an exploration",
        list.join("; ")
    );
    let data = serde_json::to_value(PromoteLeftovers { repos }).unwrap_or_default();
    Error::ConflictWith(message, data)
}

/// The first files of a list, and how many more.
fn files_line(files: &[String]) -> String {
    const SHOWN: usize = 10;
    let mut line = files
        .iter()
        .take(SHOWN)
        .cloned()
        .collect::<Vec<_>>()
        .join(", ");
    if files.len() > SHOWN {
        line.push_str(&format!(" and {} more", files.len() - SHOWN));
    }
    line
}

/// Refuses, in an exploration, what only a workspace does.
pub fn read_only(row: &WorkspaceRow, what: &str) -> Result<()> {
    if row.explore {
        return Err(Error::Conflict(format!(
            "{} is an exploration, read-only: {what}; create a workspace to change code",
            row.slug
        )));
    }
    Ok(())
}

/// Repos named in a request (`name` or `owner/name`): valid, and one per folder, since a
/// workspace holds each repo in a folder of its short name.
pub(crate) fn check_repo_refs(forge: Forge, references: &[String]) -> Result<()> {
    let mut folders: HashMap<&str, &str> = HashMap::new();
    for reference in references {
        parse_repo_ref(forge, reference)?;
        if let Some(other) = folders.insert(repo_folder(reference), reference) {
            return Err(Error::BadRequest(format!(
                "{other} and {reference} would share the folder {}: a workspace holds one repo of each name",
                repo_folder(reference)
            )));
        }
    }
    Ok(())
}

fn dedup(names: &mut Vec<String>) {
    let mut seen = std::collections::HashSet::new();
    names.retain(|n| !n.trim().is_empty() && seen.insert(n.clone()));
}

/// The `chauffeur` CLI next to the daemon's binary, or the one on PATH.
pub fn cli_path() -> PathBuf {
    if let Some(path) = std::env::var_os("CHAUFFEUR_CLI") {
        return PathBuf::from(path);
    }
    std::env::current_exe()
        .ok()
        .and_then(|exe| exe.parent().map(|dir| dir.join("chauffeur")))
        .filter(|path| path.exists())
        .unwrap_or_else(|| PathBuf::from("chauffeur"))
}

/// Copies the clone's gitignored files matching `patterns` into the worktree (copy-on-write on
/// APFS). Fully ignored folders such as `node_modules` are never entered.
async fn copy_files(
    git: &Git,
    clone: &Path,
    worktree: &Path,
    patterns: &[String],
) -> anyhow::Result<usize> {
    if patterns.is_empty() {
        return Ok(0);
    }
    let mut builder = GlobSetBuilder::new();
    for pattern in patterns {
        builder.add(Glob::new(pattern.trim_start_matches('/'))?);
    }
    let set = builder.build()?;
    let mut copied = 0;
    for entry in git.ignored_entries(clone).await? {
        if entry.ends_with('/') || !set.is_match(&entry) {
            continue;
        }
        let source = clone.join(&entry);
        let target = worktree.join(&entry);
        if target.exists() || !source.is_file() {
            continue;
        }
        if let Some(parent) = target.parent() {
            std::fs::create_dir_all(parent)?;
        }
        std::fs::copy(&source, &target)?;
        copied += 1;
    }
    Ok(copied)
}

/// Removes git worktrees and dependency folders from a notes folder before it is kept.
fn strip_heavy(dir: &Path) -> anyhow::Result<()> {
    let mut doomed = Vec::new();
    let mut walker = walkdir::WalkDir::new(dir).min_depth(1).into_iter();
    while let Some(entry) = walker.next() {
        let entry = entry?;
        let name = entry.file_name().to_string_lossy();
        let heavy = entry.file_type().is_dir()
            && (matches!(
                name.as_ref(),
                "node_modules" | ".venv" | "target" | ".next" | "dist"
            ) || entry.path().join(".git").exists());
        if heavy {
            doomed.push(entry.path().to_path_buf());
            walker.skip_current_dir();
        }
    }
    for path in doomed {
        std::fs::remove_dir_all(path)?;
    }
    Ok(())
}

pub(crate) fn copy_dir(from: &Path, to: &Path) -> anyhow::Result<()> {
    for entry in walkdir::WalkDir::new(from) {
        let entry = entry?;
        let relative = entry.path().strip_prefix(from)?;
        let target = to.join(relative);
        if entry.file_type().is_dir() {
            std::fs::create_dir_all(&target)?;
        } else if entry.file_type().is_file() {
            std::fs::copy(entry.path(), &target)?;
        } else if entry.file_type().is_symlink() {
            // A link stays a link, pointing where it pointed.
            let _ = std::fs::remove_file(&target);
            std::os::unix::fs::symlink(std::fs::read_link(entry.path())?, &target)?;
        }
    }
    Ok(())
}

/// Whether the branch of a worktree being archived has a merged PR, found as the header finds it
/// ([`crate::prs::find_pr`]). Through the name the branch was pushed under, only when the
/// branch's tip is the merged PR's head: the branch then holds nothing that was not merged.
async fn pr_is_merged(d: &Daemon, git: &Git, worktree: &WorktreeRow) -> bool {
    let Some((pr, found)) = crate::prs::find_pr(
        d.settings.get().forge,
        &d.store,
        git,
        &d.shell_env,
        worktree,
        "merged",
        "number",
    )
    .await
    else {
        return false;
    };
    match found {
        crate::prs::Found::LocalName => true,
        crate::prs::Found::Upstream => {
            let tip = git
                .rev_parse(
                    Path::new(&worktree.clone_path),
                    &format!("refs/heads/{}", worktree.branch),
                )
                .await;
            matches!((tip, pr["headRefOid"].as_str()), (Ok(tip), Some(head)) if tip.trim() == head)
        }
    }
}

/// Where a design chat of the workspace keeps its files.
fn design_folder(workspace_path: &str, chat_id: &str) -> String {
    Path::new(workspace_path)
        .join(NOTES_DIR)
        .join(crate::paths::DESIGNS_DIR)
        .join(chat_id)
        .to_string_lossy()
        .into_owned()
}

/// The first prompt, with the design picked at creation named after it; alone, it asks the
/// agent to read the design and wait.
fn with_design(prompt: Option<&str>, title: &str, folder: &str) -> String {
    let design = format!(
        "The design “{title}” comes with this work, in {folder}/ (`canvas.json` lists its pages, \
         sections and screens, one HTML file each; `comments.json` holds its review comments)."
    );
    match prompt.map(str::trim).filter(|p| !p.is_empty()) {
        Some(prompt) => format!("{prompt}\n\n{design} Read it before you start."),
        None => format!("{design} Read it, then wait for my instructions."),
    }
}

/// The first chat a creation opens: on a first message, images, or an explicit chat kind.
fn first_chat_params(
    workspace_id: &str,
    params: &CreateWorkspaceParams,
) -> Option<CreateChatParams> {
    let prompt = params.prompt.clone().filter(|p| !p.trim().is_empty());
    let has_images = params.images.as_ref().is_some_and(|i| !i.is_empty());
    let selected_child = params.parent.is_some()
        && params.workspace_share.is_none()
        && params.design.is_none()
        && (params.agent.is_some() || params.model.is_some());
    (prompt.is_some() || has_images || params.chat_kind.is_some() || selected_child).then(|| {
        CreateChatParams {
            workspace: workspace_id.to_string(),
            kind: params.chat_kind,
            agent: params.agent,
            model: params.model.clone(),
            effort: params.effort.clone(),
            fast: params.fast,
            ultracode: params.ultracode,
            images: params.images.clone(),
            permission_mode: params.permission_mode,
            prompt,
            ..Default::default()
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ticket(identifier: &str) -> TicketRef {
        TicketRef {
            identifier: identifier.into(),
            title: Some(format!("{identifier} title")),
            url: None,
            updated_at: None,
        }
    }

    #[test]
    fn a_new_design_opens_its_canvas_without_a_first_prompt() {
        let params = CreateWorkspaceParams {
            chat_kind: Some(ChatKind::Design),
            ..Default::default()
        };
        let chat = first_chat_params("workspace", &params).expect("a blank design opens a chat");
        assert_eq!(chat.kind, Some(ChatKind::Design));
        assert_eq!(chat.workspace, "workspace");
        assert!(chat.prompt.is_none());
        assert!(first_chat_params("workspace", &CreateWorkspaceParams::default()).is_none());
    }

    #[test]
    fn a_design_first_prompt_and_model_stay_in_the_design_chat() {
        let params = CreateWorkspaceParams {
            chat_kind: Some(ChatKind::Design),
            prompt: Some("Design a checkout".into()),
            agent: Some(chauffeur_protocol::model::AgentKind::Claude),
            model: Some("design-model".into()),
            ..Default::default()
        };
        let chat = first_chat_params("workspace", &params).unwrap();
        assert_eq!(chat.kind, Some(ChatKind::Design));
        assert_eq!(chat.prompt, params.prompt);
        assert_eq!(chat.model, params.model);
        assert_eq!(chat.agent, params.agent);
    }

    #[test]
    fn a_picked_design_follows_the_first_prompt_or_stands_alone() {
        let with = with_design(Some("Build it  "), "Checkout", "/w/.chauffeur/designs/c1");
        assert!(with.starts_with(
            "Build it\n\nThe design “Checkout” comes with this work, in /w/.chauffeur/designs/c1/"
        ));
        assert!(with.ends_with("Read it before you start."));
        let alone = with_design(Some("  "), "Checkout", "/w/.chauffeur/designs/c1");
        assert!(alone.starts_with("The design “Checkout”"));
        assert!(alone.ends_with("Read it, then wait for my instructions."));
    }

    #[test]
    fn the_picked_ticket_names_the_workspace_even_with_its_sub_issues() {
        // XYZ-1578 picked; its sub-issues follow it.
        let tickets = [ticket("XYZ-1578"), ticket("XYZ-1579"), ticket("XYZ-1580")];
        assert_eq!(naming_ticket(1, &tickets).unwrap().identifier, "XYZ-1578");
        // Several tickets picked, or only a milestone's: no single name.
        assert!(naming_ticket(2, &tickets).is_none());
        assert!(naming_ticket(0, &tickets).is_none());
        assert!(naming_ticket(1, &[]).is_none());
    }
}
