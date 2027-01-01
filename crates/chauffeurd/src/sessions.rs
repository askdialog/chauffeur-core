//! Logins a workspace's work needs, declared by its repos and the user: their checks and logins
//! (docs/adr/declared-sessions.md). Chauffeur runs the declared commands and reads only a check's
//! exit status and `expires_at=` line, and what a login prints: it never reads a credential.

use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use chauffeur_protocol::client::{
    LoginSessionEnsureParams, LoginSessionInfo, LoginSessionLogin, LoginSessionState,
};
use chauffeur_protocol::events::{ChatEvent, WorkspaceEvent};
use chauffeur_protocol::model::{ChatInfo, ChatKind, ChatStatus};
use chauffeur_protocol::routines::RunLogin;
use tokio::io::AsyncBufReadExt;
use tokio_util::sync::CancellationToken;

use crate::error::{Error, Result};
use crate::git::Git;
use crate::procs::Lasting;
use crate::settings::{RepoSettings, SessionDecl, SessionSpec, merge_sessions};
use crate::store::{WorkspaceRow, WorktreeRow};
use crate::{Daemon, chat_shell};
use chauffeur_protocol::model::WorktreeOrigin;

/// How long a check may run.
const CHECK_TIMEOUT: Duration = Duration::from_secs(30);
/// A check this recent is not run again by `session.list`.
const CHECK_FRESH: Duration = Duration::from_secs(60);
/// A login still running past this is stopped: it waits for a keyboard it will never get.
pub const LOGIN_TIMEOUT: Duration = Duration::from_secs(600);
/// How long `session.login` keeps reading once the link appeared, for a device code printed after.
const AFTER_LINK: Duration = Duration::from_secs(2);
/// What a login printed, at most, shown with its link.
const LOGIN_OUTPUT_LINES: usize = 20;
/// How long a request to log in waits for the user.
const REQUEST_TIMEOUT: Duration = Duration::from_secs(15 * 60);
/// How long another login waits for the one it stops.
const LOGIN_STOPS: Duration = Duration::from_secs(5);

type Key = (String, String);

#[derive(Default)]
pub struct Sessions {
    checked: Mutex<HashMap<Key, Checked>>,
    logging_in: Mutex<HashMap<Key, Arc<Running>>>,
    /// The open request of each session that does not hold.
    requests: Mutex<HashMap<Key, Arc<Request>>>,
    /// Woken at each check, for the requests waiting on one.
    checked_again: tokio::sync::Notify,
    /// Whether a session holds again since that was last asked (`renewed`), and who waits for it.
    renewed: std::sync::atomic::AtomicBool,
    renewal: tokio::sync::Notify,
}

/// A login under way: stopped to make place for another one, and what waits for its end.
#[derive(Default)]
struct Running {
    stop: CancellationToken,
    ended: CancellationToken,
}

/// A request asking the user to log in to a session: open until the session holds, the user
/// declines, or nobody answers within `REQUEST_TIMEOUT`.
struct Request {
    id: String,
    auto_started: std::sync::atomic::AtomicBool,
    declined: tokio::sync::Notify,
    outcome: tokio::sync::watch::Sender<Option<Outcome>>,
}

#[derive(Clone, Copy, PartialEq, Debug)]
enum Outcome {
    Holds,
    Declined,
    Unanswered,
}

#[derive(Clone)]
struct Checked {
    at: Instant,
    stamp: String,
    holds: bool,
    expires_at: Option<String>,
}

/// A session of a workspace, with where its commands run.
#[derive(Clone)]
struct Declared {
    name: String,
    spec: SessionSpec,
    repo: Option<String>,
    cwd: PathBuf,
    env: BTreeMap<String, String>,
}

impl Sessions {
    pub async fn list(&self, d: &Arc<Daemon>, workspace: &str) -> Result<Vec<LoginSessionInfo>> {
        let (row, declared) = declared(d, workspace).await?;
        let checks = declared.iter().map(|session| async {
            let fresh = self
                .checked(&row.id, &session.name)
                .is_some_and(|checked| checked.at.elapsed() < CHECK_FRESH);
            if !fresh {
                self.run_check(d, &row, session).await;
            }
            self.info(&row.id, session)
        });
        Ok(futures_util::future::join_all(checks).await)
    }

