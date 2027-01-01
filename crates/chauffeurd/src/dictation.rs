//! Dictation: what the user says, written down by a model that runs on this computer
//! (docs/adr/dictation-on-this-computer.md). The program and the model are downloaded when the user
//! asks for them, checked, and put in place in one move: a folder that is there is whole. A bundled
//! helper serves previews and the final text. Without it the downloaded program
//! reads anonymous WAV files. Neither the voice, the favoured words nor the text
//! are kept or logged.

mod live;
pub(crate) use live::CONNECTION;
mod sound;
mod words;

use std::ffi::{OsStr, OsString};
use std::fs::File;
use std::io::{Seek, Write};
use std::os::fd::AsRawFd;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, Mutex, Weak};
use std::time::{Duration, Instant};

use anyhow::Context;
use base64::Engine;
use chauffeur_protocol::client::{
    DictationState, DictationStatus, DictationTranscribeParams, DictationTranscribeResult,
};
use serde::Deserialize;
use tokio::process::Command;
use tokio::sync::Notify;
use tokio_util::sync::CancellationToken;

use crate::fetch::{self, Altered, Published};
use crate::ollama::is_executable;
use crate::procs::{Lasting, spawn_when_free};
use crate::store::Store;
use crate::{Daemon, Error, Result};

/// The program and the model Chauffeur downloads: an upgrade changes them and the checksums of
/// `pinned_for` together.
const PROGRAM_VERSION: &str = "2.0.4";
const MODEL_REVISION: &str = "1b9656b62082e659d631466eedad15e7fa75b2e0";
const PROGRAMS: &str = "https://github.com/k2-fsa/sherpa-onnx/releases/download";
const MODELS: &str =
    "https://huggingface.co/csukuangfj/sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8/resolve";

/// What is kept of the program's archive.
const PROGRAM: &str = "bin/sherpa-onnx-offline";
const LIBRARY: &str = if cfg!(target_os = "macos") {
    "lib/libonnxruntime.dylib"
} else {
    "lib/libonnxruntime.so"
};
/// The model's files.
const ENCODER: &str = "encoder.int8.onnx";
const DECODER: &str = "decoder.int8.onnx";
const JOINER: &str = "joiner.int8.onnx";
const TOKENS: &str = "tokens.txt";
/// A file that sets the library for this system, and what it holds: threads that sleep while they wait
/// for one another. Turning in circles, they take the cores from the one they wait for during a build.
const TUNING: Option<(&str, &str)> = if cfg!(target_os = "macos") {
    Some((
        "library.conf",
        "SessionConfig.session.intra_op.allow_spinning=0\n",
    ))
} else {
    None
};
/// What starts the name of the folder a download fills.
const PARTIAL: &str = ".download-";

/// In the store while the user's yes to a download holds.
const ASKED: &str = "dictation.downloading";
/// The longest dictation: 26 MB of a message, which takes 64 at most.
const LONGEST_MINUTES: usize = 10;
const LONGEST: usize = LONGEST_MINUTES * 60 * sound::RATE;

/// What a process may do on macOS: run its program and read its folder, the system's libraries and
/// what it is given by number. It reaches no network and writes nowhere.
const CONFINED: &str = r#"(version 1)
(deny default)
(allow process-exec (literal (param "PROGRAM")))
(allow sysctl-read)
(allow file-read-metadata)
(allow file-read*
    (subpath (param "FOLDER"))
    (literal (param "PROGRAM"))
    (literal (param "API"))
    (literal (param "RUNTIME"))
    (subpath "/usr/lib")
    (subpath "/System/Library")
    (subpath "/System/Volumes/Preboot/Cryptexes")
    (subpath "/private/var/db/dyld")
    (subpath "/dev/fd")
    (literal "/")
    (literal "/dev/null")
    (literal "/dev/urandom"))"#;

/// What a version of Chauffeur downloads for one system.
#[derive(Clone, Debug)]
pub struct Pinned {
    /// Of the folder it is put in: the program's version and the model's revision.
    pub name: String,
    /// An archive.
    pub program: Published,
    pub model: Vec<Published>,
}

