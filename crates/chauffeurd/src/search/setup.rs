//! Search by meaning turned on in one click (docs/adr/search-by-meaning-in-one-click.md): what is
//! missing is downloaded (the program that runs the model, then the model), then the background task
//! reads the history. The store keeps what the user said yes to until the history is read once, so
//! that a restarted daemon goes on with that and nothing else, and what was downloaded for as long
//! as it is there, so that giving its room back deletes nothing else.

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use chauffeur_protocol::client::{SearchSetup, SearchSetupStep, SearchStatus, SearchUpdate};
use serde::{Deserialize, Serialize};
use tokio_util::sync::CancellationToken;

use super::Search;
use super::embedding::Embedding;
use crate::ollama::{Cut, Downloads, size_label};
use crate::{Daemon, Error, Result};

/// In the store: what the user said yes to, and what was downloaded.
const ACCEPTED: &str = "search.turning_on";
const DOWNLOADED: &str = "search.downloaded";
/// How often a download started elsewhere (Settings › Agents & models) is looked at.
const FOLLOW: Duration = Duration::from_millis(500);
/// What stays free on the disk; what is read of the history takes some of it.
const MARGIN: u64 = 500_000_000;
/// `missing` once all is there.
const NOTHING: (u64, Option<u64>) = (0, Some(0));

/// What the user said yes to: nothing else is downloaded without another yes.
#[derive(Clone, Serialize, Deserialize)]
struct Accepted {
    model: String,
    /// All of it was here: what is missing since was deleted.
    downloaded: bool,
}

/// Search by meaning being turned on.
pub(super) struct Setup {
    accepted: Accepted,
    /// What was missing as it started, in bytes: the program that runs the model, and the model
    /// (none when its size is not known).
    program: u64,
    model: Option<u64>,
    /// The downloads are over: the background task reads the history.
    reading: bool,
    failure: Option<Failure>,
    /// Gives the downloads up, search by meaning turned off meanwhile.
    off: CancellationToken,
    finished: CancellationToken,
}

/// What stopped it.
struct Failure {
    /// In a sentence for the user, with what to do about it.
    why: String,
    /// The connection did: the background task takes it up again once the internet is back.
    connection: bool,
}

impl From<String> for Failure {
    fn from(why: String) -> Self {
        Failure {
            why,
            connection: false,
        }
    }
}

impl Search {
    /// Tests give each disk a root folder and a free space reading.
    pub fn assume_free_space(&self, folder: &Path, bytes: u64) {
        let mut assumed = self.assumed_free_space.lock().unwrap();
        assumed.insert(folder.into(), bytes);
    }

    /// Starts turning it on, or takes up where it stopped; under way, one more call changes nothing.
    pub async fn turn_on(&self) -> Result<SearchStatus> {
        let d = self.d();
        self.set_semantic(&d, true)?;
        let accepted = Accepted {
            model: d.settings.get().search.embedding_model.clone(),
            downloaded: false,
        };
        keep(&d, ACCEPTED, &accepted)?;
        d.ollama.look().await;
        self.start_setup(&d, accepted);
        self.status().await
    }

    /// Turns it off, a download or a reading under way included. With `free`, also deletes what it
    /// downloaded, Chauffeur's own Ollama only once no other model needs it, and what it read.
    pub async fn turn_off(&self, free: bool) -> Result<SearchStatus> {
        let d = self.d();
        self.set_semantic(&d, false)?;
        if let Some(finished) = self.end_setup(&d) {
            finished.cancelled().await;
        }
        if free {
            let stays = d.ollama.remove(self.downloads(&d)).await?;
            keep(&d, DOWNLOADED, &stays)?;
            self.blocking(true, |index| Ok(index.forget_vectors()?))
                .await?;
        }
        self.status().await
    }

    /// What it downloaded here.
    pub(super) fn downloads(&self, d: &Daemon) -> Downloads {
        kept(d, DOWNLOADED).unwrap_or_default()
    }

    fn set_semantic(&self, d: &Arc<Daemon>, on: bool) -> Result<()> {
        if d.settings.get().search.semantic == on {
            return Ok(());
        }
        let update = SearchUpdate {
            semantic: Some(on),
            embedding_model: None,
        };
        crate::preferences::set_search(d, update)
    }

