//! Supervises the bundled local bridge. Trust and configuration belong to the daemon;
//! the opaque cloud relay and the bridge never receive the daemon's TCP token.
use crate::procs::Lasting;
use crate::{
    Daemon, Error, Result,
    secrets::{SecretName, Secrets},
    settings::LiveSettings,
    store::Store,
};
use chauffeur_protocol::client::{MobileConfigureParams, MobileHostStatus, MobilePairingKey};
use serde::{Deserialize, Serialize};
use std::{
    path::PathBuf,
    sync::{
        Arc, Mutex,
        atomic::{AtomicU64, Ordering},
    },
    time::Duration,
};
use tokio::{
    io::{AsyncBufReadExt, AsyncRead, AsyncWriteExt, BufReader},
    process::{Child, ChildStdin, Command},
};

pub const OPERATOR_KEY: SecretName<'static> = SecretName {
    service: "chauffeur-mobile-relay",
    file: "mobile-relay-token",
    label: "Chauffeur: mobile relay operator credential",
};
const CONFIG: &str = "mobile-host";
/// Carries what the daemon gave the host it runs (`MobileHost::control`), for its own requests.
const CONTROL_HEADER: &str = "x-chauffeur-host";
/// What the host prints once the pairing page's port is its own (`relay/src/phone-test.ts`).
const LISTENING: &str = "listening";
const REFRESH_AFTER: Duration = Duration::from_secs(25 * 60);
/// Off, with no relay: an operator's relay is named when mobile access is turned on.
#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(default)]
struct Config {
    enabled: bool,
    relay: String,
}
#[derive(Default)]
struct Runtime {
    phase: String,
    error: Option<String>,
    refusal: Option<String>,
    connected: usize,
}
pub struct MobileHost {
    secrets: Secrets,
    /// `[mobile] relay`: the relay offered while the user has named none.
    settings: Arc<LiveSettings>,
    key: Mutex<Option<Option<String>>>,
    revision: AtomicU64,
    runtime: Mutex<Runtime>,
    /// The running host's process: its connections are the phone's (`Access::Phone`).
    pid: Mutex<Option<u32>>,
    /// Tells the running host its daemon from the other programs that reach its port. Its own, and
    /// here only while it holds that port: a program that takes the port is never shown it.
    control: Arc<Mutex<Option<String>>>,
    page_port: u16,
}
impl MobileHost {
    pub fn new(secrets: Secrets, settings: Arc<LiveSettings>) -> Self {
        Self {
            secrets,
            settings,
            key: Mutex::new(None),
            revision: AtomicU64::new(0),
            runtime: Mutex::new(Runtime::default()),
            pid: Mutex::new(None),
            control: Arc::default(),
            page_port: std::env::var("CHAUFFEUR_PAIRING_PAGE_PORT")
                .ok()
                .and_then(|s| s.parse::<u16>().ok())
                .filter(|p| *p != 0)
                .unwrap_or(41241),
        }
    }
    fn control(&self) -> Option<String> {
        self.control.lock().unwrap().clone()
    }
    fn host_url(&self, route: &str) -> String {
        format!("http://127.0.0.1:{}/{route}", self.page_port)
    }
    /// Only the supervised host may receive power changes. No running host means no wait.
    #[cfg(target_os = "macos")]
    pub(crate) async fn power_change(&self, sleeping: bool) {
        let Some(control) = self.control() else {
            return;
        };
        let route = if sleeping { "sleep" } else { "wake" };
        let _ = host_client()
            .post(self.host_url(route))
            .header(CONTROL_HEADER, control)
            .timeout(Duration::from_secs(5))
            .send()
            .await;
    }