impl Pinned {
    fn files(&self) -> impl Iterator<Item = &Published> {
        [&self.program].into_iter().chain(&self.model)
    }

    fn size(&self) -> u64 {
        self.files().map(|file| file.size).sum()
    }
}

/// What is downloaded for this system; none where it does not run.
fn pinned_for(os: &str, arch: &str) -> Option<Pinned> {
    let (build, size, sha256) = match (os, arch) {
        ("macos", "aarch64") => (
            "osx-arm64-shared-no-tts",
            30_081_908,
            "3cc8adbcccd438e6246c830ad27dff1bae7606fe83353a0af513b4c920dda824",
        ),
        ("linux", "x86_64") => (
            "linux-x64-shared-no-tts",
            41_877_951,
            "cfcec5d93bf52bd3d4653fe766a6cf6018ca2986563a4245617b9353c1eb1327",
        ),
        ("linux", "aarch64") => (
            "linux-aarch64-shared-cpu",
            43_867_763,
            "e17a7c8a8871863f7d6ea5521d33b1ac9700dbf5ee131772834fbe17a1eced4e",
        ),
        _ => return None,
    };
    let published = |url: String, size: u64, sha256: &str| Published {
        url,
        size,
        sha256: sha256.into(),
    };
    let archive = format!("sherpa-onnx-v{PROGRAM_VERSION}-{build}.tar.bz2");
    let model = [
        (
            ENCODER,
            653_312_901,
            "75746d7d8c3c386eb12e4a853f97bc821c577f2635aba078777ed3466c5dfd2f",
        ),
        (
            DECODER,
            11_845_274,
            "0222a86147299d4dee90edf95b6d13827edb42ad8b7c9cf0b2582f030937c0b5",
        ),
        (
            JOINER,
            6_355_277,
            "cbd02f3696e9944970111fb439d9c3fd365a80374565f13f2b9c7007d253fc98",
        ),
        (
            TOKENS,
            93_939,
            "d58544679ea4bc6ac563d1f545eb7d474bd6cfa467f0a6e2c1dc1c7d37e3c35d",
        ),
    ];
    Some(Pinned {
        name: format!("{PROGRAM_VERSION}-{}", &MODEL_REVISION[..8]),
        program: published(
            format!("{PROGRAMS}/v{PROGRAM_VERSION}/{archive}"),
            size,
            sha256,
        ),
        model: model
            .into_iter()
            .map(|(file, size, sha256)| {
                published(format!("{MODELS}/{MODEL_REVISION}/{file}"), size, sha256)
            })
            .collect(),
    })
}

/// How long it waits; tests wait less.
#[derive(Clone, Copy, Debug)]
pub struct Waits {
    /// How long to keep the recognizer between previews.
    pub idle: Duration,
    /// For more of a download, before its connection is taken for lost.
    pub stalled: Duration,
    /// Before it looks again whether the internet is back.
    pub back: Duration,
    /// For one process, which is given 80 seconds of sound at most: it takes ten or so on a slow
    /// computer.
    pub process: Duration,
}

/// A download the user asked for, until all is in place or they give it up.
#[derive(Default)]
struct Download {
    /// All came: it is checked and unpacked.
    preparing: bool,
    /// What stopped it and what to do about it, in a sentence for the user.
    stopped: Option<String>,
    /// The user asks to go on.
    again: Arc<Notify>,
    off: CancellationToken,
    finished: CancellationToken,
}

pub struct Dictation {
    daemon: Weak<Daemon>,
    http: reqwest::Client,
    pinned: Mutex<Option<Pinned>>,
    waits: Mutex<Waits>,
    assumed_free_space: Mutex<Option<u64>>,
    download: Mutex<Option<Download>>,
    /// Held by the dictation being written down, and by whoever replaces or deletes what does it.
    turn: live::Turn,
    waiting: Mutex<CancellationToken>,
    helper_dir: Mutex<Option<PathBuf>>,
}

