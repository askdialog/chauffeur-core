//! Daemon-owned package journal and independent process lifetime. A view pins its UI revision;
//! an admitted operation outlives a disconnected client and finishes before a version changes.
use super::{
    Registration, Runtime, download,
    packages::{self, Catalogue, Installed, SignedRelease},
    process::Process,
    services::Broker,
};
use crate::{Daemon, Error, Result, paths::Paths, store::Store};
use chauffeur_extension_api::{HOST_API_VERSION, Init};
use chauffeur_protocol::{client::ClientCall, events::RegistryEvent, extensions::*};
use futures_util::future::BoxFuture;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    any::Any,
    path::PathBuf,
    sync::{
        Arc, Mutex, Weak,
        atomic::{AtomicBool, AtomicU32, Ordering},
    },
    time::{Duration, Instant},
};

#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(default)]
struct Journal {
    epoch: u64,
    removed: bool,
    current: Option<Installed>,
    previous: Option<Installed>,
    pending: Option<Installed>,
    manual: bool,
    rejected: Option<String>,
    switching: bool,
}

struct State {
    journal: Journal,
    available: Option<SignedRelease>,
    phase: ExtensionPackagePhase,
    /// Why no version runs, from a start that failed until one works.
    stopped: Option<String>,
    /// What went wrong last beside it: a check, a download, an update.
    error: Option<String>,
}

struct Inner {
    daemon: Weak<Daemon>,
    catalogue: Catalogue,
    bootstrap: PathBuf,
    home: PathBuf,
    store: Store,
    state: Mutex<State>,
    process: Mutex<Option<Arc<Process>>>,
    operations: Arc<tokio::sync::RwLock<()>>,
    lifecycle: tokio::sync::Mutex<()>,
    views: AtomicU32,
    viewers: AtomicU32,
    started: AtomicBool,
    running_job: AtomicBool,
    /// When the current engine exited on its own lately (`supervise`).
    crashes: Mutex<Vec<Instant>>,
    /// Core activity (chats, turns, steps, PRs read) no engine received yet, in order: an
    /// Office earns rewards from it and cannot rebuild it, so a version switch only delays it.
    activity: Mutex<std::collections::VecDeque<Value>>,
    nonce: String,
}

/// The activity kept while no engine runs; the oldest is dropped past it. A starting engine gets
/// it all at once, and engines released with host API 1 up to Office 0.30.0 quit when more than
/// 128 requests wait on them: this stays well below, beside the notifications sent with it.
const MAX_ACTIVITY: usize = 64;

pub struct Managed(Arc<Inner>);

pub fn registrations(bootstrap: PathBuf) -> Vec<Registration> {
    [
        (
            ExtensionId::Database,
            "Database",
            "Ask your PostgreSQL databases in your own words, look at their tables and bring results into a chat.",
            "askdialog/chauffeur-core",
            *include_bytes!("database.pub"),
            true,
        ),
        (
            ExtensionId::Office,
            "Office",
            "Meet colleagues and see your team's agents in a 3D village.",
            "askdialog/chauffeur-core",
            *include_bytes!("office.pub"),
            true,
        ),
        (
            ExtensionId::LinearMap,
            "Linear Map",
            "See your Linear projects and their agents as trees, and start tasks from them.",
            // Open source and released with its code; installed only when the user asks.
            "askdialog/chauffeur-extensions",
            *include_bytes!("linear_map.pub"),
            false,
        ),
    ]
    .into_iter()
    .map(
        |(id, name, description, repository, public_key, installed_by_default)| {
            let bootstrap = bootstrap.clone();
            Registration {
                id,
                name,
                description,
                version: "—",
                capabilities: match id {
                    ExtensionId::Database => &[
                        "Databases page",
                        "Protected PostgreSQL connections and queries",
                        "Has your default agent write queries: it reads the names of the tables and columns, never a row",
                    ],
                    ExtensionId::Office => {
                        &["Global 3D Office view", "Team presence, activity and calls"]
                    }
                    ExtensionId::LinearMap => &[
                        "Global Linear Map view",
                        "Workspace Agent context view",
                        "Reads Linear; moves a started task to In Progress",
                    ],
                },
                build: Arc::new(move |daemon, paths, store| {
                    Arc::new(Managed::new(
                        daemon,
                        paths,
                        store,
                        Catalogue {
                            id,
                            repository,
                            public_key,
                            installed_by_default,
                        },
                        bootstrap.clone(),
                    ))
                }),
            }
        },
    )
    .collect()
}

impl Managed {
    fn new(
        daemon: Weak<Daemon>,
        paths: &Paths,
        store: Store,
        catalogue: Catalogue,
        bootstrap: PathBuf,
    ) -> Self {
        let key = format!("extension_{}_package", packages::slug(catalogue.id));
        let loaded = store.kv_get(&key).and_then(|value| {
            value
                .map(|value| serde_json::from_str(&value).map_err(Into::into))
                .transpose()
        });
        let (journal, error) = match loaded {
            // A first launch: an extension not installed by default starts as removed, so neither
            // the bundled package nor an automatic update installs it before Install.
            Ok(value) => (
                value.unwrap_or_else(|| Journal {
                    removed: !catalogue.installed_by_default,
                    ..Default::default()
                }),
                None,
            ),
            Err(error) => (
                Journal {
                    removed: true,
                    ..Default::default()
                },
                Some(format!(
                    "Could not read the installed extension journal: {error}; reinstall the extension"
                )),
            ),
        };
        Self(Arc::new(Inner {
            daemon,
            catalogue: catalogue.clone(),
            bootstrap: bootstrap.join(packages::slug(catalogue.id)),
            home: paths
                .home
                .join("extensions")
                .join(packages::slug(catalogue.id)),
            store,
            state: Mutex::new(State {
                journal,
                available: None,
                phase: ExtensionPackagePhase::Missing,
                stopped: None,
                error,
            }),
            process: Mutex::new(None),
            operations: Arc::new(tokio::sync::RwLock::new(())),
            lifecycle: tokio::sync::Mutex::new(()),
            views: AtomicU32::new(0),
            viewers: AtomicU32::new(0),
            started: AtomicBool::new(false),
            running_job: AtomicBool::new(false),
            crashes: Mutex::new(Vec::new()),
            activity: Mutex::new(std::collections::VecDeque::new()),
            nonce: uuid::Uuid::new_v4().simple().to_string(),
        }))
    }

    pub fn watch(&self) -> Result<Box<dyn Send>> {
        let inner = &self.0;
        let state = inner.state.lock().unwrap();
        if state.journal.removed {
            return Err(Error::Unavailable(
                "This extension was removed; install it from Extensions, at the foot of the sidebar".into(),
            ));
        }
        // Nothing to pin before a first install, or while the installed version does not run: a view
        // held then would hold back forever the version it waits for. The app retries until one runs.
        if state.phase == ExtensionPackagePhase::Starting || !inner.views_hold(&state) {
            return Err(Error::Unavailable(
                "The extension is changing versions; wait for it to finish loading".into(),
            ));
        }
        inner.views.fetch_add(1, Ordering::SeqCst);
        drop(state);
        Ok(Box::new(View {
            inner: inner.clone(),
            office: false,
        }))
    }

    pub fn configure(&self, auto_update: bool) -> Result<()> {
        self.0.store.kv_set(
            &self.0.key("auto_update"),
            if auto_update { "true" } else { "false" },
        )?;
        self.0.publish();
        Ok(())
    }

    pub fn manage(&self, command: ExtensionCommand) -> Result<()> {
        let inner = self.0.clone();
        if matches!(command, ExtensionCommand::Remove) {
            let guard = inner.operations.clone().try_write_owned().map_err(|_| Error::Conflict("The extension is busy; finish or cancel its current operation before removing it".into()))?;
            let mut state = inner.state.lock().unwrap();
            inner.commit(&mut state, |journal| {
                journal.removed = true;
                journal.epoch += 1;
                journal.pending = None;
            })?;
            state.phase = ExtensionPackagePhase::Missing;
            state.stopped = None;
            drop(state);
            inner.activity.lock().unwrap().clear();
            // Its background work ends now, not at the next lifecycle tick, which a running
            // download may hold; no switch can start an engine while the guard is held.
            let process = inner.process.lock().unwrap().take();
            if let Some(process) = process {
                process.stop();
                // Its last host calls finish before any call or switch may begin.
                tokio::spawn(async move {
                    let _guard = guard;
                    process.drain_callbacks().await;
                });
            }
            inner.publish();
            return Ok(());
        }
        if inner.running_job.swap(true, Ordering::SeqCst) {
            return Err(Error::Conflict(
                "An extension download is already running; wait for it to finish".into(),
            ));
        }
        // The error of an earlier attempt no longer describes what runs now.
        let epoch = {
            let mut state = inner.state.lock().unwrap();
            state.error = None;
            state.journal.epoch
        };
        let job = Job(inner.clone());
        inner.publish();
        tokio::spawn(async move {
            let _job = job;
            let _serial = inner.lifecycle.lock().await;
            if let Err(error) = inner.command(command, epoch).await {
                inner.fail(error);
            }
        });
        Ok(())
    }

    pub async fn call(
        &self,
        method: String,
        mut params: Value,
        workspace: Option<String>,
    ) -> Result<Value> {
        let inner = self.0.clone();
        let daemon = inner.daemon()?;
        let slug = packages::slug(inner.catalogue.id);
        if !method.starts_with(&format!("{slug}."))
            && !(inner.catalogue.id == ExtensionId::Office && method == "workspace.move_house")
        {
            return Err(Error::BadRequest(
                "This operation belongs to another extension; call its own namespace".into(),
            ));
        }
        let workspace = workspace.or_else(|| {
            params
                .get("workspace")
                .and_then(Value::as_str)
                .map(str::to_owned)
        });
        let admitted = inner.catalogue.id == ExtensionId::Database
            && !matches!(
                method.as_str(),
                "database.list" | "database.save" | "database.test" | "database.cancel"
            );
        // The Databases page is in no workspace: only a call made in one is admitted there.
        let admission = if let Some(workspace) = workspace.filter(|_| admitted) {
            let workspace = daemon.workspaces.get(&workspace)?;
            params
                .as_object_mut()
                .ok_or_else(|| Error::BadRequest("Extension parameters must be an object".into()))?
                .insert("workspace".into(), json!(workspace.id));
            Some(daemon.execution.admit(&workspace.id)?)
        } else {
            None
        };
        let lease = inner.operations.clone().read_owned().await;
        if inner.state.lock().unwrap().journal.removed
            || (!super::enabled(&daemon, inner.catalogue.id)? && method != "office.state")
        {
            return Err(Error::Unavailable("This extension is disabled or removed; enable or install it from Extensions, at the foot of the sidebar".into()));
        }
        if matches!(
            method.as_str(),
            "office.browser_link" | "office.open_in_browser"
        ) {
            let url = if method == "office.open_in_browser" {
                daemon.extension_web.open_office_in_browser(&daemon).await?
            } else {
                daemon.extension_web.office_link(&daemon).await?
            };
            return crate::rpc::to_value(chauffeur_protocol::office::OfficeBrowserLink { url });
        }
        let process = inner.process.lock().unwrap().clone().filter(|process| process.is_alive()).ok_or_else(|| Error::Unavailable("This extension is not running; install it or restore its previous version from Extensions, at the foot of the sidebar".into()))?;
        // The task, rather than the client future, owns admission until the native result or exit.
        tokio::spawn(async move {
            let (_lease, _admission) = (lease, admission);
            process.call(method, params).await
        })
        .await
        .map_err(|error| Error::Internal(error.into()))?
    }

    /// The installed revision a UI URL's nonce reads, current or previous; never a removed one.
    pub fn asset(&self, revision: &str, nonce: &str) -> Option<super::assets::VerifiedRevision> {
        let inner = &self.0;
        if nonce != inner.nonce {
            return None;
        }
        let state = inner.state.lock().unwrap();
        if state.journal.removed {
            return None;
        }
        for installed in state
            .journal
            .current
            .iter()
            .chain(state.journal.previous.iter())
        {
            let (_, target) = installed.metadata(&inner.catalogue).ok()?;
            if target.sha256 == revision {
                return Some(super::assets::VerifiedRevision {
                    root: inner.packages().join(&target.sha256),
                    files: installed.files.clone(),
                    script: target.script,
                    stylesheet: target.stylesheet,
                    assets: target.assets,
                });
            }
        }
        None
    }
}

