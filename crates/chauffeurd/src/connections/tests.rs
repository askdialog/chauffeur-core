use super::*;
use axum::{
    Json, Router,
    body::Bytes,
    extract::State as AppState,
    http::{HeaderMap, Method, StatusCode, Uri},
    response::{IntoResponse, Response},
};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD as B64};
use chauffeur_protocol::client::{ConnectionLevelParams, ConnectionParams, EmptyParams};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering::SeqCst};

#[derive(Default)]
struct Fake {
    root: String,
    redirect: Mutex<String>,
    challenge: Mutex<String>,
    failures: AtomicUsize,
    received: Mutex<Vec<Bytes>>,
    temporary: AtomicBool,
    requests: AtomicUsize,
    scope: Mutex<String>,
    refreshes: AtomicUsize,
    refused: AtomicBool,
    writes: AtomicUsize,
    revoked: AtomicBool,
    /// How many calls it works on: one is over when it is answered, or when the caller hangs up.
    working: AtomicUsize,
}

struct Working<'a>(&'a AtomicUsize);

impl Drop for Working<'_> {
    fn drop(&mut self) {
        self.0.fetch_sub(1, SeqCst);
    }
}

fn pairs(query: &str) -> HashMap<String, String> {
    reqwest::Url::parse(&format!("http://localhost/?{query}"))
        .unwrap()
        .query_pairs()
        .into_owned()
        .collect()
}

fn refresh(n: usize) -> String {
    format!("refresh-private-{n}-{}", "a".repeat(6100))
}

async fn serve(
    AppState(fake): AppState<Arc<Fake>>,
    uri: Uri,
    method: Method,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let root = &fake.root;
    match uri.path() {
        "/.well-known/oauth-protected-resource" => Json(json!({
            "resource": format!("{root}/mcp"),
            "authorization_servers": [format!("{root}/auth")]
        }))
        .into_response(),
        "/auth/.well-known/openid-configuration" => Json(json!({
            "issuer": format!("{root}/auth"),
            "registration_endpoint": format!("{root}/register"),
            "authorization_endpoint": format!("{root}/authorize"),
            "token_endpoint": format!("{root}/token"),
            "revocation_endpoint": format!("{root}/revoke"),
            "scopes_supported": ["read", "data:read", "write"],
            "code_challenge_methods_supported": ["S256"]
        }))
        .into_response(),
        "/register" => {
            let value: Value = serde_json::from_slice(&body).unwrap();
            *fake.redirect.lock().unwrap() = value["redirect_uris"][0].as_str().unwrap().into();
            Json(json!({"client_id":"test-client"})).into_response()
        }
        "/authorize" => {
            let p = pairs(uri.query().unwrap());
            assert_eq!(p["redirect_uri"], *fake.redirect.lock().unwrap());
            assert_eq!(p["resource"], format!("{root}/mcp"));
            assert_eq!(p["code_challenge_method"], "S256");
            *fake.challenge.lock().unwrap() = p["code_challenge"].clone();
            let url = format!(
                "{}?code=private-code&state={}",
                p["redirect_uri"], p["state"]
            );
            axum::response::Redirect::to(&url).into_response()
        }
        "/token" => fake.token(&body).await,
        "/revoke" => {
            let p = pairs(std::str::from_utf8(&body).unwrap());
            assert_eq!(p["token"], refresh(fake.refreshes.load(SeqCst)));
            fake.revoked.store(true, SeqCst);
            StatusCode::OK.into_response()
        }
        "/mcp" if !headers.contains_key("authorization") => (
            StatusCode::UNAUTHORIZED,
            [(
                "www-authenticate",
                format!(
                    "Bearer resource_metadata=\"{root}/meta\"{}",
                    fake.scope.lock().unwrap()
                ),
            )],
        )
            .into_response(),
        "/mcp" => {
            let request: Value = serde_json::from_slice(&body).unwrap_or_default();
            let wait = match request["params"]["name"].as_str() {
                Some("silent") => Duration::from_secs(3600),
                Some("slow") => Duration::from_secs(2),
                _ => Duration::ZERO,
            };
            fake.working.fetch_add(1, SeqCst);
            let _working = Working(&fake.working);
            tokio::time::sleep(wait).await;
            fake.mcp(method, headers, body)
        }
        _ => StatusCode::NOT_FOUND.into_response(),
    }
}

