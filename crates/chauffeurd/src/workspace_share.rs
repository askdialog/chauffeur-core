//! Workspace shares (story 53): a workspace's chats and notes on the share service, live, for
//! named guests who read them and may suggest messages. The daemon creates the share over HTTPS
//! with the user's Google ID token (the design shares' sign-in, `share.rs`), then keeps one
//! WebSocket per shared workspace: the open chats, their events (trimmed: no images, no shell
//! output, short tool results, no permission's input; the credentials whose shape tells them
//! masked, in the notes too), the notes' markdown and the suggestions' fates go up; the guests'
//! suggestions come down into the store, for the owner to send, edit or
//! dismiss, and so do those their authors deleted and the comments on the agents' messages, for
//! the owner to read. The owner's own comments and replies go to the service over HTTPS, which
//! writes them as it writes the guests'. The link runs while the share lives, through restarts,
//! and reconnects with backoff.
//!
//! Never shared: the terminals, the processes, the diff, the repos' files.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::Path;
use std::sync::{Arc, Mutex, Weak};
use std::time::Duration;

use chauffeur_protocol::client::{
    CommentAuthor, SendParams, ShareCommentAddParams, ShareCommentParams, ShareCommentsResult,
    ShareConnection, SuggestionParams, SuggestionsResult, WorkspaceSharePreview,
    WorkspaceShareStartParams, WorkspaceShareState,
};
use chauffeur_protocol::events::{ChatEvent, Event, EventEnvelope, RegistryEvent, WorkspaceEvent};
use chauffeur_protocol::model::{ChatInfo, ChatKind, SendMode};
use chauffeur_protocol::workspace_share::{
    FromWorkspaceDaemon, NewShareComment, ShareComment, SharedChat, SharedNote, Suggestion,
    SuggestionState, ToWorkspaceDaemon, WORKSPACE_SHARE_PROTOCOL_REVISION,
    WORKSPACE_SHARE_PROTOCOL_VERSION, WorkspaceShareParams, WorkspaceShareStatus, note_weight,
    notes_refusal,
};
use futures_util::{SinkExt, StreamExt};
use tokio::sync::Notify;
use tokio::sync::broadcast::error::RecvError;
use tokio_tungstenite::tungstenite::Message;

use crate::error_reports::mask;
use crate::paths::{DESIGNS_DIR, NOTES_DIR};
use crate::share::{Ended, Listing, accepted, held_back, modified_ms, refusal};
use crate::store::WorkspaceShareRow;
use crate::{Daemon, Error, Result};

const HTTP_TIMEOUT: Duration = Duration::from_secs(60);
/// How often the notes folder is looked at for changes.
const NOTES_EVERY: Duration = Duration::from_secs(3);
/// A note larger than this stays on the Mac.
const MAX_NOTE_BYTES: u64 = 1024 * 1024;
const NOTES_DEPTH: usize = 6;
/// Never read for notes: the design chats' screens and the chats' saved images.
const SKIPPED_NOTE_DIRS: [&str; 2] = [DESIGNS_DIR, crate::attachments::DIR];
/// A long history goes in messages of about this size: the service takes none over 32 MB.
const HISTORY_PART: usize = 8 * 1024 * 1024;
/// A tool's result is cut to this many bytes for the guests: they see it folded anyway.
const TOOL_OUTPUT_MAX: usize = 8 * 1024;

/// A share's snapshot as `read_snapshot` checked it, with where and how it was read.
struct SnapshotRead {
    base: String,
    id: String,
    token: String,
    snapshot: chauffeur_protocol::workspace_share::WorkspaceShareSnapshot,
    left_out: usize,
}

/// What an import of `snapshot` brings, for the creation dialog.
fn preview_of(
    snapshot: &chauffeur_protocol::workspace_share::WorkspaceShareSnapshot,
) -> WorkspaceSharePreview {
    WorkspaceSharePreview {
        title: snapshot.title.clone(),
        owner: snapshot.owner.clone(),
        chats: snapshot.chats.len() as u32,
        designs: snapshot
            .chats
            .iter()
            .filter(|chat| chat.kind == ChatKind::Design)
            .count() as u32,
        notes: snapshot.notes.len() as u32,
        last_push_at: snapshot.last_push_at,
    }
}

fn say(message: &FromWorkspaceDaemon) -> Message {
    Message::Text(
        serde_json::to_string(message)
            .expect("share messages serialize")
            .into(),
    )
}

fn closed(error: tokio_tungstenite::tungstenite::Error) -> String {
    format!("The share service closed: {error}")
}

pub struct SharedWorkspaceCopy {
    pub snapshot: chauffeur_protocol::workspace_share::WorkspaceShareSnapshot,
    pub histories: Vec<Vec<EventEnvelope>>,
    /// How many of its notes would have configured an agent, and are not in the snapshot.
    pub left_out: usize,
}

impl SharedWorkspaceCopy {
    /// The share's chat, its history and its owner when it holds only one, taken out of the copy.
    pub fn take_single(&mut self) -> Option<(SharedChat, Vec<EventEnvelope>, CommentAuthor)> {
        if self.snapshot.chats.len() != 1 || self.histories.len() != 1 {
            return None;
        }
        let chat = self.snapshot.chats.remove(0);
        Some((chat, self.histories.remove(0), self.snapshot.owner.clone()))
    }
}

pub struct WorkspaceShares {
    daemon: Weak<Daemon>,
    http: reqwest::Client,
    links: Mutex<HashMap<String, Link>>,
}

/// One shared workspace's link, while the share lives.
struct Link {
    stop: Arc<Notify>,
    /// The suggestions changed on this side (sent, dismissed): the link pushes them.
    suggestions_changed: Arc<Notify>,
    /// The owner changed the chats shared: the link sends the guests' list again.
    chats_changed: Arc<Notify>,
    connection: ShareConnection,
    status: Option<WorkspaceShareStatus>,
}

/// A workspace this machine may share: its id, and the title guests know it by.
struct Shareable {
    id: String,
    title: String,
}

impl WorkspaceShares {
    pub fn new(daemon: Weak<Daemon>) -> WorkspaceShares {
        WorkspaceShares {
            daemon,
            http: reqwest::Client::builder()
                .timeout(HTTP_TIMEOUT)
                .redirect(reqwest::redirect::Policy::none())
                .build()
                .expect("an HTTP client"),
            links: Mutex::new(HashMap::new()),
        }
    }

    fn d(&self) -> Arc<Daemon> {
        self.daemon
            .upgrade()
            .expect("the daemon outlives its shares")
    }

    fn base_url(&self) -> Result<String> {
        self.d().shares.base_url().ok_or_else(|| {
            Error::Unavailable("Sharing is off: set design_share.url in settings.toml".into())
        })
    }

    /// What importing `link` brings, read as the import reads it, before anything is created.
    pub async fn preview(&self, link: &str) -> Result<WorkspaceSharePreview> {
        Ok(preview_of(&self.read_snapshot(link).await?.snapshot))
    }

