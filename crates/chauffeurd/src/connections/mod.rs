//! Connections belong to this daemon. Only a short-lived local bearer goes to the sidecar.
mod always;
mod gateway;
mod oauth;
mod vault;

pub(crate) use always::is_kept;

use crate::{Daemon, Error, Result, paths::Paths, secrets::Secrets, store::Store};
use chauffeur_protocol::{
    client::{ClientCall, ConnectionLevel, ConnectionLogin, ConnectionStatus as Status, Tool},
    events::RegistryEvent,
    model::AgentKind,
    sidecar::{SessionConnection, SessionStartParams},
};
use reqwest::Client;
use std::{
    collections::HashMap,
    sync::{Arc, Mutex, Weak},
    time::{Duration, Instant},
};
use tokio::sync::{Mutex as AsyncMutex, OnceCell};
use tokio_util::sync::CancellationToken;

const CATALOG: &[(&str, &str, &str, &str)] = &[
    (
        "linear",
        "Linear",
        "Issues and projects",
        "https://mcp.linear.app/mcp",
    ),
    (
        "sentry",
        "Sentry",
        "Errors and performance",
        "https://mcp.sentry.dev/mcp",
    ),
];

/// How long a service may keep an agent waiting for anything but a tool's own work: one that took
/// the connection and then says nothing would hold up the agent's whole session.
const PATIENCE: Duration = Duration::from_secs(30);

pub(crate) struct Hub {
    #[cfg(test)]
    renewals: std::sync::atomic::AtomicUsize,
    patience: Duration,
    daemon: Weak<Daemon>,
    client: Client,
    services: Vec<Service>,
    secrets: Arc<Secrets>,
    host: OnceCell<String>,
    sessions: Mutex<HashMap<String, Session>>,
    shutdown: CancellationToken,
}

struct Service {
    id: String,
    url: String,
    state: Mutex<State>,
    // Serialize refresh, keyring writes and account changes for this service alone.
    credentials: AsyncMutex<Option<Credentials>>,
}

struct Credentials {
    unsaved: bool,
    grant: oauth::Grant,
    access: Option<oauth::Access>,
}

struct State {
    last_probe: Option<Instant>,
    last_event: Option<Instant>,
    tool: Tool,
    pending: Option<Pending>,
}

struct Pending {
    cancel: CancellationToken,
    previous: Tool,
    id: uuid::Uuid,
}

struct Session {
    bearer: String,
    workspace: String,
    read_only: bool,
    grants: HashMap<String, Arc<gateway::Permission>>,
}

fn unavailable(what: &str) -> Error {
    Error::Unavailable(format!(
        "Could not {what} the connection. Unlock your keyring and try again."
    ))
}

fn review_key(chat: &str) -> String {
    format!("review-chat.{chat}")
}

impl Service {
    fn new((id, name, about, url): (&str, &str, &str, &str)) -> Self {
        Self {
            id: id.into(),
            url: url.into(),
            credentials: AsyncMutex::new(None),
            state: Mutex::new(State {
                pending: None,
                last_probe: None,
                last_event: None,
                tool: Tool {
                    id: id.into(),
                    name: name.into(),
                    about: about.into(),
                    status: Status::Off,
                    level: ConnectionLevel::default(),
                    account: None,
                    error: None,
                    last_used: None,
                },
            }),
        }
    }

    fn key(&self) -> String {
        format!("chauffeur.connection.{}", self.id)
    }

    /// Where SQLite keeps what agents may do with it, which outlives the sign-in: connected again,
    /// a tool comes back as the user left it.
    fn level_key(&self) -> String {
        format!("{}.level", self.key())
    }

    fn tool(&self) -> Tool {
        self.state.lock().unwrap().tool.clone()
    }

    // Keep an existing session usable at its old level until the browser returns.
    fn active(&self) -> Tool {
        let state = self.state.lock().unwrap();
        state
            .pending
            .as_ref()
            .map_or(&state.tool, |pending| &pending.previous)
            .clone()
    }

    fn cancel(&self) {
        let mut state = self.state.lock().unwrap();
        if let Some(pending) = state.pending.take() {
            pending.cancel.cancel();
            state.tool = pending.previous;
        }
    }

    fn fail(&self, id: uuid::Uuid) {
        let mut state = self.state.lock().unwrap();
        if state.pending.as_ref().is_some_and(|p| p.id == id) {
            let previous = state.pending.take().expect("matching login").previous;
            state.tool = previous;
            if state.tool.status != Status::On {
                state.tool.status = Status::Failed
            }
            state.tool.error = Some(format!(
                "Could not connect {}. Try signing in again.",
                state.tool.name
            ));
        }
    }
}

