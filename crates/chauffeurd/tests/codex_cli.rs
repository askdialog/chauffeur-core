//! Updating the Codex CLI from Chauffeur (`codex.status`, `codex.update`), against a fake `codex`
//! whose `update` changes the version it reports, a fake `npm` that reinstalls it
//! (`codex.reinstall`), and a fake npm registry.

use std::collections::BTreeMap;
use std::os::unix::fs::PermissionsExt;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use chauffeur_protocol::client::{ClientCall, CodexCliStatus};
use chauffeur_protocol::events::{Event, RegistryEvent};
use chauffeurd::{Daemon, paths::Paths, rpc};
use serde_json::{Value, json};

const FAKE_CODEX: &str = r#"#!/bin/sh
# An npm install cut short leaves a `codex` whose platform binary is missing.
[ -f "$FAKE_CODEX_DIR/broken" ] && { echo "Error: Missing optional dependency @openai/codex-darwin-arm64" >&2; exit 1; }
case "$1" in
  --version) echo "codex-cli $(cat "$FAKE_CODEX_DIR/version")" ;;
  update)
    [ -f "$FAKE_CODEX_DIR/slow" ] && sleep 1
    if [ -f "$FAKE_CODEX_DIR/fail" ]; then
      echo "Updating Codex via \`npm install -g @openai/codex\`..."
      echo "npm ERR! code EACCES" >&2
      exit 1
    fi
    [ "$CODEX_NON_INTERACTIVE" = 1 ] || exit 3
    [ -f "$FAKE_CODEX_DIR/update-breaks" ] && touch "$FAKE_CODEX_DIR/broken"
    echo "0.172.0" > "$FAKE_CODEX_DIR/version" ;;
  *) exit 2 ;;
esac
"#;

/// npm's global folder is `$FAKE_CODEX_DIR/npm-root`; its install mends Codex unless the
/// download is cut again (`cut`), which npm still ends well.
const FAKE_NPM: &str = r#"#!/bin/sh
case "$*" in
  "root -g") echo "$FAKE_CODEX_DIR/npm-root" ;;
  "install -g @openai/codex@latest")
    [ -f "$FAKE_CODEX_DIR/slow" ] && sleep 1
    [ -f "$FAKE_CODEX_DIR/cut" ] || rm -f "$FAKE_CODEX_DIR/broken"
    echo "0.172.0" > "$FAKE_CODEX_DIR/version"
    echo "changed 1 package in 20s" ;;
  *) exit 2 ;;
esac
"#;

struct Fixture {
    _root: tempfile::TempDir,
    fake: PathBuf,
    daemon: Arc<Daemon>,
}