impl Fake {
    async fn token(&self, body: &Bytes) -> Response {
        let p = pairs(std::str::from_utf8(body).unwrap());
        assert_eq!(p["resource"], format!("{}/mcp", self.root));
        assert_eq!(p["client_id"], "test-client");
        let n = if p["grant_type"] == "refresh_token" {
            if self.temporary.swap(false, SeqCst) {
                return (
                    StatusCode::UNAUTHORIZED,
                    Json(json!({"error":"invalid_client"})),
                )
                    .into_response();
            }
            let n = self.refreshes.fetch_add(1, SeqCst);
            assert_eq!(p["refresh_token"], refresh(n));
            tokio::time::sleep(Duration::from_millis(20)).await;
            if self.refused.load(SeqCst) {
                let error =
                    json!({"error":"invalid_grant","error_description":"refresh-private-0"});
                return (StatusCode::BAD_REQUEST, Json(error)).into_response();
            }
            n + 1
        } else {
            assert_eq!(p["redirect_uri"], *self.redirect.lock().unwrap());
            assert_eq!(p["code"], "private-code");
            let challenge = B64.encode(Sha256::digest(p["code_verifier"].as_bytes()));
            assert_eq!(challenge, *self.challenge.lock().unwrap());
            0
        };
        Json(json!({
            "access_token": format!("access-private-{n}"),
            "refresh_token": refresh(n),
            "expires_in": if n==0 {0} else {3600}
        }))
        .into_response()
    }

    fn mcp(&self, method: Method, headers: HeaderMap, body: Bytes) -> Response {
        self.received.lock().unwrap().push(body.clone());
        self.requests.fetch_add(1, SeqCst);
        if self
            .failures
            .try_update(SeqCst, SeqCst, |n| n.checked_sub(1))
            .is_ok()
        {
            return StatusCode::UNAUTHORIZED.into_response();
        }
        let current = self.refreshes.load(SeqCst);
        assert_eq!(
            headers["authorization"],
            format!("Bearer access-private-{current}")
        );
        let sse = [("content-type", "text/event-stream")];
        if method != Method::POST {
            assert_eq!(headers["mcp-session-id"], "sid");
            assert_eq!(headers["mcp-protocol-version"], "2025-11-25");
            return if method == Method::DELETE {
                StatusCode::NO_CONTENT.into_response()
            } else {
                (sse, "data: {}\n\n").into_response()
            };
        }
        let request: Value = serde_json::from_slice(&body).unwrap();
        match request["params"]["name"].as_str() {
            Some("gone") => return StatusCode::NOT_FOUND.into_response(),
            Some("large-error") => {
                return (
                    StatusCode::BAD_REQUEST,
                    Json(json!({"jsonrpc":"2.0","id":1,"error":{"message":"x".repeat(65536)}})),
                )
                    .into_response();
            }
            Some("html") => {
                return (StatusCode::BAD_REQUEST, "<html>private-code</html>").into_response();
            }
            Some("busy") => {
                return (
                    StatusCode::TOO_MANY_REQUESTS,
                    [("retry-after", "8")],
                    Json(json!({"jsonrpc":"2.0","id":1,"error":{"code":-32000,"message":"busy"}})),
                )
                    .into_response();
            }
            Some("list-error") => {
                return Json(
                    json!({"jsonrpc":"2.0","id":1,"error":{"code":-32002,"message":"later"}}),
                )
                .into_response();
            }
            Some("ordered") => {
                return ([("content-type", "application/json")], ORDERED).into_response();
            }
            Some("mute") => {
                let nothing = futures_util::stream::pending::<std::io::Result<Bytes>>();
                return (sse, axum::body::Body::from_stream(nothing)).into_response();
            }
            _ => {}
        }
        let result = match request["method"].as_str().unwrap() {
            "initialize" => {
                assert_eq!(request["params"]["capabilities"], json!({"other":{}}));
                let reply = json!({"jsonrpc":"2.0","id":1,"result":{}});
                return ([("mcp-session-id", "sid")], Json(reply)).into_response();
            }
            "tools/list" => json!({"tools":[
                {"name":"look","annotations":{"readOnlyHint":true,"title":"Read"}},
                {"name":"edit","annotations":{"readOnlyHint":false,"destructiveHint":true}},
                {"name":"unknown"}
            ]}),
            "tools/call" => {
                if request["params"]["name"] != "look" {
                    self.writes.fetch_add(1, SeqCst);
                }
                json!({"content":[]})
            }
            _ => json!({}),
        };
        let value = json!({"jsonrpc":"2.0","id":request["id"],"result":result});
        if headers["accept"] == "text/event-stream" {
            let stream = format!(": keepalive\r\n\r\nevent: message\r\ndata: {value}\r\n\r\n");
            (sse, stream).into_response()
        } else {
            Json(value).into_response()
        }
    }
}

struct Fixture {
    _dir: tempfile::TempDir,
    fake: Arc<Fake>,
    hub: Arc<Hub>,
    client: Client,
    daemon: Arc<Daemon>,
}

fn paths(dir: &tempfile::TempDir) -> Paths {
    let root = dir.path();
    Paths::new(root.into(), root.join("ws"), root.join("repos"))
}

fn params(level: ConnectionLevel) -> ConnectionLevelParams {
    ConnectionLevelParams {
        id: "fake".into(),
        level,
    }
}
fn id() -> ConnectionParams {
    ConnectionParams { id: "fake".into() }
}

