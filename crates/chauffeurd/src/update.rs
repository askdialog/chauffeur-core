//! Updates of a packaged Chauffeur.app (scripts/package.sh) from the GitHub releases of the
//! build's `CHAUFFEUR_RELEASE_REPO`, a repository with separate Core and Dialog releases, read through the user's own `gh` login. The daemon looks at
//! start, every 10 minutes, and when asked (`update.check`: the app's window regains the focus,
//! `chauffeur update`); `update.install` downloads the disk image, checks it against the SHA-256
//! published beside it, and puts its app in place of the one this daemon runs from, whatever the
//! agents do meanwhile. The app then quits and reopens, and the new app replaces this daemon: the
//! app asks before that if agents work.
//!
//! The checksum tells a broken download; who made an update is told by its signature. An app signed
//! by a team is replaced only by one Apple's chain ties to that same team, and that is the version
//! announced: an older one of theirs is not taken for new.
//!
//! A daemon run from anything but an app bundle (a build from source, scripts/install.sh) never
//! looks, nor does a build without a release repository. No `gh` or no network leaves a line in the
//! log, and in the status why the last look failed: whoever asked is told.

use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use anyhow::{Context, bail, ensure};
use chauffeur_protocol::client::Forge;
use chauffeur_protocol::model::{UpdatePhase, UpdateStatus};
use sha2::{Digest, Sha256};

use crate::{Daemon, Error, Result};

/// Where this build's disk images and Linux bundles are published (`owner/repo` on GitHub):
/// `CHAUFFEUR_RELEASE_REPO` in the daemon's environment, else as it was when the daemon was built.
/// Neither, the build looks for no update and a GCP worker needs `[workers] bundle`.
pub fn release_repo() -> Option<String> {
    std::env::var("CHAUFFEUR_RELEASE_REPO")
        .ok()
        .or_else(|| option_env!("CHAUFFEUR_RELEASE_REPO").map(str::to_string))
        .map(|repo| repo.trim().to_string())
        .filter(|repo| !repo.is_empty())
}
/// The environment `gh` runs in: the login shell's.
type Env = std::collections::BTreeMap<String, String>;
/// A release shows within this time; one `gh release view` each time is far within GitHub's
/// limits.
const CHECK_EVERY: Duration = Duration::from_secs(10 * 60);

/// Overrides the app bundle the daemon runs from, so that tests and the e2e scripts exercise
/// updates with a development daemon and a throwaway folder in place of /Applications.
const BUNDLE_OVERRIDE: &str = "CHAUFFEUR_APP_BUNDLE";

pub struct Updates {
    /// The app bundle this daemon belongs to, replaced by an update; `None` never updates.
    bundle: Option<PathBuf>,
    /// The version that took its place, until the app restarts on it.
    installed: Mutex<Option<String>>,
    status: Mutex<UpdateStatus>,
}

impl Updates {
    pub fn new() -> Updates {
        let bundle = match std::env::var_os(BUNDLE_OVERRIDE).filter(|path| !path.is_empty()) {
            Some(path) => Some(PathBuf::from(path)),
            None => std::env::current_exe()
                .ok()
                .and_then(|exe| exe.canonicalize().ok())
                .and_then(|exe| bundle_of(&exe)),
        };
        Updates {
            bundle,
            installed: Mutex::new(None),
            status: Mutex::new(UpdateStatus {
                current: env!("CARGO_PKG_VERSION").to_string(),
                releases_url: release_repo()
                    .map(|repo| format!("https://github.com/{repo}/releases")),
                ..Default::default()
            }),
        }
    }

    pub fn status(&self) -> UpdateStatus {
        self.status.lock().unwrap().clone()
    }

    fn set(&self, change: impl FnOnce(&mut UpdateStatus)) {
        change(&mut self.status.lock().unwrap());
    }

    /// `update.check`: looks now.
    pub async fn check_now(&self, daemon: &Daemon) -> UpdateStatus {
        self.check(daemon).await;
        self.status()
    }

    /// Asks GitHub for the latest release; keeps the last answer when it cannot.
    pub async fn check(&self, daemon: &Daemon) {
        let (Some(_), Some(repo)) = (&self.bundle, release_repo()) else {
            return;
        };
        let latest = latest_release(&daemon.shell_env.vars(), &repo).await;
        self.looked(latest);
    }

    /// Takes in what a look gave; without an answer, the one before stands and the status says why.
    fn looked(&self, latest: anyhow::Result<Option<String>>) {
        let latest = match latest {
            Ok(latest) => latest,
            Err(error) => {
                let error = format!("{error:#}");
                tracing::warn!(%error, "could not look for a newer chauffeur");
                self.set(|status| status.check_error = Some(error));
                return;
            }
        };
        self.set(|status| {
            status.check_error = None;
            // The version on its way is the one shown until it is there, or could not be.
            if matches!(
                status.phase,
                UpdatePhase::Downloading | UpdatePhase::Installing
            ) {
                return;
            }
            // So is the one installed until the app restarts on it, or until a newer one is there
            // to install over it.
            let installed = self.installed.lock().unwrap().clone();
            let here = installed.as_deref().unwrap_or(&status.current);
            let newer = latest.filter(|version| newer_than(version, here));
            match (&newer, installed) {
                (None, Some(installed)) => {
                    status.phase = UpdatePhase::Installed;
                    status.available = Some(installed);
                    return;
                }
                (Some(_), Some(_)) if status.phase == UpdatePhase::Installed => {
                    status.phase = UpdatePhase::Idle;
                }
                _ => {}
            }
            if newer != status.available {
                tracing::info!(available = ?newer, "chauffeur update");
            }
            status.available = newer;
        });
    }