impl Dictation {
    pub fn new(daemon: Weak<Daemon>) -> Self {
        Dictation {
            daemon,
            http: reqwest::Client::new(),
            pinned: Mutex::new(pinned_for(std::env::consts::OS, std::env::consts::ARCH)),
            waits: Mutex::new(Waits {
                idle: Duration::from_secs(10),
                stalled: fetch::STALLED,
                back: Duration::from_secs(15),
                process: Duration::from_secs(120),
            }),
            assumed_free_space: Mutex::new(None),
            download: Mutex::new(None),
            turn: Arc::default(),
            waiting: Mutex::default(),
            helper_dir: Mutex::default(),
        }
    }

    /// Tests publish files of their own; none is a system it does not run on.
    pub fn use_pinned(&self, pinned: Option<Pinned>) {
        *self.pinned.lock().unwrap() = pinned;
    }

    pub fn assume_waits(&self, waits: Waits) {
        *self.waits.lock().unwrap() = waits;
    }

    pub fn assume_free_space(&self, bytes: u64) {
        *self.assumed_free_space.lock().unwrap() = Some(bytes);
    }

    fn d(&self) -> Arc<Daemon> {
        self.daemon.upgrade().expect("daemon alive")
    }

    fn root(&self) -> PathBuf {
        self.d().paths.home.join("dictation")
    }

    fn waits(&self) -> Waits {
        *self.waits.lock().unwrap()
    }

    /// `Ready` as long as `transcribe` works. An older version does until this one's is in place: the
    /// bytes then say how much of this one is there.
    pub fn status(&self) -> DictationStatus {
        let Some(pinned) = self.pinned.lock().unwrap().clone() else {
            return DictationStatus {
                state: DictationState::Unsupported,
                completed: 0,
                total: 0,
                error: None,
            };
        };
        let download = self.download.lock().unwrap();
        let download = download.as_ref();
        let under_way = download.filter(|download| download.stopped.is_none());
        let preparing = under_way.is_some_and(|download| download.preparing);
        let state = match under_way {
            _ if self.installed().is_some() => DictationState::Ready,
            Some(_) if preparing => DictationState::Preparing,
            Some(_) => DictationState::Downloading,
            None => DictationState::Missing,
        };
        let all = preparing || whole(&self.root().join(&pinned.name));
        DictationStatus {
            state,
            completed: if all {
                pinned.size()
            } else {
                self.downloaded(&pinned)
            },
            total: pinned.size(),
            error: download.and_then(|download| download.stopped.clone()),
        }
    }

    /// Starts downloading what is missing, or goes on where it stopped; under way, one more call
    /// changes nothing.
    pub fn download(&self) -> Result<DictationStatus> {
        let pinned = self.pinned.lock().unwrap().clone().ok_or_else(|| {
            Error::BadRequest(
                "Dictation runs on Macs with an Apple chip and on Linux (x86_64, arm64), not on this computer."
                    .into(),
            )
        })?;
        let d = self.d();
        if whole(&self.root().join(&pinned.name)) {
            d.store.kv_delete(ASKED)?;
        } else {
            d.store.kv_set(ASKED, "yes")?;
            self.start(&d, pinned);
        }
        Ok(self.status())
    }

    /// As the daemon starts: goes on with what the user asked for before it stopped.
    pub fn resume(&self) {
        let asked = self.d().store.kv_get(ASKED);
        if let Err(error) = asked.and_then(|asked| asked.map(|_| self.download()).transpose()) {
            tracing::warn!(%error, "could not go on with the download of dictation");
        }
    }

    /// Stops a download and deletes all that came, once the dictation being written down is.
    pub async fn remove(&self) -> Result<DictationStatus> {
        let stopped = {
            let download = self.download.lock().unwrap();
            download.as_ref().map(|download| {
                download.off.cancel();
                download.finished.clone()
            })
        };
        if let Some(finished) = stopped {
            finished.cancelled().await;
        }
        self.d().store.kv_delete(ASKED)?;
        let mut turn = self.turn.lock().await;
        live::stop(&mut turn).await;
        match std::fs::remove_dir_all(self.root()) {
            Err(error) if error.kind() != std::io::ErrorKind::NotFound => {
                let error = anyhow::Error::from(error);
                Err(error.context("deleting what dictation downloaded").into())
            }
            _ => Ok(self.status()),
        }
    }

