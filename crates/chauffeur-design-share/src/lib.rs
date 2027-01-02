//! The share service (docs/SPEC.md): the hosted, live copy of what a user shares with people they
//! name by e-mail, whatever their address, or with their team domain. A reader signs in with a
//! Google account of an invited address, or with a sign-in link e-mailed to it (sign_in.rs); an
//! account of the share's team domain gets in too.
//!
//! - A design share (story 51, `/s/<id>`): a design chat's canvas, for reviewers. The owner's
//!   daemon creates a share, uploads the design's files and keeps one WebSocket for the comments;
//!   a reviewer's page reads the files and the comments and keeps one WebSocket for what
//!   changes. It never sees a chat: a daemon sends only a design's files and `comments.json`.
//! - A workspace share (story 53, `/w/<id>`, workspace.rs): a workspace's chats, live, and the
//!   markdown of its notes, for guests who look or also suggest messages to its agents. The
//!   daemon pushes the chats' events (trimmed by it) and the notes; never terminals, diffs or the
//!   repos' files.
//!
//! The service keeps shares, guests, comments, chats' events and notes in SQLite and a design's
//! files on disk; it uses a session cookie for the page and read-only leases for sandboxed
//! screens. It e-mails invitees (mail.rs), within limits for owners who are not members.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use axum::Json;
use axum::Router;
use axum::body::{Body, Bytes};
use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{Path as UrlPath, RawQuery, State};
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::{AppendHeaders, Html, IntoResponse, Response};
use axum::routing::{delete, get, post};
use chauffeur_protocol::client::CanvasResult;
use chauffeur_protocol::client::CommentAuthor;
use chauffeur_protocol::design_share::{
    MentionPlace, SHARE_PROTOCOL_VERSION, ShareParams, ShareSessionParams, ShareSnapshot,
    ShareStatus, SharedDesign, ToDaemon, ToReviewer,
};
use mail::{Email, Footer};
use serde::Serialize;
use tokio::sync::{OwnedSemaphorePermit, Semaphore, mpsc};

pub mod files;
pub mod google;
mod link_preview;
pub mod mail;
mod mentions;
pub mod meter;
mod mobile;
mod moderation;
mod pressure;
pub use moderation::Policies;
mod questions;
mod render;
pub mod ses;
pub mod session;
mod sign_in;
pub mod store;
mod workspace;
mod workspace_ws;
mod ws;

use files::Files;
use session::Sessions;
use store::{EmailKind, ShareRow, Store};

/// People a member's share names, at most.
const MAX_REVIEWERS: usize = 50;
/// People the share of an owner who is not a member names, at most.
const MAX_INVITEES: usize = 20;
const DAY_MS: u64 = 24 * 3600 * 1000;
// Pages share one encoded update. A lagging page reconnects for a fresh snapshot.
#[derive(Clone)]
enum PageUpdate {
    Refresh,
    Message(Message, bool),
}
type PageSender = tokio::sync::broadcast::Sender<PageUpdate>;
/// A queue holds at most 64 small daemon messages or eight page updates.
/// Large page changes become a request to read the current snapshot.
fn bounded_json(value: &impl Serialize, limit: usize) -> Option<String> {
    struct Buffer(Vec<u8>, usize);
    impl std::io::Write for Buffer {
        fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
            if bytes.len() > self.1 - self.0.len() {
                return Err(std::io::ErrorKind::FileTooLarge.into());
            }
            self.0.extend_from_slice(bytes);
            Ok(bytes.len())
        }
        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }
    let mut buffer = Buffer(Vec::new(), limit);
    serde_json::to_writer(&mut buffer, value).ok()?;
    String::from_utf8(buffer.0).ok()
}

fn page_update(value: &impl Serialize, last: bool) -> PageUpdate {
    let Some(json) = bounded_json(value, MAX_UPDATE) else {
        return PageUpdate::Refresh;
    };
    PageUpdate::Message(Message::Text(json.into()), last)
}

/// Sends a page a message that weighs what its share holds: in parts past `PART`.
async fn send_whole(socket: &mut WebSocket, message: impl Serialize) -> Result<(), axum::Error> {
    let json = serde_json::to_string(&message).expect("messages serialize");
    drop(message);
    if json.len() <= PART {
        return socket.send(Message::Text(json.into())).await;
    }
    let mut rest = json.as_str();
    while !rest.is_empty() {
        let (text, after) = rest.split_at(rest.floor_char_boundary(PART));
        let part = serde_json::json!({"type": "part", "text": text, "last": after.is_empty()});
        socket.send(Message::Text(part.to_string().into())).await?;
        rest = after;
    }
    Ok(())
}

const MB: u64 = 1024 * 1024;
/// What a share holds, at most; so do the open shares of an owner who is not a member, together.
const MAX_HELD: u64 = 500 * MB;
/// The shares an owner who is not a member has open, at most.
const MAX_OPEN_SHARES: u64 = 100;
/// What is left free on the disk, which the service shares with others: nothing more is taken below.
const DISK_KEPT: u64 = 2 * 1024 * MB;
/// What the daemons that have not said who they are yet may make the service hold, together.
const UNKNOWN_MB: usize = 96;
const OUTSIDE_MB: usize = 96;
/// What the shares of people outside the team take to be read, together.
const READING_MB: usize = 64;
/// What one account takes of it: four discussions at their largest, and room left for others.
const READER_MB: usize = 16;
/// What is loaded of an outside share to be read, notes and files aside, at most; so is what the team
/// and its guests read together of the long ones.
const WHOLE: u64 = 64 * MB;
/// A JSON body, at most: a file and a preview are read on their own.
const MAX_JSON: usize = 128 * 1024;
/// What a page hears at once, at most: past it, it reads the share again.
const MAX_UPDATE: usize = 256 * 1024;
/// A page's largest message: until it closes, a connection keeps room for the largest it was sent.
const PART: usize = MB as usize;
type Room = Vec<OwnedSemaphorePermit>;
/// How long such a daemon waits for its turn.
const ROOM_TIMEOUT: Duration = Duration::from_secs(5);
/// A reader's largest message: a comment with its passage.
pub(crate) const MAX_READER_MESSAGE: usize = 256 * 1024;
const MAX_TITLE: usize = 200;
const DEFAULT_TITLE: &str = "Design";

/// Who a request is: a Google account's verified e-mail, or the address a sign-in link went to.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct Identity {
    #[serde(skip)]
    generation: u64,
    #[serde(skip)]
    session: Option<String>,
    /// Lowercase.
    pub email: String,
    pub name: String,
    /// The account's Google Workspace domain, lowercase, from its ID token: none for a personal
    /// Google account or a sign-in link. What lets it into a share's team domain.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub hd: Option<String>,
}

impl Identity {
    /// With the e-mail's first name when Google gave none.
    pub fn new(email: &str, name: Option<&str>) -> Identity {
        let email = email.trim().to_lowercase();
        let name = name
            .map(str::trim)
            .filter(|n| !n.is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| first_name(&email));
        Identity {
            email,
            name,
            hd: None,
            generation: 0,
            session: None,
        }
    }

    /// The same, of the Google Workspace domain `hd` when there is one.
    pub fn in_workspace(self, hd: Option<&str>) -> Identity {
        Identity {
            hd: hd
                .map(|hd| hd.trim().to_lowercase())
                .filter(|hd| !hd.is_empty()),
            ..self
        }
    }

    pub fn author(&self) -> CommentAuthor {
        CommentAuthor {
            name: self.name.clone(),
            email: self.email.clone(),
        }
    }
}

/// What a person is called before the service knows their name: their address's first word.
pub(crate) fn first_name(email: &str) -> String {
    let local = email.split('@').next().unwrap_or(email);
    let first = local.split(['.', '_', '-']).next().unwrap_or(local);
    let mut chars = first.chars();
    chars
        .next()
        .map_or_else(String::new, |c| c.to_uppercase().chain(chars).collect())
}

/// How a daemon or a page proves who its user is.
pub enum Auth {
    /// A Google ID token for one of our OAuth clients, of any Google account.
    Google(google::Verifier),
    /// `dev:<email>` in place of a token, unchecked: for a server on loopback, in development
    /// and tests. The account is of the Google Workspace of its e-mail's domain, but at
    /// `gmail.com`, a personal account.
    InsecureDev,
}

pub struct Config {
    /// Where reviewers open design shares, without a trailing slash (`https://design.example.com`);
    /// also the address of the links that stop e-mails.
    pub public_url: String,
    /// Where guests open workspace shares, without a trailing slash (`https://share.example.com`);
    /// none: `public_url`.
    pub workspace_url: Option<String>,
    /// The parent domain of the service's hosts (`example.com`): a session made on one of them
    /// serves all of them. None: each host signs in on its own.
    pub cookie_domain: Option<String>,
    /// The verified Workspace domain for members. Members have no limit on
    /// invitations. None: every owner has.
    pub member_domain: Option<String>,
    /// The site "Shared with Chauffeur" links to, in e-mails and on the page; none: no link.
    pub site_url: Option<String>,
    /// The key sessions and the links that stop e-mails are signed with, kept by the operator;
    /// none draws one at start, and a restart signs everyone out.
    pub session_key: Option<[u8; 32]>,
    /// The web OAuth client the page signs reviewers in with; none in development.
    pub web_client_id: Option<String>,
    /// The reviewer page's build (`index.html`, `assets/`); none serves a placeholder.
    pub web_dir: Option<PathBuf>,
    /// `Secure` on the session cookie: off for a server on plain http in development.
    pub secure_cookies: bool,
    /// How invitations and sign-in links leave.
    pub mailer: mail::Mailer,
}

pub struct Service {
    pressure: pressure::Pressure,
    policies: Policies,
    access: tokio::sync::broadcast::Sender<Option<String>>,
    auth: Auth,
    pub store: Store,
    pub files: Files,
    sessions: Sessions,
    renders: render::Renders,
    mobile: mobile::Codes,
    /// The page's files already asked for (`asset`).
    assets: Mutex<HashMap<PathBuf, Bytes>>,
    config: Config,
    next_id: AtomicU64,
    live: Mutex<HashMap<String, Live>>,
    workspace_live: Mutex<HashMap<String, workspace::Live>>,
    /// The signed-in daemons listening for their user's mentions, by lowercase e-mail.
    users: Mutex<HashMap<String, Vec<mentions::UserConnection>>>,
    /// Held from counting an address's or owner's e-mails to recording those sent, so that two
    /// requests at once never pass a limit together.
    mail_count: Mutex<()>,
    pages: Mutex<HashMap<String, std::sync::Weak<Semaphore>>>,
    outside_mb: Arc<Semaphore>,
    /// What is being read of the shares of owners who are not members, and by each account.
    reading_mb: Arc<Semaphore>,
    readers: Mutex<HashMap<String, std::sync::Weak<Semaphore>>>,
    /// Held to read one of those shares larger than an account's part.
    large_read: Arc<Semaphore>,
    /// What the team and its guests are reading of the long shares.
    team_mb: Arc<Semaphore>,
    accounts: Mutex<HashMap<String, std::sync::Weak<Semaphore>>>,
    unknown_mb: Arc<Semaphore>,
}

/// Who is connected to a share now.
#[derive(Default)]
struct Live {
    daemon: Option<(u64, mpsc::Sender<ToDaemon>)>,
    reviewers: Vec<ReviewerConnection>,
    follow: ws::Follow,
}

struct ReviewerConnection {
    id: u64,
    identity: Identity,
    tx: crate::PageSender,
}

/// A refusal the client reads: the status, and one sentence.
#[derive(Debug)]
pub struct Reject(StatusCode, String);

impl IntoResponse for Reject {
    fn into_response(self) -> Response {
        (self.0, Json(serde_json::json!({ "error": self.1 }))).into_response()
    }
}

fn internal(error: impl std::fmt::Display) -> Reject {
    tracing::error!(%error, "a request failed");
    Reject(
        StatusCode::INTERNAL_SERVER_ERROR,
        "Something failed on the share service; try again".into(),
    )
}

pub fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

pub fn random_hex(bytes: usize) -> String {
    (0..bytes)
        .map(|_| format!("{:02x}", rand::random::<u8>()))
        .collect()
}

impl Service {
    pub fn new(store: Store, files: Files, auth: Auth, config: Config) -> Arc<Service> {
        Self::with_policies(store, files, auth, config, Policies::default())
    }

    pub fn with_policies(
        mut store: Store,
        files: Files,
        auth: Auth,
        config: Config,
        policies: Policies,
    ) -> Arc<Service> {
        files.clear_pending();
        store.member_domain = config.member_domain.clone();
        store.allowance = policies.outside_storage_mb.map(|mb| store::Allowance {
            bytes: mb * MB,
            member_domain: config.member_domain.clone(),
        });
        for share in store.shares_to_count().unwrap_or_default() {
            if let Err(error) = store.set_bytes(&share, files.bytes(&share)) {
                tracing::warn!(%error, share, "what a share holds could not be counted");
            }
        }
        Arc::new(Service {
            pressure: Default::default(),
            policies,
            access: tokio::sync::broadcast::channel(32).0,
            auth,
            store,
            files,
            sessions: Sessions::new(config.session_key, config.secure_cookies)
                .for_domain(config.cookie_domain.as_deref()),
            renders: render::Renders::default(),
            mobile: mobile::Codes::default(),
            assets: Mutex::default(),
            config,
            next_id: AtomicU64::new(1),
            live: Mutex::new(HashMap::new()),
            workspace_live: Mutex::new(HashMap::new()),
            users: Mutex::new(HashMap::new()),
            mail_count: Mutex::new(()),
            accounts: Mutex::default(),
            pages: Mutex::default(),
            outside_mb: Arc::new(Semaphore::new(OUTSIDE_MB)),
            reading_mb: Arc::new(Semaphore::new(READING_MB)),
            readers: Mutex::default(),
            large_read: Arc::new(Semaphore::new(1)),
            team_mb: Arc::new(Semaphore::new((WHOLE / MB) as usize)),
            unknown_mb: Arc::new(Semaphore::new(UNKNOWN_MB)),
        })
    }