    /// Read with the recipient's identity, and only from the configured share service.
    pub async fn read_copy(&self, link: &str) -> Result<SharedWorkspaceCopy> {
        let SnapshotRead {
            base,
            id,
            token,
            snapshot,
            left_out,
        } = self.read_snapshot(link).await?;
        let mut histories = Vec::new();
        let mut total = snapshot
            .notes
            .iter()
            .map(|note| note.text.len())
            .sum::<usize>();
        for chat in &snapshot.chats {
            if chat.id.is_empty()
                || !chat
                    .id
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'-')
            {
                return Err(Error::BadRequest(
                    "This share contains an invalid chat id".into(),
                ));
            }
            let (history, size): (Vec<EventEnvelope>, _) = self
                .read_json(
                    &format!("{base}/v1/workspace-shares/{id}/chats/{}/events", chat.id),
                    &token,
                )
                .await?;
            total += size;
            if total > 64 * 1024 * 1024 {
                return Err(Error::BadRequest(
                    "This workspace share is too large to import".into(),
                ));
            }
            histories.push(history);
        }
        Ok(SharedWorkspaceCopy {
            snapshot,
            histories,
            left_out,
        })
    }

    /// The share's snapshot, its link checked against the configured service and its contents
    /// against what an import accepts, without the notes that would configure an agent.
    async fn read_snapshot(&self, link: &str) -> Result<SnapshotRead> {
        let base = self.base_url()?;
        let link_urls = self.d().settings.get().design_share.link_urls.clone();
        let id = workspace_share_id(link, std::iter::once(&base).chain(&link_urls)).ok_or_else(
            || Error::BadRequest(format!("Paste a workspace share link from {base}/w/<id>")),
        )?;
        let token = self.d().shares.token().await.map_err(Error::Unavailable)?;
        let (mut snapshot, _): (
            chauffeur_protocol::workspace_share::WorkspaceShareSnapshot,
            _,
        ) = self
            .read_json(&format!("{base}/v1/workspace-shares/{id}/snapshot"), &token)
            .await?;
        if snapshot.chats.is_empty() || snapshot.chats.len() > 100 {
            return Err(Error::BadRequest(
                "This share must contain between 1 and 100 chats to import".into(),
            ));
        }
        for note in &snapshot.notes {
            if !safe_note_path(&note.path) || note.text.len() > MAX_NOTE_BYTES as usize {
                return Err(Error::BadRequest(
                    "This share contains an invalid note: ask its owner to share it again".into(),
                ));
            }
        }
        let shared = snapshot.notes.len();
        snapshot
            .notes
            .retain(|note| !crate::imported::configures(&note.path));
        Ok(SnapshotRead {
            id: id.to_string(),
            base,
            token,
            left_out: shared - snapshot.notes.len(),
            snapshot,
        })
    }

    /// The decoded body, and its size in bytes.
    async fn read_json<T: serde::de::DeserializeOwned>(
        &self,
        url: &str,
        token: &str,
    ) -> Result<(T, usize)> {
        let mut response = self
            .http
            .get(url)
            .bearer_auth(token)
            .send()
            .await
            .map_err(|e| Error::Unavailable(format!("Could not read the workspace share: {e}")))?
            .error_for_status()
            .map_err(|e| Error::Unavailable(refusal(e)))?;
        let mut bytes = Vec::new();
        while let Some(chunk) = response
            .chunk()
            .await
            .map_err(|e| Error::Unavailable(e.to_string()))?
        {
            if bytes.len() + chunk.len() > 32 * 1024 * 1024 {
                return Err(Error::BadRequest(
                    "This shared conversation is too large to import".into(),
                ));
            }
            bytes.extend_from_slice(&chunk);
        }
        let value = serde_json::from_slice(&bytes).map_err(|e| {
            Error::BadRequest(format!("Could not read the shared conversation: {e}"))
        })?;
        Ok((value, bytes.len()))
    }

    /// Called while a new workspace is still being created, before any agent can start.
    pub async fn copy_into(
        &self,
        workspace: &crate::store::WorkspaceRow,
        copy: SharedWorkspaceCopy,
    ) -> Result<()> {
        let notes = Path::new(&workspace.path)
            .join(NOTES_DIR)
            .join("shared-notes");
        for note in copy.snapshot.notes {
            let path = notes.join(&note.path);
            if let Some(parent) = path.parent() {
                std::fs::create_dir_all(parent).map_err(anyhow::Error::from)?;
            }
            std::fs::write(path, note.text).map_err(anyhow::Error::from)?;
        }
        if let Some(message) = crate::imported::came_without(copy.left_out, "this share") {
            self.d().workspaces.warn(&workspace.id, message);
        }
        for (source, history) in copy.snapshot.chats.into_iter().zip(copy.histories) {
            let params = chauffeur_protocol::client::CreateChatParams {
                workspace: workspace.id.clone(),
                agent: Some(source.agent),
                title: source.title,
                ..Default::default()
            };
            self.import_chat(params, &history, source.kind, &copy.snapshot.owner)
                .await?;
        }
        Ok(())
    }

    /// A new chat holding a shared chat's conversation, which its agent gets on its first
    /// message. A design's canvas is not part of a workspace share: it becomes a chat, which says
    /// so.
    pub async fn import_chat(
        &self,
        params: chauffeur_protocol::client::CreateChatParams,
        history: &[EventEnvelope],
        kind: ChatKind,
        owner: &CommentAuthor,
    ) -> Result<ChatInfo> {
        let d = self.d();
        let mut chat = d.chats.create(params).await?;
        let events = d.store.import_shared_history(&chat, history)?;
        chat.forked_from_agent = Some(chat.agent);
        d.events.announce(events);
        d.events
            .registry(RegistryEvent::ChatUpserted { chat: chat.clone() });
        if kind == ChatKind::Design {
            crate::imported::tell_design(&d, &chat, owner);
        }
        Ok(chat)
    }

    /// The share's state as the app shows it.
    pub fn state(&self, workspace_key: &str) -> Result<WorkspaceShareState> {
        let workspace = self.d().workspaces.row(workspace_key)?;
        Ok(self.state_of(&workspace.id))
    }

    fn state_of(&self, workspace_id: &str) -> WorkspaceShareState {
        let d = self.d();
        let links = self.links.lock().unwrap();
        // Without a service, a share made when there was one is out of reach: as none.
        let configured = d.shares.base_url().is_some();
        let link = links.get(workspace_id).filter(|_| configured);
        let row = (d.store.workspace_share(workspace_id).ok().flatten()).filter(|_| configured);
        let chat_ids = row.as_ref().and_then(|r| r.chat_ids.clone());
        let stopped = row
            .as_ref()
            .filter(|r| r.stopped_at.is_some())
            .map(|r| r.share_id.clone());
        let share = link.and_then(|l| l.status.clone()).or_else(|| {
            // Before the service answered (or while it is away): what the daemon knows.
            row.filter(|r| r.stopped_at.is_none())
                .map(|r| WorkspaceShareStatus {
                    id: r.share_id,
                    url: r.url,
                    title: String::new(),
                    owner: chauffeur_protocol::client::CommentAuthor {
                        name: String::new(),
                        email: d.shares.email().unwrap_or_default(),
                    },
                    guests: r.guests,
                    people: Vec::new(),
                    team: r.team,
                    viewers: Vec::new(),
                    online: false,
                    last_push_at: None,
                    stopped: false,
                    notice: None,
                    notes_max: None,
                })
        });
        WorkspaceShareState {
            chat_ids,
            workspace: workspace_id.to_string(),
            configured,
            email: d.shares.email(),
            share,
            connection: link
                .map(|l| l.connection.clone())
                .unwrap_or_else(|| crate::share::stop_status(&self.d().store, stopped.as_deref())),
            past_reviewers: d.shares.past_reviewers(),
        }
    }

    fn publish(&self, workspace_id: &str) {
        let state = self.state_of(workspace_id);
        self.d().events.workspace(
            workspace_id,
            WorkspaceEvent::Share {
                state: Box::new(state),
            },
        );
    }

    fn update_link(&self, workspace_id: &str, edit: impl FnOnce(&mut Link)) {
        if let Some(link) = self.links.lock().unwrap().get_mut(workspace_id) {
            edit(link);
        }
    }

    /// Starts the links of the shares alive in the store: at the daemon's start.
    pub fn resume(self: &Arc<Self>) {
        let d = self.d();
        for row in d.store.workspace_shares_live().unwrap_or_default() {
            // Archived before the service took the stop.
            if d.shares.archived(&row.workspace_id) {
                self.end_in_background(row);
            } else {
                self.spawn(row);
            }
        }
    }

    fn spawn(self: &Arc<Self>, row: WorkspaceShareRow) {
        let stop = Arc::new(Notify::new());
        let suggestions_changed = Arc::new(Notify::new());
        let chats_changed = Arc::new(Notify::new());
        {
            let mut links = self.links.lock().unwrap();
            if let Some(old) = links.insert(
                row.workspace_id.clone(),
                Link {
                    stop: stop.clone(),
                    suggestions_changed: suggestions_changed.clone(),
                    chats_changed: chats_changed.clone(),
                    connection: ShareConnection::Connecting,
                    status: None,
                },
            ) {
                old.stop.notify_waiters();
            }
        }
        let shares = self.clone();
        tokio::spawn(async move {
            shares
                .run(row, stop, suggestions_changed, chats_changed)
                .await
        });
    }

    /// A workspace that moved to another machine runs there: it is shared from there.
    fn shareable(&self, workspace_key: &str) -> Result<Shareable> {
        let d = self.d();
        let row = d.workspaces.row(workspace_key)?;
        if let Some(machine) = crate::cloud_transfer_driver::moved_to(&d, &row.id) {
            return Err(Error::Conflict(format!(
                "This workspace runs on {machine} now: share it from there"
            )));
        }
        Ok(Shareable {
            id: row.id,
            title: row.title.unwrap_or(row.slug),
        })
    }

    /// The chats a share start or update asks for: `None` when it does not say, `Some(None)` for
    /// all chats, new ones too, or the open chats picked.
    fn selection(
        &self,
        workspace_id: &str,
        params: &WorkspaceShareStartParams,
    ) -> Result<Option<Option<Vec<String>>>> {
        let Some(ids) = &params.chat_ids else {
            return Ok(params.all_chats.filter(|all| *all).map(|_| None));
        };
        if params.all_chats == Some(true) {
            return Err(Error::BadRequest(
                "Share all chats or pick some, not both".into(),
            ));
        }
        let open = self.d().chats.list(workspace_id, false)?;
        if ids.is_empty() || ids.iter().any(|id| !open.iter().any(|chat| &chat.id == id)) {
            return Err(Error::BadRequest(
                "Select at least one open chat of this workspace to share".into(),
            ));
        }
        Ok(Some(Some(ids.clone())))
    }

    /// Shares a workspace: a new share on the service, a link for it.
    pub async fn start(
        self: &Arc<Self>,
        params: &WorkspaceShareStartParams,
    ) -> Result<WorkspaceShareState> {
        let d = self.d();
        let workspace = self.shareable(&params.workspace)?;
        let chat_ids = self.selection(&workspace.id, params)?.unwrap_or(None);
        let base = self.base_url()?;
        let token = d.shares.token().await.map_err(Error::Unavailable)?;
        if let Some(row) = d.store.workspace_share(&workspace.id)?
            && row.stopped_at.is_none()
        {
            return Err(Error::Conflict(
                "This workspace is shared already: change its guests, or stop the share first"
                    .into(),
            ));
        }
        let response = self
            .http
            .post(format!("{base}/v1/workspace-shares"))
            .bearer_auth(&token)
            .json(&WorkspaceShareParams {
                title: Some(workspace.title.clone()),
                guests: Some(params.guests.clone()),
                team: Some(params.team.unwrap_or(false)),
            })
            .send()
            .await
            .map_err(|e| Error::Unavailable(format!("Could not reach the share service: {e}")))?;
        let mut status: WorkspaceShareStatus = accepted(response)
            .await
            .map_err(Error::Unavailable)?
            .json()
            .await
            .map_err(|e| Error::Internal(anyhow::anyhow!("the share service's answer: {e}")))?;
        let notice = status.notice.take();
        let row = WorkspaceShareRow {
            chat_ids,
            workspace_id: workspace.id.clone(),
            share_id: status.id.clone(),
            url: status.url.clone(),
            guests: status.guests.clone(),
            team: status.team,
            created_at: crate::store::now(),
            stopped_at: None,
        };
        d.store.workspace_share_put(&row)?;
        d.shares.remember_reviewers(&guest_emails(&status));
        self.spawn(row);
        self.update_link(&workspace.id, |link| link.status = Some(status));
        self.publish(&workspace.id);
        tracing::info!(workspace = workspace.id, "workspace shared");
        held_back(notice)?;
        Ok(self.state_of(&workspace.id))
    }

    /// The guests of a live share and their roles, and whether the team sees it.
    pub async fn update(&self, params: &WorkspaceShareStartParams) -> Result<WorkspaceShareState> {
        let d = self.d();
        let workspace = self.shareable(&params.workspace)?;
        let row = d
            .store
            .workspace_share(&workspace.id)?
            .filter(|r| r.stopped_at.is_none())
            .ok_or_else(|| Error::NotFound("This workspace is not shared".into()))?;
        let chat_ids = self
            .selection(&workspace.id, params)?
            .unwrap_or_else(|| row.chat_ids.clone());
        let base = self.base_url()?;
        let token = d.shares.token().await.map_err(Error::Unavailable)?;
        let response = self
            .http
            .patch(format!("{base}/v1/workspace-shares/{}", row.share_id))
            .bearer_auth(&token)
            .json(&WorkspaceShareParams {
                title: None,
                guests: Some(params.guests.clone()),
                team: params.team,
            })
            .send()
            .await
            .map_err(|e| Error::Unavailable(format!("Could not reach the share service: {e}")))?;
        let mut status: WorkspaceShareStatus = accepted(response)
            .await
            .map_err(Error::Unavailable)?
            .json()
            .await
            .map_err(|e| Error::Internal(anyhow::anyhow!("the share service's answer: {e}")))?;
        let notice = status.notice.take();
        let reselected = chat_ids != row.chat_ids;
        d.store.workspace_share_put(&WorkspaceShareRow {
            guests: status.guests.clone(),
            team: status.team,
            chat_ids,
            ..row
        })?;
        d.shares.remember_reviewers(&guest_emails(&status));
        self.update_link(&workspace.id, |link| {
            link.status = Some(status);
            if reselected {
                link.chats_changed.notify_one();
            }
        });
        self.publish(&workspace.id);
        held_back(notice)?;
        Ok(self.state_of(&workspace.id))
    }

    /// Stops a share: the service drops its copy, the link ends; the suggestions stay local.
    pub async fn stop(&self, workspace_key: &str) -> Result<WorkspaceShareState> {
        let d = self.d();
        let workspace = d.workspaces.row(workspace_key)?;
        let row = d
            .store
            .workspace_share(&workspace.id)?
            .filter(|r| r.stopped_at.is_none())
            .ok_or_else(|| Error::NotFound("This workspace is not shared".into()))?;
        self.end(&row).await?;
        Ok(self.state_of(&workspace.id))
    }

    /// Ends a share once the service dropped its copy, as a design's (`Shares::end`).
    async fn end(&self, row: &WorkspaceShareRow) -> Result<()> {
        let d = self.d();
        d.shares
            .withdraw(&format!("workspace-shares/{}", row.share_id))
            .await?;
        self.unlink(&row.workspace_id);
        d.store.share_stopped(&row.share_id)?;
        self.publish(&row.workspace_id);
        tracing::info!(workspace = row.workspace_id, "workspace share stopped");
        Ok(())
    }

    /// Ends a share with nobody to tell a failure to, as a design's (`Shares::end_in_background`).
    fn end_in_background(self: &Arc<Self>, row: WorkspaceShareRow) {
        self.unlink(&row.workspace_id);
        let shares = self.clone();
        tokio::spawn(async move {
            crate::share::insist(&row.share_id, || shares.end(&row)).await;
        });
    }

    fn unlink(&self, workspace_id: &str) {
        if let Some(link) = self.links.lock().unwrap().remove(workspace_id) {
            link.stop.notify_waiters();
        }
    }

    /// A workspace archived: its share stops.
    pub fn stop_for_workspace(self: &Arc<Self>, workspace_id: &str) {
        let Ok(Some(row)) = self.d().store.workspace_share(workspace_id) else {
            return;
        };
        if row.stopped_at.is_none() {
            self.end_in_background(row);
        }
    }

    // --- suggestions ---

    pub fn suggestions(&self, chat_key: &str) -> Result<SuggestionsResult> {
        let d = self.d();
        let chat = d.chats.resolve(chat_key)?;
        Ok(SuggestionsResult {
            suggestions: d.store.suggestions_of_chat(&chat.id)?,
        })
    }

    /// A pending suggestion of the chat's, or why not.
    fn pending(&self, chat: &ChatInfo, id: &str) -> Result<Suggestion> {
        let suggestion = self
            .d()
            .store
            .suggestion(id)?
            .filter(|s| s.chat == chat.id)
            .ok_or_else(|| Error::not_found(format!("suggestion {id} of this chat")))?;
        if suggestion.state != SuggestionState::Pending {
            return Err(Error::Conflict(format!(
                "{}'s suggestion was already {}",
                suggestion.author.name,
                match suggestion.state {
                    SuggestionState::Dismissed => "dismissed",
                    SuggestionState::Deleted => "deleted by its author",
                    _ => "sent",
                }
            )));
        }
        Ok(suggestion)
    }

    pub fn dismiss(&self, params: &SuggestionParams) -> Result<SuggestionsResult> {
        let d = self.d();
        let chat = d.chats.resolve(&params.chat)?;
        self.pending(&chat, &params.id)?;
        if !d
            .store
            .suggestion_decide(&params.id, SuggestionState::Dismissed, now_ms())?
        {
            return Err(Error::Conflict(
                "This suggestion was decided meanwhile".into(),
            ));
        }
        self.suggestions_changed(&chat);
        self.suggestions(&chat.id)
    }

    /// Sends a guest's suggestion as the user's message, with its author shown to people only:
    /// marked sent, or sent edited when the user changed its text. It is marked before it goes,
    /// so that two clicks never send it twice, and put back when the sending fails.
    pub async fn send(&self, params: &SendParams, id: &str) -> Result<ChatInfo> {
        let d = self.d();
        let chat = d.chats.resolve(&params.chat)?;
        let suggestion = self.pending(&chat, id)?;
        let state = if suggestion.text.trim() == params.text.trim() {
            SuggestionState::Sent
        } else {
            SuggestionState::SentEdited
        };
        if !d.store.suggestion_decide(id, state, now_ms())? {
            return Err(Error::Conflict(
                "This suggestion was decided meanwhile".into(),
            ));
        }
        let sent = d
            .chats
            .send_from(
                &chat.id,
                &params.text,
                params.images.as_deref().unwrap_or_default(),
                SendMode::Steer,
                crate::chats::Sender::Guest(suggestion.author.clone()),
            )
            .await;
        let sent = d.chats.kept(&chat.id, sent);
        if sent.is_err() {
            d.store.suggestion_reopen(id)?;
        }
        self.suggestions_changed(&chat);
        sent
    }

    fn suggestions_changed(&self, chat: &ChatInfo) {
        let d = self.d();
        let suggestions = d.store.suggestions_of_chat(&chat.id).unwrap_or_default();
        d.events.chat(
            &chat.workspace_id,
            &chat.id,
            ChatEvent::Suggestions { suggestions },
        );
        if let Some(link) = self.links.lock().unwrap().get(&chat.workspace_id) {
            link.suggestions_changed.notify_one();
        }
    }

    /// Suggestions from the service (one new or deleted, or those of a Welcome): those the store
    /// lacks are kept, those their authors deleted leave the owner's cards, and their chats are
    /// told.
    fn receive(&self, workspace_id: &str, suggestions: &[Suggestion]) {
        let d = self.d();
        let mut chats = HashSet::new();
        for suggestion in suggestions {
            // Only the workspace's own chats take suggestions.
            let Ok(Some(chat)) = d.store.chat(&suggestion.chat) else {
                continue;
            };
            if chat.workspace_id != workspace_id
                || !self
                    .shared_chats(workspace_id)
                    .iter()
                    .any(|c| c.id == chat.id)
            {
                continue;
            }
            let kept = d
                .store
                .suggestion_insert(workspace_id, suggestion)
                .and_then(|new| {
                    if !new && suggestion.state == SuggestionState::Deleted {
                        d.store.suggestion_delete(&suggestion.id)
                    } else {
                        Ok(new)
                    }
                });
            match kept {
                Ok(true) => {
                    chats.insert(chat.id);
                }
                Ok(false) => {}
                Err(error) => tracing::warn!(%error, "a guest's suggestion could not be kept"),
            }
        }
        for chat_id in chats {
            let suggestions = d.store.suggestions_of_chat(&chat_id).unwrap_or_default();
            d.events.chat(
                workspace_id,
                &chat_id,
                ChatEvent::Suggestions { suggestions },
            );
        }
    }

    // --- comments ---

    pub fn comments(&self, chat_key: &str) -> Result<ShareCommentsResult> {
        let d = self.d();
        let chat = d.chats.resolve(chat_key)?;
        Ok(ShareCommentsResult {
            comments: d.store.share_comments_of_chat(&chat.id)?,
        })
    }

    /// The live share a chat is in, or why its owner cannot comment there.
    fn share_of_chat(&self, chat: &ChatInfo) -> Result<WorkspaceShareRow> {
        let row = self
            .d()
            .store
            .workspace_share(&chat.workspace_id)?
            .filter(|r| r.stopped_at.is_none())
            .ok_or_else(|| {
                Error::Conflict(
                    "This workspace is not shared: share it to comment for its guests".into(),
                )
            })?;
        if !self
            .shared_chats(&chat.workspace_id)
            .iter()
            .any(|c| c.id == chat.id)
        {
            return Err(Error::Conflict(
                "This chat is not in the workspace's share: add it to the share to comment on it"
                    .into(),
            ));
        }
        Ok(row)
    }

    /// The owner comments on a passage of a shared chat's agent message, or replies to a
    /// comment: the share service writes it and tells the guests; the store keeps it at once.
    pub async fn add_comment(&self, params: &ShareCommentAddParams) -> Result<ShareCommentsResult> {
        let d = self.d();
        let chat = d.chats.resolve(&params.chat)?;
        let row = self.share_of_chat(&chat)?;
        let base = self.base_url()?;
        let token = d.shares.token().await.map_err(Error::Unavailable)?;
        let response = self
            .http
            .post(format!(
                "{base}/v1/workspace-shares/{}/comments",
                row.share_id
            ))
            .bearer_auth(&token)
            .json(&NewShareComment {
                chat: chat.id.clone(),
                message: params.message.clone().unwrap_or_default(),
                quote: params.quote.clone().unwrap_or_default(),
                text: params.text.clone(),
                reply_to: params.reply_to.clone(),
                mentions: params.mentions.clone().unwrap_or_default(),
            })
            .send()
            .await
            .map_err(|e| Error::Unavailable(format!("Could not reach the share service: {e}")))?;
        let comment: ShareComment = accepted(response)
            .await
            .map_err(Error::BadRequest)?
            .json()
            .await
            .map_err(|e| Error::Internal(anyhow::anyhow!("the share service's answer: {e}")))?;
        // The service tells the daemon too: whichever comes first is kept once.
        let mut comments = d.store.share_comments_of_chat(&chat.id)?;
        if !comments.iter().any(|c| c.id == comment.id) {
            comments.push(comment);
        }
        self.keep_comments(&chat, comments)
    }

    /// The owner deletes a comment of theirs (a thread's first one with its replies).
    pub async fn delete_comment(&self, params: &ShareCommentParams) -> Result<ShareCommentsResult> {
        let d = self.d();
        let chat = d.chats.resolve(&params.chat)?;
        let row = self.share_of_chat(&chat)?;
        let base = self.base_url()?;
        let token = d.shares.token().await.map_err(Error::Unavailable)?;
        let response = self
            .http
            .delete(format!(
                "{base}/v1/workspace-shares/{}/comments/{}",
                row.share_id, params.id
            ))
            .bearer_auth(&token)
            .send()
            .await
            .map_err(|e| Error::Unavailable(format!("Could not reach the share service: {e}")))?;
        accepted(response).await.map_err(Error::BadRequest)?;
        let comments = d
            .store
            .share_comments_of_chat(&chat.id)?
            .into_iter()
            .filter(|c| c.id != params.id && c.reply_to.as_deref() != Some(params.id.as_str()))
            .collect();
        self.keep_comments(&chat, comments)
    }

    /// A chat's comments in place of the store's, told to the app.
    fn keep_comments(
        &self,
        chat: &ChatInfo,
        comments: Vec<ShareComment>,
    ) -> Result<ShareCommentsResult> {
        let d = self.d();
        d.store.share_comments_replace(
            &chat.workspace_id,
            std::slice::from_ref(&chat.id),
            &comments,
        )?;
        d.events.chat(
            &chat.workspace_id,
            &chat.id,
            ChatEvent::ShareComments {
                comments: comments.clone(),
            },
        );
        Ok(ShareCommentsResult { comments })
    }

    /// The guests' comments from the service, whole: kept in place of the workspace's, and the
    /// chats whose comments changed told.
    fn receive_comments(&self, workspace_id: &str, comments: Vec<ShareComment>) {
        let d = self.d();
        let shared: HashSet<String> = self
            .shared_chats(workspace_id)
            .into_iter()
            .map(|c| c.id)
            .collect();
        let comments: Vec<ShareComment> = comments
            .into_iter()
            .filter(|c| shared.contains(&c.chat))
            .collect();
        let changed: Vec<(&String, Vec<ShareComment>)> = shared
            .iter()
            .map(|chat| {
                let after = comments.iter().filter(|c| &c.chat == chat).cloned();
                (chat, after.collect())
            })
            .filter(|(chat, after)| {
                d.store.share_comments_of_chat(chat).unwrap_or_default() != *after
            })
            .collect();
        let chats: Vec<String> = shared.iter().cloned().collect();
        if let Err(error) = d
            .store
            .share_comments_replace(workspace_id, &chats, &comments)
        {
            tracing::warn!(%error, "the guests' comments could not be kept");
            return;
        }
        for (chat, comments) in changed {
            d.events
                .chat(workspace_id, chat, ChatEvent::ShareComments { comments });
        }
    }

    // --- the link ---

    async fn run(
        self: Arc<Self>,
        row: WorkspaceShareRow,
        stop: Arc<Notify>,
        suggestions_changed: Arc<Notify>,
        chats_changed: Arc<Notify>,
    ) {
        let workspace_id = row.workspace_id.clone();
        let mut backoff = Duration::from_secs(1);
        loop {
            let outcome = tokio::select! {
                outcome = self.session(&row, &suggestions_changed, &chats_changed) => outcome,
                _ = stop.notified() => return,
            };
            let refused = matches!(&outcome, Ok(Ended::Refused(_)));
            if refused {
                backoff = backoff.max(Duration::from_secs(15));
            }
            match outcome {
                Ok(Ended::Stopped(reason)) => {
                    crate::share::remember_stop(&self.d().store, &row.share_id, &reason);
                    // The service says the share is gone: nothing to reconnect to.
                    self.links.lock().unwrap().remove(&workspace_id);
                    let _ = self.d().store.share_stopped(&row.share_id);
                    self.publish(&workspace_id);
                    return;
                }
                Ok(Ended::Closed) => {
                    self.update_link(&workspace_id, |l| {
                        l.connection = ShareConnection::Connecting
                    });
                    self.publish(&workspace_id);
                    backoff = Duration::from_secs(1);
                }
                Err(message) | Ok(Ended::Refused(message)) => {
                    tracing::warn!(%message, workspace = workspace_id, "the workspace share link failed");
                    self.update_link(&workspace_id, |l| {
                        l.connection = ShareConnection::Failed { message };
                    });
                    self.publish(&workspace_id);
                }
            }
            tokio::select! {
                _ = tokio::time::sleep(backoff) => {}
                _ = stop.notified() => return,
            }
            backoff = crate::share::share_retry(backoff, refused);
        }
    }

    /// One connection: hello, the workspace pushed whole, then what changes both ways until it
    /// closes.
    async fn session(
        &self,
        row: &WorkspaceShareRow,
        suggestions_changed: &Notify,
        chats_changed: &Notify,
    ) -> std::result::Result<Ended, String> {
        let d = self.d();
        let workspace_id = &row.workspace_id;
        let base = d
            .shares
            .base_url()
            .ok_or("Sharing is off: set design_share.url in settings.toml")?;
        let token = d.shares.token().await?;
        let path = format!("/v1/workspace-shares/{}/daemon", row.share_id);
        let socket = crate::share::connect(&base, &path, &token).await?;
        let (mut sink, mut stream) = socket.split();
        sink.send(say(&FromWorkspaceDaemon::Hello {
            id_token: token,
            version: WORKSPACE_SHARE_PROTOCOL_VERSION,
            revision: WORKSPACE_SHARE_PROTOCOL_REVISION,
        }))
        .await
        .map_err(closed)?;
        let (welcome, theirs, comments) = loop {
            match stream.next().await {
                Some(Ok(Message::Text(text))) => {
                    match serde_json::from_str::<ToWorkspaceDaemon>(&text) {
                        Ok(ToWorkspaceDaemon::Welcome {
                            share,
                            suggestions,
                            comments,
                        }) => {
                            break (share, suggestions, comments);
                        }
                        Ok(ToWorkspaceDaemon::Refused { reason })
                            if reason.contains("stopped") || reason.contains("no such share") =>
                        {
                            return Ok(Ended::Stopped(reason));
                        }
                        Ok(ToWorkspaceDaemon::Refused { reason }) => {
                            return Ok(Ended::Refused(reason));
                        }
                        _ => {}
                    }
                }
                Some(Ok(_)) => {}
                _ => return Err("The share service closed before its welcome".into()),
            }
        };
        self.receive(workspace_id, &theirs);
        self.receive_comments(workspace_id, comments);
        let notes_max = welcome.notes_max;
        self.update_link(workspace_id, |l| {
            l.status = Some(welcome);
        });
        self.publish(workspace_id);

        // Subscribed before the histories are read: nothing logged in between is missed (the
        // service keeps an event once by its seq).
        let mut events = d.events.subscribe();
        let mut chats = self.shared_chats(workspace_id);
        sink.send(say(&FromWorkspaceDaemon::Chats {
            chats: chats.clone(),
        }))
        .await
        .map_err(closed)?;
        for chat in &chats {
            for part in self.history(&chat.id).await? {
                sink.send(part).await.map_err(closed)?;
            }
        }
        let notes_dir = d
            .workspaces
            .row(workspace_id)
            .map(|w| Path::new(&w.path).join(NOTES_DIR))
            .map_err(|e| e.to_string())?;
        let mut listing = None;
        if let Some(notes) = self.notes_to_send(workspace_id, &notes_dir, notes_max, &mut listing) {
            sink.send(say(&notes)).await.map_err(closed)?;
        }
        sink.send(say(&FromWorkspaceDaemon::Suggestions {
            suggestions: self.shared_suggestions(workspace_id, &chats),
        }))
        .await
        .map_err(closed)?;

        self.update_link(workspace_id, |l| l.connection = ShareConnection::Online);
        self.publish(workspace_id);
        let mut notes_tick = tokio::time::interval(NOTES_EVERY);
        notes_tick.tick().await;
        let mut writing = Writing::default();
        loop {
            tokio::select! {
                received = events.recv() => {
                    let mut batch = Vec::new();
                    let mut lagged = false;
                    match received {
                        Ok(envelope) => batch.push(envelope),
                        Err(RecvError::Lagged(_)) => lagged = true,
                        Err(RecvError::Closed) => return Err("The daemon is stopping".into()),
                    }
                    // What arrived together goes in one message per chat.
                    loop {
                        match events.try_recv() {
                            Ok(envelope) => batch.push(envelope),
                            Err(tokio::sync::broadcast::error::TryRecvError::Lagged(_)) => lagged = true,
                            Err(_) => break,
                        }
                    }
                    let mut chats_touched = lagged;
                    let mut by_chat: Vec<(String, Vec<EventEnvelope>)> = Vec::new();
                    for envelope in &batch {
                        if envelope.event.workspace_id() != Some(workspace_id.as_str()) {
                            continue;
                        }
                        match &envelope.event {
                            Event::Registry {
                                event: RegistryEvent::ChatUpserted { .. } | RegistryEvent::ChatRemoved { .. },
                            } => chats_touched = true,
                            Event::Chat { chat_id, event, .. } => {
                                if matches!(event, ChatEvent::StatusChanged { .. }) {
                                    chats_touched = true;
                                }
                                if lagged {
                                    continue;
                                }
                                let shown = writing.whole_lines(envelope);
                                match by_chat.last_mut() {
                                    Some((last, events)) if last == chat_id => events.extend(shown),
                                    _ => by_chat.push((chat_id.clone(), shown)),
                                }
                            }
                            _ => {}
                        }
                    }
                    if lagged {
                        // The histories sent again hold what was missed of what was being written.
                        writing = Writing::default();
                    }
                    if chats_touched {
                        // A new chat's history (or every one, after events were missed) holds
                        // the batch's events of it: they are not sent again.
                        let new = self.send_chats(workspace_id, &mut chats, lagged, &mut sink).await?;
                        by_chat.retain(|(chat, _)| !new.contains(chat));
                    }
                    let shared: HashSet<&str> = chats.iter().map(|c| c.id.as_str()).collect();
                    for (chat, events) in by_chat {
                        if events.is_empty() || !shared.contains(chat.as_str()) {
                            continue;
                        }
                        sink.send(say(&FromWorkspaceDaemon::Events { chat, events }))
                            .await
                            .map_err(closed)?;
                    }
                }
                _ = notes_tick.tick() => {
                    if let Some(notes) = self.notes_to_send(workspace_id, &notes_dir, notes_max, &mut listing) {
                        sink.send(say(&notes)).await.map_err(closed)?;
                    }
                }
                _ = chats_changed.notified() => {
                    self.send_chats(workspace_id, &mut chats, false, &mut sink).await?;
                    sink.send(say(&FromWorkspaceDaemon::Suggestions {
                        suggestions: self.shared_suggestions(workspace_id, &chats),
                    }))
                    .await
                    .map_err(closed)?;
                }
                _ = suggestions_changed.notified() => {
                    sink.send(say(&FromWorkspaceDaemon::Suggestions {
                        suggestions: self.shared_suggestions(workspace_id, &chats),
                    }))
                    .await
                    .map_err(closed)?;
                }
                incoming = stream.next() => {
                    let message = match incoming {
                        Some(Ok(Message::Text(text))) => match serde_json::from_str::<ToWorkspaceDaemon>(&text) {
                            Ok(message) => message,
                            Err(_) => continue,
                        },
                        Some(Ok(Message::Ping(payload))) => {
                            let _ = sink.send(Message::Pong(payload)).await;
                            continue;
                        }
                        Some(Ok(Message::Close(_))) | None => return Ok(Ended::Closed),
                        Some(Ok(_)) => continue,
                        Some(Err(e)) => return Err(format!("The share service closed: {e}")),
                    };
                    match message {
                        ToWorkspaceDaemon::Welcome { share, suggestions, comments } => {
                            self.receive(workspace_id, &suggestions);
                            self.receive_comments(workspace_id, comments);
                            self.update_link(workspace_id, |l| l.status = Some(share));
                            self.publish(workspace_id);
                        }
                        ToWorkspaceDaemon::Suggestion { suggestion } => {
                            self.receive(workspace_id, std::slice::from_ref(&suggestion));
                        }
                        ToWorkspaceDaemon::Comments { comments } => {
                            self.receive_comments(workspace_id, comments);
                        }
                        ToWorkspaceDaemon::Viewers { viewers } => {
                            self.update_link(workspace_id, |l| {
                                if let Some(status) = &mut l.status {
                                    status.viewers = viewers;
                                }
                            });
                            self.publish(workspace_id);
                        }
                        ToWorkspaceDaemon::Refused { reason } => {
                            if reason.contains("stopped") {
                                return Ok(Ended::Stopped(reason));
                            }
                            return Ok(Ended::Refused(reason));
                        }
                    }
                }
            }
        }
    }

    /// The notes written or removed since `listing`. None while all of them, or their names, weigh
    /// more than an outside share holds (`most`): guests keep those they have, and the owner reads
    /// why in the share's state.
    fn notes_to_send(
        &self,
        workspace_id: &str,
        dir: &Path,
        most: Option<u64>,
        listing: &mut Option<Listing>,
    ) -> Option<FromWorkspaceDaemon> {
        let now = scan_notes(dir);
        let refused = most.and_then(|most| {
            let weight = now.keys().map(|path| {
                let size = std::fs::metadata(dir.join(path)).map_or(0, |m| m.len());
                note_weight(path, size)
            });
            let names = now.keys().map(|path| path.len() as u64);
            notes_refusal(weight.sum(), names.sum(), most)
        });
        let mut told = true;
        self.update_link(workspace_id, |l| {
            if let Some(status) = &mut l.status {
                told = status.notice == refused;
                status.notice = refused.clone();
            }
        });
        if !told {
            self.publish(workspace_id);
        }
        if refused.is_some() {
            return None;
        }
        notes_changed(dir, now, listing)
    }

    /// Sends the chats guests see when they changed since `chats`, and the history of each one
    /// they did not see (of every one with `all`); returns the chats whose history went.
    async fn send_chats<S>(
        &self,
        workspace_id: &str,
        chats: &mut Vec<SharedChat>,
        all: bool,
        sink: &mut S,
    ) -> std::result::Result<Vec<String>, String>
    where
        S: futures_util::Sink<Message, Error = tokio_tungstenite::tungstenite::Error> + Unpin,
    {
        let now = self.shared_chats(workspace_id);
        let known: HashSet<&str> = chats.iter().map(|c| c.id.as_str()).collect();
        let new: Vec<String> = now
            .iter()
            .filter(|c| all || !known.contains(c.id.as_str()))
            .map(|c| c.id.clone())
            .collect();
        if now != *chats {
            sink.send(say(&FromWorkspaceDaemon::Chats { chats: now.clone() }))
                .await
                .map_err(closed)?;
        }
        for chat in &new {
            for part in self.history(chat).await? {
                sink.send(part).await.map_err(closed)?;
            }
        }
        *chats = now;
        Ok(new)
    }

    /// The suggestions made on the chats a guest can see, and on no other.
    fn shared_suggestions(&self, workspace_id: &str, chats: &[SharedChat]) -> Vec<Suggestion> {
        self.d()
            .store
            .suggestions_of_workspace(workspace_id)
            .unwrap_or_default()
            .into_iter()
            .filter(|s| chats.iter().any(|c| c.id == s.chat))
            .collect()
    }

    /// The workspace's open chats, as guests list them.
    fn shared_chats(&self, workspace_id: &str) -> Vec<SharedChat> {
        let d = self.d();
        // A failed selection read must never widen a share to every chat.
        let Ok(Some(row)) = d.store.workspace_share(workspace_id) else {
            return Vec::new();
        };
        d.chats
            .list(workspace_id, false)
            .unwrap_or_default()
            .into_iter()
            .filter(|chat| {
                row.chat_ids
                    .as_ref()
                    .is_none_or(|ids| ids.contains(&chat.id))
            })
            .map(|chat| SharedChat {
                id: chat.id,
                title: chat.title.as_deref().map(mask),
                kind: chat.kind,
                agent: chat.agent,
                status: chat.status,
                created_at: chat.created_at,
            })
            .collect()
    }

    /// A chat's events so far, in messages the service takes, away from the async threads: a long
    /// chat takes a moment to read.
    async fn history(&self, chat_id: &str) -> std::result::Result<Vec<Message>, String> {
        let d = self.d();
        let chat = chat_id.to_string();
        tokio::task::spawn_blocking(move || {
            let events = d.store.events_of_chat(&chat).unwrap_or_default();
            in_parts(&chat, events.iter().filter_map(trimmed), HISTORY_PART)
        })
        .await
        .map_err(|e| e.to_string())
    }
}