impl Hub {
    pub fn new(
        daemon: Weak<Daemon>,
        paths: &Paths,
        preview: bool,
        shutdown: CancellationToken,
        client: Client,
    ) -> Arc<Self> {
        let services = if preview && !paths.home.join("worker").exists() {
            CATALOG.iter().copied().map(Service::new).collect()
        } else {
            Vec::new()
        };
        Arc::new(Self {
            #[cfg(test)]
            renewals: Default::default(),
            patience: PATIENCE,
            daemon,
            client,
            services,
            secrets: Arc::new(Secrets::for_paths(paths)),
            host: OnceCell::new(),
            sessions: Mutex::default(),
            shutdown,
        })
    }

    async fn restore(&self) -> Result<()> {
        for service in &self.services {
            if service.active().status == Status::On {
                continue;
            }
            let mut credentials = service.credentials.lock().await;
            if credentials.is_some() {
                continue;
            }
            let retry = {
                let mut state = service.state.lock().unwrap();
                if state.pending.is_some()
                    || state
                        .last_probe
                        .is_some_and(|t| t.elapsed() < Duration::from_secs(60))
                {
                    continue;
                }
                state.last_probe.replace(Instant::now()).is_some()
            };
            if let Some(d) = self.daemon.upgrade() {
                let level = d.store.kv_get(&service.level_key())?;
                if let Some(level) = level.and_then(|level| serde_json::from_str(&level).ok()) {
                    service.state.lock().unwrap().tool.level = level;
                }
                if d.store.kv_get(&service.key())?.is_some() {
                    service.state.lock().unwrap().tool.status = Status::Expired;
                    continue;
                }
            }
            let key = service.key();
            let secrets = self.secrets.clone();
            let loaded = tokio::task::spawn_blocking(move || vault::load(&secrets, &key))
                .await
                .map_err(|_| unavailable("read"))?;
            match loaded {
                Ok(Some(grant)) => {
                    let level = grant.level;
                    *credentials = Some(Credentials {
                        grant,
                        access: None,
                        unsaved: false,
                    });
                    let mut state = service.state.lock().unwrap();
                    state.tool.level = level;
                    state.tool.status = Status::On;
                    drop(state);
                    self.publish(retry);
                }
                Ok(None) => {}
                Err(_) => service.state.lock().unwrap().tool.status = Status::Expired,
            }
        }
        Ok(())
    }

    // Only a marker goes into SQLite. A restart must never reuse the previous
    // refresh token after rotation if the keyring could not take the new one.
    fn mark_expired(&self, service: &Service) -> Result<()> {
        if let Some(d) = self.daemon.upgrade() {
            d.store.kv_set(&service.key(), "expired")?
        }
        Ok(())
    }

    async fn save(&self, service: &Service, grant: Option<oauth::Grant>) -> Result<()> {
        let secrets = self.secrets.clone();
        let key = service.key();
        let level = grant.as_ref().map(|grant| grant.level);
        let what = if grant.is_some() { "save" } else { "erase" };
        tokio::task::spawn_blocking(move || match grant {
            Some(g) => vault::save(&secrets, &key, &g),
            None => vault::clear(&secrets, &key),
        })
        .await
        .map_err(|_| unavailable(what))?
        .map_err(|_| unavailable(what))?;
        if let Some(d) = self.daemon.upgrade() {
            d.store.kv_delete(&service.key())?;
            if let Some(level) = level {
                let level = serde_json::to_string(&level).expect("a level serializes");
                d.store.kv_set(&service.level_key(), &level)?;
            }
        }
        Ok(())
    }

    fn service(&self, id: &str) -> Result<&Service> {
        self.services
            .iter()
            .find(|s| s.id == id)
            .ok_or_else(|| Error::not_found("connection"))
    }

    fn tools(&self) -> Vec<Tool> {
        self.services.iter().map(Service::tool).collect()
    }

    fn publish(&self, renew: bool) {
        if let Some(d) = self.daemon.upgrade() {
            d.events.registry(RegistryEvent::Connections {
                tools: self.tools(),
            });
            if renew {
                #[cfg(test)]
                self.renewals
                    .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                tokio::spawn(async move {
                    for agent in [AgentKind::Claude, AgentKind::Codex, AgentKind::Vibe] {
                        d.chats.renew_sessions(agent).await;
                    }
                });
            }
        }
    }