    pub fn router(self: &Arc<Service>) -> Router {
        self.watch_access();
        pressure::watch(self);
        Router::new()
            .route(
                "/v1/{kind}/{id}/report",
                post(moderation::report).layer(axum::extract::DefaultBodyLimit::max(8192)),
            )
            .route("/health", get(|| async { "ok" }))
            .route("/", get(|| async { "Chauffeur shares" }))
            .route("/v1/config", get(config))
            .route("/v1/shares", get(list_shares).post(create_share))
            .route(
                "/v1/shares/{id}",
                get(get_share).patch(patch_share).delete(delete_share),
            )
            .route(
                "/v1/shares/{id}/files/{*path}",
                get(get_file).put(put_file).delete(delete_file),
            )
            .route("/v1/shares/{id}/daemon", get(daemon_upgrade))
            .route("/v1/shares/{id}/snapshot", get(snapshot))
            .route("/v1/shares/{id}/canvas", get(canvas))
            .route(
                "/v1/shares/{id}/questions",
                get(questions::list).post(questions::publish),
            )
            .route(
                "/v1/shares/{id}/questions/{question}/vote",
                post(questions::vote),
            )
            .route("/v1/shares/{id}/render/{token}/{*path}", get(render_file))
            .route("/v1/shares/{id}/reviewer", get(reviewer_upgrade))
            .route("/v1/shares/{id}/about", get(sign_in::design_about))
            .route("/v1/shares/{id}/mobile-authorize", post(mobile::authorize))
            .route("/v1/shares/{id}/mobile-session", post(mobile::exchange))
            .route("/v1/shares/{id}/sign-in-link", post(sign_in::design_link))
            .route("/v1/workspace-shares", post(workspace::create))
            .route(
                "/v1/workspace-shares/{id}",
                get(workspace::get)
                    .patch(workspace::patch)
                    .delete(workspace::delete),
            )
            .route(
                "/v1/workspace-shares/{id}/daemon",
                get(workspace::daemon_upgrade),
            )
            .route(
                "/v1/workspace-shares/{id}/snapshot",
                get(workspace::snapshot),
            )
            .route(
                "/v1/workspace-shares/{id}/chats/{chat}/events",
                get(workspace::chat_events),
            )
            .route(
                "/v1/workspace-shares/{id}/comments",
                post(workspace::add_comment),
            )
            .route(
                "/v1/workspace-shares/{id}/comments/{comment}",
                delete(workspace::delete_comment_of_owner),
            )
            .route(
                "/v1/workspace-shares/{id}/guest",
                get(workspace::guest_upgrade),
            )
            .route(
                "/v1/workspace-shares/{id}/about",
                get(sign_in::workspace_about),
            )
            .route(
                "/v1/workspace-shares/{id}/sign-in-link",
                post(sign_in::workspace_link),
            )
            .route("/v1/session", post(session).delete(end_session))
            .route("/v1/session/link", post(sign_in::session_from_link))
            .route(
                "/v1/stop-emails",
                get(sign_in::stop_page).post(sign_in::stop_emails),
            )
            .route("/v1/me", get(me))
            .route("/v1/mentions/daemon", get(mentions_upgrade))
            .route("/s/{id}", get(design_page))
            .route("/s/{id}/preview.png", get(preview_image))
            .route("/v1/shares/{id}/preview", axum::routing::put(put_preview))
            .route("/w/{id}", get(page))
            .route("/assets/{*path}", get(asset))
            .layer(axum::extract::DefaultBodyLimit::max(MAX_JSON))
            .layer(axum::middleware::from_fn_with_state(
                self.clone(),
                pressure::admit,
            ))
            .with_state(self.clone())
    }

    /// Where a workspace share's guests open it, without a trailing slash.
    pub(crate) fn workspace_url(&self) -> &str {
        self.config
            .workspace_url
            .as_deref()
            .unwrap_or(&self.config.public_url)
    }

    pub(crate) fn next_connection(&self) -> u64 {
        self.next_id.fetch_add(1, Ordering::Relaxed)
    }

    /// Who a token is: Google's word, or `dev:<email>` on a development server.
    pub(crate) async fn identity_from_token(&self, token: &str) -> Result<Identity, String> {
        let mut identity = match &self.auth {
            Auth::Google(verifier) => {
                let (identity, subject) = verifier.verify(token).await?;
                self.store
                    .identify(&identity.email, &subject, &self.files)
                    .map_err(|e| internal(e).1)?;
                self.learn_name(&identity);
                identity
            }
            Auth::InsecureDev => {
                let email = token
                    .strip_prefix("dev:")
                    .ok_or("This development server takes `dev:<email>` as a token")?;
                let domain = email
                    .rsplit_once('@')
                    .map(|(_, domain)| domain)
                    .ok_or_else(|| format!("{email} is not an e-mail address"))?;
                let hd = (!domain.eq_ignore_ascii_case("gmail.com")).then_some(domain);
                Identity::new(email, None).in_workspace(hd)
            }
        };
        self.store
            .verified_domain(&identity.email, identity.hd.as_deref())
            .map_err(|e| internal(e).1)?;
        identity.generation = self
            .store
            .account(&identity.email)
            .map_err(|e| internal(e).1)?
            .0;
        Ok(identity)
    }

    /// The daemon's identity: its Google ID token as a bearer.
    async fn daemon_identity(&self, headers: &HeaderMap) -> Result<Identity, Reject> {
        let identity = self.bearer(headers).await?;
        self.current(&identity)?;
        Ok(identity)
    }

