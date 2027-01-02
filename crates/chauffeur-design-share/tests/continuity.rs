use chauffeur_protocol::{client::CommentAuthor, workspace_share::SharedNote};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use chauffeur_design_share::mail::{Email, Mailer};
use chauffeur_design_share::{Auth, Config, Policies, Service, data_paths, store::Store};

use chauffeur_protocol::design_share::{
    FromDaemon, SHARE_PROTOCOL_VERSION, ShareSnapshot, ShareStatus, ToDaemon,
};

use futures_util::{SinkExt, StreamExt};
use serde_json::json;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;

struct Server {
    service: Arc<Service>,
    dir: tempfile::TempDir,
    base: String,
    sent: Arc<Mutex<Vec<Email>>>,
    http: reqwest::Client,
}

fn service_on(
    dir: &std::path::Path,
    sent: Arc<Mutex<Vec<Email>>>,
    mb: Option<u64>,
    daily: Option<u32>,
) -> Arc<Service> {
    let (db, files) = data_paths(dir);
    Service::with_policies(
        Store::open(&db).unwrap(),
        files,
        Auth::InsecureDev,
        Config {
            public_url: "https://share.example".into(),
            workspace_url: None,
            cookie_domain: None,
            member_domain: Some("example.com".into()),
            site_url: None,
            session_key: Some([3; 32]),
            web_client_id: None,
            web_dir: None,
            secure_cookies: false,
            mailer: Mailer::Memory(sent),
        },
        Policies {
            contact: Some("contact@example.org".into()),
            outside_storage_mb: mb,
            outside_invitations_per_day: daily,
            ..Default::default()
        },
    )
}

async fn server(mb: Option<u64>, daily: Option<u32>) -> Server {
    let dir = tempfile::tempdir().unwrap();
    let sent = Arc::new(Mutex::new(Vec::new()));
    let service = service_on(dir.path(), sent.clone(), mb, daily);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let router = service.router();
    tokio::spawn(async move {
        axum::serve(
            chauffeur_design_share::meter::MeteredListener(listener),
            router
                .into_make_service_with_connect_info::<chauffeur_design_share::meter::MeterHandle>(
                ),
        )
        .await
        .unwrap()
    });
    Server {
        service,
        dir,
        base,
        sent,
        http: reqwest::Client::new(),
    }
}

impl Server {
    fn sent(&self) -> Vec<Email> {
        self.sent.lock().unwrap().drain(..).collect()
    }
    async fn share(&self, owner: &str, body: serde_json::Value) -> ShareStatus {
        let r = self
            .http
            .post(format!("{}/v1/shares", self.base))
            .bearer_auth(format!("dev:{owner}"))
            .json(&body)
            .send()
            .await
            .unwrap();
        assert!(r.status().is_success(), "{}", r.status());
        r.json().await.unwrap()
    }
    async fn put(&self, owner: &str, id: &str, path: &str, body: Vec<u8>) -> u16 {
        self.http
            .put(format!("{}/v1/shares/{id}/files/{path}", self.base))
            .bearer_auth(format!("dev:{owner}"))
            .body(body)
            .send()
            .await
            .unwrap()
            .status()
            .as_u16()
    }
    async fn cookie(&self, email: &str) -> String {
        let r = self
            .http
            .post(format!("{}/v1/session", self.base))
            .json(&json!({"id_token": format!("dev:{email}")}))
            .send()
            .await
            .unwrap();
        assert_eq!(r.status(), 200);
        cookie_of(&r)
    }
    async fn snapshot(&self, id: &str, cookie: &str) -> ShareSnapshot {
        self.http
            .get(format!("{}/v1/shares/{id}/snapshot", self.base))
            .header("cookie", cookie)
            .send()
            .await
            .unwrap()
            .error_for_status()
            .unwrap()
            .json()
            .await
            .unwrap()
    }
    async fn sign_out(&self, cookie: &str) -> u16 {
        self.http
            .delete(format!("{}/v1/session", self.base))
            .header("cookie", cookie)
            .send()
            .await
            .unwrap()
            .status()
            .as_u16()
    }
    fn admin(&self, args: &[&str]) -> std::process::Output {
        std::process::Command::new(env!("CARGO_BIN_EXE_chauffeur-design-share"))
            .arg("--data")
            .arg(self.dir.path())
            .args(args)
            .output()
            .unwrap()
    }
}