    /// As the daemon starts: goes on with what was asked before it stopped.
    pub async fn resume_setup(&self) {
        let d = self.d();
        if let Some(accepted) = kept(&d, ACCEPTED) {
            self.go_on(&d, accepted).await;
        }
    }

    /// Takes up again what the connection stopped, once the internet is back.
    pub(super) async fn go_on_once_online(&self, d: &Arc<Daemon>) {
        let stopped = {
            let setup = self.setup.lock().unwrap();
            let stopped = setup.as_ref().filter(|setup| {
                let failure = setup.failure.as_ref();
                failure.is_some_and(|failure| failure.connection)
            });
            stopped.map(|setup| setup.accepted.clone())
        };
        if let Some(accepted) = stopped
            && d.ollama.online().await
        {
            self.go_on(d, accepted).await;
        }
    }

    /// Goes on with what the user said yes to, unless that is no longer what there is to do: turned
    /// off by hand since, another model chosen, or what was here deleted.
    async fn go_on(&self, d: &Arc<Daemon>, accepted: Accepted) {
        d.ollama.look().await;
        let search = d.settings.get().search.clone();
        let deleted = accepted.downloaded && self.missing(d) != NOTHING;
        if search.semantic && search.embedding_model == accepted.model && !deleted {
            self.start_setup(d, accepted);
            return;
        }
        let mut setup = self.setup.lock().unwrap();
        let under_way = setup.as_ref().is_some_and(|setup| setup.failure.is_none());
        // Under way, the user said yes to something else meanwhile.
        if !under_way {
            *setup = None;
            forget(d);
        }
    }

    fn start_setup(&self, d: &Arc<Daemon>, accepted: Accepted) {
        let off = CancellationToken::new();
        let finished = CancellationToken::new();
        {
            let mut setup = self.setup.lock().unwrap();
            let under_way = setup.as_ref().is_some_and(|setup| setup.failure.is_none());
            let settings = d.settings.get();
            if under_way
                || !settings.search.semantic
                || settings.search.embedding_model != accepted.model
            {
                return;
            }
            let (program, model) = self.missing(d);
            *setup = Some(Setup {
                accepted: accepted.clone(),
                program,
                model,
                reading: false,
                failure: None,
                off: off.clone(),
                finished: finished.clone(),
            });
        }
        let d = d.clone();
        tokio::spawn(async move {
            let _finished = finished.drop_guard();
            let failure = tokio::select! {
                downloaded = d.search.download(&d, &accepted.model) => downloaded.err(),
                () = off.cancelled() => return,
                // The next daemon goes on: this one must not start Ollama again as it stops.
                () = d.shutdown.cancelled() => return,
            };
            if let Some(Failure { why, .. }) = &failure {
                tracing::warn!(why, "could not turn search by meaning on");
            }
            let mut setup = d.search.setup.lock().unwrap();
            if let Some(setup) = setup.as_mut()
                && !off.is_cancelled()
            {
                setup.reading = failure.is_none();
                setup.failure = failure;
                if setup.reading {
                    setup.accepted.downloaded = true;
                    if let Err(error) = keep(&d, ACCEPTED, &setup.accepted) {
                        tracing::warn!(%error, "could not keep that search by meaning has its files");
                    }
                    d.search.wake();
                }
            }
        });
    }

    /// The history is read, or search by meaning was turned off: nothing is left to take up.
    pub(crate) fn end_setup(&self, d: &Daemon) -> Option<CancellationToken> {
        let setup = self.setup.lock().unwrap().take()?;
        setup.off.cancel();
        forget(d);
        Some(setup.finished)
    }

    /// The background task cannot read the history: turned off by hand, or the model deleted since,
    /// which is not downloaded again without the user. A download under way goes on.
    pub(super) fn cannot_read(&self, d: &Daemon) {
        let reading = {
            let setup = self.setup.lock().unwrap();
            setup.as_ref().is_some_and(|setup| setup.reading)
        };
        if reading || !d.settings.get().search.semantic {
            self.end_setup(d);
        }
    }

    /// The background task reads the history.
    pub(super) fn reads(&self) {
        if let Some(setup) = self.setup.lock().unwrap().as_mut() {
            setup.reading = true;
            setup.failure = None;
        }
    }