    async fn bearer(&self, headers: &HeaderMap) -> Result<Identity, Reject> {
        let token = headers
            .get(header::AUTHORIZATION)
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.strip_prefix("Bearer "))
            .ok_or_else(|| {
                Reject(
                    StatusCode::UNAUTHORIZED,
                    "Sign in with Google to share a design".into(),
                )
            })?;
        self.identity_from_token(token)
            .await
            .map_err(|reason| Reject(StatusCode::UNAUTHORIZED, reason))
    }

    /// Reserve room for the first message, including older clients that identify in Hello.
    pub(crate) async fn admit(&self, headers: &HeaderMap, mb: u32) -> Result<Option<Room>, Reject> {
        if headers.contains_key(header::AUTHORIZATION) {
            let identity = self.bearer(headers).await?;
            if self.current(&identity).is_ok() {
                // Mentions listeners and small hellos do not occupy transfer space.
                if mb == 1 {
                    return self.own_room(&identity, mb).await;
                }
                return self.account_room(&identity, mb).await;
            }
        }
        Ok(Some(vec![
            Self::reserve(self.unknown_mb.clone(), mb).await?,
        ]))
    }

    fn pool(
        pools: &Mutex<HashMap<String, std::sync::Weak<Semaphore>>>,
        email: &str,
        size: usize,
    ) -> Arc<Semaphore> {
        let mut pools = pools.lock().unwrap();
        pools.retain(|_, s| s.strong_count() > 0);
        let entry = pools.entry(email.to_owned()).or_default();
        entry.upgrade().unwrap_or_else(|| {
            let pool = Arc::new(Semaphore::new(size));
            *entry = Arc::downgrade(&pool);
            pool
        })
    }

    /// A place of the account's own allowance: what goes through the disk, a connection that only
    /// listens. Nobody else waits for it.
    async fn own_room(&self, identity: &Identity, mb: u32) -> Result<Option<Room>, Reject> {
        if identity.hd.is_some() && identity.hd == self.config.member_domain {
            return Ok(None);
        }
        let pool = Self::pool(&self.accounts, &identity.email, 64);
        Ok(Some(vec![Self::reserve(pool, mb).await?]))
    }

    /// A place to read `owner`'s share. What a member shares only counts against its reader:
    /// strangers never keep a guest of the team waiting. Nor does one account keep everyone else
    /// waiting: it takes a part of the room at most. Shares larger than that part are read one at a
    /// time.
    async fn reading_room(
        &self,
        identity: &Identity,
        owner: &str,
        mb: u32,
    ) -> Result<Option<Room>, Reject> {
        let Some(mut room) = self.own_room(identity, mb).await? else {
            return Ok(None);
        };
        if !self.member(owner) {
            let part = mb.min(READER_MB as u32);
            let pool = Self::pool(&self.readers, &identity.email, READER_MB);
            room.push(Self::reserve(pool, part).await?);
            if mb > part {
                room.push(Self::reserve(self.large_read.clone(), 1).await?);
            }
            room.push(Self::reserve(self.reading_mb.clone(), part).await?);
        }
        Ok(Some(room))
    }

    async fn snapshot_room(
        &self,
        id: &str,
        owner: &str,
        identity: &Identity,
        workspace: bool,
    ) -> Result<Option<Room>, Reject> {
        let size = if workspace {
            self.store.snapshot_bytes(id)
        } else {
            self.store.comment_bytes(id)
        }
        .map_err(internal)?;
        // Only one from before the limits holds more.
        if size > WHOLE && !self.member(owner) {
            return Err(Reject(
                StatusCode::INSUFFICIENT_STORAGE,
                "This share holds too many comments to open: its owner can stop it and share again"
                    .into(),
            ));
        }
        let mb = megabytes(size.min(WHOLE) as usize);
        let mut room = self.reading_room(identity, owner, mb.max(4)).await?;
        // The team and its guests wait for their turn to read a long one: none is refused.
        if mb > 1 && (room.is_none() || self.member(owner)) {
            let turn = self.team_mb.clone().acquire_many_owned(mb).await;
            room.get_or_insert_default().push(turn.map_err(internal)?);
        }
        Ok(room)
    }
    fn page(&self, reader: &Identity) -> Result<Option<OwnedSemaphorePermit>, Reject> {
        if reader.hd.is_some() && reader.hd == self.config.member_domain {
            return Ok(None);
        }
        Self::pool(&self.pages, &reader.email, 100)
            .try_acquire_owned()
            .map(Some)
            .map_err(|_| {
                Reject(
                    StatusCode::TOO_MANY_REQUESTS,
                    "Close another shared page and try again".into(),
                )
            })
    }

    pub(crate) async fn account_room(
        &self,
        identity: &Identity,
        mb: u32,
    ) -> Result<Option<Room>, Reject> {
        if identity.hd.is_some() && identity.hd == self.config.member_domain {
            return Ok(None);
        }
        let pool = Self::pool(&self.accounts, &identity.email, 64);
        Ok(Some(vec![
            Self::reserve(pool, mb).await?,
            Self::reserve(self.outside_mb.clone(), mb).await?,
        ]))
    }

    async fn reserve(pool: Arc<Semaphore>, mb: u32) -> Result<OwnedSemaphorePermit, Reject> {
        let room = pool.acquire_many_owned(mb);
        match tokio::time::timeout(ROOM_TIMEOUT, room).await {
            Ok(Ok(room)) => Ok(room),
            _ => Err(Reject(
                StatusCode::SERVICE_UNAVAILABLE,
                "Too many connections at once; try again".into(),
            )),
        }
    }

    /// Refuses a socket that another site's page opens with the reader's cookie.
    pub(crate) fn same_site(&self, headers: &HeaderMap) -> Result<(), Reject> {
        let origin = headers.get(header::ORIGIN).and_then(|v| v.to_str().ok());
        let from = origin.map(|origin| origin.split_once("://").map_or(origin, |(_, host)| host));
        if from.is_none() || from == host(headers) || matches!(self.auth, Auth::InsecureDev) {
            return Ok(());
        }
        Err(Reject(
            StatusCode::FORBIDDEN,
            "Open this share from its own page".into(),
        ))
    }

    /// A reviewer's identity: the session cookie.
    fn reviewer_identity(&self, headers: &HeaderMap) -> Result<Identity, Reject> {
        self.sessions
            .identities(headers.get(header::COOKIE).and_then(|v| v.to_str().ok()))
            .find(|identity| self.current(identity).is_ok())
            .ok_or_else(|| {
                Reject(
                    StatusCode::UNAUTHORIZED,
                    "Sign in with Google to see this design".into(),
                )
            })
    }

    fn share(&self, id: &str) -> Result<ShareRow, Reject> {
        self.store
            .share(id)
            .map_err(internal)?
            .ok_or_else(|| Reject(StatusCode::NOT_FOUND, "There is no such share".into()))
    }

    /// The share and its owner, from their daemon (a bearer) or their own page (the cookie).
    async fn owned(&self, headers: &HeaderMap, id: &str) -> Result<(Identity, ShareRow), Reject> {
        let identity = if headers.contains_key(header::AUTHORIZATION) {
            self.daemon_identity(headers).await?
        } else {
            self.reviewer_identity(headers)?
        };
        let share = self.share(id)?;
        if share.owner.email != identity.email {
            return Err(Reject(
                StatusCode::FORBIDDEN,
                "This share is not yours".into(),
            ));
        }
        Ok((identity, share))
    }

    /// Who reads a share: a page (the session cookie), or a daemon taking the design over
    /// (its Google ID token as a bearer).
    async fn viewer_identity(&self, headers: &HeaderMap) -> Result<Identity, Reject> {
        if headers.contains_key(header::AUTHORIZATION) {
            self.daemon_identity(headers).await
        } else {
            self.reviewer_identity(headers)
        }
    }

    /// The share, for someone named on it (or its owner) while it lives.
    pub(crate) fn viewable(&self, id: &str, identity: &Identity) -> Result<ShareRow, Reject> {
        self.current(identity)?;
        let share = self.share(id)?;
        if share.stopped() {
            return Err(Reject(StatusCode::GONE, "This share was stopped".into()));
        }
        if !share.can_view(identity) {
            return Err(Reject(
                StatusCode::FORBIDDEN,
                format!(
                    "This design was not shared with you. Ask {}.",
                    share.owner.name
                ),
            ));
        }
        Ok(share)
    }

    pub(crate) fn viewers(&self, share_id: &str) -> Vec<String> {
        let live = self.live.lock().unwrap();
        let mut viewers: Vec<String> = live
            .get(share_id)
            .map(|l| {
                l.reviewers
                    .iter()
                    .map(|r| r.identity.email.clone())
                    .collect()
            })
            .unwrap_or_default();
        viewers.sort();
        viewers.dedup();
        viewers
    }

    pub(crate) fn online(&self, share_id: &str) -> bool {
        self.live
            .lock()
            .unwrap()
            .get(share_id)
            .is_some_and(|l| l.daemon.is_some())
    }

    /// A document's link, whatever its format, is on the workspaces' address: the other is the
    /// designs' alone (docs/adr/share-hosts-per-kind.md). Both answer every link.
    pub(crate) fn share_url(&self, share: &ShareRow) -> String {
        let base = match share.document {
            Some(_) => self.workspace_url(),
            None => &self.config.public_url,
        };
        format!("{base}/s/{}", share.id)
    }

    /// Where the phone's app reviews a share, a document's included: it takes the designs' address
    /// alone, the one origin `mobile.rs` hands a session to.
    pub(crate) fn review_url(&self, share: &ShareRow) -> String {
        format!("{}/s/{}", self.config.public_url, share.id)
    }

    pub(crate) fn status(&self, share: &ShareRow) -> ShareStatus {
        ShareStatus {
            id: share.id.clone(),
            url: self.share_url(share),
            title: share.title.clone(),
            owner: share.owner.clone(),
            reviewers: share.reviewers.clone(),
            people: self.audience(share).people().to_vec(),
            team: share.team_domain.is_some(),
            viewers: self.viewers(&share.id),
            online: self.online(&share.id),
            last_push_at: share.last_push_at,
            stopped: share.stopped(),
            notice: None,
        }
    }

    /// A share as listed to someone it is open to: never its reviewers.
    pub(crate) fn listed(&self, share: &ShareRow, me: &Identity) -> SharedDesign {
        SharedDesign {
            id: share.id.clone(),
            url: self.share_url(share),
            title: share.title.clone(),
            owner: share.owner.clone(),
            named: share.named(&me.email),
            team: share.team_domain.is_some(),
            online: self.online(&share.id),
            created_at: share.created_at,
            last_push_at: share.last_push_at,
            document: share.document.clone(),
        }
    }

    pub(crate) fn snapshot(
        &self,
        share: &ShareRow,
        me: &Identity,
    ) -> Result<ShareSnapshot, Reject> {
        Ok(ShareSnapshot {
            id: share.id.clone(),
            title: share.title.clone(),
            owner: share.owner.clone(),
            me: me.author(),
            canvas: self.render_canvas(&share.id, me),
            document: share.document.clone(),
            reviewers: if me.email == share.owner.email {
                share.reviewers.clone()
            } else {
                Vec::new()
            },
            people: self.audience(share).people().to_vec(),
            team_domain: share.team_domain.clone(),
            my_team_domain: if me.email == share.owner.email {
                me.hd.clone()
            } else {
                None
            },
            unread_mentions: self
                .store
                .unread_comments(MentionPlace::Design, &share.id, &me.email)
                .map_err(internal)?,
            files: self.files.list(&share.id),
            comments: self.store.comments(&share.id).map_err(internal)?,
            viewers: self.viewers(&share.id),
            online: self.online(&share.id),
            last_push_at: share.last_push_at,
        })
    }

    fn render_canvas(&self, share_id: &str, identity: &Identity) -> CanvasResult {
        let token = self.renders.issue(share_id, identity);
        self.files
            .canvas(share_id, &format!("/v1/shares/{share_id}/render/{token}/"))
    }

    pub(crate) fn with_live<T>(&self, share_id: &str, f: impl FnOnce(&mut Live) -> T) -> T {
        let mut live = self.live.lock().unwrap();
        let entry = live.entry(share_id.to_string()).or_default();
        let out = f(entry);
        if entry.daemon.is_none() && entry.reviewers.is_empty() {
            live.remove(share_id);
        }
        out
    }

    /// To the owner's own pages of the share only.
    pub(crate) fn tell_owner_pages(&self, share_id: &str, owner: &str, message: &ToReviewer) {
        let message = crate::page_update(message, matches!(message, ToReviewer::Refused { .. }));
        let live = self.live.lock().unwrap();
        if let Some(l) = live.get(share_id) {
            for reviewer in l.reviewers.iter().filter(|r| r.identity.email == owner) {
                let _ = reviewer.tx.send(message.clone());
            }
        }
    }

    pub(crate) fn tell_reviewers(&self, share_id: &str, message: &ToReviewer) {
        let message = crate::page_update(message, matches!(message, ToReviewer::Refused { .. }));
        let live = self.live.lock().unwrap();
        if let Some(l) = live.get(share_id) {
            for reviewer in &l.reviewers {
                let _ = reviewer.tx.send(message.clone());
            }
        }
    }

    pub(crate) fn tell_daemon(&self, share_id: &str, message: ToDaemon) {
        let mut live = self.live.lock().unwrap();
        if let Some(l) = live.get_mut(share_id)
            && let Some((_, tx)) = &l.daemon
            && (crate::bounded_json(&message, crate::MAX_JSON).is_none()
                || tx.try_send(message).is_err())
        {
            l.daemon = None;
        }
    }

    /// Whether Google verified the configured Workspace for this account.
    pub(crate) fn member(&self, email: &str) -> bool {
        self.config
            .member_domain
            .as_deref()
            .is_some_and(|domain| self.store.member(email, domain).unwrap_or(false))
    }

    /// How many people a share of `owner` names, at most.
    pub(crate) fn max_invitees(&self, owner: &str) -> usize {
        if self.member(owner) {
            MAX_REVIEWERS
        } else {
            MAX_INVITEES
        }
    }

    /// Refuses one more share to an owner who is not a member and has many open.
    pub(crate) fn may_open(&self, owner: &str) -> Result<(), Reject> {
        if self.store.outside_full(owner).map_err(internal)? {
            return Err(Reject(StatusCode::INSUFFICIENT_STORAGE, store::FULL.into()));
        }
        let (open, _) = self.store.open_shares(owner).map_err(internal)?;
        if self.member(owner) || open < MAX_OPEN_SHARES {
            return Ok(());
        }
        Err(Reject(
            StatusCode::CONFLICT,
            format!("You have {MAX_OPEN_SHARES} shares open, the most one can: stop one first"),
        ))
    }

    /// Why a share takes nothing more: it is full, its owner's shares are, or the disk nearly is.
    /// Looked at before a push, which may take the share over by itself alone.
    pub(crate) fn full(&self, share_id: &str, owner: &str) -> anyhow::Result<Option<String>> {
        if self.store.lacks_room(owner, 32 * MB)? && self.store.bytes(share_id)? == 0 {
            return Ok(Some(store::FULL.into()));
        }
        self.file_full(share_id, owner)
    }

    fn file_full(&self, share_id: &str, owner: &str) -> anyhow::Result<Option<String>> {
        let most = MAX_HELD / MB;
        if self.store.bytes(share_id)? >= MAX_HELD {
            return Ok(Some(format!(
                "This share holds {most} MB, the most one can: stop it and share less"
            )));
        }
        if !self.member(owner) && self.store.open_shares(owner)?.1 >= MAX_HELD {
            return Ok(Some(format!(
                "Your shares hold {most} MB together, the most they can: stop one you no longer need"
            )));
        }
        if self.files.disk_left().is_some_and(|left| left < DISK_KEPT) {
            tracing::error!("the disk is nearly full: shares take nothing more");
            return Ok(Some(
                "The share service has no room left; try again later".into(),
            ));
        }
        Ok(None)
    }

    /// The links an e-mail to `to` ends with: the one that stops e-mails to it, signed by the
    /// service, and the site's.
    pub(crate) fn footer(&self, to: &str) -> Footer {
        let address: String = url::form_urlencoded::byte_serialize(to.as_bytes()).collect();
        Footer {
            stop: format!(
                "{}/v1/stop-emails?to={address}&sig={}",
                self.config.public_url,
                self.stop_signature(to)
            ),
            site: self.config.site_url.clone(),
        }
    }

    pub(crate) fn stop_signature(&self, to: &str) -> String {
        self.sessions.sign(&format!("stop-emails:{to}"))
    }

    /// Writes to `invitees` by the rules of mail.rs: none to a blocked address, and at most
    /// `INVITATIONS_A_DAY` a day for an owner who is not a member. Returns what the owner is
    /// told of those held back.
    pub(crate) fn invite(
        &self,
        owner: &CommentAuthor,
        invitees: Vec<&str>,
        email_to: impl Fn(&str) -> Email,
    ) -> Result<Option<String>, Reject> {
        if invitees.is_empty() {
            return Ok(None);
        }
        let _counting = self.mail_count.lock().unwrap();
        let now = now_ms();
        let day = now.saturating_sub(DAY_MS);
        let member = self.member(&owner.email);
        let daily = self
            .policies
            .outside_invitations_per_day
            .unwrap_or(mail::INVITATIONS_A_DAY);
        let by_outsiders = |to: Option<&str>| {
            let domain = self.config.member_domain.as_deref();
            let sent = self.store.outside_invitations_since(domain, to, day);
            sent.map_err(internal)
        };
        let left = if member {
            None
        } else {
            let sent = self.store.invitations_since(&owner.email, day);
            Some(
                daily
                    .saturating_sub(sent.map_err(internal)?)
                    .min(mail::OUTSIDE_A_DAY.saturating_sub(by_outsiders(None)?)),
            )
        };
        let mut blocked = Vec::new();
        let mut enough = Vec::new();
        for to in &invitees {
            if self.store.blocked(to).map_err(internal)? {
                blocked.push(*to);
            } else if !member && by_outsiders(Some(to))? >= mail::TO_ONE_A_DAY {
                enough.push(*to);
            }
        }
        let sorted = mail::sort(
            invitees,
            |to| blocked.contains(&to),
            |to| enough.contains(&to),
            left,
        );
        for to in &sorted.send {
            self.store
                .log_email(EmailKind::Invitation, Some(&owner.email), to, now)
                .map_err(internal)?;
        }
        self.config
            .mailer
            .send(sorted.send.iter().map(|to| email_to(to)).collect());
        if !sorted.over_limit.is_empty() || !sorted.blocked.is_empty() {
            tracing::info!(
                owner = owner.email,
                over_limit = sorted.over_limit.len(),
                blocked = sorted.blocked.len(),
                "invitations held back"
            );
        }
        Ok(sorted.notice(daily))
    }

    /// Writes to the share's reviewers not in `already` (mail.rs).
    fn invite_reviewers(
        &self,
        share: &ShareRow,
        already: &[&str],
    ) -> Result<Option<String>, Reject> {
        let link = self.share_url(share);
        self.invite(
            &share.owner,
            mail::invitees(
                &share.owner.email,
                share.reviewers.iter().map(String::as_str),
                already,
            ),
            |to| {
                mail::invitation(
                    &share.owner,
                    to,
                    &share.title,
                    &link,
                    if share.document.as_deref().is_some_and(|name| {
                        [".md", ".mdx", ".markdown"]
                            .iter()
                            .any(|ext| name.to_ascii_lowercase().ends_with(ext))
                    }) {
                        mail::Shared::Document
                    } else if share.document.is_some() {
                        mail::Shared::File
                    } else {
                        mail::Shared::Design
                    },
                    &self.footer(to),
                )
            },
        )
    }

    /// The reviewers' page, built by the app (`app/share.html`), or a word while it is not.
    fn page_html(&self) -> String {
        self.config
            .web_dir
            .as_ref()
            .and_then(|dir| std::fs::read_to_string(dir.join("index.html")).ok())
            .unwrap_or_else(|| {
                "<!doctype html><meta charset=\"utf-8\"><title>Chauffeur design share</title>\
<p style=\"font: 14px system-ui; padding: 2em\">The reviewer page is not built on this server yet.</p>"
                    .into()
            })
    }
}

/// The team domain a share is opened to: none unless `team`, then the owner's Google Workspace
/// domain; refused for an account without one.
pub(crate) fn team_domain(owner: &Identity, team: bool) -> Result<Option<String>, Reject> {
    if !team {
        return Ok(None);
    }
    owner.hd.clone().map(Some).ok_or_else(|| {
        Reject(
            StatusCode::BAD_REQUEST,
            format!(
                "{} is not a Google Workspace account, so it has no team to open a share to: name the people instead",
                owner.email
            ),
        )
    })
}

/// The people a share names: e-mails lowercase, once, at most `max`.
fn valid_reviewers(reviewers: &[String], max: usize) -> Result<Vec<String>, Reject> {
    let mut out = Vec::new();
    for email in reviewers {
        let email = email.trim().to_lowercase();
        if email.is_empty() {
            continue;
        }
        if !mail::is_address(&email) {
            return Err(Reject(
                StatusCode::BAD_REQUEST,
                format!("{email} is not an e-mail address"),
            ));
        }
        if !out.contains(&email) {
            out.push(email);
        }
    }
    if out.len() > max {
        return Err(Reject(
            StatusCode::BAD_REQUEST,
            format!("A share names at most {max} people: remove some"),
        ));
    }
    Ok(out)
}

/// A document name, without folders: markdown, HTML or PDF.
fn valid_document(name: &str) -> Result<String, Reject> {
    let name = name.trim();
    let supported = [".md", ".mdx", ".markdown", ".html", ".htm", ".pdf"]
        .iter()
        .any(|ext| name.to_ascii_lowercase().ends_with(ext));
    if !supported
        || name.contains(['/', '\\'])
        || name.starts_with('.')
        || name.chars().any(char::is_control)
        || name.len() > 200
    {
        return Err(Reject(
            StatusCode::BAD_REQUEST,
            format!("{name} is not a markdown, HTML or PDF file name"),
        ));
    }
    Ok(name.to_string())
}

fn valid_title(title: Option<&str>) -> String {
    let title = title
        .map(str::trim)
        .filter(|t| !t.is_empty())
        .unwrap_or(DEFAULT_TITLE);
    title.chars().take(MAX_TITLE).collect()
}

// --- the owner's daemon ---