/// A history in messages of about `size` bytes: the first takes the place of what the service
/// holds of the chat, the others add to it.
fn in_parts(chat: &str, events: impl Iterator<Item = EventEnvelope>, size: usize) -> Vec<Message> {
    let mut parts = vec![Vec::new()];
    let mut held = 0;
    for event in events {
        let bytes = serde_json::to_string(&event).map_or(0, |json| json.len());
        if held > 0 && held + bytes > size {
            parts.push(Vec::new());
            held = 0;
        }
        held += bytes;
        parts.last_mut().expect("a part").push(event);
    }
    let chat = chat.to_string();
    parts
        .into_iter()
        .enumerate()
        .map(|(at, events)| match at {
            0 => FromWorkspaceDaemon::History {
                chat: chat.clone(),
                events,
            },
            _ => FromWorkspaceDaemon::Events {
                chat: chat.clone(),
                events,
            },
        })
        .map(|message| say(&message))
        .collect()
}

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn guest_emails(status: &WorkspaceShareStatus) -> Vec<String> {
    status.guests.iter().map(|g| g.email.clone()).collect()
}

/// The texts the agents are writing, which guests read line by line: the shape of a credential
/// shows once its line is whole.
#[derive(Default)]
struct Writing(HashMap<Written, SoFar>);