impl Fixture {
    async fn new() -> Self {
        Self::patient(PATIENCE).await
    }

    async fn patient(patience: Duration) -> Self {
        let dir = tempfile::tempdir().unwrap();
        let paths = paths(&dir);
        std::fs::write(&paths.settings, "linear_enabled = false\n").unwrap();
        let daemon = Daemon::open(paths).unwrap();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let fake = Arc::new(Fake {
            root: format!("http://{}", listener.local_addr().unwrap()),
            ..Default::default()
        });
        let app = Router::new()
            .fallback(serve)
            .layer(axum::extract::DefaultBodyLimit::max(40 * 1024 * 1024))
            .with_state(fake.clone());
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let mut hub = Hub::new(
            Arc::downgrade(&daemon),
            &daemon.paths,
            true,
            daemon.shutdown.clone(),
            Client::builder()
                .no_proxy()
                .redirect(reqwest::redirect::Policy::none())
                .build()
                .unwrap(),
        );
        let inner = Arc::get_mut(&mut hub).unwrap();
        inner.patience = patience;
        inner.services = vec![Service::new((
            "fake",
            "Fake",
            "Testing",
            &format!("{}/mcp", fake.root),
        ))];
        Self {
            _dir: dir,
            hub,
            client: Client::builder().no_proxy().build().unwrap(),
            fake,
            daemon,
        }
    }

    async fn connect(&self, level: ConnectionLevel) {
        let result = self
            .hub
            .handle(ClientCall::ConnectionsConnect(params(level)))
            .await
            .unwrap();
        let url = result.url.unwrap();
        if level == ConnectionLevel::Read {
            assert_eq!(
                pairs(url.split_once('?').unwrap().1)["scope"],
                "read data:read"
            );
        }
        self.finish(url).await;
    }

    async fn finish(&self, url: String) {
        assert!(
            self.client
                .get(url)
                .send()
                .await
                .unwrap()
                .status()
                .is_success()
        );
        tokio::time::timeout(Duration::from_secs(5), async {
            while self.hub.tools()[0].status == Status::Connecting {
                tokio::time::sleep(Duration::from_millis(5)).await
            }
        })
        .await
        .unwrap();
        assert_eq!(self.hub.tools()[0].status, Status::On);
    }

    async fn session(&self, read_only: bool) -> SessionConnection {
        self.hub
            .open(
                if read_only { "explore" } else { "chat" },
                "work",
                read_only,
            )
            .await
            .unwrap()
            .remove(0)
    }

    fn post(&self, c: &SessionConnection, value: Value) -> reqwest::RequestBuilder {
        self.client.post(&c.url).bearer_auth(&c.token).json(&value)
    }

    async fn rpc(&self, c: &SessionConnection, method: &str, name: &str, sse: bool) -> Value {
        let response = self
            .post(
                c,
                json!({"jsonrpc":"2.0","id":1,"method":method,"params":{"name":name}}),
            )
            .header(
                "accept",
                if sse {
                    "text/event-stream"
                } else {
                    "application/json"
                },
            )
            .send()
            .await
            .unwrap();
        let text = response.text().await.unwrap();
        public(&text);
        serde_json::from_str(
            text.lines()
                .find_map(|line| line.strip_prefix("data: "))
                .unwrap_or(&text),
        )
        .unwrap()
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        self.daemon.shutdown.cancel()
    }
}

fn public(text: &str) {
    for secret in ["access-private", "refresh-private", "private-code"] {
        assert!(!text.contains(secret))
    }
}

#[tokio::test]
async fn ten_calls_rotate_one_large_secret_before_it_is_used_and_refusal_expires_it() {
    let f = Fixture::new().await;
    let output = tempfile::tempfile().unwrap();
    let subscriber = tracing_subscriber::fmt()
        .with_max_level(tracing::Level::DEBUG)
        .with_writer(output.try_clone().unwrap())
        .finish();
    let _capture = tracing::subscriber::set_default(subscriber);
    tracing::debug!("capturing connection events");
    let mut events = f.daemon.events.subscribe();
    f.connect(ConnectionLevel::Write).await;
    let c = f.session(false).await;
    assert!(!format!("{c:?}").contains(&c.token));
    let calls = (0..10).map(|_| f.rpc(&c, "tools/call", "look", false));
    for result in futures_util::future::join_all(calls).await {
        assert!(result["result"].is_object())
    }
    assert_eq!(f.fake.refreshes.load(SeqCst), 1);
    let s = &f.hub.services[0];
    let grant = vault::load(&f.hub.secrets, &s.key()).unwrap().unwrap();
    let value = serde_json::to_value(&grant).unwrap();
    assert_eq!(value["refresh"], refresh(1));
    assert!(!value.to_string().contains("access-private"));
    s.credentials.lock().await.as_mut().unwrap().access = None;
    f.fake.refused.store(true, SeqCst);
    let response = f
        .post(&c, json!({"jsonrpc":"2.0","method":"ping"}))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 200);
    public(&response.text().await.unwrap());
    assert_eq!(s.tool().status, Status::Expired);
    assert!(s.tool().last_used.is_some());
    public(&serde_json::to_string(&f.hub.tools()).unwrap());
    let mut count = 0;
    while let Ok(event) = events.try_recv() {
        public(&serde_json::to_string(&*event).unwrap());
        count += 1;
    }
    assert!(count >= 3);
    use std::io::{Read, Seek};
    let mut file = output;
    file.rewind().unwrap();
    let mut log = String::new();
    file.read_to_string(&mut log).unwrap();
    assert!(log.contains("capturing connection events"));
    public(&log);
    assert!(!log.contains(&c.token));
}