    /// The background task could not: said once the history is what is left to do.
    pub(super) fn unread(&self, why: String) {
        let mut setup = self.setup.lock().unwrap();
        if let Some(setup) = setup.as_mut().filter(|setup| setup.reading) {
            setup.failure = Some(why.into());
        }
    }

    /// What there is to download here, in bytes: the program that runs the model, and the model
    /// (none when its size is not known).
    pub(super) fn missing(&self, d: &Daemon) -> (u64, Option<u64>) {
        let model = d.settings.get().search.embedding_model.clone();
        let program = if d.ollama.installed() {
            0
        } else {
            d.ollama.download_size().unwrap_or(0)
        };
        let model = if d.ollama.has_model(&model) {
            Some(0)
        } else {
            Embedding::new(&model).download_size()
        };
        (program, model)
    }

    /// Downloads what is missing.
    async fn download(&self, d: &Arc<Daemon>, model: &str) -> std::result::Result<(), Failure> {
        // Before anything is downloaded, rather than found out on a full disk.
        if self.missing(d) != NOTHING
            && let Some(no_room) = self.no_room(d)
        {
            return Err(no_room.into());
        }
        let mut downloads = self.downloads(d);
        let note = |downloads: &Downloads| {
            if let Err(error) = keep(d, DOWNLOADED, downloads) {
                tracing::warn!(%error, "could not keep what search by meaning downloads");
            }
        };
        while !d.ollama.installed() {
            // One being installed already was asked for elsewhere.
            if d.ollama.being_installed().is_none() {
                downloads.program = true;
                note(&downloads);
            }
            match d.ollama.install_now().await {
                Err(Error::Conflict(_)) => tokio::time::sleep(FOLLOW).await,
                Err(error) => return Err(self.why(d, error).await),
                Ok(()) => break,
            }
        }
        loop {
            if let Err(error) = d.ollama.ensure().await {
                return Err(does_not_start(d, error).into());
            }
            // The one that answers may keep its models elsewhere than on this disk.
            d.ollama.look().await;
            if d.ollama.has_model(model) {
                return Ok(());
            }
            let folder = d.ollama.models_folder();
            let local = d.ollama.ours_alive().await
                && (downloads.folder.as_ref() == Some(&folder)
                    || (downloads.installed.is_empty() && downloads.partial.is_empty()));
            if local {
                downloads.folder = Some(folder);
            }
            if local && downloads.installed.remove(model) {
                note(&downloads);
            }
            let pulled = d.ollama.pull_now(model, |digest| {
                if !local {
                    return;
                }
                let files = downloads.partial.entry(model.into()).or_default();
                if !files.iter().any(|known| known == digest) {
                    files.push(digest.into());
                    note(&downloads);
                }
            });
            match pulled.await {
                Err(Error::Conflict(_)) => tokio::time::sleep(FOLLOW).await,
                Err(error) => return Err(self.why(d, error).await),
                Ok(()) if !local => return Ok(()),
                Ok(()) => {
                    downloads.partial.remove(model);
                    downloads.installed.insert(model.into());
                    note(&downloads);
                    return Ok(());
                }
            }
        }
    }

    /// What to say when a disk has less room than what goes there takes.
    fn no_room(&self, d: &Daemon) -> Option<String> {
        let (program, model) = self.missing(d);
        // The archive is unpacked beside itself, to about twice its size.
        let program = program * 3;
        let (home, models) = (d.paths.home.clone(), d.ollama.models_folder());
        let short = |folder: &Path, needed: u64, named: &str| {
            let (needed, free) = (needed + MARGIN, self.free_space(folder));
            (free < needed).then(|| {
                format!(
                    "Not enough space{named}: it needs {}, and {} is free. Make some room, then try again.",
                    size_label(needed),
                    size_label(free)
                )
            })
        };
        let model_size = model.unwrap_or(0);
        if model == Some(0) || self.same_disk(&home, &models) {
            return short(&home, program + model_size, "");
        }
        let there = format!(" in {}", models.display());
        short(&home, program, "").or_else(|| short(&models, model_size, &there))
    }