async fn create_share(
    State(service): State<Arc<Service>>,
    headers: HeaderMap,
    Json(params): Json<ShareParams>,
) -> Result<Json<ShareStatus>, Reject> {
    let identity = service.daemon_identity(&headers).await?;
    let reviewers = valid_reviewers(
        params.reviewers.as_deref().unwrap_or_default(),
        service.max_invitees(&identity.email),
    )?;
    let team_domain = team_domain(&identity, params.team.unwrap_or(false))?;
    let document = params.document.as_deref().map(valid_document).transpose()?;
    service.may_open(&identity.email)?;
    let share = service
        .store
        .create_share(
            &random_hex(16),
            &identity.author(),
            &valid_title(params.title.as_deref()),
            &reviewers,
            team_domain.as_deref(),
            now_ms(),
        )
        .map_err(internal)?;
    tracing::info!(
        share = share.id,
        owner = identity.email,
        reviewers = reviewers.len(),
        team = share.team_domain,
        "share created"
    );
    let share = match document {
        Some(name) => {
            service
                .store
                .set_document(&share.id, &name)
                .map_err(internal)?;
            ShareRow {
                document: Some(name),
                ..share
            }
        }
        None => share,
    };
    let notice = service.invite_reviewers(&share, &[])?;
    Ok(Json(ShareStatus {
        notice,
        ..service.status(&share)
    }))
}

/// The live shares of others opened to the caller (named, or the team's), for their Office.
async fn list_shares(
    State(service): State<Arc<Service>>,
    headers: HeaderMap,
) -> Result<Json<Vec<SharedDesign>>, Reject> {
    let identity = service.viewer_identity(&headers).await?;
    let shares = service.store.shares_for(&identity).map_err(internal)?;
    Ok(Json(
        shares
            .iter()
            .map(|share| service.listed(share, &identity))
            .collect(),
    ))
}

async fn get_share(
    State(service): State<Arc<Service>>,
    headers: HeaderMap,
    UrlPath(id): UrlPath<String>,
) -> Result<Json<ShareStatus>, Reject> {
    let (_, share) = service.owned(&headers, &id).await?;
    Ok(Json(service.status(&share)))
}

async fn patch_share(
    State(service): State<Arc<Service>>,
    headers: HeaderMap,
    UrlPath(id): UrlPath<String>,
    Json(params): Json<ShareParams>,
) -> Result<Json<ShareStatus>, Reject> {
    let (identity, before) = service.owned(&headers, &id).await?;
    if before.stopped() {
        return Err(Reject(
            StatusCode::GONE,
            "This share was stopped: share again".into(),
        ));
    }
    let max = service.max_invitees(&identity.email);
    let reviewers = params
        .reviewers
        .as_deref()
        .map(|reviewers| valid_reviewers(reviewers, max))
        .transpose()?;
    let title = params.title.as_deref().map(|t| valid_title(Some(t)));
    let team = params
        .team
        .map(|team| team_domain(&identity, team))
        .transpose()?;
    service
        .store
        .update_share(
            &id,
            title.as_deref(),
            reviewers.as_deref(),
            team.as_ref().map(Option::as_deref),
        )
        .map_err(internal)?;
    let share = service.share(&id)?;
    let notice = service.invite_reviewers(
        &share,
        &before
            .reviewers
            .iter()
            .map(String::as_str)
            .collect::<Vec<_>>(),
    )?;
    // A reviewer taken off the list (or no longer let in by the team) is told at once.
    service.with_live(&id, |live| {
        for reviewer in live
            .reviewers
            .iter()
            .filter(|r| !share.can_view(&r.identity))
        {
            let _ = reviewer.tx.send(crate::page_update(
                &ToReviewer::Refused {
                    reason: format!(
                        "This design is no longer shared with you. Ask {}.",
                        share.owner.name
                    ),
                },
                true,
            ));
        }
    });
    // The owner's daemon and pages learn the list, wherever it was changed from.
    service.tell_owner_pages(
        &id,
        &share.owner.email,
        &ToReviewer::Reviewers {
            reviewers: share.reviewers.clone(),
        },
    );
    service.tell_daemon(
        &id,
        ToDaemon::Reviewers {
            reviewers: share.reviewers.clone(),
        },
    );
    // Every page hears who the share is open to; someone no longer let in loses their mentions.
    service.tell_people(&share);
    service.sync_mentions(&id);
    Ok(Json(ShareStatus {
        notice,
        ..service.status(&share)
    }))
}

async fn delete_share(
    State(service): State<Arc<Service>>,
    headers: HeaderMap,
    UrlPath(id): UrlPath<String>,
) -> Result<Json<ShareStatus>, Reject> {
    let (_, share) = service.owned(&headers, &id).await?;
    service.store.stop_share(&id, now_ms()).map_err(internal)?;
    service.files.remove_all(&id);
    if share.document.is_none() {
        service.tell_daemon(
            &id,
            ToDaemon::Refused {
                reason: "This share was stopped".into(),
            },
        );
    }
    service.tell_reviewers(
        &id,
        &ToReviewer::Refused {
            reason: "This share was stopped".into(),
        },
    );
    service.sync_mentions(&id);
    let share = service.share(&id)?;
    tracing::info!(share = id, "share stopped");
    Ok(Json(service.status(&share)))
}

/// Decide from the headers, then let the transport finish a bounded upload already
/// in flight. Keeping the body open lets the sender read the refusal on HTTP/1.
fn refuse_upload(body: Body, reason: String) -> Reject {
    tokio::spawn(async move {
        use futures_util::StreamExt;
        let mut incoming = body.into_data_stream();
        let _ = tokio::time::timeout(ROOM_TIMEOUT, async {
            let mut left = files::MAX_FILE_BYTES;
            while let Some(Ok(chunk)) = incoming.next().await {
                let Some(rest) = left.checked_sub(chunk.len()) else {
                    break;
                };
                left = rest;
            }
        })
        .await;
    });
    Reject(StatusCode::INSUFFICIENT_STORAGE, reason)
}

/// Receives a file on the disk, a piece at a time: what it weighs never waits in memory. One that
/// stops arriving is given up.
async fn read_upload(
    service: &Service,
    sender: &Identity,
    share: &ShareRow,
    headers: &HeaderMap,
    destination: Option<&std::path::Path>,
    body: Body,
    max: usize,
) -> Result<(files::Incoming, u64, Option<Room>), Reject> {
    let old = destination
        .and_then(|path| path.metadata().ok())
        .map_or(0, |m| m.len());
    let size = headers
        .get(header::CONTENT_LENGTH)
        .and_then(|v| v.to_str().ok()?.parse::<u64>().ok())
        .unwrap_or(32 * MB);
    if size > old {
        if service
            .store
            .lacks_room(&share.owner.email, size - old)
            .map_err(internal)?
        {
            return Err(refuse_upload(body, store::FULL.into()));
        }
        if let Some(reason) = service
            .file_full(&share.id, &share.owner.email)
            .map_err(internal)?
        {
            return Err(refuse_upload(body, reason));
        }
    }
    let reservation = service
        .own_room(sender, megabytes(max.min(size as usize)).max(1))
        .await?;
    let too_large = || {
        Reject(
            StatusCode::PAYLOAD_TOO_LARGE,
            if max == MB as usize {
                "canvas.json must be 1 MB or smaller".into()
            } else {
                format!("A file is at most {} MB", max / 1024 / 1024)
            },
        )
    };
    if headers.contains_key(header::CONTENT_LENGTH) && size > max as u64 {
        let rejection = too_large();
        let _ = refuse_upload(body, rejection.1.clone());
        return Err(rejection);
    }
    let incoming = service.files.incoming().map_err(internal)?;
    let mut file =
        tokio::fs::File::from_std(std::fs::File::create_new(&incoming.0).map_err(internal)?);
    let mut received = 0;
    let mut pieces = body.into_data_stream();
    loop {
        use futures_util::StreamExt;
        use tokio::io::AsyncWriteExt;
        let Ok(piece) = tokio::time::timeout(Duration::from_secs(60), pieces.next()).await else {
            return Err(Reject(
                StatusCode::REQUEST_TIMEOUT,
                "The file stopped arriving".into(),
            ));
        };
        let Some(piece) = piece else { break };
        let piece = piece.map_err(|_| {
            Reject(
                StatusCode::BAD_REQUEST,
                "The file did not arrive whole".into(),
            )
        })?;
        received += piece.len() as u64;
        if received > max as u64 {
            return Err(too_large());
        }
        file.write_all(&piece).await.map_err(internal)?;
    }
    {
        use tokio::io::AsyncWriteExt;
        file.flush().await.map_err(internal)?;
    }
    drop(file);
    if service.share(&share.id)?.stopped() {
        return Err(Reject(StatusCode::GONE, service.stopped_reason(&share.id)));
    }
    Ok((incoming, received, reservation))
}

async fn put_file(
    State(service): State<Arc<Service>>,
    headers: HeaderMap,
    UrlPath((id, path)): UrlPath<(String, String)>,
    body: Body,
) -> Result<StatusCode, Reject> {
    let (sender, share) = service.owned(&headers, &id).await?;
    if share.stopped() {
        return Err(Reject(StatusCode::GONE, service.stopped_reason(&id)));
    }
    let destination = service.files.file_path(&id, &path);
    let (body, size, _reservation) = read_upload(
        &service,
        &sender,
        &share,
        &headers,
        destination.as_deref(),
        body,
        if path == "canvas.json" {
            MB as usize
        } else {
            files::MAX_FILE_BYTES
        },
    )
    .await?;
    service
        .store
        .change_file(&id, &share.owner.email, destination, size, || {
            service.files.keep(&body, &id, &path)
        })?;
    service.store.touch_push(&id, now_ms()).map_err(internal)?;
    Ok(StatusCode::NO_CONTENT)
}

async fn delete_file(
    State(service): State<Arc<Service>>,
    headers: HeaderMap,
    UrlPath((id, path)): UrlPath<(String, String)>,
) -> Result<StatusCode, Reject> {
    let (_, share) = service.owned(&headers, &id).await?;
    service.store.change_file(
        &id,
        &share.owner.email,
        service.files.file_path(&id, &path),
        0,
        || service.files.remove(&id, &path),
    )?;
    service.store.touch_push(&id, now_ms()).map_err(internal)?;
    Ok(StatusCode::NO_CONTENT)
}

/// A signed-in daemon listening for its user's mentions.
async fn mentions_upgrade(
    State(service): State<Arc<Service>>,
    headers: HeaderMap,
    meter: Option<axum::Extension<axum::extract::ConnectInfo<meter::MeterHandle>>>,
    upgrade: WebSocketUpgrade,
) -> Result<Response, Reject> {
    let room = service.admit(&headers, 1).await?;
    Ok(upgrade
        .read_buffer_size(4 * 1024)
        .max_message_size(mentions::MAX_MESSAGE)
        .max_frame_size(mentions::MAX_MESSAGE)
        .on_upgrade(move |socket| {
            mentions::user_socket(service, socket, room, meter.map(|m| m.0.0))
        }))
}

async fn daemon_upgrade(
    State(service): State<Arc<Service>>,
    headers: HeaderMap,
    UrlPath(id): UrlPath<String>,
    meter: Option<axum::Extension<axum::extract::ConnectInfo<meter::MeterHandle>>>,
    upgrade: WebSocketUpgrade,
) -> Result<Response, Reject> {
    let meter = meter.map(|m| m.0.0);
    let first = if meter.is_some() {
        1
    } else {
        megabytes(ws::MAX_MESSAGE)
    };
    let room = service.admit(&headers, first).await?;
    Ok(upgrade
        .read_buffer_size(4 * 1024)
        .max_message_size(ws::MAX_MESSAGE)
        .max_frame_size(ws::MAX_MESSAGE)
        .on_upgrade(move |socket| ws::daemon_socket(service, id, socket, room, meter)))
}

pub(crate) fn megabytes(bytes: usize) -> u32 {
    bytes.div_ceil(1024 * 1024) as u32
}

// --- the reviewers' page ---

async fn config(State(service): State<Arc<Service>>) -> Json<serde_json::Value> {
    Json(serde_json::json!({
        "reporting": service.policies.contact.is_some(),
        "terms_url":service.policies.terms_url,
        "privacy_url":service.policies.privacy_url,
        "web_client_id": service.config.web_client_id,
        "site_url": service.config.site_url,
        "design_url": service.config.public_url,
        "version": SHARE_PROTOCOL_VERSION,
    }))
}

/// The `Host` a request came to, as the reverse proxy passed it on.
pub(crate) fn host(headers: &HeaderMap) -> Option<&str> {
    headers.get(header::HOST).and_then(|v| v.to_str().ok())
}

async fn session(
    State(service): State<Arc<Service>>,
    headers: HeaderMap,
    Json(params): Json<ShareSessionParams>,
) -> Result<Response, Reject> {
    let identity = service
        .identity_from_token(&params.id_token)
        .await
        .map_err(|reason| Reject(StatusCode::UNAUTHORIZED, reason))?;
    service.current(&identity)?;
    Ok((
        [(
            header::SET_COOKIE,
            service.sessions.issue(&identity, host(&headers)),
        )],
        Json(identity),
    )
        .into_response())
}

async fn end_session(
    State(service): State<Arc<Service>>,
    headers: HeaderMap,
) -> Result<Response, Reject> {
    service.same_site(&headers)?;
    if let Ok(identity) = service.reviewer_identity(&headers) {
        service.store.sign_out(&identity).map_err(internal)?;
        let _ = service.access.send(Some(identity.email));
    }
    let cleared = service.sessions.clear(host(&headers));
    Ok((
        AppendHeaders(cleared.into_iter().map(|value| (header::SET_COOKIE, value))),
        StatusCode::NO_CONTENT,
    )
        .into_response())
}

async fn me(
    State(service): State<Arc<Service>>,
    headers: HeaderMap,
) -> Result<Json<Identity>, Reject> {
    let identity = service.viewer_identity(&headers).await?;
    if let Some(domain) = &identity.hd
        && identity.session.is_some()
        && !service.member(&identity.email)
    {
        service
            .store
            .remember_session_domain(&identity.email, domain)
            .map_err(internal)?;
    }
    Ok(Json(identity))
}

/// What a reader is sent, which keeps their place until the last byte has gone.
fn held(bytes: impl AsRef<[u8]> + Send + 'static, room: Option<Room>) -> Bytes {
    struct Held<T> {
        bytes: T,
        _room: Option<Room>,
    }
    impl<T: AsRef<[u8]>> AsRef<[u8]> for Held<T> {
        fn as_ref(&self) -> &[u8] {
            self.bytes.as_ref()
        }
    }
    Bytes::from_owner(Held { bytes, _room: room })
}

fn held_json(value: impl Serialize, room: Option<Room>) -> Result<Response, Reject> {
    let json = serde_json::to_vec(&value).map_err(internal)?;
    Ok((
        [(header::CONTENT_TYPE, "application/json")],
        held(json, room),
    )
        .into_response())
}