    pub async fn check(
        &self,
        d: &Arc<Daemon>,
        workspace: &str,
        name: &str,
    ) -> Result<LoginSessionInfo> {
        let (row, declared) = declared(d, workspace).await?;
        let session = find(&row, declared, name)?;
        self.run_check(d, &row, &session).await;
        Ok(self.info(&row.id, &session))
    }

    /// Starts the login and answers once it printed a link, or ended. It keeps running up to
    /// `LOGIN_TIMEOUT`, then the session is checked again. The user who asks again may have closed
    /// its page: the one under way makes place for another. Chauffeur, which starts one by itself
    /// for a request, leaves it alone.
    pub async fn login(
        self: &Arc<Self>,
        d: &Arc<Daemon>,
        workspace: &str,
        name: &str,
        remote: bool,
        automatic_request: Option<&str>,
    ) -> Result<LoginSessionLogin> {
        let (row, declared) = declared(d, workspace).await?;
        let session = find(&row, declared, name)?;
        let command = match (remote, &session.spec.login_remote) {
            (false, _) => session.spec.login.clone(),
            (true, Some(command)) => command.clone(),
            (true, None) => {
                return Err(Error::BadRequest(format!(
                    "{} logs in from the Mac only: it declares no login_remote",
                    session.spec.label
                )));
            }
        };
        let key = (row.id.clone(), session.name.clone());
        let none_started = || LoginSessionLogin {
            session: self.info(&row.id, &session),
            url: None,
            output: String::new(),
        };
        if let Some(id) = automatic_request {
            let requests = self.requests.lock().unwrap();
            let pending = requests.get(&key).filter(|request| request.id == id);
            if remote
                || !session.spec.browser_consent
                || !pending.is_some_and(|request| {
                    !request
                        .auto_started
                        .swap(true, std::sync::atomic::Ordering::Relaxed)
                })
            {
                return Ok(none_started());
            }
        }
        let own = Arc::new(Running::default());
        let before = {
            let mut running = self.logging_in.lock().unwrap();
            if automatic_request.is_some() && running.contains_key(&key) {
                drop(running);
                return Ok(none_started());
            }
            running
                .insert(key.clone(), own.clone())
                .inspect(|before| before.stop.cancel())
        };
        if let Some(before) = before {
            // It may hold the port its page answers to.
            let _ = tokio::time::timeout(LOGIN_STOPS, before.ended.cancelled()).await;
        }
        if own.stop.is_cancelled() {
            self.ended(&key, &own);
            return Ok(none_started());
        }
        let started = match Login::start(&command, &session.cwd, &session.env) {
            Ok(started) => started,
            Err(error) => {
                self.ended(&key, &own);
                return Err(Error::Internal(error.context("starting the login")));
            }
        };
        self.publish(d, &row.id, &session);
        let (mut printed, finished) = started.first_words(own.stop.clone()).await;
        if own.stop.is_cancelled() {
            // Another one took its place: nobody is to open its page.
            printed = Printed::default();
        }
        let info = self.info(&row.id, &session);
        let sessions = self.clone();
        let daemon = d.clone();
        tokio::spawn(async move {
            finished.await;
            // Another one took its place otherwise, whose end tells.
            if sessions.ended(&key, &own) {
                sessions.run_check(&daemon, &row, &session).await;
            }
        });
        Ok(LoginSessionLogin {
            session: info,
            url: printed.url,
            output: printed.lines.join("\n"),
        })
    }

    async fn run_check(&self, d: &Arc<Daemon>, row: &WorkspaceRow, session: &Declared) {
        let outcome = match chat_shell::spawn(&session.spec.check, &session.cwd, &session.env) {
            Ok(running) => running.wait(CHECK_TIMEOUT).await,
            Err(error) => Err(error),
        };
        let checked = match outcome {
            Ok(outcome) => Checked {
                at: Instant::now(),
                stamp: crate::store::now(),
                holds: outcome.exit_code == Some(0) && !outcome.timed_out,
                expires_at: expires_at(&outcome.output),
            },
            Err(error) => {
                tracing::warn!(%error, session = session.name, "could not run a session's check");
                Checked {
                    at: Instant::now(),
                    stamp: crate::store::now(),
                    holds: false,
                    expires_at: None,
                }
            }
        };
        let holds = checked.holds;
        let key = (row.id.clone(), session.name.clone());
        let before = self.checked.lock().unwrap().insert(key, checked);
        if holds && before.is_some_and(|before| !before.holds) {
            self.renewed
                .store(true, std::sync::atomic::Ordering::Relaxed);
            self.renewal.notify_one();
        }
        self.publish(d, &row.id, session);
        self.checked_again.notify_waiters();
    }

