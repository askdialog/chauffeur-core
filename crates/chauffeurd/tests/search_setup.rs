//! Search by meaning turned on in one click (docs/adr/search-by-meaning-in-one-click.md), from a
//! machine without Ollama: a fake one (fixtures/ollama.py), its release served from here.

use std::collections::BTreeMap;
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::time::Duration;

use chauffeur_protocol::client::{
    ClientCall, SearchMatchedBy, SearchResult, SearchSetupStep, SearchStatus, SemanticState,
};
use chauffeur_protocol::events::{ChatEvent, Event};
use chauffeurd::ollama::{Release, VERSION};
use chauffeurd::{Daemon, paths::Paths, rpc};
use serde_json::{Value, json};
use sha2::Digest;

/// What embeddinggemma takes to download, as the daemon says it, and its weights alone, as the fake
/// Ollama gives them.
const MODEL: u64 = 621_875_917;
const WEIGHTS: u64 = 621_867_104;
const ROOMY: u64 = 100_000_000_000;

struct Fixture {
    root: PathBuf,
    daemon: Arc<Daemon>,
    /// The fake Ollama's address, one per test.
    address: String,
    /// The archive of a fake Ollama, and where it is served from.
    release: Release,
    releases: String,
    served: Arc<Served>,
    _dir: tempfile::TempDir,
}

impl Drop for Fixture {
    fn drop(&mut self) {
        self.daemon.shutdown.cancel();
    }
}

/// A Chauffeur on a machine without Ollama, on the charger, with one empty chat.
fn fixture(port: u16) -> Fixture {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().canonicalize().unwrap();
    std::fs::create_dir_all(root.join("home")).unwrap();
    let settings = "linear_enabled = false\ncodex_auto_update = false\n";
    std::fs::write(root.join("home/settings.toml"), settings).unwrap();
    let archive = archive(&root);
    let release = Release {
        name: "ollama-test.tgz".into(),
        sha256: hex::encode(sha2::Sha256::digest(&archive)),
        size: archive.len() as u64,
        zstd: false,
    };
    let (releases, served) = serve(archive);
    let address = format!("127.0.0.1:{port}");
    let daemon = open(&root, &address, &releases, &release);
    let store = rusqlite::Connection::open(&daemon.paths.db).unwrap();
    store
        .execute_batch(&format!(
            "INSERT INTO workspaces(id,slug,path,branch,state,created_at)
             VALUES ('w','shop','{}/workspaces/shop','me/shop','ready','2026-12-01T00:00:00.000Z');
             INSERT INTO chats(id,workspace_id,agent,permission_mode,status,created_at,closed,title)
             VALUES ('c','w','claude','auto','idle','2026-12-01T00:00:00.000Z',0,'Checkout');",
            root.display()
        ))
        .unwrap();
    Fixture {
        root,
        daemon,
        address,
        release,
        releases,
        served,
        _dir: dir,
    }
}

fn open(root: &Path, address: &str, releases: &str, release: &Release) -> Arc<Daemon> {
    let at = |folder: &str| root.join(folder);
    let daemon = Daemon::open(Paths::new(at("home"), at("workspaces"), at("repos"))).unwrap();
    let vars = [("PATH", "/usr/bin:/bin"), ("HOME", root.to_str().unwrap())];
    let vars = vars.map(|(name, value)| (name.to_string(), value.to_string()));
    daemon.shell_env.set_vars(BTreeMap::from(vars));
    // The user's own Ollama goes here: none for now.
    let theirs = at("their-ollama");
    daemon.ollama.use_binary(theirs, address, at("models"));
    daemon.ollama.use_release(releases, release.clone());
    daemon.search.assume_battery(false);
    daemon.search.assume_free_space(root, ROOMY);
    daemon
}

/// The program `ollama serve` runs: the fake one.
fn program(root: &Path) -> String {
    let server = root.join("ollama.py");
    std::fs::write(&server, include_str!("fixtures/ollama.py")).unwrap();
    let python = Command::new("python3")
        .args(["-c", "import sys; print(sys.executable)"])
        .output()
        .unwrap();
    let python = String::from_utf8(python.stdout).unwrap();
    format!(
        "#!/bin/sh\nexec '{}' '{}'\n",
        python.trim(),
        server.display()
    )
}

fn archive(root: &Path) -> Vec<u8> {
    let program = program(root);
    let mut tar = tar::Builder::new(Vec::new());
    let mut header = tar::Header::new_gnu();
    header.set_size(program.len() as u64);
    header.set_mode(0o755);
    header.set_cksum();
    tar.append_data(&mut header, "ollama", program.as_bytes())
        .unwrap();
    let mut gz = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast());
    gz.write_all(&tar.into_inner().unwrap()).unwrap();
    gz.finish().unwrap()
}

/// What GitHub's stand-in gave of the archive.
#[derive(Default)]
struct Served {
    downloads: AtomicUsize,
    bytes: AtomicUsize,
    /// Closes the next download halfway.
    cuts: AtomicBool,
}