#[tokio::test]
async fn stray_callbacks_are_ignored_and_an_upgrade_can_be_cancelled() {
    let f = Fixture::new().await;
    f.connect(ConnectionLevel::Read).await;
    let existing = f.session(false).await;
    let upgrade = || {
        f.hub.handle(ClientCall::ConnectionsSetLevel(params(
            ConnectionLevel::Write,
        )))
    };
    let url = upgrade().await.unwrap().url.unwrap();
    let p = pairs(url.split_once('?').unwrap().1);
    let wrong = format!("{}?state=wrong&code=private-code", p["redirect_uri"]);
    assert_eq!(f.client.get(&wrong).send().await.unwrap().status(), 404);
    assert_eq!(f.hub.tools()[0].status, Status::Connecting);
    assert!(f.rpc(&existing, "tools/call", "edit", false).await["error"].is_object());
    f.hub
        .handle(ClientCall::ConnectionsCancel(id()))
        .await
        .unwrap();
    assert_eq!(f.hub.tools()[0].level, ConnectionLevel::Read);
    let next = upgrade().await.unwrap().url.unwrap();
    assert_ne!(next, url);
    f.finish(next).await;
    assert_eq!(f.hub.tools()[0].level, ConnectionLevel::Write);
}

#[tokio::test]
async fn lists_and_calls_obey_both_restrictions_even_after_a_live_downgrade() {
    let f = Fixture::new().await;
    f.connect(ConnectionLevel::Write).await;
    let normal = f.session(false).await;
    let exploration = f.session(true).await;
    assert_ne!(normal.token, exploration.token);
    let list = f.rpc(&normal, "tools/list", "", false).await;
    assert_eq!(
        list["result"]["tools"][1]["annotations"],
        json!({"readOnlyHint":false,"destructiveHint":true})
    );
    assert!(f.rpc(&normal, "tools/call", "edit", true).await["result"].is_object());
    for (c, sse) in [(&exploration, true), (&normal, false)] {
        if !sse {
            assert!(
                f.hub
                    .handle(ClientCall::ConnectionsSetLevel(params(
                        ConnectionLevel::Read
                    )))
                    .await
                    .unwrap()
                    .url
                    .is_none()
            );
        }
        let list = f.rpc(c, "tools/list", "", sse).await;
        assert_eq!(
            list["result"]["tools"],
            json!([{"name":"look","annotations":{"readOnlyHint":true,"title":"Read"}}])
        );
        for name in ["edit", "unknown", "missing"] {
            assert!(f.rpc(c, "tools/call", name, sse).await["error"].is_object());
        }
        assert!(f.rpc(c, "tools/call", "look", sse).await["result"].is_object());
    }
    assert_eq!(f.fake.writes.load(SeqCst), 1);
}

#[tokio::test]
async fn only_local_live_sessions_can_reach_the_service() {
    let f = Fixture::new().await;
    f.connect(ConnectionLevel::Write).await;
    let c = f.session(false).await;
    assert_eq!(B64.decode(&c.token).unwrap().len(), 32);
    let ping = json!({"jsonrpc":"2.0","method":"ping"});
    let mut wrong = c.clone();
    wrong.token = oauth::random();
    assert_eq!(
        f.post(&wrong, ping.clone()).send().await.unwrap().status(),
        403
    );
    for (key, value, status) in [("host", "wrong", 403), ("origin", "null", 403)] {
        assert_eq!(
            f.post(&c, ping.clone())
                .header(key, value)
                .send()
                .await
                .unwrap()
                .status(),
            status
        );
    }
    assert_eq!(
        f.post(&c, json!([ping])).send().await.unwrap().status(),
        400
    );
    let init = json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{"capabilities":{"sampling":{},"roots":{},"elicitation":{},"other":{}}}});
    let response = f.post(&c, init).send().await.unwrap();
    assert_eq!(response.headers()["mcp-session-id"], "sid");
    for method in [Method::GET, Method::DELETE] {
        let r = f
            .client
            .request(method, &c.url)
            .bearer_auth(&c.token)
            .header("mcp-session-id", "sid")
            .header("mcp-protocol-version", "2025-11-25")
            .send()
            .await
            .unwrap();
        assert!(r.status().is_success());
    }
    f.hub.close("chat");
    assert_eq!(f.post(&c, ping.clone()).send().await.unwrap().status(), 403);
    let c = f.session(false).await;
    f.hub.clear();
    assert_eq!(f.post(&c, ping.clone()).send().await.unwrap().status(), 403);
    let c = f.session(false).await;
    f.hub
        .handle(ClientCall::ConnectionsDisconnect(id()))
        .await
        .unwrap();
    assert_eq!(f.post(&c, ping).send().await.unwrap().status(), 200);
    assert!(
        vault::load(&f.hub.secrets, &f.hub.services[0].key())
            .unwrap()
            .is_none()
    );
    tokio::time::timeout(Duration::from_secs(3), async {
        while !f.fake.revoked.load(SeqCst) {
            tokio::task::yield_now().await
        }
    })
    .await
    .unwrap();
}