/// A message of a chat, or the thinking before it.
#[derive(PartialEq, Eq, Hash)]
struct Written {
    chat: String,
    message: String,
    thinking: bool,
}

struct SoFar {
    /// The first piece of it, which the ones shown are made like.
    piece: EventEnvelope,
    text: String,
    shown: String,
}

impl Writing {
    /// `envelope` as guests get it: a text being written cut to the lines it completed, and before
    /// the end of a turn what was left of those it cut short.
    fn whole_lines(&mut self, envelope: &EventEnvelope) -> Vec<EventEnvelope> {
        let Event::Chat { chat_id, event, .. } = &envelope.event else {
            return Vec::new();
        };
        let of = |message: &str, thinking| Written {
            chat: chat_id.clone(),
            message: message.to_string(),
            thinking,
        };
        let (written, text) = match event {
            ChatEvent::TextDelta {
                message_id, text, ..
            } => (of(message_id, false), text),
            ChatEvent::ThinkingDelta {
                message_id, text, ..
            } => (of(message_id, true), text),
            other => {
                let mut shown = Vec::new();
                match other {
                    ChatEvent::AssistantText { message_id, .. } => {
                        self.0.remove(&of(message_id, false));
                    }
                    ChatEvent::Thinking { message_id, .. } => {
                        self.0.remove(&of(message_id, true));
                    }
                    ChatEvent::TurnEnded { .. } => {
                        let cut_short = self.0.extract_if(|written, _| written.chat == *chat_id);
                        shown.extend(cut_short.filter_map(|(_, mut so_far)| so_far.rest()));
                    }
                    _ => {}
                }
                shown.extend(trimmed(envelope));
                return shown;
            }
        };
        let so_far = self.0.entry(written).or_insert_with(|| SoFar {
            piece: envelope.clone(),
            text: String::new(),
            shown: String::new(),
        });
        so_far.and(text).into_iter().collect()
    }
}