    /// There was room as it started, and something else filled the disk since.
    fn disk_filled(&self, d: &Daemon) -> Option<String> {
        let folders = [d.paths.home.clone(), d.ollama.models_folder()];
        let full = |folder: &PathBuf| self.free_space(folder) < MARGIN;
        if folders.iter().any(full) {
            self.no_room(d)
        } else {
            None
        }
    }

    fn same_disk(&self, home: &Path, models: &Path) -> bool {
        use std::os::unix::fs::MetadataExt;

        let assumed = self.assumed_free_space.lock().unwrap();
        if !assumed.is_empty() {
            let mount = |path: &Path| path.ancestors().find_map(|at| assumed.get_key_value(at));
            return mount(home) == mount(models);
        }
        let device = |path: &Path| {
            path.ancestors()
                .find_map(|at| at.metadata().ok().map(|meta| meta.dev()))
        };
        device(home) == device(models)
    }

    /// Unknown, it stops nothing.
    fn free_space(&self, folder: &Path) -> u64 {
        let assumed = self.assumed_free_space.lock().unwrap();
        folder
            .ancestors()
            .find_map(|at| assumed.get(at).copied())
            .or_else(|| crate::cloud_transfer::free_bytes(folder))
            .unwrap_or(u64::MAX)
    }

    /// Why a download stopped, and what to do about it.
    async fn why(&self, d: &Daemon, error: Error) -> Failure {
        // Chauffeur installs no Ollama on this system.
        if let Error::BadRequest(why) = error {
            return why.into();
        }
        if let Some(no_room) = self.disk_filled(d) {
            return no_room.into();
        }
        let connection = |why: &str| Failure {
            why: why.into(),
            connection: true,
        };
        if !d.ollama.online().await {
            return connection(
                "No internet connection. It goes on by itself once you are back online.",
            );
        }
        if cut(&error) {
            return connection("The connection was cut. It goes on by itself in a moment.");
        }
        let error = format!("{error:#}");
        if error.contains("newer version of Ollama") {
            return "The Ollama on this computer is too old for it. Update Ollama, then try again."
                .to_string()
                .into();
        }
        format!("The download stopped: {error}").into()
    }

    /// Why the history is no longer read, and what to do about it.
    pub(super) fn why_unread(&self, d: &Daemon, error: &Error) -> String {
        self.disk_filled(d)
            .unwrap_or_else(|| format!("The reading stopped: {error}"))
    }

    /// Where turning it on is, as `status` says it.
    pub(super) fn setup_state(&self, d: &Daemon) -> Option<SearchSetup> {
        let setup = self.setup.lock().unwrap();
        let setup = setup.as_ref()?;
        let (step, completed, total) = if setup.reading {
            (SearchSetupStep::Reading, 0, 0)
        } else {
            downloads(d, setup)
        };
        Some(SearchSetup {
            step,
            completed,
            total,
            error: setup.failure.as_ref().map(|failure| failure.why.clone()),
        })
    }
}

/// Whether a download ended on its connection, silent or closed (the machine slept, say), rather
/// than on an answer.
fn cut(error: &Error) -> bool {
    let Error::Internal(error) = error else {
        return false;
    };
    error.chain().any(|cause| {
        let transport = |error: &reqwest::Error| error.status().is_none();
        cause.is::<Cut>() || cause.downcast_ref().is_some_and(transport)
    })
}

/// Keeps a small fact in the store.
fn keep(d: &Daemon, key: &str, value: &impl Serialize) -> Result<()> {
    let value = serde_json::to_string(value).expect("serializes");
    d.store.kv_set(key, &value)
}

/// What `keep` kept; none when it did not, or in words of another version.
fn kept<T: serde::de::DeserializeOwned>(d: &Daemon, key: &str) -> Option<T> {
    let value = d.store.kv_get(key).unwrap_or_else(|error| {
        tracing::warn!(%error, key, "could not read what search by meaning kept");
        None
    });
    serde_json::from_str(&value?).ok()
}

/// Nothing is left to take up.
fn forget(d: &Daemon) {
    if let Err(error) = d.store.kv_delete(ACCEPTED) {
        tracing::warn!(%error, "could not forget that search by meaning was being turned on");
    }
}