/// Serves `archive` at every address, from where it is asked, as GitHub does.
fn serve(archive: Vec<u8>) -> (String, Arc<Served>) {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let address = format!("http://{}", listener.local_addr().unwrap());
    let served = Arc::new(Served::default());
    let counts = served.clone();
    std::thread::spawn(move || {
        for mut stream in listener.incoming().flatten() {
            let lines = BufReader::new(stream.try_clone().unwrap()).lines();
            let asked: Vec<String> = lines
                .map_while(Result::ok)
                .take_while(|line| !line.is_empty())
                .collect();
            let from = asked.iter().find_map(|line| {
                line.strip_prefix("range: bytes=")?
                    .strip_suffix('-')?
                    .parse()
                    .ok()
            });
            let body = match asked.first() {
                Some(request) if request.starts_with("GET") => &archive[from.unwrap_or(0)..],
                _ => &[],
            };
            let length = body.len();
            let _ = write!(
                stream,
                "HTTP/1.1 206 Partial Content\r\nContent-Length: {length}\r\nConnection: close\r\n\r\n"
            );
            let given = if counts.cuts.swap(false, Ordering::SeqCst) {
                length / 2
            } else {
                length
            };
            let _ = stream.write_all(&body[..given]);
            counts
                .downloads
                .fetch_add((length > 0) as usize, Ordering::SeqCst);
            counts.bytes.fetch_add(given, Ordering::SeqCst);
        }
    });
    (address, served)
}

/// Stopped with the test.
struct Service(std::process::Child);

impl Drop for Service {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

impl Fixture {
    async fn call(&self, method: &str, params: Value) -> Value {
        let call: ClientCall =
            serde_json::from_value(json!({ "method": method, "params": params })).unwrap();
        rpc::handle(&self.daemon, call).await.unwrap()
    }

    async fn status(&self) -> SearchStatus {
        serde_json::from_value(self.call("search.status", json!({})).await).unwrap()
    }

    async fn turn_on(&self) -> SearchStatus {
        serde_json::from_value(self.call("search.turn_on", json!({})).await).unwrap()
    }

    async fn turn_off(&self, free: bool) -> SearchStatus {
        let off = self.call("search.turn_off", json!({ "free": free })).await;
        serde_json::from_value(off).unwrap()
    }

    async fn search(&self, query: &str) -> SearchResult {
        let found = self.call("search.query", json!({ "query": query })).await;
        serde_json::from_value(found).unwrap()
    }

    fn message(&self, text: &str) {
        self.daemon.events.publish(Event::Chat {
            workspace_id: "w".into(),
            chat_id: "c".into(),
            event: ChatEvent::AssistantText {
                message_id: "answer".into(),
                text: text.into(),
                parent_tool_use_id: None,
            },
        });
    }