impl SoFar {
    /// What guests may read more of the text, now that `more` came; none until a line ends.
    fn and(&mut self, more: &str) -> Option<EventEnvelope> {
        self.text.push_str(more);
        if !more.contains('\n') {
            return None;
        }
        self.up_to(self.text.rfind('\n')? + 1)
    }

    /// What they did not read yet of a text that goes no further.
    fn rest(&mut self) -> Option<EventEnvelope> {
        self.up_to(self.text.len())
    }

    fn up_to(&mut self, end: usize) -> Option<EventEnvelope> {
        let shown = mask(&self.text[..end]);
        let more = shown.strip_prefix(&self.shown)?.to_string();
        self.shown = shown;
        if more.is_empty() {
            return None;
        }
        let mut piece = self.piece.clone();
        if let Event::Chat {
            event: ChatEvent::TextDelta { text, .. } | ChatEvent::ThinkingDelta { text, .. },
            ..
        } = &mut piece.event
        {
            *text = more;
        }
        Some(piece)
    }
}

/// A chat event as guests get it, or none for what stays on the Mac: the user's shell commands
/// and their output, images and files, a permission's input, the user's answers as they gave them, a
/// tool's long result, and what the app keeps beside the conversation (tasks' progress, context, MCP
/// servers, shares). Every text of it is masked.
pub fn trimmed(envelope: &EventEnvelope) -> Option<EventEnvelope> {
    let Event::Chat {
        workspace_id,
        chat_id,
        event,
    } = &envelope.event
    else {
        return None;
    };
    let event = match event.clone() {
        ChatEvent::Suggestions { .. }
        | ChatEvent::ShareComments { .. }
        | ChatEvent::DesignShare { .. }
        | ChatEvent::DesignParticipants { .. }
        | ChatEvent::PermissionCheck { .. }
        | ChatEvent::TaskProgress { .. }
        | ChatEvent::PromptSuggestion { .. }
        | ChatEvent::ContextUsage { .. }
        | ChatEvent::McpStatus { .. }
        | ChatEvent::AccountLost { .. }
        | ChatEvent::PermissionModeEffective { .. }
        | ChatEvent::ShellStarted { .. }
        | ChatEvent::ShellEnded { .. }
        | ChatEvent::Notice { publication: Some(_), .. }
        // What was answered to a question stays between the user and the agent.
        | ChatEvent::UserMessage {
            answers_to: Some(_),
            ..
        } => return None,
        ChatEvent::UserMessage {
            text,
            queued,
            message_id,
            suggested_by,
            delegated_answer,
            merged_pr,
            conflicting_prs,
            released_prs,
            ..
        } => ChatEvent::UserMessage {
            text,
            queued,
            attachments: None,
            message_id,
            suggested_by,
            delegated_answer,
            merged_pr,
            conflicting_prs,
            released_prs,
            answers_to: None,
        },
        ChatEvent::ToolResult {
            tool_use_id,
            output,
            is_error,
            ..
        } => ChatEvent::ToolResult {
            tool_use_id,
            output: cut(mask(&output), TOOL_OUTPUT_MAX),
            is_error,
            images: None,
            attachments: None,
        },
        ChatEvent::PermissionRequest {
            request_id,
            tool_name,
            title,
            agent,
            ..
        } => ChatEvent::PermissionRequest {
            request_id,
            tool_name,
            input: serde_json::Value::Null,
            title,
            agent,
            always: None,
        },
        ChatEvent::McpElicitation {
            request_id,
            server_name,
            message,
            error,
            rule,
            kept_in,
            ..
        } => ChatEvent::McpElicitation {
            request_id,
            server_name,
            message,
            schema: None,
            url: None,
            error,
            rule,
            kept_in,
        },
        ChatEvent::RequestResolved {
            request_id,
            outcome,
            rules,
            run_command,
            ..
        } => ChatEvent::RequestResolved {
            request_id,
            outcome,
            rules,
            run_command,
            answers: None,
        },
        other => other,
    };
    let mut event = serde_json::to_value(event).ok()?;
    mask_texts(&mut event);
    let event = serde_json::from_value(event).ok()?;
    Some(EventEnvelope {
        seq: envelope.seq,
        ts: envelope.ts.clone(),
        event: Event::Chat {
            workspace_id: workspace_id.clone(),
            chat_id: chat_id.clone(),
            event,
        },
    })
}