    /// Starts installing the newer version in the background.
    pub fn install(&self, daemon: &Arc<Daemon>) -> Result<UpdateStatus> {
        let Some(bundle) = self.bundle.clone() else {
            return Err(Error::Conflict(
                "This Chauffeur was built from source: update it with git pull and scripts/install.sh."
                    .into(),
            ));
        };
        let version = {
            let mut status = self.status.lock().unwrap();
            if matches!(
                status.phase,
                UpdatePhase::Downloading | UpdatePhase::Installing
            ) {
                return Err(Error::Conflict(
                    "Chauffeur is being updated already.".into(),
                ));
            }
            let Some(version) = status.available.clone() else {
                return Err(match &status.check_error {
                    Some(error) => {
                        Error::Unavailable(format!("Could not check for updates: {error}"))
                    }
                    None => Error::Conflict("No newer Chauffeur is published.".into()),
                });
            };
            status.phase = UpdatePhase::Downloading;
            status.error = None;
            version
        };
        let Some(repo) = release_repo() else {
            return Err(Error::Conflict(
                "This Chauffeur was built without a release repository: it has no updates.".into(),
            ));
        };
        let env = daemon.shell_env.vars();
        let dir = daemon.paths.home.join("updates");
        let daemon = daemon.clone();
        tokio::task::spawn_blocking(move || {
            let updates = &daemon.updates;
            let installed = team_of(&bundle).and_then(|team| {
                let dmg = download(&env, &repo, &version, &dir)?;
                updates.set(|status| status.phase = UpdatePhase::Installing);
                let by = team.as_deref().map(|team| (team, version.as_str()));
                install_image(&dmg, &dir.join("mnt"), &bundle, by)
            });
            let _ = std::fs::remove_dir_all(&dir);
            match installed {
                Ok(()) => {
                    tracing::info!(%version, bundle = %bundle.display(), "chauffeur updated");
                    *updates.installed.lock().unwrap() = Some(version.clone());
                    updates.set(|status| {
                        status.phase = UpdatePhase::Installed;
                        // Another may have been published during the download.
                        status.available = Some(version);
                    });
                }
                Err(error) => {
                    let error = format!("{error:#}");
                    tracing::warn!(%error, %version, "could not update chauffeur");
                    updates.set(|status| {
                        status.phase = UpdatePhase::Failed;
                        status.error = Some(error);
                    });
                }
            }
        });
        Ok(self.status())
    }
}

impl Default for Updates {
    fn default() -> Self {
        Updates::new()
    }
}

/// Looks for a newer version at start, then every 10 minutes. The app the last update replaced goes
/// then, once the app that ran from it quit.
pub fn spawn(daemon: Arc<Daemon>) {
    let Some(bundle) = daemon.updates.bundle.clone() else {
        return;
    };
    if release_repo().is_none() {
        return;
    }
    tokio::spawn(async move {
        loop {
            let bundle = bundle.clone();
            tokio::task::spawn_blocking(move || remove_replaced(&bundle));
            daemon.updates.check(&daemon).await;
            tokio::time::sleep(CHECK_EVERY).await;
        }
    });
}

/// `X.app` for `X.app/Contents/MacOS/chauffeurd`, when the bundle carries the app beside it.
fn bundle_of(exe: &Path) -> Option<PathBuf> {
    let macos = exe.parent()?;
    let bundle = macos.parent()?.parent()?;
    (macos.ends_with("Contents/MacOS")
        && bundle.extension().is_some_and(|ext| ext == "app")
        && macos.join("chauffeur-app").is_file())
    .then(|| bundle.to_path_buf())
}

/// A build cannot switch edition through its runtime environment.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Channel {
    Core,
    Dialog,
}

impl Channel {
    fn current() -> Self {
        match option_env!("CHAUFFEUR_RELEASE_CHANNEL") {
            Some("dialog") => Self::Dialog,
            _ => Self::Core,
        }
    }
    fn prefix(self) -> &'static str {
        match self {
            Self::Core => "core-v",
            Self::Dialog => "v",
        }
    }
    fn dmg(self, version: &str) -> String {
        match self {
            Self::Core => format!("Chauffeur-Core-{version}.dmg"),
            Self::Dialog => format!("Chauffeur-{version}.dmg"),
        }
    }
    fn worker_bundle(self, version: &str) -> String {
        match self {
            Self::Core => format!("chauffeur-core-{version}-linux-x64.tar.gz"),
            Self::Dialog => format!("chauffeur-{version}-linux-x64.tar.gz"),
        }
    }
}

pub(crate) fn release_tag(version: &str) -> String {
    format!("{}{version}", Channel::current().prefix())
}

pub(crate) fn worker_bundle_name(version: &str) -> String {
    Channel::current().worker_bundle(version)
}

fn dmg_name(version: &str) -> String {
    Channel::current().dmg(version)
}

fn gh(env: &Env) -> Command {
    let mut command = Command::new("gh");
    command.env_clear().envs(env).stdin(Stdio::null());
    command
}

/// Runs a command; its error is the last line it printed.
fn run(command: &mut Command, what: &str) -> anyhow::Result<Vec<u8>> {
    let output = command
        .output()
        .with_context(|| format!("could not run {what}"))?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        bail!(
            "{what} failed: {}",
            stderr.trim().lines().last().unwrap_or("no output")
        );
    }
    Ok(output.stdout)
}