    pub async fn handle(self: &Arc<Self>, call: ClientCall) -> Result<ConnectionLogin> {
        let mut url = None;
        if !self.services.is_empty() {
            self.restore().await?;
            match call {
                ClientCall::ConnectionsList(_) => {}
                ClientCall::ConnectionsConnect(p) => {
                    url = Some(self.connect(&p.id, p.level).await?)
                }
                ClientCall::ConnectionsCancel(p) => {
                    let service = self.service(&p.id)?;
                    let _lock = service.credentials.lock().await;
                    service.cancel();
                    self.publish(false);
                }
                ClientCall::ConnectionsDisconnect(p) => {
                    self.disconnect(self.service(&p.id)?).await?
                }
                ClientCall::ConnectionsSetLevel(p) => {
                    let service = self.service(&p.id)?;
                    let mut credentials = service.credentials.lock().await;
                    service.cancel();
                    let current = credentials
                        .as_mut()
                        .ok_or_else(|| Error::Conflict("Connect this tool first.".into()))?;
                    if current.grant.level != p.level {
                        if p.level == ConnectionLevel::Write {
                            drop(credentials);
                            url = Some(self.connect(&p.id, p.level).await?);
                        } else {
                            let mut grant = current.grant.clone();
                            grant.level = p.level;
                            self.save(service, Some(grant.clone())).await?;
                            current.grant = grant;
                            current.unsaved = false;
                            service.state.lock().unwrap().tool.level = p.level;
                            self.publish(true);
                        }
                    } else {
                        self.publish(false)
                    }
                }
                _ => unreachable!("connection calls only"),
            }
        }
        Ok(ConnectionLogin {
            tools: self.tools(),
            url,
        })
    }

    async fn connect(self: &Arc<Self>, key: &str, level: ConnectionLevel) -> Result<String> {
        let service = self.service(key)?;
        let cancel = self.shutdown.child_token();
        let id = uuid::Uuid::new_v4();
        {
            let _lock = service.credentials.lock().await;
            service.cancel();
            let mut state = service.state.lock().unwrap();
            state.pending = Some(Pending {
                cancel: cancel.clone(),
                previous: state.tool.clone(),
                id,
            });
            state.tool.status = Status::Connecting;
            state.tool.level = level;
            state.tool.error = None;
        }
        self.publish(false);
        let hub = self.clone();
        let key = key.to_owned();
        let (send, receive) = tokio::sync::oneshot::channel();
        tokio::spawn(async move {
            let service = hub.service(&key).expect("fixed catalogue");
            let flow = async {
                let login = oauth::start(&hub.client, service, level).await?;
                send.send(login.url.clone()).ok()?;
                login.finish(&hub.client).await
            };
            let result = tokio::select! {
                _=cancel.cancelled()=>return,
                result=tokio::time::timeout(Duration::from_secs(300),flow)=>result.ok().flatten(),
            };
            let mut credentials = service.credentials.lock().await;
            if cancel.is_cancelled() {
                return;
            }
            if let Some((grant, access)) = result
                && hub.save(service, Some(grant.clone())).await.is_ok()
            {
                *credentials = Some(Credentials {
                    grant,
                    unsaved: false,
                    access: Some(access),
                });
                let mut state = service.state.lock().unwrap();
                state.pending = None;
                state.tool.status = Status::On;
                state.tool.last_used = None;
                state.last_event = None;
                drop(state);
                hub.publish(true);
            } else {
                service.fail(id);
                hub.publish(false);
            }
        });
        receive.await.map_err(|_| {
            Error::Unavailable("Could not start sign-in. Try connecting again.".into())
        })
    }

    async fn disconnect(&self, service: &Service) -> Result<()> {
        let mut credentials = service.credentials.lock().await;
        // Erased first: said to be off and still in the keyring, it would be back at the next start.
        self.save(service, None).await?;
        self.forget(service)?;
        service.cancel();
        {
            let mut state = service.state.lock().unwrap();
            state.tool.status = Status::Off;
            state.tool.error = None;
            state.tool.last_used = None;
            state.last_event = None;
            state.tool.level = ConnectionLevel::default();
        }
        self.withdraw(service);
        self.publish(true);
        if let Some(old) = credentials.take() {
            let client = self.client.clone();
            tokio::spawn(async move { old.grant.revoke(&client).await });
        }
        Ok(())
    }

