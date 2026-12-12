//! `logs.export` (docs/adr/debug-mode-and-logs-export.md): the files of `logs/` in a zip in the
//! Downloads folder, for the user to hand over. Every line goes through `error_reports::scrub`
//! (the home folder as `~`, anything like a credential masked). Only the last 3 days of a log go
//! in: from the first line dated 3 days before the export when its lines start with an RFC 3339
//! time, its last 5 MB when they carry no date (`ollama.log`), and never more than its last 50 MB,
//! so that an export never balloons. An `about.txt` says which Chauffeur, on which system, with
//! the settings that bear on resources, and what was left out of each file; never a token.

use std::io::{BufRead, Read, Seek, Write};
use std::path::{Path, PathBuf};

use anyhow::Context;
use chauffeur_protocol::client::{LogsExportParams, LogsExportResult};
use zip::write::SimpleFileOptions;

use crate::{Daemon, Result};

/// How far back a log with dated lines goes in.
const KEEP_DAYS: i64 = 3;

/// What goes in of each file, at most: its end.
const MAX_PER_FILE: u64 = 50 * 1024 * 1024;

/// What goes in of a log whose lines carry no date: its end.
const MAX_UNDATED: u64 = 5 * 1024 * 1024;

/// How many lines of a file are read to tell whether its lines are dated.
const SNIFFED_LINES: usize = 200;

/// What of each file goes in the export.
struct Trim {
    /// A dated line older than this, and the undated lines after it, are left out.
    since: chrono::DateTime<chrono::Utc>,
    max: u64,
    max_undated: u64,
}