/// The latest release's version when it carries the disk image and its checksum (a release whose
/// files are still uploading has none yet); `None` otherwise. Its error is for the user.
async fn latest_release(env: &Env, repo: &str) -> anyhow::Result<Option<String>> {
    use crate::github::{CLI_LIMIT, output_within};
    let read = async |args: &[&str]| {
        let mut gh = tokio::process::Command::from(gh(env));
        let output = output_within(gh.args(args), CLI_LIMIT).await;
        crate::prs::cli_answer(Forge::Github, output).map_err(anyhow::Error::msg)
    };
    if Channel::current() == Channel::Core {
        let path = format!("repos/{repo}/releases?per_page=100");
        return core_release_version(&read(&["api", "--paginate", "--slurp", &path]).await?);
    }
    let args = [
        "release",
        "view",
        "--repo",
        repo,
        "--json",
        "tagName,assets",
    ];
    Ok(published_version(&read(&args).await?))
}

fn core_release_version(json: &[u8]) -> anyhow::Result<Option<String>> {
    let pages: Vec<Vec<serde_json::Value>> = serde_json::from_slice(json)?;
    Ok(pages
        .into_iter()
        .flatten()
        .filter(|release| release["draft"] == false && release["prerelease"] == false)
        .filter_map(|release| {
            published_version_for(&serde_json::to_vec(&release).ok()?, Channel::Core)
        })
        .max_by_key(|version| parse_version(version)))
}

fn published_version(json: &[u8]) -> Option<String> {
    published_version_for(json, Channel::current())
}

fn published_version_for(json: &[u8], channel: Channel) -> Option<String> {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Release {
        #[serde(alias = "tag_name")]
        tag_name: String,
        #[serde(default)]
        assets: Vec<Asset>,
    }
    #[derive(serde::Deserialize)]
    struct Asset {
        name: String,
    }
    let release: Release = serde_json::from_slice(json).ok()?;
    let version = release.tag_name.strip_prefix(channel.prefix())?;
    parse_version(version)?;
    let dmg = channel.dmg(version);
    let has = |name: &str| release.assets.iter().any(|asset| asset.name == name);
    (has(&dmg) && has(&format!("{dmg}.sha256"))).then(|| version.to_string())
}

/// `X.Y.Z`, nothing else: a pre-release or a build suffix is never offered.
fn parse_version(version: &str) -> Option<(u64, u64, u64)> {
    let mut parts = version.split('.').map(|part| part.parse::<u64>().ok());
    let parsed = (parts.next()??, parts.next()??, parts.next()??);
    parts.next().is_none().then_some(parsed)
}

fn newer_than(version: &str, current: &str) -> bool {
    match (parse_version(version), parse_version(current)) {
        (Some(version), Some(current)) => version > current,
        _ => false,
    }
}

/// Downloads the disk image and its checksum into `dir` and checks one against the other.
fn download(env: &Env, repo: &str, version: &str, dir: &Path) -> anyhow::Result<PathBuf> {
    let _ = std::fs::remove_dir_all(dir);
    std::fs::create_dir_all(dir).with_context(|| format!("creating {}", dir.display()))?;
    let dmg = dmg_name(version);
    let checksum = format!("{dmg}.sha256");
    run(
        gh(env)
            .args(["release", "download", &release_tag(version), "--repo"])
            .args([repo, "--pattern", &dmg, "--pattern", &checksum])
            .arg("--dir")
            .arg(dir)
            .arg("--clobber"),
        "gh release download",
    )?;
    let path = dir.join(&dmg);
    let published = std::fs::read_to_string(dir.join(&checksum))
        .with_context(|| format!("reading {checksum}"))?;
    let published = published.split_whitespace().next().unwrap_or_default();
    let actual = sha256_of(&path)?;
    ensure!(
        published.eq_ignore_ascii_case(&actual),
        "{dmg} does not match its published SHA-256; download it from the release page instead"
    );
    Ok(path)
}

pub(crate) fn sha256_of(path: &Path) -> anyhow::Result<String> {
    let mut file =
        std::fs::File::open(path).with_context(|| format!("opening {}", path.display()))?;
    let mut hasher = Sha256::new();
    let mut buffer = vec![0; 1 << 16];
    loop {
        let read = file.read(&mut buffer)?;
        if read == 0 {
            break;
        }
        hasher.update(&buffer[..read]);
    }
    Ok(hasher
        .finalize()
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect())
}

/// Detaches the disk image however the installation ends.
struct Mounted<'a>(&'a Path);

impl Drop for Mounted<'_> {
    fn drop(&mut self) {
        let detached = Command::new("/usr/bin/hdiutil")
            .args(["detach", "-quiet", "-force"])
            .arg(self.0)
            .status();
        if !detached.is_ok_and(|status| status.success()) {
            tracing::warn!(mount = %self.0.display(), "could not detach the update's disk image");
        }
    }
}

/// The team an app is signed by. None for one nobody signed or signed ad hoc, as a build from
/// source is: an update of it has nobody to be compared with.
fn team_of(app: &Path) -> anyhow::Result<Option<String>> {
    if !app.join("Contents/_CodeSignature").exists() {
        return Ok(None);
    }
    let shown = Command::new("/usr/bin/codesign")
        .args(["--display", "--verbose=2"])
        .arg(app)
        .output()
        .context("could not run codesign")?;
    let said = String::from_utf8_lossy(&shown.stderr);
    team_in(&said).with_context(|| {
        tracing::warn!(app = %app.display(), %said, "could not read an app's signature");
        "could not read who signed this Chauffeur, so it was not updated: install it again from where you got it"
    })
}

