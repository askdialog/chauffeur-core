//! Whether Spotlight indexes Chauffeur's folder (`~/chauffeur`, holding the workspaces and the
//! clones), and the guided way to exclude it (docs/adr/spotlight-exclusion-guided.md). macOS lets
//! no app add a folder to Spotlight's Search Privacy list: Chauffeur only opens System Settings and
//! Finder for the user to do it, and never renames the folder, asks for an administrator password
//! or edits a system file.
//!
//! Detection asks Spotlight's index about files Chauffeur knows exist: a probe file it keeps at
//! the workspaces folder's root, and the `CLAUDE.md` of a few workspaces: an exclusion of the
//! workspaces folder or of any folder holding it reads the same. One `mdutil` and one `mdfind` per
//! call; the app asks only while it shows the state, never in the background.

use std::path::{Path, PathBuf};
use std::sync::atomic::Ordering;
#[cfg(any(target_os = "macos", test))]
use std::time::Duration;
#[cfg(target_os = "macos")]
use std::time::SystemTime;

use chauffeur_protocol::client::{SpotlightState, SpotlightStatus};

use crate::{Daemon, Error, Result};

#[cfg(target_os = "macos")]
/// The probe Chauffeur writes once and never touches again, so that its age says how long
/// Spotlight has had to index it.
const PROBE: &str = ".chauffeur-spotlight";
/// Set once the onboarding step or the suggestion was shown (`spotlight.dismiss`).
const OFFERED_KEY: &str = "spotlight.offered";
#[cfg(any(target_os = "macos", test))]
/// A file Spotlight has not indexed after this long is excluded, not waiting in its queue. A
/// fresh file is indexed within seconds, but a build can keep the indexer busy for minutes.
const SETTLE: Duration = Duration::from_secs(10 * 60);
#[cfg(target_os = "macos")]
/// Workspaces whose `CLAUDE.md` is asked about besides the probe.
const SAMPLE: usize = 5;

/// The Spotlight pane of System Settings (macOS 13 and later), then Settings on its own.
#[cfg(target_os = "macos")]
const SPOTLIGHT_PANE: &str = "x-apple.systempreferences:com.apple.Spotlight-Settings.extension";

pub async fn status(daemon: &Daemon) -> Result<SpotlightStatus> {
    let folder = folder_to_exclude(daemon);
    let offered = daemon.store.kv_get(OFFERED_KEY)?.is_some();
    let state = tokio::task::spawn_blocking({
        let workspaces = daemon.paths.workspaces_dir.clone();
        let seen = daemon.spotlight_seen.load(Ordering::Relaxed);
        move || detect(&workspaces, seen)
    })
    .await
    .map_err(anyhow::Error::from)??;
    if state == SpotlightState::Indexed {
        daemon.spotlight_seen.store(true, Ordering::Relaxed);
    }
    Ok(SpotlightStatus {
        state,
        folder: folder.to_string_lossy().into_owned(),
        offered,
    })
}

pub fn dismiss(daemon: &Daemon) -> Result<()> {
    daemon.store.kv_set(OFFERED_KEY, "1")
}

/// The folder the user is guided to exclude: the one holding both the workspaces and the clones
/// (`~/chauffeur` by default).
fn folder_to_exclude(daemon: &Daemon) -> PathBuf {
    let home = std::env::var_os("HOME").map(PathBuf::from);
    exclusion_folder(
        &daemon.paths.workspaces_dir,
        &daemon.paths.repos_dir,
        home.as_deref(),
    )
}

/// The closest folder holding both `workspaces` and `repos`; the workspaces folder alone when
/// that would be the home folder, one above it or the disk's root (`CHAUFFEUR_WORKSPACES_DIR` and
/// `CHAUFFEUR_REPOS_DIR` pointing at unrelated places): excluding those would hide the user's own
/// files from Spotlight.
fn exclusion_folder(workspaces: &Path, repos: &Path, home: Option<&Path>) -> PathBuf {
    let common: PathBuf = workspaces
        .components()
        .zip(repos.components())
        .take_while(|(a, b)| a == b)
        .map(|(a, _)| a)
        .collect();
    let too_wide = common.parent().is_none() || home.is_some_and(|home| home.starts_with(&common));
    if too_wide {
        workspaces.to_path_buf()
    } else {
        common
    }
}

/// Shows Chauffeur's folder selected in Finder, then System Settings on its Spotlight pane over
/// it: the user drags the one into the other's Search Privacy list.
#[cfg(target_os = "macos")]
pub async fn exclude(daemon: &Daemon) -> Result<()> {
    let folder = folder_to_exclude(daemon);
    std::fs::create_dir_all(&folder)?;
    run("/usr/bin/open", &["-R".as_ref(), folder.as_os_str()]).await?;
    if let Err(error) = run("/usr/bin/open", &[SPOTLIGHT_PANE.as_ref()]).await {
        tracing::warn!(%error, "could not open the spotlight pane, opening system settings");
        run(
            "/usr/bin/open",
            &["-b".as_ref(), "com.apple.systempreferences".as_ref()],
        )
        .await?;
    }
    Ok(())
}