pub async fn export(daemon: &Daemon, params: LogsExportParams) -> Result<LogsExportResult> {
    let logs = daemon.paths.logs_dir.clone();
    let downloads = daemon.paths.downloads_dir.clone();
    let about = about(daemon);
    let home = std::env::var("HOME").unwrap_or_default();
    let trim = Trim {
        since: chrono::Utc::now() - chrono::Duration::days(KEEP_DAYS),
        max: MAX_PER_FILE,
        max_undated: MAX_UNDATED,
    };
    let path =
        tokio::task::spawn_blocking(move || write_zip(&logs, &downloads, &about, &home, &trim))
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
         memory_guard_percent: {guard}\n\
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
        guard = settings.memory_guard_percent,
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
    trim: &Trim,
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
        let mut left_out = Vec::new();
        for file in &files {
            let name = file.file_name().expect("a file name").to_string_lossy();
            zip.start_file(name.as_ref(), options)?;
            if let Some(what) = copy_scrubbed(file, &mut zip, home, trim)
                .with_context(|| format!("reading {}", file.display()))?
            {
                left_out.push(format!("- {name}: {what}\n"));
            }
        }
        zip.start_file("about.txt", options)?;
        let mut about = crate::error_reports::scrub(about, home);
        if !left_out.is_empty() {
            about.push_str("\nLeft out of the export:\n");
            about.extend(left_out);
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

/// Copies what `trim` keeps of `file` line by line, each scrubbed; says what was left out, if
/// anything.
fn copy_scrubbed(
    file: &Path,
    out: &mut impl Write,
    home: &str,
    trim: &Trim,
) -> anyhow::Result<Option<String>> {
    let len = std::fs::metadata(file)?.len();
    let dated = is_dated(file, len, trim.max)?;
    let start = len.saturating_sub(if dated { trim.max } else { trim.max_undated });
    let mut input = lines_from(file, start, len)?;
    let mut skipped = start;
    let mut line = Vec::new();
    if dated {
        // The logs are appended to in time order: once a line is recent enough, so is the rest.
        loop {
            line.clear();
            if input.read_until(b'\n', &mut line)? == 0 {
                break;
            }
            if date_of(&line).is_some_and(|at| at >= trim.since) {
                break;
            }
            skipped += line.len() as u64;
        }
    }
    let what = if skipped == 0 {
        None
    } else if !dated {
        Some(format!(
            "all but the last {}, its lines carry no date ({} left out)",
            mb(trim.max_undated),
            mb(skipped)
        ))
    } else if skipped > start || start == 0 {
        Some(format!(
            "the lines before {} ({} left out)",
            trim.since
                .to_rfc3339_opts(chrono::SecondsFormat::Secs, true),
            mb(skipped)
        ))
    } else {
        Some(format!(
            "all but the last {}, though its last {KEEP_DAYS} days are longer ({} left out)",
            mb(trim.max),
            mb(skipped)
        ))
    };
    if let Some(what) = &what {
        writeln!(out, "[Chauffeur: {what}]")?;
    }
    loop {
        out.write_all(
            crate::error_reports::scrub(&String::from_utf8_lossy(&line), home).as_bytes(),
        )?;
        line.clear();
        if input.read_until(b'\n', &mut line)? == 0 {
            break;
        }
    }
    Ok(what)
}

/// The lines of `file` from the first one starting at or after `start`, up to `len`: only what
/// was there when the export started, a log written meanwhile stops there.
fn lines_from(file: &Path, start: u64, len: u64) -> anyhow::Result<impl BufRead> {
    let mut input = std::fs::File::open(file)?;
    input.seek(std::io::SeekFrom::Start(start))?;
    let mut input = std::io::BufReader::new(input.take(len - start));
    if start > 0 {
        input.read_until(b'\n', &mut Vec::new())?;
    }
    Ok(input)
}

/// Whether some of the first lines of what could go in of `file` start with a date.
fn is_dated(file: &Path, len: u64, max: u64) -> anyhow::Result<bool> {
    let mut input = lines_from(file, len.saturating_sub(max), len)?;
    let mut line = Vec::new();
    for _ in 0..SNIFFED_LINES {
        line.clear();
        if input.read_until(b'\n', &mut line)? == 0 {
            break;
        }
        if date_of(&line).is_some() {
            return Ok(true);
        }
    }
    Ok(false)
}

/// The RFC 3339 time a line starts with, past the terminal colours the daemon's log has
/// (`\x1b[2m2026-12-03T09:07:00.123Z\x1b[0m  INFO …`).
fn date_of(line: &[u8]) -> Option<chrono::DateTime<chrono::Utc>> {
    let mut rest = line;
    while let Some(after) = rest.strip_prefix(b"\x1b[") {
        let end = after.iter().position(|b| b.is_ascii_alphabetic())?;
        rest = &after[end + 1..];
    }
    let end = rest
        .iter()
        .position(|b| b.is_ascii_whitespace() || *b == 0x1b)
        .unwrap_or(rest.len());
    let word = std::str::from_utf8(&rest[..end]).ok()?;
    chrono::DateTime::parse_from_rfc3339(word)
        .ok()
        .map(|at| at.with_timezone(&chrono::Utc))
}

fn mb(bytes: u64) -> String {
    const MB: u64 = 1024 * 1024;
    if bytes >= MB {
        format!("{} MB", bytes.div_ceil(MB))
    } else {
        format!("{} KB", bytes.div_ceil(1024))
    }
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
            &trim(1 << 20, 1 << 20),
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
    fn a_log_without_dates_gives_only_its_last_lines() {
        let dir = tempfile::tempdir().unwrap();
        let logs = dir.path().join("logs");
        std::fs::create_dir_all(&logs).unwrap();
        let text: String = (0..1000).map(|i| format!("line {i:04}\n")).collect();
        std::fs::write(logs.join("ollama.log"), &text).unwrap();

        let path = write_zip(
            &logs,
            &dir.path().join("out"),
            "",
            "/Users/alice",
            &trim(1 << 20, 100),
        )
        .unwrap();

        let entries = read_zip(&path);
        let lines: Vec<&str> = entries[0].1.lines().collect();
        assert!(
            lines[0].starts_with("[Chauffeur: all but the last 1 KB, its lines carry no date"),
            "{lines:?}"
        );
        assert_eq!(lines.last(), Some(&"line 0999"));
        assert!(
            lines[1..].iter().all(|l| l.starts_with("line 09")),
            "{lines:?}"
        );
        assert!(entries[0].1.len() <= 100 + 80);
        assert!(
            entries[1]
                .1
                .contains("Left out of the export:\n- ollama.log: all but the last"),
            "{}",
            entries[1].1
        );
    }

    #[test]
    fn a_dated_log_gives_its_last_days_with_the_lines_that_follow_them() {
        let dir = tempfile::tempdir().unwrap();
        let logs = dir.path().join("logs");
        std::fs::create_dir_all(&logs).unwrap();
        std::fs::write(
            logs.join("chauffeurd.log"),
            "\x1b[2m2026-11-20T10:00:00.000001Z\x1b[0m \x1b[32m INFO\x1b[0m old start\n\
             \x1b[2m2026-11-29T23:59:59.999999Z\x1b[0m \x1b[31mERROR\x1b[0m old failure\n\
             stack trace of the old failure\n\
             \x1b[2m2026-11-30T09:00:00.000001Z\x1b[0m \x1b[31mERROR\x1b[0m recent failure\n\
             stack trace of the recent failure\n\
             \x1b[2m2026-12-03T08:00:00.000001Z\x1b[0m \x1b[32m INFO\x1b[0m latest\n",
        )
        .unwrap();
        std::fs::write(
            logs.join("sidecar.log"),
            "2026-11-01T08:52:45.005Z INFO [sidecar] ready (pid 1)\n\
             (node:1) Warning: something old\n\
             2026-12-01T08:52:45.005+01:00 INFO [sidecar] ready (pid 2)\n\
             (node:2) Warning: something recent\n",
        )
        .unwrap();
        std::fs::write(
            logs.join("recent.log"),
            "2026-12-02T08:00:00Z INFO all of it is recent\n",
        )
        .unwrap();

        let path = write_zip(
            &logs,
            &dir.path().join("out"),
            "",
            "/Users/alice",
            &trim(1 << 20, 1 << 20),
        )
        .unwrap();

        let entries = read_zip(&path);
        let daemon_log: Vec<&str> = entries[0].1.lines().collect();
        assert_eq!(
            daemon_log[0],
            "[Chauffeur: the lines before 2026-11-30T09:00:00Z (1 KB left out)]"
        );
        assert!(daemon_log[1].ends_with("recent failure"), "{daemon_log:?}");
        assert_eq!(daemon_log[2], "stack trace of the recent failure");
        assert!(daemon_log[3].ends_with("latest"), "{daemon_log:?}");
        assert_eq!(daemon_log.len(), 4);
        assert_eq!(
            entries[1].1,
            "2026-12-02T08:00:00Z INFO all of it is recent\n"
        );
        let sidecar_log: Vec<&str> = entries[2].1.lines().collect();
        assert_eq!(
            sidecar_log[1..],
            [
                "2026-12-01T08:52:45.005+01:00 INFO [sidecar] ready (pid 2)",
                "(node:2) Warning: something recent"
            ]
        );
        let about = &entries[3].1;
        assert!(
            about.contains("- chauffeurd.log: the lines before"),
            "{about}"
        );
        assert!(about.contains("- sidecar.log: the lines before"), "{about}");
        assert!(!about.contains("recent.log"), "{about}");
    }

    #[test]
    fn a_dated_log_longer_than_the_cap_over_its_last_days_gives_its_last_megabytes() {
        let dir = tempfile::tempdir().unwrap();
        let logs = dir.path().join("logs");
        std::fs::create_dir_all(&logs).unwrap();
        let text: String = (0..1000)
            .map(|i| format!("2026-12-02T10:00:00Z line {i:04}\n"))
            .collect();
        std::fs::write(logs.join("chauffeurd.log"), &text).unwrap();

        let path = write_zip(
            &logs,
            &dir.path().join("out"),
            "",
            "/Users/alice",
            &trim(2048, 100),
        )
        .unwrap();

        let entries = read_zip(&path);
        let lines: Vec<&str> = entries[0].1.lines().collect();
        assert!(
            lines[0].starts_with("[Chauffeur: all but the last 2 KB, though its last 3 days"),
            "{lines:?}"
        );
        assert_eq!(lines.last(), Some(&"2026-12-02T10:00:00Z line 0999"));
        assert!(entries[0].1.len() <= 2048 + 120);
    }

    fn trim(max: u64, max_undated: u64) -> Trim {
        Trim {
            since: "2026-11-30T09:00:00Z".parse().unwrap(),
            max,
            max_undated,
        }
    }
}