impl Inner {
    fn key(&self, suffix: &str) -> String {
        format!("extension_{}_{suffix}", packages::slug(self.catalogue.id))
    }
    fn packages(&self) -> PathBuf {
        self.home.join("packages")
    }
    fn daemon(&self) -> Result<Arc<Daemon>> {
        self.daemon
            .upgrade()
            .ok_or_else(|| Error::Unavailable("Core stopped; restart Chauffeur".into()))
    }
    fn auto_update(&self) -> bool {
        self.store
            .kv_get(&self.key("auto_update"))
            .ok()
            .flatten()
            .as_deref()
            != Some("false")
    }
    fn save(&self, journal: &Journal) -> Result<()> {
        self.store
            .kv_set(&self.key("package"), &serde_json::to_string(journal)?)
    }
    /// Saves `change` before memory reflects it: a failed write leaves both as they were.
    fn commit(&self, state: &mut State, change: impl FnOnce(&mut Journal)) -> Result<()> {
        let mut journal = state.journal.clone();
        change(&mut journal);
        self.save(&journal)?;
        state.journal = journal;
        Ok(())
    }
    /// Whether there is a version and this Chauffeur can run it: an update of Chauffeur can leave
    /// one behind.
    fn runs(&self, installed: Option<&Installed>) -> bool {
        installed.is_some_and(|installed| installed.metadata(&self.catalogue).is_ok())
    }
    /// Whether an open view holds the installed version: not one this Chauffeur cannot run, nor
    /// one that failed to start, whose fix would wait for that view forever.
    fn views_hold(&self, state: &State) -> bool {
        state.stopped.is_none() && self.runs(state.journal.current.as_ref())
    }
    fn publish(&self) {
        if let Ok(daemon) = self.daemon()
            && let Ok(extensions) = super::list(&daemon)
        {
            daemon
                .events
                .registry(RegistryEvent::ExtensionsChanged { extensions });
        }
    }
    fn phase(&self, phase: ExtensionPackagePhase) {
        let mut state = self.state.lock().unwrap();
        if state.phase == phase {
            return;
        }
        state.phase = phase;
        drop(state);
        self.publish();
    }
    /// Shows `error`. `Failed` means no working engine: a check, download or update that
    /// failed beside a running one (restored, or never stopped) leaves it `Installed`, or
    /// `Waiting` with a version staged.
    fn fail(&self, error: Error) {
        let running = self
            .process
            .lock()
            .unwrap()
            .as_ref()
            .is_some_and(|process| process.is_alive());
        let mut state = self.state.lock().unwrap();
        state.phase = match (state.journal.removed, running) {
            (true, _) => ExtensionPackagePhase::Missing,
            (false, false) => ExtensionPackagePhase::Failed,
            (false, true) if state.journal.pending.is_some() => ExtensionPackagePhase::Waiting,
            (false, true) => ExtensionPackagePhase::Installed,
        };
        let error = error.to_string();
        // A start that failed is said once, as why no version runs.
        state.error = (state.stopped.as_ref() != Some(&error)).then_some(error);
        drop(state);
        self.publish();
    }
    /// Tells the engine, or drops it: a stopped engine or one that stopped reading would only
    /// queue it, and notifications are not replayed. `params` is built only for a reading one.
    fn notify(&self, method: &str, params: impl FnOnce() -> Value) {
        let process = self
            .process
            .lock()
            .unwrap()
            .clone()
            .filter(|process| process.is_reading());
        if let Some(process) = process
            && process.notify(method, params()).is_err()
            && process.is_alive()
        {
            self.show_stalled(true);
        }
    }

    /// Shows in the extensions' window that the engine stopped reading its requests, until it
    /// reads again or is restarted; another error shown meanwhile is left as it is.
    fn show_stalled(&self, stalled: bool) {
        let message = format!(
            "{} stopped reading its requests; Chauffeur restarts it",
            super::name(self.catalogue.id)
        );
        let mut state = self.state.lock().unwrap();
        let shown = state.error.as_deref() == Some(message.as_str());
        if stalled == shown || (stalled && state.error.is_some()) {
            return;
        }
        state.error = stalled.then_some(message);
        drop(state);
        self.publish();
    }

    async fn stop(&self) {
        let process = self.process.lock().unwrap().take();
        if let Some(process) = process {
            process.stop();
            process.drain_callbacks().await;
        }
    }

    /// Stops the engine after it handled what it was sent, so activity handed to it just before a
    /// version switch or Core's exit is not lost; a kill after a few seconds.
    async fn finish(&self) {
        let process = self.process.lock().unwrap().take();
        if let Some(process) = process {
            process.shutdown(Duration::from_secs(3)).await;
        }
    }

    /// Starts `installed`. A failure is why no version runs, until one does: a later check, which
    /// may fail too, does not take its place.
    async fn start(&self, installed: &Installed) -> Result<Arc<Process>> {
        let started = self.launch(installed).await;
        if let Err(error) = &started {
            self.state.lock().unwrap().stopped = Some(error.to_string());
        }
        started
    }

    async fn launch(&self, installed: &Installed) -> Result<Arc<Process>> {
        let daemon = self.daemon()?;
        let root = installed.check_files(&self.catalogue, &self.packages())?;
        let (release, target) = installed.metadata(&self.catalogue)?;
        // Credentials and sign-in stay closed until `activate`: the journal names this version
        // then, and no failed switch could have to undo them.
        let broker = Broker::open_preflight(self.daemon.clone(), self.catalogue.id, &self.home)?;
        let process = Process::start(
            &root.join(target.executable),
            Init {
                api: HOST_API_VERSION,
                extension: packages::slug(self.catalogue.id).into(),
                version: release.version,
            },
            &daemon.shell_env.vars(),
            broker,
        )
        .await?;
        process.ping().await?;
        Ok(process)
    }

    fn activate(&self, process: Arc<Process>) -> Result<()> {
        self.state.lock().unwrap().stopped = None;
        // Held across the swap so that activity arriving meanwhile queues behind what is kept.
        let mut activity = self.activity.lock().unwrap();
        // Kept before it is told anything: one that dies right away is then restarted by
        // `supervise` rather than forgotten.
        *self.process.lock().unwrap() = Some(process.clone());
        process.activate_host();
        process.notify("extension.activate", json!({}))?;
        process.notify(
            "extension.viewers",
            json!({"count": self.viewers.load(Ordering::SeqCst)}),
        )?;
        deliver(&mut activity, &process)
    }

    /// Hands Core activity to the engine, or keeps it, in order, until one is activated.
    fn activity(&self, params: Value) {
        // A removed extension hears nothing, and a reinstall starts afresh.
        if self.state.lock().unwrap().journal.removed {
            return;
        }
        let mut activity = self.activity.lock().unwrap();
        let process = self
            .process
            .lock()
            .unwrap()
            .clone()
            .filter(|process| process.is_reading());
        if activity.is_empty()
            && let Some(process) = process
            && process.notify("core.activity", params.clone()).is_ok()
        {
            return;
        }
        if activity.len() == MAX_ACTIVITY {
            activity.pop_front();
        }
        activity.push_back(params);
    }

    /// Puts back the state a switch interrupted or failed with, and forgets its candidate.
    fn recover(&self) -> Result<()> {
        self.restore_state()?;
        let mut state = self.state.lock().unwrap();
        let rejected = state
            .journal
            .pending
            .as_ref()
            .and_then(|package| package.metadata(&self.catalogue).ok())
            .map(|(_, target)| target.sha256);
        self.commit(&mut state, |journal| {
            journal.rejected = rejected;
            journal.pending = None;
            journal.switching = false;
        })
    }

    /// Restarts a current engine that exited on its own, or stopped reading its requests and
    /// does not answer a ping, at most three times in ten minutes; past that it stays stopped
    /// with the reason, so a crashing engine never spins.
    async fn supervise(&self) -> Result<()> {
        let stalled = self
            .process
            .lock()
            .unwrap()
            .clone()
            .filter(|process| process.is_alive() && !process.is_reading());
        if let Some(process) = stalled {
            self.show_stalled(true);
            if process.ping().await.is_ok() {
                self.show_stalled(false);
                // What was kept meanwhile; should it stall again, the rest waits for the next.
                let _ = deliver(&mut self.activity.lock().unwrap(), &process);
                return Ok(());
            }
        }
        let crashed = self
            .process
            .lock()
            .unwrap()
            .as_ref()
            .is_some_and(|process| !process.is_alive());
        if !crashed {
            return Ok(());
        }
        let Ok(_exclusive) = self.operations.try_write() else {
            return Ok(());
        };
        self.stop().await;
        let current = {
            let state = self.state.lock().unwrap();
            (!state.journal.removed)
                .then(|| state.journal.current.clone())
                .flatten()
        };
        let Some(current) = current else {
            return Ok(());
        };
        let recent = {
            let mut crashes = self.crashes.lock().unwrap();
            crashes.retain(|crash| crash.elapsed() < Duration::from_secs(600));
            crashes.push(Instant::now());
            crashes.len()
        };
        if recent > 3 {
            tracing::warn!(
                extension = packages::slug(self.catalogue.id),
                "an extension engine keeps stopping: leaving it stopped"
            );
            return Err(Error::Unavailable(format!(
                "{} stopped unexpectedly several times; restore its previous version or reinstall it from Extensions, at the foot of the sidebar",
                super::name(self.catalogue.id)
            )));
        }
        tracing::warn!(
            extension = packages::slug(self.catalogue.id),
            "an extension engine exited unexpectedly: restarting it"
        );
        self.activate(self.start(&current).await?)?;
        self.show_stalled(false);
        self.phase(ExtensionPackagePhase::Installed);
        Ok(())
    }

    async fn bootstrap(&self) -> Result<()> {
        std::fs::create_dir_all(&self.home)?;
        crate::paths::private_dir(&self.home)?;
        if self.state.lock().unwrap().journal.switching {
            self.recover()?;
        }
        let journal = self.state.lock().unwrap().journal.clone();
        if journal.removed {
            return Ok(());
        }
        if !self.runs(journal.current.as_ref()) {
            match self.replacement(&journal) {
                Ok(replacement) => {
                    {
                        let mut state = self.state.lock().unwrap();
                        self.commit(&mut state, |journal| {
                            journal.pending = Some(replacement);
                            journal.manual = true;
                        })?;
                    }
                    return self.apply().await;
                }
                Err(error) if journal.current.is_none() => return Err(error),
                // Nothing here can take its place: starting it says why it cannot run.
                Err(_) => {}
            }
        }
        if let Some(installed) = &journal.current {
            self.activate(self.start(installed).await?)?;
            self.phase(ExtensionPackagePhase::Installed);
        }
        Ok(())
    }

    /// What takes the place of a version that cannot run, or of none, whatever the choice for
    /// automatic updates: the newest that runs of the one this Chauffeur brings and the one
    /// already downloaded. One the user chose is kept, however old.
    fn replacement(&self, journal: &Journal) -> Result<Installed> {
        let version = |release: &ExtensionRelease| semver::Version::parse(&release.version).ok();
        let bundled = SignedRelease::read(&self.bootstrap)
            .map_err(|error| Error::Unavailable(format!("The bundled {} package is unavailable: {error}; install it from Extensions, at the foot of the sidebar", packages::slug(self.catalogue.id))))
            .and_then(|signed| Ok((signed.metadata(&self.catalogue)?, signed)));
        // `None`, without one that runs, is below any version.
        let brought = bundled
            .as_ref()
            .ok()
            .and_then(|((release, _), _)| version(release));
        // The files of the one downloaded may have gone or changed since: it would not start.
        if let Some(downloaded) = &journal.pending
            && let Ok((release, _)) = downloaded.metadata(&self.catalogue)
            && (journal.manual || brought <= version(&release))
            && downloaded
                .check_files(&self.catalogue, &self.packages())
                .is_ok()
        {
            return Ok(downloaded.clone());
        }
        let ((_, target), signed) = bundled?;
        packages::expand(
            signed,
            &self.catalogue,
            &self.bootstrap.join(target.archive),
            &self.packages(),
        )
    }

