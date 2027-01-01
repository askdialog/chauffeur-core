//! The Codex CLI chats run, and updating it from Chauffeur (`codex.status`, `codex.update`;
//! decided with Justin 2026-11-26, see docs/adr/update-codex-from-chauffeur.md). OpenAI offers a
//! new model only to a Codex recent enough for it: an older one leaves it out of its catalog, and
//! a chat on that model cannot start. `codex update` updates Codex the way it was installed (npm,
//! Homebrew, its own installer); the daemon runs it with the login shell's environment, the one
//! the sidecar runs `codex` with, so it updates that `codex`. A Codex npm installed that no longer
//! runs, an install cut short having dropped its binary, is reinstalled with npm
//! (`codex.reinstall`, see docs/adr/reinstall-a-broken-codex.md).

use std::collections::BTreeMap;
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use chauffeur_protocol::client::CodexCliStatus;
use chauffeur_protocol::events::RegistryEvent;
use chauffeur_protocol::model::AgentKind;
use tokio::process::Command;

use crate::procs::Lasting;
use crate::{Daemon, Error, Result};

/// npm's record of Codex's latest release: Codex publishes every release there.
const LATEST_URL: &str = "https://registry.npmjs.org/@openai/codex/latest";
/// How long the latest version read stays good.
const LATEST_TTL: Duration = Duration::from_secs(60 * 60);
/// `codex update` downloads a few hundred MB through npm or Homebrew.
const UPDATE_TIMEOUT: Duration = Duration::from_secs(15 * 60);
/// Lines of `codex update`'s output kept to say why it failed.
const OUTPUT_LINES: usize = 12;
/// What reinstalls a Codex npm installed.
const REINSTALL: &str = "npm install -g @openai/codex@latest";

pub struct CodexCli {
    http: reqwest::Client,
    /// Tests serve their own.
    latest_url: Mutex<String>,
    latest: tokio::sync::Mutex<Option<(Instant, Option<String>)>>,
    observed_version: tokio::sync::Mutex<Option<String>>,
    updating: Mutex<bool>,
    error: Mutex<Option<String>>,
}

impl Default for CodexCli {
    fn default() -> Self {
        CodexCli {
            http: reqwest::Client::new(),
            latest_url: Mutex::new(LATEST_URL.into()),
            latest: tokio::sync::Mutex::new(None),
            observed_version: Default::default(),
            updating: Mutex::new(false),
            error: Mutex::new(None),
        }
    }
}

/// Check at startup and hourly, even with no settings window open.
pub fn spawn(daemon: Arc<Daemon>) {
    tokio::spawn(async move {
        loop {
            daemon.codex_cli.check_for_update(&daemon).await;
            tokio::select! {
                _ = daemon.shutdown.cancelled() => return,
                _ = tokio::time::sleep(LATEST_TTL) => {}
            }
        }
    });
}

impl CodexCli {
    /// One scheduled check. Read the preference again after the network request in case
    /// the user disabled updates while it was pending.
    pub async fn check_for_update(&self, daemon: &Arc<Daemon>) {
        if !daemon.settings.get().codex_auto_update {
            return;
        }
        let (_, Some(installed)) = self.installed(daemon).await else {
            return;
        };
        if let Some(latest) = self.latest().await
            && older(&installed, &latest)
            && daemon.settings.get().codex_auto_update
            && let Err(error) = self.update(daemon).await
        {
            tracing::debug!(%error, "could not start automatic Codex update");
        }
    }

    /// Tests read the latest version from a server of their own.
    pub fn set_latest_url(&self, url: &str) {
        *self.latest_url.lock().unwrap() = url.into();
    }