fn cookie_of(r: &reqwest::Response) -> String {
    r.headers()["set-cookie"]
        .to_str()
        .unwrap()
        .split(';')
        .next()
        .unwrap()
        .to_string()
}

fn first_screen(snapshot: &ShareSnapshot) -> String {
    snapshot
        .canvas
        .pages
        .iter()
        .flat_map(|p| p.sections.iter().flat_map(|s| &s.screens))
        .chain(&snapshot.canvas.unsorted)
        .find_map(|s| s.url.clone())
        .expect("a screen with a URL")
}

type Socket =
    tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

async fn connect(url: &str, headers: &[(&'static str, String)]) -> Socket {
    let mut request = url.into_client_request().unwrap();
    for (name, value) in headers {
        request.headers_mut().insert(*name, value.parse().unwrap());
    }
    tokio_tungstenite::connect_async(request).await.unwrap().0
}

fn say<T: serde::Serialize>(m: &T) -> Message {
    Message::Text(serde_json::to_string(m).unwrap().into())
}

#[tokio::test(flavor = "multi_thread")]
async fn screens_still_load_after_signing_out_and_in_again() {
    let s = server(None, None).await;
    let share = s
        .share(
            "owner@example.com",
            json!({"reviewers":["reader@example.com"]}),
        )
        .await;
    assert_eq!(
        s.put(
            "owner@example.com",
            &share.id,
            "home.html",
            b"<p>home</p>".to_vec()
        )
        .await,
        204
    );
    let get = |url: String| s.http.get(format!("{}{url}", s.base)).send();
    let cookie = s.cookie("reader@example.com").await;
    let before = first_screen(&s.snapshot(&share.id, &cookie).await);
    assert_eq!(s.sign_out(&cookie).await, 204);
    assert_eq!(get(before).await.unwrap().status(), 401);
    let again = s.cookie("reader@example.com").await;
    let after = first_screen(&s.snapshot(&share.id, &again).await);
    assert_eq!(get(after).await.unwrap().status(), 200);
    let again_canvas = s.snapshot(&share.id, &again).await;
    let third = get(first_screen(&again_canvas)).await.unwrap().status();
    assert_eq!(third, 200);
}

#[tokio::test(flavor = "multi_thread")]
async fn blocking_closes_every_open_socket_of_the_account() {
    let s = server(None, None).await;
    let owner = "stranger@gmail.com";
    let share = s
        .share(owner, json!({"reviewers":["guest@example.org"]}))
        .await;
    let ws = s.base.replace("http", "ws");
    let bearer = [("authorization", format!("Bearer dev:{owner}"))];
    let hello = || {
        say(&FromDaemon::Hello {
            id_token: format!("dev:{owner}"),
            version: SHARE_PROTOCOL_VERSION,
        })
    };
    let mut daemon = connect(&format!("{ws}/v1/shares/{}/daemon", share.id), &bearer).await;
    daemon.send(hello()).await.unwrap();
    let mut mentions = connect(&format!("{ws}/v1/mentions/daemon"), &bearer).await;
    mentions.send(hello()).await.unwrap();
    let guest = s.cookie("guest@example.org").await;
    let page = connect(
        &format!("{ws}/v1/shares/{}/reviewer", share.id),
        &[("cookie", guest)],
    )
    .await;
    tokio::time::sleep(Duration::from_millis(300)).await;

    assert!(s.admin(&["block", owner]).status.success());
    assert!(
        String::from_utf8(s.admin(&["blocked"]).stdout)
            .unwrap()
            .contains(owner)
    );

    let ended = |mut socket: Socket| async move {
        tokio::time::timeout(Duration::from_secs(5), async {
            while let Some(Ok(m)) = socket.next().await {
                if matches!(m, Message::Close(_)) {
                    break;
                }
            }
        })
        .await
        .is_ok()
    };
    let (a, b, c) = tokio::join!(ended(daemon), ended(page), ended(mentions));
    let mut other = connect(&format!("{ws}/v1/shares/{}/daemon", share.id), &[]).await;
    other
        .send(say(&FromDaemon::Hello {
            id_token: "dev:guest@example.org".into(),
            version: SHARE_PROTOCOL_VERSION,
        }))
        .await
        .unwrap();
    let reply = other.next().await.unwrap().unwrap().into_text().unwrap();
    assert!(!reply.contains("share_stopped"));
    let mut again = connect(&format!("{ws}/v1/mentions/daemon"), &bearer).await;
    again.send(hello()).await.unwrap();
    let reply = again.next().await.unwrap().unwrap().into_text().unwrap();
    assert!(reply.contains("blocked"));
    assert!(a && b && c);
    assert_eq!(s.service.store.open_shares(owner).unwrap().0, 0);
    let mut daemon = connect(&format!("{ws}/v1/shares/{}/daemon", share.id), &bearer).await;
    daemon.send(hello()).await.unwrap();
    if let Some(Ok(Message::Text(t))) = daemon.next().await {
        assert!(matches!(
            serde_json::from_str(&t).unwrap(),
            ToDaemon::Refused { .. }
        ));
    } else {
        panic!("expected a refusal")
    }
}
#[tokio::test(flavor = "multi_thread")]
async fn old_cookies_and_pending_sign_in_links_after_a_sign_out() {
    let s = server(None, None).await;
    let share = s
        .share(
            "owner@gmail.com",
            json!({"reviewers":["guest@example.org"]}),
        )
        .await;
    s.sent();
    let cookie = s.cookie("guest@example.org").await;
    s.http
        .post(format!("{}/v1/shares/{}/sign-in-link", s.base, share.id))
        .json(&json!({"email":"guest@example.org"}))
        .send()
        .await
        .unwrap();
    common::wait_for_mail(&s.sent, 1).await;
    let mail = s.sent().pop().unwrap();
    let at = mail.text.find("#sign-in=").unwrap() + "#sign-in=".len();
    let token: String = mail.text[at..]
        .chars()
        .take_while(char::is_ascii_hexdigit)
        .collect();
    assert_eq!(s.sign_out(&cookie).await, 204);
    let r = s
        .http
        .post(format!("{}/v1/session/link", s.base))
        .json(&json!({"token": token}))
        .send()
        .await
        .unwrap();
    assert!(!r.status().is_success());
}
#[tokio::test(flavor = "multi_thread")]
async fn the_listing_carries_no_terminal_control_of_the_reader() {
    let s = server(None, None).await;
    let share = s
        .share(
            "owner@gmail.com",
            json!({"reviewers":["guest@example.org"]}),
        )
        .await;
    let cookie = s.cookie("guest@example.org").await;
    let note = "a\u{1b}[31mrouge\nligne\r\u{7}\u{7f}\u{9b}31mC1\u{202e}txt.exe\u{2028}sep";
    let r = s
        .http
        .post(format!("{}/v1/shares/{}/report", s.base, share.id))
        .header("cookie", cookie)
        .json(&json!({"reason":"other","note": note}))
        .send()
        .await
        .unwrap();
    assert_eq!(r.status(), 204);
    let out = String::from_utf8(s.admin(&["reports"]).stdout).unwrap();
    let raw: Vec<String> = out
        .trim_end()
        .chars()
        .filter(|c| c.is_control() || matches!(*c, '\u{202a}'..='\u{202e}' | '\u{2028}' | '\u{2029}' | '\u{2066}'..='\u{2069}'))
        .map(|c| format!("U+{:04X}", c as u32))
        .collect();
    assert!(raw.is_empty());
}
#[tokio::test(flavor = "multi_thread")]
async fn over_the_allowance_a_workspace_can_still_shrink() {
    let dir = tempfile::tempdir().unwrap();
    let sent = Arc::new(Mutex::new(Vec::new()));
    let note = |path: &str, n: usize| SharedNote {
        path: path.into(),
        text: "x".repeat(n),
        modified_ms: 1,
    };
    let owner = CommentAuthor {
        name: "S".into(),
        email: "stranger@gmail.com".into(),
    };
    {
        let service = service_on(dir.path(), sent.clone(), None, None);
        service
            .store
            .create_workspace_share("ab", &owner, "t", &[], None, 1)
            .unwrap();
        service
            .store
            .change_workspace_notes(
                "ab",
                &[
                    note("a.md", 900_000),
                    note("b.md", 900_000),
                    note("c.md", 900_000),
                ],
                &[],
            )
            .unwrap();
    }
    let service = service_on(dir.path(), sent, Some(1), None);
    let gone = service
        .store
        .change_workspace_notes("ab", &[], &["b.md".into()]);
    let shorter = service
        .store
        .change_workspace_notes("ab", &[note("a.md", 899_000)], &[]);
    assert!(gone.is_ok() && shorter.is_ok());
}
#[tokio::test(flavor = "multi_thread")]
async fn a_reconnection_at_the_limit_never_truncates_what_guests_read() {
    use chauffeur_protocol::events::{ChatEvent, Event, EventEnvelope};
    let dir = tempfile::tempdir().unwrap();
    let sent = Arc::new(Mutex::new(Vec::new()));
    let owner = CommentAuthor {
        name: "S".into(),
        email: "stranger@gmail.com".into(),
    };
    let event = |seq: i64| EventEnvelope {
        seq: Some(seq),
        ts: "2027-01-01T10:00:00Z".into(),
        event: Event::Chat {
            workspace_id: "w".into(),
            chat_id: "c".into(),
            event: ChatEvent::AssistantText {
                message_id: seq.to_string(),
                text: "x".repeat(100_000),
                parent_tool_use_id: None,
            },
        },
    };
    let part = |from: i64, to: i64| (from..to).map(event).collect::<Vec<_>>();
    {
        let service = service_on(dir.path(), sent.clone(), None, None);
        service
            .store
            .create_workspace_share("ab", &owner, "t", &[], None, 1)
            .unwrap();
        service
            .store
            .replace_chat_events("ab", "c", &part(0, 4))
            .unwrap();
        for i in 1..3 {
            service
                .store
                .add_chat_events("ab", "c", &part(4 * i, 4 * i + 4))
                .unwrap();
        }
    }
    {
        let near = service_on(dir.path(), sent.clone(), Some(2), None);
        near.store
            .replace_chat_events("ab", "c", &part(0, 4))
            .unwrap();
        assert_eq!(near.store.chat_events("ab", "c").unwrap().len(), 12);
    }
    let service = service_on(dir.path(), sent, Some(1), None);

    let before = service.store.chat_events("ab", "c").unwrap().len();
    let _a = service
        .store
        .replace_chat_events("ab", "c", &part(0, 4))
        .is_ok();
    let _b = service
        .store
        .add_chat_events("ab", "c", &part(4, 8))
        .is_ok();
    let _c = service
        .store
        .add_chat_events("ab", "c", &part(8, 12))
        .is_ok();
    assert!(_a && _b && _c);
    assert!(
        service
            .store
            .replace_chat_events("ab", "other", &part(0, 1))
            .is_err()
    );
    assert!(
        service
            .store
            .add_chat_events("ab", "c", &part(12, 13))
            .is_err()
    );
    let after = service.store.chat_events("ab", "c").unwrap().len();
    assert_eq!(before, after);
}

#[tokio::test]
async fn a_full_workspace_can_reconnect_and_shorten_a_note() {
    use chauffeur_protocol::workspace_share::{
        FromWorkspaceDaemon as D, Guest, GuestRole, ToWorkspaceDaemon as S,
        WORKSPACE_SHARE_PROTOCOL_VERSION, WorkspaceShareSnapshot,
    };
    async fn receive(socket: &mut Socket) -> S {
        loop {
            if let Message::Text(body) = tokio::time::timeout(Duration::from_secs(3), socket.next())
                .await
                .unwrap()
                .unwrap()
                .unwrap()
            {
                return serde_json::from_str(&body).unwrap();
            }
        }
    }
    let dir = tempfile::tempdir().unwrap();
    let owner = CommentAuthor {
        name: "Reader".into(),
        email: "reader@example.org".into(),
    };
    let note = |path: &str, size| SharedNote {
        path: path.into(),
        text: "a".repeat(size),
        modified_ms: 1,
    };
    let sent = Arc::new(Mutex::new(Vec::new()));
    {
        let s = service_on(dir.path(), sent.clone(), None, None);
        let guests = [Guest {
            email: "guest@example.org".into(),
            role: GuestRole::Suggest,
        }];
        for id in ["ab", "cd"] {
            s.store
                .create_workspace_share(id, &owner, "t", &guests, None, 1)
                .unwrap();
        }
        s.store
            .change_workspace_notes("ab", &[note("a.md", 600_000), note("b.md", 600_000)], &[])
            .unwrap();
    }
    let s = service_on(dir.path(), sent.clone(), Some(1), None);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("ws://{}", listener.local_addr().unwrap());
    let router = s.router();
    tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    let open = |id: &'static str| {
        let url = format!("{base}/v1/workspace-shares/{id}/daemon");
        async move {
            let mut socket = connect(&url, &[]).await;
            socket
                .send(say(&D::Hello {
                    id_token: "dev:reader@example.org".into(),
                    version: WORKSPACE_SHARE_PROTOCOL_VERSION,
                    revision: 0,
                }))
                .await
                .unwrap();
            socket
        }
    };
    let mut new = open("cd").await;
    assert!(
        matches!(receive(&mut new).await,S::Refused{reason} if reason.contains("shared storage is full"))
    );
    let mut existing = open("ab").await;
    assert!(matches!(receive(&mut existing).await, S::Welcome { .. }));
    // All of them first, as a daemon does, then the one that changes.
    for changed in [
        vec![note("a.md", 500_000), note("b.md", 600_000)],
        vec![note("a.md", 650_000)],
    ] {
        existing
            .send(say(&D::Notes {
                changed,
                removed: vec![],
            }))
            .await
            .unwrap();
    }
    assert!(
        matches!(receive(&mut existing).await,S::Refused{reason} if reason.contains("shared storage is full"))
    );
    let reader = Server {
        service: s,
        dir,
        sent,
        http: reqwest::Client::new(),
        base: base.replace("ws://", "http://"),
    };
    let cookie = reader.cookie("guest@example.org").await;
    let snapshot: WorkspaceShareSnapshot = reader
        .http
        .get(format!("{}/v1/workspace-shares/ab/snapshot", reader.base))
        .header("cookie", cookie)
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    let notes = snapshot.notes;
    assert_eq!(notes.len(), 2);
    for n in notes {
        assert_eq!(
            n.text.len(),
            if n.path == "a.md" { 500_000 } else { 600_000 }
        );
    }
}

#[tokio::test]
async fn idle_workspaces_leave_room_for_the_next_author() {
    use chauffeur_protocol::workspace_share::{
        FromWorkspaceDaemon as D, ToWorkspaceDaemon as S, WORKSPACE_SHARE_PROTOCOL_VERSION,
    };
    let s = server(None, None).await;
    let mut held = Vec::new();
    for i in 0..5 {
        let id = format!("ab{i}");
        let email = format!("reader{i}@example.org");
        let owner = CommentAuthor {
            name: "Owner".into(),
            email: email.clone(),
        };
        s.service
            .store
            .create_workspace_share(&id, &owner, "t", &[], None, 1)
            .unwrap();
        let url = format!(
            "{}/v1/workspace-shares/{id}/daemon",
            s.base.replace("http", "ws")
        );
        let mut socket = connect(&url, &[("authorization", format!("Bearer dev:{email}"))]).await;
        socket
            .send(say(&D::Hello {
                id_token: format!("dev:{email}"),
                version: WORKSPACE_SHARE_PROTOCOL_VERSION,
                revision: 0,
            }))
            .await
            .unwrap();
        let welcome = socket.next().await.unwrap().unwrap();
        assert!(matches!(
            serde_json::from_str::<S>(welcome.to_text().unwrap()).unwrap(),
            S::Welcome { .. }
        ));
        held.push(socket);
    }
    let email = "next@example.org";
    let share = s.share(email, json!({})).await;
    assert_eq!(
        s.put(email, &share.id, "small.html", b"<p>small</p>".to_vec())
            .await,
        204
    );
}

#[tokio::test]
async fn a_hosted_manifest_has_its_own_limit() {
    let s = server(None, None).await;
    let email = "owner@example.org";
    let share = s.share(email, json!({})).await;
    let response = s
        .http
        .put(format!(
            "{}/v1/shares/{}/files/canvas.json",
            s.base, share.id
        ))
        .bearer_auth(format!("dev:{email}"))
        .body(vec![32; 1024 * 1024 + 1])
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 413);
    assert!(response.text().await.unwrap().contains("canvas.json"));
    assert_eq!(
        s.put(email, &share.id, "page.html", vec![32; 1024 * 1024 + 1])
            .await,
        204
    );
}