    async fn check(&self) -> Result<()> {
        let daemon = self.daemon()?;
        std::fs::create_dir_all(&self.home)?;
        let env = daemon.shell_env.vars();
        let current = self
            .state
            .lock()
            .unwrap()
            .journal
            .current
            .clone()
            .and_then(|installed| installed.release.verify(&self.catalogue).ok())
            .and_then(|release| semver::Version::parse(&release.version).ok());
        let mut incompatible = None;
        for tag in download::tags(&self.catalogue, &env).await? {
            let signed = download::manifest(&self.catalogue, &env, &tag, &self.home).await?;
            let release = signed.verify(&self.catalogue)?;
            let version = semver::Version::parse(&release.version)
                .map_err(|error| Error::Internal(error.into()))?;
            if current.as_ref().is_some_and(|current| &version <= current) {
                break;
            }
            if let Err(error) = packages::compatible(&release, env!("CARGO_PKG_VERSION")) {
                incompatible = Some(error.to_string());
                continue;
            }
            // A release without this platform's package is skipped like an incompatible one,
            // so an older compatible release is still offered.
            if let Err(error) = packages::target(&release) {
                incompatible = Some(error.to_string());
                continue;
            }
            let mut state = self.state.lock().unwrap();
            state.available = Some(signed);
            state.error = incompatible;
            drop(state);
            self.publish();
            return Ok(());
        }
        let mut state = self.state.lock().unwrap();
        state.available = None;
        state.error = incompatible;
        drop(state);
        self.publish();
        Ok(())
    }

    async fn command(&self, command: ExtensionCommand, epoch: u64) -> Result<()> {
        if self.state.lock().unwrap().journal.epoch != epoch {
            return Ok(());
        }
        match command {
            ExtensionCommand::Check => return self.check().await,
            ExtensionCommand::Restore => {
                let mut state = self.state.lock().unwrap();
                if state.journal.epoch != epoch {
                    return Ok(());
                }
                let previous = state.journal.previous.clone().ok_or_else(|| {
                    Error::BadRequest(
                        "There is no previous version; reinstall the extension".into(),
                    )
                })?;
                // Automatic updates never bring back the version left; a newer release or an
                // explicit update may.
                let left = state
                    .journal
                    .current
                    .as_ref()
                    .and_then(|current| current.metadata(&self.catalogue).ok())
                    .map(|(_, target)| target.sha256);
                self.commit(&mut state, |journal| {
                    journal.removed = false;
                    journal.pending = Some(previous);
                    journal.manual = true;
                    if left.is_some() {
                        journal.rejected = left;
                    }
                })?;
            }
            ExtensionCommand::Install | ExtensionCommand::Update => {
                let checked = match self.check().await {
                    Err(error) if command == ExtensionCommand::Update => return Err(error),
                    result => result,
                };
                if self.state.lock().unwrap().journal.epoch != epoch {
                    return Ok(());
                }
                let signed = if checked.is_ok() {
                    self.state.lock().unwrap().available.clone()
                } else {
                    None
                };
                if let Some(signed) = signed {
                    self.download(signed, true, epoch).await?;
                } else {
                    let runs = {
                        let mut state = self.state.lock().unwrap();
                        if state.journal.epoch != epoch {
                            return Ok(());
                        }
                        let runs = self.runs(state.journal.current.as_ref());
                        self.commit(&mut state, |journal| {
                            journal.removed = false;
                            // The installed version again, unless it cannot run.
                            if runs {
                                journal.pending = journal.current.clone();
                                journal.manual = true;
                            }
                        })?;
                        runs
                    };
                    if !runs {
                        if !self.bootstrap.join(packages::MANIFEST).is_file() {
                            checked?;
                            // Published versions exist, and the check said why none can run.
                            if let Some(refused) = self.state.lock().unwrap().error.clone() {
                                return Err(Error::Unavailable(refused));
                            }
                        }
                        return self.bootstrap().await;
                    }
                }
            }
            ExtensionCommand::Remove => return Ok(()),
        }
        self.apply().await
    }

    async fn download(&self, signed: SignedRelease, manual: bool, epoch: u64) -> Result<()> {
        let target = packages::target(&signed.verify(&self.catalogue)?)?;
        if !manual && self.skips(&target.sha256) {
            return Ok(());
        }
        self.phase(ExtensionPackagePhase::Downloading);
        let temporary = tempfile::tempdir_in(&self.home)?;
        let archive = temporary.path().join(&target.archive);
        download::asset(
            &self.catalogue,
            &self.daemon()?.shell_env.vars(),
            &packages::tag(self.catalogue.id, &signed.verify(&self.catalogue)?.version),
            &target.archive,
            &archive,
            u64::from(target.bytes),
        )
        .await?;
        let catalogue = self.catalogue.clone();
        let packages = self.packages();
        let installed = tokio::task::spawn_blocking(move || {
            packages::expand(signed, &catalogue, &archive, &packages)
        })
        .await
        .map_err(|error| Error::Internal(error.into()))??;
        let mut state = self.state.lock().unwrap();
        if state.journal.epoch != epoch {
            return Ok(());
        }
        if !manual
            && (state.journal.removed || (state.journal.manual && state.journal.pending.is_some()))
        {
            return Ok(());
        }
        self.commit(&mut state, |journal| {
            if manual {
                journal.removed = false;
            }
            journal.pending = Some(installed);
            journal.manual = manual;
        })?;
        drop(state);
        self.phase(ExtensionPackagePhase::Waiting);
        Ok(())
    }

    /// Whether an automatic download leaves `sha256` alone: a version rejected or rolled back
    /// from, or anything while a version the user chose waits to be applied.
    fn skips(&self, sha256: &str) -> bool {
        let state = self.state.lock().unwrap();
        state.journal.rejected.as_deref() == Some(sha256)
            || state.journal.manual && state.journal.pending.is_some()
    }

    async fn apply(&self) -> Result<()> {
        let journal = self.state.lock().unwrap().journal.clone();
        if journal.switching {
            // A failed switch that could not put its state back: retry that, and never take a
            // new snapshot over the only good one nor start its candidate again.
            let Ok(_exclusive) = self.operations.try_write() else {
                return Ok(());
            };
            self.finish().await;
            self.recover()?;
            if let Some(current) = journal
                .current
                .filter(|current| !journal.removed && self.runs(Some(current)))
            {
                self.activate(self.start(&current).await?)?;
                self.phase(ExtensionPackagePhase::Installed);
            }
            return Ok(());
        }
        if journal.removed {
            self.stop().await;
            self.phase(ExtensionPackagePhase::Missing);
            return Ok(());
        }
        let Some(candidate) = journal.pending else {
            return Ok(());
        };
        if !journal.manual && !self.auto_update() {
            return Ok(());
        }
        let Ok(_exclusive) = self.operations.try_write() else {
            self.phase(ExtensionPackagePhase::Waiting);
            return Ok(());
        };
        {
            let mut state = self.state.lock().unwrap();
            // An Office page open before the first install (a browser subscribed at once), or a
            // view asked for while a version that fails was starting, has no engine to keep: it
            // gets the next one, told its viewer count on activation.
            let open =
                self.views.load(Ordering::SeqCst) > 0 || self.viewers.load(Ordering::SeqCst) > 0;
            if open && self.views_hold(&state) {
                drop(state);
                self.phase(ExtensionPackagePhase::Waiting);
                return Ok(());
            }
            state.phase = ExtensionPackagePhase::Starting;
        }
        self.publish();
        self.finish().await;
        self.snapshot_state()?;
        {
            let mut state = self.state.lock().unwrap();
            self.commit(&mut state, |journal| journal.switching = true)?;
        }
        match self.start(&candidate).await {
            Ok(process) => {
                let mut state = self.state.lock().unwrap();
                let version = |installed: &Installed| {
                    installed
                        .release
                        .verify(&self.catalogue)
                        .ok()
                        .map(|release| release.version)
                };
                // The same version again (reinstalled, or published anew) keeps the version
                // before it as the one to restore.
                let same = state
                    .journal
                    .current
                    .as_ref()
                    .is_some_and(|current| version(current) == version(&candidate));
                let candidate_sha = candidate
                    .metadata(&self.catalogue)
                    .ok()
                    .map(|(_, target)| target.sha256);
                let offered = state
                    .available
                    .as_ref()
                    .is_some_and(|release| release.json == candidate.release.json);
                let committed = self.commit(&mut state, |journal| {
                    if !same {
                        journal.previous = journal.current.take();
                    }
                    // A rejection stays unless it was this version's, now working: a restore
                    // keeps the version it left from coming back automatically.
                    if journal.rejected == candidate_sha {
                        journal.rejected = None;
                    }
                    journal.current = Some(candidate);
                    journal.pending = None;
                    journal.manual = false;
                    journal.switching = false;
                });
                if let Err(error) = committed {
                    drop(state);
                    // Still switching on disk: the next tick or launch puts the state back.
                    process.stop();
                    return Err(error);
                }
                state.error = None;
                if offered {
                    state.available = None;
                }
                drop(state);
                self.activate(process)?;
                self.phase(ExtensionPackagePhase::Installed);
                Ok(())
            }
            Err(error) => {
                if let Err(restore) = self.recover() {
                    // `switching` stays set: the next tick retries before anything else.
                    tracing::warn!(%restore, "could not restore an extension's state after a failed switch");
                    return Err(error);
                }
                // One this Chauffeur cannot run would only hide why the candidate failed.
                if let Some(previous) = journal.current.filter(|previous| self.runs(Some(previous)))
                {
                    self.activate(self.start(&previous).await?)?;
                }
                Err(error)
            }
        }
    }

    fn snapshot_state(&self) -> Result<()> {
        let directory = self.home.join("rollback");
        std::fs::create_dir_all(&directory)?;
        crate::paths::private_dir(&directory)?;
        let database = self.home.join("state.sqlite");
        let snapshot = directory.join("state.sqlite");
        if snapshot.exists() {
            std::fs::remove_file(&snapshot)?;
        }
        if database.exists() {
            rusqlite::Connection::open(database)?.backup(
                rusqlite::MAIN_DB,
                &snapshot,
                rusqlite::backup::NO_PROGRESS,
            )?;
            crate::paths::private_file(&snapshot)?;
        }
        let values: Vec<(String, String)> = self.store.with(|connection| {
            connection.prepare("SELECT key,value FROM kv WHERE substr(key,1,7)='office_' AND key!='office_email'")?.query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?.collect()
        })?;
        let path = directory.join("office.json");
        std::fs::write(&path, serde_json::to_vec(&values)?)?;
        crate::paths::private_file(&path)?;
        std::fs::File::open(path)?.sync_all()?;
        Ok(())
    }

    fn restore_state(&self) -> Result<()> {
        let directory = self.home.join("rollback");
        let snapshot = directory.join("state.sqlite");
        let database = self.home.join("state.sqlite");
        if snapshot.exists() {
            let mut connection = rusqlite::Connection::open(&database)?;
            connection.restore(
                rusqlite::MAIN_DB,
                &snapshot,
                None::<fn(rusqlite::backup::Progress)>,
            )?;
        } else if database.exists() {
            // The failed first install had no prior extension database to keep.
            for path in [
                database,
                self.home.join("state.sqlite-wal"),
                self.home.join("state.sqlite-shm"),
            ] {
                if path.exists() {
                    std::fs::remove_file(path)?;
                }
            }
        }
        if self.catalogue.id == ExtensionId::Office {
            let values: Vec<(String, String)> =
                serde_json::from_slice(&std::fs::read(directory.join("office.json"))?)?;
            self.store.with(|connection| {
                let transaction = connection.unchecked_transaction()?;
                transaction.execute(
                    "DELETE FROM kv WHERE substr(key,1,7)='office_' AND key!='office_email'",
                    [],
                )?;
                for (key, value) in values {
                    transaction.execute(
                        "INSERT INTO kv(key,value) VALUES(?1,?2)",
                        rusqlite::params![key, value],
                    )?;
                }
                transaction.commit()
            })?;
        }
        Ok(())
    }
}

/// Hands the kept activity to `process`, oldest first; what it could not take stays kept.
fn deliver(activity: &mut std::collections::VecDeque<Value>, process: &Process) -> Result<()> {
    while let Some(params) = activity.front() {
        process.notify("core.activity", params.clone())?;
        activity.pop_front();
    }
    Ok(())
}

/// The Core events an Office engine reads (it redraws the agents of the village on them). Every
/// other event, terminal output above all, would only fill its queue.
fn heard_by_office(event: &chauffeur_protocol::events::Event) -> bool {
    use chauffeur_protocol::events::{Event, RegistryEvent};
    matches!(
        event,
        Event::Registry {
            event: RegistryEvent::ChatUpserted { .. }
                | RegistryEvent::WorkspaceUpserted { .. }
                | RegistryEvent::ChatRemoved { .. }
        }
    )
}