    /// Read the executable when showing its status or listing its models: a terminal may have updated it.
    pub async fn installed(&self, daemon: &Arc<Daemon>) -> (Option<PathBuf>, Option<String>) {
        let mut observed = self.observed_version.lock().await;
        let env = daemon.shell_env.vars();
        let path = executable(&env);
        let version = match &path {
            Some(path) => version_of(path, &env).await,
            None => None,
        };
        if !*self.updating.lock().unwrap()
            && let Some(current) = &version
            && observed.as_ref() != Some(current)
        {
            let previous = observed.replace(current.clone());
            if previous.is_some() {
                Box::pin(Self::refresh_chats_and_models(daemon)).await;
            }
        }
        (path, version)
    }

    async fn refresh_chats_and_models(daemon: &Arc<Daemon>) {
        daemon.models.forget(AgentKind::Codex).await;
        daemon.chats.renew_sessions(AgentKind::Codex).await;
        daemon.events.registry(RegistryEvent::ModelsChanged);
    }

    pub async fn status(&self, daemon: &Arc<Daemon>) -> CodexCliStatus {
        let (path, version) = self.installed(daemon).await;
        CodexCliStatus {
            path: path.map(|path| path.display().to_string()),
            version,
            latest: self.latest().await,
            updating: *self.updating.lock().unwrap(),
            error: self.error.lock().unwrap().clone(),
        }
    }

    /// Starts `codex update`; `codex.status` follows it.
    pub async fn update(&self, daemon: &Arc<Daemon>) -> Result<CodexCliStatus> {
        let env = daemon.shell_env.vars();
        let path = executable(&env).ok_or_else(|| {
            Error::BadRequest("Codex is not installed: no `codex` on the login shell's PATH".into())
        })?;
        self.begin()?;
        let before = version_of(&path, &env).await;
        let task = daemon.clone();
        tokio::spawn(async move {
            let result = match run_update(&path, &env).await {
                Ok(()) => task.codex_cli.after("`codex update`", &env, true).await,
                Err(error) => Err(error),
            };
            task.codex_cli.finish(&task, before, result).await;
        });
        self.started(daemon).await
    }

    /// Whether Codex cannot run: no `codex` on the login shell's PATH, or one that fails
    /// `codex --version`, as an npm install cut short leaves it (npm drops the platform
    /// binary it could not download, an optional dependency, and still ends well).
    pub async fn broken(&self, daemon: &Arc<Daemon>) -> bool {
        let env = daemon.shell_env.vars();
        match executable(&env) {
            Some(path) => !runs(&path, &env).await,
            None => true,
        }
    }

    /// Starts `npm install -g @openai/codex@latest`, for a Codex npm installed that no longer
    /// runs; `codex.status` follows it. Refused when npm's global folder holds no Codex: it
    /// was installed another way, which Chauffeur does not guess.
    pub async fn reinstall(&self, daemon: &Arc<Daemon>) -> Result<CodexCliStatus> {
        let env = daemon.shell_env.vars();
        let npm = crate::github::find(&env, "npm")
            .ok_or_else(|| Error::BadRequest(not_from_npm("no `npm` on the login shell's PATH")))?;
        let root = npm_root(&npm, &env)
            .await
            .ok_or_else(|| Error::BadRequest(not_from_npm("`npm root -g` did not answer")))?;
        if !root.join("@openai/codex").is_dir() {
            return Err(Error::BadRequest(not_from_npm(
                "npm's global folder holds no Codex",
            )));
        }
        self.begin()?;
        let before = None;
        let task = daemon.clone();
        tokio::spawn(async move {
            let result = match run_reinstall(&npm, &env).await {
                Ok(()) => task.codex_cli.after(REINSTALL, &env, false).await,
                Err(error) => Err(error),
            };
            task.codex_cli.finish(&task, before, result).await;
        });
        self.started(daemon).await
    }

    /// One update or reinstall at a time.
    fn begin(&self) -> Result<()> {
        let mut updating = self.updating.lock().unwrap();
        if *updating {
            return Err(Error::Conflict("Codex is already being updated".into()));
        }
        *updating = true;
        *self.error.lock().unwrap() = None;
        Ok(())
    }