    /// Whether the user logged in to a session since this was last asked.
    pub(crate) fn renewed(&self) -> bool {
        self.renewed
            .swap(false, std::sync::atomic::Ordering::Relaxed)
    }

    /// Waits for the user to log in to a session.
    pub(crate) async fn until_renewed(&self) {
        self.renewal.notified().await;
    }

    fn holds(&self, workspace_id: &str, name: &str) -> bool {
        self.checked(workspace_id, name)
            .is_some_and(|checked| checked.holds)
    }

    /// Answers once the session holds, asking the user to log in when it does not. A run nobody
    /// follows does not wait for them: it goes without, and the user is asked apart.
    pub async fn ensure(
        self: &Arc<Self>,
        d: &Arc<Daemon>,
        params: LoginSessionEnsureParams,
    ) -> Result<LoginSessionInfo> {
        let (row, declared) = declared(d, &params.workspace).await?;
        let session = find(&row, declared, &params.name)?;
        self.run_check(d, &row, &session).await;
        if self.holds(&row.id, &session.name) {
            return Ok(self.info(&row.id, &session));
        }
        if let Some(chat) = params.chat.as_deref()
            && let Some(run) = crate::routines::left_alone(d, chat)?
        {
            let label = session.spec.label.clone();
            let login = RunLogin {
                name: session.name.clone(),
                label: label.clone(),
            };
            crate::routines::finds_no_login(d, &run, login)?;
            return Err(Error::Conflict(format!(
                "the user is not logged in to {label}, and a run does not wait for them: leave out what needs it, without working around it, and say so in `finish_run`. Chauffeur has asked them to log in, and has the run go on with it once they have"
            )));
        }
        let mut outcome = self.request(d, &row, &session, params.chat.as_deref())?;
        let outcome = loop {
            if let Some(outcome) = *outcome.borrow_and_update() {
                break outcome;
            }
            if outcome.changed().await.is_err() {
                break Outcome::Unanswered;
            }
        };
        let label = &session.spec.label;
        match outcome {
            Outcome::Holds => Ok(self.info(&row.id, &session)),
            Outcome::Declined => Err(Error::Conflict(format!(
                "the user declined to log in to {label}: stop what needed it, without working around it"
            ))),
            Outcome::Unanswered => Err(Error::Conflict(format!(
                "nobody logged in to {label} within 15 minutes: stop what needed it, and say so"
            ))),
        }
    }

    /// The session's open request, or a new one asked in `chat`.
    fn request(
        self: &Arc<Self>,
        d: &Arc<Daemon>,
        row: &WorkspaceRow,
        session: &Declared,
        chat: Option<&str>,
    ) -> Result<tokio::sync::watch::Receiver<Option<Outcome>>> {
        let key = (row.id.clone(), session.name.clone());
        let mut requests = self.requests.lock().unwrap();
        if let Some(open) = requests.get(&key) {
            return Ok(open.outcome.subscribe());
        }
        let chat = asked_in(d, row, chat)?;
        let (outcome, receiver) = tokio::sync::watch::channel(None);
        let request = Arc::new(Request {
            id: format!("session-{}", uuid::Uuid::new_v4()),
            auto_started: Default::default(),
            declined: tokio::sync::Notify::new(),
            outcome,
        });
        requests.insert(key.clone(), request.clone());
        drop(requests);
        d.chats.on_event(
            &chat.id,
            ChatEvent::SessionRequest {
                request_id: request.id.clone(),
                session: session.name.clone(),
                label: session.spec.label.clone(),
                browser_consent: session.spec.browser_consent.then_some(true),
                remote_login: session.spec.login_remote.is_some(),
            },
        );
        let (sessions, d, row, session) = (self.clone(), d.clone(), row.clone(), session.clone());
        tokio::spawn(async move {
            let outcome = sessions.wait_for(&d, &row, &session, &request).await;
            sessions.requests.lock().unwrap().remove(&key);
            let resolved = match outcome {
                Outcome::Holds => "answered",
                Outcome::Declined => "denied",
                Outcome::Unanswered => "cancelled",
            };
            d.chats.on_event(
                &chat.id,
                ChatEvent::RequestResolved {
                    request_id: request.id.clone(),
                    outcome: resolved.into(),
                    rules: None,
                    run_command: None,
                    answers: None,
                },
            );
            request.outcome.send_replace(Some(outcome));
        });
        Ok(receiver)
    }