/// How far the downloads are, said as one.
fn downloads(d: &Daemon, setup: &Setup) -> (SearchSetupStep, u64, u64) {
    use SearchSetupStep::{Downloading, Preparing};
    let model = &d.settings.get().search.embedding_model;
    let total = setup.program + setup.model.unwrap_or(0);
    match (d.ollama.being_installed(), d.ollama.pulling(model)) {
        (Some(program), _) if program.phase == "downloading" => {
            (Downloading, program.completed, total)
        }
        (None, Some(pull)) if pull.total > 0 => {
            let size = setup.model.unwrap_or(pull.total);
            // The weights come first and are nearly all of it: the small files after them (its
            // licence) do not take the download back.
            let done = if pull.total < size / 2 {
                size
            } else {
                pull.completed
            };
            (Downloading, setup.program + done, setup.program + size)
        }
        (None, None) if !d.ollama.installed() => (Downloading, 0, total),
        _ => (Preparing, setup.program, total),
    }
}

/// Ollama is there but does not start: the user's own, which they know by its name, or
/// Chauffeur's.
pub(super) fn does_not_start(d: &Daemon, error: Error) -> String {
    tracing::warn!(%error, "could not start ollama for search");
    if d.ollama.own() {
        format!(
            "The program that runs it does not start: {} says why.",
            d.paths.logs_dir.join("ollama.log").display()
        )
    } else {
        "The Ollama on this computer does not start. Open it yourself, then try again.".into()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::paths::Paths;

    fn machine(root: &Path) -> Arc<Daemon> {
        let home = root.join("home");
        std::fs::create_dir_all(&home).unwrap();
        std::fs::write(home.join("settings.toml"), "linear_enabled = false\n").unwrap();
        let d = Daemon::open(Paths::new(
            home,
            root.join("workspaces"),
            root.join("repos"),
        ))
        .unwrap();
        d.ollama
            .use_binary(root.join("ollama"), "", root.join("models"));
        d
    }

    #[tokio::test]
    async fn two_disks_with_equal_space_each_need_room_only_for_their_own_download() {
        let dir = tempfile::tempdir().unwrap();
        let d = machine(dir.path());
        d.ollama.use_release(
            "",
            crate::ollama::Release {
                name: "archive".into(),
                sha256: String::new(),
                size: 100_000_000,
                zstd: false,
            },
        );
        d.search.assume_free_space(dir.path(), 1_200_000_000);
        assert!(d.search.no_room(&d).is_some());
        d.search
            .assume_free_space(&d.ollama.models_folder(), 1_200_000_000);
        assert_eq!(d.search.no_room(&d), None);
    }

    #[tokio::test]
    async fn a_changed_model_folder_keeps_matching_partial_files() {
        let dir = tempfile::tempdir().unwrap();
        let d = machine(dir.path());
        let blobs = d.ollama.models_folder().join("blobs");
        std::fs::create_dir_all(&blobs).unwrap();
        let file = blobs.join("sha256-abc-partial");
        std::fs::write(&file, "keep").unwrap();
        let downloads = Downloads {
            folder: Some(dir.path().join("previous")),
            partial: [("tiny".into(), vec!["sha256:abc".into()])].into(),
            ..Default::default()
        };
        assert_eq!(d.ollama.removable(&downloads), 0);
        assert!(d.ollama.remove(downloads).await.is_err());
        assert!(file.exists());
    }

    #[tokio::test]
    async fn a_digest_alone_does_not_make_an_installed_model_reclaimable() {
        let dir = tempfile::tempdir().unwrap();
        let d = machine(dir.path());
        d.ollama.use_binary(
            std::env::current_exe().unwrap(),
            "",
            d.ollama.models_folder(),
        );
        let model = d
            .ollama
            .models_folder()
            .join("manifests/registry.ollama.ai/library/embeddinggemma/latest");
        std::fs::create_dir_all(model.parent().unwrap()).unwrap();
        std::fs::write(model, r#"{"layers":[{"size":621}]}"#).unwrap();
        d.store
            .kv_set(
                DOWNLOADED,
                r#"{"program":false,"models":{"embeddinggemma":["sha256:abc"]}}"#,
            )
            .unwrap();
        assert_eq!(d.ollama.removable(&d.search.downloads(&d)), 0);
    }
}