#[cfg(not(target_os = "macos"))]
pub async fn exclude(_daemon: &Daemon) -> Result<()> {
    Err(Error::BadRequest(
        "Spotlight exists only on macOS: there is nothing to exclude here.".into(),
    ))
}

#[cfg(target_os = "macos")]
async fn run(program: &str, args: &[&std::ffi::OsStr]) -> Result<()> {
    let output = tokio::process::Command::new(program)
        .args(args)
        .output()
        .await?;
    if !output.status.success() {
        return Err(Error::Unavailable(format!(
            "open failed: {}",
            String::from_utf8_lossy(&output.stderr).trim()
        )));
    }
    Ok(())
}

#[cfg(not(target_os = "macos"))]
fn detect(_folder: &Path, _seen: bool) -> Result<SpotlightState> {
    Ok(SpotlightState::Unsupported)
}

#[cfg(target_os = "macos")]
fn detect(folder: &Path, seen: bool) -> Result<SpotlightState> {
    use std::process::Command;

    std::fs::create_dir_all(folder)?;
    let probe = folder.join(PROBE);
    if !probe.exists() {
        std::fs::write(
            &probe,
            "Chauffeur asks Spotlight about this file to know whether it indexes this folder.\n",
        )?;
    }
    let probe_age = std::fs::metadata(&probe)?
        .modified()
        .ok()
        .and_then(|time| SystemTime::now().duration_since(time).ok())
        .unwrap_or_default();

    let indexing = Command::new("/usr/bin/mdutil")
        .arg("-s")
        .arg(mount_point(folder).unwrap_or_else(|| PathBuf::from("/")))
        .output()
        .ok()
        .and_then(|output| volume_indexing(&String::from_utf8_lossy(&output.stdout)));

    let mut files = vec![probe];
    files.extend(sample(folder));
    // mdls can return filesystem metadata even after Search Privacy removed the index entries.
    let output = Command::new("/usr/bin/mdfind")
        .args(["-0", "-onlyin"])
        .arg(folder)
        .arg(format!(
            r#"kMDItemFSName == "{PROBE}" || kMDItemFSName == "CLAUDE.md""#
        ))
        .output()?;
    let found = output
        .status
        .success()
        .then(|| any_indexed(&output.stdout, &files));
    Ok(verdict(indexing, found, probe_age, seen))
}

/// The `CLAUDE.md` Chauffeur wrote in a few workspaces, the oldest first: an old file is one
/// Spotlight has long had the time to index.
#[cfg(target_os = "macos")]
fn sample(folder: &Path) -> Vec<PathBuf> {
    let Ok(entries) = std::fs::read_dir(folder) else {
        return Vec::new();
    };
    let mut files: Vec<(SystemTime, PathBuf)> = entries
        .filter_map(|entry| entry.ok())
        .map(|entry| entry.path().join("CLAUDE.md"))
        .filter_map(|file| {
            let modified = std::fs::metadata(&file).ok()?.modified().ok()?;
            Some((modified, file))
        })
        .collect();
    files.sort();
    files
        .into_iter()
        .take(SAMPLE)
        .map(|(_, file)| file)
        .collect()
}

/// The mount point of the disk holding `path` (`/System/Volumes/Data` for a home folder).
#[cfg(target_os = "macos")]
fn mount_point(path: &Path) -> Option<PathBuf> {
    use std::ffi::{CStr, CString};
    use std::os::unix::ffi::OsStrExt;

    let c_path = CString::new(path.as_os_str().as_bytes()).ok()?;
    let mut stats: libc::statfs = unsafe { std::mem::zeroed() };
    // SAFETY: `c_path` is a valid C string and `stats` a writable `statfs`.
    if unsafe { libc::statfs(c_path.as_ptr(), &mut stats) } != 0 {
        return None;
    }
    // SAFETY: the kernel writes a NUL-terminated path into `f_mntonname`.
    let mount = unsafe { CStr::from_ptr(stats.f_mntonname.as_ptr()) };
    Some(PathBuf::from(std::ffi::OsStr::from_bytes(mount.to_bytes())))
}

#[cfg(any(target_os = "macos", test))]
/// What `mdutil -s <volume>` says of the volume's index: `Some(false)` when Spotlight is off
/// there, `None` when it says neither.
fn volume_indexing(output: &str) -> Option<bool> {
    if output.contains("Indexing disabled") {
        Some(false)
    } else if output.contains("Indexing enabled") {
        Some(true)
    } else {
        None
    }
}