    async fn started(&self, daemon: &Arc<Daemon>) -> Result<CodexCliStatus> {
        let mut status = self.status(daemon).await;
        status.updating = true;
        Ok(status)
    }

    /// The Codex `what` left, once it ended well: one that runs, and when `latest` is asked,
    /// the latest published.
    async fn after(
        &self,
        what: &str,
        env: &BTreeMap<String, String>,
        latest: bool,
    ) -> std::result::Result<Option<String>, String> {
        let Some(path) = executable(env) else {
            return Err(format!(
                "{what} ended, but there is no `codex` on the login shell's PATH"
            ));
        };
        if !runs(&path, env).await {
            return Err(format!(
                "{what} ended, but `codex --version` fails: run `{REINSTALL}` in a terminal to see why"
            ));
        }
        let after = version_of(&path, env).await;
        if latest
            && let (Some(after), Some(latest)) = (&after, &self.latest().await)
            && older(after, latest)
        {
            return Err(format!(
                "{what} ended, but Codex is still {after} ({latest} is out)"
            ));
        }
        Ok(after)
    }

    async fn finish(
        &self,
        daemon: &Arc<Daemon>,
        before: Option<String>,
        result: std::result::Result<Option<String>, String>,
    ) {
        match result {
            Ok(after) => {
                tracing::info!(?before, ?after, "Codex updated");
                *self.observed_version.lock().await = after;
                Self::refresh_chats_and_models(daemon).await;
            }
            Err(error) => {
                tracing::warn!(%error, "could not update Codex");
                *self.error.lock().unwrap() = Some(error);
            }
        }
        *self.updating.lock().unwrap() = false;
    }

    /// The latest version published, read at most hourly; none when npm could not say.
    async fn latest(&self) -> Option<String> {
        let mut cached = self.latest.lock().await;
        if let Some((at, latest)) = cached.as_ref()
            && at.elapsed() < LATEST_TTL
        {
            return latest.clone();
        }
        let url = self.latest_url.lock().unwrap().clone();
        let read = async {
            let response = self
                .http
                .get(&url)
                .timeout(Duration::from_secs(5))
                .send()
                .await?
                .error_for_status()?;
            let body: serde_json::Value = response.json().await?;
            anyhow::Ok(body["version"].as_str().map(str::to_string))
        };
        let latest = match read.await {
            Ok(latest) => latest,
            Err(error) => {
                tracing::debug!(%error, "could not read Codex's latest version");
                None
            }
        };
        // A failure is asked again at the next status, not kept for an hour.
        if latest.is_some() {
            *cached = Some((Instant::now(), latest.clone()));
        }
        latest
    }
}

/// The `codex` the sidecar runs: the first on the login shell's PATH (its environment drops
/// `CHAUFFEUR_*`, so `CHAUFFEUR_CODEX_PATH` never reaches it from there).
fn executable(env: &BTreeMap<String, String>) -> Option<PathBuf> {
    crate::github::find(env, "codex")
}

/// `codex --version` → `0.167.0`.
async fn version_of(path: &PathBuf, env: &BTreeMap<String, String>) -> Option<String> {
    let output = version_output(path, env).await?;
    if !output.status.success() {
        return None;
    }
    parse_version(&String::from_utf8_lossy(&output.stdout))
}

/// `codex --version` ends well.
async fn runs(path: &PathBuf, env: &BTreeMap<String, String>) -> bool {
    version_output(path, env)
        .await
        .is_some_and(|output| output.status.success())
}

async fn version_output(
    path: &PathBuf,
    env: &BTreeMap<String, String>,
) -> Option<std::process::Output> {
    tokio::time::timeout(
        Duration::from_secs(10),
        Command::new(path)
            .arg("--version")
            .env_clear()
            .envs(env)
            .stdin(Stdio::null())
            .kill_on_drop(true)
            .output(),
    )
    .await
    .ok()?
    .ok()
}