    fn start(&self, d: &Arc<Daemon>, pinned: Pinned) {
        let mut download = self.download.lock().unwrap();
        if let Some(download) = &mut *download {
            if download.stopped.take().is_some() {
                download.again.notify_one();
            }
            return;
        }
        let download = download.insert(Download::default());
        let (again, off) = (download.again.clone(), download.off.clone());
        let finished = download.finished.clone();
        let d = d.clone();
        tokio::spawn(async move {
            let _finished = finished.drop_guard();
            tokio::select! {
                () = d.dictation.bring(&pinned, &again) => {}
                () = off.cancelled() => {}
                // The next daemon goes on with it.
                () = d.shutdown.cancelled() => {}
            }
            *d.dictation.download.lock().unwrap() = None;
        });
    }

    /// Until all is in place: what stops it is said, then it goes on once the user asks again, or by
    /// itself once the connection it lost is back.
    async fn bring(&self, pinned: &Pinned, again: &Notify) {
        while let Err(error) = self.install(pinned).await {
            let (why, connection) = self.why(pinned, &error).await;
            tracing::warn!(error = format!("{error:#}"), "could not download dictation");
            self.now(|download| {
                download.preparing = false;
                download.stopped = Some(why);
            });
            tokio::select! {
                () = again.notified() => {}
                () = self.back_online(pinned), if connection => {
                    self.now(|download| download.stopped = None);
                }
            }
        }
    }

    fn now(&self, change: impl FnOnce(&mut Download)) {
        if let Some(download) = self.download.lock().unwrap().as_mut() {
            change(download);
        }
    }

    async fn back_online(&self, pinned: &Pinned) {
        loop {
            tokio::time::sleep(self.waits().back).await;
            if fetch::online(&self.http, &pinned.program.url).await {
                return;
            }
        }
    }

    async fn install(&self, pinned: &Pinned) -> anyhow::Result<()> {
        let root = self.root();
        let partial = partial(&root, pinned);
        std::fs::create_dir_all(&partial)?;
        // What another version was downloading is of no use to this one.
        sweep(&root, |path| is_partial(path) && path != partial);
        if let Some(no_room) = self.no_room(pinned) {
            anyhow::bail!(no_room);
        }
        for file in pinned.files() {
            let to = partial.join(file.name());
            fetch::download(&self.http, file, &to, self.waits().stalled, |_| {}).await?;
        }
        self.now(|download| download.preparing = true);
        for file in pinned.files() {
            fetch::check(file, &partial.join(file.name())).await?;
        }
        let mut turn = self.turn.clone().lock_owned().await;
        live::stop(&mut turn).await;
        let (d, pinned) = (self.d(), pinned.clone());
        // Once started it goes to its end, whoever waits for it: it keeps the turn meanwhile.
        tokio::task::spawn_blocking(move || {
            let _turn = turn;
            put_in_place(&root, &pinned, &d.store)
        })
        .await?
    }

    /// How much of it came, in bytes.
    fn downloaded(&self, pinned: &Pinned) -> u64 {
        let partial = partial(&self.root(), pinned);
        let came = |file: &Published| {
            let kept = std::fs::metadata(partial.join(file.name()));
            kept.map_or(0, |kept| kept.len()).min(file.size)
        };
        pinned.files().map(came).sum()
    }

    /// What to say when the disk has no room for the rest.
    fn no_room(&self, pinned: &Pinned) -> Option<String> {
        let assumed = *self.assumed_free_space.lock().unwrap();
        let free = assumed.or_else(|| chauffeur_design::free_bytes(&self.d().paths.home));
        // Unknown, it stops nothing.
        let free = free.unwrap_or(u64::MAX);
        fetch::no_room(pinned.size() - self.downloaded(pinned), free, "")
    }