    /// Waits for the session to hold, checking it again each minute: the user may log in from
    /// a terminal of their own.
    async fn wait_for(
        &self,
        d: &Arc<Daemon>,
        row: &WorkspaceRow,
        session: &Declared,
        request: &Request,
    ) -> Outcome {
        let deadline = tokio::time::Instant::now() + REQUEST_TIMEOUT;
        loop {
            let checked = self.checked_again.notified();
            if self.holds(&row.id, &session.name) {
                return Outcome::Holds;
            }
            tokio::select! {
                _ = checked => {}
                _ = request.declined.notified() => return Outcome::Declined,
                _ = tokio::time::sleep(CHECK_FRESH) => self.run_check(d, row, session).await,
                _ = tokio::time::sleep_until(deadline) => return Outcome::Unanswered,
            }
        }
    }

    /// Whether a chat's request is a session request, which the daemon answers itself.
    pub fn is_request(&self, request_id: &str) -> bool {
        self.requests
            .lock()
            .unwrap()
            .values()
            .any(|request| request.id == request_id)
    }

    /// The user declined a session request; false when it is not open.
    pub fn decline(&self, request_id: &str) -> bool {
        let requests = self.requests.lock().unwrap();
        let Some(request) = requests.values().find(|request| request.id == request_id) else {
            return false;
        };
        request.declined.notify_one();
        true
    }

    /// A login ended, whatever stopped it; false when another one took its place.
    fn ended(&self, key: &Key, own: &Arc<Running>) -> bool {
        own.ended.cancel();
        let mut running = self.logging_in.lock().unwrap();
        let last = running.get(key).is_some_and(|it| Arc::ptr_eq(it, own));
        if last {
            running.remove(key);
        }
        last
    }

    fn checked(&self, workspace_id: &str, name: &str) -> Option<Checked> {
        self.checked
            .lock()
            .unwrap()
            .get(&(workspace_id.to_string(), name.to_string()))
            .cloned()
    }

    fn info(&self, workspace_id: &str, session: &Declared) -> LoginSessionInfo {
        let checked = self.checked(workspace_id, &session.name);
        let logging_in = self
            .logging_in
            .lock()
            .unwrap()
            .contains_key(&(workspace_id.to_string(), session.name.clone()));
        LoginSessionInfo {
            name: session.name.clone(),
            label: session.spec.label.clone(),
            repo: session.repo.clone(),
            state: match &checked {
                None => LoginSessionState::Unchecked,
                Some(checked) if checked.holds => LoginSessionState::Holds,
                Some(_) => LoginSessionState::Expired,
            },
            expires_at: checked
                .as_ref()
                .filter(|checked| checked.holds)
                .and_then(|checked| checked.expires_at.clone()),
            checked_at: checked.map(|checked| checked.stamp),
            logging_in,
            remote_login: session.spec.login_remote.is_some(),
        }
    }

    fn publish(&self, d: &Daemon, workspace_id: &str, session: &Declared) {
        d.events.workspace(
            workspace_id,
            WorkspaceEvent::SessionChanged {
                session: self.info(workspace_id, session),
            },
        );
    }
}