fn mask_texts(value: &mut serde_json::Value) {
    match value {
        serde_json::Value::String(text) => *text = mask(text),
        serde_json::Value::Array(items) => items.iter_mut().for_each(mask_texts),
        serde_json::Value::Object(fields) => fields.values_mut().for_each(mask_texts),
        _ => {}
    }
}

/// At most `max` bytes of a text, cut on a character, saying how much was left out.
fn cut(text: String, max: usize) -> String {
    if text.len() <= max {
        return text;
    }
    let mut end = max;
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    format!(
        "{}\n… {} more bytes on the owner's Mac",
        &text[..end],
        text.len() - end
    )
}

/// The notes written or removed between `listing`, none at first, and `now`, which takes its place;
/// none when nothing changed. The first are said even without a note: the service then drops those
/// it kept.
fn notes_changed(
    dir: &Path,
    now: Listing,
    listing: &mut Option<Listing>,
) -> Option<FromWorkspaceDaemon> {
    let (changed, removed) = crate::share::diff(listing.as_ref(), &now);
    if listing.is_some() && changed.is_empty() && removed.is_empty() {
        return None;
    }
    let now = listing.insert(now);
    let changed = changed
        .into_iter()
        .filter_map(|path| {
            let text = std::fs::read_to_string(dir.join(&path)).ok()?;
            Some(SharedNote {
                modified_ms: now.get(&path).copied().unwrap_or(0),
                path,
                text: mask(&text),
            })
        })
        .collect();
    Some(FromWorkspaceDaemon::Notes { changed, removed })
}