    /// Waits for a status, without which the test fails saying the last one.
    async fn settles<T>(&self, what: &str, check: impl Fn(&SearchStatus) -> Option<T>) -> T {
        for _ in 0..200 {
            if let Some(found) = check(&self.status().await) {
                return found;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        let (status, log) = (self.status().await, self.ollama_log());
        panic!("timed out waiting for {what}: {status:?}\nollama.log:\n{log}");
    }

    /// The downloads are over: the history is next.
    async fn downloaded(&self) {
        self.settles("the downloads", |status| {
            let setup = status.setup.as_ref()?;
            assert_eq!(setup.error, None);
            (setup.step == SearchSetupStep::Reading).then_some(())
        })
        .await;
    }

    async fn stops(&self) -> String {
        self.settles("the failure", |status| status.setup.as_ref()?.error.clone())
            .await
    }

    /// One turn of the daemon's background task.
    async fn pass(&self) {
        self.daemon.search.pass(false).await.unwrap();
    }

    /// Turned on and read, from nothing.
    async fn ready(&self) -> SearchStatus {
        self.turn_on().await;
        self.downloaded().await;
        self.pass().await;
        self.status().await
    }

    fn ollama_log(&self) -> String {
        std::fs::read_to_string(self.daemon.paths.logs_dir.join("ollama.log")).unwrap_or_default()
    }

    /// How often the archive was downloaded.
    fn downloads(&self) -> usize {
        self.served.downloads.load(Ordering::SeqCst)
    }

    /// What the fake Ollama does while the file is there (fixtures/ollama.py).
    fn ollama_does(&self, what: &str, text: &str) {
        std::fs::create_dir_all(self.root.join("models/fake")).unwrap();
        std::fs::write(self.root.join("models/fake").join(what), text).unwrap();
    }

    fn ollama_no_longer(&self, what: &str) {
        std::fs::remove_file(self.root.join("models/fake").join(what)).unwrap();
    }

    /// The user's own Ollama, installed outside Chauffeur.
    fn install_theirs(&self, program: &str) {
        use std::os::unix::fs::PermissionsExt;
        let theirs = self.root.join("their-ollama");
        std::fs::write(&theirs, program).unwrap();
        std::fs::set_permissions(&theirs, std::fs::Permissions::from_mode(0o755)).unwrap();
    }

    fn model_on_disk(&self, name: &str) -> PathBuf {
        let models = self.root.join("models/manifests/registry.ollama.ai");
        models.join("library").join(name).join("latest")
    }

    /// The user's own Ollama running already, its models in a folder of its own.
    async fn serve_theirs(&self, models: &Path) -> Service {
        let log = std::fs::File::create(self.root.join("theirs.log")).unwrap();
        let service = Command::new(self.root.join("their-ollama"))
            .arg("serve")
            .env("OLLAMA_HOST", &self.address)
            .env("OLLAMA_MODELS", models)
            .stderr(log)
            .spawn()
            .unwrap();
        let service = Service(service);
        while !self.daemon.ollama.answers().await {
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        service
    }

    /// Another daemon on the same folders, once this one has stopped as it does.
    async fn restarted(mut self) -> Fixture {
        self.daemon.shutdown.cancel();
        self.daemon.ollama.shutdown().await;
        self.daemon = open(&self.root, &self.address, &self.releases, &self.release);
        self.daemon.search.resume_setup().await;
        self
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn one_click_installs_what_is_missing_reads_the_history_then_says_no_more() {
    let f = fixture(25700);
    f.message("the checkout answers with high latency");
    f.message("invoices without VAT");
    f.pass().await;
    let offered = f.status().await;
    assert_eq!(offered.semantic, SemanticState::NoOllama);
    assert_eq!(offered.download_size, Some(f.release.size + MODEL));
    assert_eq!((offered.messages_read, offered.messages), (0, 2));
    assert_eq!(offered.setup, None, "nothing is downloaded on its own");

    assert!(f.turn_on().await.setup.is_some());
    // A second click changes nothing.
    f.turn_on().await;
    f.downloaded().await;
    f.pass().await;
    let done = f.status().await;
    assert_eq!((done.semantic, done.setup), (SemanticState::Ready, None));
    assert_eq!((done.messages_read, done.messages), (2, 2));
    assert_eq!((done.download_size, done.kept), (Some(0), 0));
    assert_eq!(f.downloads(), 1);
    let found = f.search("slow").await;
    assert_eq!(found.hits.len(), 1, "{:?}", found.hits);
    assert_eq!(found.hits[0].matched, SearchMatchedBy::Meaning);

    // Done once: the next start has nothing to take up.
    let f = f.restarted().await;
    assert_eq!(f.status().await.setup, None);
}

#[tokio::test(flavor = "multi_thread")]
async fn the_downloads_are_said_as_one_and_words_are_found_meanwhile() {
    let f = fixture(25710);
    f.message("the page was slow");
    f.pass().await;
    f.ollama_does("hold-pull", "");
    f.turn_on().await;
    let setup = f
        .settles("half of the model", |status| {
            let setup = status.setup.clone()?;
            (setup.completed > WEIGHTS / 2).then_some(setup)
        })
        .await;
    assert_eq!(setup.step, SearchSetupStep::Downloading);
    assert_eq!(setup.completed, f.release.size + WEIGHTS / 2);
    assert_eq!(setup.total, f.release.size + MODEL);
    let found = f.search("slow").await;
    assert_eq!(found.hits.len(), 1);
    assert_eq!(found.hits[0].matched, SearchMatchedBy::Keywords);
    // The small files that come after the weights do not take it back.
    f.ollama_does("hold-end", "");
    f.ollama_no_longer("hold-pull");
    f.settles("the last file", |status| {
        let setup = status.setup.as_ref()?;
        (setup.completed == setup.total).then_some(())
    })
    .await;
    f.ollama_no_longer("hold-end");
    f.downloaded().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_restarted_daemon_goes_on_where_the_last_one_was() {
    let f = fixture(25720);
    f.message("the checkout answers with high latency");
    f.ollama_does("hold-pull", "");
    f.turn_on().await;
    f.settles("the model's download", |status| {
        (status.setup.as_ref()?.completed > WEIGHTS / 2).then_some(())
    })
    .await;
    let f = f.restarted().await;
    f.ollama_no_longer("hold-pull");
    f.downloaded().await;
    assert_eq!(
        f.downloads(),
        1,
        "what was installed is not installed again"
    );

    // The history not read yet: a restart goes on with it too.
    let f = f.restarted().await;
    f.downloaded().await;
    f.pass().await;
    assert_eq!(f.search("slow").await.hits.len(), 1);
    assert_eq!(f.status().await.setup, None);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_failure_says_why_and_trying_again_takes_up_at_the_step_that_failed() {
    let f = fixture(25730);
    f.ollama_does("pull-error", "max retries exceeded: unexpected EOF");
    f.turn_on().await;
    let why = f.stops().await;
    assert_eq!(
        why,
        "The download stopped: max retries exceeded: unexpected EOF"
    );
    f.ollama_does(
        "pull-error",
        "pull model manifest: 412: \n\nThe model you are attempting to pull requires a newer version of Ollama.\n\nPlease download the latest version at:\n\n\thttps://ollama.com/download\n\n",
    );
    f.turn_on().await;
    f.settles("the other failure", |status| {
        let why = status.setup.as_ref()?.error.clone()?;
        (why == "The Ollama on this computer is too old for it. Update Ollama, then try again.")
            .then_some(())
    })
    .await;
    f.ollama_no_longer("pull-error");
    f.turn_on().await;
    f.downloaded().await;
    assert_eq!(
        f.downloads(),
        1,
        "what was installed is not installed again"
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn without_the_internet_it_says_so_and_goes_on_by_itself_once_it_is_back() {
    let f = fixture(25740);
    // A port nothing listens on any more.
    let gone = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let nowhere = format!("http://{}", gone.local_addr().unwrap());
    drop(gone);
    f.daemon.ollama.use_release(&nowhere, f.release.clone());
    f.turn_on().await;
    let offline = "No internet connection. It goes on by itself once you are back online.";
    assert_eq!(f.stops().await, offline);
    f.pass().await;
    assert_eq!(
        f.stops().await,
        offline,
        "still there while nothing answers"
    );

    f.daemon.ollama.use_release(&f.releases, f.release.clone());
    f.pass().await;
    f.downloaded().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_download_cut_short_goes_on_by_itself_from_where_it_stopped() {
    let f = fixture(25820);
    f.served.cuts.store(true, Ordering::SeqCst);
    f.turn_on().await;
    assert_eq!(
        f.stops().await,
        "The connection was cut. It goes on by itself in a moment."
    );
    let half = f.served.bytes.load(Ordering::SeqCst) as u64;
    assert!(half > 0 && half < f.release.size, "{half}");
    f.pass().await;
    f.downloaded().await;
    let bytes = f.served.bytes.load(Ordering::SeqCst) as u64;
    assert_eq!((f.downloads(), bytes), (2, f.release.size), "nothing twice");
}

#[tokio::test(flavor = "multi_thread")]
async fn the_room_is_checked_before_anything_is_downloaded() {
    let f = fixture(25750);
    f.daemon.search.assume_free_space(&f.root, 300_000_000);
    f.turn_on().await;
    let why = f.stops().await;
    assert_eq!(
        why,
        "Not enough space: it needs 1.1 GB, and 0.3 GB is free. Make some room, then try again."
    );
    // The models on another disk: each has to have room for its own.
    let models = f.root.join("models");
    f.daemon.search.assume_free_space(&f.root, 600_000_000);
    f.daemon.search.assume_free_space(&models, 400_000_000);
    f.turn_on().await;
    let there = format!(
        "Not enough space in {}: it needs 1.1 GB, and 0.4 GB is free. Make some room, then try again.",
        models.display()
    );
    f.settles("the other disk", |status| {
        (status.setup.as_ref()?.error.as_ref()? == &there).then_some(())
    })
    .await;
    assert_eq!(f.downloads(), 0);
    f.daemon.search.assume_free_space(&models, ROOMY);
    f.turn_on().await;
    f.downloaded().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn an_ollama_the_user_installed_is_started_and_named_when_it_does_not_start() {
    let f = fixture(25760);
    f.install_theirs("#!/bin/sh\necho 'bind: address already in use' >&2\nexit 1\n");
    let offered = f.status().await;
    assert_eq!(offered.semantic, SemanticState::NoModel);
    assert_eq!(offered.download_size, Some(MODEL), "Ollama is there");
    f.turn_on().await;
    assert_eq!(
        f.stops().await,
        "The Ollama on this computer does not start. Open it yourself, then try again."
    );
    f.install_theirs(&program(&f.root));
    f.turn_on().await;
    f.downloaded().await;
    assert_eq!(f.downloads(), 0, "none of Chauffeur's own beside it");
}

#[tokio::test(flavor = "multi_thread")]
async fn turning_it_off_stops_the_download_and_nothing_takes_it_up() {
    let f = fixture(25770);
    f.ollama_does("hold-pull", "");
    f.turn_on().await;
    f.settles("the model's download", |status| {
        (status.setup.as_ref()?.completed > WEIGHTS / 2).then_some(())
    })
    .await;
    let off = f.turn_off(false).await;
    assert_eq!((off.semantic, off.setup), (SemanticState::Disabled, None));
    f.settles("the end of the download", |_| {
        f.ollama_log().contains("pull given up").then_some(())
    })
    .await;
    let settings = std::fs::read_to_string(f.root.join("home/settings.toml")).unwrap();
    assert!(settings.contains("semantic = false"), "{settings}");
    let f = f.restarted().await;
    let off = f.status().await;
    assert_eq!((off.semantic, off.setup), (SemanticState::Disabled, None));

    // Turned off by hand in the settings, it stops all the same, a daemon that starts included.
    f.turn_on().await;
    assert!(f.status().await.setup.is_some());
    let off = json!({ "search": { "semantic": false } });
    f.call("settings.set", off).await;
    f.pass().await;
    assert_eq!(f.status().await.setup, None);
    f.turn_on().await;
    std::fs::write(f.root.join("home/settings.toml"), &settings).unwrap();
    let f = f.restarted().await;
    assert_eq!(f.status().await.setup, None);

    f.ollama_no_longer("hold-pull");
    f.turn_on().await;
    f.downloaded().await;
    assert_eq!(
        f.downloads(),
        1,
        "what was installed is not installed again"
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn turned_off_it_keeps_what_it_has_until_asked_to_give_the_room_back() {
    let f = fixture(25780);
    f.message("the checkout answers with high latency");
    let on = f.ready().await;
    assert_eq!((on.setup, on.kept), (None, 0));

    let off = f.turn_off(false).await;
    assert!(off.kept > MODEL, "the model, Ollama and what was read");
    assert_eq!(off.messages_read, 1);
    assert!(f.search("slow").await.hits.is_empty());
    let read = || f.ollama_log().matches("fake ollama: embed").count();
    let before = read();
    let on = f.ready().await;
    assert_eq!((on.semantic, on.setup), (SemanticState::Ready, None));
    assert_eq!((f.downloads(), read()), (1, before), "nothing done again");

    // Another model of the user's needs Ollama: it stays.
    f.daemon.ollama.pull("tiny").unwrap();
    f.settles("the other model", |_| {
        f.model_on_disk("tiny").exists().then_some(())
    })
    .await;
    let own = f.root.join("home/ollama").join(VERSION);
    let off = f.turn_off(true).await;
    assert_eq!((off.kept, off.messages_read), (0, 0));
    assert!(!f.model_on_disk("embeddinggemma").exists() && own.exists());

    // Alone, it goes with the model.
    f.daemon.ollama.delete("tiny").await.unwrap();
    f.ready().await;
    assert_eq!(f.search("slow").await.hits.len(), 1);
    let off = f.turn_off(true).await;
    assert_eq!(off.kept, 0);
    assert!(!own.exists());
    f.message("a word to find");
    f.pass().await;
    assert_eq!(f.search("find").await.hits.len(), 1, "words still work");
}

#[tokio::test(flavor = "multi_thread")]
async fn on_battery_the_history_waits_for_the_charger_and_a_charger_plugged_in_is_seen() {
    let f = fixture(25790);
    for n in 0..20 {
        f.message(&format!("message {n} about latency"));
    }
    f.daemon.search.assume_battery(true);
    f.turn_on().await;
    f.downloaded().await;
    f.pass().await;
    let waiting = f.status().await;
    assert_eq!(waiting.semantic, SemanticState::OnBattery);
    assert_eq!(waiting.setup.unwrap().step, SearchSetupStep::Reading);
    assert_eq!((waiting.messages_read, waiting.messages), (15, 20));
    assert!(!f.search("slow").await.hits.is_empty(), "what is read");

    f.daemon.search.assume_battery(false);
    assert_eq!(f.status().await.semantic, SemanticState::Ready);
    f.pass().await;
    let done = f.status().await;
    assert_eq!((done.messages_read, done.setup), (20, None));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_message_written_while_the_history_is_read_is_found_without_waiting_for_the_end() {
    let f = fixture(25800);
    for n in 0..200 {
        f.message(&format!("message {n} about latency"));
    }
    f.ollama_does("hold-embed", "");
    f.turn_on().await;
    f.downloaded().await;
    let daemon = f.daemon.clone();
    let reading = tokio::spawn(async move { daemon.search.pass(false).await });
    f.settles("the first pieces", |_| {
        f.ollama_log().contains("fake ollama: embed").then_some(())
    })
    .await;
    f.message("a zebra crossing");
    assert!(f.search("zebra").await.hits.is_empty());
    f.ollama_no_longer("hold-embed");
    reading.await.unwrap().unwrap();
    let found = f.search("zebra").await.hits;
    let by_words = found.iter().filter(|hit| hit.snippet.contains("zebra"));
    assert_eq!(by_words.count(), 1, "{found:?}");
    assert_eq!(f.status().await.setup, None);
}

#[tokio::test(flavor = "multi_thread")]
async fn the_reading_says_when_ollama_no_longer_starts_and_a_model_deleted_is_not_fetched_again() {
    let f = fixture(25810);
    f.message("the checkout answers with high latency");
    f.install_theirs(&program(&f.root));
    f.turn_on().await;
    f.downloaded().await;
    f.daemon.ollama.shutdown().await;
    f.install_theirs("#!/bin/sh\nexit 1\n");
    f.pass().await;
    assert_eq!(
        f.stops().await,
        "The Ollama on this computer does not start. Open it yourself, then try again."
    );
    f.install_theirs(&program(&f.root));
    f.turn_on().await;
    f.downloaded().await;

    // Deleted from Settings › Agents & models meanwhile: offered again, not downloaded again.
    f.daemon.ollama.delete("embeddinggemma").await.unwrap();
    f.pass().await;
    let offered = f.status().await;
    assert_eq!(offered.semantic, SemanticState::NoModel);
    assert_eq!(offered.setup, None);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_disk_that_fills_up_while_the_history_is_read_is_said() {
    let f = fixture(25830);
    f.message("the checkout answers with high latency");
    f.pass().await;
    let index = rusqlite::Connection::open(f.root.join("home/search.db")).unwrap();
    f.turn_on().await;
    f.downloaded().await;
    // What is written meanwhile, the model the vectors are of, then what is read.
    for write in [
        "INSERT ON documents",
        "INSERT ON meta WHEN new.key = 'model'",
        "UPDATE OF embedded ON chunks",
    ] {
        index
            .execute_batch(&format!(
                "CREATE TRIGGER full BEFORE {write}
                 BEGIN SELECT RAISE(ABORT, 'database or disk is full'); END"
            ))
            .unwrap();
        f.message("written since");
        let _ = f.daemon.search.pass(false).await;
        assert_eq!(
            f.stops().await,
            "The reading stopped: database or disk is full",
            "{write}"
        );
        index.execute_batch("DROP TRIGGER full").unwrap();
        f.turn_on().await;
        f.downloaded().await;
    }
    f.daemon.search.assume_free_space(&f.root, 40_000_000);
    index
        .execute_batch(
            "CREATE TRIGGER full BEFORE UPDATE OF embedded ON chunks
             BEGIN SELECT RAISE(ABORT, 'database or disk is full'); END",
        )
        .unwrap();
    f.pass().await;
    assert_eq!(
        f.stops().await,
        "Not enough space: it needs 0.5 GB, and 0.0 GB is free. Make some room, then try again."
    );
    index.execute_batch("DROP TRIGGER full").unwrap();
    f.turn_on().await;
    f.downloaded().await;
    f.pass().await;
    assert_eq!(f.status().await.setup, None);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_daemon_that_stops_does_not_start_ollama_again() {
    let f = fixture(25840);
    f.install_theirs(&program(&f.root));
    f.ollama_does("hold-pull", "");
    let at_rest = Arc::strong_count(&f.daemon);
    // Asked from Settings › Agents & models first: turning it on waits for that one.
    f.daemon.ollama.pull("embeddinggemma").unwrap();
    f.turn_on().await;
    f.settles("the model's download", |status| {
        (status.setup.as_ref()?.completed > 0).then_some(())
    })
    .await;
    f.daemon.shutdown.cancel();
    f.daemon.ollama.shutdown().await;
    f.settles("the end of both", |_| {
        (Arc::strong_count(&f.daemon) == at_rest).then_some(())
    })
    .await;
    assert_eq!(f.ollama_log().matches("binding").count(), 1);
}

#[tokio::test(flavor = "multi_thread")]
async fn giving_the_room_back_leaves_what_search_did_not_download() {
    let f = fixture(25850);
    let blobs = f.root.join("models/blobs");
    let files = || {
        let files = std::fs::read_dir(&blobs).unwrap().flatten();
        let mut names: Vec<_> = files.map(|file| file.file_name()).collect();
        names.sort();
        names
    };
    let own = f.root.join("home/ollama").join(VERSION);
    // A model of the user's, cut short in their terminal.
    std::fs::create_dir_all(&blobs).unwrap();
    for file in ["sha256-0ther-partial", "sha256-0ther-partial-0"] {
        std::fs::write(blobs.join(file), vec![0; 3_000_000]).unwrap();
    }
    f.ollama_does("hold-pull", "");
    f.turn_on().await;
    f.settles("the model's download", |status| {
        (status.setup.as_ref()?.completed > WEIGHTS / 2).then_some(())
    })
    .await;
    let off = f.turn_off(false).await;
    assert!(off.kept > 0 && off.kept < 3_000_000, "{}", off.kept);
    assert_eq!(files().len(), 4, "{:?}", files());
    // The user downloads that model on their own meanwhile: it is no longer search's.
    f.daemon.ollama.pull("embeddinggemma").unwrap();
    f.settles("their download", |_| {
        let pull = f.daemon.ollama.pulling("embeddinggemma")?;
        (pull.completed > 0).then_some(())
    })
    .await;
    f.turn_off(true).await;
    assert_eq!(files().len(), 4, "{:?}", files());
    f.daemon.ollama.shutdown().await;
    f.settles("the end of their download", |_| {
        f.daemon
            .ollama
            .pulling("embeddinggemma")
            .is_none()
            .then_some(())
    })
    .await;
    assert_eq!(f.turn_off(true).await.kept, 0);
    assert_eq!((files().len(), own.exists()), (4, false));
    for file in files() {
        if !file.to_string_lossy().contains("0ther") {
            std::fs::remove_file(blobs.join(file)).unwrap();
        }
    }

    // Cut short by turning it off, with nobody else after it: it goes, alone.
    f.turn_on().await;
    f.settles("the model's download", |status| {
        (status.setup.as_ref()?.completed > WEIGHTS / 2).then_some(())
    })
    .await;
    f.turn_off(false).await;
    let off = f.turn_off(true).await;
    assert_eq!((off.kept, own.exists()), (0, false));
    assert_eq!(files(), ["sha256-0ther-partial", "sha256-0ther-partial-0"]);

    // Here before it was turned on: Chauffeur's Ollama, for chats, and the model.
    f.ollama_no_longer("hold-pull");
    f.daemon.ollama.install().unwrap();
    f.settles("Chauffeur's Ollama", |_| own.exists().then_some(()))
        .await;
    f.daemon.ollama.pull("embeddinggemma").unwrap();
    let model = f.model_on_disk("embeddinggemma");
    f.settles("their model", |_| model.exists().then_some(()))
        .await;
    f.message("the checkout answers with high latency");
    f.ready().await;
    let off = f.turn_off(false).await;
    assert!(off.kept < 100_000, "what was read alone: {}", off.kept);
    f.turn_off(true).await;
    assert!(own.exists() && model.exists());
}

#[tokio::test(flavor = "multi_thread")]
async fn an_ollama_that_keeps_its_models_elsewhere_is_asked_for_them() {
    let f = fixture(25860);
    f.message("the checkout answers with high latency");
    f.install_theirs(&program(&f.root));
    // As the service of a Linux machine: running already, under an account of its own.
    let elsewhere = f.root.join("service");
    let _service = f.serve_theirs(&elsewhere).await;
    let pulls = || {
        let log = std::fs::read_to_string(f.root.join("theirs.log")).unwrap();
        log.matches("fake ollama: pull embeddinggemma").count()
    };
    let done = f.ready().await;
    assert_eq!((done.semantic, done.setup), (SemanticState::Ready, None));
    assert_eq!((done.download_size, pulls()), (Some(0), 1));
    assert_eq!(f.search("slow").await.hits.len(), 1);
    assert!(!f.model_on_disk("embeddinggemma").exists());

    assert!(f.turn_off(false).await.kept < WEIGHTS);
    let off = f.turn_off(true).await;
    assert_eq!((off.kept, off.download_size), (0, Some(0)));
    let external = elsewhere.join("manifests/registry.ollama.ai/library/embeddinggemma/latest");
    assert!(external.exists());
    std::fs::remove_file(external).unwrap();

    // On this disk, but not where that Ollama looks: it has to download it.
    let here = f.model_on_disk("embeddinggemma");
    std::fs::create_dir_all(here.parent().unwrap()).unwrap();
    std::fs::write(&here, r#"{"layers":[{"size":621}]}"#).unwrap();
    let done = f.ready().await;
    assert_eq!((done.semantic, done.setup), (SemanticState::Ready, None));
    assert_eq!((done.messages_read, pulls()), (1, 2));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_model_that_stops_coming_is_taken_up_again() {
    let f = fixture(25870);
    let cut = "The connection was cut. It goes on by itself in a moment.";
    // Closed halfway, without a word.
    f.ollama_does("pull-ends", "");
    f.turn_on().await;
    assert_eq!(f.stops().await, cut);
    f.ollama_no_longer("pull-ends");

    // Left open, and silent.
    f.daemon
        .ollama
        .assume_stalled_after(Duration::from_millis(300));
    f.ollama_does("hold-pull", "");
    f.pass().await;
    f.settles("the end of the download", |_| {
        f.ollama_log().contains("pull given up").then_some(())
    })
    .await;
    assert_eq!(f.stops().await, cut);

    f.daemon
        .ollama
        .assume_stalled_after(Duration::from_secs(30));
    f.ollama_no_longer("hold-pull");
    f.pass().await;
    f.downloaded().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn nothing_is_downloaded_again_without_another_yes() {
    let f = fixture(25880);
    let pulls = |f: &Fixture, model: &str| {
        let asked = format!("fake ollama: pull {model}");
        f.ollama_log().matches(&asked).count()
    };
    let choose = |model: &str| json!({ "search": { "embedding_model": model } });
    f.turn_on().await;
    f.downloaded().await;
    // Deleted before the history was read, by a user who then starts the daemon again.
    std::fs::remove_file(f.model_on_disk("embeddinggemma")).unwrap();
    let f = f.restarted().await;
    let offered = f.status().await;
    assert_eq!(offered.semantic, SemanticState::NoModel);
    assert_eq!((offered.setup, pulls(&f, "embeddinggemma")), (None, 1));

    // Another model chosen halfway through the first one's download.
    f.ollama_does("hold-pull", "");
    f.turn_on().await;
    f.settles("the model's download", |status| {
        (status.setup.as_ref()?.completed > 0).then_some(())
    })
    .await;
    f.call("settings.set", choose("tiny")).await;
    assert_eq!(f.status().await.setup, None);
    assert_eq!(f.status().await.model, "tiny");
    let f = f.restarted().await;
    assert_eq!(f.status().await.setup, None);
    assert_eq!(pulls(&f, "tiny"), 0);

    // Or while the internet was away.
    f.ollama_no_longer("hold-pull");
    f.ollama_does("pull-error", "dial tcp: lookup registry: no such host");
    let nowhere = "http://127.0.0.1:9";
    f.daemon.ollama.use_release(nowhere, f.release.clone());
    f.turn_on().await;
    assert!(f.stops().await.starts_with("No internet connection."));
    f.call("settings.set", choose("embeddinggemma")).await;
    f.ollama_no_longer("pull-error");
    f.daemon.ollama.use_release(&f.releases, f.release.clone());
    f.pass().await;
    assert_eq!(f.status().await.setup, None);
    assert_eq!((pulls(&f, "embeddinggemma"), pulls(&f, "tiny")), (2, 1));
}

#[tokio::test(flavor = "multi_thread")]
async fn giving_the_room_back_keeps_a_model_the_user_finished_after_search_stopped() {
    let f = fixture(25890);
    f.ollama_does("pull-ends", "");
    f.turn_on().await;
    f.stops().await;
    f.turn_off(false).await;
    f.ollama_no_longer("pull-ends");
    // As a terminal would, ask Ollama directly, outside Chauffeur.
    reqwest::Client::new()
        .post(format!("http://{}/api/pull", f.address))
        .json(&json!({ "model": "embeddinggemma" }))
        .send()
        .await
        .unwrap()
        .bytes()
        .await
        .unwrap();
    let model = f.model_on_disk("embeddinggemma");
    assert!(model.exists());
    f.turn_off(true).await;
    assert!(model.exists());
}

#[tokio::test(flavor = "multi_thread")]
async fn an_external_model_does_not_need_the_search_program() {
    let f = fixture(25900);
    f.ready().await;
    f.daemon.ollama.delete("embeddinggemma").await.unwrap();
    f.daemon.ollama.shutdown().await;
    f.install_theirs(&program(&f.root));
    let _service = f.serve_theirs(&f.root.join("service")).await;
    f.daemon.ollama.pull("tiny").unwrap();
    f.settles("their model", |_| {
        f.daemon.ollama.has_model("tiny").then_some(())
    })
    .await;
    assert!(f.turn_off(false).await.kept > 0);
    f.turn_off(true).await;
    assert!(!f.root.join("home/ollama").exists());
    assert!(f.daemon.ollama.has_model("tiny"));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_failed_sync_during_reading_stops_setup() {
    let f = fixture(25910);
    for n in 0..200 {
        f.message(&format!("message {n} about latency"));
    }
    f.ollama_does("hold-embed", "");
    f.turn_on().await;
    f.downloaded().await;
    let daemon = f.daemon.clone();
    let reading = tokio::spawn(async move { daemon.search.pass(false).await });
    f.settles("the first pieces", |_| {
        f.ollama_log().contains("fake ollama: embed").then_some(())
    })
    .await;
    let index = rusqlite::Connection::open(f.root.join("home/search.db")).unwrap();
    index
        .execute_batch(
            "CREATE TRIGGER full BEFORE INSERT ON documents
        BEGIN SELECT RAISE(ABORT, 'database or disk is full'); END",
        )
        .unwrap();
    f.message("a zebra crossing");
    f.ollama_no_longer("hold-embed");
    reading.await.unwrap().unwrap();
    assert_eq!(
        f.status().await.setup.and_then(|s| s.error).as_deref(),
        Some("The reading stopped: database or disk is full")
    );
}

#[tokio::test]
async fn freeing_space_waits_for_the_cancelled_pull_to_release_its_files() {
    let f = fixture(25920);
    f.ollama_does("hold-pull", "");
    f.turn_on().await;
    f.settles("the model's download", |status| {
        (status.setup.as_ref()?.completed > WEIGHTS / 2).then_some(())
    })
    .await;
    // Keep the pull's executor busy while the other one handles Turn off.
    let daemon = f.daemon.clone();
    let (done, wait) = std::sync::mpsc::channel();
    let worker = std::thread::spawn(move || {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        runtime.block_on(daemon.search.turn_off(true)).unwrap();
        let _ = done.send(());
    });
    let _ = wait.recv_timeout(Duration::from_millis(300));
    tokio::task::spawn_blocking(move || worker.join().unwrap())
        .await
        .unwrap();
    assert_eq!(
        std::fs::read_dir(f.root.join("models/blobs"))
            .unwrap()
            .count(),
        0
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn a_service_with_the_same_model_cannot_lose_it_to_cleanup() {
    let f = fixture(25930);
    f.ready().await;
    f.daemon.ollama.shutdown().await;
    f.install_theirs(&program(&f.root));
    let elsewhere = f.root.join("service");
    let other = elsewhere.join("manifests/registry.ollama.ai/library/embeddinggemma/latest");
    std::fs::create_dir_all(other.parent().unwrap()).unwrap();
    std::fs::copy(f.model_on_disk("embeddinggemma"), &other).unwrap();
    let service = f.serve_theirs(&elsewhere).await;
    let result = f.daemon.search.turn_off(true).await;
    assert!(other.exists());
    assert!(result.is_err());
    drop(service);
    f.turn_off(true).await;
    assert!(!f.model_on_disk("embeddinggemma").exists());
}