/// The workspace's sessions: each repo's, under the user's `[repos.<name>.sessions]`, then the
/// user's own `[sessions]` over all. A name two repos declare is one session, the first repo's.
///
/// An exploration's agent writes its checkouts, and a session's commands run outside its sandbox:
/// there a repo declares what its commit says, and its commands run from the clone, the user's own
/// from their home.
async fn declared(d: &Arc<Daemon>, workspace: &str) -> Result<(WorkspaceRow, Vec<Declared>)> {
    let row = d.workspaces.row(workspace)?;
    let settings = d.settings.get();
    let mut merged: BTreeMap<String, (SessionDecl, Option<String>, PathBuf, BTreeMap<_, _>)> =
        BTreeMap::new();
    let mut repos = d.store.worktrees_of(&row.id)?;
    repos.retain(|w| !w.removed && w.origin == WorktreeOrigin::Workspace);
    if row.explore {
        for repo in &mut repos {
            repo.path.clone_from(&repo.clone_path);
        }
    }
    let paths = d.workspaces.repo_paths(&repos);
    for repo in &repos {
        let clone = Path::new(&repo.clone_path);
        let mut sessions = if row.explore {
            committed(d, repo).await?
        } else {
            let read = d
                .workspaces
                .repo_settings(&repo.repo, clone, Path::new(&repo.path));
            read?.sessions
        };
        if let Some(user) = settings.repos.get(&repo.repo) {
            merge_sessions(&mut sessions, &user.sessions);
        }
        for (name, decl) in sessions {
            if merged.contains_key(&name) {
                continue;
            }
            let mut env = env_of(d, d.workspaces.script_env(&row, repo)?);
            env.extend(paths.clone());
            let cwd = PathBuf::from(&repo.path);
            merged.insert(name, (decl, Some(repo.repo.clone()), cwd, env));
        }
    }
    for (name, decl) in &settings.sessions {
        match merged.get_mut(name) {
            Some(entry) => entry.0.merge(decl),
            None => {
                let mut env = env_of(d, d.workspaces.agent_env(&row, false)?);
                env.extend(paths.clone());
                let home = env.get("HOME").map_or("/", String::as_str);
                let cwd = PathBuf::from(if row.explore { home } else { &row.path });
                merged.insert(name.clone(), (decl.clone(), None, cwd, env));
            }
        }
    }
    let declared = merged
        .into_iter()
        .filter_map(|(name, (decl, repo, cwd, env))| {
            Some(Declared {
                name,
                spec: decl.spec()?,
                repo,
                cwd,
                env,
            })
        })
        .collect();
    Ok((row, declared))
}

/// The sessions a repo declares at the commit an exploration was made on.
async fn committed(d: &Daemon, repo: &WorktreeRow) -> Result<BTreeMap<String, SessionDecl>> {
    let git = Git::new(d.shell_env.clone());
    let clone = Path::new(&repo.clone_path);
    let settings = match &repo.base_commit {
        Some(commit) => {
            let file = ".chauffeur/settings.toml";
            git.committed(clone, commit, file).await?
        }
        None => None,
    };
    Ok(RepoSettings::sessions_at_commit(
        clone,
        settings.as_deref(),
    )?)
}

/// The commands start from the login shell's environment, as scripts do.
fn env_of(d: &Daemon, own: BTreeMap<String, String>) -> BTreeMap<String, String> {
    let mut env = d.shell_env.vars();
    env.extend(own);
    env
}

/// The chat a request is asked in: the caller's, or the workspace's chat that waits on nothing
/// and was active last.
fn asked_in(d: &Daemon, row: &WorkspaceRow, chat: Option<&str>) -> Result<ChatInfo> {
    if let Some(key) = chat {
        let chat = d.chats.resolve(key)?;
        if chat.workspace_id != row.id {
            return Err(Error::BadRequest(format!(
                "chat {key} is not a chat of {}",
                row.slug
            )));
        }
        return Ok(chat);
    }
    d.store
        .chats_of(&row.id)?
        .into_iter()
        .filter(|chat| {
            !chat.closed && chat.kind == ChatKind::Chat && chat.status != ChatStatus::NeedsInput
        })
        .max_by(|a, b| {
            let at = |chat: &ChatInfo| {
                chat.last_activity_at
                    .clone()
                    .unwrap_or(chat.created_at.clone())
            };
            at(a).cmp(&at(b))
        })
        .ok_or_else(|| {
            Error::Conflict(format!(
                "{} has no chat to ask the user in: log in with chauffeur session login",
                row.slug
            ))
        })
}

fn find(row: &WorkspaceRow, declared: Vec<Declared>, name: &str) -> Result<Declared> {
    declared
        .into_iter()
        .find(|session| session.name == name)
        .ok_or_else(|| Error::not_found(format!("session {name} in {}", row.slug)))
}

/// A check's last `expires_at=<RFC 3339>` line, when it is a valid time.
fn expires_at(output: &str) -> Option<String> {
    let value = output
        .lines()
        .rev()
        .find_map(|line| line.trim().strip_prefix("expires_at="))?;
    chrono::DateTime::parse_from_rfc3339(value.trim())
        .ok()
        .map(|time| time.to_rfc3339())
}

/// The first `https://` link of a line.
fn link(line: &str) -> Option<String> {
    let start = line.find("https://")?;
    let link: String = line[start..]
        .chars()
        .take_while(|c| !c.is_whitespace() && !matches!(c, '"' | '\'' | '<' | '>'))
        .collect();
    Some(link.trim_end_matches(['.', ',', ';', ')', ']']).to_string())
}

#[derive(Default)]
struct Printed {
    url: Option<String>,
    lines: Vec<String>,
}