impl Fixture {
    async fn new() -> Self {
        let root = tempfile::tempdir().unwrap();
        let home = root.path().join("home");
        let bin = root.path().join("bin");
        let fake = root.path().join("fake");
        for dir in [&home, &bin, &fake] {
            std::fs::create_dir_all(dir).unwrap();
        }
        std::fs::write(home.join("settings.toml"), "linear_enabled = false\n").unwrap();
        for (name, script) in [("codex", FAKE_CODEX), ("npm", FAKE_NPM)] {
            let path = bin.join(name);
            std::fs::write(&path, script).unwrap();
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        // Codex was installed with npm.
        std::fs::create_dir_all(fake.join("npm-root/@openai/codex")).unwrap();
        std::fs::write(fake.join("version"), "0.167.0\n").unwrap();
        let daemon = Daemon::open(Paths::new(
            home,
            root.path().join("workspaces"),
            root.path().join("repos"),
        ))
        .unwrap();
        daemon.shell_env.set_vars(BTreeMap::from([
            ("PATH".into(), format!("{}:/usr/bin:/bin", bin.display())),
            ("FAKE_CODEX_DIR".into(), fake.display().to_string()),
        ]));
        daemon.codex_cli.set_latest_url(&npm_registry().await);
        Self {
            _root: root,
            fake,
            daemon,
        }
    }

    async fn call(&self, method: &str) -> chauffeurd::Result<CodexCliStatus> {
        let call: ClientCall =
            serde_json::from_value(json!({ "method": method, "params": {} })).unwrap();
        let result = rpc::handle(&self.daemon, call).await?;
        Ok(serde_json::from_value(result).unwrap())
    }

    /// The status once the update under way ended.
    async fn after_update(&self) -> CodexCliStatus {
        for _ in 0..100 {
            let status = self.call("codex.status").await.unwrap();
            if !status.updating {
                return status;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        panic!("the update never ended");
    }
}

/// Answers npm's `@openai/codex/latest` with 0.172.0.
async fn npm_registry() -> String {
    async fn latest() -> axum::Json<Value> {
        axum::Json(json!({ "name": "@openai/codex", "version": "0.172.0" }))
    }
    let app = axum::Router::new().route("/@openai/codex/latest", axum::routing::get(latest));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    format!("http://{address}/@openai/codex/latest")
}

#[tokio::test(flavor = "multi_thread")]
async fn codex_is_updated_from_chauffeur_to_the_latest_version() {
    let f = Fixture::new().await;
    let status = f.call("codex.status").await.unwrap();
    assert!(
        status
            .path
            .as_deref()
            .is_some_and(|path| path.ends_with("/bin/codex"))
    );
    assert_eq!(status.version.as_deref(), Some("0.167.0"));
    assert_eq!(status.latest.as_deref(), Some("0.172.0"));
    assert!(!status.updating);

    std::fs::write(f.fake.join("slow"), "").unwrap();
    let mut events = f.daemon.events.subscribe();
    let started = f.call("codex.update").await.unwrap();
    assert!(started.updating);
    // One update at a time.
    let again = f.call("codex.update").await;
    assert!(
        matches!(again, Err(chauffeurd::Error::Conflict(_))),
        "{again:?}"
    );

    let done = f.after_update().await;
    assert_eq!(done.version.as_deref(), Some("0.172.0"));
    assert_eq!(done.error, None);
    assert!(matches!(
        events.try_recv().unwrap().event,
        Event::Registry {
            event: RegistryEvent::ModelsChanged
        }
    ));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_failed_update_says_why_with_the_end_of_its_output() {
    let f = Fixture::new().await;
    std::fs::write(f.fake.join("fail"), "").unwrap();
    f.call("codex.update").await.unwrap();
    let failed = f.after_update().await;
    assert_eq!(failed.version.as_deref(), Some("0.167.0"));
    let error = failed.error.expect("the failure is kept");
    assert!(error.contains("npm ERR! code EACCES"), "{error}");

    // Tried again once fixed: the failure goes.
    std::fs::remove_file(f.fake.join("fail")).unwrap();
    f.call("codex.update").await.unwrap();
    let done = f.after_update().await;
    assert_eq!(done.version.as_deref(), Some("0.172.0"));
    assert_eq!(done.error, None);
}

#[tokio::test(flavor = "multi_thread")]
async fn without_codex_there_is_nothing_to_update() {
    let f = Fixture::new().await;
    f.daemon
        .shell_env
        .set_vars(BTreeMap::from([("PATH".into(), "/usr/bin:/bin".into())]));
    let status = f.call("codex.status").await.unwrap();
    assert_eq!(status.path, None);
    assert_eq!(status.version, None);
    let refused = f.call("codex.update").await;
    assert!(
        matches!(refused, Err(chauffeurd::Error::BadRequest(_))),
        "{refused:?}"
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn reading_an_externally_updated_codex_replaces_the_cached_catalog() {
    let f = Fixture::new().await;
    let script = f.fake.join("sidecar");
    std::fs::write(&script, r#"#!/usr/bin/env python3
import json, pathlib, sys
for line in sys.stdin:
    call = json.loads(line)
    version = pathlib.Path(__file__).with_name("version").read_text().strip()
    model = dict(id=version, name=version, description="", efforts=[], supports_fast=False, is_default=True)
    print(json.dumps(dict(jsonrpc="2.0", id=call["id"], result=dict(models=[model]))), flush=True)
"#).unwrap();
    std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();
    f.daemon.chats.sidecar.use_binary(script);
    let catalog = || async {
        f.daemon
            .models
            .list(&f.daemon, false)
            .await
            .into_iter()
            .find(|listed| listed.agent == chauffeur_protocol::model::AgentKind::Codex)
            .unwrap()
            .models[0]
            .id
            .clone()
    };
    assert_eq!(catalog().await, "0.167.0");
    std::fs::write(f.fake.join("version"), "0.172.0").unwrap();
    assert_eq!(
        f.call("codex.status").await.unwrap().version.as_deref(),
        Some("0.172.0")
    );
    assert_eq!(catalog().await, "0.172.0");
}

#[tokio::test(flavor = "multi_thread")]
async fn scheduled_codex_updates_default_on_and_respect_the_saved_preference() {
    let f = Fixture::new().await;
    assert!(f.daemon.settings.get().codex_auto_update);
    f.daemon.codex_cli.check_for_update(&f.daemon).await;
    assert_eq!(f.after_update().await.version.as_deref(), Some("0.172.0"));

    let call = serde_json::from_value(json!({
        "method": "settings.set", "params": { "codex_auto_update": false }
    }))
    .unwrap();
    rpc::handle(&f.daemon, call).await.unwrap();
    std::fs::write(f.fake.join("version"), "0.167.0").unwrap();
    f.daemon.codex_cli.check_for_update(&f.daemon).await;
    assert_eq!(f.after_update().await.version.as_deref(), Some("0.167.0"));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_codex_npm_left_broken_is_reinstalled_from_chauffeur() {
    let f = Fixture::new().await;
    assert!(!f.daemon.codex_cli.broken(&f.daemon).await);
    std::fs::write(f.fake.join("broken"), "").unwrap();
    assert!(f.daemon.codex_cli.broken(&f.daemon).await);
    assert_eq!(f.call("codex.status").await.unwrap().version, None);

    std::fs::write(f.fake.join("slow"), "").unwrap();
    let started = f.call("codex.reinstall").await.unwrap();
    assert!(started.updating);
    // One update or reinstall at a time.
    let again = f.call("codex.update").await;
    assert!(
        matches!(again, Err(chauffeurd::Error::Conflict(_))),
        "{again:?}"
    );

    let done = f.after_update().await;
    assert_eq!(done.error, None);
    assert_eq!(done.version.as_deref(), Some("0.172.0"));
    assert!(!f.daemon.codex_cli.broken(&f.daemon).await);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_reinstall_that_npm_cut_again_says_codex_still_does_not_run() {
    let f = Fixture::new().await;
    std::fs::write(f.fake.join("broken"), "").unwrap();
    std::fs::write(f.fake.join("cut"), "").unwrap();
    f.call("codex.reinstall").await.unwrap();
    let failed = f.after_update().await;
    let error = failed.error.expect("the failure is kept");
    assert!(error.contains("`codex --version` fails"), "{error}");
    assert!(f.daemon.codex_cli.broken(&f.daemon).await);
}

#[tokio::test(flavor = "multi_thread")]
async fn an_update_that_leaves_codex_unable_to_run_is_a_failure() {
    let f = Fixture::new().await;
    std::fs::write(f.fake.join("update-breaks"), "").unwrap();
    f.call("codex.update").await.unwrap();
    let error = f.after_update().await.error.expect("the failure is kept");
    assert!(error.contains("`codex --version` fails"), "{error}");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_codex_installed_without_npm_is_not_reinstalled() {
    let f = Fixture::new().await;
    std::fs::remove_dir_all(f.fake.join("npm-root/@openai")).unwrap();
    std::fs::write(f.fake.join("broken"), "").unwrap();
    let refused = f.call("codex.reinstall").await;
    let Err(chauffeurd::Error::BadRequest(why)) = refused else {
        panic!("{refused:?}");
    };
    assert!(why.contains("npm install -g @openai/codex@latest"), "{why}");
    assert!(!f.call("codex.status").await.unwrap().updating);
}
