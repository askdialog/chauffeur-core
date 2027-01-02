//! Dictation (docs/adr/dictation-on-this-computer.md), on a computer that has nothing of it: what it
//! downloads is served from here, and its program is a stand-in compiled here
//! (fixtures/recognizer.rs).

use std::collections::{BTreeMap, BTreeSet};
use std::io::Write;
use std::net::TcpListener;
use std::os::fd::AsRawFd;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use base64::Engine;
use chauffeur_protocol::client::{
    ClientCall, DictationState, DictationStatus, DictationTranscribeResult,
};
use chauffeur_protocol::rpc::codes;
use chauffeurd::dictation::{Pinned, Waits};
use chauffeurd::fetch::Published;
use chauffeurd::{Daemon, Error, paths::Paths, rpc};
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use sha2::Digest;
use tokio_tungstenite::tungstenite::{self, client::IntoClientRequest};

use site::Served;

#[path = "fixtures/site.rs"]
mod site;

const ROOMY: u64 = 100_000_000_000;
const RATE: usize = 16_000;
const NAME: &str = "2.0-abc";
const MODEL: [&str; 4] = [
    "encoder.int8.onnx",
    "decoder.int8.onnx",
    "joiner.int8.onnx",
    "tokens.txt",
];
const WAITS: Waits = Waits {
    idle: Duration::from_secs(10),
    stalled: Duration::from_secs(20),
    back: Duration::from_millis(100),
    process: Duration::from_secs(20),
};

struct Fixture {
    root: PathBuf,
    daemon: Arc<Daemon>,
    /// Where its files are published, and what was given of them.
    site: String,
    served: Arc<Served>,
    _dir: tempfile::TempDir,
}

impl Drop for Fixture {
    fn drop(&mut self) {
        self.daemon.shutdown.cancel();
    }
}

/// A Chauffeur on a computer without dictation.
fn fixture() -> Fixture {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let site = format!("http://{}", listener.local_addr().unwrap());
    fixture_at(site, site::serve(listener, published))
}

fn fixture_at(site: String, served: Arc<Served>) -> Fixture {
    // Short: the daemon's socket is in there.
    let dir = tempfile::Builder::new()
        .prefix("chf-say-")
        .tempdir_in("/tmp")
        .unwrap();
    let root = dir.path().canonicalize().unwrap();
    std::fs::create_dir_all(root.join("home")).unwrap();
    let settings = "linear_enabled = false\ncodex_auto_update = false\ngithub_sources = false\n\
        github_org = \"\"\ndaemon_port = 0\n";
    std::fs::write(root.join("home/settings.toml"), settings).unwrap();
    let daemon = open(&root, pinned(&site, NAME));
    Fixture {
        root,
        daemon,
        site,
        served,
        _dir: dir,
    }
}

fn open(root: &Path, pinned: Pinned) -> Arc<Daemon> {
    let at = |folder: &str| root.join(folder);
    let daemon = Daemon::open(Paths::new(at("home"), at("workspaces"), at("repos"))).unwrap();
    let vars = [("PATH", "/usr/bin:/bin"), ("HOME", root.to_str().unwrap())];
    let vars = vars.map(|(name, value)| (name.to_string(), value.to_string()));
    daemon.shell_env.set_vars(BTreeMap::from(vars));
    daemon.dictation.use_pinned(Some(pinned));
    daemon.dictation.assume_waits(WAITS);
    daemon.dictation.assume_free_space(ROOMY);
    daemon
}

/// What a version of Chauffeur downloads, under a name.
fn pinned(site: &str, name: &str) -> Pinned {
    let file = |file: &str| {
        let bytes = published(&format!("/{name}/{file}"));
        Published {
            url: format!("{site}/{name}/{file}"),
            size: bytes.len() as u64,
            sha256: hex::encode(sha2::Sha256::digest(&bytes)),
        }
    };
    Pinned {
        name: name.into(),
        program: file("program.tar.bz2"),
        model: MODEL.iter().map(|name| file(name)).collect(),
    }
}

/// What is at a path of the site: `/<version>/<file>`.
fn published(path: &str) -> Vec<u8> {
    match path.rsplit('/').next().unwrap() {
        "program.tar.bz2" => archive().clone(),
        "tokens.txt" => {
            let letters = ('a'..='z').chain(['\u{2581}', '-']).enumerate();
            let lines = letters.map(|(number, letter)| format!("{letter} {number}\n"));
            lines.collect::<String>().into_bytes()
        }
        _ => path.repeat(5_000).into_bytes(),
    }
}

/// The program's archive, with what comes along with it.
fn archive() -> &'static Vec<u8> {
    static ARCHIVE: OnceLock<Vec<u8>> = OnceLock::new();
    ARCHIVE.get_or_init(|| {
        let dir = tempfile::tempdir().unwrap();
        let program = dir.path().join("recognizer");
        let source = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/recognizer.rs");
        let built = Command::new("rustc")
            .args(["--edition", "2024", "-o"])
            .args([&program, &source])
            .output()
            .unwrap();
        let said = String::from_utf8_lossy(&built.stderr);
        assert!(built.status.success(), "{said}");
        let program = std::fs::read(program).unwrap();
        let bz2 = bzip2::write::BzEncoder::new(Vec::new(), bzip2::Compression::fast());
        let mut tar = tar::Builder::new(bz2);
        for (file, mode, bytes) in [
            ("bin/sherpa-onnx", 0o755, &b"another program"[..]),
            ("bin/sherpa-onnx-offline", 0o755, &program),
            ("include/c-api.h", 0o644, b"a header"),
            ("lib/libonnxruntime.dylib", 0o644, b"a library"),
            ("lib/libonnxruntime.so", 0o644, b"a library"),
        ] {
            let mut header = tar::Header::new_gnu();
            header.set_size(bytes.len() as u64);
            header.set_mode(mode);
            header.set_cksum();
            let path = format!("sherpa-onnx-test/{file}");
            tar.append_data(&mut header, path, bytes).unwrap();
        }
        tar.into_inner().unwrap().finish().unwrap()
    })
}

