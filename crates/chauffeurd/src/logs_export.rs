//! `logs.export` (docs/adr/debug-mode-and-logs-export.md): the files of `logs/` in a zip in the
//! Downloads folder, for the user to hand over. Every line goes through `error_reports::scrub`
//! (the home folder as `~`, anything like a credential masked), and only the last 50 MB of a file
//! go in, so that an export never balloons. An `about.txt` says which Chauffeur, on which system,
//! with the settings that bear on resources; never a token.

use std::io::{BufRead, Read, Seek, Write};
use std::path::{Path, PathBuf};

use anyhow::Context;
use chauffeur_protocol::client::{LogsExportParams, LogsExportResult};
use zip::write::SimpleFileOptions;

use crate::{Daemon, Result};

/// What goes in of each file: its end.
const MAX_PER_FILE: u64 = 50 * 1024 * 1024;

pub async fn export(daemon: &Daemon, params: LogsExportParams) -> Result<LogsExportResult> {
    let logs = daemon.paths.logs_dir.clone();
    let downloads = daemon.paths.downloads_dir.clone();
    let about = about(daemon);
    let home = std::env::var("HOME").unwrap_or_default();
    let path = tokio::task::spawn_blocking(move || {
        write_zip(&logs, &downloads, &about, &home, MAX_PER_FILE)
    })
    .await
    .context("exporting the logs")??;
    tracing::info!(path = %path.display(), "logs exported");
    if params.reveal {
        crate::open::reveal(daemon, &path).await?;
    }
    Ok(LogsExportResult {
        path: path.display().to_string(),
    })
}

fn about(daemon: &Daemon) -> String {
    let settings = daemon.settings.get();
    let debug = match crate::debug_mode::until(&settings, chrono::Utc::now()) {
        Some(until) => format!("on until {}", until.to_rfc3339()),
        None => "off".into(),
    };
    format!(
        "Chauffeur {version}\n\
         OS: {os} {os_version} ({arch})\n\
         Exported: {now}\n\
         \n\
         debug mode: {debug}\n\
         keep_awake: {keep_awake}\n\
         keep_awake_min_battery: {battery}\n\
         idle_session_minutes: {idle}\n\
         resume_interrupted_turns: {resume}\n\
         settings.toml: {file}\n",
        version = env!("CARGO_PKG_VERSION"),
        os = std::env::consts::OS,
        os_version = crate::error_reports::os_version().unwrap_or_default(),
        arch = std::env::consts::ARCH,
        now = chrono::Local::now().to_rfc3339_opts(chrono::SecondsFormat::Secs, false),
        keep_awake = settings.keep_awake.as_str(),
        battery = settings.keep_awake_min_battery,
        idle = settings.idle_session_minutes,
        resume = settings.resume_interrupted_turns,
        file = if daemon.settings.error().is_some() {
            "not applied (it does not parse)"
        } else {
            "applied"
        },
    )
}

/// Writes the zip under a name of its own in `downloads`, and returns it.
fn write_zip(
    logs: &Path,
    downloads: &Path,
    about: &str,
    home: &str,
    max_per_file: u64,
) -> anyhow::Result<PathBuf> {
    std::fs::create_dir_all(downloads)
        .with_context(|| format!("creating {}", downloads.display()))?;
    let path = zip_path(downloads);
    // Under a hidden name until complete: an interrupted export leaves no zip that looks whole.
    let staging = downloads.join(format!(
        ".{}.part",
        path.file_name().expect("a file name").to_string_lossy()
    ));
    let result = (|| -> anyhow::Result<()> {
        let file = std::fs::File::create(&staging)
            .with_context(|| format!("creating {}", staging.display()))?;
        let mut zip = zip::ZipWriter::new(file);
        let options = SimpleFileOptions::default()
            .compression_method(zip::CompressionMethod::Deflated)
            .unix_permissions(0o600);
        let mut files: Vec<PathBuf> = match std::fs::read_dir(logs) {
            Ok(entries) => entries
                .filter_map(|entry| entry.ok())
                .filter(|entry| entry.file_type().is_ok_and(|t| t.is_file()))
                .map(|entry| entry.path())
                .collect(),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Vec::new(),
            Err(error) => return Err(error).context(format!("reading {}", logs.display())),
        };
        files.sort();
        let mut cut = Vec::new();
        for file in &files {
            let name = file.file_name().expect("a file name").to_string_lossy();
            zip.start_file(name.as_ref(), options)?;
            if copy_scrubbed(file, &mut zip, home, max_per_file)
                .with_context(|| format!("reading {}", file.display()))?
            {
                cut.push(name.into_owned());
            }
        }
        zip.start_file("about.txt", options)?;
        let mut about = crate::error_reports::scrub(about, home);
        if !cut.is_empty() {
            about.push_str(&format!(
                "\nOnly the last {} MB of: {}\n",
                max_per_file / (1024 * 1024),
                cut.join(", ")
            ));
        }
        zip.write_all(about.as_bytes())?;
        zip.finish()?.sync_all()?;
        Ok(())
    })();
    if let Err(error) = result {
        let _ = std::fs::remove_file(&staging);
        return Err(error);
    }
    std::fs::rename(&staging, &path).with_context(|| format!("writing {}", path.display()))?;
    Ok(path)
}

