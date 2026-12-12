//! Debug mode (docs/adr/debug-mode-and-logs-export.md): until `debug_until`, the daemon and the
//! sidecar log at `debug` level and the daemon appends a resource snapshot to
//! `logs/resources.log` every 5 minutes. It turns itself off when that time passes, a daemon
//! restart included, since only the time is stored. `CHAUFFEUR_LOG` and `CHAUFFEUR_SIDECAR_LOG`,
//! when set in the daemon's environment, keep their levels whatever the mode.

use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use chauffeur_protocol::sidecar::{SetLogLevelParams, SidecarCall, SidecarLogLevel};
use chrono::{DateTime, FixedOffset, Utc};
use tracing_subscriber::{EnvFilter, Registry, reload};

use crate::Daemon;
use crate::settings::UserSettings;

/// How long debug mode stays on once turned on.
pub const LENGTH: chrono::TimeDelta = chrono::TimeDelta::hours(24);
const SNAPSHOT_EVERY: Duration = Duration::from_secs(5 * 60);
/// How often the mode is checked against the settings and the clock: a change by hand in
/// `settings.toml`, or the end of the 24 hours, applies within this.
const CHECK_EVERY: Duration = Duration::from_secs(5);
const NORMAL_FILTER: &str = "info";
/// Chauffeur's own crates at `debug`: their dependencies' (HTTP, TLS, WebSocket) would bury them.
const DEBUG_FILTER: &str = "info,chauffeur=debug";

static LOG_FILTER: OnceLock<reload::Handle<EnvFilter, Registry>> = OnceLock::new();

/// The daemon's log filter, set up once at its start: `CHAUFFEUR_LOG` when set, which debug mode
/// leaves alone; else `info`, which debug mode switches to `debug` and back.
pub fn log_filter() -> reload::Layer<EnvFilter, Registry> {
    if let Ok(filter) = EnvFilter::try_from_env("CHAUFFEUR_LOG") {
        return reload::Layer::new(filter).0;
    }
    let (layer, handle) = reload::Layer::new(EnvFilter::new(NORMAL_FILTER));
    let _ = LOG_FILTER.set(handle);
    layer
}

/// When debug mode ends, while it is on.
pub fn until(settings: &UserSettings, now: DateTime<Utc>) -> Option<DateTime<FixedOffset>> {
    settings.debug_until.filter(|until| *until > now)
}

/// The sidecar's log level: `CHAUFFEUR_SIDECAR_LOG` of the daemon's environment when set (the
/// sidecar does not inherit it), else as debug mode says.
pub fn sidecar_level(settings: &UserSettings) -> SidecarLogLevel {
    sidecar_override().unwrap_or(if until(settings, Utc::now()).is_some() {
        SidecarLogLevel::Debug
    } else {
        SidecarLogLevel::Info
    })
}

fn sidecar_override() -> Option<SidecarLogLevel> {
    serde_json::from_value(std::env::var("CHAUFFEUR_SIDECAR_LOG").ok()?.into()).ok()
}

/// The mode as last applied, and the last snapshot.
#[derive(Default)]
pub struct DebugMode {
    applied: Mutex<Option<bool>>,
    last_snapshot: Mutex<Option<Instant>>,
}

impl DebugMode {
    /// Applies the mode the settings say now, when it changed, and writes a snapshot when one is
    /// due. Called every few seconds, and at once by `settings.set`.
    pub async fn sync(&self, daemon: &Daemon) {
        let until = until(&daemon.settings.get(), Utc::now());
        let on = until.is_some();
        let before = self.applied.lock().unwrap().replace(on);
        // Off at the daemon's start is the usual state: nothing to apply nor to say.
        if before != Some(on) && (on || before.is_some()) {
            if let Some(handle) = LOG_FILTER.get()
                && let Err(error) = handle.reload(EnvFilter::new(if on {
                    DEBUG_FILTER
                } else {
                    NORMAL_FILTER
                }))
            {
                tracing::warn!(%error, "could not change the daemon's log level");
            }
            match until {
                Some(until) => tracing::info!(%until, "debug mode on"),
                None => tracing::info!("debug mode off"),
            }
            if sidecar_override().is_none() && daemon.chats.sidecar.is_running().await {
                let level = sidecar_level(&daemon.settings.get());
                if let Err(error) = daemon
                    .chats
                    .sidecar
                    .call(SidecarCall::SetLogLevel(SetLogLevelParams { level }))
                    .await
                {
                    tracing::warn!(%error, "could not change the sidecar's log level");
                }
            }
        }
        if !on {
            *self.last_snapshot.lock().unwrap() = None;
            return;
        }
        {
            let mut last = self.last_snapshot.lock().unwrap();
            if last.is_some_and(|at| at.elapsed() < SNAPSHOT_EVERY) {
                return;
            }
            *last = Some(Instant::now());
        }
        let snapshot = crate::resource_snapshot::take(daemon).await;
        if let Err(error) = append(daemon, &snapshot) {
            tracing::warn!(%error, "could not write a resource snapshot");
        }
    }
}

/// Appends a line to `logs/resources.log` (the memory guard's checks too, while debug mode is
/// on).
pub(crate) fn append(daemon: &Daemon, entry: &impl serde::Serialize) -> std::io::Result<()> {
    use std::io::Write;
    let mut line = serde_json::to_string(entry).expect("resource lines serialize");
    line.push('\n');
    crate::paths::open_private_log(&daemon.paths.logs_dir.join("resources.log"))?
        .write_all(line.as_bytes())
}