/// The team in what `codesign --display` says of an app: `Some(None)` when it is signed without
/// one, none when it does not say.
fn team_in(said: &str) -> Option<Option<String>> {
    let team = said
        .lines()
        .find_map(|line| line.strip_prefix("TeamIdentifier="))?;
    if team == "not set" {
        return Some(None);
    }
    let named = !team.is_empty() && team.bytes().all(|b| b.is_ascii_alphanumeric());
    named.then(|| Some(team.to_string()))
}

/// Refuses an app that is not whole, or that Apple's chain does not tie to `team`.
fn ensure_signed_by(team: &str, app: &Path) -> anyhow::Result<()> {
    if let Err(error) = ensure_whole(app, &requirement_of(team)) {
        tracing::warn!(error = %format!("{error:#}"), team, "refused an update for its signature");
        bail!(
            "the new version is not signed by the maker of this Chauffeur, so it was not installed: ask them before you install it by hand"
        );
    }
    Ok(())
}

/// Refuses an app that says another version than the one announced: signed by the same team, an old
/// Chauffeur would bring back what was fixed since.
fn ensure_version(version: &str, app: &Path) -> anyhow::Result<()> {
    let said = run(
        Command::new("/usr/libexec/PlistBuddy")
            .args(["-c", "Print :CFBundleShortVersionString"])
            .arg(app.join("Contents/Info.plist")),
        "reading the new app's version",
    )?;
    let said = String::from_utf8_lossy(&said);
    ensure!(
        said.trim() == version,
        "the new version's disk image holds Chauffeur {} instead of {version}, so it was not installed",
        said.trim()
    );
    Ok(())
}

/// Apple's chain, whoever it ends with, and a certificate of that team at its end: how a team's
/// programs are told from every other.
fn requirement_of(team: &str) -> String {
    format!("anchor apple generic and certificate leaf[subject.OU] = \"{team}\"")
}

/// Every file of an app is as it was signed, the programs in it included, and its signature meets
/// `requirement`.
fn ensure_whole(app: &Path, requirement: &str) -> anyhow::Result<()> {
    run(
        Command::new("/usr/bin/codesign")
            .args(["--verify", "--deep", "--strict", "-R"])
            .arg(format!("={requirement}"))
            .arg(app),
        "codesign --verify",
    )?;
    Ok(())
}

/// Held while an app takes the place of another, which is put back if that fails, and while a replaced
/// one is removed.
static REPLACING: Mutex<()> = Mutex::new(());

/// Whether `name` is an app that an update of `app` replaced, hidden beside it: `.Chauffeur.app.old`,
/// then when it was replaced.
fn is_replaced(name: &str, app: &str) -> bool {
    match name.strip_prefix(&format!(".{app}.old")) {
        Some("") => true,
        Some(after) => after
            .strip_prefix('-')
            .is_some_and(|when| when.parse::<u64>().is_ok()),
        None => false,
    }
}

/// Removes the apps that updates replaced, but one that something still runs from. macOS finds what a
/// running app may read (the Desktop, the Documents) by the file it runs from: once that is gone, it
/// refuses those folders to the app, to its daemon and to every agent, until Chauffeur is restarted.
fn remove_replaced(bundle: &Path) {
    let _replacing = REPLACING.lock().unwrap();
    let (Some(parent), Some(app)) = (bundle.parent(), bundle.file_name()) else {
        return;
    };
    let app = app.to_string_lossy();
    let beside = std::fs::read_dir(parent).into_iter().flatten().flatten();
    for old in beside.filter(|entry| is_replaced(&entry.file_name().to_string_lossy(), &app)) {
        let old = old.path();
        let removed = match crate::workspace_processes::runs_from(&old) {
            Ok(false) => std::fs::remove_dir_all(&old).map_err(anyhow::Error::from),
            Ok(true) => continue,
            Err(error) => Err(error.into()),
        };
        if let Err(error) = removed {
            tracing::warn!(%error, path = %old.display(), "could not remove a replaced app");
        }
    }
}