#[tokio::test]
async fn no_preview_or_a_worker_means_no_catalogue_or_listener() {
    let f = Fixture::new().await;
    std::fs::write(f.daemon.paths.home.join("worker"), "").unwrap();
    let worker = Hub::new(
        Weak::new(),
        &f.daemon.paths,
        true,
        CancellationToken::new(),
        Client::new(),
    );
    for hub in [&f.daemon.connections, &worker] {
        let result = hub
            .handle(ClientCall::ConnectionsList(EmptyParams {}))
            .await
            .unwrap();
        assert!(result.tools.is_empty());
        assert!(hub.open("chat", "work", false).await.unwrap().is_empty());
        assert!(hub.host.get().is_none());
        hub.mark_review(&f.daemon.store, "chat").unwrap();
        assert_eq!(f.daemon.store.kv_get(&review_key("chat")).unwrap(), None);
    }
}

#[tokio::test]
async fn connections_are_for_local_users_only() {
    use chauffeur_protocol::access::{Access, check};
    let f = Fixture::new().await;
    for call in [
        ClientCall::ConnectionsList(EmptyParams {}),
        ClientCall::ConnectionsConnect(params(ConnectionLevel::Write)),
        ClientCall::ConnectionsSetLevel(params(ConnectionLevel::Read)),
        ClientCall::ConnectionsDisconnect(id()),
        ClientCall::ConnectionsCancel(id()),
    ] {
        assert!(check(Access::Agent, &call).is_err());
        assert!(check(Access::Token, &call).is_ok());
        assert!(matches!(
            Box::pin(crate::rpc::handle_from(&f.daemon, Access::Phone, call)).await,
            Err(Error::Refused(_))
        ));
    }
    let event = f.daemon.events.registry(RegistryEvent::Connections {
        tools: f.hub.tools(),
    });
    assert!(event.seq.is_none());
    let mut filter = crate::store::EventFilter {
        all: true,
        registry: true,
        ..Default::default()
    };
    assert!(!crate::events::matches(&filter, &event));
    filter.connections = true;
    assert!(crate::events::matches(&filter, &event));
}

#[tokio::test]
async fn the_level_and_rotated_grant_survive_a_restart_but_the_agent_bearer_does_not() {
    let f = Fixture::new().await;
    f.connect(ConnectionLevel::Read).await;
    let c = f.session(false).await;
    f.rpc(&c, "tools/list", "", false).await;
    let next = restart(&f);
    let resumed = next
        .open("same", "workspace", false)
        .await
        .unwrap()
        .remove(0);
    assert_ne!(resumed.token, c.token);
    let list = f.rpc(&resumed, "tools/list", "", false).await;
    assert_eq!(list["result"]["tools"].as_array().unwrap().len(), 1);
    assert_eq!(f.fake.refreshes.load(SeqCst), 2);
}