/// npm's global `node_modules` (`npm root -g`).
async fn npm_root(npm: &PathBuf, env: &BTreeMap<String, String>) -> Option<PathBuf> {
    let output = tokio::time::timeout(
        Duration::from_secs(30),
        Command::new(npm)
            .args(["root", "-g"])
            .env_clear()
            .envs(env)
            .stdin(Stdio::null())
            .kill_on_drop(true)
            .output(),
    )
    .await
    .ok()?
    .ok()?;
    let root = String::from_utf8_lossy(&output.stdout).trim().to_string();
    (output.status.success() && !root.is_empty()).then(|| PathBuf::from(root))
}

/// Why Chauffeur cannot reinstall Codex, and how the user can.
fn not_from_npm(why: &str) -> String {
    format!(
        "Chauffeur reinstalls a Codex installed with npm only ({why}): reinstall Codex the way you installed it, with npm `{REINSTALL}`"
    )
}

/// The version in `codex-cli 0.167.0`.
fn parse_version(text: &str) -> Option<String> {
    text.split_whitespace()
        .find(|word| word.split('.').count() >= 2 && word.starts_with(|c: char| c.is_ascii_digit()))
        .map(str::to_string)
}

/// Whether version `a` comes before `b`, by their numbers (`0.99.0` before `0.167.0`).
fn older(a: &str, b: &str) -> bool {
    let numbers = |v: &str| -> Vec<u64> {
        v.split(['.', '-', '+'])
            .map_while(|part| part.parse().ok())
            .collect()
    };
    numbers(a) < numbers(b)
}

async fn run_update(
    path: &PathBuf,
    env: &BTreeMap<String, String>,
) -> std::result::Result<(), String> {
    run(path, &["update"], env, "`codex update`").await
}

async fn run_reinstall(
    npm: &PathBuf,
    env: &BTreeMap<String, String>,
) -> std::result::Result<(), String> {
    run(
        npm,
        &["install", "-g", "@openai/codex@latest"],
        env,
        &format!("`{REINSTALL}`"),
    )
    .await
}

/// Runs `program` in the background of an update, saying why it failed with the end of its
/// output.
async fn run(
    program: &PathBuf,
    args: &[&str],
    env: &BTreeMap<String, String>,
    what: &str,
) -> std::result::Result<(), String> {
    let child = Command::new(program)
        .args(args)
        .env_clear()
        .envs(env)
        // Codex's installer asks nothing then; nothing can answer a question anyway.
        .env("CODEX_NON_INTERACTIVE", "1")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .lasting()
        .spawn()
        .map_err(|error| format!("could not run {what}: {error}"))?;
    let output = tokio::time::timeout(UPDATE_TIMEOUT, child.wait_with_output())
        .await
        .map_err(|_| format!("{what} did not finish in 15 minutes"))?
        .map_err(|error| format!("{what} failed: {error}"))?;
    if output.status.success() {
        return Ok(());
    }
    let text = format!(
        "{}{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
    let lines: Vec<&str> = text
        .lines()
        .filter(|line| !line.trim().is_empty())
        .collect();
    let tail = lines[lines.len().saturating_sub(OUTPUT_LINES)..].join("\n");
    Err(format!("{what} failed ({}):\n{tail}", output.status))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_the_version_codex_prints() {
        assert_eq!(
            parse_version("codex-cli 0.167.0\n").as_deref(),
            Some("0.167.0")
        );
        assert_eq!(parse_version("codex-cli\n"), None);
    }

    #[test]
    fn compares_versions_by_their_numbers() {
        assert!(older("0.167.0", "0.172.0"));
        assert!(older("0.99.0", "0.167.0"));
        assert!(!older("0.172.0", "0.172.0"));
        assert!(!older("0.173.0", "0.172.0"));
        assert!(older("0.172.0-alpha.1", "0.172.1"));
    }
}