async fn snapshot(
    State(service): State<Arc<Service>>,
    headers: HeaderMap,
    UrlPath(id): UrlPath<String>,
) -> Result<Response, Reject> {
    let identity = service.viewer_identity(&headers).await?;
    let owner = service.viewable(&id, &identity)?.owner.email;
    let room = service.snapshot_room(&id, &owner, &identity, false).await?;
    let share = service.viewable(&id, &identity)?;
    held_json(service.snapshot(&share, &identity)?, room)
}

/// The canvas again, after the page heard `Files`.
async fn canvas(
    State(service): State<Arc<Service>>,
    headers: HeaderMap,
    UrlPath(id): UrlPath<String>,
) -> Result<Response, Reject> {
    let identity = service.viewer_identity(&headers).await?;
    let owner = service.viewable(&id, &identity)?.owner.email;
    let room = service.reading_room(&identity, &owner, 4).await?;
    let share = service.viewable(&id, &identity)?;
    held_json(service.render_canvas(&share.id, &identity), room)
}

fn require_frame(headers: &HeaderMap) -> Result<(), Reject> {
    if headers
        .get("sec-fetch-dest")
        .is_some_and(|v| v == "document")
    {
        return Err(Reject(
            StatusCode::FORBIDDEN,
            "Open this screen in its share".into(),
        ));
    }
    Ok(())
}

async fn get_file(
    State(service): State<Arc<Service>>,
    headers: HeaderMap,
    UrlPath((id, path)): UrlPath<(String, String)>,
    RawQuery(query): RawQuery,
) -> Result<Response, Reject> {
    let identity = service.viewer_identity(&headers).await?;
    service.viewable(&id, &identity)?;
    require_frame(&headers)?;
    file_response(&service, &id, &path, query.as_deref())
}

async fn render_file(
    headers: HeaderMap,
    State(service): State<Arc<Service>>,
    UrlPath((id, token, path)): UrlPath<(String, String, String)>,
    RawQuery(query): RawQuery,
) -> Result<Response, Reject> {
    require_frame(&headers)?;
    let identity = service.renders.identity(&id, &token).ok_or_else(|| {
        Reject(
            StatusCode::UNAUTHORIZED,
            "This screen's access expired; reload the shared design".into(),
        )
    })?;
    service.viewable(&id, &identity)?;
    let mut response = file_response(&service, &id, &path, query.as_deref())?;
    // Modules and fonts load from the iframe's opaque origin, without credentials.
    response.headers_mut().insert(
        header::ACCESS_CONTROL_ALLOW_ORIGIN,
        axum::http::HeaderValue::from_static("*"),
    );
    Ok(response)
}

fn stream_file(bytes: std::fs::File, suffix: Vec<u8>) -> Body {
    let file = tokio::fs::File::from_std(bytes);
    let stream =
        futures_util::stream::try_unfold((file, suffix), |(mut file, mut suffix)| async move {
            use tokio::io::AsyncReadExt;
            // The server keeps up to sixteen pieces ahead of a slow reader: small ones.
            let mut part = vec![0; 8 * 1024];
            let n = file.read(&mut part).await?;
            part.truncate(n);
            if n == 0 {
                if suffix.is_empty() {
                    return Ok::<_, std::io::Error>(None);
                }
                part = std::mem::take(&mut suffix);
            }
            Ok(Some((part, (file, suffix))))
        });
    Body::from_stream(stream)
}