struct Job(Arc<Inner>);
impl Drop for Job {
    fn drop(&mut self) {
        self.0.running_job.store(false, Ordering::SeqCst);
        self.0.publish();
    }
}
struct View {
    inner: Arc<Inner>,
    office: bool,
}
impl Drop for View {
    fn drop(&mut self) {
        if self.office {
            self.inner.viewers.fetch_sub(1, Ordering::SeqCst);
            self.inner.notify(
                "extension.viewers",
                || json!({"count": self.inner.viewers.load(Ordering::SeqCst)}),
            );
        } else {
            self.inner.views.fetch_sub(1, Ordering::SeqCst);
        }
    }
}

impl Runtime for Managed {
    fn as_any(&self) -> &dyn Any {
        self
    }
    fn version(&self) -> Option<String> {
        self.0
            .state
            .lock()
            .unwrap()
            .journal
            .current
            .as_ref()?
            .release
            .verify(&self.0.catalogue)
            .ok()
            .map(|release| release.version)
    }
    fn busy(&self) -> bool {
        self.0.operations.try_write().is_err()
    }
    fn activation_lease(&self) -> Result<Option<Box<dyn Send>>> {
        let guard = self.0.operations.clone().try_write_owned().map_err(|_| {
            Error::Conflict(
                "This extension is busy; finish its current operation before changing activation"
                    .into(),
            )
        })?;
        Ok(Some(Box::new(guard)))
    }
    fn dispatch<'a>(
        &'a self,
        _: &'a Arc<Daemon>,
        call: ClientCall,
    ) -> BoxFuture<'a, Result<Value>> {
        Box::pin(async move {
            let call = serde_json::to_value(call)?;
            self.call(
                call["method"]
                    .as_str()
                    .expect("a client call names its method")
                    .into(),
                call["params"].clone(),
                None,
            )
            .await
        })
    }
    fn activation_changed(&self) {
        self.0.notify("extension.activation_changed", || json!({}));
    }
    fn identity_changed(&self) {
        self.0.notify("identity.changed", || json!({}));
    }
    fn viewer(&self, _: &Arc<Daemon>) -> Option<Box<dyn Send>> {
        if self.0.catalogue.id != ExtensionId::Office {
            return None;
        }
        self.0.viewers.fetch_add(1, Ordering::SeqCst);
        self.0.notify(
            "extension.viewers",
            || json!({"count": self.0.viewers.load(Ordering::SeqCst)}),
        );
        Some(Box::new(View {
            inner: self.0.clone(),
            office: true,
        }))
    }
    fn package_info(&self) -> Option<ExtensionPackageInfo> {
        let inner = &self.0;
        let state = inner.state.lock().unwrap();
        let current = state.journal.current.as_ref();
        let ui = current.and_then(|installed| {
            let (_, target) = installed.metadata(&inner.catalogue).ok()?;
            let daemon = inner.daemon().ok()?;
            let info: Value =
                serde_json::from_slice(&std::fs::read(&daemon.paths.daemon_info).ok()?).ok()?;
            let port = info.get("port")?.as_u64()?;
            Some(ExtensionUi {
                revision: target.sha256.clone(),
                base_url: format!(
                    "http://127.0.0.1:{port}/extension-assets/{}/{}/{}/",
                    packages::slug(inner.catalogue.id),
                    target.sha256,
                    inner.nonce
                ),
                script: target.script,
                stylesheet: target.stylesheet,
                assets: target.assets,
            })
        });
        Some(ExtensionPackageInfo {
            desired_installed: !state.journal.removed,
            installed: current.is_some() && !state.journal.removed,
            auto_update: inner.auto_update(),
            available: state
                .available
                .as_ref()
                .and_then(|signed| signed.verify(&inner.catalogue).ok())
                .map(|release| release.version),
            phase: state.phase,
            error: match (&state.stopped, &state.error) {
                (Some(stopped), Some(error)) => {
                    Some(format!("{}. {error}", stopped.trim_end_matches('.')))
                }
                (stopped, error) => stopped.clone().or_else(|| error.clone()),
            },
            ui: if state.journal.removed { None } else { ui },
            can_restore: inner.runs(state.journal.previous.as_ref()),
            busy: inner.running_job.load(Ordering::SeqCst),
        })
    }
    fn resume(&self) {
        let inner = self.0.clone();
        if inner.started.swap(true, Ordering::SeqCst) {
            return;
        }
        if inner.catalogue.id == ExtensionId::Office
            && let Ok(daemon) = inner.daemon()
        {
            let weak = Arc::downgrade(&inner);
            daemon.events.hook(move |activity| {
                use crate::events::Activity;
                use chauffeur_protocol::extension_host::ExtensionActivity as Owned;
                let Some(inner) = weak.upgrade() else {
                    return;
                };
                let activity = match activity {
                    Activity::ChatCreated => Owned::ChatCreated,
                    Activity::TurnEnded => Owned::TurnEnded,
                    Activity::StepsDone(steps) => Owned::StepsDone { steps: *steps },
                    Activity::PrsRead { workspace, prs } => Owned::PrsRead {
                        workspace: (*workspace).into(),
                        prs: prs.to_vec(),
                    },
                };
                inner.activity(serde_json::to_value(activity).expect("activity serializes"));
            });
            let weak = Arc::downgrade(&inner);
            let mut events = daemon.events.subscribe();
            let shutdown = daemon.shutdown.clone();
            tokio::spawn(async move {
                loop {
                    tokio::select! {
                        _ = shutdown.cancelled() => break,
                        event = events.recv() => match event {
                            Ok(event) => {
                                let Some(inner) = weak.upgrade() else { break };
                                if heard_by_office(&event.event) {
                                    inner.notify("core.event", || {
                                        serde_json::to_value(&*event).expect("events serialize")
                                    });
                                }
                            }
                            Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => continue,
                            Err(_) => break,
                        }
                    }
                }
            });
        }
        tokio::spawn(async move {
            let Ok(daemon) = inner.daemon() else {
                return;
            };
            let shutdown = daemon.shutdown.clone();
            drop(daemon);
            {
                let _serial = inner.lifecycle.lock().await;
                if let Err(error) = inner.bootstrap().await {
                    inner.fail(error);
                }
            }
            let mut checked = Instant::now() - Duration::from_secs(6 * 3600);
            loop {
                tokio::select! { _ = shutdown.cancelled() => { inner.finish().await; break; }, _ = tokio::time::sleep(Duration::from_secs(5)) => {} }
                let Ok(_serial) = inner.lifecycle.try_lock() else {
                    continue;
                };
                if let Err(error) = inner.supervise().await {
                    inner.fail(error);
                }
                if let Err(error) = inner.apply().await {
                    inner.fail(error);
                }
                if checked.elapsed() >= Duration::from_secs(6 * 3600) {
                    checked = Instant::now();
                    if let Err(error) = inner.check().await {
                        inner.fail(error);
                        continue;
                    }
                    let signed = {
                        let state = inner.state.lock().unwrap();
                        if !state.journal.removed && inner.auto_update() {
                            state.available.clone()
                        } else {
                            None
                        }
                    };
                    let epoch = inner.state.lock().unwrap().journal.epoch;
                    if let Some(signed) = signed
                        && let Err(error) = inner.download(signed, false, epoch).await
                    {
                        inner.fail(error);
                    }
                }
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use ed25519_dalek::{Signer, SigningKey};

    fn fixture() -> (tempfile::TempDir, Arc<Daemon>) {
        fixture_of(ExtensionId::Office)
    }

    fn fixture_of(id: ExtensionId) -> (tempfile::TempDir, Arc<Daemon>) {
        let dir = tempfile::tempdir().unwrap();
        let paths = Paths::new(
            dir.path().join("home"),
            dir.path().join("workspaces"),
            dir.path().join("repos"),
        );
        paths.ensure().unwrap();
        std::fs::write(
            &paths.settings,
            "github_org = \"\"\ngithub_sources = false\nclone_roots = []\nlinear_enabled = false\n",
        )
        .unwrap();
        let bootstrap = dir.path().join("bootstrap");
        let registration = Registration {
            id,
            name: "Fixture",
            description: "fixture",
            version: "fixture",
            capabilities: &[],
            build: Arc::new(move |daemon, paths, store| {
                Arc::new(Managed::new(
                    daemon,
                    paths,
                    store,
                    Catalogue {
                        id,
                        repository: "fixture",
                        public_key: SigningKey::from_bytes(&[7; 32]).verifying_key().to_bytes(),
                        installed_by_default: true,
                    },
                    bootstrap.clone(),
                ))
            }),
        };
        (
            dir,
            Daemon::open_with_extensions(paths, vec![registration]).unwrap(),
        )
    }

    fn package(inner: &Inner, version: &str, fail: bool) -> Installed {
        package_requiring(inner, version, fail, ">=0.30.0", "")
    }

    fn package_requiring(
        inner: &Inner,
        version: &str,
        fail: bool,
        requires: &str,
        startup: &str,
    ) -> Installed {
        let dir = tempfile::tempdir().unwrap();
        let release = archive(
            dir.path(),
            inner.catalogue.id,
            version,
            fail,
            requires,
            startup,
        );
        std::fs::create_dir_all(&inner.home).unwrap();
        packages::expand(
            release,
            &inner.catalogue,
            &dir.path().join("package.tar.gz"),
            &inner.packages(),
        )
        .unwrap()
    }

    /// Writes a package's archive in `dir`. `startup` runs in the engine before it says it is ready.
    fn archive(
        dir: &std::path::Path,
        id: ExtensionId,
        version: &str,
        fail: bool,
        requires: &str,
        startup: &str,
    ) -> SignedRelease {
        let script = r#"#!/usr/bin/python3
import json,sys,time
def send(value): print(json.dumps(value),flush=True)
init=json.loads(sys.stdin.readline())["init"]
if FAIL:
    send({"type":"host_call","id":999,"method":"kv.set","params":{"key":"office_skin","value":"bad-migration"}})
    json.loads(sys.stdin.readline())
    send({"type":"host_call","id":998,"method":"storage.bootstrap","params":{"schema":"DROP TABLE IF EXISTS durable_fixture"}})
    json.loads(sys.stdin.readline())
    sys.exit(3)
STARTUP
send({"type":"ready","api":1,"extension":init["extension"],"version":VERSION})
heard=0
counted=0
for line in sys.stdin:
    frame=json.loads(line)
    if frame["type"]=="shutdown": sys.exit(0)
    if frame["type"]=="ping": send({"type":"pong","id":frame["id"]})
    if frame["type"]=="notify" and frame["method"]=="extension.viewers":
        send({"type":"host_call","id":99,"method":"kv.set","params":{"key":"office_fixture_viewers","value":str(frame["params"]["count"])}})
    if frame["type"]=="notify" and frame["method"]=="test.stall": time.sleep(frame["params"])
    if frame["type"]=="notify" and frame["method"]=="test.count": counted+=1
    if frame["type"]=="notify" and frame["method"]=="test.report":
        send({"type":"host_call","id":10000+counted,"method":"kv.set","params":{"key":"office_fixture_counted","value":str(counted)}})
    if frame["type"]=="notify" and frame["method"]=="core.activity":
        heard+=1
        send({"type":"host_call","id":100+heard,"method":"kv.set","params":{"key":"office_fixture_activity_%d"%heard,"value":json.dumps(frame["params"])}})
    if frame["type"]=="call":
        if frame["method"]=="office.crash": sys.exit(4)
        if frame["method"]=="office.slow":
            send({"type":"host_call","id":12,"method":"kv.set","params":{"key":"office_fixture_started","value":"yes"}})
            json.loads(sys.stdin.readline())
            time.sleep(0.5)
        send({"type":"result","id":frame["id"],"outcome":{"Ok":frame["params"] if frame["method"]=="database.schema" else VERSION}})
"#.replace("FAIL", if fail { "True" } else { "False" }).replace("STARTUP", startup).replace("VERSION", &serde_json::to_string(version).unwrap());
        let archive = dir.join("package.tar.gz");
        let gzip = flate2::write::GzEncoder::new(
            std::fs::File::create(&archive).unwrap(),
            flate2::Compression::default(),
        );
        let mut tar = tar::Builder::new(gzip);
        for (name, bytes) in [
            ("engine", script.as_bytes()),
            ("ui/index.js", b"/*fixture*/".as_slice()),
        ] {
            let mut header = tar::Header::new_gnu();
            header.set_size(bytes.len() as u64);
            header.set_mode(0o700);
            header.set_cksum();
            tar.append_data(&mut header, name, bytes).unwrap();
        }
        tar.into_inner().unwrap().finish().unwrap();
        let release = ExtensionRelease {
            manifest_version: 1,
            id,
            version: version.into(),
            requires_core: requires.into(),
            host_api: 1,
            ui_api: 1,
            state_format: 1,
            targets: vec![ExtensionReleaseTarget {
                platform: packages::platform().unwrap().into(),
                archive: "package.tar.gz".into(),
                sha256: packages::digest(&archive).unwrap(),
                bytes: std::fs::metadata(&archive)
                    .unwrap()
                    .len()
                    .try_into()
                    .unwrap(),
                executable: "engine".into(),
                script: "ui/index.js".into(),
                stylesheet: None,
                assets: "ui".into(),
            }],
        };
        sign(&release)
    }

    fn sign(release: &ExtensionRelease) -> SignedRelease {
        let json = serde_json::to_string(release).unwrap();
        SignedRelease {
            signature: SigningKey::from_bytes(&[7; 32])
                .sign(json.as_bytes())
                .to_bytes()
                .to_vec(),
            json,
        }
    }

    /// `version`, made for the Chauffeur before this one.
    fn outdated(inner: &Inner, version: &str) -> Installed {
        let mut installed = package(inner, version, false);
        let mut release = installed.release.verify(&inner.catalogue).unwrap();
        release.requires_core = format!("<{}", env!("CARGO_PKG_VERSION"));
        installed.release = sign(&release);
        installed
    }

    /// What a Chauffeur update leaves: `version` installed, made for the Chauffeur before it.
    fn left_behind<'a>(daemon: &'a Arc<Daemon>, version: &str) -> &'a Managed {
        starting_with(daemon, |inner| outdated(inner, version))
    }

    /// The extension as the daemon finds it when it starts, with this version installed.
    fn starting_with(daemon: &Arc<Daemon>, version: impl FnOnce(&Inner) -> Installed) -> &Managed {
        let runtime = daemon
            .extensions
            .get::<Managed>(ExtensionId::Office)
            .unwrap();
        let installed = version(&runtime.0);
        let mut state = runtime.0.state.lock().unwrap();
        runtime
            .0
            .commit(&mut state, |journal| journal.current = Some(installed))
            .unwrap();
        drop(state);
        runtime
    }

    /// Puts `version` among the packages this Chauffeur brings; `startup` as in `archive`.
    fn bundle(inner: &Inner, version: &str, startup: &str) {
        std::fs::create_dir_all(&inner.bootstrap).unwrap();
        let release = archive(
            &inner.bootstrap,
            inner.catalogue.id,
            version,
            false,
            ">=0.30.0",
            startup,
        );
        std::fs::write(inner.bootstrap.join(packages::MANIFEST), release.json).unwrap();
        std::fs::write(inner.bootstrap.join(packages::SIGNATURE), release.signature).unwrap();
    }

    /// A GitHub where these releases of the extension are published.
    fn publish(dir: &std::path::Path, daemon: &Daemon, releases: &[SignedRelease]) {
        use std::os::unix::fs::PermissionsExt;
        let folder = dir.join("published");
        let mut tags = Vec::new();
        for release in releases {
            let version: ExtensionRelease = serde_json::from_str(&release.json).unwrap();
            let tag = packages::tag(version.id, &version.version);
            std::fs::create_dir_all(folder.join(&tag)).unwrap();
            std::fs::write(folder.join(&tag).join(packages::MANIFEST), &release.json).unwrap();
            std::fs::write(
                folder.join(&tag).join(packages::SIGNATURE),
                &release.signature,
            )
            .unwrap();
            tags.push(json!({"tag_name": tag, "draft": false, "prerelease": false}));
        }
        std::fs::create_dir_all(&folder).unwrap();
        std::fs::write(folder.join("tags.json"), json!([tags]).to_string()).unwrap();
        // `gh api …` lists them; `gh release download <tag> … --pattern <file>` gives one file.
        let gh = folder.join("gh");
        std::fs::write(
            &gh,
            format!(
                "#!/bin/sh\ncd '{}'\n[ \"$1\" = api ] && exec cat tags.json\nexec cat \"$3/$7\"\n",
                folder.display()
            ),
        )
        .unwrap();
        std::fs::set_permissions(&gh, std::fs::Permissions::from_mode(0o700)).unwrap();
        daemon
            .shell_env
            .set_vars(std::collections::BTreeMap::from([(
                "PATH".into(),
                format!("{}:/usr/bin:/bin", folder.display()),
            )]));
    }

    fn without_github(daemon: &Daemon) {
        daemon
            .shell_env
            .set_vars(std::collections::BTreeMap::from([(
                "PATH".into(),
                "/no-github-cli".into(),
            )]));
    }

    fn stage(inner: &Inner, package: Installed, manual: bool) {
        let mut state = inner.state.lock().unwrap();
        state.journal.pending = Some(package);
        state.journal.manual = manual;
        inner.save(&state.journal).unwrap();
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_mounted_view_defers_an_update_and_keeps_its_existing_engine() {
        let (_dir, daemon) = fixture();
        let runtime = daemon
            .extensions
            .get::<Managed>(ExtensionId::Office)
            .unwrap();
        stage(&runtime.0, package(&runtime.0, "1.0.0", false), true);
        runtime.0.apply().await.unwrap();
        let view = runtime.watch().unwrap();
        stage(&runtime.0, package(&runtime.0, "1.1.0", false), false);
        runtime.0.apply().await.unwrap();
        assert_eq!(
            runtime.package_info().unwrap().phase,
            ExtensionPackagePhase::Waiting
        );
        assert_eq!(
            runtime
                .call("office.version".into(), json!({}), None)
                .await
                .unwrap(),
            json!("1.0.0")
        );
        drop(view);
        runtime.0.apply().await.unwrap();
        assert_eq!(runtime.version().as_deref(), Some("1.1.0"));
        assert!(runtime.package_info().unwrap().can_restore);
        runtime.0.stop().await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_database_is_read_from_its_page_which_is_in_no_workspace_or_from_one_that_exists() {
        let (_dir, daemon) = fixture_of(ExtensionId::Database);
        let runtime = daemon
            .extensions
            .get::<Managed>(ExtensionId::Database)
            .unwrap();
        stage(&runtime.0, package(&runtime.0, "0.33.0", false), true);
        runtime.0.apply().await.unwrap();
        let workspace = daemon
            .workspaces
            .create(
                serde_json::from_value(json!({
                    "name": "orders", "no_repos": true, "chat_kind": "design", "explore": true
                }))
                .unwrap(),
            )
            .await
            .unwrap()
            .workspace;
        // The engine answers with what it was given.
        let read = |workspace: Option<&str>| {
            runtime.call(
                "database.schema".into(),
                json!({ "connection": "c" }),
                workspace.map(str::to_owned),
            )
        };
        assert_eq!(read(None).await.unwrap(), json!({ "connection": "c" }));
        assert_eq!(
            read(Some("orders")).await.unwrap(),
            json!({ "connection": "c", "workspace": workspace.id })
        );
        assert!(matches!(read(Some("gone")).await, Err(Error::NotFound(_))));
        runtime.0.stop().await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_failed_candidate_restores_preferences_and_the_previous_working_process() {
        let (_dir, daemon) = fixture();
        let runtime = daemon
            .extensions
            .get::<Managed>(ExtensionId::Office)
            .unwrap();
        daemon.store.kv_set("office_skin", "old-skin").unwrap();
        stage(&runtime.0, package(&runtime.0, "1.0.0", false), true);
        runtime.0.apply().await.unwrap();
        let database = rusqlite::Connection::open(runtime.0.home.join("state.sqlite")).unwrap();
        database.execute_batch("CREATE TABLE durable_fixture(value TEXT); INSERT INTO durable_fixture VALUES('keep');").unwrap();
        drop(database);
        stage(&runtime.0, package(&runtime.0, "1.1.0", true), true);
        assert!(runtime.0.apply().await.is_err());
        assert_eq!(
            daemon.store.kv_get("office_skin").unwrap().as_deref(),
            Some("old-skin")
        );
        assert_eq!(
            runtime
                .call("office.version".into(), json!({}), None)
                .await
                .unwrap(),
            json!("1.0.0")
        );
        assert!(runtime.0.state.lock().unwrap().journal.rejected.is_some());
        let database = rusqlite::Connection::open(runtime.0.home.join("state.sqlite")).unwrap();
        assert_eq!(
            database
                .query_row("SELECT value FROM durable_fixture", [], |row| row
                    .get::<_, String>(0))
                .unwrap(),
            "keep"
        );
        runtime.0.stop().await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn disconnecting_a_client_does_not_release_its_native_operation_lease() {
        let (_dir, daemon) = fixture();
        let runtime = daemon
            .extensions
            .get::<Managed>(ExtensionId::Office)
            .unwrap();
        stage(&runtime.0, package(&runtime.0, "1.0.0", false), true);
        runtime.0.apply().await.unwrap();
        let task_daemon = daemon.clone();
        let call = tokio::spawn(async move {
            task_daemon
                .extensions
                .get::<Managed>(ExtensionId::Office)
                .unwrap()
                .call("office.slow".into(), json!({}), None)
                .await
        });
        tokio::time::timeout(Duration::from_secs(5), async {
            while daemon
                .store
                .kv_get("office_fixture_started")
                .unwrap()
                .is_none()
            {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .unwrap();
        call.abort();
        let _ = call.await;
        assert!(runtime.busy());
        assert!(matches!(
            runtime.manage(ExtensionCommand::Remove),
            Err(Error::Conflict(_))
        ));
        tokio::time::timeout(Duration::from_secs(5), async {
            while runtime.busy() {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .unwrap();
        runtime.0.stop().await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn manual_policy_and_removal_survive_reopening_without_reinstalling_bootstrap() {
        let (_dir, daemon) = fixture();
        let runtime = daemon
            .extensions
            .get::<Managed>(ExtensionId::Office)
            .unwrap();
        assert!(runtime.package_info().unwrap().auto_update);
        runtime.configure(false).unwrap();
        stage(&runtime.0, package(&runtime.0, "1.0.0", false), false);
        runtime.0.apply().await.unwrap();
        assert!(runtime.version().is_none());
        runtime.manage(ExtensionCommand::Remove).unwrap();
        let reopened = Managed::new(
            Arc::downgrade(&daemon),
            &daemon.paths,
            daemon.store.clone(),
            runtime.0.catalogue.clone(),
            runtime.0.bootstrap.parent().unwrap().to_path_buf(),
        );
        assert!(!reopened.package_info().unwrap().auto_update);
        assert!(!reopened.package_info().unwrap().desired_installed);
        reopened.0.bootstrap().await.unwrap();
        assert!(reopened.0.process.lock().unwrap().is_none());
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn an_extension_not_installed_by_default_waits_for_install() {
        let (_dir, daemon) = fixture();
        let runtime = daemon
            .extensions
            .get::<Managed>(ExtensionId::Office)
            .unwrap();
        let catalogue = Catalogue {
            installed_by_default: false,
            ..runtime.0.catalogue.clone()
        };
        let bootstrap = runtime.0.bootstrap.parent().unwrap().to_path_buf();
        daemon.store.kv_delete("extension_office_package").unwrap();
        let fresh = Managed::new(
            Arc::downgrade(&daemon),
            &daemon.paths,
            daemon.store.clone(),
            catalogue,
            bootstrap,
        );
        let info = fresh.package_info().unwrap();
        assert!(!info.desired_installed);
        assert_eq!(info.phase, ExtensionPackagePhase::Missing);
        assert!(info.error.is_none());
        // No bundled package, and no failure for its absence.
        fresh.0.bootstrap().await.unwrap();
        assert!(fresh.0.process.lock().unwrap().is_none());
        assert!(fresh.watch().is_err());
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn an_interrupted_switch_recovers_its_snapshot_before_starting_the_old_engine() {
        let (_dir, daemon) = fixture();
        let runtime = daemon
            .extensions
            .get::<Managed>(ExtensionId::Office)
            .unwrap();
        daemon.store.kv_set("office_skin", "before").unwrap();
        stage(&runtime.0, package(&runtime.0, "1.0.0", false), true);
        runtime.0.apply().await.unwrap();
        runtime.0.stop().await;
        runtime.0.snapshot_state().unwrap();
        stage(&runtime.0, package(&runtime.0, "1.1.0", false), true);
        {
            let mut state = runtime.0.state.lock().unwrap();
            state.journal.switching = true;
            runtime.0.save(&state.journal).unwrap();
        }
        daemon
            .store
            .kv_set("office_skin", "partial-migration")
            .unwrap();
        let reopened = Managed::new(
            Arc::downgrade(&daemon),
            &daemon.paths,
            daemon.store.clone(),
            runtime.0.catalogue.clone(),
            runtime.0.bootstrap.parent().unwrap().to_path_buf(),
        );
        reopened.0.bootstrap().await.unwrap();
        assert_eq!(reopened.version().as_deref(), Some("1.0.0"));
        assert_eq!(
            daemon.store.kv_get("office_skin").unwrap().as_deref(),
            Some("before")
        );
        assert!(reopened.0.state.lock().unwrap().journal.pending.is_none());
        reopened.0.stop().await;
    }

    #[tokio::test]
    async fn an_update_downloads_its_archive_from_the_extension_tag() {
        let (dir, daemon) = fixture();
        let runtime = daemon
            .extensions
            .get::<Managed>(ExtensionId::Office)
            .unwrap();
        // A gh that records what it was asked and finds nothing.
        let bin = dir.path().join("fake-gh");
        std::fs::create_dir_all(&bin).unwrap();
        let log = dir.path().join("gh.log");
        std::fs::write(
            bin.join("gh"),
            format!("#!/bin/sh\necho \"$@\" >> '{}'\nexit 1\n", log.display()),
        )
        .unwrap();
        let mut permissions = std::fs::metadata(bin.join("gh")).unwrap().permissions();
        std::os::unix::fs::PermissionsExt::set_mode(&mut permissions, 0o755);
        std::fs::set_permissions(bin.join("gh"), permissions).unwrap();
        daemon
            .shell_env
            .set_vars(std::collections::BTreeMap::from([(
                "PATH".into(),
                format!("{}:/usr/bin:/bin", bin.display()),
            )]));
        let signed = package(&runtime.0, "1.2.3", false).release;
        let epoch = runtime.0.state.lock().unwrap().journal.epoch;
        assert!(runtime.0.download(signed, true, epoch).await.is_err());
        let asked = std::fs::read_to_string(&log).unwrap();
        assert!(
            asked.starts_with("release download office-v1.2.3 "),
            "{asked}"
        );
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_started_check_shows_busy_until_it_ends_and_clears_the_previous_error() {
        let (_dir, daemon) = fixture();
        let runtime = daemon
            .extensions
            .get::<Managed>(ExtensionId::Office)
            .unwrap();
        daemon
            .shell_env
            .set_vars(std::collections::BTreeMap::from([(
                "PATH".into(),
                "/no-github-cli".into(),
            )]));
        runtime.0.state.lock().unwrap().error = Some("release not found".into());
        // The job waits behind the lifecycle, as it would behind a running update.
        let lifecycle = runtime.0.lifecycle.lock().await;
        runtime.manage(ExtensionCommand::Check).unwrap();
        let info = runtime.package_info().unwrap();
        assert!(info.busy);
        assert_eq!(info.error, None);
        assert!(runtime.manage(ExtensionCommand::Update).is_err());
        drop(lifecycle);
        for _ in 0..200 {
            if !runtime.package_info().unwrap().busy {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        let info = runtime.package_info().unwrap();
        assert!(!info.busy);
        // Without gh the check fails, and says so once it has ended.
        assert!(info.error.is_some());
    }

    #[tokio::test]
    async fn removing_while_an_install_is_queued_cannot_resurrect_the_extension() {
        let (_dir, daemon) = fixture();
        let runtime = daemon
            .extensions
            .get::<Managed>(ExtensionId::Office)
            .unwrap();
        let epoch = runtime.0.state.lock().unwrap().journal.epoch;
        runtime.manage(ExtensionCommand::Remove).unwrap();
        runtime
            .0
            .command(ExtensionCommand::Install, epoch)
            .await
            .unwrap();
        assert!(!runtime.package_info().unwrap().desired_installed);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_cached_extension_can_be_reinstalled_offline_without_resetting_its_policy() {
        let (_dir, daemon) = fixture();
        let runtime = daemon
            .extensions
            .get::<Managed>(ExtensionId::Office)
            .unwrap();
        stage(&runtime.0, package(&runtime.0, "1.0.0", false), true);
        runtime.0.apply().await.unwrap();
        runtime.configure(false).unwrap();
        runtime.manage(ExtensionCommand::Remove).unwrap();
        daemon
            .shell_env
            .set_vars(std::collections::BTreeMap::from([(
                "PATH".into(),
                "/no-github-cli".into(),
            )]));
        let epoch = runtime.0.state.lock().unwrap().journal.epoch;
        runtime
            .0
            .command(ExtensionCommand::Install, epoch)
            .await
            .unwrap();
        assert!(runtime.package_info().unwrap().installed);
        assert!(!runtime.package_info().unwrap().auto_update);
        assert_eq!(runtime.version().as_deref(), Some("1.0.0"));
        runtime.0.stop().await;
    }

    fn installed<'a>(daemon: &'a Arc<Daemon>, version: &str) -> &'a Managed {
        let runtime = daemon
            .extensions
            .get::<Managed>(ExtensionId::Office)
            .unwrap();
        stage(&runtime.0, package(&runtime.0, version, false), true);
        runtime
    }

    async fn version(runtime: &Managed) -> Result<Value> {
        runtime.call("office.version".into(), json!({}), None).await
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_failed_switch_that_could_not_restore_never_snapshots_over_its_state_again() {
        let (_dir, daemon) = fixture();
        daemon.store.kv_set("office_skin", "before").unwrap();
        let runtime = installed(&daemon, "1.0.0");
        runtime.0.apply().await.unwrap();
        runtime.0.stop().await;
        runtime.0.snapshot_state().unwrap();
        stage(&runtime.0, package(&runtime.0, "1.1.0", false), true);
        {
            let mut state = runtime.0.state.lock().unwrap();
            runtime
                .0
                .commit(&mut state, |journal| journal.switching = true)
                .unwrap();
        }
        // What the candidate left before its restore failed.
        daemon.store.kv_set("office_skin", "partial").unwrap();
        runtime.0.apply().await.unwrap();
        assert_eq!(
            daemon.store.kv_get("office_skin").unwrap().as_deref(),
            Some("before")
        );
        assert_eq!(version(runtime).await.unwrap(), json!("1.0.0"));
        let journal = runtime.0.state.lock().unwrap().journal.clone();
        assert!(!journal.switching && journal.pending.is_none() && journal.rejected.is_some());
        runtime.0.stop().await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_journal_write_that_fails_changes_nothing_in_memory() {
        let (_dir, daemon) = fixture();
        let runtime = installed(&daemon, "1.0.0");
        runtime.0.apply().await.unwrap();
        daemon
            .store
            .with(|connection| {
                connection.execute_batch(
                    "CREATE TRIGGER full_disk BEFORE INSERT ON kv WHEN NEW.key='extension_office_package' BEGIN SELECT RAISE(ABORT, 'disk full'); END;",
                )
            })
            .unwrap();
        assert!(runtime.manage(ExtensionCommand::Remove).is_err());
        assert!(runtime.package_info().unwrap().desired_installed);
        assert_eq!(version(runtime).await.unwrap(), json!("1.0.0"));
        runtime.0.stop().await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn removing_an_extension_stops_its_engine_at_once() {
        let (_dir, daemon) = fixture();
        let runtime = installed(&daemon, "1.0.0");
        runtime.0.apply().await.unwrap();
        let engine = runtime.0.process.lock().unwrap().clone().unwrap();
        // A download holding the lifecycle must not keep a removed engine's background work.
        let _download = runtime.0.lifecycle.lock().await;
        runtime.manage(ExtensionCommand::Remove).unwrap();
        assert!(!engine.is_alive());
        assert!(runtime.0.process.lock().unwrap().is_none());
        assert_eq!(
            runtime.package_info().unwrap().phase,
            ExtensionPackagePhase::Missing
        );
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_crashed_engine_restarts_and_a_crash_loop_stops_with_its_reason() {
        let (_dir, daemon) = fixture();
        let runtime = installed(&daemon, "1.0.0");
        runtime.0.apply().await.unwrap();
        for _ in 0..3 {
            assert!(
                runtime
                    .call("office.crash".into(), json!({}), None)
                    .await
                    .is_err()
            );
            runtime.0.supervise().await.unwrap();
            assert_eq!(version(runtime).await.unwrap(), json!("1.0.0"));
        }
        assert!(
            runtime
                .call("office.crash".into(), json!({}), None)
                .await
                .is_err()
        );
        let error = runtime.0.supervise().await.unwrap_err();
        assert!(
            error.to_string().contains("stopped unexpectedly"),
            "{error}"
        );
        assert!(runtime.0.process.lock().unwrap().is_none());
    }

    /// Whether the engine says it heard `expected` notifications to count.
    async fn counted(runtime: &Managed, daemon: &Daemon, expected: u32) -> bool {
        runtime.0.notify("test.report", || json!(null));
        tokio::time::timeout(Duration::from_secs(10), async {
            while daemon.store.kv_get("office_fixture_counted").unwrap()
                != Some(expected.to_string())
            {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .is_ok()
    }

    /// Waits for the answers to what the engine asked as it started: one that finds the queue full
    /// stops the engine, which could be waiting on it.
    async fn settled(runtime: &Managed) {
        version(runtime).await.unwrap();
        let engine = runtime.0.process.lock().unwrap().clone().unwrap();
        engine.drain_callbacks().await;
    }

    /// Floods the engine with notifications until one is refused; how many it built.
    fn flood(runtime: &Managed) -> u32 {
        let padding = "x".repeat(4096);
        let built = AtomicU32::new(0);
        for _ in 0..1000 {
            runtime.0.notify("test.count", || {
                built.fetch_add(1, Ordering::SeqCst);
                json!(padding)
            });
        }
        built.into_inner()
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn an_engine_that_stops_reading_hears_nothing_more_and_is_logged_and_shown_once() {
        let (_dir, daemon) = fixture();
        let runtime = installed(&daemon, "1.0.0");
        runtime.0.apply().await.unwrap();
        settled(runtime).await;
        let (logs, _guard) = super::super::process::tests::capture_logs();
        runtime.0.notify("test.stall", || json!(1.5));
        let built = flood(runtime);
        // The first refused notification is the last one built: the others were dropped unbuilt.
        assert!(built < 1000, "the engine's queue never filled");
        let engine = runtime.0.process.lock().unwrap().clone().unwrap();
        assert!(engine.is_alive() && !engine.is_reading());
        assert_eq!(
            super::super::process::tests::count(&logs, "stopped reading its requests"),
            1
        );
        let error = runtime.package_info().unwrap().error.unwrap();
        assert!(error.contains("stopped reading its requests"), "{error}");
        // Awake again, it answers the supervisor's ping and is heard again, by the same engine.
        tokio::time::sleep(Duration::from_millis(1600)).await;
        runtime.0.supervise().await.unwrap();
        assert!(engine.is_reading());
        assert!(Arc::ptr_eq(
            &engine,
            runtime.0.process.lock().unwrap().as_ref().unwrap()
        ));
        assert_eq!(runtime.package_info().unwrap().error, None);
        assert!(counted(runtime, &daemon, built - 1).await);
        runtime.0.notify("test.count", || json!(null));
        assert!(counted(runtime, &daemon, built).await);
        assert_eq!(
            super::super::process::tests::count(&logs, "stopped reading its requests"),
            1
        );
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn an_engine_that_never_reads_again_is_restarted() {
        let (_dir, daemon) = fixture();
        let runtime = installed(&daemon, "1.0.0");
        runtime.0.apply().await.unwrap();
        runtime.0.notify("test.stall", || json!(3600));
        assert!(flood(runtime) < 1000);
        let stuck = runtime.0.process.lock().unwrap().clone().unwrap();
        runtime.0.supervise().await.unwrap();
        assert!(!stuck.is_alive());
        assert_eq!(version(runtime).await.unwrap(), json!("1.0.0"));
        assert_eq!(runtime.package_info().unwrap().error, None);
    }

    #[test]
    fn office_hears_the_registry_changes_it_draws_and_never_terminal_output() {
        use chauffeur_protocol::events::{Event, RegistryEvent, WorkspaceEvent};
        assert!(heard_by_office(&Event::Registry {
            event: RegistryEvent::ChatRemoved {
                workspace_id: "w".into(),
                chat_id: "c".into(),
            },
        }));
        assert!(!heard_by_office(&Event::Workspace {
            workspace_id: "w".into(),
            event: WorkspaceEvent::TerminalOutput {
                terminal_id: "t".into(),
                data: String::new(),
                offset: 0,
            },
        }));
    }

    async fn heard(daemon: &Daemon, n: u32) -> Option<Value> {
        let key = format!("office_fixture_activity_{n}");
        tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                if let Some(value) = daemon.store.kv_get(&key).unwrap() {
                    return serde_json::from_str(&value).unwrap();
                }
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .ok()
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn activity_during_a_failed_switch_reaches_the_restored_engine_once_in_order() {
        let (_dir, daemon) = fixture();
        let runtime = installed(&daemon, "1.0.0");
        runtime.0.apply().await.unwrap();
        // The engine is stopped for the switch when the activity comes.
        runtime.0.stop().await;
        runtime.0.activity(json!({"type": "chat_created"}));
        runtime.0.activity(json!({"type": "turn_ended"}));
        stage(&runtime.0, package(&runtime.0, "1.1.0", true), true);
        assert!(runtime.0.apply().await.is_err());
        assert_eq!(
            heard(&daemon, 1).await,
            Some(json!({"type": "chat_created"}))
        );
        assert_eq!(heard(&daemon, 2).await, Some(json!({"type": "turn_ended"})));
        // Delivered once: what follows is new activity, straight to the running engine.
        runtime.0.activity(json!({"type": "steps_done"}));
        assert_eq!(heard(&daemon, 3).await, Some(json!({"type": "steps_done"})));
        assert!(runtime.0.activity.lock().unwrap().is_empty());
        runtime.0.stop().await;
    }

    /// An engine as released with host API 1 up to Office 0.30.0: busy as it starts, it quits
    /// when more than 128 requests wait on it.
    const QUEUE_OF_128: &str = r#"
import os
send({"type":"ready","api":1,"extension":"office","version":VERSION})
buffered=b""
def read(block):
    global buffered
    os.set_blocking(0, block)
    try:
        while True:
            chunk=os.read(0,1<<20)
            if not chunk: sys.exit(0)
            buffered+=chunk
            if block: return
    except BlockingIOError:
        pass
    finally:
        os.set_blocking(0, True)
heard=0
while True:
    while b"\n" not in buffered: read(True)
    line,buffered=buffered.split(b"\n",1)
    frame=json.loads(line)
    if frame["type"]=="shutdown": sys.exit(0)
    if frame["type"]=="ping": send({"type":"pong","id":frame["id"]})
    if frame.get("method")=="extension.activate":
        time.sleep(0.5)
        read(False)
        if buffered.count(b"\n")>128: sys.exit(0)
    if frame.get("method")=="core.activity":
        heard+=1
        send({"type":"host_call","id":100+heard,"method":"kv.set","params":{"key":"office_fixture_activity_%d"%heard,"value":json.dumps(frame["params"])}})
    if frame["type"]=="call": send({"type":"result","id":frame["id"],"outcome":{"Ok":VERSION}})
"#;

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_released_engine_survives_the_activity_kept_while_none_ran() {
        let (_dir, daemon) = fixture();
        let runtime = installed(&daemon, "1.0.0");
        runtime.0.apply().await.unwrap();
        runtime.0.stop().await;
        for n in 0..200 {
            runtime.0.activity(json!({ "n": n }));
        }
        stage(
            &runtime.0,
            package_requiring(&runtime.0, "1.1.0", false, ">=0.29.0", QUEUE_OF_128),
            true,
        );
        runtime.0.apply().await.unwrap();
        // The newest activity is kept, in order.
        assert_eq!(
            heard(&daemon, 1).await,
            Some(json!({ "n": 200 - MAX_ACTIVITY }))
        );
        assert_eq!(
            heard(&daemon, MAX_ACTIVITY as u32).await,
            Some(json!({ "n": 199 }))
        );
        assert_eq!(version(runtime).await.unwrap(), json!("1.1.0"));
        assert!(runtime.0.activity.lock().unwrap().is_empty());
        runtime.0.stop().await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn reinstalling_a_damaged_revision_replaces_it_with_the_verified_copy() {
        let (_dir, daemon) = fixture();
        let runtime = daemon
            .extensions
            .get::<Managed>(ExtensionId::Office)
            .unwrap();
        let first = package(&runtime.0, "1.0.0", false);
        let root = first
            .root(&runtime.0.catalogue, &runtime.0.packages())
            .unwrap();
        std::fs::write(root.join("engine"), "#!/bin/sh\nexit 1\n").unwrap();
        assert!(
            first
                .check_files(&runtime.0.catalogue, &runtime.0.packages())
                .is_err()
        );
        let again = package(&runtime.0, "1.0.0", false);
        again
            .check_files(&runtime.0.catalogue, &runtime.0.packages())
            .unwrap();
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn the_same_version_published_again_keeps_the_version_before_it_to_restore() {
        let (_dir, daemon) = fixture();
        let runtime = installed(&daemon, "1.0.0");
        runtime.0.apply().await.unwrap();
        stage(&runtime.0, package(&runtime.0, "1.1.0", false), true);
        runtime.0.apply().await.unwrap();
        stage(
            &runtime.0,
            package_requiring(&runtime.0, "1.1.0", false, ">=0.29.0", ""),
            true,
        );
        runtime.0.apply().await.unwrap();
        let previous = runtime.0.state.lock().unwrap().journal.previous.clone();
        assert_eq!(
            previous
                .unwrap()
                .release
                .verify(&runtime.0.catalogue)
                .unwrap()
                .version,
            "1.0.0"
        );
        runtime.0.stop().await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn shared_release_pages_offer_only_a_compatible_stable_release_of_this_extension() {
        use std::os::unix::fs::PermissionsExt;
        let (dir, daemon) = fixture();
        let runtime = daemon
            .extensions
            .get::<Managed>(ExtensionId::Office)
            .unwrap();
        let releases = dir.path().join("releases");
        let sign = |version: &str, platform: &str| {
            let json = serde_json::to_string(&ExtensionRelease {
                manifest_version: 1,
                id: ExtensionId::Office,
                version: version.into(),
                requires_core: ">=0.30.0".into(),
                host_api: 1,
                ui_api: 1,
                state_format: 1,
                targets: vec![ExtensionReleaseTarget {
                    platform: platform.into(),
                    archive: "package.tar.gz".into(),
                    sha256: "a".repeat(64),
                    bytes: 1,
                    executable: "engine".into(),
                    script: "ui/index.js".into(),
                    stylesheet: None,
                    assets: "ui".into(),
                }],
            })
            .unwrap();
            let folder = releases.join(format!("office-v{version}"));
            std::fs::create_dir_all(&folder).unwrap();
            std::fs::write(
                folder.join(packages::SIGNATURE),
                SigningKey::from_bytes(&[7; 32])
                    .sign(json.as_bytes())
                    .to_bytes(),
            )
            .unwrap();
            std::fs::write(folder.join(packages::MANIFEST), json).unwrap();
        };
        sign("2.0.0", "riscv64-unknown-none");
        sign("1.1.0", packages::platform().unwrap());
        std::fs::write(
            releases.join("tags.json"),
            r#"[[{"tag_name":"office-v10.0.0","draft":true,"prerelease":false},{"tag_name":"office-v9.0.0","draft":false,"prerelease":true},{"tag_name":"v9.0.0","draft":false,"prerelease":false},{"tag_name":"database-v9.0.0","draft":false,"prerelease":false},{"tag_name":"office-v2.0.0","draft":false,"prerelease":false}],[{"tag_name":"office-v1.1.0","draft":false,"prerelease":false}]]"#,
        )
        .unwrap();
        let gh = dir.path().join("bin/gh");
        std::fs::create_dir_all(gh.parent().unwrap()).unwrap();
        std::fs::write(
            &gh,
            "#!/bin/sh\nif [ \"$1\" = api ]; then cat \"$RELEASES/tags.json\"; exit; fi\ncase \"$2\" in\ndownload) tag=\"$3\"; while [ $# -gt 0 ]; do [ \"$1\" = \"--pattern\" ] && pattern=\"$2\"; shift; done; cat \"$RELEASES/$tag/$pattern\";;\nesac\n",
        )
        .unwrap();
        std::fs::set_permissions(&gh, std::fs::Permissions::from_mode(0o700)).unwrap();
        daemon.shell_env.set_vars(std::collections::BTreeMap::from([
            (
                "PATH".into(),
                format!("{}:/usr/bin:/bin", gh.parent().unwrap().display()),
            ),
            ("RELEASES".into(), releases.display().to_string()),
        ]));
        runtime.0.check().await.unwrap();
        assert_eq!(
            runtime.package_info().unwrap().available.as_deref(),
            Some("1.1.0")
        );
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_failed_background_check_beside_a_working_engine_is_no_failed_install() {
        let (_dir, daemon) = fixture();
        let runtime = installed(&daemon, "1.0.0");
        runtime.0.apply().await.unwrap();
        daemon
            .shell_env
            .set_vars(std::collections::BTreeMap::from([(
                "PATH".into(),
                "/no-github-cli".into(),
            )]));
        let error = runtime.0.check().await.unwrap_err();
        runtime.0.fail(error);
        let info = runtime.package_info().unwrap();
        assert_eq!(info.phase, ExtensionPackagePhase::Installed);
        assert!(info.error.is_some());
        // Without a working engine, the same failure is one.
        runtime.0.stop().await;
        runtime
            .0
            .fail(Error::Unavailable("the engine did not start".into()));
        assert_eq!(
            runtime.package_info().unwrap().phase,
            ExtensionPackagePhase::Failed
        );
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_view_opened_before_the_first_install_cannot_hold_it_back() {
        let (_dir, daemon) = fixture();
        let runtime = daemon
            .extensions
            .get::<Managed>(ExtensionId::Office)
            .unwrap();
        assert!(matches!(runtime.watch(), Err(Error::Unavailable(_))));
        stage(&runtime.0, package(&runtime.0, "1.0.0", false), true);
        runtime.0.apply().await.unwrap();
        assert_eq!(runtime.version().as_deref(), Some("1.0.0"));
        // Once a version is current, a view pins it even with an update staged.
        let view = runtime.watch().unwrap();
        stage(&runtime.0, package(&runtime.0, "1.1.0", false), false);
        runtime.0.apply().await.unwrap();
        assert_eq!(runtime.version().as_deref(), Some("1.0.0"));
        drop(view);
        runtime.0.stop().await;
    }

    fn sha(inner: &Inner, installed: &Installed) -> String {
        installed.metadata(&inner.catalogue).unwrap().1.sha256
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_queued_restore_survives_automatic_updates_which_never_bring_back_the_version_left() {
        let (_dir, daemon) = fixture();
        let runtime = installed(&daemon, "1.0.0");
        runtime.0.apply().await.unwrap();
        let bad = package(&runtime.0, "1.1.0", false);
        stage(&runtime.0, bad.clone(), true);
        runtime.0.apply().await.unwrap();
        let view = runtime.watch().unwrap();
        let epoch = runtime.0.state.lock().unwrap().journal.epoch;
        runtime
            .0
            .command(ExtensionCommand::Restore, epoch)
            .await
            .unwrap();
        // A newer release found while the restore waits for the view to close leaves it queued
        // (an automatic download stops before reaching GitHub).
        daemon
            .shell_env
            .set_vars(std::collections::BTreeMap::from([(
                "PATH".into(),
                "/no-github-cli".into(),
            )]));
        let newer = package(&runtime.0, "1.2.0", false);
        runtime
            .0
            .download(newer.release.clone(), false, epoch)
            .await
            .unwrap();
        let pending = runtime.0.state.lock().unwrap().journal.pending.clone();
        assert_eq!(
            sha(&runtime.0, &pending.unwrap()),
            sha(&runtime.0, &package(&runtime.0, "1.0.0", false))
        );
        drop(view);
        runtime.0.apply().await.unwrap();
        assert_eq!(runtime.version().as_deref(), Some("1.0.0"));
        // The version left stays rejected for automatic downloads only.
        assert!(runtime.0.skips(&sha(&runtime.0, &bad)));
        assert!(!runtime.0.skips(&sha(&runtime.0, &newer)));
        runtime.0.stop().await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_starting_version_cannot_sign_out_before_it_is_the_installed_one() {
        let (_dir, daemon) = fixture();
        daemon
            .store
            .kv_set(crate::identity::EMAIL_KEY, "a@example.com")
            .unwrap();
        let runtime = installed(&daemon, "1.0.0");
        runtime.0.apply().await.unwrap();
        // A candidate whose startup signs out, and stops if it cannot.
        let candidate = package_requiring(
            &runtime.0,
            "1.1.0",
            false,
            ">=0.30.0",
            r#"send({"type":"host_call","id":997,"method":"identity.sign_out","params":{}})
if "Err" in json.loads(sys.stdin.readline())["outcome"]: sys.exit(5)"#,
        );
        stage(&runtime.0, candidate, true);
        assert!(runtime.0.apply().await.is_err());
        assert_eq!(
            daemon
                .store
                .kv_get(crate::identity::EMAIL_KEY)
                .unwrap()
                .as_deref(),
            Some("a@example.com")
        );
        assert_eq!(version(runtime).await.unwrap(), json!("1.0.0"));
        runtime.0.stop().await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn an_office_page_open_before_the_first_install_gets_it_and_later_updates_wait_for_it() {
        let (_dir, daemon) = fixture();
        let runtime = daemon
            .extensions
            .get::<Managed>(ExtensionId::Office)
            .unwrap();
        let viewer = runtime.viewer(&daemon).unwrap();
        stage(&runtime.0, package(&runtime.0, "1.0.0", false), true);
        runtime.0.apply().await.unwrap();
        assert_eq!(runtime.version().as_deref(), Some("1.0.0"));
        tokio::time::timeout(Duration::from_secs(5), async {
            while daemon
                .store
                .kv_get("office_fixture_viewers")
                .unwrap()
                .as_deref()
                != Some("1")
            {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .expect("the first engine hears the page's viewer");
        stage(&runtime.0, package(&runtime.0, "1.1.0", false), false);
        runtime.0.apply().await.unwrap();
        assert_eq!(runtime.version().as_deref(), Some("1.0.0"));
        drop(viewer);
        runtime.0.apply().await.unwrap();
        assert_eq!(runtime.version().as_deref(), Some("1.1.0"));
        runtime.0.stop().await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_version_an_update_can_no_longer_run_gives_way_to_the_one_chauffeur_brings() {
        let (_dir, daemon) = fixture();
        without_github(&daemon);
        let runtime = left_behind(&daemon, "1.0.0");
        runtime.configure(false).unwrap();
        bundle(&runtime.0, "1.1.0", "");
        runtime.0.bootstrap().await.unwrap();
        assert_eq!(version(runtime).await.unwrap(), json!("1.1.0"));
        let info = runtime.package_info().unwrap();
        assert_eq!(
            (info.phase, info.error),
            (ExtensionPackagePhase::Installed, None)
        );
        assert!(!info.auto_update);
        // The version before it is there still, and could not start either.
        assert!(!info.can_restore);
        runtime.0.stop().await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn the_newest_version_that_runs_takes_the_place_unless_the_user_chose_another() {
        for (downloaded, runs, chosen, expected) in [
            ("1.2.0", true, false, "1.2.0"),
            ("1.0.5", true, false, "1.1.0"),
            ("1.0.5", true, true, "1.0.5"),
            ("1.2.0", false, false, "1.1.0"),
            ("1.2.0", false, true, "1.1.0"),
        ] {
            let (_dir, daemon) = fixture();
            without_github(&daemon);
            let runtime = left_behind(&daemon, "1.0.0");
            let waiting = if runs {
                package(&runtime.0, downloaded, false)
            } else {
                outdated(&runtime.0, downloaded)
            };
            stage(&runtime.0, waiting, chosen);
            bundle(&runtime.0, "1.1.0", "");
            runtime.0.bootstrap().await.unwrap();
            assert_eq!(
                version(runtime).await.unwrap(),
                json!(expected),
                "{downloaded}, runs: {runs}, chosen: {chosen}"
            );
            runtime.0.stop().await;
        }
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_downloaded_version_with_damaged_files_gives_way_to_the_one_chauffeur_brings() {
        for (chosen, engine) in [(false, None), (true, Some("changed"))] {
            let (_dir, daemon) = fixture();
            without_github(&daemon);
            let runtime = left_behind(&daemon, "1.0.0");
            let downloaded = package(&runtime.0, "1.2.0", false);
            let root = downloaded.root(&runtime.0.catalogue, &runtime.0.packages());
            let file = root.unwrap().join("engine");
            match engine {
                Some(changed) => std::fs::write(file, changed).unwrap(),
                None => std::fs::remove_file(file).unwrap(),
            }
            stage(&runtime.0, downloaded, chosen);
            bundle(&runtime.0, "1.1.0", "");
            runtime.0.bootstrap().await.unwrap();
            assert_eq!(version(runtime).await.unwrap(), json!("1.1.0"));
            runtime.0.stop().await;
        }
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_version_signed_with_a_key_this_chauffeur_does_not_know_gives_way_too() {
        let (_dir, daemon) = fixture();
        let runtime = installed(&daemon, "1.2.0");
        runtime.0.apply().await.unwrap();
        runtime.0.stop().await;
        if let Some(installed) = &mut runtime.0.state.lock().unwrap().journal.current {
            let other = SigningKey::from_bytes(&[8; 32]);
            installed.release.signature = other
                .sign(installed.release.json.as_bytes())
                .to_bytes()
                .to_vec();
        }
        bundle(&runtime.0, "1.1.0", "");
        runtime.0.bootstrap().await.unwrap();
        assert_eq!(version(runtime).await.unwrap(), json!("1.1.0"));
        runtime.0.stop().await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_version_that_could_not_take_the_place_says_why_and_is_tried_again_at_the_next_start()
    {
        let (dir, daemon) = fixture();
        publish(dir.path(), &daemon, &[]);
        let runtime = left_behind(&daemon, "1.0.0");
        let tried = dir.path().join("tried");
        let fails_once = format!(
            "import os\nif not os.path.exists({tried:?}): open({tried:?},'w').close(); sys.exit(5)"
        );
        bundle(&runtime.0, "1.1.0", &fails_once);
        let error = runtime.0.bootstrap().await.unwrap_err();
        assert!(error.to_string().contains("startup handshake"), "{error}");
        let why = Some(error.to_string());
        runtime.0.fail(error);
        assert_eq!(runtime.package_info().unwrap().error, why);
        runtime.0.check().await.unwrap();
        let info = runtime.package_info().unwrap();
        assert_eq!(
            (info.phase, info.error),
            (ExtensionPackagePhase::Failed, why)
        );
        runtime.0.bootstrap().await.unwrap();
        assert_eq!(version(runtime).await.unwrap(), json!("1.1.0"));
        assert_eq!(runtime.package_info().unwrap().error, None);
        runtime.0.stop().await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn an_installed_version_that_runs_is_kept_over_the_one_chauffeur_brings() {
        let (_dir, daemon) = fixture();
        let runtime = installed(&daemon, "1.0.0");
        runtime.0.apply().await.unwrap();
        runtime.0.stop().await;
        bundle(&runtime.0, "1.1.0", "");
        runtime.0.bootstrap().await.unwrap();
        assert_eq!(version(runtime).await.unwrap(), json!("1.0.0"));
        runtime.0.stop().await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_view_of_a_version_that_no_longer_runs_cannot_hold_back_its_next_one() {
        let (_dir, daemon) = fixture();
        let runtime = left_behind(&daemon, "1.0.0");
        assert!(matches!(runtime.watch(), Err(Error::Unavailable(_))));
        let _page = runtime.viewer(&daemon).unwrap();
        stage(&runtime.0, package(&runtime.0, "1.1.0", false), false);
        runtime.0.apply().await.unwrap();
        assert_eq!(version(runtime).await.unwrap(), json!("1.1.0"));
        runtime.0.stop().await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_version_that_fails_to_start_is_held_by_no_view_and_its_fix_installs() {
        let mut held_back = Vec::new();
        for holder in [
            "a view opened as it starts",
            "a view opened after",
            "an Office page",
        ] {
            let (_dir, daemon) = fixture();
            let runtime = starting_with(&daemon, |inner| package(inner, "1.0.0", true));
            // A view restored with the app may ask before the failure is known.
            let early = runtime.watch().unwrap();
            let early = (holder == "a view opened as it starts").then_some(early);
            let error = runtime.0.bootstrap().await.unwrap_err();
            runtime.0.fail(error);
            let _held = match holder {
                "a view opened after" => runtime.watch().ok(),
                "an Office page" => runtime.viewer(&daemon),
                _ => early,
            };
            stage(&runtime.0, package(&runtime.0, "1.1.0", false), false);
            runtime.0.apply().await.unwrap();
            if runtime.version().as_deref() != Some("1.1.0") {
                held_back.push(holder);
            }
            runtime.0.stop().await;
        }
        assert!(held_back.is_empty(), "held back by {held_back:?}");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_version_that_no_longer_runs_says_so_while_nothing_newer_is_published() {
        let (dir, daemon) = fixture();
        publish(dir.path(), &daemon, &[]);
        let runtime = left_behind(&daemon, "1.0.0");
        let error = runtime.0.bootstrap().await.unwrap_err();
        runtime.0.fail(error);
        let said = runtime.package_info().unwrap();
        assert_eq!(said.phase, ExtensionPackagePhase::Failed);
        assert!(
            said.error
                .as_ref()
                .unwrap()
                .contains("does not work with Chauffeur")
        );
        runtime.0.check().await.unwrap();
        let info = runtime.package_info().unwrap();
        assert_eq!((info.phase, info.error), (said.phase, said.error));
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_version_that_no_longer_runs_still_says_so_when_github_does_not_answer() {
        let (_dir, daemon) = fixture();
        without_github(&daemon);
        let runtime = left_behind(&daemon, "1.0.0");
        let error = runtime.0.bootstrap().await.unwrap_err();
        let why = error.to_string();
        assert!(why.contains("does not work with Chauffeur"), "{why}");
        runtime.0.fail(error);
        let epoch = runtime.0.state.lock().unwrap().journal.epoch;
        // The check the daemon makes by itself, then Reinstall.
        for asked in [ExtensionCommand::Check, ExtensionCommand::Install] {
            let failed = runtime.0.command(asked, epoch).await.unwrap_err();
            let said = format!("{why}. {failed}");
            runtime.0.fail(failed);
            assert_eq!(runtime.package_info().unwrap().error, Some(said));
        }
        // A version that cannot run is not staged: nothing would come of it.
        assert!(runtime.0.state.lock().unwrap().journal.pending.is_none());
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn an_extension_removed_before_the_update_is_installed_from_what_chauffeur_brings() {
        let (_dir, daemon) = fixture();
        without_github(&daemon);
        let runtime = left_behind(&daemon, "1.0.0");
        runtime.manage(ExtensionCommand::Remove).unwrap();
        bundle(&runtime.0, "1.1.0", "");
        let epoch = runtime.0.state.lock().unwrap().journal.epoch;
        runtime
            .0
            .command(ExtensionCommand::Install, epoch)
            .await
            .unwrap();
        assert_eq!(version(runtime).await.unwrap(), json!("1.1.0"));
        runtime.0.stop().await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn installing_an_extension_with_no_version_that_runs_here_says_so() {
        let (dir, daemon) = fixture();
        let runtime = daemon
            .extensions
            .get::<Managed>(ExtensionId::Office)
            .unwrap();
        publish(
            dir.path(),
            &daemon,
            &[outdated(&runtime.0, "1.0.0").release],
        );
        let epoch = runtime.0.state.lock().unwrap().journal.epoch;
        let error = runtime
            .0
            .command(ExtensionCommand::Install, epoch)
            .await
            .unwrap_err();
        assert!(
            error
                .to_string()
                .starts_with("Office 1.0.0 does not work with Chauffeur"),
            "{error}"
        );
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_version_just_installed_is_no_longer_offered_and_a_newer_one_still_is() {
        let (_dir, daemon) = fixture();
        let runtime = daemon
            .extensions
            .get::<Managed>(ExtensionId::Office)
            .unwrap();
        let newer = package(&runtime.0, "1.1.0", false);
        runtime.0.state.lock().unwrap().available = Some(newer.release.clone());
        let offered = || runtime.package_info().unwrap().available;
        stage(&runtime.0, package(&runtime.0, "1.0.0", false), true);
        runtime.0.apply().await.unwrap();
        assert_eq!(offered().as_deref(), Some("1.1.0"));
        stage(&runtime.0, newer, false);
        runtime.0.apply().await.unwrap();
        assert_eq!(offered(), None);
        runtime.0.stop().await;
    }
}