fn zip_path(dir: &Path) -> PathBuf {
    let stamp = chrono::Local::now().format("%Y-%m-%d-%H%M%S");
    let first = dir.join(format!("chauffeur-logs-{stamp}.zip"));
    if !first.exists() {
        return first;
    }
    (2..)
        .map(|n| dir.join(format!("chauffeur-logs-{stamp}-{n}.zip")))
        .find(|path| !path.exists())
        .expect("some suffix is free")
}

/// Copies the end of `file` (`max` bytes at most, from a line's start) line by line, each
/// scrubbed; true when its beginning was left out.
fn copy_scrubbed(file: &Path, out: &mut impl Write, home: &str, max: u64) -> anyhow::Result<bool> {
    let mut input = std::fs::File::open(file)?;
    let len = input.metadata()?.len();
    let cut = len > max;
    input.seek(std::io::SeekFrom::Start(len.saturating_sub(max)))?;
    // Only what was there when the export started: a log written meanwhile stops there.
    let mut input = std::io::BufReader::new(input.take(max));
    let mut line = Vec::new();
    if cut {
        input.read_until(b'\n', &mut line)?;
        writeln!(
            out,
            "[Chauffeur: the first {} MB of this file were left out]",
            (len - max).div_ceil(1024 * 1024)
        )?;
    }
    loop {
        line.clear();
        if input.read_until(b'\n', &mut line)? == 0 {
            break;
        }
        out.write_all(
            crate::error_reports::scrub(&String::from_utf8_lossy(&line), home).as_bytes(),
        )?;
    }
    Ok(cut)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn read_zip(path: &Path) -> Vec<(String, String)> {
        let mut archive = zip::ZipArchive::new(std::fs::File::open(path).unwrap()).unwrap();
        (0..archive.len())
            .map(|i| {
                let mut entry = archive.by_index(i).unwrap();
                let name = entry.name().unwrap().to_string();
                let mut text = String::new();
                entry.read_to_string(&mut text).unwrap();
                (name, text)
            })
            .collect()
    }

    #[test]
    fn exported_logs_lose_the_home_folder_and_credentials() {
        let dir = tempfile::tempdir().unwrap();
        let logs = dir.path().join("logs");
        std::fs::create_dir_all(&logs).unwrap();
        std::fs::write(
            logs.join("chauffeurd.log"),
            "INFO opened /Users/alice/chauffeur/workspaces/x\n\
             WARN push failed: https://alice:ghp_abcdefghijklmnopqrstuvwxyz0123@github.com/o/r\n\
             DEBUG Authorization: Bearer sk-ant-api03-abcdefghijklmnopqrstuv\n",
        )
        .unwrap();
        std::fs::write(logs.join("sidecar.log"), "INFO ready\n").unwrap();
        std::fs::create_dir_all(logs.join("a-folder")).unwrap();
        let downloads = dir.path().join("Downloads");

        let path = write_zip(
            &logs,
            &downloads,
            "home: /Users/alice\n",
            "/Users/alice",
            1 << 20,
        )
        .unwrap();

        assert_eq!(path.parent(), Some(downloads.as_path()));
        assert!(
            path.file_name()
                .unwrap()
                .to_string_lossy()
                .starts_with("chauffeur-logs-")
        );
        let entries = read_zip(&path);
        assert_eq!(
            entries
                .iter()
                .map(|(name, _)| name.as_str())
                .collect::<Vec<_>>(),
            vec!["chauffeurd.log", "sidecar.log", "about.txt"]
        );
        let daemon_log = &entries[0].1;
        assert!(
            daemon_log.contains("opened ~/chauffeur/workspaces/x"),
            "{daemon_log}"
        );
        assert!(!daemon_log.contains("/Users/alice"), "{daemon_log}");
        assert!(
            !daemon_log.contains("ghp_abcdefghijklmnopqrstuvwxyz0123"),
            "{daemon_log}"
        );
        assert!(!daemon_log.contains("sk-ant-api03"), "{daemon_log}");
        assert_eq!(entries[2].1, "home: ~\n");
        // Nothing half-written is left beside it.
        assert_eq!(std::fs::read_dir(&downloads).unwrap().count(), 1);
    }

    #[test]
    fn a_large_log_gives_only_its_last_lines() {
        let dir = tempfile::tempdir().unwrap();
        let logs = dir.path().join("logs");
        std::fs::create_dir_all(&logs).unwrap();
        let text: String = (0..1000).map(|i| format!("line {i:04}\n")).collect();
        std::fs::write(logs.join("ollama.log"), &text).unwrap();

        let path = write_zip(&logs, &dir.path().join("out"), "", "/Users/alice", 100).unwrap();

        let entries = read_zip(&path);
        let lines: Vec<&str> = entries[0].1.lines().collect();
        assert!(lines[0].starts_with("[Chauffeur: the first"), "{lines:?}");
        assert_eq!(lines.last(), Some(&"line 0999"));
        assert!(
            lines[1..].iter().all(|l| l.starts_with("line 09")),
            "{lines:?}"
        );
        assert!(entries[0].1.len() <= 100 + 80);
        assert!(entries[1].1.contains("of: ollama.log"), "{}", entries[1].1);
    }
}