fn file_response(
    service: &Service,
    id: &str,
    path: &str,
    query: Option<&str>,
) -> Result<Response, Reject> {
    let document = service.share(id)?.document;
    let (bytes, media_type) = service
        .files
        .open(id, path, document.as_deref() == Some(path))
        .ok_or_else(|| {
            Reject(
                StatusCode::NOT_FOUND,
                format!("{path} is not in this design"),
            )
        })?;
    let policy = if document.is_some() {
        "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; frame-ancestors 'self'; form-action 'none'; base-uri 'none'"
    } else {
        files::SCREEN_CSP
    };
    let suffix = files::with_capture(Vec::new(), media_type, query);
    let len = bytes.metadata().map_err(internal)?.len() + suffix.len() as u64;
    let bytes = stream_file(bytes, suffix);
    let length = len.to_string();
    Ok((
        [
            (header::CONTENT_LENGTH, length.as_str()),
            (header::CONTENT_TYPE, media_type),
            (header::CONTENT_SECURITY_POLICY, policy),
            (header::CACHE_CONTROL, "no-store"),
            (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
            (header::REFERRER_POLICY, "no-referrer"),
        ],
        bytes,
    )
        .into_response())
}

async fn reviewer_upgrade(
    State(service): State<Arc<Service>>,
    headers: HeaderMap,
    UrlPath(id): UrlPath<String>,
    upgrade: WebSocketUpgrade,
) -> Result<Response, Reject> {
    service.same_site(&headers)?;
    let identity = service.reviewer_identity(&headers)?;
    service.viewable(&id, &identity)?;
    Ok(upgrade
        .read_buffer_size(4 * 1024)
        .max_message_size(MAX_READER_MESSAGE)
        .max_frame_size(MAX_READER_MESSAGE)
        .on_upgrade(move |socket| async move {
            ws::reviewer_socket(service, id, identity, socket).await
        }))
}

async fn page(State(service): State<Arc<Service>>, UrlPath(_id): UrlPath<String>) -> Response {
    page_response(service.page_html())
}

fn page_response(html: String) -> Response {
    (
        [
            (header::CACHE_CONTROL, "no-store"),
            (header::X_FRAME_OPTIONS, "DENY"),
        ],
        Html(html),
    )
        .into_response()
}

/// A design share's page, with what a link preview shows of it (see
/// docs/adr/design-link-previews.md): its title, its pages and screens, and the image the owner's
/// daemon rendered of its first screens. A document's share, a stopped one or an unknown link
/// shows none of it.
async fn design_page(
    State(service): State<Arc<Service>>,
    UrlPath(id): UrlPath<String>,
) -> Response {
    let html = service.page_html();
    let html = match service.link_preview(&id) {
        Some(preview) => preview.into_page(html),
        None => html,
    };
    page_response(html)
}

/// The image of a design share's link preview, to anyone who has the link: what a chat app
/// fetches to unfurl it, signed in or not.
async fn preview_image(
    State(service): State<Arc<Service>>,
    UrlPath(id): UrlPath<String>,
) -> Response {
    let not_found = || (StatusCode::NOT_FOUND, "not found").into_response();
    let Ok(share) = service.share(&id) else {
        return not_found();
    };
    if share.stopped() || share.document.is_some() {
        return not_found();
    }
    let Some((bytes, _)) = service.files.preview(&id) else {
        return not_found();
    };
    (
        [
            (header::CONTENT_TYPE, "image/png"),
            (header::CACHE_CONTROL, "public, max-age=300"),
            (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
            (header::REFERRER_POLICY, "no-referrer"),
        ],
        stream_file(bytes, Vec::new()),
    )
        .into_response()
}

/// The owner's daemon sends the link preview's image of a design share.
async fn put_preview(
    State(service): State<Arc<Service>>,
    headers: HeaderMap,
    UrlPath(id): UrlPath<String>,
    body: Body,
) -> Result<StatusCode, Reject> {
    let (sender, share) = service.owned(&headers, &id).await?;
    if share.stopped() {
        return Err(Reject(StatusCode::GONE, "This share was stopped".into()));
    }
    if share.document.is_some() {
        return Err(Reject(
            StatusCode::BAD_REQUEST,
            "Only a design's link has a preview".into(),
        ));
    }
    let destination = service.files.preview_path(&id);
    let (body, size, _reservation) = read_upload(
        &service,
        &sender,
        &share,
        &headers,
        destination.as_deref(),
        body,
        files::MAX_PREVIEW_BYTES,
    )
    .await?;
    service
        .store
        .change_file(&id, &share.owner.email, destination, size, || {
            service.files.keep_preview(&body, &id)
        })?;
    Ok(StatusCode::NO_CONTENT)
}

/// The page's own files, from its build; hashed names, cached for long. Everyone is sent the same
/// copy, read once: the page loads at once however many ask for it, and they weigh nothing more.
async fn asset(State(service): State<Arc<Service>>, UrlPath(path): UrlPath<String>) -> Response {
    let not_found = || (StatusCode::NOT_FOUND, "not found").into_response();
    let Some(dir) = &service.config.web_dir else {
        return not_found();
    };
    let Some(relative) = files::safe_relative(&path) else {
        return not_found();
    };
    let file = dir.join("assets").join(relative);
    let Some(media_type) = files::content_type(&file) else {
        return not_found();
    };
    let held = service.assets.lock().unwrap().get(&file).cloned();
    let bytes = match held {
        Some(bytes) => bytes,
        None => {
            let Ok(bytes) = tokio::fs::read(&file).await.map(Bytes::from) else {
                return not_found();
            };
            service.assets.lock().unwrap().insert(file, bytes.clone());
            bytes
        }
    };
    (
        [
            (header::CONTENT_TYPE, media_type),
            (header::CACHE_CONTROL, "public, max-age=31536000, immutable"),
        ],
        bytes,
    )
        .into_response()
}

/// Where the data lives: the SQLite file and the shares' files.
pub fn data_paths(data_dir: &Path) -> (PathBuf, Files) {
    (data_dir.join("shares.sqlite"), Files::new(data_dir))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test(start_paused = true)]
    async fn the_team_and_its_guests_read_long_discussions_in_turn_and_are_never_refused() {
        let (dir, s) = service(Auth::InsecureDev);
        let named = ["colleague@example.com", "guest@gmail.com"].map(String::from);
        for (id, owner) in [
            ("ab", "user@example.com"),
            ("cd", "user@example.com"),
            ("ef", "user@gmail.com"),
        ] {
            let owner = s.identity_from_token(&format!("dev:{owner}")).await;
            s.store
                .create_share(id, &owner.unwrap().author(), "Design", &named, None, 1)
                .unwrap();
        }
        rusqlite::Connection::open(data_paths(dir.path()).0)
            .unwrap()
            .execute(
                "UPDATE shares SET comment_bytes = 40000000 WHERE id != 'cd'",
                [],
            )
            .unwrap();
        let read = |id: &str, who: &str| {
            let auth = headers(&[("authorization", &format!("Bearer dev:{who}"))]);
            snapshot(State(s.clone()), auth, UrlPath(id.to_owned()))
        };
        let _strangers = read("ef", "user@gmail.com").await.unwrap();
        for next in ["colleague@example.com", "guest@gmail.com"] {
            let first = read("ab", "user@example.com").await.unwrap();
            let mut next = Box::pin(read("ab", next));
            let waited = tokio::time::timeout(ROOM_TIMEOUT * 10, &mut next).await;
            assert!(waited.is_err());
            assert!(read("cd", "user@example.com").await.is_ok());
            drop(first);
            assert!(next.await.is_ok());
        }
    }

    #[tokio::test]
    async fn a_page_hears_a_long_discussion_in_parts() {
        use chauffeur_protocol::workspace_share::{ShareComment, ToGuest};
        let (_dir, s) = service(Auth::InsecureDev);
        let owner = s.identity_from_token("dev:user@example.com").await.unwrap();
        let author = owner.author();
        s.store
            .create_share("ab", &author, "Design", &[], None, 1)
            .unwrap();
        s.store
            .create_workspace_share("cd", &author, "Workspace", &[], None, 1)
            .unwrap();
        // Two bytes a character: a part may not end in the middle of one.
        let text = "é".repeat(5_000);
        for i in 0..250 {
            let comment = serde_json::json!({"id": format!("c{i}"), "screen": "a.html", "chat": "c", "message": "m", "quote": "", "author": author, "text": text, "at": i});
            let design = serde_json::from_value(comment.clone()).unwrap();
            s.store.upsert_comment("ab", &design).unwrap();
            let workspace: ShareComment = serde_json::from_value(comment).unwrap();
            s.store.add_comment("cd", &workspace).unwrap();
        }
        let address = served(&s).await;
        let session = s.sessions.issue(&owner, None);
        for path in ["shares/ab/reviewer", "workspace-shares/cd/guest"] {
            let mut page = connect(address, path, "cookie", &session).await.unwrap();
            // At first, then each time the page is to read the share again.
            for _ in 0..2 {
                let whole = loop {
                    let (message, parts) = heard(&mut page).await;
                    if parts == 3 {
                        break message;
                    }
                };
                let heard: serde_json::Value = serde_json::from_str(&whole).unwrap();
                assert_eq!(heard["type"], "snapshot");
                let comments = heard["snapshot"]["comments"].as_array().unwrap();
                assert_eq!(comments.len(), 250);
                assert!(comments.iter().all(|comment| comment["text"] == text));
                let viewers = vec!["v".repeat(MAX_UPDATE)];
                s.tell_reviewers(
                    "ab",
                    &ToReviewer::Viewers {
                        viewers: viewers.clone(),
                    },
                );
                s.tell_guests("cd", &ToGuest::Viewers { viewers });
            }
        }
    }

    #[test]
    fn an_identity_has_a_name_from_google_or_its_email() {
        assert_eq!(Identity::new(" Alice.P@AskDialog.com ", None).name, "Alice");
        assert_eq!(
            Identity::new("bob@example.com", Some(" Bob L. ")).name,
            "Bob L."
        );
        assert_eq!(Identity::new("bob@example.com", Some("  ")).name, "Bob");
        assert_eq!(
            Identity::new("Bob@example.com", None).email,
            "bob@example.com"
        );
    }

    #[test]
    fn reviewers_are_emails_lowercase_once_and_bounded() {
        assert_eq!(
            valid_reviewers(
                &[
                    "Alice@example.com".into(),
                    "".into(),
                    "alice@example.com".into()
                ],
                MAX_INVITEES
            )
            .unwrap(),
            ["alice@example.com"]
        );
        assert!(valid_reviewers(&["alice".into()], MAX_INVITEES).is_err());
        assert!(valid_reviewers(&["lo uis@example.com".into()], MAX_INVITEES).is_err());
        let many: Vec<String> = (0..21).map(|i| format!("r{i}@example.com")).collect();
        assert!(valid_reviewers(&many, MAX_INVITEES).is_err());
        assert!(valid_reviewers(&many, MAX_REVIEWERS).is_ok());
        assert_eq!(valid_title(None), "Design");
        assert_eq!(valid_title(Some("  CTA  ")), "CTA");
    }

    pub(crate) fn service(auth: Auth) -> (tempfile::TempDir, Arc<Service>) {
        let dir = tempfile::tempdir().unwrap();
        let (db, files) = data_paths(dir.path());
        let config = Config {
            public_url: "https://design.example".into(),
            workspace_url: None,
            cookie_domain: None,
            member_domain: Some("example.com".into()),
            site_url: None,
            session_key: None,
            web_client_id: None,
            web_dir: None,
            secure_cookies: true,
            mailer: mail::Mailer::Off,
        };
        let service = Service::new(store::Store::open(&db).unwrap(), files, auth, config);
        (dir, service)
    }

    #[tokio::test]
    async fn a_page_s_file_is_read_once_and_sent_whole_with_its_cache_policy() {
        let (dir, mut service) = service(Auth::InsecureDev);
        Arc::get_mut(&mut service).unwrap().config.web_dir = Some(dir.path().into());
        let file = dir.path().join("assets/page.js");
        std::fs::create_dir(file.parent().unwrap()).unwrap();
        std::fs::write(&file, vec![42; 32_769]).unwrap();
        for _ in 0..2 {
            let response = asset(State(service.clone()), UrlPath("page.js".into())).await;
            assert_eq!(response.status(), 200);
            assert_eq!(
                response.headers()[header::CONTENT_TYPE],
                "text/javascript; charset=utf-8"
            );
            assert_eq!(
                response.headers()[header::CACHE_CONTROL],
                "public, max-age=31536000, immutable"
            );
            let sent = axum::body::to_bytes(response.into_body(), usize::MAX).await;
            assert_eq!(sent.unwrap(), vec![42; 32_769]);
            // The next reader needs nothing of the disk.
            let _ = std::fs::remove_file(&file);
        }
        for missing in ["other.js", "../assets/page.js", "page"] {
            let response = asset(State(service.clone()), UrlPath(missing.into())).await;
            assert_eq!(response.status(), 404, "{missing}");
        }
    }

    #[test]
    fn a_share_and_an_outsider_s_shares_hold_so_much_and_a_member_s_as_many_as_they_open() {
        let (_dir, service) = service(Auth::InsecureDev);
        let open = |id: &str, email: &str, bytes: u64| {
            let owner = Identity::new(email, None).author();
            let store = &service.store;
            store.create_share(id, &owner, "a", &[], None, 1).unwrap();
            store.set_bytes(id, bytes).unwrap();
        };
        let full = |id: &str, owner: &str| service.full(id, owner).unwrap();
        let (outsider, member) = ("dan@acme.com", "carol@example.com");
        open("d1", outsider, MAX_HELD / 2);
        service
            .store
            .verified_domain(member, Some("example.com"))
            .unwrap();
        open("c1", member, MAX_HELD / 2);
        assert_eq!((full("d1", outsider), full("c1", member)), (None, None));
        open("d2", outsider, MAX_HELD / 2);
        open("c2", member, MAX_HELD);
        assert!(full("d1", outsider).unwrap().contains("together"));
        assert_eq!(full("c1", member), None);
        assert!(full("c2", member).unwrap().contains("share less"));
        service.store.stop_share("d2", 2).unwrap();
        assert_eq!(full("d1", outsider), None);

        for i in 0..MAX_OPEN_SHARES {
            open(&format!("dx{i}"), outsider, 0);
            open(&format!("cx{i}"), member, 0);
        }
        let refused = service.may_open(outsider).unwrap_err();
        assert_eq!(refused.0, StatusCode::CONFLICT);
        assert!(service.may_open(member).is_ok());
    }

    fn headers(pairs: &[(&'static str, &str)]) -> HeaderMap {
        let parsed = |(name, value): &(&'static str, &str)| {
            (
                header::HeaderName::from_static(name),
                value.parse().unwrap(),
            )
        };
        pairs.iter().map(parsed).collect()
    }

    #[tokio::test]
    async fn private_actions_require_the_share_origin() {
        let (_dir, mut service) = service(Auth::Google(google::Verifier::new(Vec::new())));
        Arc::get_mut(&mut service).unwrap().policies.contact = Some("contact@example.org".into());
        let other = headers(&[
            ("host", "share.example"),
            ("origin", "https://other.example"),
        ]);
        assert_eq!(
            end_session(State(service.clone()), other.clone())
                .await
                .unwrap_err()
                .0,
            StatusCode::FORBIDDEN
        );
        let report = serde_json::from_value(serde_json::json!({"reason":"spam"})).unwrap();
        assert_eq!(
            moderation::report(
                State(service),
                UrlPath(("shares".into(), "ab".into())),
                other,
                Json(report)
            )
            .await
            .unwrap_err()
            .0,
            StatusCode::FORBIDDEN
        );
    }

    #[tokio::test]
    async fn previous_reader_identity_cannot_open_another_page() {
        let (_dir, service) = service(Auth::InsecureDev);
        let mut reader = Identity::new("reader@example.org", None);
        reader.session = Some("old".into());
        service.store.sign_out(&reader).unwrap();
        assert_eq!(
            service.viewable("ab", &reader).err().unwrap().0,
            StatusCode::UNAUTHORIZED
        );
        assert_eq!(
            service.workspace_viewable("cd", &reader).err().unwrap().0,
            StatusCode::UNAUTHORIZED
        );
        service
            .store
            .moderate(
                &service.files,
                store::Command::Block {
                    email: reader.email.clone(),
                },
            )
            .unwrap();
        assert_eq!(
            service
                .daemon_identity(&headers(&[(
                    "authorization",
                    "Bearer dev:reader@example.org"
                )]))
                .await
                .unwrap_err()
                .0,
            StatusCode::FORBIDDEN
        );
    }

    #[tokio::test]
    async fn link_redemption_checks_the_current_account() {
        use sha2::{Digest, Sha256};
        let (_dir, service) = service(Auth::InsecureDev);
        let email = "reader@example.org";
        service
            .store
            .moderate(
                &service.files,
                store::Command::Block {
                    email: email.into(),
                },
            )
            .unwrap();
        let token = random_hex(32);
        service
            .store
            .add_sign_in_link(
                &hex::encode(Sha256::digest(token.as_bytes())),
                email,
                now_ms(),
            )
            .unwrap();
        let body = serde_json::from_value(serde_json::json!({"token":token})).unwrap();
        assert_eq!(
            sign_in::session_from_link(State(service), HeaderMap::new(), Json(body))
                .await
                .unwrap_err()
                .0,
            StatusCode::FORBIDDEN
        );
    }

    #[test]
    fn workspace_uploads_need_one_message_of_room() {
        let (_dir, mut service) = service(Auth::InsecureDev);
        Arc::get_mut(&mut service).unwrap().store.allowance = Some(store::Allowance {
            bytes: 32 * MB,
            member_domain: None,
        });
        let owner = Identity::new("other@example.org", None).author();
        service
            .store
            .create_share("ab", &owner, "title", &[], None, 1)
            .unwrap();
        assert_eq!(service.full("ab", &owner.email).unwrap(), None);
        service
            .store
            .create_share("cd", &owner, "title", &[], None, 1)
            .unwrap();
        service.store.set_bytes("cd", 1).unwrap();
        assert_eq!(service.full("cd", &owner.email).unwrap(), None);
        assert_eq!(
            service.full("ab", &owner.email).unwrap().as_deref(),
            Some(store::FULL)
        );
    }

    /// Serves as `main` does, memory watched; the address it listens on.
    async fn served(s: &Arc<Service>) -> std::net::SocketAddr {
        use axum::serve::Listener;
        let listener = meter::MeteredListener::bind("127.0.0.1:0".parse().unwrap()).unwrap();
        let address = listener.local_addr().unwrap();
        pressure::sample(s, 0, 100 * MB);
        let app = s
            .router()
            .into_make_service_with_connect_info::<meter::MeterHandle>();
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        address
    }

    type Socket = tokio_tungstenite::WebSocketStream<
        tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>,
    >;

    async fn connect(
        address: std::net::SocketAddr,
        path: &str,
        header: &'static str,
        value: &str,
    ) -> Result<Socket, String> {
        use tokio_tungstenite::tungstenite::client::IntoClientRequest;
        let url = format!("ws://{address}/v1/{path}");
        let mut request = url.into_client_request().unwrap();
        request.headers_mut().insert(header, value.parse().unwrap());
        let connected = tokio_tungstenite::connect_async(request).await;
        connected.map(|(ws, _)| ws).map_err(|e| e.to_string())
    }

    /// A daemon from before 1.0.3: it says who it is in its first message alone.
    async fn daemon(address: std::net::SocketAddr, path: &str, email: &str) -> Socket {
        use futures_util::{SinkExt, StreamExt};
        let mut ws = connect(address, &format!("{path}/daemon"), "origin", "null")
            .await
            .unwrap();
        let token = format!("dev:{email}");
        let hello = serde_json::json!({"type": "hello", "id_token": token, "version": 1});
        ws.send(hello.to_string().into()).await.unwrap();
        assert!(ws.next().await.unwrap().unwrap().is_text(), "{path}");
        ws
    }

    /// What a page hears next, put back together, and in how many parts it came.
    async fn heard(page: &mut Socket) -> (String, usize) {
        use chauffeur_protocol::workspace_share::ToGuest;
        use futures_util::StreamExt;
        let (mut whole, mut parts) = (String::new(), 0);
        loop {
            let next = tokio::time::timeout(Duration::from_secs(10), page.next()).await;
            let next = next.expect("a message").unwrap().unwrap();
            assert!(next.len() < 2 * PART, "{}", next.len());
            parts += 1;
            match serde_json::from_str(next.to_text().unwrap()) {
                Ok(ToGuest::Part { text, last }) => {
                    whole += &text;
                    if last {
                        return (whole, parts);
                    }
                }
                _ => return (next.to_text().unwrap().into(), parts),
            }
        }
    }

    /// Why the service ends a daemon's connection.
    async fn refusal(ws: &mut Socket) -> String {
        use chauffeur_protocol::workspace_share::ToWorkspaceDaemon;
        use futures_util::StreamExt;
        loop {
            let next = tokio::time::timeout(Duration::from_secs(5), ws.next()).await;
            let next = next.expect("a refusal").unwrap().unwrap();
            if let Ok(ToWorkspaceDaemon::Refused { reason }) =
                serde_json::from_str(next.to_text().unwrap_or_default())
            {
                return reason;
            }
        }
    }

    /// Whether the service still answers on this connection.
    async fn answers(ws: &mut Socket) -> bool {
        use futures_util::{SinkExt, StreamExt};
        let _ = ws
            .send(tokio_tungstenite::tungstenite::Message::Ping(Bytes::new()))
            .await;
        loop {
            let next = tokio::time::timeout(Duration::from_secs(2), ws.next()).await;
            match next.expect("an answer or an end") {
                Some(Ok(message)) if message.is_pong() => return true,
                Some(Ok(_)) => {}
                _ => return false,
            }
        }
    }

    #[tokio::test]
    async fn idle_daemons_hold_no_room_and_under_pressure_the_team_s_come_in_and_stay() {
        let (_dir, s) = service(Auth::InsecureDev);
        for (owner, design, workspace) in [
            ("user@example.com", "ab", "cd"),
            ("user@gmail.com", "ef", "gh"),
        ] {
            let owner = s.identity_from_token(&format!("dev:{owner}")).await;
            let owner = owner.unwrap().author();
            s.store
                .create_share(design, &owner, "Design", &[], None, 1)
                .unwrap();
            s.store
                .create_workspace_share(workspace, &owner, "Workspace", &[], None, 1)
                .unwrap();
        }
        let address = served(&s).await;
        let (mut team, mut outside) = (Vec::new(), Vec::new());
        for path in ["mentions", "shares/ab", "workspace-shares/cd"] {
            team.push(daemon(address, path, "user@example.com").await);
        }
        for path in ["mentions", "shares/ef", "workspace-shares/gh"] {
            outside.push(daemon(address, path, "user@gmail.com").await);
        }
        assert_eq!(s.outside_mb.available_permits(), OUTSIDE_MB);
        assert_eq!(s.unknown_mb.available_permits(), UNKNOWN_MB);
        assert_eq!(
            Service::pool(&s.accounts, "user@gmail.com", 64).available_permits(),
            64
        );

        for _ in &outside {
            pressure::sample(&s, 82 * MB, 100 * MB);
        }
        for ws in &mut outside {
            assert!(!answers(ws).await);
        }
        team.push(daemon(address, "mentions", "colleague@example.com").await);
        for ws in &mut team {
            assert!(answers(ws).await);
        }
        let stranger = "Bearer dev:user@gmail.com";
        let refused = connect(address, "mentions/daemon", "authorization", stranger).await;
        assert!(refused.unwrap_err().contains("503"));
    }

    #[tokio::test]
    async fn a_guest_taken_off_or_signed_out_loses_their_protection_on_open_connections() {
        let (_dir, s) = service(Auth::InsecureDev);
        let owner = s.identity_from_token("dev:user@example.com").await.unwrap();
        let (listener, reader) = ("listener@example.org", "reader@example.org");
        let named = [listener.to_string(), reader.to_string()];
        s.store
            .create_share("ab", &owner.author(), "Design", &named, None, 1)
            .unwrap();
        let address = served(&s).await;
        let session = s.sessions.issue(&Identity::new(reader, None), None);
        let mut listening = daemon(address, "mentions", listener).await;
        let mut page = connect(address, "shares/ab/reviewer", "cookie", &session)
            .await
            .unwrap();
        let pressed = || (0..2).for_each(|_| pressure::sample(&s, 82 * MB, 100 * MB));
        pressed();
        assert!(answers(&mut listening).await && answers(&mut page).await);

        s.store
            .update_share("ab", None, Some(&named[1..]), None)
            .unwrap();
        pressed();
        assert!(!answers(&mut listening).await && answers(&mut page).await);
        let signed_in = s.sessions.identity(Some(&session)).unwrap();
        s.store.sign_out(&signed_in).unwrap();
        pressed();
        assert!(!answers(&mut page).await);
    }

    #[tokio::test]
    async fn uploads_from_outside_the_team_share_their_room_and_the_oldest_gives_way() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let (_dir, s) = service(Auth::InsecureDev);
        for (share, owner) in [("ab", "user@example.com"), ("ef", "user@gmail.com")] {
            let owner = s.identity_from_token(&format!("dev:{owner}")).await;
            s.store
                .create_share(share, &owner.unwrap().author(), "Design", &[], None, 1)
                .unwrap();
        }
        let address = served(&s).await;
        // An eighth of this is room for one request.
        pressure::sample(&s, 0, 8 * 64 * 1024);
        let soon = Duration::from_secs(2);
        // An upload whose bytes the service waits for.
        let begin = async |share: &str, owner: &str| {
            let mut upload = tokio::net::TcpStream::connect(address).await.unwrap();
            let head = format!(
                "PUT /v1/shares/{share}/files/a.html HTTP/1.1\r\nhost: x\r\nauthorization: Bearer dev:{owner}\r\ncontent-length: 10000\r\nexpect: 100-continue\r\n\r\n"
            );
            upload.write_all(head.as_bytes()).await.unwrap();
            let mut go_on = *b"HTTP/1.1 100 Continue\r\n\r\n";
            let read = tokio::time::timeout(soon, upload.read_exact(&mut go_on)).await;
            read.unwrap().unwrap();
            upload
        };
        let mut team = begin("ab", "user@example.com").await;
        let mut oldest = begin("ef", "user@gmail.com").await;
        let mut newest = begin("ef", "user@gmail.com").await;
        let end = tokio::time::timeout(soon, oldest.read_u8()).await.unwrap();
        assert!(end.is_err());
        for upload in [&mut team, &mut newest] {
            upload.write_all(&[b'x'; 10_000]).await.unwrap();
            let mut answer = [0; 12];
            let read = tokio::time::timeout(soon, upload.read_exact(&mut answer)).await;
            read.unwrap().unwrap();
            assert_eq!(&answer, b"HTTP/1.1 204");
        }
    }

    #[tokio::test]
    async fn one_account_s_slow_reads_leave_everyone_else_room_to_read() {
        let (_dir, s) = service(Auth::InsecureDev);
        let read = async |reader: &str, mb| {
            let reader = Identity::new(reader, None);
            let room = s.reading_room(&reader, "author@gmail.com", mb);
            tokio::time::timeout(Duration::from_millis(50), room).await
        };
        // Discussions at their largest, never read to the end.
        let mut slow = Vec::new();
        while let Ok(room) = read("alone@gmail.com", 4).await {
            slow.push(room.unwrap());
        }
        assert_eq!(slow.len(), 4);
        let mut others = Vec::new();
        for reader in ["ann@gmail.com", "ben@gmail.com", "cleo@gmail.com"] {
            for _ in 0..4 {
                others.push(read(reader, 4).await.unwrap().unwrap());
            }
        }
        // A share larger than that part is still read, and only keeps another such one waiting.
        slow.clear();
        let _large = read("alone@gmail.com", 64).await.unwrap().unwrap();
        others.clear();
        assert!(read("ann@gmail.com", 17).await.is_err());
        assert!(read("ann@gmail.com", 16).await.is_ok());
    }

    #[tokio::test]
    async fn however_many_a_share_s_notes_are_read_a_page_at_a_time() {
        use chauffeur_protocol::workspace_share::{SharedNote, ToGuest, WorkspaceShareSnapshot};
        use futures_util::StreamExt;
        const PAGE: usize = 2 * PART;
        let (_dir, s) = service(Auth::InsecureDev);
        let owner = s.identity_from_token("dev:user@example.com").await.unwrap();
        s.store
            .create_workspace_share("cd", &owner.author(), "Workspace", &[], None, 1)
            .unwrap();
        let note = |path: &str, text: String| SharedNote {
            path: path.into(),
            text,
            modified_ms: 1,
        };
        let notes: Vec<_> = (10..34)
            .map(|i| note(&format!("{i}.md"), format!("\"{i}\"").repeat(200_000)))
            .collect();
        s.store.change_workspace_notes("cd", &notes, &[]).unwrap();

        let auth = headers(&[("authorization", "Bearer dev:user@example.com")]);
        let answer = workspace::snapshot(State(s.clone()), auth, UrlPath("cd".into())).await;
        let mut body = answer.unwrap().into_body().into_data_stream();
        let (mut json, mut largest) = (Vec::new(), 0);
        while let Some(part) = body.next().await {
            let part = part.unwrap();
            largest = largest.max(part.len());
            json.extend_from_slice(&part);
        }
        assert!(largest < PAGE && json.len() > 8 * PAGE, "{largest}");
        let read: WorkspaceShareSnapshot = serde_json::from_slice(&json).unwrap();
        assert!(read.notes == notes && read.more_notes.is_empty());

        let address = served(&s).await;
        let session = s.sessions.issue(&owner, None);
        let mut page = connect(address, "workspace-shares/cd/guest", "cookie", &session)
            .await
            .unwrap();
        // A note changes, three times at once, whenever a page has come: that goes before any other
        // page, and the page that holds this note brings no other text back.
        let (mut held, mut changes, mut told) = (HashMap::new(), 0, 0);
        while held.len() < notes.len() || told < changes {
            let (message, _) = heard(&mut page).await;
            let new = match serde_json::from_str(&message) {
                Ok(ToGuest::Snapshot { snapshot }) => {
                    assert_eq!(snapshot.more_notes.last().unwrap(), "33.md");
                    snapshot.notes
                }
                Ok(ToGuest::Notes { changed, .. }) => changed,
                _ => continue,
            };
            if new.len() == 1 && new[0].path == "20.md" {
                told += 1;
            } else {
                assert_eq!(told % 3, 0, "a page before the last change");
                if told == changes && held.len() < 20 {
                    for _ in 0..3 {
                        changes += 1;
                        let changed = [note("20.md", changes.to_string())];
                        let push =
                            serde_json::json!({"type": "notes", "changed": changed, "removed": []});
                        workspace_ws::take(&s, "cd", &push.to_string(), &mut false).unwrap();
                    }
                }
            }
            held.extend(new.into_iter().map(|n| (n.path, n.text)));
            assert!(told == 0 || held["20.md"] == told.to_string());
        }
        assert!(changes > 9);
        let same = |n: &SharedNote| n.path == "20.md" || held[&n.path] == n.text;
        assert!(notes.iter().all(same));
    }

    #[tokio::test]
    async fn a_daemon_s_first_notes_are_all_it_has_and_over_the_limit_it_is_told_why() {
        use futures_util::SinkExt;
        let (_dir, s) = service(Auth::InsecureDev);
        for (id, email, most) in [
            ("ab", "user@example.com", None),
            ("cd", "user@gmail.com", Some(16 * MB)),
        ] {
            let owner = s
                .identity_from_token(&format!("dev:{email}"))
                .await
                .unwrap();
            let share = s
                .store
                .create_workspace_share(id, &owner.author(), "Workspace", &[], None, 1)
                .unwrap();
            assert_eq!(s.workspace_status(&share).notes_max, most);
        }
        let address = served(&s).await;
        let open = || daemon(address, "workspace-shares/cd", "user@gmail.com");
        let notes = |paths: &[&str]| {
            let note = |path| serde_json::json!({"path": path, "text": "x".repeat(MB as usize - 105), "modified_ms": 1});
            let changed: Vec<_> = paths.iter().map(note).collect();
            serde_json::json!({"type": "notes", "changed": changed, "removed": []}).to_string()
        };
        for (pushes, kept) in [
            (
                &[&["a.md", "b.md"][..], &["c.md"]][..],
                &["a.md", "b.md", "c.md"][..],
            ),
            // One was removed while it was away, then all of them.
            (&[&["a.md", "c.md"]], &["a.md", "c.md"]),
            (&[&[]], &[]),
        ] {
            let mut ws = open().await;
            for paths in pushes {
                ws.send(notes(paths).into()).await.unwrap();
            }
            assert!(answers(&mut ws).await);
            assert_eq!(s.store.note_paths("cd", "").unwrap(), kept);
        }

        let mut ws = open().await;
        for i in 10..27 {
            ws.send(notes(&[&format!("{i}.md")]).into()).await.unwrap();
        }
        let why = refusal(&mut ws).await;
        assert!(
            why.starts_with("Guests get no new notes: yours take 17.0 MB"),
            "{why}"
        );
        assert_eq!(s.store.note_paths("cd", "").unwrap().len(), 16);
    }

    #[tokio::test]
    async fn notes_the_service_cannot_read_end_the_connection_and_leave_those_it_has() {
        use futures_util::SinkExt;
        let (_dir, s) = service(Auth::InsecureDev);
        let owner = s.identity_from_token("dev:user@example.com").await.unwrap();
        s.store
            .create_workspace_share("ab", &owner.author(), "Workspace", &[], None, 1)
            .unwrap();
        let address = served(&s).await;
        let open = || daemon(address, "workspace-shares/ab", "user@example.com");
        let notes = |count: usize| {
            let note =
                |i| serde_json::json!({"path": format!("{i}.md"), "text": "", "modified_ms": 1});
            let changed: Vec<_> = (0..count).map(note).collect();
            serde_json::json!({"type": "notes", "changed": changed, "removed": []}).to_string()
        };
        let mut ws = open().await;
        ws.send(notes(5_001).into()).await.unwrap();
        assert!(answers(&mut ws).await);
        let held = s.store.note_paths("ab", "").unwrap();
        assert_eq!(held.len(), 5_001);

        // What comes next is not taken for all the daemon has.
        let mut ws = open().await;
        for count in [100_001, 1] {
            let _ = ws.send(notes(count).into()).await;
        }
        let why = refusal(&mut ws).await;
        assert!(why.contains("a share holds 100,000 at most"), "{why}");
        assert!(!answers(&mut ws).await);
        assert!(s.store.note_paths("ab", "").unwrap() == held);
    }

    #[tokio::test]
    async fn a_discussion_from_before_the_limits_opens_unless_it_is_an_outside_one_too_long() {
        let (dir, s) = service(Auth::InsecureDev);
        for (owner, refused) in [
            ("user@example.com", None),
            ("user@gmail.com", Some(StatusCode::INSUFFICIENT_STORAGE)),
        ] {
            let token = format!("dev:{owner}");
            let owner = s.identity_from_token(&token).await.unwrap().author();
            s.store
                .create_share(&token, &owner, "Design", &[], None, 1)
                .unwrap();
            s.store
                .create_workspace_share(&token, &owner, "Workspace", &[], None, 1)
                .unwrap();
            let base = rusqlite::Connection::open(data_paths(dir.path()).0).unwrap();
            for table in ["shares", "workspace_shares"] {
                let larger = format!("UPDATE {table} SET comment_bytes = {}", 64 * MB + 1);
                base.execute(&larger, []).unwrap();
            }
            let auth = || headers(&[("authorization", &format!("Bearer {token}"))]);
            let design = snapshot(State(s.clone()), auth(), UrlPath(token.clone())).await;
            assert_eq!(design.err().map(|refusal| refusal.0), refused);
            let workspace = workspace::snapshot(State(s.clone()), auth(), UrlPath(token.clone()));
            assert_eq!(workspace.await.err().map(|refusal| refusal.0), refused);
        }
    }

    #[tokio::test]
    async fn canvas_and_discussions_keep_the_readers_place_until_sent() {
        use futures_util::StreamExt;
        let (_dir, s) = service(Auth::InsecureDev);
        let owner = Identity::new("author@gmail.com", None).author();
        s.store
            .create_share("ab", &owner, "design", &[], None, 1)
            .unwrap();
        s.store
            .create_workspace_share("cd", &owner, "workspace", &[], None, 1)
            .unwrap();
        let auth = || headers(&[("authorization", "Bearer dev:author@gmail.com")]);
        let pool = Service::pool(&s.accounts, &owner.email, 64);
        let plan = canvas(State(s.clone()), auth(), UrlPath("ab".into()))
            .await
            .unwrap();
        assert_eq!(pool.available_permits(), 60);
        let design = snapshot(State(s.clone()), auth(), UrlPath("ab".into()))
            .await
            .unwrap();
        assert_eq!(pool.available_permits(), 56);
        let workspace = workspace::snapshot(State(s.clone()), auth(), UrlPath("cd".into()))
            .await
            .unwrap();
        assert_eq!(pool.available_permits(), 52);
        // Until the last byte has gone, not until the last piece is taken to be sent.
        let pieces: Vec<_> = workspace.into_body().into_data_stream().collect().await;
        assert_eq!(pool.available_permits(), 52);
        drop((plan, design, pieces));
        assert_eq!(pool.available_permits(), 64);
    }

    #[tokio::test]
    async fn under_pressure_the_team_its_guests_and_who_is_on_their_way_in_are_served() {
        let (_dir, s) = service(Auth::InsecureDev);
        let member = s
            .identity_from_token("dev:owner@example.com")
            .await
            .unwrap();
        let guest = Identity::new("guest@example.org", None);
        let stranger = Identity::new("author@gmail.com", None);
        for (id, owner, named) in [
            ("ab", &member, std::slice::from_ref(&guest.email)),
            ("ef", &stranger, &[]),
        ] {
            s.store
                .create_share(id, &owner.author(), "Design", named, None, 1)
                .unwrap();
            s.files.write(id, "home.html", b"<p>Home</p>").unwrap();
        }
        s.store
            .create_workspace_share("cd", &member.author(), "Workspace", &[], None, 1)
            .unwrap();
        let base = format!("http://{}", served(&s).await);
        let http = reqwest::Client::builder()
            .timeout(Duration::from_secs(2))
            .build()
            .unwrap();
        let get = async |path: &str, header: &str, value: &str| {
            let request = http.get(format!("{base}{path}")).header(header, value);
            let response = request.send().await.unwrap();
            (response.status().as_u16(), response.text().await.unwrap())
        };
        let session = s.sessions.issue(&guest, None);
        // A screen loads without the page's cookie: the lease in its address says whose it is.
        let screen = |share: &str, reader: &Identity| {
            let lease = s.renders.issue(share, reader);
            format!("/v1/shares/{share}/render/{lease}/home.html")
        };
        let (theirs, strangers) = (screen("ab", &guest), screen("ef", &stranger));
        // What a stranger's screen shown to a member reads of its own address, and sends elsewhere.
        let lent = screen("ef", &member);

        // Strangers also fill what their own shares have to be read.
        let _reads = s.reading_mb.clone().acquire_many_owned(64).await.unwrap();
        pressure::sample(&s, 67 * MB, 100 * MB);
        for (path, header, value) in [
            (
                "/v1/shares",
                "authorization",
                "Bearer dev:owner@example.com",
            ),
            (
                "/v1/shares/ab/snapshot",
                "authorization",
                "Bearer dev:guest@example.org",
            ),
            ("/v1/shares/ab/snapshot", "cookie", &session),
            ("/v1/shares/ab/canvas", "cookie", &session),
            (&theirs, "origin", "null"),
        ] {
            assert_eq!(get(path, header, value).await.0, 200, "{path} {value}");
        }
        // The team's share in the address gives no right by itself.
        for (path, header, value) in [
            ("/v1/shares/ab/snapshot", "origin", "null"),
            (
                "/v1/shares/ab/snapshot",
                "authorization",
                "Bearer dev:reader@example.org",
            ),
            (
                "/v1/shares/ef/snapshot",
                "authorization",
                "Bearer dev:author@gmail.com",
            ),
            (&strangers, "origin", "null"),
            (&lent, "origin", "null"),
        ] {
            let refused = get(path, header, value).await;
            assert_eq!(
                refused,
                (503, r#"{"error":"Try again in a moment"}"#.into()),
                "{path} {value}"
            );
        }
        for path in [
            "/s/ab",
            "/s/ab/preview.png",
            "/w/cd",
            "/assets/page.js",
            "/v1/config",
            "/v1/me",
            "/v1/shares/ab/about",
            "/v1/workspace-shares/cd/about",
            "/v1/stop-emails?to=a@b.co&sig=c",
        ] {
            assert_ne!(get(path, "origin", "null").await.0, 503, "{path}");
        }
        let link = sign_in::token_hash("sent");
        s.store
            .add_sign_in_link(&link, &guest.email, now_ms())
            .unwrap();
        let invited = r#"{"email":"guest@example.org"}"#;
        let (code, stop) = ("code=a&verifier=b&state=c", "List-Unsubscribe=One-Click");
        for (path, kind, body, status) in [
            (
                "session",
                "json",
                r#"{"id_token":"dev:new@example.com"}"#,
                200,
            ),
            ("session/link", "json", r#"{"token":"sent"}"#, 200),
            ("shares/ab/sign-in-link", "json", invited, 202),
            ("workspace-shares/cd/sign-in-link", "json", invited, 202),
            // A wrong code and a wrong signature, each told by its own route.
            (
                "shares/ab/mobile-session",
                "x-www-form-urlencoded",
                code,
                403,
            ),
            (
                "stop-emails?to=a@b.co&sig=c",
                "x-www-form-urlencoded",
                stop,
                400,
            ),
        ] {
            let request = http
                .post(format!("{base}/v1/{path}"))
                .header("content-type", format!("application/{kind}"))
                .body(body);
            assert_eq!(request.send().await.unwrap().status(), status, "{path}");
        }

        pressure::sample(&s, 64 * MB, 100 * MB);
        assert_eq!(get("/v1/shares/ab/snapshot", "origin", "null").await.0, 401);
    }

    #[test]
    fn large_updates_refresh_pages_and_close_daemon_queues() {
        let (_dir, s) = service(Auth::InsecureDev);
        assert!(matches!(
            page_update(&"a".repeat(MAX_UPDATE), false),
            PageUpdate::Refresh
        ));
        assert!(matches!(
            page_update(&"a".repeat(MAX_UPDATE - 2), false),
            PageUpdate::Message(_, false)
        ));
        for size in [1, MAX_JSON] {
            let (tx, rx) = mpsc::channel(1);
            s.with_live("ab", |live| live.daemon = Some((1, tx)));
            let send = || {
                s.tell_daemon(
                    "ab",
                    ToDaemon::Viewers {
                        viewers: vec!["x".repeat(size)],
                    },
                )
            };
            send();
            if size == 1 {
                assert!(!rx.is_closed());
                send();
            }
            assert!(rx.is_closed());
        }
    }

    #[test]
    fn long_events_keep_their_place_in_history() {
        let envelope = serde_json::json!({"seq":7,"ts":"2027-01-01T10:00:00Z",
            "event":{"scope":"chat","workspace_id":"w","chat_id":"c",
                "event":{"type":"assistant_text","message_id":"m","text":"ok"}}});
        let mut json = envelope.to_string();
        json.push_str(&" ".repeat(4 * 1024 * 1024 - json.len()));
        let read = |json: &str| {
            serde_json::to_value(workspace_ws::read_event(json, "c").unwrap()).unwrap()
        };
        assert_eq!(read(&json)["event"]["event"]["text"], "ok");
        json.push(' ');
        let result = read(&json);
        assert_eq!(result["seq"], 7);
        assert_eq!(result["ts"], envelope["ts"]);
        assert_eq!(
            result["event"]["event"]["text"],
            "This part is too large to share"
        );
    }

    #[test]
    fn history_batches_preserve_order_and_validate_before_replacement() {
        let (_dir, service) = service(Auth::InsecureDev);
        let owner = Identity::new("reader@example.org", None).author();
        service
            .store
            .create_workspace_share("ab", &owner, "w", &[], None, 1)
            .unwrap();
        let event = |seq| {
            serde_json::json!({
                "seq":seq,"ts":"2027-01-01T10:00:00Z",
                "event":{"scope":"chat","workspace_id":"w","chat_id":"c",
                    "event":{"type":"assistant_text","message_id":"m","text":"a"}}
            })
        };
        let send = |events| {
            workspace_ws::take(
                &service,
                "ab",
                &serde_json::json!({"type":"history","chat":"c","events":events}).to_string(),
                &mut false,
            )
        };
        let mut events = (1..=513).map(event).collect::<Vec<_>>();
        send(events.clone()).unwrap();
        events[512] = serde_json::Value::Null;
        assert!(send(events).is_err());
        let saved = service.store.chat_events("ab", "c").unwrap();
        assert_eq!(saved.len(), 513);
        assert_eq!(saved[512].seq, Some(513));
        assert_eq!(service.store.snapshot_bytes("ab").unwrap(), 0);
        send(Vec::new()).unwrap();
        assert!(service.store.chat_events("ab", "c").unwrap().is_empty());
    }

    #[tokio::test]
    async fn reading_pages_is_counted_by_reader_and_released_on_close() {
        let (_dir, s) = service(Auth::InsecureDev);
        let reader = Identity::new("reader@example.org", None);
        let mut pages = (0..100)
            .map(|_| s.page(&reader).unwrap())
            .collect::<Vec<_>>();
        assert_eq!(
            s.page(&reader).unwrap_err().0,
            StatusCode::TOO_MANY_REQUESTS
        );
        assert!(s.page(&Identity::new("other@example.org", None)).is_ok());
        pages.pop();
        assert!(s.page(&reader).is_ok());
    }

    #[tokio::test]
    async fn an_interrupted_upload_leaves_no_temporary_copy() {
        let (dir, s) = service(Auth::InsecureDev);
        let sender = Identity::new("reader@example.org", None);
        let share = s
            .store
            .create_share("ab", &sender.author(), "a", &[], None, 1)
            .unwrap();
        let chunks = futures_util::stream::iter([
            Ok("first"),
            Err(std::io::Error::from(std::io::ErrorKind::Interrupted)),
        ]);
        let result = read_upload(
            &s,
            &sender,
            &share,
            &HeaderMap::new(),
            None,
            Body::from_stream(chunks),
            files::MAX_FILE_BYTES,
        )
        .await;
        assert!(matches!(result, Err(Reject(StatusCode::BAD_REQUEST, _))));
        assert_eq!(
            std::fs::read_dir(dir.path().join("shares"))
                .unwrap()
                .count(),
            0
        );
    }

    #[tokio::test]
    async fn small_uploads_reserve_only_the_declared_size() {
        let (_dir, s) = service(Auth::InsecureDev);
        let sender = Identity::new("reader@example.org", None);
        let share = s
            .store
            .create_share("ab", &sender.author(), "a", &[], None, 1)
            .unwrap();
        let held = s.account_room(&sender, 63).await.unwrap();
        let upload = read_upload(
            &s,
            &sender,
            &share,
            &headers(&[("content-length", "1")]),
            None,
            Body::from("a"),
            files::MAX_FILE_BYTES,
        )
        .await;
        let (file, len, _permit) = upload.unwrap();
        assert_eq!(len, 1);
        let path = file.0.clone();
        assert_eq!(std::fs::read(&path).unwrap(), b"a");
        drop(file);
        assert!(!path.exists());
        // A file goes through the disk: only its sender's own allowance counts it.
        assert_eq!(s.outside_mb.available_permits(), OUTSIDE_MB - 63);
        drop(held);
    }

    #[tokio::test]
    async fn a_file_response_reads_only_a_chunk_and_appends_capture_last() {
        use futures_util::StreamExt;
        let f = tempfile::NamedTempFile::new().unwrap();
        std::fs::write(f.path(), vec![1; 100_000]).unwrap();
        let mut chunks = stream_file(f.reopen().unwrap(), vec![2]).into_data_stream();
        let mut total = 0;
        while let Some(chunk) = chunks.next().await {
            let bytes = chunk.unwrap();
            assert!(bytes.len() <= 32768);
            if total == 100_000 {
                assert_eq!(bytes.as_ref(), &[2]);
            }
            total += bytes.len();
        }
        assert_eq!(total, 100_001);
    }

    #[tokio::test]
    async fn a_signed_session_recovers_membership_after_an_upgrade() {
        let (_dir, s) = service(Auth::InsecureDev);
        let owner = Identity::new("reader@example.com", None).in_workspace(Some("example.com"));
        let cookie = s.sessions.issue(&owner, None);
        let _ = me(State(s.clone()), headers(&[("cookie", &cookie)]))
            .await
            .unwrap();
        assert!(s.member(&owner.email));
        s.store.identify(&owner.email, "subject", &s.files).unwrap();
        s.store.verified_domain(&owner.email, None).unwrap();
        let _ = me(State(s.clone()), headers(&[("cookie", &cookie)]))
            .await
            .unwrap();
        assert!(!s.member(&owner.email));
    }

    #[test]
    fn membership_needs_a_verified_workspace() {
        let (_dir, service) = service(Auth::InsecureDev);
        assert!(!service.member("personal@example.com"));
    }

    #[tokio::test]
    async fn daemons_that_do_not_say_who_they_are_share_a_bounded_room() {
        let (_dir, service) = service(Auth::InsecureDev);
        let unknown = HeaderMap::new();
        let room = service.admit(&unknown, UNKNOWN_MB as u32).await.unwrap();
        assert!(room.is_some());
        let next = tokio::time::timeout(Duration::from_millis(50), service.admit(&unknown, 1));
        assert!(next.await.is_err(), "it waits for its turn");
        // One that says it takes none of it, and is refused at once when it lies.
        let known = headers(&[("authorization", "Bearer dev:carol@example.com")]);
        assert!(service.admit(&known, 32).await.unwrap().is_none());
        let outside = headers(&[("authorization", "Bearer dev:guest@gmail.com")]);
        let first = service.admit(&outside, 32).await.unwrap().unwrap();
        let second = service.admit(&outside, 32).await.unwrap().unwrap();
        assert!(
            tokio::time::timeout(Duration::from_millis(50), service.admit(&outside, 1))
                .await
                .is_err()
        );
        let another = headers(&[("authorization", "Bearer dev:other@example.org")]);
        let third = service.admit(&another, 32).await.unwrap().unwrap();
        assert!(
            tokio::time::timeout(Duration::from_millis(50), service.admit(&another, 32))
                .await
                .is_err()
        );
        assert!(service.admit(&known, 32).await.unwrap().is_none());
        drop(third);
        drop((first, second));
        let liar = headers(&[("authorization", "Bearer nothing")]);
        let refused = service.admit(&liar, 32).await.unwrap_err();
        assert_eq!(refused.0, StatusCode::UNAUTHORIZED);
        service
            .store
            .moderate(
                &service.files,
                crate::store::Command::Block {
                    email: "guest@gmail.com".into(),
                },
            )
            .unwrap();
        assert!(
            tokio::time::timeout(Duration::from_millis(50), service.admit(&outside, 1))
                .await
                .is_err()
        );
        drop(room);
        assert!(service.admit(&unknown, 1).await.unwrap().is_some());
    }

    #[test]
    fn a_page_of_another_site_opens_no_socket_with_a_reader_s_cookie() {
        let (_dir, service) = service(Auth::Google(google::Verifier::new(Vec::new())));
        let from = |origin: &str| {
            service.same_site(&headers(&[("host", "design.example"), ("origin", origin)]))
        };
        assert!(from("https://design.example").is_ok());
        for other in [
            "https://evil.example",
            "https://design.example.evil.com",
            "null",
        ] {
            assert_eq!(from(other).unwrap_err().0, StatusCode::FORBIDDEN, "{other}");
        }
        // No browser: the phone's own socket, a test.
        assert!(
            service
                .same_site(&headers(&[("host", "design.example")]))
                .is_ok()
        );
    }

    #[test]
    fn only_a_google_workspace_account_opens_a_share_to_its_team_domain() {
        let workspace = Identity::new("carol@acme.com", None).in_workspace(Some("Acme.com"));
        assert_eq!(
            team_domain(&workspace, true).unwrap().as_deref(),
            Some("acme.com")
        );
        assert_eq!(team_domain(&workspace, false).unwrap(), None);
        let gmail = Identity::new("carol@gmail.com", None);
        assert_eq!(team_domain(&gmail, false).unwrap(), None);
        let refused = team_domain(&gmail, true).unwrap_err();
        assert_eq!(refused.0, StatusCode::BAD_REQUEST);
        assert!(
            refused
                .1
                .contains("carol@gmail.com is not a Google Workspace account")
        );
    }
}