    /// A key the host makes, that opens its pairing page once.
    pub async fn pairing_key(&self) -> Result<MobilePairingKey> {
        let not_ready = || {
            Error::Unavailable("Phones cannot be connected yet: wait until mobile access is ready in Settings › Connections".into())
        };
        let Some(control) = self.control() else {
            return Err(not_ready());
        };
        let asked = host_client()
            .post(self.host_url("key"))
            .header(CONTROL_HEADER, control)
            .send()
            .await
            .and_then(reqwest::Response::error_for_status);
        let key = match asked {
            Ok(answer) => answer.json().await,
            Err(error) => Err(error),
        };
        key.map_err(|error| {
            tracing::warn!(%error, "the mobile host gave no key to its pairing page");
            not_ready()
        })
    }
    /// What the user configured; while they named no relay, `[mobile] relay` (a distribution's).
    fn config(&self, store: &Store) -> Result<Config> {
        let mut config: Config = match store.kv_get(CONFIG)? {
            Some(value) => serde_json::from_str(&value).map_err(anyhow::Error::from)?,
            None => Config::default(),
        };
        if config.relay.trim().is_empty() {
            config.relay = self.settings.get().mobile.relay.trim().to_string();
        }
        Ok(config)
    }
    fn key(&self) -> Option<String> {
        self.key
            .lock()
            .unwrap()
            .get_or_insert_with(|| self.secrets.read(&OPERATOR_KEY))
            .clone()
    }
    /// Whether `pid` is the mobile host the daemon runs, or under it: a call it makes is the
    /// phone's. A host started by hand (development) is not recognised, and calls as the user.
    pub(crate) fn is_host(&self, pid: u32) -> bool {
        let host = *self.pid.lock().unwrap();
        host.is_some_and(|host| crate::access::descends_from(pid, &[host]))
    }
    pub fn managed(&self, relay: &str) -> bool {
        let settings = self.settings.get();
        settings.mobile.google_access
            && relay.starts_with("wss://")
            && relay == settings.mobile.relay.trim()
    }
    pub fn identity_changed(&self, store: &Store) {
        if self
            .config(store)
            .is_ok_and(|config| self.managed(&config.relay))
        {
            self.revision.fetch_add(1, Ordering::Relaxed);
        }
    }
    pub async fn verify_access(&self, daemon: &Daemon, relay: &str) -> Result<String> {
        validate_relay(relay)?;
        let token = crate::identity::google_token(daemon).await?;
        let url = format!(
            "https://{}/v1/mobile-access",
            relay.trim_start_matches("wss://").trim_end_matches('/')
        );
        let response = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(5))
            .build()
            .map_err(anyhow::Error::from)?
            .post(url)
            .bearer_auth(&token)
            .send()
            .await
            .map_err(|_| access_error(0, ""))?;
        let status = response.status().as_u16();
        if status == 204 {
            return Ok(token);
        }
        let body = response.text().await.unwrap_or_default();
        Err(access_error(status, body.trim()))
    }
    pub fn enabled(&self, store: &Store) -> Result<bool> {
        Ok(self.config(store)?.enabled)
    }
    pub fn status(&self, store: &Store) -> Result<MobileHostStatus> {
        let config = self.config(store)?;
        let managed = self.managed(&config.relay);
        let key_saved = !managed && self.key().is_some();
        let paired_devices = crate::remote::paired(store, &config.relay)?;
        let state = self.runtime.lock().unwrap();
        let offered = self.settings.get().mobile.relay.trim().to_owned();
        Ok(MobileHostStatus {
            offered: self.managed(&offered).then_some(offered),
            refusal: state.refusal.clone().filter(|_| config.enabled),
            enabled: config.enabled,
            managed,
            relay: config.relay,
            key_saved,
            phase: if !config.enabled {
                "disabled".into()
            } else if state.phase.is_empty() {
                "starting".into()
            } else {
                state.phase.clone()
            },
            error: if config.enabled {
                state.error.clone()
            } else {
                None
            },
            // The host counts its phones each second: one revoked since is none.
            connected_devices: if config.enabled {
                state.connected.min(paired_devices)
            } else {
                0
            },
            paired_devices,
        })
    }
    pub fn configure(
        &self,
        store: &Store,
        params: MobileConfigureParams,
    ) -> Result<MobileHostStatus> {
        validate_relay(&params.relay)?;
        let managed = self.managed(&params.relay);
        if managed && params.operator_token.is_some() {
            return Err(Error::BadRequest(
                "Use Google sign-in for this relay".into(),
            ));
        }
        if let Some(key) = &params.operator_token
            && (!(43..=128).contains(&key.len())
                || !key
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || c == b'_' || c == b'-'))
        {
            return Err(Error::BadRequest("Invalid relay credential".into()));
        }
        let old = self.config(store)?;
        // A credential is scoped to its relay; do not send an old key to a changed URL.
        if params.enabled
            && !managed
            && params.operator_token.is_none()
            && (old.relay != params.relay || self.key().is_none())
        {
            return Err(Error::BadRequest(
                "Enter the credential for this relay before enabling mobile access".into(),
            ));
        }
        if let Some(key) = params.operator_token {
            self.secrets.store(&OPERATOR_KEY, &key).map_err(|_| {
                Error::Unavailable("Could not save the relay credential in the secret store".into())
            })?;
            *self.key.lock().unwrap() = Some(Some(key));
        } else if old.relay != params.relay {
            self.secrets.delete(&OPERATOR_KEY)?;
            *self.key.lock().unwrap() = Some(None);
        }
        store.kv_set(
            CONFIG,
            &serde_json::to_string(&Config {
                enabled: params.enabled,
                relay: params.relay,
            })?,
        )?;
        tracing::info!(
            enabled = params.enabled,
            "mobile access configuration changed"
        );
        self.revision.fetch_add(1, Ordering::Relaxed);
        self.report("starting", None, 0);
        self.status(store)
    }
    fn report(&self, phase: &str, error: Option<&str>, connected: usize) {
        *self.runtime.lock().unwrap() = Runtime {
            phase: phase.into(),
            error: error.map(str::to_string),
            refusal: None,
            connected,
        };
    }
    fn report_error(&self, error: &Error) {
        *self.runtime.lock().unwrap() = Runtime {
            phase: "error".into(),
            error: Some(error.to_string()),
            refusal: refusal(error).map(str::to_owned),
            connected: 0,
        };
    }
    pub async fn serve(&self, daemon: Arc<Daemon>) {
        let client = host_client();
        let mut child: Option<Child> = None;
        let mut credentials: Option<ChildStdin> = None;
        let mut refresh_at = tokio::time::Instant::now();
        let mut revision = self.revision.load(Ordering::Relaxed);
        let mut retry_at = tokio::time::Instant::now();
        loop {
            let Ok(config) = self.config(&daemon.store) else {
                self.report("error", Some("Could not read mobile settings"), 0);
                tokio::select! { _ = daemon.shutdown.cancelled() => break, _ = tokio::time::sleep(Duration::from_secs(5)) => {} }
                continue;
            };
            let next = self.revision.load(Ordering::Relaxed);
            if !config.enabled || next != revision {
                credentials = None;
                if let Some(mut process) = child.take() {
                    let _ = process.kill().await;
                }
                revision = next;
                retry_at = tokio::time::Instant::now();
            }
            if config.enabled {
                if let Some(process) = child.as_mut()
                    && !matches!(process.try_wait(), Ok(None))
                {
                    tracing::warn!("mobile host exited; retrying automatically");
                    child = None;
                    credentials = None;
                    retry_at = tokio::time::Instant::now() + Duration::from_secs(5);
                    self.report(
                        "error",
                        Some("Mobile host stopped. Check that another mobile host is not using the pairing port; retrying automatically."),
                        0,
                    );
                }
                if child.is_none() && tokio::time::Instant::now() >= retry_at {
                    self.report("starting", None, 0);
                    let auth = if self.managed(&config.relay) {
                        self.verify_access(&daemon, &config.relay).await.map(Some)
                    } else {
                        Ok(None)
                    };
                    let result = match auth {
                        Ok(token) => self.spawn(&daemon, &config, token).await
                            .map_err(|_| Error::Unavailable("Cannot start the mobile host. Check that the pairing port is free.".into())),
                        Err(error) => Err(error),
                    };
                    match result {
                        Ok((process, input)) => {
                            tracing::info!("mobile host started");
                            *self.pid.lock().unwrap() = process.id();
                            child = Some(process);
                            credentials = input;
                            refresh_at = tokio::time::Instant::now() + REFRESH_AFTER;
                        }
                        Err(error) => {
                            self.report_error(&error);
                            retry_at = tokio::time::Instant::now() + Duration::from_secs(30);
                        }
                    }
                }
                if let Some(input) = credentials.as_mut()
                    && tokio::time::Instant::now() >= refresh_at
                {
                    let updated = match self.verify_access(&daemon, &config.relay).await {
                        Ok(token) => write_credential(input, &token).await.map_err(Error::from),
                        Err(error) => Err(error),
                    };
                    match renewal_delay(updated) {
                        Ok(delay) => refresh_at = tokio::time::Instant::now() + delay,
                        Err(error) => {
                            credentials = None;
                            if let Some(mut process) = child.take() {
                                let _ = process.kill().await;
                            }
                            self.report_error(&error);
                            retry_at = tokio::time::Instant::now() + Duration::from_secs(30);
                        }
                    }
                }
                if child.is_some() {
                    let health = match self.control() {
                        Some(control) => {
                            let asked = client.get(self.host_url("health"));
                            asked.header(CONTROL_HEADER, control).send().await.ok()
                        }
                        None => None,
                    };
                    if let Some(response) = health
                        && response.status().is_success()
                        && let Ok(value) = response.json::<serde_json::Value>().await
                    {
                        if let Some(sessions) = value["startedSessions"].as_array() {
                            for session in sessions {
                                if let Some(waited_ms) = session["waitedMs"].as_u64()
                                    && let Some(attempts) = session["attempts"].as_u64()
                                {
                                    tracing::info!(waited_ms, attempts, "phone connected");
                                }
                            }
                        }
                        if let Some(sessions) = value["endedSessions"].as_array() {
                            for session in sessions {
                                if let Some(reason) = session["reason"].as_str()
                                    && let Some(duration_ms) = session["durationMs"].as_u64()
                                {
                                    tracing::info!(reason, duration_ms, "phone session ended");
                                }
                            }
                        }
                        if value["daemonAvailable"] == true {
                            let code = value["refused"].as_str();
                            let time = value["retryAt"]
                                .as_i64()
                                .and_then(chrono::DateTime::from_timestamp_millis)
                                .map(|date| {
                                    date.with_timezone(&chrono::Local)
                                        .format("%H:%M")
                                        .to_string()
                                });
                            *self.runtime.lock().unwrap() = Runtime {
                                phase: "ready".into(),
                                error: code.map(|c| relay_message(c, time.as_deref())),
                                refusal: code
                                    .filter(|c| *c != "sign_in_unchecked")
                                    .map(str::to_owned),
                                connected: value["connectedDevices"].as_u64().unwrap_or(0) as usize,
                            };
                        } else {
                            self.report(
                                "connecting",
                                Some("Waiting for the mobile host to reach the daemon"),
                                0,
                            );
                        }
                    } else {
                        self.report(
                            "connecting",
                            Some("Waiting for the mobile host to respond"),
                            0,
                        );
                    }
                }
            }
            *self.pid.lock().unwrap() = child.as_ref().and_then(Child::id);
            tokio::select! { _ = daemon.shutdown.cancelled() => break, _ = tokio::time::sleep(Duration::from_secs(1)) => {} }
        }
        *self.pid.lock().unwrap() = None;
        if let Some(mut process) = child {
            let _ = process.kill().await;
        }
    }
    async fn spawn(
        &self,
        daemon: &Daemon,
        config: &Config,
        google_token: Option<String>,
    ) -> anyhow::Result<(Child, Option<ChildStdin>)> {
        use std::process::Stdio;
        let managed = google_token.is_some();
        let key = google_token
            .or_else(|| self.key())
            .ok_or_else(|| anyhow::anyhow!("relay credential missing"))?;
        let control = format!(
            "{:032x}{:032x}",
            rand::random::<u128>(),
            rand::random::<u128>()
        );
        let binary = host_binary();
        let mut child = Command::new(binary)
            .arg("--daemon")
            .env("CHAUFFEUR_HOME", &daemon.paths.home)
            .env("CHAUFFEUR_PAIRING_PAGE_PORT", self.page_port.to_string())
            .env_remove("RELAY_ADMIN_TOKEN")
            .env_remove("RELAY_ORIGIN")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true)
            .lasting()
            .spawn()?;
        let payload = if managed {
            serde_json::json!({
                "relay": config.relay, "credential": key, "managed": true, "controlToken": control
            })
        } else {
            serde_json::json!({"relay": config.relay, "adminToken": key, "controlToken": control})
        };
        let mut input = child
            .stdin
            .take()
            .ok_or_else(|| anyhow::anyhow!("missing stdin"))?;
        write_credential(&mut input, &payload.to_string()).await?;
        let output = child
            .stdout
            .take()
            .ok_or_else(|| anyhow::anyhow!("missing stdout"))?;
        tokio::spawn(hold_control(self.control.clone(), control, output));
        Ok((child, managed.then_some(input)))
    }
}
/// Keeps a host's `control` in `place` from when it says that it holds its port until it ends.
async fn hold_control(
    place: Arc<Mutex<Option<String>>>,
    control: String,
    output: impl AsyncRead + Unpin,
) {
    let mut lines = BufReader::new(output).lines();
    while let Ok(Some(line)) = lines.next_line().await {
        if line == LISTENING {
            *place.lock().unwrap() = Some(control.clone());
        }
    }
    // The host that took its place may hold the port already.
    place.lock().unwrap().take_if(|held| *held == control);
}
fn host_client() -> reqwest::Client {
    reqwest::Client::builder()
        .no_proxy()
        .timeout(Duration::from_millis(800))
        .build()
        .expect("local HTTP client")
}
fn relay_message(code: &str, time: Option<&str>) -> String {
    match code {
        "account_not_admitted" => "This relay does not take your Google account. Sign in with another one, or use your own relay.",
        "account_blocked" => "This relay no longer takes your Google account. Use your own relay.",
        "too_many_devices" => "Your account has as many phones as this relay takes. Remove one you no longer use.",
        "too_many_codes" => "Too many codes are waiting for your account. Try again in five minutes.",
        "too_many_connections" => "Too many of your phones and computers are connected at once. Turn phone access off on one.",
        "too_much_data" => return match time {
            Some(time) => format!("Your phones used all the data this relay gives an account. They come back at {time}."),
            None => "Your phones used all the data this relay gives an account. Try again later.".into(),
        },
        "relay_full" => "The relay is full for now. Chauffeur keeps trying.",
        _ => "The phone's relay does not answer. Chauffeur tries again by itself.",
    }.into()
}