#[tokio::test]
async fn a_comment_refusal_reaches_both_writers() {
    async fn until(socket: &mut Socket, kind: &str) -> serde_json::Value {
        tokio::time::timeout(Duration::from_secs(3), async {
            while let Some(Ok(message)) = socket.next().await {
                if let Message::Text(body) = message {
                    let v: serde_json::Value = serde_json::from_str(&body).unwrap();
                    if v["type"] == kind {
                        return v;
                    }
                }
            }
            panic!("missing {kind}")
        })
        .await
        .unwrap()
    }
    let s = server(Some(1), None).await;
    let owner = "owner@example.org";
    let share = s
        .share(owner, json!({"reviewers":["guest@example.org"]}))
        .await;
    let id = share.id;
    assert_eq!(
        s.put(owner, &id, "page.html", vec![32; 1024 * 1024]).await,
        204
    );
    let base = format!("{}/v1/shares/{id}", s.base.replace("http", "ws"));
    let mut page = connect(
        &format!("{base}/reviewer"),
        &[("cookie", s.cookie("guest@example.org").await)],
    )
    .await;
    until(&mut page, "snapshot").await;
    page.send(say(
        &json!({"type":"add","screen":"page.html","text":"Hello"}),
    ))
    .await
    .unwrap();
    assert!(
        until(&mut page, "error").await["reason"]
            .as_str()
            .unwrap()
            .contains("full")
    );
    let mut daemon = connect(&format!("{base}/daemon"), &[]).await;
    daemon
        .send(say(&FromDaemon::Hello {
            id_token: format!("dev:{owner}"),
            version: SHARE_PROTOCOL_VERSION,
        }))
        .await
        .unwrap();
    until(&mut daemon, "welcome").await;
    daemon.send(say(&json!({"type":"comments","comments":[{"id":"c","screen":"page.html","text":"Hello","at":1,"author":{"name":"Owner","email":owner}}]}))).await.unwrap();
    assert!(
        until(&mut daemon, "refused").await["reason"]
            .as_str()
            .unwrap()
            .contains("full")
    );
}
mod common;