/// A running login: its lines as they come, and its end.
struct Login {
    lines: tokio::sync::mpsc::UnboundedReceiver<String>,
    child: tokio::process::Child,
}

impl Login {
    fn start(command: &str, cwd: &Path, env: &BTreeMap<String, String>) -> anyhow::Result<Login> {
        let (reader, writer) = std::io::pipe()?;
        let child = tokio::process::Command::new(crate::shellenv::script_shell())
            .arg("-c")
            .arg(command)
            .current_dir(cwd)
            .env_clear()
            .envs(env)
            .stdin(Stdio::null())
            .stdout(writer.try_clone()?)
            .stderr(writer)
            .process_group(0)
            .kill_on_drop(true)
            .lasting()
            .spawn()?;
        let (send, lines) = tokio::sync::mpsc::unbounded_channel();
        let pipe = tokio::net::unix::pipe::Receiver::from_owned_fd(reader.into())?;
        tokio::spawn(async move {
            let mut reader = tokio::io::BufReader::new(pipe).lines();
            while let Ok(Some(line)) = reader.next_line().await {
                if send.send(line).is_err() {
                    break;
                }
            }
        });
        Ok(Login { lines, child })
    }

    /// What it printed until its link and a moment after, or until it ended; then a future that
    /// ends with it, stopping it at `stop` or past `LOGIN_TIMEOUT`. Its output is never logged: a
    /// device code is a secret until used.
    async fn first_words(
        mut self,
        stop: CancellationToken,
    ) -> (Printed, impl Future<Output = ()> + Send + 'static) {
        let deadline = tokio::time::Instant::now() + LOGIN_TIMEOUT;
        let mut printed = Printed::default();
        let mut until = deadline;
        loop {
            let line = tokio::select! {
                line = self.lines.recv() => line,
                _ = tokio::time::sleep_until(until) => break,
                _ = stop.cancelled() => break,
            };
            let Some(line) = line else { break };
            if printed.url.is_none()
                && let Some(url) = link(&line)
            {
                printed.url = Some(url);
                until = (tokio::time::Instant::now() + AFTER_LINK).min(deadline);
            }
            if printed.lines.len() < LOGIN_OUTPUT_LINES {
                printed.lines.push(line);
            }
        }
        let mut child = self.child;
        let finished = async move {
            let pgid = child.id().map(|pid| pid as i32);
            let ended = tokio::select! {
                _ = child.wait() => true,
                _ = tokio::time::sleep_until(deadline) => false,
                _ = stop.cancelled() => false,
            };
            if let Some(pgid) = pgid {
                // SAFETY: killpg only sends a signal, to the login's own group.
                unsafe {
                    libc::killpg(pgid, libc::SIGKILL);
                }
            }
            if !ended {
                let _ = tokio::time::timeout(Duration::from_secs(2), child.wait()).await;
            }
        };
        (printed, finished)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_check_says_when_the_session_ends_on_its_last_line() {
        assert_eq!(
            expires_at("ok\nexpires_at=2026-11-18T20:00:00Z\n"),
            Some("2026-11-18T20:00:00+00:00".into())
        );
        assert_eq!(expires_at("expires_at=tomorrow"), None);
        assert_eq!(expires_at("nothing"), None);
    }

    #[test]
    fn a_login_link_is_taken_without_its_punctuation() {
        assert_eq!(
            link("Open https://device.sso.example/?user_code=ABCD-EFGH."),
            Some("https://device.sso.example/?user_code=ABCD-EFGH".into())
        );
        assert_eq!(
            link("Authorize: \"https://app.example/cli\""),
            Some("https://app.example/cli".into())
        );
        assert_eq!(link("http://insecure.example"), None);
    }

    #[tokio::test]
    async fn a_login_answers_with_its_link_and_what_follows_it() {
        let dir = tempfile::tempdir().unwrap();
        let login = Login::start(
            "echo 'Open https://sso.example/device'; echo 'Code: WXYZ'; sleep 5",
            dir.path(),
            &std::env::vars().collect(),
        )
        .unwrap();
        let started = Instant::now();
        let (printed, finished) = login.first_words(CancellationToken::new()).await;
        assert_eq!(printed.url.as_deref(), Some("https://sso.example/device"));
        assert_eq!(
            printed.lines,
            ["Open https://sso.example/device", "Code: WXYZ"]
        );
        assert!(started.elapsed() < Duration::from_secs(4));
        drop(finished);
    }
}