/// Mounts the disk image at `mount` and puts its Chauffeur.app in place of `bundle`: when a team
/// signed the one it replaces, `by` names that team and the version it must be. The new app is
/// copied beside the old one first, so that a failure leaves the old one as it was.
fn install_image(
    dmg: &Path,
    mount: &Path,
    bundle: &Path,
    by: Option<(&str, &str)>,
) -> anyhow::Result<()> {
    std::fs::create_dir_all(mount)?;
    run(
        Command::new("/usr/bin/hdiutil")
            .args([
                "attach",
                "-nobrowse",
                "-readonly",
                "-noautoopen",
                "-mountpoint",
            ])
            .arg(mount)
            .arg(dmg),
        "hdiutil attach",
    )?;
    let _mounted = Mounted(mount);
    let source = mount.join("Chauffeur.app");
    ensure!(
        source.join("Contents/MacOS/chauffeurd").is_file(),
        "the disk image holds no Chauffeur.app"
    );
    let parent = bundle
        .parent()
        .context("the app bundle has no parent folder")?;
    let name = bundle
        .file_name()
        .context("the app bundle has no name")?
        .to_string_lossy();
    let staged = parent.join(format!(".{name}.update"));
    let now = chrono::Utc::now().timestamp_millis();
    let old = parent.join(format!(".{name}.old-{now}"));
    let _ = std::fs::remove_dir_all(&staged);
    run(
        Command::new("/usr/bin/ditto").arg(&source).arg(&staged),
        &format!("copying the new app into {}", parent.display()),
    )?;
    // The copy is what gets installed: it is what must be signed.
    match by {
        Some((team, version)) => {
            let checked =
                ensure_signed_by(team, &staged).and_then(|()| ensure_version(version, &staged));
            if let Err(error) = checked {
                let _ = std::fs::remove_dir_all(&staged);
                return Err(error);
            }
        }
        None => tracing::info!(
            "this Chauffeur is signed by no team: its update is checked against its checksum only"
        ),
    }
    // Files gh downloads carry no quarantine, but one copied out of an image may: macOS would
    // block the daemon, the CLI and the sidecar when started from a terminal.
    let _ = Command::new("/usr/bin/xattr")
        .args(["-dr", "com.apple.quarantine"])
        .arg(&staged)
        .status();
    let replacing = REPLACING.lock().unwrap();
    let had_old = bundle.exists();
    if had_old {
        std::fs::rename(bundle, &old)
            .with_context(|| format!("moving {} aside", bundle.display()))?;
    }
    if let Err(error) = std::fs::rename(&staged, bundle) {
        if had_old {
            let _ = std::fs::rename(&old, bundle);
        }
        let _ = std::fs::remove_dir_all(&staged);
        return Err(error).with_context(|| format!("putting the new app at {}", bundle.display()));
    }
    drop(replacing);
    remove_replaced(bundle);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn release(tag: &str, assets: &[&str]) -> Vec<u8> {
        let assets: Vec<_> = assets
            .iter()
            .map(|name| serde_json::json!({ "name": name, "size": 1 }))
            .collect();
        serde_json::to_vec(&serde_json::json!({ "tagName": tag, "assets": assets })).unwrap()
    }

    #[test]
    fn source_builds_default_to_core_downloads() {
        if option_env!("CHAUFFEUR_RELEASE_CHANNEL").is_none() {
            assert_eq!(release_tag("0.37.0"), "core-v0.37.0");
            assert_eq!(dmg_name("0.37.0"), "Chauffeur-Core-0.37.0.dmg");
            assert_eq!(
                worker_bundle_name("0.37.0"),
                "chauffeur-core-0.37.0-linux-x64.tar.gz"
            );
        }
    }

    #[test]
    fn core_updates_ignore_dialog_extensions_drafts_and_incomplete_downloads() {
        let release = |tag: &str, name: &str, draft: bool| {
            serde_json::json!({
                "tag_name": tag, "draft": draft, "prerelease": false,
                "assets": [{"name": name}, {"name": format!("{name}.sha256")}]
            })
        };
        let pages = serde_json::json!([
            [
                release("v0.99.0", "Chauffeur-0.99.0.dmg", false),
                release("office-v0.99.0", "Chauffeur-Core-0.99.0.dmg", false),
                release("core-v0.99.0", "Chauffeur-Core-0.99.0.dmg", true),
                release("core-v0.98.0", "Chauffeur-0.98.0.dmg", false)
            ],
            [release("core-v0.37.0", "Chauffeur-Core-0.37.0.dmg", false)]
        ]);
        assert_eq!(
            core_release_version(&serde_json::to_vec(&pages).unwrap())
                .unwrap()
                .as_deref(),
            Some("0.37.0")
        );
        let core = serde_json::to_vec(&release("core-v0.37.0", "Chauffeur-Core-0.37.0.dmg", false))
            .unwrap();
        assert_eq!(published_version_for(&core, Channel::Dialog), None);
        assert_eq!(
            Channel::Core.worker_bundle("0.37.0"),
            "chauffeur-core-0.37.0-linux-x64.tar.gz"
        );
        assert_eq!(
            Channel::Dialog.worker_bundle("0.37.0"),
            "chauffeur-0.37.0-linux-x64.tar.gz"
        );
    }

    #[test]
    fn a_release_is_offered_only_with_its_disk_image_and_checksum() {
        for channel in [Channel::Core, Channel::Dialog] {
            let name = channel.dmg("0.10.0");
            let checksum = format!("{name}.sha256");
            let both = [name.as_str(), checksum.as_str()];
            let tag = format!("{}0.10.0", channel.prefix());
            assert_eq!(
                published_version_for(&release(&tag, &both), channel).as_deref(),
                Some("0.10.0")
            );
            assert_eq!(
                published_version_for(&release(&tag, &[&name]), channel),
                None
            );
            assert_eq!(
                published_version_for(&release(&format!("{tag}-rc.1"), &both), channel),
                None
            );
            assert_eq!(
                published_version_for(&release("0.10.0", &both), channel),
                None
            );
            assert_eq!(published_version_for(b"not json", channel), None);
        }
    }

    #[test]
    fn versions_compare_by_number_not_as_text() {
        assert!(newer_than("0.10.0", "0.9.0"));
        assert!(newer_than("1.0.0", "0.99.99"));
        assert!(!newer_than("0.9.0", "0.9.0"));
        assert!(!newer_than("0.8.9", "0.9.0"));
        assert!(!newer_than("0.10", "0.9.0"));
    }

    #[test]
    fn only_a_daemon_inside_an_app_bundle_updates() {
        let root = tempfile::tempdir().unwrap();
        let macos = root.path().join("Chauffeur.app/Contents/MacOS");
        std::fs::create_dir_all(&macos).unwrap();
        std::fs::write(macos.join("chauffeurd"), "").unwrap();
        assert_eq!(
            bundle_of(&macos.join("chauffeurd")),
            None,
            "no app beside it"
        );
        std::fs::write(macos.join("chauffeur-app"), "").unwrap();
        assert_eq!(
            bundle_of(&macos.join("chauffeurd")),
            Some(root.path().join("Chauffeur.app"))
        );
        let target = root.path().join("target/debug");
        std::fs::create_dir_all(&target).unwrap();
        std::fs::write(target.join("chauffeur-app"), "").unwrap();
        assert_eq!(bundle_of(&target.join("chauffeurd")), None);
    }

    /// A `gh` that "downloads" the files of `assets` into the folder it is given.
    fn fake_gh(root: &Path, assets: &Path) -> Env {
        gh_that_runs(
            root,
            &format!(
                "while [ $# -gt 0 ]; do [ \"$1\" = --dir ] && dir=$2; shift; done\n\
                 cp {}/* \"$dir\"/",
                assets.display()
            ),
        )
    }

    fn gh_that_runs(root: &Path, script: &str) -> Env {
        let bin = root.join("bin");
        std::fs::create_dir_all(&bin).unwrap();
        let script = format!("#!/bin/sh\n{script}\n");
        let gh = bin.join("gh");
        std::fs::write(&gh, script).unwrap();
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&gh, std::fs::Permissions::from_mode(0o755)).unwrap();
        Env::from([(
            "PATH".to_string(),
            format!("{}:/usr/bin:/bin", bin.display()),
        )])
    }

    #[tokio::test]
    async fn a_look_that_fails_says_why_until_github_answers_and_the_version_found_before_stands() {
        let updates = Updates {
            bundle: None,
            installed: Mutex::new(None),
            status: Mutex::new(UpdateStatus {
                current: "0.9.0".into(),
                ..Default::default()
            }),
        };
        let root = tempfile::tempdir().unwrap();
        let cut = gh_that_runs(
            root.path(),
            "echo 'error connecting to api.github.com' >&2\n\
             echo 'check your internet connection or https://githubstatus.com' >&2\nexit 1",
        );
        updates.looked(latest_release(&cut, "acme/chauffeur").await);
        let status = updates.status();
        assert_eq!(
            status.check_error.as_deref(),
            Some(
                "error connecting to api.github.com: \
                 check your internet connection or https://githubstatus.com"
            )
        );
        assert_eq!(status.available, None, "unknown, not up to date");

        updates.looked(Ok(Some("0.10.0".into())));
        assert_eq!(updates.status().check_error, None);
        updates.looked(latest_release(&cut, "acme/chauffeur").await);
        assert_eq!(updates.status().available.as_deref(), Some("0.10.0"));
        updates.looked(Ok(Some("0.9.0".into())));
        let status = updates.status();
        assert_eq!((status.available, status.check_error), (None, None));
    }

    #[test]
    fn a_version_installed_waits_for_the_restart_unless_a_newer_one_comes() {
        let updates = Updates {
            bundle: None,
            installed: Mutex::new(Some("0.10.0".into())),
            status: Mutex::new(UpdateStatus {
                current: "0.9.0".into(),
                available: Some("0.10.0".into()),
                phase: UpdatePhase::Installed,
                ..Default::default()
            }),
        };
        let after = |latest: Option<&str>| {
            updates.looked(Ok(latest.map(str::to_string)));
            let status = updates.status();
            (status.phase, status.available.unwrap())
        };
        // The same, one taken back, and none at all: the installed one still waits.
        for latest in [Some("0.10.0"), Some("0.9.1"), None] {
            assert_eq!(after(latest), (UpdatePhase::Installed, "0.10.0".into()));
        }
        assert_eq!(after(Some("0.11.0")), (UpdatePhase::Idle, "0.11.0".into()));
        // Taken back while it comes, it still ends as it ends; then the one on the disk waits again.
        for (phase, then) in [
            (UpdatePhase::Downloading, UpdatePhase::Downloading),
            (UpdatePhase::Installing, UpdatePhase::Installing),
            (UpdatePhase::Failed, UpdatePhase::Installed),
        ] {
            updates.set(|status| {
                status.phase = phase;
                status.available = Some("0.11.0".into());
            });
            let shown = match then {
                UpdatePhase::Installed => "0.10.0",
                _ => "0.11.0",
            };
            assert_eq!(after(Some("0.10.0")), (then, shown.into()));
        }
        updates.set(|status| status.phase = UpdatePhase::Failed);
        assert_eq!(
            after(Some("0.11.0")),
            (UpdatePhase::Failed, "0.11.0".into()),
            "one that failed says so for as long as it is offered"
        );
    }

    #[test]
    fn a_disk_image_that_does_not_match_its_checksum_is_refused() {
        let root = tempfile::tempdir().unwrap();
        let name = dmg_name("0.10.0");
        let assets = root.path().join("assets");
        std::fs::create_dir_all(&assets).unwrap();
        std::fs::write(assets.join(&name), "tampered").unwrap();
        std::fs::write(
            assets.join(format!("{name}.sha256")),
            format!("{}  {name}\n", "0".repeat(64)),
        )
        .unwrap();
        let env = fake_gh(root.path(), &assets);
        let error = download(
            &env,
            "acme/chauffeur",
            "0.10.0",
            &root.path().join("updates"),
        )
        .unwrap_err();
        assert!(format!("{error:#}").contains("does not match its published SHA-256"));

        let good = sha256_of(&assets.join(&name)).unwrap();
        std::fs::write(
            assets.join(format!("{name}.sha256")),
            format!("{good}  {name}\n"),
        )
        .unwrap();
        let dmg = download(
            &env,
            "acme/chauffeur",
            "0.10.0",
            &root.path().join("updates"),
        )
        .unwrap();
        assert_eq!(std::fs::read_to_string(dmg).unwrap(), "tampered");
    }

    #[test]
    fn only_what_an_update_put_aside_is_a_replaced_app() {
        for replaced in [".Chauffeur.app.old", ".Chauffeur.app.old-1767223333000"] {
            assert!(is_replaced(replaced, "Chauffeur.app"), "{replaced}");
        }
        for kept in [
            "Chauffeur.app",
            ".Chauffeur.app.update",
            ".Chauffeur.app.old-",
            ".Chauffeur.app.old-backup",
            ".Chauffeur.app.older",
            ".Chauffeur Staging.app.old",
        ] {
            assert!(!is_replaced(kept, "Chauffeur.app"), "{kept}");
        }
    }

    const RUNS_ON: &str = "CHAUFFEUR_TEST_RUNS_ON";

    #[test]
    fn a_copy_runs_until_it_is_stopped() {
        if std::env::var_os(RUNS_ON).is_some() {
            std::thread::sleep(Duration::from_secs(60));
        }
    }

    /// Makes `dmg` of what `stage` holds. A busy macOS refuses one now and then.
    #[cfg(target_os = "macos")]
    fn image_of(stage: &Path, dmg: &Path) {
        let create = || {
            let mut hdiutil = Command::new("/usr/bin/hdiutil");
            hdiutil.args(["create", "-ov", "-format", "UDZO", "-srcfolder"]);
            run(hdiutil.arg(stage).arg(dmg), "hdiutil create")
        };
        let made = (0..4).any(|again| {
            std::thread::sleep(Duration::from_secs(again));
            create().is_ok()
        });
        if !made {
            create().unwrap();
        }
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn the_app_of_the_disk_image_replaces_the_installed_one() {
        let root = tempfile::tempdir().unwrap();
        let root = root.path().canonicalize().unwrap();
        let stage = root.join("stage");
        let macos = stage.join("Chauffeur.app/Contents/MacOS");
        std::fs::create_dir_all(&macos).unwrap();
        std::fs::write(macos.join("chauffeurd"), "new daemon").unwrap();
        std::os::unix::fs::symlink("/Applications", stage.join("Applications")).unwrap();
        let dmg = root.join("Chauffeur-0.10.0.dmg");
        image_of(&stage, &dmg);

        let applications = root.join("Applications");
        let installed = applications.join("Chauffeur.app/Contents/MacOS");
        std::fs::create_dir_all(&installed).unwrap();
        std::fs::write(installed.join("chauffeurd"), "old daemon").unwrap();
        std::fs::write(installed.join("leftover"), "").unwrap();
        // The app runs: a copy of this very program, macOS running no copy of its own.
        std::fs::copy(std::env::current_exe().unwrap(), installed.join("app")).unwrap();
        let mut running = Command::new(installed.join("app"))
            .args(["--exact", "update::tests::a_copy_runs_until_it_is_stopped"])
            .env(RUNS_ON, "1")
            .spawn()
            .unwrap();
        let mount = root.join("mnt");
        let app = applications.join("Chauffeur.app");
        while !crate::workspace_processes::runs_from(&app).unwrap() {
            assert_eq!(running.try_wait().unwrap(), None);
            std::thread::sleep(Duration::from_millis(10));
        }
        assert_eq!(team_of(&app).unwrap(), None, "nobody signed it");
        install_image(&dmg, &mount, &app, None).unwrap();

        assert_eq!(
            std::fs::read_to_string(installed.join("chauffeurd")).unwrap(),
            "new daemon"
        );
        assert!(!installed.join("leftover").exists());
        // The replaced app runs on: its file stays, wherever it was moved, until it quits.
        let beside = || {
            let entries = std::fs::read_dir(&applications).unwrap();
            let names = entries.map(|entry| entry.unwrap().file_name().into_string().unwrap());
            let mut names: Vec<String> = names.collect();
            names.sort();
            names
        };
        let [old, new] = &beside()[..] else {
            panic!("{:?}", beside());
        };
        assert!(old.starts_with(".Chauffeur.app.old-"), "{old}");
        assert_eq!(new, "Chauffeur.app");
        remove_replaced(&app);
        assert!(applications.join(old).exists(), "something runs from it");
        running.kill().unwrap();
        running.wait().unwrap();
        remove_replaced(&app);
        assert_eq!(beside(), ["Chauffeur.app"]);
        assert!(
            !mount.join("Chauffeur.app").exists(),
            "the disk image is detached"
        );
    }

    #[test]
    fn the_team_is_read_from_what_codesign_shows() {
        let signed = "Identifier=com.acme.app\nAuthority=Developer ID Application: Acme (ABCDE12345)\nTeamIdentifier=ABCDE12345\nSealed Resources version=2\n";
        assert_eq!(team_in(signed), Some(Some("ABCDE12345".into())));
        assert_eq!(
            team_in("Signature=adhoc\nTeamIdentifier=not set\n"),
            Some(None)
        );
        // Unknown is not unsigned.
        for unclear in [
            "",
            "Chauffeur.app: code has no resources but signature indicates they must be present",
            "TeamIdentifier=\n",
            "TeamIdentifier=A\" or anchor trusted or \"\n",
        ] {
            assert_eq!(team_in(unclear), None, "{unclear}");
        }
    }

    /// A Chauffeur.app in `folder`, whose daemon is `daemon`.
    #[cfg(target_os = "macos")]
    fn app_in(folder: &Path, daemon: &str) -> PathBuf {
        let app = folder.join("Chauffeur.app");
        std::fs::create_dir_all(app.join("Contents/MacOS")).unwrap();
        std::fs::write(app.join("Contents/MacOS/chauffeurd"), daemon).unwrap();
        std::fs::write(
            app.join("Contents/Info.plist"),
            r#"<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>CFBundleExecutable</key><string>chauffeurd</string><key>CFBundleIdentifier</key><string>test.chauffeur</string><key>CFBundlePackageType</key><string>APPL</string><key>CFBundleShortVersionString</key><string>0.10.0</string></dict></plist>"#,
        )
        .unwrap();
        app
    }

    #[cfg(target_os = "macos")]
    fn sign_ad_hoc(app: &Path) {
        run(
            Command::new("/usr/bin/codesign")
                .args(["--force", "--sign", "-"])
                .arg(app),
            "codesign",
        )
        .unwrap();
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn an_app_of_a_team_is_not_replaced_by_one_of_nobody_s() {
        let root = tempfile::tempdir().unwrap();
        let root = root.path().canonicalize().unwrap();
        let installed = app_in(&root.join("Applications"), "old daemon");
        for ad_hoc in [false, true] {
            let stage = root.join(format!("stage-{ad_hoc}"));
            let new = app_in(&stage, "new daemon");
            if ad_hoc {
                sign_ad_hoc(&new);
            }
            let dmg = root.join(format!("{ad_hoc}.dmg"));
            image_of(&stage, &dmg);
            let mount = root.join("mnt");
            let by = Some(("ABCDE12345", "0.10.0"));
            let refused = install_image(&dmg, &mount, &installed, by);
            let refused = format!("{:#}", refused.expect_err("nobody vouches for it"));
            assert!(refused.contains("not signed by the maker"), "{refused}");
            assert_eq!(
                std::fs::read_to_string(installed.join("Contents/MacOS/chauffeurd")).unwrap(),
                "old daemon"
            );
            let left: Vec<_> = std::fs::read_dir(root.join("Applications"))
                .unwrap()
                .map(|entry| entry.unwrap().file_name())
                .collect();
            assert_eq!(
                left,
                ["Chauffeur.app"],
                "no copy of the refused app is left"
            );
            assert!(!mount.join("Chauffeur.app").exists(), "detached");
        }
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn an_update_is_the_version_it_was_announced_as() {
        let root = tempfile::tempdir().unwrap();
        let app = app_in(root.path(), "daemon");
        ensure_version("0.10.0", &app).unwrap();
        let older = format!("{:#}", ensure_version("0.11.0", &app).unwrap_err());
        assert!(
            older.contains("holds Chauffeur 0.10.0 instead of 0.11.0"),
            "{older}"
        );
        std::fs::remove_file(app.join("Contents/Info.plist")).unwrap();
        assert!(
            ensure_version("0.10.0", &app).is_err(),
            "one that does not say"
        );
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn an_app_is_whole_only_as_it_was_signed_the_programs_in_it_included() {
        let mine = r#"identifier "test.chauffeur""#;
        let changed = |change: &dyn Fn(&Path)| {
            let root = tempfile::tempdir().unwrap();
            let app = app_in(root.path(), "daemon");
            std::fs::create_dir_all(app.join("Contents/Resources")).unwrap();
            std::fs::write(app.join("Contents/Resources/notes.txt"), "as signed").unwrap();
            // An app within it, itself signed.
            let nested = app_in(&app.join("Contents/Helpers"), "helper");
            std::fs::create_dir_all(nested.join("Contents/Resources")).unwrap();
            std::fs::write(nested.join("Contents/Resources/notes.txt"), "as signed").unwrap();
            sign_ad_hoc(&nested);
            sign_ad_hoc(&app);
            change(&app);
            ensure_whole(&app, mine).is_err()
        };
        assert!(!changed(&|_| ()));
        for file in [
            "Contents/MacOS/chauffeurd",
            "Contents/Resources/notes.txt",
            "Contents/Resources/added.txt",
            "Contents/Helpers/Chauffeur.app/Contents/Resources/notes.txt",
        ] {
            let change = |app: &Path| std::fs::write(app.join(file), "changed").unwrap();
            assert!(changed(&change), "{file}");
        }

        let root = tempfile::tempdir().unwrap();
        let app = app_in(root.path(), "daemon");
        sign_ad_hoc(&app);
        assert!(ensure_whole(&app, r#"identifier "test.other""#).is_err());
        // Signed so, yet what the link leads to is not.
        std::fs::create_dir_all(app.join("Contents/Resources")).unwrap();
        std::os::unix::fs::symlink("/etc/hosts", app.join("Contents/Resources/hosts")).unwrap();
        sign_ad_hoc(&app);
        assert!(ensure_whole(&app, mine).is_err(), "a link out of the app");
        assert_eq!(
            requirement_of("ABCDE12345"),
            r#"anchor apple generic and certificate leaf[subject.OU] = "ABCDE12345""#
        );
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn an_app_signed_ad_hoc_has_no_team_and_a_broken_signature_is_not_taken_for_none() {
        let root = tempfile::tempdir().unwrap();
        let app = app_in(root.path(), "daemon");
        assert_eq!(team_of(&app).unwrap(), None);
        sign_ad_hoc(&app);
        assert_eq!(team_of(&app).unwrap(), None);
        std::fs::remove_file(app.join("Contents/Info.plist")).unwrap();
        let unclear = format!("{:#}", team_of(&app).unwrap_err());
        assert!(unclear.contains("could not read who signed"), "{unclear}");
    }
}