/// Keeps the mode in line with the settings and the clock until the daemon stops.
pub fn spawn(daemon: Arc<Daemon>) {
    tokio::spawn(async move {
        loop {
            daemon.debug_mode.sync(&daemon).await;
            tokio::select! {
                _ = daemon.shutdown.cancelled() => return,
                _ = tokio::time::sleep(CHECK_EVERY) => {}
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn daemon(settings: &str) -> (tempfile::TempDir, Arc<Daemon>) {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let paths = crate::paths::Paths::new(
            root.join("home"),
            root.join("workspaces"),
            root.join("repos"),
        );
        paths.ensure().unwrap();
        std::fs::write(
            &paths.settings,
            format!("linear_enabled = false\n{settings}"),
        )
        .unwrap();
        (dir, Daemon::open(paths).unwrap())
    }

    fn resources(daemon: &Daemon) -> Vec<serde_json::Value> {
        std::fs::read_to_string(daemon.paths.logs_dir.join("resources.log"))
            .unwrap_or_default()
            .lines()
            .map(|line| serde_json::from_str(line).unwrap())
            .collect()
    }

    #[test]
    fn the_debug_filter_lets_chauffeurs_debug_lines_through_and_not_its_dependencies() {
        use std::io::Write;
        use tracing_subscriber::layer::SubscriberExt;
        #[derive(Clone, Default)]
        struct Buffer(Arc<Mutex<Vec<u8>>>);
        impl Write for Buffer {
            fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
                self.0.lock().unwrap().extend_from_slice(bytes);
                Ok(bytes.len())
            }
            fn flush(&mut self) -> std::io::Result<()> {
                Ok(())
            }
        }
        let buffer = Buffer::default();
        let writer = buffer.clone();
        let (filter, handle) = reload::Layer::new(EnvFilter::new(NORMAL_FILTER));
        let subscriber = tracing_subscriber::registry().with(filter).with(
            tracing_subscriber::fmt::layer()
                .with_ansi(false)
                .with_writer(move || writer.clone()),
        );
        tracing::subscriber::with_default(subscriber, || {
            tracing::debug!(target: "chauffeurd::chats", "before");
            handle.reload(EnvFilter::new(DEBUG_FILTER)).unwrap();
            tracing::debug!(target: "chauffeurd::chats", "during");
            tracing::debug!(target: "hyper::proto", "noise");
            handle.reload(EnvFilter::new(NORMAL_FILTER)).unwrap();
            tracing::debug!(target: "chauffeurd::chats", "after");
        });
        let text = String::from_utf8(buffer.0.lock().unwrap().clone()).unwrap();
        assert!(text.contains("during"), "{text}");
        for absent in ["before", "noise", "after"] {
            assert!(!text.contains(absent), "{absent} in {text}");
        }
    }

    #[tokio::test]
    async fn turning_debug_mode_on_stores_its_end_24_hours_ahead_and_off_removes_it() {
        let (_dir, d) = daemon("");
        let update = |on| chauffeur_protocol::client::SettingsUpdate {
            debug_mode: Some(on),
            ..Default::default()
        };
        let shown = crate::preferences::set(&d, update(true)).await.unwrap();
        let until = DateTime::parse_from_rfc3339(&shown.debug_until.unwrap()).unwrap();
        let ahead = until.with_timezone(&Utc) - Utc::now();
        assert!(
            ahead > LENGTH - chrono::TimeDelta::minutes(1) && ahead <= LENGTH,
            "{ahead}"
        );
        assert!(
            std::fs::read_to_string(&d.paths.settings)
                .unwrap()
                .contains("debug_until = ")
        );
        assert_eq!(resources(&d).len(), 1, "a first snapshot as it turns on");

        let shown = crate::preferences::set(&d, update(false)).await.unwrap();
        assert_eq!(shown.debug_until, None);
        assert!(
            !std::fs::read_to_string(&d.paths.settings)
                .unwrap()
                .contains("debug_until")
        );
    }

    #[test]
    fn debug_mode_is_on_only_until_its_end() {
        let now = Utc::now();
        let mut settings = UserSettings::default();
        assert_eq!(until(&settings, now), None);
        settings.debug_until = Some((now + LENGTH).fixed_offset());
        assert!(until(&settings, now).is_some());
        assert_eq!(until(&settings, now + LENGTH), None);
    }

    #[tokio::test]
    async fn snapshots_are_written_while_on_and_never_when_off() {
        let (_dir, d) = daemon("");
        d.debug_mode.sync(&d).await;
        assert!(resources(&d).is_empty());

        let (_dir, d) = daemon(&format!(
            "debug_until = \"{}\"\n",
            (Utc::now() + LENGTH).to_rfc3339()
        ));
        d.debug_mode.sync(&d).await;
        d.debug_mode.sync(&d).await;
        let lines = resources(&d);
        assert_eq!(lines.len(), 1, "one snapshot per 5 minutes: {lines:?}");
        assert!(lines[0]["tree"]["processes"].as_u64().unwrap() >= 1);
        assert!(lines[0]["agents"].is_array() && lines[0]["sessions"].is_array());
    }

    #[tokio::test]
    async fn a_debug_mode_past_its_end_writes_nothing() {
        let (_dir, d) = daemon(&format!(
            "debug_until = \"{}\"\n",
            (Utc::now() - chrono::TimeDelta::minutes(1)).to_rfc3339()
        ));
        d.debug_mode.sync(&d).await;
        assert!(resources(&d).is_empty());
    }
}
