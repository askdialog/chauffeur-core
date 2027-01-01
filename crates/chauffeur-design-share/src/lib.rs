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
use axum::extract::ws::WebSocketUpgrade;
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
    Message(axum::extract::ws::Message, bool),
}
type PageSender = tokio::sync::broadcast::Sender<PageUpdate>;
fn page_update(value: &impl Serialize, last: bool) -> PageUpdate {
    PageUpdate::Message(
        axum::extract::ws::Message::Text(
            serde_json::to_string(value)
                .expect("page messages serialize")
                .into(),
        ),
        last,
    )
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
type Room = (OwnedSemaphorePermit, Option<OwnedSemaphorePermit>);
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
    policies: Policies,
    access: tokio::sync::broadcast::Sender<Option<String>>,
    auth: Auth,
    pub store: Store,
    pub files: Files,
    sessions: Sessions,
    renders: render::Renders,
    mobile: mobile::Codes,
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
    discussions: Mutex<HashMap<String, std::sync::Weak<Semaphore>>>,
    outside_mb: Arc<Semaphore>,
    accounts: Mutex<HashMap<String, std::sync::Weak<Semaphore>>>,
    unknown_mb: Arc<Semaphore>,
}

/// Who is connected to a share now.
#[derive(Default)]
struct Live {
    daemon: Option<(u64, mpsc::UnboundedSender<ToDaemon>)>,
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
            policies,
            access: tokio::sync::broadcast::channel(32).0,
            auth,
            store,
            files,
            sessions: Sessions::new(config.session_key, config.secure_cookies)
                .for_domain(config.cookie_domain.as_deref()),
            renders: render::Renders::default(),
            mobile: mobile::Codes::default(),
            config,
            next_id: AtomicU64::new(1),
            live: Mutex::new(HashMap::new()),
            workspace_live: Mutex::new(HashMap::new()),
            users: Mutex::new(HashMap::new()),
            mail_count: Mutex::new(()),
            accounts: Mutex::default(),
            pages: Mutex::default(),
            discussions: Mutex::default(),
            outside_mb: Arc::new(Semaphore::new(OUTSIDE_MB)),
            unknown_mb: Arc::new(Semaphore::new(UNKNOWN_MB)),
        })
    }

    pub fn router(self: &Arc<Service>) -> Router {
        self.watch_access();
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
            // File and preview uploads read Body directly with their own limits.
            .layer(axum::extract::DefaultBodyLimit::max(128 * 1024))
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
                if mb == 1 && !(identity.hd.is_some() && identity.hd == self.config.member_domain) {
                    let pool = Self::pool(&self.accounts, &identity.email, 64);
                    return Ok(Some((Self::reserve(pool, mb).await?, None)));
                }
                return self.account_room(&identity, mb).await;
            }
        }
        Ok(Some((
            Self::reserve(self.unknown_mb.clone(), mb).await?,
            None,
        )))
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

    async fn snapshot_room(
        &self,
        id: &str,
        identity: &Identity,
        workspace: bool,
    ) -> Result<Option<Room>, Reject> {
        let size = if workspace {
            self.store.snapshot_bytes(id)
        } else {
            self.store.comment_bytes(id)
        }
        .map_err(internal)?;
        self.account_room(identity, megabytes(size.min(64 * MB) as usize).max(4))
            .await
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
        let account = Self::reserve(pool, mb).await?;
        let shared = Some(Self::reserve(self.outside_mb.clone(), mb).await?);
        Ok(Some((account, shared)))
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
        let live = self.live.lock().unwrap();
        if let Some((_, tx)) = live.get(share_id).and_then(|l| l.daemon.as_ref()) {
            let _ = tx.send(message);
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

/// A request's body, `max` bytes at most: read once its sender is known, never before.
async fn read(body: Body, max: usize) -> Result<Bytes, Reject> {
    axum::body::to_bytes(body, max).await.map_err(|_| {
        Reject(
            StatusCode::PAYLOAD_TOO_LARGE,
            format!("A file is at most {} MB", max / 1024 / 1024),
        )
    })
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

/// Keep the reservation until the caller has finished with the bytes.
async fn read_upload(
    service: &Service,
    sender: &Identity,
    share: &ShareRow,
    headers: &HeaderMap,
    destination: Option<&std::path::Path>,
    body: Body,
    max: usize,
) -> Result<(Bytes, Option<Room>), Reject> {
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
        .account_room(sender, megabytes(max.min(size as usize)).max(1))
        .await?;
    let bytes = read(body, max.min(size as usize)).await.map_err(|e| {
        if max == MB as usize {
            Reject(
                StatusCode::PAYLOAD_TOO_LARGE,
                "canvas.json must be 1 MB or smaller".into(),
            )
        } else {
            e
        }
    })?;
    if service.share(&share.id)?.stopped() {
        return Err(Reject(StatusCode::GONE, service.stopped_reason(&share.id)));
    }
    Ok((bytes, reservation))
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
    let (body, _reservation) = read_upload(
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
    service.store.change_file(
        &id,
        &share.owner.email,
        destination,
        body.len() as u64,
        || service.files.write(&id, &path, &body),
    )?;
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
    upgrade: WebSocketUpgrade,
) -> Result<Response, Reject> {
    let room = service.admit(&headers, 1).await?;
    Ok(upgrade
        .read_buffer_size(4 * 1024)
        .max_message_size(mentions::MAX_MESSAGE)
        .max_frame_size(mentions::MAX_MESSAGE)
        .on_upgrade(move |socket| mentions::user_socket(service, socket, room)))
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

fn held_json(value: impl Serialize, room: Option<Room>) -> Result<Response, Reject> {
    struct Held {
        json: Vec<u8>,
        _room: Option<Room>,
    }
    impl AsRef<[u8]> for Held {
        fn as_ref(&self) -> &[u8] {
            &self.json
        }
    }
    let json = serde_json::to_vec(&value).map_err(internal)?;
    Ok((
        [(header::CONTENT_TYPE, "application/json")],
        Bytes::from_owner(Held { json, _room: room }),
    )
        .into_response())
}

async fn snapshot(
    State(service): State<Arc<Service>>,
    headers: HeaderMap,
    UrlPath(id): UrlPath<String>,
) -> Result<Response, Reject> {
    let identity = service.viewer_identity(&headers).await?;
    service.viewable(&id, &identity)?;
    let size = service.store.comment_bytes(&id).map_err(internal)?;
    let room = service
        .account_room(&identity, megabytes(size.min(64 * MB) as usize).max(4))
        .await?;
    if size <= 4 * MB {
        let share = service.viewable(&id, &identity)?;
        return held_json(service.snapshot(&share, &identity)?, room);
    }
    // Older discussions can be larger. Keep one in flight until the transport
    // releases the last byte, and check access again after waiting.
    struct LegacyPage {
        _room: Option<Room>,
        json: Vec<u8>,
        _permit: OwnedSemaphorePermit,
    }
    impl AsRef<[u8]> for LegacyPage {
        fn as_ref(&self) -> &[u8] {
            &self.json
        }
    }
    let permit =
        Service::reserve(Service::pool(&service.discussions, &identity.email, 1), 1).await?;
    let identity = service.viewer_identity(&headers).await?;
    let share = service.viewable(&id, &identity)?;
    let page = tokio::task::spawn_blocking(move || {
        let snapshot = service.snapshot(&share, &identity)?;
        // Allow for the canvas and file list without repeatedly growing the buffer.
        let mut json = Vec::with_capacity(size as usize + 64 * 1024);
        serde_json::to_writer(&mut json, &snapshot).map_err(internal)?;
        Ok::<_, Reject>(LegacyPage {
            json,
            _permit: permit,
            _room: room,
        })
    })
    .await
    .map_err(internal)??;
    let body = Bytes::from_owner(page);
    Ok(([(header::CONTENT_TYPE, "application/json")], body).into_response())
}

/// The canvas again, after the page heard `Files`.
async fn canvas(
    State(service): State<Arc<Service>>,
    headers: HeaderMap,
    UrlPath(id): UrlPath<String>,
) -> Result<Json<CanvasResult>, Reject> {
    let identity = service.viewer_identity(&headers).await?;
    let share = service.viewable(&id, &identity)?;
    Ok(Json(service.render_canvas(&share.id, &identity)))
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
            let mut part = vec![0; 32 * 1024];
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
    let (body, _reservation) = read_upload(
        &service,
        &sender,
        &share,
        &headers,
        destination.as_deref(),
        body,
        files::MAX_PREVIEW_BYTES,
    )
    .await?;
    service.store.change_file(
        &id,
        &share.owner.email,
        destination,
        body.len() as u64,
        || service.files.write_preview(&id, &body),
    )?;
    Ok(StatusCode::NO_CONTENT)
}

/// The page's own files, from its build; hashed names, cached for long.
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
    let Ok(file) = tokio::fs::File::open(file).await else {
        return not_found();
    };
    let Ok(meta) = file.metadata().await else {
        return not_found();
    };
    if !meta.is_file() {
        return not_found();
    }
    let length = meta.len().to_string();
    (
        [
            (header::CONTENT_TYPE, media_type),
            (header::CONTENT_LENGTH, length.as_str()),
            (header::CACHE_CONTROL, "public, max-age=31536000, immutable"),
        ],
        Body::from_stream(tokio_util::io::ReaderStream::with_capacity(file, 8192)),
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

    #[tokio::test]
    async fn large_legacy_pages_wait_until_the_previous_response_is_released() {
        let (dir, service) = service(Auth::InsecureDev);
        let owner = Identity::new("reader@example.org", None).author();
        service
            .store
            .create_share("ab", &owner, "title", &[], None, 1)
            .unwrap();
        rusqlite::Connection::open(data_paths(dir.path()).0)
            .unwrap()
            .execute("UPDATE shares SET comment_bytes=5000000", [])
            .unwrap();
        let read = || {
            snapshot(
                State(service.clone()),
                headers(&[("authorization", "Bearer dev:reader@example.org")]),
                UrlPath("ab".to_owned()),
            )
        };
        let held = read().await.unwrap();
        service
            .store
            .create_share(
                "cd",
                &Identity::new("other@example.org", None).author(),
                "t",
                &[],
                None,
                1,
            )
            .unwrap();
        rusqlite::Connection::open(data_paths(dir.path()).0)
            .unwrap()
            .execute("UPDATE shares SET comment_bytes=5000000 WHERE id='cd'", [])
            .unwrap();
        let other = snapshot(
            State(service.clone()),
            headers(&[("authorization", "Bearer dev:other@example.org")]),
            UrlPath("cd".into()),
        );
        assert!(
            tokio::time::timeout(Duration::from_secs(1), other)
                .await
                .unwrap()
                .is_ok()
        );
        assert!(
            tokio::time::timeout(Duration::from_millis(50), read())
                .await
                .is_err()
        );
        drop(held);
        assert!(read().await.is_ok());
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

    fn service(auth: Auth) -> (tempfile::TempDir, Arc<Service>) {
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
    async fn assets_stream_in_small_chunks_with_their_length_and_cache_policy() {
        use futures_util::StreamExt;
        let (dir, mut service) = service(Auth::InsecureDev);
        Arc::get_mut(&mut service).unwrap().config.web_dir = Some(dir.path().into());
        let assets = dir.path().join("assets");
        std::fs::create_dir(&assets).unwrap();
        let data = vec![42; 32_769];
        std::fs::write(assets.join("page.js"), &data).unwrap();
        let response = asset(State(service), UrlPath("page.js".into())).await;
        assert_eq!(response.status(), 200);
        assert_eq!(response.headers()[header::CONTENT_LENGTH], "32769");
        assert_eq!(
            response.headers()[header::CONTENT_TYPE],
            "text/javascript; charset=utf-8"
        );
        assert_eq!(
            response.headers()[header::CACHE_CONTROL],
            "public, max-age=31536000, immutable"
        );
        let mut chunks = response.into_body().into_data_stream();
        let mut received = Vec::new();
        while let Some(chunk) = chunks.next().await {
            let chunk = chunk.unwrap();
            assert!(chunk.len() <= 8192);
            received.extend_from_slice(&chunk);
        }
        assert_eq!(received, data);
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
        assert!(upload.is_ok());
        assert_eq!(s.outside_mb.available_permits(), OUTSIDE_MB - 64);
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