/// A voice as far as loudness goes: syllables, with a pause every ten seconds.
fn voice(seconds: usize) -> Vec<i16> {
    let sample = |at: usize| {
        let time = at as f64 / RATE as f64;
        let syllable = (time * 4.0 * std::f64::consts::PI).sin().powi(2);
        let heard = if time < 9.7 { 8_000.0 } else { 0.0 };
        ((time * 1_400.0).sin() * syllable * heard) as i16 + (at % 7) as i16
    };
    let ten: Vec<i16> = (0..10 * RATE).map(sample).collect();
    ten.into_iter().cycle().take(seconds * RATE).collect()
}

fn base64(samples: &[i16]) -> String {
    let bytes: Vec<u8> = samples.iter().flat_map(|one| one.to_le_bytes()).collect();
    base64::engine::general_purpose::STANDARD.encode(bytes)
}

/// What the stand-in says of each piece.
fn numbers(text: &str) -> Vec<usize> {
    text.split(' ').map(|one| one.parse().unwrap()).collect()
}

/// How many samples it says it was given.
fn samples(text: &str) -> usize {
    numbers(text).iter().sum()
}

fn files(folder: &Path) -> BTreeSet<String> {
    let entries = walkdir::WalkDir::new(folder).into_iter().flatten();
    let files = entries.filter(|entry| !entry.file_type().is_dir());
    let path = |entry: walkdir::DirEntry| {
        let path = entry.path().strip_prefix(folder).unwrap();
        path.to_string_lossy().into_owned()
    };
    files.map(path).collect()
}

impl Fixture {
    async fn answer(&self, method: &str, params: Value) -> Result<Value, Error> {
        let call: ClientCall =
            serde_json::from_value(json!({ "method": method, "params": params })).unwrap();
        rpc::handle(&self.daemon, call).await
    }

    async fn call(&self, method: &str) -> DictationStatus {
        serde_json::from_value(self.answer(method, json!({})).await.unwrap()).unwrap()
    }

    async fn status(&self) -> DictationStatus {
        self.call("dictation.status").await
    }

    async fn download(&self) -> DictationStatus {
        self.call("dictation.download").await
    }

    async fn transcribe(&self, sound: &[i16]) -> Result<String, Error> {
        let params = json!({ "audio": base64(sound) });
        let answer = self.answer("dictation.transcribe", params).await?;
        let result: DictationTranscribeResult = serde_json::from_value(answer).unwrap();
        Ok(result.text)
    }