    /// What the user had decided of a tool they disconnect.
    fn forget(&self, service: &Service) -> Result<()> {
        if let Some(d) = self.daemon.upgrade() {
            d.store.kv_delete(&service.level_key())?;
            always::forget(&d.store, &service.id)?;
        }
        Ok(())
    }

    fn withdraw(&self, service: &Service) {
        for session in self.sessions.lock().unwrap().values_mut() {
            if let Some(permission) = session.grants.remove(&service.id) {
                permission.cancel.cancel()
            }
        }
    }

    async fn access(&self, service: &Service) -> Result<String> {
        let mut credentials = service.credentials.lock().await;
        let expired = || {
            Error::Unauthorized(format!(
                "Reconnect {} in Chauffeur Settings.",
                service.tool().name
            ))
        };
        let current = credentials.as_mut().ok_or_else(expired)?;
        if current.unsaved
            && self
                .save(service, Some(current.grant.clone()))
                .await
                .is_ok()
        {
            current.unsaved = false;
        }
        if let Some(access) = &current.access
            && access.until > Instant::now()
        {
            return Ok(access.value.clone());
        }
        match current.grant.refresh(&self.client).await {
            Ok((grant, access)) => {
                let unsaved = self.save(service, Some(grant.clone())).await.is_err();
                let value = access.value.clone();
                *current = Credentials {
                    grant,
                    access: Some(access),
                    unsaved,
                };
                if unsaved {
                    self.mark_expired(service)?;
                }
                return Ok(value);
            }
            Err(oauth::Failure::Temporary) => {
                return Err(Error::Unavailable(
                    "Could not refresh the connection. Try again.".into(),
                ));
            }
            Err(oauth::Failure::Expired) => {}
        }
        self.expire(service, &mut credentials).await;
        Err(expired())
    }

    async fn expire(&self, service: &Service, credentials: &mut Option<Credentials>) {
        *credentials = None;
        service.cancel();
        service.state.lock().unwrap().tool.status = Status::Expired;
        let _ = self.save(service, None).await;
        let _ = self.mark_expired(service);
        self.publish(false);
    }

    /// A chat that reviews: nothing it is given ever writes, in any of its sessions.
    pub fn mark_review(&self, store: &Store, chat: &str) -> Result<()> {
        if self.services.is_empty() {
            return Ok(());
        }
        store.kv_set(&review_key(chat), "yes")
    }

    /// Gives a session about to start the tools the user connected, with what they always allowed
    /// of them. A local model gets none.
    pub async fn give(
        self: &Arc<Self>,
        store: &Store,
        workspace: &str,
        params: &mut SessionStartParams,
    ) -> Result<()> {
        let local = params.model.as_deref().is_some_and(crate::ollama::is_local);
        if self.services.is_empty() || local {
            return Ok(());
        }
        let read_only = params.read_only
            || params.design_dir.is_some()
            || params.unattended.is_some()
            || store.kv_get(&review_key(&params.chat_id))?.is_some();
        params.connections = self.open(&params.chat_id, workspace, read_only).await?;
        always::recall(store, params)
    }

    async fn open(
        self: &Arc<Self>,
        chat: &str,
        workspace: &str,
        read_only: bool,
    ) -> Result<Vec<SessionConnection>> {
        self.restore().await?;
        if !self
            .services
            .iter()
            .any(|s| s.active().status == Status::On)
        {
            return Ok(vec![]);
        }
        let host = self.host.get_or_try_init(|| gateway::listen(self)).await?;
        let mut sessions = self.sessions.lock().unwrap();
        let mut session = Session {
            bearer: oauth::random(),
            workspace: workspace.into(),
            read_only,
            grants: HashMap::new(),
        };
        let mut connections = Vec::new();
        for service in &self.services {
            if service.active().status != Status::On {
                continue;
            }
            session.grants.insert(service.id.clone(), Arc::default());
            connections.push(SessionConnection {
                id: service.id.clone(),
                name: format!("chauffeur-{}", service.id),
                url: format!("http://{host}/{}", service.id),
                token: session.bearer.clone(),
                replaces: vec![service.url.clone()],
                reads_only: read_only,
            });
        }
        sessions.insert(chat.into(), session);
        Ok(connections)
    }

    pub fn close(&self, chat: &str) {
        self.sessions.lock().unwrap().remove(chat);
    }
    pub fn clear(&self) {
        self.sessions.lock().unwrap().clear();
    }
}

impl Drop for Session {
    fn drop(&mut self) {
        for p in self.grants.values() {
            p.cancel.cancel()
        }
    }
}

#[cfg(test)]
mod tests;