    /// Why a download stopped and what to do about it, and whether the connection did it.
    async fn why(&self, pinned: &Pinned, error: &anyhow::Error) -> (String, bool) {
        if let Some(no_room) = self.no_room(pinned) {
            return (no_room, false);
        }
        if error.is::<Altered>() {
            return ("What came was damaged on the way. Try again.".into(), false);
        }
        let answered = error.downcast_ref().and_then(reqwest::Error::status);
        if let Some(status) = answered {
            let why = format!("The download stopped: its site answered {status}. Try again later.");
            return (why, false);
        }
        if !fetch::online(&self.http, &pinned.program.url).await {
            return (fetch::OFFLINE.into(), true);
        }
        if fetch::cut(error) {
            return (fetch::WAS_CUT.into(), true);
        }
        (format!("The download stopped: {error:#}"), false)
    }

    /// The folder of what writes dictations down: this version's, or an older one's until then.
    fn installed(&self) -> Option<PathBuf> {
        let name = self.pinned.lock().unwrap().as_ref()?.name.clone();
        let root = self.root();
        let older = std::fs::read_dir(&root).into_iter().flatten().flatten();
        let older = older.map(|entry| entry.path());
        [root.join(name)]
            .into_iter()
            .chain(older.filter(|path| !is_partial(path)))
            .find(|folder| whole(folder))
    }

    /// The text of what was said, empty when nothing was. One dictation at a time: the next one waits.
    /// Given up (dropped), its process is stopped.
    pub async fn transcribe(
        &self,
        params: DictationTranscribeParams,
    ) -> Result<DictationTranscribeResult> {
        let asked = Instant::now();
        let heard = tokio::task::spawn_blocking(move || Heard::of(&params.audio));
        let heard = heard.await.context("cutting a dictation")??;
        let mut turn = self.turn.lock().await;
        let folder = self.installed().ok_or_else(|| {
            Error::NotFound(
                "What writes dictations down is not on this computer: download it first, in Settings."
                    .into(),
            )
        })?;
        let folder = folder.canonicalize()?;
        let mut text =
            match live::finish(&mut turn, &folder, &heard.sounds, self.waits().process).await {
                Some(text) => text,
                None => {
                    let tokens = std::fs::read_to_string(folder.join(TOKENS))?;
                    let words = words::favoured(&tokens, &self.repo_names()?);
                    let mut text = Vec::new();
                    for sounds in &heard.sounds {
                        text.extend(self.write_down(&folder, &words, sounds).await?);
                    }
                    text
                }
            };
        tracing::info!(
            seconds = heard.seconds,
            took_ms = asked.elapsed().as_millis() as u64,
            "dictation written down"
        );
        text.retain(|text| !text.is_empty());
        Ok(DictationTranscribeResult {
            text: words::mended(&text.join(" ")).into_owned(),
        })
    }

    /// The names of the repos workspaces are made with, the last used first.
    fn repo_names(&self) -> Result<Vec<String>> {
        let used = self.d().store.last_use_by_clone()?;
        let mut used: Vec<(String, String)> = used.into_iter().collect();
        used.sort_by(|a, b| b.1.cmp(&a.1));
        let name = |clone: &str| Some(Path::new(clone).file_name()?.to_str()?.to_string());
        Ok(used
            .iter()
            .filter_map(|(clone, _)| name(clone))
            .filter(|name| crate::repos::validate_repo_name(name).is_ok())
            .collect())
    }