fn access_error(status: u16, body: &str) -> Error {
    if status == 403 && body != "sign_in_unchecked" {
        let code = if body == "account_blocked" {
            body
        } else {
            "account_not_admitted"
        };
        Error::ConflictWith(
            relay_message(code, None),
            serde_json::json!({"refusal": code}),
        )
    } else {
        Error::Unavailable(relay_message(body, None))
    }
}

fn refusal(error: &Error) -> Option<&str> {
    match error {
        Error::ConflictWith(_, data) => data["refusal"].as_str(),
        _ => None,
    }
}

// A missed refresh does not invalidate the credential already held by the host.
fn renewal_delay(result: Result<()>) -> Result<Duration> {
    match result {
        Ok(()) => Ok(REFRESH_AFTER),
        Err(error) if refusal(&error).is_some() => Err(error),
        Err(_) => Ok(Duration::from_secs(60)),
    }
}

async fn write_credential(input: &mut ChildStdin, line: &str) -> std::io::Result<()> {
    input.write_all(format!("{line}\n").as_bytes()).await
}
fn validate_relay(value: &str) -> Result<()> {
    let url = reqwest::Url::parse(value)
        .map_err(|_| Error::BadRequest("Invalid WSS relay origin".into()))?;
    let loopback = matches!(url.host_str(), Some("127.0.0.1" | "localhost" | "[::1]"));
    if (url.scheme() != "wss" && !(url.scheme() == "ws" && loopback))
        || url.host_str().is_none()
        || url.path() != "/"
        || url.query().is_some()
        || url.fragment().is_some()
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return Err(Error::BadRequest(
            "Use a WSS relay origin; WS is only allowed on loopback for testing".into(),
        ));
    }
    Ok(())
}
fn host_binary() -> PathBuf {
    if let Some(value) = std::env::var_os("CHAUFFEUR_MOBILE_HOST") {
        return value.into();
    }
    if let Some(path) = std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(|p| p.join("chauffeur-mobile-host")))
        .filter(|p| p.is_file())
    {
        return path;
    }
    #[cfg(debug_assertions)]
    {
        let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../../relay/dist/chauffeur-mobile-host");
        if path.is_file() {
            return path;
        }
    }
    PathBuf::from("chauffeur-mobile-host")
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn the_running_host_and_its_children_call_as_the_phone_and_nothing_else_does() {
        let root = tempfile::tempdir().unwrap();
        let paths = crate::paths::Paths::new(
            root.path().join("home"),
            root.path().join("workspaces"),
            root.path().join("repos"),
        );
        paths.ensure().unwrap();
        std::fs::write(&paths.settings, "linear_enabled = false\n").unwrap();
        let settings = Arc::new(LiveSettings::load(&paths).unwrap());
        let host = MobileHost::new(Secrets::for_paths(&paths), settings);
        let mut child = std::process::Command::new("sleep")
            .arg("30")
            .spawn()
            .unwrap();
        assert!(!host.is_host(child.id()), "no host running");
        *host.pid.lock().unwrap() = Some(std::process::id());
        assert!(host.is_host(std::process::id()));
        assert!(host.is_host(child.id()), "a process under the host");
        *host.pid.lock().unwrap() = Some(child.id());
        assert!(
            !host.is_host(std::process::id()),
            "the daemon is not the phone"
        );
        child.kill().unwrap();
        let _ = child.wait();
    }
    #[cfg(target_os = "macos")]
    #[tokio::test]
    async fn sleep_and_wake_reach_only_the_supervised_host() {
        use axum::{
            Router,
            http::{HeaderMap, Uri},
            routing::post,
        };
        let root = tempfile::tempdir().unwrap();
        let paths = crate::paths::Paths::new(
            root.path().join("home"),
            root.path().join("workspaces"),
            root.path().join("repos"),
        );
        paths.ensure().unwrap();
        let settings = Arc::new(LiveSettings::load(&paths).unwrap());
        let mut host = MobileHost::new(Secrets::for_paths(&paths), settings);
        let (sent, mut seen) = tokio::sync::mpsc::unbounded_channel();
        let page = Router::new().fallback(post(move |uri: Uri, headers: HeaderMap| {
            let sent = sent.clone();
            async move {
                sent.send((uri, headers)).unwrap();
            }
        }));
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .unwrap();
        host.page_port = listener.local_addr().unwrap().port();
        let served = tokio::spawn(async move { axum::serve(listener, page).await });
        host.power_change(true).await;
        assert!(seen.try_recv().is_err());
        *host.control.lock().unwrap() = Some("control".into());
        for (sleeping, path) in [(true, "/sleep"), (false, "/wake")] {
            host.power_change(sleeping).await;
            let (uri, headers) = seen.try_recv().unwrap();
            assert_eq!(uri.path(), path);
            assert_eq!(headers[CONTROL_HEADER], "control");
        }
        served.abort();
    }

    #[tokio::test]
    async fn a_key_to_the_pairing_page_comes_from_the_host_the_daemon_runs() {
        use axum::{
            Json, Router,
            http::{HeaderMap, StatusCode},
            routing::post,
        };
        let root = tempfile::tempdir().unwrap();
        let paths = crate::paths::Paths::new(
            root.path().join("home"),
            root.path().join("workspaces"),
            root.path().join("repos"),
        );
        paths.ensure().unwrap();
        let settings = Arc::new(LiveSettings::load(&paths).unwrap());
        let mut host = MobileHost::new(Secrets::for_paths(&paths), settings);
        // A stand-in for the host, which gives a key to who shows what this daemon gave it.
        let control = "a".repeat(64);
        let given = control.clone();
        let asked = Arc::new(AtomicU64::new(0));
        let count = asked.clone();
        let page = Router::new().route(
            "/key",
            post(move |headers: HeaderMap| {
                count.fetch_add(1, Ordering::Relaxed);
                let known = headers
                    .get("x-chauffeur-host")
                    .map(|v| v.as_bytes().to_vec());
                let known = known.as_deref() == Some(control.as_bytes());
                async move {
                    match known {
                        true => Ok(Json(serde_json::json!({ "key": "k".repeat(43) }))),
                        false => Err(StatusCode::FORBIDDEN),
                    }
                }
            }),
        );
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .unwrap();
        host.page_port = listener.local_addr().unwrap().port();
        let served = tokio::spawn(async move { axum::serve(listener, page).await });

        let refused = host.pairing_key().await.unwrap_err();
        assert!(matches!(refused, Error::Unavailable(_)), "{refused}");
        assert_eq!(
            asked.load(Ordering::Relaxed),
            0,
            "no host of its own: whoever holds the port is asked nothing"
        );
        *host.control.lock().unwrap() = Some(given);
        assert_eq!(host.pairing_key().await.unwrap().key, "k".repeat(43));
        // A host that does not know this daemon.
        *host.control.lock().unwrap() = Some("b".repeat(64));
        assert!(matches!(
            host.pairing_key().await,
            Err(Error::Unavailable(_))
        ));
        served.abort();
    }
    #[tokio::test]
    async fn a_host_is_shown_its_secret_only_while_it_holds_the_port() {
        let place = Arc::new(Mutex::new(None));
        let held = || place.lock().unwrap().clone();
        let start = |control: &str| {
            let (says, output) = tokio::io::duplex(64);
            let holding = tokio::spawn(hold_control(place.clone(), control.into(), output));
            (says, holding)
        };
        let (mut first, holding) = start("first");
        first.write_all(b"starting\n").await.unwrap();
        tokio::task::yield_now().await;
        assert_eq!(held(), None, "the port may still be another program's");
        first.write_all(b"listening\n").await.unwrap();
        tokio::task::yield_now().await;
        assert_eq!(held().as_deref(), Some("first"));
        drop(first);
        holding.await.unwrap();
        assert_eq!(held(), None, "the port is anyone's again");
        // The one that took its place keeps its own, whenever the first is seen to have ended.
        let (mut first, holding) = start("first");
        let (mut second, _) = start("second");
        first.write_all(b"listening\n").await.unwrap();
        tokio::task::yield_now().await;
        second.write_all(b"listening\n").await.unwrap();
        tokio::task::yield_now().await;
        drop(first);
        holding.await.unwrap();
        assert_eq!(held().as_deref(), Some("second"));
    }
    #[test]
    fn configuration_survives_restart_without_exposing_credentials_and_binds_keys_to_relay() {
        let root = tempfile::tempdir().unwrap();
        let paths = crate::paths::Paths::new(
            root.path().join("home"),
            root.path().join("workspaces"),
            root.path().join("repos"),
        );
        paths.ensure().unwrap();
        let store = Store::open(&paths.db).unwrap();
        let settings = Arc::new(LiveSettings::load(&paths).unwrap());
        let host = MobileHost::new(Secrets::for_paths(&paths), settings.clone());
        let key = "a".repeat(64);
        let mut params = MobileConfigureParams {
            enabled: true,
            relay: "wss://relay.example".into(),
            operator_token: None,
        };
        assert!(host.configure(&store, params.clone()).is_err());
        params.operator_token = Some(key.clone());
        let status = host.configure(&store, params.clone()).unwrap();
        assert!(status.enabled && status.key_saved);
        assert!(!serde_json::to_string(&status).unwrap().contains(&key));
        assert!(!store.kv_get(CONFIG).unwrap().unwrap().contains(&key));
        let restarted = MobileHost::new(Secrets::for_paths(&paths), settings);
        assert!(restarted.status(&store).unwrap().enabled);
        params.operator_token = None;
        params.relay = "wss://other.example".into();
        assert!(restarted.configure(&store, params.clone()).is_err());
        assert_eq!(
            restarted.status(&store).unwrap().relay,
            "wss://relay.example"
        );
        params.enabled = false;
        restarted.configure(&store, params).unwrap();
        assert!(!restarted.status(&store).unwrap().key_saved);
    }
    #[test]
    fn the_settings_relay_is_offered_until_the_user_names_one() {
        let root = tempfile::tempdir().unwrap();
        let paths = crate::paths::Paths::new(
            root.path().join("home"),
            root.path().join("workspaces"),
            root.path().join("repos"),
        );
        paths.ensure().unwrap();
        let store = Store::open(&paths.db).unwrap();
        let settings = Arc::new(LiveSettings::load(&paths).unwrap());
        let host = MobileHost::new(Secrets::for_paths(&paths), settings.clone());
        // Core names no relay.
        assert_eq!(host.status(&store).unwrap().relay, "");
        settings
            .update(|doc| doc["mobile"]["relay"] = toml_edit::value("wss://relay.example"))
            .unwrap();
        let status = host.status(&store).unwrap();
        assert_eq!(
            (status.enabled, status.relay.as_str()),
            (false, "wss://relay.example")
        );
        // Turned off with the relay offered: still offered, no credential dropped.
        host.configure(
            &store,
            MobileConfigureParams {
                enabled: false,
                relay: "wss://relay.example".into(),
                operator_token: None,
            },
        )
        .unwrap();
        assert_eq!(host.status(&store).unwrap().relay, "wss://relay.example");
        // A relay the user names wins over the settings'.
        host.configure(
            &store,
            MobileConfigureParams {
                enabled: true,
                relay: "wss://own.example".into(),
                operator_token: Some("b".repeat(64)),
            },
        )
        .unwrap();
        assert_eq!(host.status(&store).unwrap().relay, "wss://own.example");
    }
    #[test]
    fn only_tls_origins_and_explicit_loopback_tests_are_allowed() {
        for value in [
            "wss://relay.example",
            "ws://127.0.0.1:41240",
            "ws://[::1]:41240",
        ] {
            assert!(validate_relay(value).is_ok(), "{value}");
        }
        for value in [
            "ws://192.168.1.3",
            "https://relay.example",
            "wss://user@relay.example",
            "wss://relay.example/private",
            "wss://relay.example?key=x",
            "wss://relay.example#x",
        ] {
            assert!(validate_relay(value).is_err(), "{value}");
        }
    }

    #[test]
    fn the_relay_explains_what_to_do_without_echoing_its_body() {
        for (code, action) in [
            ("account_not_admitted", "another"),
            ("account_blocked", "own relay"),
            ("sign_in_unchecked", "tries again"),
            ("too_many_devices", "remove"),
            ("too_many_codes", "five minutes"),
            ("too_many_connections", "turn phone access off"),
            ("too_much_data", "14:30"),
            ("relay_full", "keeps trying"),
        ] {
            assert!(
                relay_message(code, Some("14:30"))
                    .to_lowercase()
                    .contains(action),
                "{code}"
            );
        }
        assert!(!relay_message("<html>", None).contains("html"));
    }

    #[test]
    fn only_a_relay_denial_stops_renewal_even_on_an_older_relay() {
        for (body, code) in [
            ("", "account_not_admitted"),
            ("account_blocked", "account_blocked"),
        ] {
            let error = access_error(403, body);
            assert_eq!(refusal(&error), Some(code));
            assert_eq!(
                renewal_delay(Err(error)).unwrap_err().to_string(),
                relay_message(code, None)
            );
        }
    }

    #[test]
    fn an_interrupted_renewal_keeps_the_host_and_retries_in_a_minute() {
        for error in [
            access_error(503, "sign_in_unchecked"),
            access_error(502, ""),
            Error::Conflict("identity changed".into()),
        ] {
            assert_eq!(refusal(&error), None);
            assert_eq!(renewal_delay(Err(error)).unwrap(), Duration::from_secs(60));
        }
        assert_eq!(renewal_delay(Ok(())).unwrap(), REFRESH_AFTER);
    }
}