#[tokio::test]
async fn a_locked_keyring_does_not_lose_the_rotated_token() {
    let f = Fixture::new().await;
    f.connect(ConnectionLevel::Write).await;
    let c = f.session(false).await;
    let folder = f.daemon.paths.home.join("secrets");
    std::fs::rename(&folder, f.daemon.paths.home.join("old")).unwrap();
    std::fs::write(&folder, "blocked").unwrap();
    let result = f
        .post(
            &c,
            json!({"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"edit"}}),
        )
        .send()
        .await
        .unwrap();
    assert_eq!(result.status(), 200);
    assert_eq!(f.fake.refreshes.load(SeqCst), 1);
    assert_eq!(f.fake.writes.load(SeqCst), 1);
    std::fs::remove_file(&folder).unwrap();
    std::fs::rename(f.daemon.paths.home.join("old"), folder).unwrap();
    let after_crash = restart(&f);
    after_crash.restore().await.unwrap();
    assert_eq!(after_crash.tools()[0].status, Status::Expired);
    f.rpc(&c, "ping", "", false).await;
    let after_retry = restart(&f);
    after_retry.restore().await.unwrap();
    assert_eq!(after_retry.tools()[0].status, Status::On);
    let grant = vault::load(&f.hub.secrets, &f.hub.services[0].key())
        .unwrap()
        .unwrap();
    assert_eq!(serde_json::to_value(grant).unwrap()["refresh"], refresh(1));
}

/// Nothing can be read from the keyring nor written to it while this holds.
struct Locked {
    folder: std::path::PathBuf,
    aside: std::path::PathBuf,
}

fn lock(f: &Fixture) -> Locked {
    let folder = f.daemon.paths.home.join("secrets");
    let aside = f.daemon.paths.home.join("aside");
    std::fs::rename(&folder, &aside).unwrap();
    std::fs::write(&folder, "locked").unwrap();
    Locked { folder, aside }
}

impl Drop for Locked {
    fn drop(&mut self) {
        std::fs::remove_file(&self.folder).unwrap();
        std::fs::rename(&self.aside, &self.folder).unwrap();
    }
}

#[tokio::test]
async fn a_tool_that_only_reads_comes_back_so_whatever_became_of_its_sign_in() {
    let f = Fixture::new().await;
    f.connect(ConnectionLevel::Read).await;
    async fn known(hub: &Hub) -> (Status, ConnectionLevel) {
        hub.restore().await.unwrap();
        let tool = hub.tools().remove(0);
        (tool.status, tool.level)
    }
    let locked = lock(&f);
    let (off, read) = (Status::Off, ConnectionLevel::Read);
    assert_eq!(known(&restart(&f)).await, (off, read));
    drop(locked);

    let c = f.session(false).await;
    f.fake.refused.store(true, SeqCst);
    f.rpc(&c, "ping", "", false).await;
    let next = restart(&f);
    assert_eq!(known(&next).await, (Status::Expired, read));
    // Disconnected, it starts over.
    let disconnect = ClientCall::ConnectionsDisconnect(id());
    next.handle(disconnect).await.unwrap();
    assert_eq!(known(&restart(&f)).await, (off, ConnectionLevel::Write));
}

#[tokio::test]
async fn a_tool_is_connected_until_its_sign_in_is_erased() {
    let (f, c) = Fixture::online().await;
    f.rpc(&c, "ping", "", false).await;
    let disconnect = || f.hub.handle(ClientCall::ConnectionsDisconnect(id()));
    let locked = lock(&f);
    let said = disconnect().await.unwrap_err().to_string();
    assert!(
        said.starts_with("Could not erase the connection."),
        "{said}"
    );
    assert_eq!(f.hub.tools()[0].status, Status::On);
    assert!(f.rpc(&c, "ping", "", false).await["result"].is_object());
    drop(locked);
    disconnect().await.unwrap();
    assert_eq!(f.hub.tools()[0].status, Status::Off);
    let next = restart(&f);
    assert!(next.open("chat", "work", false).await.unwrap().is_empty());
}

#[tokio::test]
async fn a_silent_service_holds_up_no_session_and_a_tool_works_until_it_is_done_or_the_agent_leaves()
 {
    let f = Fixture::patient(Duration::from_secs(1)).await;
    f.connect(ConnectionLevel::Write).await;
    let c = f.session(false).await;
    f.rpc(&c, "ping", "", false).await;
    let silent = [
        ("initialize", "silent"),
        ("notifications/initialized", "silent"),
        ("tools/list", "silent"),
        ("tools/list", "mute"),
    ];
    let silent = silent.map(|(method, name)| f.request(&c, method, name).send());
    let slow = f.rpc(&c, "tools/call", "slow", false);
    let both = futures_util::future::join(futures_util::future::join_all(silent), slow);
    let (silent, slow) = tokio::time::timeout(Duration::from_secs(20), both)
        .await
        .unwrap();
    for answer in silent {
        assert_eq!(answer.unwrap().status(), StatusCode::BAD_GATEWAY);
    }
    assert!(slow["result"].is_object());

    let working = async |count: usize| {
        let reached = async {
            while f.fake.working.load(SeqCst) != count {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        };
        tokio::time::timeout(Duration::from_secs(5), reached)
            .await
            .unwrap();
    };
    working(0).await;
    let call = tokio::spawn(f.request(&c, "tools/call", "silent").send());
    working(1).await;
    call.abort();
    working(0).await;
}

const ORDERED: &str = r#"{"jsonrpc":"2.0", "id":1, "result":{"tools":[{"name":"page2","annotations":{"readOnlyHint":true},"inputSchema":{"properties":{"z":{},"a":{}}}},{"name":"edit"}]}}"#;

impl Fixture {
    async fn online() -> (Self, SessionConnection) {
        let f = Self::new().await;
        f.connect(ConnectionLevel::Write).await;
        let c = f.session(false).await;
        (f, c)
    }
    fn request(&self, c: &SessionConnection, method: &str, name: &str) -> reqwest::RequestBuilder {
        self.post(
            c,
            json!({"jsonrpc":"2.0","method":method,"id":1,"params":{"name":name}}),
        )
    }
}

#[tokio::test]
async fn one_rejection_replays_once_and_two_leave_the_agent_connected() {
    let (f, c) = Fixture::online().await;
    f.fake.failures.store(1, SeqCst);
    assert!(f.rpc(&c, "tools/call", "edit", false).await["result"].is_object());
    assert_eq!(f.fake.writes.load(SeqCst), 1);
    assert_eq!(f.fake.refreshes.load(SeqCst), 2);
    f.fake.failures.store(2, SeqCst);
    let result = f.rpc(&c, "tools/call", "edit", false).await;
    assert_eq!(result["result"]["isError"], true);
    assert_eq!(f.fake.requests.load(SeqCst), 4);
    let tool = f.hub.tools().remove(0);
    assert_eq!(tool.status, Status::On);
    assert_eq!(
        tool.error.as_deref(),
        result["result"]["content"][0]["text"].as_str()
    );
    assert!(tool.error.unwrap().contains("refused this request"));
    assert!(
        vault::load(&f.hub.secrets, &f.hub.services[0].key())
            .unwrap()
            .is_some()
    );
    f.fake.failures.store(2, SeqCst);
    assert!(
        f.rpc(&c, "ping", "", false).await["error"]["message"]
            .as_str()
            .unwrap()
            .contains("Settings")
    );
    let other = f.session(true).await;
    assert!(f.rpc(&other, "ping", "", false).await["result"].is_object());
    assert!(f.hub.tools()[0].error.is_none());
    assert_eq!(f.fake.refreshes.load(SeqCst), 4);
}

#[tokio::test]
async fn lost_sessions_have_the_exact_recovery_body_and_are_forgotten() {
    let (f, c) = Fixture::online().await;
    let init = json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{"capabilities":{"other":{}}}});
    f.post(&c, init).send().await.unwrap();
    for _ in 0..2 {
        let r = f
            .request(&c, "ping", "gone")
            .header("mcp-session-id", "sid")
            .send()
            .await
            .unwrap();
        assert_eq!(r.status(), 404);
        assert_eq!(
            r.text().await.unwrap(),
            r#"{"jsonrpc":"2.0","id":null,"error":{"code":-32001,"message":"Session not found"}}"#
        );
    }
    assert_eq!(f.fake.requests.load(SeqCst), 2);
}

#[tokio::test]
async fn a_large_attachment_reaches_the_tool() {
    let (f, c) = Fixture::online().await;
    assert_eq!(
        f.request(&c, "tools/call", &"a".repeat(3 * 1024 * 1024))
            .send()
            .await
            .unwrap()
            .status(),
        200
    );
}

#[tokio::test]
async fn write_uses_the_challenge_and_never_asks_for_every_server_scope() {
    let f = Fixture::new().await;
    for (challenge, expected) in [
        ("", None),
        (", scope=\"issues write\"", Some("issues write")),
    ] {
        *f.fake.scope.lock().unwrap() = challenge.into();
        let url = f.hub.connect("fake", ConnectionLevel::Write).await.unwrap();
        assert_eq!(
            pairs(url.split_once('?').unwrap().1)
                .get("scope")
                .map(String::as_str),
            expected
        );
    }
}

#[tokio::test]
async fn retry_advice_and_list_errors_reach_the_client() {
    let (f, c) = Fixture::online().await;
    let r = f.request(&c, "tools/call", "busy").send().await.unwrap();
    assert_eq!(r.status(), 429);
    for name in ["html", "large-error"] {
        let response = f.request(&c, "tools/call", name).send().await.unwrap();
        assert_eq!(response.status(), 400);
        assert_eq!(
            response.text().await.unwrap(),
            "The MCP service refused this request."
        );
    }
    assert_eq!(r.headers()["retry-after"], "8");
    assert_eq!(r.json::<Value>().await.unwrap()["error"]["message"], "busy");
    assert_eq!(
        f.rpc(&c, "tools/list", "list-error", false).await["error"]["code"],
        -32002
    );
}

#[tokio::test]
async fn schema_order_survives_filtering_and_unchanged_lists_are_identical() {
    let (f, c) = Fixture::online().await;
    let r = f.request(&c, "tools/list", "ordered").send().await.unwrap();
    assert_eq!(r.text().await.unwrap(), ORDERED);
    let c = f.session(true).await;
    let text = f
        .request(&c, "tools/list", "ordered")
        .send()
        .await
        .unwrap()
        .text()
        .await
        .unwrap();
    assert!(text.contains(r#""properties":{"z":{},"a":{}}"#));
    assert!(!text.contains("edit"));
}

#[tokio::test]
async fn rereading_the_first_page_keeps_known_reads_on_later_pages() {
    let (f, _) = Fixture::online().await;
    let c = f.session(true).await;
    f.rpc(&c, "tools/list", "ordered", false).await;
    f.rpc(&c, "tools/list", "", false).await;
    assert!(f.rpc(&c, "tools/call", "page2", false).await["result"].is_object());
}

#[tokio::test]
async fn read_only_accepts_logging_and_silently_drops_denied_notifications() {
    let (f, _) = Fixture::online().await;
    let c = f.session(true).await;
    assert!(f.rpc(&c, "logging/setLevel", "", false).await["result"].is_object());
    let r = f
        .post(
            &c,
            json!({"jsonrpc":"2.0","method":"notifications/unknown"}),
        )
        .send()
        .await
        .unwrap();
    assert_eq!(r.status(), 202);
    assert!(r.bytes().await.unwrap().is_empty());
}

#[tokio::test]
async fn usage_is_current_but_bursts_publish_only_once() {
    let (f, c) = Fixture::online().await;
    let mut events = f.daemon.events.subscribe();
    f.rpc(&c, "tools/call", "look", false).await;
    let first = f.hub.tools()[0].last_used.clone();
    tokio::time::sleep(Duration::from_millis(5)).await;
    f.rpc(&c, "tools/call", "look", false).await;
    assert_ne!(first, f.hub.tools()[0].last_used);
    assert_eq!(events.len(), 1);
    assert!(events.try_recv().is_ok());
}

fn restart(f: &Fixture) -> Arc<Hub> {
    let mut next = Hub::new(
        Arc::downgrade(&f.daemon),
        &f.daemon.paths,
        true,
        f.daemon.shutdown.clone(),
        f.hub.client.clone(),
    );
    Arc::get_mut(&mut next).unwrap().services = vec![Service::new((
        "fake",
        "Fake",
        "Testing",
        &format!("{}/mcp", f.fake.root),
    ))];

    next
}

#[tokio::test]
async fn startup_retries_an_unreadable_store_at_most_once_a_minute() {
    let (f, _) = Fixture::online().await;
    let first = restart(&f);
    assert_eq!(first.open("first", "work", false).await.unwrap().len(), 1);
    assert_eq!(first.renewals.load(SeqCst), 0);
    for list in [true, false] {
        let folder = f.daemon.paths.home.join("secrets");
        let hidden = f.daemon.paths.home.join("hidden");
        std::fs::rename(&folder, &hidden).unwrap();
        let next = restart(&f);
        let call = || next.handle(ClientCall::ConnectionsList(EmptyParams {}));
        assert_eq!(call().await.unwrap().tools[0].status, Status::Off);
        std::fs::rename(&hidden, &folder).unwrap();
        assert!(next.open("test", "work", false).await.unwrap().is_empty());
        next.services[0].state.lock().unwrap().last_probe =
            Some(Instant::now() - Duration::from_secs(61));
        if list {
            assert_eq!(call().await.unwrap().tools[0].status, Status::On);
        } else {
            assert_eq!(next.open("test", "work", false).await.unwrap().len(), 1);
        }
        assert_eq!(next.renewals.load(SeqCst), 1);
    }
}

#[tokio::test]
async fn a_disconnected_service_explains_how_to_continue_without_starting_agent_auth() {
    let (f, c) = Fixture::online().await;
    f.hub
        .handle(ClientCall::ConnectionsDisconnect(id()))
        .await
        .unwrap();
    let reply = f.rpc(&c, "tools/call", "look", false).await;
    assert_eq!(reply["result"]["isError"], true);
    assert!(
        reply["result"]["content"][0]["text"]
            .as_str()
            .unwrap()
            .contains("Fake is signed out")
    );
    let mut wrong = c.clone();
    wrong.token = oauth::random();
    let r = f.request(&wrong, "ping", "").send().await.unwrap();
    assert_eq!(r.status(), 403);
    assert!(!r.headers().contains_key("www-authenticate"));
}

#[tokio::test]
async fn a_token_endpoint_error_other_than_invalid_grant_keeps_the_grant() {
    let (f, c) = Fixture::online().await;
    f.fake.temporary.store(true, SeqCst);
    assert_eq!(
        f.request(&c, "ping", "").send().await.unwrap().status(),
        502
    );
    assert_eq!(f.hub.tools()[0].status, Status::On);
    assert!(f.rpc(&c, "ping", "", false).await["result"].is_object());
}

#[tokio::test]
async fn requests_keep_their_bytes_even_when_replayed() {
    let (f, c) = Fixture::online().await;
    let raw = r#"{ "jsonrpc":"2.0","method":"tools/call","params":{"name":"look","arguments":{"z":1234567890123456789012345,"a":2}}, "id":1 }"#;
    f.fake.failures.store(1, SeqCst);
    let response = f
        .client
        .post(&c.url)
        .bearer_auth(&c.token)
        .header("content-type", "application/json")
        .body(raw)
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 200);
    let bodies = f.fake.received.lock().unwrap();
    assert_eq!(bodies.len(), 2);
    for body in bodies.iter() {
        assert_eq!(body.as_ref(), raw.as_bytes())
    }
}