    /// What one process writes for each of `sounds`, in their order.
    async fn write_down(
        &self,
        folder: &Path,
        words: &str,
        sounds: &[Vec<u8>],
    ) -> Result<Vec<String>> {
        let failed = |why: &str| {
            Error::Unavailable(format!("What you said could not be written down: {why}"))
        };
        let home = self.d().paths.home.clone();
        let given = [words.as_bytes()].into_iter();
        let given = given.chain(sounds.iter().map(Vec::as_slice));
        let given = given.map(|bytes| unnamed(&home, bytes));
        let given = given.collect::<std::io::Result<Vec<File>>>();
        let given = given.context("keeping what you said for the time it is written down")?;
        let mut command = program(folder, &given, None);
        let child = spawn_when_free(|| command.spawn()).await.map_err(|error| {
            tracing::warn!(%error, "could not start what writes dictations down");
            failed("the program that does it does not start. Remove dictation in Settings, then download it again.")
        })?;
        let patience = self.waits().process;
        let over = tokio::time::timeout(patience, child.wait_with_output());
        let output = over.await.map_err(|_| {
            tracing::warn!(
                ?patience,
                "stopped what writes dictations down, too long at it"
            );
            failed("it took too long, this computer may be too busy. Try again in a moment.")
        })??;
        let texts = texts(&output.stdout);
        if !output.status.success() || texts.len() != sounds.len() {
            // What it says of it is not logged: the favoured words may be in there.
            tracing::warn!(
                status = %output.status,
                asked = sounds.len(),
                written = texts.len(),
                "what writes dictations down failed"
            );
            return Err(failed("the program that does it stopped. Try again."));
        }
        Ok(texts)
    }
}

/// A dictation as processes are given it.
struct Heard {
    seconds: usize,
    /// The sound files of each process.
    sounds: Vec<Vec<Vec<u8>>>,
}

impl Heard {
    /// Cuts the samples of a call, or says why they are refused.
    fn of(audio: &str) -> Result<Heard> {
        let refused = |why: String| Error::BadRequest(format!("This dictation {why}"));
        // Two bytes a sample, and four characters for three bytes.
        if audio.len() > (LONGEST * 2).div_ceil(3) * 4 {
            return Err(refused(format!(
                "is longer than {LONGEST_MINUTES} minutes: say it in several parts."
            )));
        }
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(audio)
            .map_err(|_| refused("is not in base64.".into()))?;
        let (samples, rest) = bytes.as_chunks::<2>();
        if !rest.is_empty() {
            return Err(refused("is not made of 16-bit samples.".into()));
        }
        let samples: Vec<i16> = samples.iter().copied().map(i16::from_le_bytes).collect();
        let process = |pieces: Vec<&[i16]>| pieces.into_iter().map(sound::wav).collect();
        Ok(Heard {
            seconds: samples.len() / sound::RATE,
            sounds: sound::spoken(&samples).into_iter().map(process).collect(),
        })
    }
}

/// Where what `pinned` names is downloaded, until it is whole.
fn partial(root: &Path, pinned: &Pinned) -> PathBuf {
    root.join(format!("{PARTIAL}{}", pinned.name))
}

fn is_partial(path: &Path) -> bool {
    let name = path.file_name().unwrap_or_default();
    name.to_string_lossy().starts_with(PARTIAL)
}

/// Whether all that `program` names is in `folder`.
fn whole(folder: &Path) -> bool {
    let tuning = TUNING.map(|(file, _)| file);
    let files = [LIBRARY, ENCODER, DECODER, JOINER, TOKENS];
    let mut files = files.into_iter().chain(tuning);
    is_executable(&folder.join(PROGRAM)) && files.all(|file| folder.join(file).is_file())
}

/// Unpacks the program beside the model, then gives the folder its name. Other versions then go.
fn put_in_place(root: &Path, pinned: &Pinned, store: &Store) -> anyhow::Result<()> {
    let partial = partial(root, pinned);
    let archive = partial.join(pinned.program.name());
    let mut tar = tar::Archive::new(bzip2::read::BzDecoder::new(File::open(&archive)?));
    for entry in tar.entries()? {
        let mut entry = entry?;
        let path = entry.path()?.into_owned();
        // All is in one folder, named after the version.
        if let Some(kept) = [PROGRAM, LIBRARY].iter().find(|kept| path.ends_with(kept)) {
            let to = partial.join(kept);
            std::fs::create_dir_all(to.parent().expect("a folder of `partial`"))?;
            entry.unpack(to)?;
        }
    }
    if let Some((file, text)) = TUNING {
        std::fs::write(partial.join(file), text)?;
    }
    anyhow::ensure!(whole(&partial), "a file is missing in what came");
    std::fs::remove_file(&archive)?;
    let folder = root.join(&pinned.name);
    if folder.exists() {
        std::fs::remove_dir_all(&folder)?;
    }
    // Before, not after: a yes that stays would bring the next version without a click.
    store.kv_delete(ASKED)?;
    std::fs::rename(&partial, &folder)?;
    sweep(root, |path| path != folder);
    tracing::info!(name = pinned.name, "dictation is in place");
    Ok(())
}