/// The markdown files of a notes folder, by relative path, with when they changed: dotfiles,
/// the design folders, the saved images and files too large are left out.
pub fn scan_notes(dir: &Path) -> Listing {
    let mut out = BTreeMap::new();
    walk_notes(dir, Path::new(""), 0, &mut out);
    out
}

fn walk_notes(root: &Path, relative: &Path, depth: usize, out: &mut Listing) {
    if depth > NOTES_DEPTH {
        return;
    }
    let Ok(entries) = std::fs::read_dir(root.join(relative)) else {
        return;
    };
    for entry in entries.flatten() {
        let name = entry.file_name();
        let name = name.to_string_lossy();
        if name.starts_with('.') {
            continue;
        }
        let Ok(kind) = entry.file_type() else {
            continue;
        };
        let path = relative.join(&*name);
        if kind.is_dir() {
            if depth == 0 && SKIPPED_NOTE_DIRS.contains(&&*name) {
                continue;
            }
            walk_notes(root, &path, depth + 1, out);
        } else if kind.is_file()
            && path
                .extension()
                .is_some_and(|e| e.eq_ignore_ascii_case("md"))
            && entry.metadata().is_ok_and(|m| m.len() <= MAX_NOTE_BYTES)
        {
            out.insert(
                path.to_string_lossy().into_owned(),
                modified_ms(&root.join(&path)),
            );
        }
    }
}

/// A markdown note that lands in the folder of the shared notes, nothing hidden.
fn safe_note_path(path: &str) -> bool {
    !path.is_empty()
        && !path.contains(['\\', '\0', ':'])
        && path
            .split('/')
            .all(|part| !part.is_empty() && !part.starts_with('.'))
        && path.to_ascii_lowercase().ends_with(".md")
}