#[cfg(any(target_os = "macos", test))]
/// A clone or dependency may have its own CLAUDE.md. Only count the sampled files.
fn any_indexed(raw: &[u8], files: &[PathBuf]) -> bool {
    raw.split(|byte| *byte == 0).any(|path| {
        files
            .iter()
            .any(|file| file.as_os_str().as_encoded_bytes() == path)
    })
}

#[cfg(any(target_os = "macos", test))]
fn verdict(
    indexing: Option<bool>,
    found: Option<bool>,
    probe_age: Duration,
    seen: bool,
) -> SpotlightState {
    if indexing == Some(false) {
        return SpotlightState::Off;
    }
    match found {
        Some(true) => SpotlightState::Indexed,
        // Once the index held a sample, its disappearance is no longer an initial indexing delay.
        Some(false) if seen || probe_age >= SETTLE => SpotlightState::Excluded,
        _ => SpotlightState::Checking,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_search_results_for_the_probe_or_sampled_files_count() {
        let files = [
            PathBuf::from("/ws/.chauffeur-spotlight"),
            PathBuf::from("/ws/a/CLAUDE.md"),
        ];
        assert!(!any_indexed(b"CLAUDE.md\0.chauffeur-spotlight", &files));
        assert!(!any_indexed(b"/ws/a/repo/CLAUDE.md\0", &files));
        assert!(!any_indexed(b"", &files));
        assert!(any_indexed(
            b"/ws/a/repo/CLAUDE.md\0/ws/a/CLAUDE.md\0",
            &files
        ));
        assert!(any_indexed(b"/ws/.chauffeur-spotlight\0", &files));
    }

    #[test]
    fn a_disappearing_result_closes_the_guide_even_for_a_new_probe() {
        let age = Duration::from_secs(5);
        assert_eq!(
            verdict(Some(true), Some(false), age, false),
            SpotlightState::Checking
        );
        assert_eq!(
            verdict(Some(true), Some(true), age, false),
            SpotlightState::Indexed
        );
        assert_eq!(
            verdict(Some(true), Some(false), age, true),
            SpotlightState::Excluded
        );
        assert_eq!(
            verdict(None, Some(false), SETTLE, false),
            SpotlightState::Excluded
        );
    }

    #[test]
    fn a_failed_search_does_not_confirm_exclusion() {
        assert_eq!(
            verdict(Some(true), None, SETTLE, true),
            SpotlightState::Checking
        );
    }

    #[test]
    fn spotlight_off_on_the_disk_wins_over_anything_found() {
        assert_eq!(
            volume_indexing("/System/Volumes/Data:\n\tIndexing disabled.\n"),
            Some(false)
        );
        assert_eq!(
            volume_indexing("/System/Volumes/Data:\n\tIndexing enabled. \n"),
            Some(true)
        );
        assert_eq!(volume_indexing("\tError: unknown indexing state.\n"), None);
        assert_eq!(
            verdict(Some(false), Some(true), SETTLE, true),
            SpotlightState::Off
        );
    }

    #[test]
    fn the_folder_to_exclude_holds_both_the_workspaces_and_the_clones() {
        let home = Path::new("/Users/me");
        assert_eq!(
            exclusion_folder(
                Path::new("/Users/me/chauffeur/workspaces"),
                Path::new("/Users/me/chauffeur/repos"),
                Some(home)
            ),
            PathBuf::from("/Users/me/chauffeur")
        );
        assert_eq!(
            exclusion_folder(
                Path::new("/Volumes/Work/ws"),
                Path::new("/Volumes/Work/clones"),
                Some(home)
            ),
            PathBuf::from("/Volumes/Work")
        );
    }

    #[test]
    fn unrelated_folders_never_lead_to_excluding_the_home_folder_or_the_disk() {
        let home = Path::new("/Users/me");
        assert_eq!(
            exclusion_folder(
                Path::new("/Users/me/ws"),
                Path::new("/Users/me/code"),
                Some(home)
            ),
            PathBuf::from("/Users/me/ws")
        );
        assert_eq!(
            exclusion_folder(Path::new("/data/ws"), Path::new("/srv/repos"), Some(home)),
            PathBuf::from("/data/ws")
        );
        assert_eq!(
            exclusion_folder(
                Path::new("/Users/me/ws"),
                Path::new("/Users/you/r"),
                Some(home)
            ),
            PathBuf::from("/Users/me/ws")
        );
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn the_mount_point_of_a_folder_is_the_volume_spotlight_reports_on() {
        let dir = tempfile::tempdir().unwrap();
        // Firmlinks: a home or temporary folder lies on `/System/Volumes/Data`, not under it.
        assert!(mount_point(dir.path()).is_some_and(|mount| mount.is_absolute()));
        assert_eq!(mount_point(Path::new("/")), Some(PathBuf::from("/")));
        assert_eq!(mount_point(Path::new("/no/such/folder")), None);
    }
}