/// Deletes what of `root` has to go; what resists is for the next time.
fn sweep(root: &Path, goes: impl Fn(&Path) -> bool) {
    for entry in std::fs::read_dir(root).into_iter().flatten().flatten() {
        let path = entry.path();
        if goes(&path) {
            let _ = std::fs::remove_dir_all(&path).or_else(|_| std::fs::remove_file(&path));
        }
    }
}

/// `bytes` in a file that has no name already: only its number leads to it, and nothing of it stays
/// once it is closed, whatever happens.
fn unnamed(folder: &Path, bytes: &[u8]) -> std::io::Result<File> {
    let mut file = tempfile::tempfile_in(folder)?;
    file.write_all(bytes)?;
    file.rewind()?;
    Ok(file)
}

/// The command that writes down `given`, the favoured words then the sounds, with the least this
/// system lets it have: no environment, nothing the daemon has open but those files, and on macOS
/// what `CONFINED` allows. `folder` has no link in its path, which the confinement would not follow.
fn program(folder: &Path, given: &[File], helper: Option<(&Path, &Path)>) -> Command {
    let option = |name: &str, value: &dyn AsRef<OsStr>| {
        let mut option = OsString::from(name);
        option.push(value);
        option
    };
    let program = helper.map_or_else(|| folder.join(PROGRAM), |(path, _)| path.to_owned());
    let mut command = if cfg!(target_os = "macos") {
        let mut command = Command::new("/usr/bin/sandbox-exec");
        command
            .arg("-D")
            .arg(option("PROGRAM=", &program))
            .arg("-D")
            .arg(option("FOLDER=", &folder))
            .arg("-D")
            .arg(option(
                "API=",
                &helper.map_or_else(|| folder.join(LIBRARY), |(_, dir)| dir.join(live::API)),
            ))
            .arg("-D")
            .arg(option(
                "RUNTIME=",
                &helper.map_or_else(|| folder.join(LIBRARY), |(_, dir)| dir.join(live::RUNTIME)),
            ))
            .args(["-p", CONFINED])
            .arg(&program);
        command
    } else {
        Command::new(&program)
    };
    let numbers: Vec<i32> = given.iter().map(AsRawFd::as_raw_fd).collect();
    let mut given = numbers.iter().map(|number| format!("/dev/fd/{number}"));
    let library = match TUNING {
        Some((file, _)) => option("--provider=cpu:", &folder.join(file)),
        None => "--provider=cpu".into(),
    };
    if let Some((_, dir)) = helper {
        command
            .arg(dir.join(live::API))
            .args([ENCODER, DECODER, JOINER, TOKENS].map(|file| folder.join(file)))
            .arg(library.to_string_lossy().trim_start_matches("--provider="))
            .arg(threads().to_string())
            .arg(given.next().expect("words"))
            .stdin(Stdio::piped());
    } else {
        command
            .arg("--model-type=nemo_transducer")
            .arg(option("--encoder=", &folder.join(ENCODER)))
            .arg(option("--decoder=", &folder.join(DECODER)))
            .arg(option("--joiner=", &folder.join(JOINER)))
            .arg(option("--tokens=", &folder.join(TOKENS)))
            .arg(library)
            .arg(format!("--num-threads={}", threads()))
            // The plain search loses whole sentences.
            .arg("--decoding-method=modified_beam_search")
            .arg("--max-active-paths=4")
            .arg("--length-reward=0.5")
            // From 3, it writes the favoured words in silences.
            .arg("--hotwords-score=2")
            .arg(option(
                "--hotwords-file=",
                &given.next().expect("the favoured words"),
            ))
            .args(given)
            .stdin(Stdio::null());
    }
    command
        .current_dir("/")
        .env_clear()
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .lasting();
    // SAFETY: what runs between fork and exec makes system calls, and one Mach call, which takes
    // neither memory nor a lock.
    unsafe {
        command.pre_exec(move || {
            #[cfg(target_os = "macos")]
            go_in_front();
            for number in &numbers {
                if libc::fcntl(*number, libc::F_SETFD, 0) == -1 {
                    return Err(std::io::Error::last_os_error());
                }
            }
            Ok(())
        });
    }
    command
}