/// The id of a workspace share's link, `<service>/w/<id>`, when the link is on one of the
/// service's addresses (`origins`, `https://…`); none for any other link.
fn workspace_share_id<'a>(
    link: &str,
    origins: impl IntoIterator<Item = &'a String>,
) -> Option<String> {
    let url = reqwest::Url::parse(link.trim()).ok()?;
    let id = url
        .path()
        .trim_end_matches('/')
        .strip_prefix("/w/")
        .filter(|id| {
            id.len() >= 8 && id.len() <= 64 && id.bytes().all(|b| b.is_ascii_hexdigit())
        })?;
    let ours = origins.into_iter().any(|origin| {
        reqwest::Url::parse(origin.trim()).is_ok_and(|origin| origin.origin() == url.origin())
    });
    (ours && url.username().is_empty() && url.password().is_none()).then(|| id.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use chauffeur_protocol::model::{Attachment, ImageInput};

    #[test]
    fn a_workspace_link_is_taken_on_any_of_the_services_addresses_only() {
        let origins = [
            "https://design.example".to_string(),
            "https://share.example/".to_string(),
            "https://old.example".to_string(),
        ];
        for (link, id) in [
            (
                "https://design.example/w/0123456789abcdef",
                "0123456789abcdef",
            ),
            (
                " https://share.example/w/0123456789ABCDEF/ ",
                "0123456789ABCDEF",
            ),
            ("https://old.example/w/0123456789abcdef", "0123456789abcdef"),
        ] {
            assert_eq!(
                workspace_share_id(link, &origins).as_deref(),
                Some(id),
                "{link}"
            );
        }
        for link in [
            "https://other.example/w/0123456789abcdef",
            "http://share.example/w/0123456789abcdef",
            "https://user:pw@share.example/w/0123456789abcdef",
            "https://share.example/s/0123456789abcdef",
            "https://share.example/w/not-hex",
            "https://share.example/w/0123",
            "not a link",
        ] {
            assert!(workspace_share_id(link, &origins).is_none(), "{link}");
        }
    }

    #[test]
    fn a_share_preview_counts_what_the_import_copies() {
        let chat = |id: &str, kind: &str| serde_json::json!({ "id": id, "title": null, "kind": kind, "agent": "claude", "status": "idle", "created_at": "2026-11-04T10:00:00Z" });
        let author = serde_json::json!({ "name": "Alice", "email": "alice@example.com" });
        let snapshot: chauffeur_protocol::workspace_share::WorkspaceShareSnapshot =
            serde_json::from_value(serde_json::json!({
                "id": "abcdef12", "title": "Checkout redesign", "owner": author, "me": author,
                "role": "viewer", "chats": [chat("a", "chat"), chat("b", "design"), chat("c", "chat")],
                "notes": [{ "path": "plan.md", "text": "# Plan", "modified_ms": 1 }],
                "suggestions": [], "viewers": [], "online": false, "last_push_at": 1_762_300_000_000u64,
            }))
            .unwrap();
        let preview = preview_of(&snapshot);
        assert_eq!(preview.title, "Checkout redesign");
        assert_eq!(preview.owner.name, "Alice");
        assert_eq!((preview.chats, preview.designs, preview.notes), (3, 1, 1));
        assert_eq!(preview.last_push_at, Some(1_762_300_000_000));
    }

    fn envelope(event: ChatEvent) -> EventEnvelope {
        EventEnvelope {
            seq: Some(7),
            ts: "2026-10-29T10:00:00Z".into(),
            event: Event::Chat {
                workspace_id: "w".into(),
                chat_id: "c".into(),
                event,
            },
        }
    }

    fn event_of(envelope: Option<EventEnvelope>) -> ChatEvent {
        match envelope.expect("shared").event {
            Event::Chat { event, .. } => event,
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn guests_get_no_shell_output_no_images_and_no_permission_input() {
        for kept_home in [
            ChatEvent::ShellStarted {
                shell_id: "s".into(),
                command: "env".into(),
            },
            ChatEvent::PromptSuggestion { text: "x".into() },
            ChatEvent::Suggestions {
                suggestions: Vec::new(),
            },
        ] {
            assert!(trimmed(&envelope(kept_home)).is_none());
        }
        let attachment: Attachment =
            serde_json::from_value(serde_json::json!({"file": "a.png", "name": "a.png", "media_type": "image/png", "size": 3, "path": "/w/.chauffeur/attachments/a.png"}))
                .unwrap();
        let ChatEvent::UserMessage {
            attachments, text, ..
        } = event_of(trimmed(&envelope(ChatEvent::UserMessage {
            text: "look".into(),
            queued: false,
            attachments: Some(vec![attachment.clone()]),
            message_id: None,
            suggested_by: None,
            delegated_answer: None,
            merged_pr: None,
            conflicting_prs: None,
            released_prs: None,
            answers_to: None,
        })))
        else {
            panic!()
        };
        assert_eq!((text.as_str(), attachments), ("look", None));
        let ChatEvent::ToolResult {
            output,
            images,
            attachments,
            ..
        } = event_of(trimmed(&envelope(ChatEvent::ToolResult {
            tool_use_id: "t".into(),
            output: "é".repeat(TOOL_OUTPUT_MAX),
            is_error: false,
            images: Some(vec![ImageInput::default()]),
            attachments: Some(vec![attachment]),
        })))
        else {
            panic!()
        };
        assert!(images.is_none() && attachments.is_none());
        assert!(output.len() < TOOL_OUTPUT_MAX + 100);
        assert!(output.ends_with("more bytes on the owner's Mac"));
        let ChatEvent::PermissionRequest {
            input, tool_name, ..
        } = event_of(trimmed(&envelope(ChatEvent::PermissionRequest {
            request_id: "r".into(),
            tool_name: "Bash".into(),
            input: serde_json::json!({"command": "cat .env"}),
            title: None,
            agent: None,
            always: None,
        })))
        else {
            panic!()
        };
        assert_eq!(
            (tool_name.as_str(), input),
            ("Bash", serde_json::Value::Null)
        );
        let answered = |answers| ChatEvent::RequestResolved {
            request_id: "q".into(),
            outcome: "answered".into(),
            rules: None,
            run_command: None,
            answers,
        };
        let answers = [("Which key?".to_string(), "hunter2".to_string())].into();
        assert_eq!(
            event_of(trimmed(&envelope(answered(Some(answers))))),
            answered(None)
        );
        // Those that started the agent again after a restart.
        let answer = ChatEvent::UserMessage {
            text: "> Which key?\n\nhunter2".into(),
            queued: false,
            attachments: None,
            message_id: None,
            suggested_by: None,
            delegated_answer: None,
            merged_pr: None,
            conflicting_prs: None,
            released_prs: None,
            answers_to: Some("q".into()),
        };
        assert!(trimmed(&envelope(answer)).is_none());
        let text = ChatEvent::AssistantText {
            message_id: "m".into(),
            text: "Here is the plan".into(),
            parent_tool_use_id: None,
        };
        let shared = trimmed(&envelope(text.clone())).unwrap();
        assert_eq!(shared.seq, Some(7));
        assert_eq!(event_of(Some(shared)), text);
    }

    #[test]
    fn guests_read_no_credential_in_a_call_its_result_or_a_message() {
        let key = "ghp_ABCDEFGHIJKLMNOPQRSTUVWX";
        let ChatEvent::ToolCall { input, name, .. } = event_of(trimmed(&envelope(
            ChatEvent::ToolCall {
                tool_use_id: "t".into(),
                name: "Bash".into(),
                input: serde_json::json!({"command": format!("git push https://me:{key}@github.com/a/b"), "timeout": 5}),
                parent_tool_use_id: None,
            },
        ))) else {
            panic!()
        };
        assert_eq!(
            (name.as_str(), input),
            (
                "Bash",
                serde_json::json!({"command": "git push https://me:[redacted]@github.com/a/b", "timeout": 5})
            )
        );
        // One that the cut would halve is masked before it.
        let ChatEvent::ToolResult { output, .. } =
            event_of(trimmed(&envelope(ChatEvent::ToolResult {
                tool_use_id: "t".into(),
                output: format!("{}{key} and more", " ".repeat(TOOL_OUTPUT_MAX - 10)),
                is_error: false,
                images: None,
                attachments: None,
            })))
        else {
            panic!()
        };
        assert!(output.trim_start().starts_with("[redacted]"), "{output}");
        let ChatEvent::AssistantText { text, .. } =
            event_of(trimmed(&envelope(ChatEvent::AssistantText {
                message_id: "m".into(),
                text: format!("The key is {key}."),
                parent_tool_use_id: None,
            })))
        else {
            panic!()
        };
        assert_eq!(text, "The key is [redacted].");
    }

    #[test]
    fn a_long_history_goes_in_parts_the_first_replacing_what_was_held() {
        let events = |count: usize| {
            (0..count).map(|i| {
                envelope(ChatEvent::AssistantText {
                    message_id: format!("m{i}"),
                    text: "x".repeat(100),
                    parent_tool_use_id: None,
                })
            })
        };
        let parts: Vec<(&str, usize)> = in_parts("c", events(5), 600)
            .iter()
            .map(|part| {
                let Message::Text(text) = part else { panic!() };
                match serde_json::from_str(text).unwrap() {
                    FromWorkspaceDaemon::History { events, .. } => ("history", events.len()),
                    FromWorkspaceDaemon::Events { events, .. } => ("events", events.len()),
                    other => panic!("{other:?}"),
                }
            })
            .collect();
        assert_eq!(parts, [("history", 2), ("events", 2), ("events", 1)]);
        assert_eq!(
            in_parts("c", events(0), 600).len(),
            1,
            "an empty chat clears"
        );
    }

    #[test]
    fn a_text_being_written_reaches_guests_by_whole_lines_masked() {
        let texts = |events: Vec<EventEnvelope>| -> Option<String> {
            let texts = events.into_iter().filter_map(|e| match event_of(Some(e)) {
                ChatEvent::TextDelta { text, .. } => Some(text),
                _ => None,
            });
            texts.reduce(|all, text| all + &text)
        };
        let mut writing = Writing::default();
        let mut piece = |chat: &str, text: &str| {
            let mut envelope = envelope(ChatEvent::TextDelta {
                message_id: "m".into(),
                text: text.into(),
                parent_tool_use_id: None,
            });
            if let Event::Chat { chat_id, .. } = &mut envelope.event {
                *chat_id = chat.into();
            }
            texts(writing.whole_lines(&envelope))
        };
        assert_eq!(piece("c", "Use ghp_ABCDEFGHIJ"), None);
        assert_eq!(piece("d", "elsewhere\n").as_deref(), Some("elsewhere\n"));
        assert_eq!(
            piece("c", "KLMNOPQRSTUVWX\nthen").as_deref(),
            Some("Use [redacted]\n")
        );
        assert_eq!(
            piece("c", " this:\n-----BEGIN PRIVATE KEY-----\nMIIE").as_deref(),
            Some("then this:\n[redacted]")
        );
        assert_eq!(piece("c", "vQ\n"), None);
        assert_eq!(
            piece("c", "-----END PRIVATE KEY-----\nDone.\n").as_deref(),
            Some("\nDone.\n")
        );
        // Interrupted, a text is never given whole: its last words come before the turn's end.
        assert_eq!(piece("c", "One more"), None);
        let ended = |chat: &str| {
            let mut envelope = envelope(
                serde_json::from_value(serde_json::json!({
                    "type": "turn_ended", "outcome": "interrupted", "duration_ms": null,
                    "cost_usd": null, "context_tokens": null, "error": null,
                }))
                .unwrap(),
            );
            if let Event::Chat { chat_id, .. } = &mut envelope.event {
                *chat_id = chat.into();
            }
            envelope
        };
        assert_eq!(writing.whole_lines(&ended("d")).len(), 1);
        let end = writing.whole_lines(&ended("c"));
        assert_eq!(end.len(), 2);
        assert!(matches!(
            event_of(end.last().cloned()),
            ChatEvent::TurnEnded { .. }
        ));
        assert_eq!(texts(end).as_deref(), Some("One more"));
        assert!(writing.0.is_empty());
    }

    #[test]
    fn imported_notes_cannot_be_hidden_or_escape_their_folder() {
        for valid in ["plan.md", "adr/0001.MD"] {
            assert!(safe_note_path(valid));
        }
        for invalid in [
            "../escape.md",
            "/absolute.md",
            ".claude/settings.md",
            "a/../x.md",
            "a//x.md",
            "a\\x.md",
            "hooks.sh",
            "a\0.md",
            "C:/x.md",
        ] {
            assert!(!safe_note_path(invalid), "{invalid}");
        }
    }

    #[test]
    fn a_short_result_is_kept_whole_and_a_long_one_cut_on_a_character() {
        assert_eq!(cut("abc".into(), 8), "abc");
        let cut_text = cut("aé".repeat(10), 4);
        assert!(cut_text.starts_with("aéa\n"), "{cut_text}");
    }

    #[test]
    fn the_notes_shared_are_the_markdown_outside_designs_and_attachments() {
        let dir = tempfile::tempdir().unwrap();
        let d = dir.path();
        for folder in ["plans", "designs/c1", "attachments", ".claude"] {
            std::fs::create_dir_all(d.join(folder)).unwrap();
        }
        for (path, body) in [
            ("adr.md", "# ADR"),
            ("plans/split.MD", "plan"),
            ("notes.txt", "x"),
            ("designs/c1/brief.md", "brief"),
            ("attachments/a.md", "a"),
            (".claude/memory.md", "m"),
        ] {
            std::fs::write(d.join(path), body).unwrap();
        }
        std::fs::write(d.join("huge.md"), vec![b'a'; MAX_NOTE_BYTES as usize + 1]).unwrap();
        assert_eq!(
            scan_notes(d).keys().collect::<Vec<_>>(),
            ["adr.md", "plans/split.MD"]
        );
        let none = notes_changed(&d.join("plans/none"), Listing::new(), &mut None);
        assert!(none.is_some(), "the service then drops those it kept");
        let mut listing = None;
        let mut sent = || notes_changed(d, scan_notes(d), &mut listing);
        let Some(FromWorkspaceDaemon::Notes { changed, removed }) = sent() else {
            panic!("the first scan sends every note")
        };
        assert_eq!(changed.len(), 2);
        assert!(removed.is_empty());
        assert!(sent().is_none(), "nothing changed");
        std::fs::remove_file(d.join("adr.md")).unwrap();
        let Some(FromWorkspaceDaemon::Notes { changed, removed }) = sent() else {
            panic!()
        };
        assert!(changed.is_empty());
        assert_eq!(removed, ["adr.md"]);
    }
}