    /// Waits for a status, without which the test fails saying the last one.
    async fn settles<T>(&self, what: &str, check: impl Fn(&DictationStatus) -> Option<T>) -> T {
        for _ in 0..2000 {
            if let Some(found) = check(&self.status().await) {
                return found;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        panic!("timed out waiting for {what}: {:?}", self.status().await);
    }

    async fn in_place(&self) {
        self.settles("dictation", |status| {
            (status.state == DictationState::Ready).then_some(())
        })
        .await;
    }

    async fn stops(&self) -> String {
        self.settles("the failure", |status| status.error.clone())
            .await
    }

    /// Downloaded, from nothing.
    async fn ready(&self) {
        self.download().await;
        self.in_place().await;
    }

    fn folder(&self) -> PathBuf {
        self.root.join("home/dictation")
    }

    /// Tells the stand-in to do something else (fixtures/recognizer.rs).
    fn program_does(&self, what: &str, text: &str) {
        std::fs::write(self.folder().join(NAME).join(what), text).unwrap();
    }

    fn program_no_longer(&self, what: &str) {
        std::fs::remove_file(self.folder().join(NAME).join(what)).unwrap();
    }

    /// The command lines of the stand-ins that run.
    fn running(&self) -> Vec<String> {
        let listed = Command::new("ps").args(["-axo", "command="]).output();
        let listed = String::from_utf8_lossy(&listed.unwrap().stdout).into_owned();
        let program = format!("{}/home/dictation/", self.root.display());
        let ours = listed.lines().filter(|line| line.contains(&program));
        ours.map(String::from).collect()
    }

    /// Waits for a program to run, or for none to; less than a program is given (`WAITS`), so that it is
    /// not its own limit that stops it.
    async fn runs(&self, some: bool) {
        let until = Instant::now() + WAITS.process / 2;
        while self.running().is_empty() == some {
            let running = self.running();
            assert!(Instant::now() < until, "to run: {some}, {running:?}");
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    }

    fn downloads(&self) -> usize {
        self.served.downloads.load(Ordering::SeqCst)
    }

    /// A repo a workspace was made with, on a day of January 2027.
    fn repo(&self, name: &str, day: usize) {
        let store = rusqlite::Connection::open(&self.daemon.paths.db).unwrap();
        store
            .execute(
                "INSERT INTO worktrees(id,workspace_id,repo,clone_path,path,branch,base_branch,origin,created_at)
                 VALUES (?1,'w',?1,'/repos/' || ?1,'/w/' || ?1,'me/w','main','workspace',?2)",
                [name, &format!("2027-01-{day:02}T00:00:00.000Z")],
            )
            .unwrap();
    }

    /// Another daemon on the same folders, once this one has stopped as it does.
    async fn restarted(mut self, name: &str) -> Fixture {
        self.daemon.shutdown.cancel();
        self.settles("the end of its download", |status| {
            (status.state != DictationState::Downloading).then_some(())
        })
        .await;
        self.daemon = open(&self.root, pinned(&self.site, name));
        self.daemon.dictation.resume();
        self
    }
}

#[tokio::test]
async fn one_click_puts_it_in_place_and_nothing_comes_without_one() {
    let f = fixture();
    let total = f.status().await.total;
    let offered = DictationStatus {
        state: DictationState::Missing,
        completed: 0,
        total,
        error: None,
    };
    assert_eq!(f.status().await, offered);
    let f = f.restarted(NAME).await;
    assert_eq!(f.status().await, offered);
    assert_eq!(f.downloads(), 0, "nothing is downloaded on its own");

    assert_eq!(f.download().await.state, DictationState::Downloading);
    // A second click changes nothing.
    f.download().await;
    f.in_place().await;
    f.download().await;
    let done = DictationStatus {
        state: DictationState::Ready,
        completed: total,
        ..offered
    };
    assert_eq!(f.status().await, done);
    assert_eq!(f.downloads(), 1 + MODEL.len());
    let bytes = f.served.bytes.load(Ordering::SeqCst) as u64;
    assert_eq!(bytes, total);

    // Of the program, what it needs alone is kept.
    let mut kept: BTreeSet<String> = MODEL.iter().map(|file| format!("{NAME}/{file}")).collect();
    kept.insert(format!("{NAME}/bin/sherpa-onnx-offline"));
    if cfg!(target_os = "macos") {
        kept.insert(format!("{NAME}/lib/libonnxruntime.dylib"));
        kept.insert(format!("{NAME}/library.conf"));
    } else {
        kept.insert(format!("{NAME}/lib/libonnxruntime.so"));
    }
    assert_eq!(files(&f.folder()), kept);

    // Done: the next start has nothing to go on with, be it deleted by hand since.
    std::fs::remove_dir_all(f.folder()).unwrap();
    let f = f.restarted(NAME).await;
    assert_eq!(f.status().await.state, DictationState::Missing);
}

#[tokio::test]
async fn a_download_cut_short_goes_on_by_itself_from_where_it_stopped() {
    for said in [true, false] {
        let f = fixture();
        let short = match said {
            true => &f.served.cuts,
            false => &f.served.ends,
        };
        short.store(true, Ordering::SeqCst);
        f.download().await;
        let half = f
            .settles("the cut", |status| {
                status.error.is_some().then(|| status.clone())
            })
            .await;
        assert_eq!(
            half.error.as_deref(),
            Some("The connection was cut. It goes on by itself in a moment.")
        );
        assert_eq!(half.state, DictationState::Missing);
        assert!(
            half.completed > 0 && half.completed < half.total,
            "{half:?}"
        );
        f.in_place().await;
        let bytes = f.served.bytes.load(Ordering::SeqCst) as u64;
        assert_eq!(bytes, half.total, "nothing twice");
    }
}

#[tokio::test]
async fn a_site_that_refuses_to_go_on_gives_the_whole_file_again() {
    let f = fixture();
    f.served.never_goes_on.store(true, Ordering::SeqCst);
    f.served.cuts.store(true, Ordering::SeqCst);
    f.download().await;
    f.in_place().await;
    let asked = f.served.asked.lock().unwrap().clone();
    let program = (format!("/{NAME}/program.tar.bz2"), 0);
    assert_eq!(asked[..2], [program.clone(), program]);
    assert_eq!(asked.len(), 2 + MODEL.len(), "{asked:?}");
}

#[tokio::test]
async fn a_connection_that_says_nothing_more_is_taken_for_lost() {
    let f = fixture();
    f.daemon.dictation.assume_waits(Waits {
        stalled: Duration::from_millis(200),
        ..WAITS
    });
    f.served.holds.store(true, Ordering::SeqCst);
    f.download().await;
    let why = f.stops().await;
    assert!(why.starts_with("The connection was cut."), "{why}");
    f.served.holds.store(false, Ordering::SeqCst);
    f.in_place().await;
}

#[tokio::test]
async fn without_the_internet_it_says_so_and_goes_on_once_it_is_back() {
    let site = TcpListener::bind("127.0.0.1:0").unwrap();
    let address = site.local_addr().unwrap();
    drop(site);
    let f = fixture_at(format!("http://{address}"), Arc::default());
    f.download().await;
    let why = f.stops().await;
    assert_eq!(
        why,
        "No internet connection. It goes on by itself once you are back online."
    );
    site::serve(TcpListener::bind(address).unwrap(), published);
    f.in_place().await;
    assert_eq!(f.status().await.error, None);
}

#[tokio::test]
async fn a_restarted_daemon_goes_on_with_a_download_from_where_it_was() {
    let f = fixture();
    f.served.holds.store(true, Ordering::SeqCst);
    f.download().await;
    let half = f
        .settles("half of the program", |status| {
            let half = archive().len() as u64 / 2;
            (status.completed == half).then_some(half)
        })
        .await;
    assert_eq!(f.status().await.state, DictationState::Downloading);
    let f = f.restarted(NAME).await;
    f.served.holds.store(false, Ordering::SeqCst);
    f.in_place().await;
    let asked = f.served.asked.lock().unwrap()[1].clone();
    assert_eq!(asked, (format!("/{NAME}/program.tar.bz2"), half as usize));
}

#[tokio::test]
async fn a_newer_version_brings_its_own_in_place_of_what_was_on_its_way() {
    let f = fixture();
    f.served.holds.store(true, Ordering::SeqCst);
    f.download().await;
    let begun = |status: &DictationStatus| (status.completed > 0).then_some(());
    f.settles("the download", begun).await;
    // Updated meanwhile: the user asked for dictation, not for a version of it.
    let f = f.restarted("2.1-def").await;
    f.settles("the newer one's", begun).await;
    let there = || -> Vec<_> {
        let entries = std::fs::read_dir(f.folder()).unwrap().flatten();
        entries.map(|entry| entry.file_name()).collect()
    };
    assert_eq!(there(), [".download-2.1-def"]);
    f.served.holds.store(false, Ordering::SeqCst);
    f.in_place().await;
    assert_eq!(there(), ["2.1-def"]);
    let asked = f.served.asked.lock().unwrap().clone();
    assert_eq!(asked[1], ("/2.1-def/program.tar.bz2".to_string(), 0));
}

#[tokio::test]
async fn a_file_that_is_not_the_one_published_is_refused_and_comes_again_alone() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let site = format!("http://{}", listener.local_addr().unwrap());
    let altered = Arc::new(std::sync::atomic::AtomicBool::new(true));
    let served = site::serve(listener, {
        let altered = altered.clone();
        move |path| {
            let mut file = published(path);
            if path.ends_with("joiner.int8.onnx") && altered.load(Ordering::SeqCst) {
                file[10] += 1;
            }
            file
        }
    });
    let f = fixture_at(site, served);
    f.download().await;
    let why = f.stops().await;
    assert_eq!(why, "What came was damaged on the way. Try again.");
    assert_eq!(f.status().await.state, DictationState::Missing);
    let sound = f.transcribe(&voice(3)).await;
    assert!(matches!(sound, Err(Error::NotFound(_))), "{sound:?}");

    altered.store(false, Ordering::SeqCst);
    let again = f.download().await;
    assert_eq!(
        (again.state, again.error),
        (DictationState::Downloading, None)
    );
    f.in_place().await;
    let asked = f.served.asked.lock().unwrap().clone();
    assert_eq!(asked.len(), 2 + MODEL.len(), "{asked:?}");
    assert_eq!(asked.last().unwrap().0, format!("/{NAME}/joiner.int8.onnx"));
}

#[tokio::test]
async fn a_site_that_gives_more_than_the_file_does_not_fill_the_disk() {
    const TOO_MUCH: usize = 40_000_000;
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let site = format!("http://{}", listener.local_addr().unwrap());
    let served = site::serve(listener, |path| {
        let mut file = published(path);
        if path.ends_with("tokens.txt") {
            file.resize(TOO_MUCH, 0);
        }
        file
    });
    let f = fixture_at(site, served);
    f.download().await;
    let why = f.stops().await;
    assert_eq!(why, "What came was damaged on the way. Try again.");
    let all = f.status().await.total as usize;
    let bytes = f.served.bytes.load(Ordering::SeqCst);
    assert!(bytes <= all, "{bytes} of {all}");
}

#[tokio::test]
async fn a_site_that_refuses_is_said_and_asked_again_by_the_user() {
    let f = fixture();
    f.served.refuses.store(true, Ordering::SeqCst);
    f.download().await;
    let why = f.stops().await;
    assert_eq!(
        why,
        "The download stopped: its site answered 503 Service Unavailable. Try again later."
    );
    f.served.refuses.store(false, Ordering::SeqCst);
    tokio::time::sleep(WAITS.back * 2).await;
    assert_eq!(f.status().await.error, Some(why));
    f.ready().await;
}

#[tokio::test]
async fn the_room_is_checked_before_anything_is_downloaded() {
    let f = fixture();
    f.daemon.dictation.assume_free_space(300_000_000);
    f.download().await;
    let why = f.stops().await;
    assert_eq!(
        why,
        "Not enough space: it needs 0.5 GB, and 0.3 GB is free. Make some room, then try again."
    );
    assert_eq!(f.downloads(), 0);
    f.daemon.dictation.assume_free_space(ROOMY);
    f.ready().await;
}

#[tokio::test]
async fn removing_it_stops_a_download_and_deletes_what_came_and_nothing_else() {
    let f = fixture();
    let before = files(&f.root);
    f.served.holds.store(true, Ordering::SeqCst);
    f.download().await;
    f.settles("the download", |status| {
        (status.completed > 0).then_some(())
    })
    .await;
    let removed = f.call("dictation.remove").await;
    assert_eq!(removed.state, DictationState::Missing);
    assert_eq!((removed.completed, removed.error), (0, None));
    f.served.holds.store(false, Ordering::SeqCst);
    assert!(!f.folder().exists());
    // Nothing is left to go on with.
    let f = f.restarted(NAME).await;
    assert_eq!(f.status().await.state, DictationState::Missing);

    f.ready().await;
    f.call("dictation.remove").await;
    assert_eq!(f.status().await.state, DictationState::Missing);
    assert!(!f.folder().exists());
    assert!(before.is_subset(&files(&f.root)));
    // There is nothing to remove: it says so all the same.
    f.call("dictation.remove").await;
}

#[tokio::test]
async fn an_older_version_writes_dictations_down_until_this_one_s_is_whole() {
    let f = fixture();
    f.ready().await;
    let sound = voice(3);
    let f = f.restarted("2.1-def").await;
    assert_eq!(f.status().await.state, DictationState::Ready);
    assert_eq!(f.transcribe(&sound).await.unwrap(), "48000");
    let completed = f.status().await.completed;
    assert_eq!(completed, 0, "the newer one is offered, not taken");
    assert_eq!(f.downloads(), 1 + MODEL.len());

    f.served.holds.store(true, Ordering::SeqCst);
    f.download().await;
    f.settles("the newer one", |status| {
        (status.completed > 0).then_some(())
    })
    .await;
    assert_eq!(f.status().await.state, DictationState::Ready);
    assert_eq!(f.transcribe(&sound).await.unwrap(), "48000");
    f.served.holds.store(false, Ordering::SeqCst);
    f.settles("the newer one in place", |status| {
        (status.completed == status.total).then_some(())
    })
    .await;
    f.settles("the older one's end", |_| {
        let kept = std::fs::read_dir(f.folder()).unwrap().flatten();
        let kept: Vec<_> = kept.map(|entry| entry.file_name()).collect();
        (kept == ["2.1-def"]).then_some(())
    })
    .await;
    assert_eq!(f.transcribe(&sound).await.unwrap(), "48000");
}

#[tokio::test]
async fn a_computer_it_does_not_run_on_says_so() {
    let f = fixture();
    f.daemon.dictation.use_pinned(None);
    let status = f.status().await;
    assert_eq!(
        (status.state, status.total),
        (DictationState::Unsupported, 0)
    );
    let refused = f.answer("dictation.download", json!({})).await;
    assert!(
        matches!(&refused, Err(Error::BadRequest(why)) if why.contains("not on this computer")),
        "{refused:?}"
    );
    let refused = f.transcribe(&voice(3)).await;
    assert!(matches!(refused, Err(Error::NotFound(_))), "{refused:?}");
}

#[tokio::test]
async fn a_long_dictation_comes_back_whole_and_in_order() {
    let f = fixture();
    f.ready().await;
    // Said louder and louder: how loud a piece is tells which one it is.
    let louder = |ten: i16| voice(10).into_iter().map(move |one| one / 10 * ten);
    let sound: Vec<i16> = (1..=9).flat_map(louder).collect();
    let text = f.transcribe(&sound).await.unwrap();
    assert_eq!(samples(&text), sound.len());
    let pieces = numbers(&text);
    assert!(pieces.iter().all(|piece| *piece <= 20 * RATE), "{text}");

    f.program_does("says-how-loud", "");
    let loud = numbers(&f.transcribe(&sound).await.unwrap());
    assert_eq!(loud.len(), pieces.len());
    // Too many for one process: the order holds from one to the next as well.
    assert!(loud.len() >= 6, "{loud:?}");
    assert!(loud.is_sorted_by(|one, next| one < next), "{loud:?}");
}

#[tokio::test]
async fn la_ci_does_not_come_back_as_a_saw() {
    let f = fixture();
    f.ready().await;
    f.program_does("says", "Attends que la scie soit verte.");
    let text = f.transcribe(&voice(3)).await.unwrap();
    assert_eq!(text, "Attends que la CI soit verte.");
}

#[tokio::test]
async fn a_dictation_in_which_nobody_speaks_comes_back_empty_and_starts_nothing() {
    let f = fixture();
    f.ready().await;
    f.program_does("fails", "");
    assert_eq!(f.transcribe(&[]).await.unwrap(), "");
    assert_eq!(f.transcribe(&vec![0; 30 * RATE]).await.unwrap(), "");
}

#[tokio::test]
async fn the_trade_s_words_and_the_user_s_repos_are_favoured_and_stay_out_of_the_command() {
    let f = fixture();
    f.ready().await;
    // Thirty names at most, the last used first.
    for day in 1..=30 {
        f.repo(&"a".repeat(day + 1), day);
    }
    f.repo("shop-front", 31);
    f.program_does("says-its-words", "");
    let words = f.transcribe(&voice(3)).await.unwrap();
    assert!(words.contains("▁ r e b a s e\n"), "{words}");
    let names: Vec<&str> = words.lines().rev().take(30).collect();
    assert_eq!(names.last(), Some(&"▁ s h o p - f r o n t"), "{words}");
    assert_eq!(names[0], "▁ a a a", "the one of the first day is left out");

    f.program_does("says-its-command", "");
    let command = f.transcribe(&voice(3)).await.unwrap();
    for option in [
        "--decoding-method=modified_beam_search",
        "--length-reward=0.5",
        "--hotwords-score=2",
        "--hotwords-file=/dev/fd/",
    ] {
        assert!(command.contains(option), "{command}");
    }
    assert!(!command.contains("shop"), "{command}");
}

#[tokio::test]
async fn dictations_are_written_down_one_at_a_time() {
    let f = fixture();
    f.ready().await;
    f.program_does("says-when", "");
    let sound = voice(3);
    let (one, two, three) = tokio::join!(
        f.transcribe(&sound),
        f.transcribe(&sound),
        f.transcribe(&sound)
    );
    let mut times = [one.unwrap(), two.unwrap(), three.unwrap()].map(|times| {
        let (started, ended) = times.split_once('-').unwrap();
        (
            started.parse::<u128>().unwrap(),
            ended.parse::<u128>().unwrap(),
        )
    });
    times.sort();
    assert!(times.is_sorted_by(|one, next| one.1 <= next.0), "{times:?}");
}

#[tokio::test]
async fn the_program_has_the_least_a_system_lets_it_have() {
    let f = fixture();
    f.ready().await;
    let elsewhere = f.root.join("elsewhere");
    std::fs::write(&elsewhere, "the user's").unwrap();
    // What the daemon has open, were it left to what it starts.
    let open = std::fs::File::open(&elsewhere).unwrap();
    // SAFETY: the file is open.
    unsafe { libc::fcntl(open.as_raw_fd(), libc::F_SETFD, 0) };
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let address = listener.local_addr().unwrap();
    f.program_does(
        "says-what-it-has",
        &format!("{}\n{address}", elsewhere.display()),
    );
    let has = f.transcribe(&voice(3)).await.unwrap();
    if cfg!(target_os = "macos") {
        // But its turn before the builds: someone waits.
        let least =
            "environment 0, files 0, reads false, writes false, connects false, in front true";
        assert_eq!(has, least);
    } else {
        assert!(has.starts_with("environment 0, files 0,"), "{has}");
    }
}

#[tokio::test]
async fn what_is_not_a_dictation_is_refused_saying_why() {
    let f = fixture();
    f.ready().await;
    for (audio, why) in [
        (
            "not base64!".to_string(),
            "This dictation is not in base64.",
        ),
        (
            base64::engine::general_purpose::STANDARD.encode([1, 2, 3]),
            "This dictation is not made of 16-bit samples.",
        ),
        (
            base64(&vec![0; 600 * RATE + 1]),
            "This dictation is longer than 10 minutes: say it in several parts.",
        ),
    ] {
        let refused = f
            .answer("dictation.transcribe", json!({ "audio": audio }))
            .await
            .unwrap_err()
            .to_rpc();
        assert_eq!(refused.code, codes::BAD_REQUEST);
        assert_eq!(refused.message, why);
    }
}

#[tokio::test]
async fn without_the_model_a_dictation_is_refused_with_a_code_of_its_own() {
    let f = fixture();
    let refused = f.transcribe(&voice(3)).await.unwrap_err().to_rpc();
    assert_eq!(refused.code, codes::NOT_FOUND);
    f.ready().await;
    // A file deleted by hand is as good as none.
    std::fs::remove_file(f.folder().join(NAME).join("tokens.txt")).unwrap();
    f.settles("its absence", |status| {
        (status.state == DictationState::Missing).then_some(())
    })
    .await;
    let refused = f.transcribe(&voice(3)).await.unwrap_err().to_rpc();
    assert_eq!(refused.code, codes::NOT_FOUND);
    f.ready().await;
}

#[tokio::test]
async fn a_piece_the_program_writes_nothing_of_is_a_failure_rather_than_a_hole() {
    let f = fixture();
    f.ready().await;
    f.program_does("skips-the-last", "");
    let refused = f.transcribe(&voice(30)).await.unwrap_err().to_rpc();
    assert_eq!(refused.code, codes::UNAVAILABLE);
    assert!(refused.message.contains("stopped"), "{}", refused.message);
}

#[tokio::test]
async fn a_program_that_takes_too_long_is_stopped() {
    let f = fixture();
    f.ready().await;
    f.daemon.dictation.assume_waits(Waits {
        process: Duration::from_millis(300),
        ..WAITS
    });
    f.program_does("hangs", "");
    let refused = f.transcribe(&voice(3)).await.unwrap_err().to_rpc();
    assert_eq!(refused.code, codes::UNAVAILABLE);
    assert!(refused.message.contains("too long"), "{}", refused.message);
    f.runs(false).await;
}

/// All that is logged, whichever test does it: one that listened on its own thread alone would miss
/// what another has reached first.
#[derive(Clone, Default)]
struct Logged(Arc<Mutex<Vec<u8>>>);

impl Write for Logged {
    fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
        self.0.lock().unwrap().write(bytes)
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

#[tokio::test]
async fn neither_what_was_said_nor_a_repo_s_name_is_logged_or_told_in_an_error() {
    let logged = Logged::default();
    let writer = logged.clone();
    tracing_subscriber::fmt()
        .with_env_filter("info,chauffeur=trace")
        .with_writer(move || writer.clone())
        .with_ansi(false)
        .init();
    let f = fixture();
    f.ready().await;
    f.repo("walrus-kitchen", 1);
    f.program_does("says-its-words", "");
    let text = f.transcribe(&voice(3)).await.unwrap();
    assert!(text.ends_with("w a l r u s - k i t c h e n"), "{text}");
    f.program_does("fails", "");
    let failed = f.transcribe(&voice(3)).await.unwrap_err().to_rpc();
    assert_eq!(failed.code, codes::UNAVAILABLE);
    assert_eq!(
        failed.message,
        "What you said could not be written down: the program that does it stopped. Try again."
    );
    let logged = String::from_utf8(logged.0.lock().unwrap().clone()).unwrap();
    assert!(logged.contains("dictation written down"), "{logged}");
    assert!(logged.contains("exit status: 255"), "{logged}");
    for secret in ["walrus", "w a l r u s", "r e b a s e"] {
        assert!(!logged.contains(secret), "{secret} in {logged}");
    }
}

#[tokio::test]
async fn nothing_of_a_dictation_has_a_name_on_the_disk() {
    let f = Arc::new(fixture());
    f.ready().await;
    f.program_does("hangs", "");
    // The store's own files come and go.
    let named = |f: &Fixture| {
        let mut files = files(&f.root);
        files.retain(|file| !file.contains(".db"));
        files
    };
    let before = named(&f);
    let dictating = tokio::spawn({
        let f = f.clone();
        async move { f.transcribe(&voice(3)).await }
    });
    f.runs(true).await;
    assert_eq!(named(&f), before);
    dictating.abort();
    f.runs(false).await;
    assert_eq!(named(&f), before);
}

type Socket<S> = tokio_tungstenite::WebSocketStream<S>;

/// Asks for a dictation as the app and the command line do, in one message.
async fn ask<S>(socket: &mut Socket<S>, sound: &[i16])
where
    S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin,
{
    let call = json!({
        "jsonrpc": "2.0", "id": 1, "method": "dictation.transcribe",
        "params": { "audio": base64(sound) }
    });
    let message = tungstenite::Message::text(call.to_string());
    socket.send(message).await.unwrap();
}

async fn heard<S>(socket: &mut Socket<S>) -> Value
where
    S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin,
{
    let answer = socket.next().await.unwrap().unwrap();
    serde_json::from_slice(&answer.into_data()).unwrap()
}

impl Fixture {
    /// The daemon at work, as the app and the command line find it.
    async fn serve(&self) {
        tokio::spawn(chauffeurd::server::serve(self.daemon.clone()));
        for _ in 0..400 {
            if self.daemon.paths.socket.exists() {
                return;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        panic!("the daemon does not serve");
    }

    /// As the app connects.
    async fn app(&self) -> Socket<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>> {
        let info = std::fs::read_to_string(&self.daemon.paths.daemon_info).unwrap();
        let info: Value = serde_json::from_str(&info).unwrap();
        let token = std::fs::read_to_string(&self.daemon.paths.token).unwrap();
        let address = format!("ws://127.0.0.1:{}/ws?token={}", info["port"], token.trim());
        let mut request = address.into_client_request().unwrap();
        let origin = "tauri://localhost".parse().unwrap();
        request.headers_mut().insert("origin", origin);
        tokio_tungstenite::connect_async(request).await.unwrap().0
    }

    /// As the command line connects.
    async fn command_line(&self) -> Socket<tokio::net::UnixStream> {
        let stream = tokio::net::UnixStream::connect(&self.daemon.paths.socket);
        let stream = stream.await.unwrap();
        let connected = tokio_tungstenite::client_async("ws://localhost/ws", stream).await;
        connected.unwrap().0
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn the_longest_dictation_goes_through_the_daemon_s_own_sockets() {
    let f = fixture();
    f.ready().await;
    f.serve().await;
    let (mut app, mut command_line) = (f.app().await, f.command_line().await);
    let text = |answer: Value| match answer["result"]["text"].as_str() {
        Some(text) => samples(text),
        None => panic!("{answer}"),
    };
    // The most the app records.
    let five_minutes = voice(5 * 60);
    ask(&mut app, &five_minutes).await;
    ask(&mut command_line, &five_minutes).await;
    assert_eq!(text(heard(&mut app).await), five_minutes.len());
    assert_eq!(text(heard(&mut command_line).await), five_minutes.len());
    // The most there may be, spoken at its end alone: its message is as large.
    let mut ten_minutes = vec![0; 590 * RATE];
    ten_minutes.extend(voice(10));
    ask(&mut app, &ten_minutes).await;
    assert!(text(heard(&mut app).await) >= 10 * RATE);
    ten_minutes.push(0);
    ask(&mut app, &ten_minutes).await;
    let refused = heard(&mut app).await;
    assert_eq!(refused["error"]["code"], codes::BAD_REQUEST, "{refused}");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_dictation_stops_with_whoever_asked_for_it_and_with_the_daemon() {
    let f = fixture();
    f.ready().await;
    f.serve().await;
    f.program_does("hangs", "");
    let mut app = f.app().await;
    ask(&mut app, &voice(3)).await;
    f.runs(true).await;
    drop(app);
    f.runs(false).await;

    // Whoever waited for its turn gets it.
    f.program_no_longer("hangs");
    let mut command_line = f.command_line().await;
    ask(&mut command_line, &voice(3)).await;
    assert_eq!(heard(&mut command_line).await["result"]["text"], "48000");

    f.program_does("hangs", "");
    ask(&mut command_line, &voice(3)).await;
    f.runs(true).await;
    f.daemon.shutdown.cancel();
    f.runs(false).await;
}

impl Fixture {
    fn bundle(&self) {
        let dir = self.folder().join(NAME);
        std::fs::copy(
            dir.join("bin/sherpa-onnx-offline"),
            dir.join("chauffeur-dictation"),
        )
        .unwrap();
        let suffix = std::env::consts::DLL_SUFFIX;
        for lib in ["libsherpa-onnx-c-api", "libonnxruntime"] {
            std::fs::write(dir.join(format!("{lib}{suffix}")), []).unwrap();
        }
        self.daemon.dictation.use_helper_dir(dir);
    }
    async fn preview(&self, x: &[i16]) -> Value {
        self.answer("dictation.preview", json!({"audio":base64(x)}))
            .await
            .unwrap()
    }
}

#[cfg(target_os = "macos")]
#[tokio::test]
async fn preview_through_a_symlink_uses_the_real_bundle_paths() {
    let f = fixture();
    f.ready().await;
    f.bundle();
    let link = f.root.join("linked-app");
    std::os::unix::fs::symlink(f.folder().join(NAME), &link).unwrap();
    f.daemon.dictation.use_helper_dir(link);
    assert_eq!(f.preview(&[]).await, json!({"settled":null,"text":""}));
}

#[tokio::test]
async fn done_uses_the_same_process_then_releases_it() {
    let f = fixture();
    f.ready().await;
    f.bundle();
    assert_eq!(f.preview(&[]).await, json!({"settled":null,"text":""}));
    f.runs(true).await;
    let sound = voice(3);
    let result = f.preview(&sound).await;
    assert!(result["text"].as_str().unwrap().starts_with("la CI "));
    assert!(result["settled"].is_null());
    assert_eq!(result["text"], f.transcribe(&sound).await.unwrap());
    f.runs(false).await;
    assert_eq!(f.transcribe(&sound).await.unwrap(), "48000");
}

#[tokio::test]
async fn a_broken_preview_cannot_lose_the_final_dictation() {
    let f = fixture();
    f.ready().await;
    f.daemon.dictation.use_helper_dir(f.root.clone());
    assert!(matches!(
        f.answer("dictation.preview", json!({"audio":""})).await,
        Err(Error::NotFound(_))
    ));
    f.bundle();
    f.preview(&[]).await;
    f.program_does("bad", "");
    assert_eq!(f.transcribe(&voice(3)).await.unwrap(), "48000");
    f.runs(false).await;
}

#[tokio::test]
async fn a_pause_settles_a_prefix_and_a_full_window_has_two_independent_texts() {
    let f = fixture();
    f.ready().await;
    f.bundle();
    let mut x = voice(3);
    x.extend(vec![0; RATE]);
    let reply = f.preview(&x).await;
    assert_eq!(reply["text"], "");
    let n = reply["settled"]["samples"].as_u64().unwrap();
    assert!((48000..=54000).contains(&n));
    assert!(
        reply["settled"]["text"]
            .as_str()
            .unwrap()
            .starts_with("la CI ")
    );
    let reply = f.preview(&voice(20)).await;
    for text in [&reply["text"], &reply["settled"]["text"]] {
        assert!(text.as_str().unwrap().starts_with("la CI "));
    }
    assert!(reply["settled"]["samples"].as_u64().unwrap() >= 10 * RATE as u64);
    f.call("dictation.remove").await;
    f.runs(false).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_prepared_model_leaves_when_the_app_disconnects() {
    let f = fixture();
    f.ready().await;
    f.bundle();
    f.serve().await;
    let mut app = f.app().await;
    let message =
        json!({"jsonrpc":"2.0","id":1,"method":"dictation.preview","params":{"audio":""}});
    app.send(tungstenite::Message::text(message.to_string()))
        .await
        .unwrap();
    assert_eq!(heard(&mut app).await["result"]["text"], "");
    f.runs(true).await;
    drop(app);
    tokio::time::timeout(Duration::from_secs(3), f.runs(false))
        .await
        .unwrap();
}

#[tokio::test]
async fn only_the_last_waiting_preview_survives() {
    let f = fixture();
    f.ready().await;
    f.bundle();
    let call = || f.answer("dictation.preview", json!({"audio":""}));
    // The first request holds the turn while its blocking work is being done.
    let (first, middle, last) = tokio::join!(biased;call(),call(),call());
    assert!(first.is_ok() && last.is_ok());
    assert!(matches!(middle, Err(Error::Unavailable(_))));
}

#[tokio::test]
async fn an_idle_preview_leaves_and_a_new_one_can_start() {
    let f = fixture();
    let idle = Duration::from_millis(800);
    f.daemon.dictation.assume_waits(Waits { idle, ..WAITS });
    f.ready().await;
    f.bundle();
    f.preview(&[]).await;
    f.runs(true).await;
    tokio::time::sleep(idle / 4).await;
    assert!(!f.running().is_empty());
    tokio::time::timeout(Duration::from_secs(3), f.runs(false))
        .await
        .unwrap();
    f.preview(&[]).await;
    f.runs(true).await;
}

#[tokio::test]
async fn previews_accept_thirty_seconds_and_reject_invalid_samples() {
    let f = fixture();
    f.ready().await;
    f.bundle();
    let silence = vec![0; 30 * RATE];
    let reply = f.preview(&silence).await;
    assert_eq!(reply["settled"]["samples"], 30 * RATE - 4800);
    assert_eq!(reply["settled"]["text"], "");
    assert_eq!(reply["text"], "");
    for audio in [
        base64(&vec![0; 30 * RATE + 1]),
        "AQ==".to_string(),
        "!".to_string(),
    ] {
        assert!(matches!(
            f.answer("dictation.preview", json!({"audio":audio})).await,
            Err(Error::BadRequest(_))
        ));
    }
}