/// Has macOS run what this process becomes as it runs the app in front: someone waits for it, and the
/// builds of a few agents take every core. Refused, it only takes longer.
#[cfg(target_os = "macos")]
fn go_in_front() {
    // As in <mach/task_policy.h>.
    const TASK_CATEGORY_POLICY: u32 = 1;
    const TASK_FOREGROUND_APPLICATION: i32 = 1;
    unsafe extern "C" {
        static mach_task_self_: u32;
        fn task_policy_set(task: u32, flavor: u32, policy: *const i32, count: u32) -> i32;
    }
    let role = TASK_FOREGROUND_APPLICATION;
    // SAFETY: the policy is that one number, read during the call only.
    unsafe { task_policy_set(mach_task_self_, TASK_CATEGORY_POLICY, &role, 1) };
}

/// What the program wrote: a line of JSON per sound.
fn texts(output: &[u8]) -> Vec<String> {
    #[derive(Deserialize)]
    struct Written {
        text: String,
    }
    let lines = output.split(|byte| *byte == b'\n');
    let written = lines.filter_map(|line| serde_json::from_slice::<Written>(line).ok());
    written
        .map(|written| written.text.trim().to_string())
        .collect()
}

/// The computer's real cores, four at most: with more threads, or two on a core, it takes longer.
fn threads() -> usize {
    let cores = std::thread::available_parallelism().map_or(1, usize::from);
    cores.min(real_cores().unwrap_or(cores)).clamp(1, 4)
}

/// How many cores Linux says there are, one that runs two threads counted once; none elsewhere.
fn real_cores() -> Option<usize> {
    let cpus = std::fs::read_dir("/sys/devices/system/cpu").ok()?.flatten();
    let siblings: std::collections::BTreeSet<String> = cpus
        .filter_map(|cpu| {
            std::fs::read_to_string(cpu.path().join("topology/thread_siblings_list")).ok()
        })
        .collect();
    (!siblings.is_empty()).then_some(siblings.len())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn each_system_has_its_own_program_and_the_others_none() {
        for (os, arch, size) in [
            ("macos", "aarch64", 701_689_299),
            ("linux", "x86_64", 713_485_342),
            ("linux", "aarch64", 715_475_154),
        ] {
            let pinned = pinned_for(os, arch).unwrap();
            assert_eq!(
                (pinned.name.as_str(), pinned.size()),
                ("2.0.4-1b9656b6", size)
            );
            let names: Vec<&str> = pinned.model.iter().map(Published::name).collect();
            assert_eq!(names, [ENCODER, DECODER, JOINER, TOKENS]);
        }
        assert!(pinned_for("macos", "x86_64").is_none());
        assert!(pinned_for("windows", "x86_64").is_none());
    }

    #[test]
    fn the_text_is_read_from_what_the_program_writes_of_each_sound() {
        let written = r#"{"lang": "", "lang_probs": [], "emotion": "", "event": "", "text": " Ask \"why\", then go.", "timestamps": [0.24, 0.48], "durations": [0.16, 0.08], "tokens":[" As", "k"], "ys_log_probs": [], "words": []}
{"lang": "", "text": "", "timestamps": [], "tokens":[], "words": []}
"#;
        assert_eq!(texts(written.as_bytes()), [r#"Ask "why", then go."#, ""]);
        assert!(texts(b"Killed\n").is_empty());
    }
}
