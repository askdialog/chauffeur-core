//! What is left of each agent's plan limits: the sidecar asks the agents' own CLIs (which keep
//! their login fresh), the daemon keeps a reading a few minutes and reads again after a turn.
//! The same reading tells whether each CLI is logged in; a chat whose agent refused its
//! credentials says it sooner. A signed-out or missing agent is read again at every ask, so
//! that a login or an install made anywhere (the app, a terminal) shows at once.

use std::collections::HashMap;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use chauffeur_protocol::client::AgentUsage;
use chauffeur_protocol::events::RegistryEvent;
use chauffeur_protocol::model::{AccountStatus, AgentKind};
use chauffeur_protocol::sidecar::{
    AgentLoginCodeParams, AgentLoginEndedParams, AgentLoginResult, AgentLoginStartParams,
    AgentModelsParams, AgentUsageResult, SidecarCall,
};

use crate::{Daemon, Result};

/// How long a reading is shown before it is read again.
const FRESH: Duration = Duration::from_secs(300);
/// An agent that does not answer in this time is reported, not waited for.
const READ_TIMEOUT: Duration = Duration::from_secs(30);
pub(crate) const AGENTS: [AgentKind; 3] = AgentKind::ALL;
/// A plan window used this far leaves no room for a delegated chat's task.
const SPENT_PERCENT: f64 = 95.0;

/// Why an agent can take no new work now, as its last reading says.
#[derive(Clone, Debug, PartialEq)]
pub enum Spent {
    NotInstalled,
    SignedOut,
    /// A window of its plan (`5h`, `7d`) is used up to `SPENT_PERCENT`: which one, how far.
    Limit(String, f64),
}

/// What follows the agent's name: "has used 97% of its 5h limit".
impl std::fmt::Display for Spent {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::NotInstalled => f.write_str("is not installed"),
            Self::SignedOut => f.write_str("is signed out"),
            Self::Limit(label, percent) => {
                write!(f, "has used {percent:.0}% of its {label} limit")
            }
        }
    }
}

impl Spent {
    /// A sentence that stays the same while it lasts, no figure in it: "Claude's weekly limit is
    /// reached".
    pub fn said(&self, agent: AgentKind) -> String {
        let name = agent.short_name();
        let Self::Limit(label, percent) = self else {
            return format!("{name} {self}");
        };
        let limit = match label.as_str() {
            "5h" => "5-hour limit",
            "7d" => "weekly limit",
            "month" => "monthly limit",
            _ => "usage limit",
        };
        let nearly = if *percent < 100.0 { "nearly " } else { "" };
        format!("{name}'s {limit} is {nearly}reached")
    }
}

#[derive(Default)]
pub struct Usage {
    entries: Mutex<HashMap<AgentKind, Entry>>,
    /// One reading at a time: clients asking meanwhile get it too.
    reading: tokio::sync::Mutex<()>,
}

/// How an agent is signed out.
pub(crate) struct SignedOut {
    pub why: String,
    /// It has a login, which its service refuses.
    pub expired: bool,
}

#[derive(Default, Clone)]
struct Entry {
    last: Option<(AgentUsageResult, String)>,
    error: Option<String>,
    /// When `error` was set, RFC 3339.
    failed_at: Option<String>,
    read: Option<Instant>,
    /// A turn ended since: the limits moved.
    stale: bool,
    account: AccountStatus,
    account_error: Option<String>,
    /// Signed out by its service, which refuses the login it still has.
    expired: bool,
    /// The agent's CLI is not installed, as the last read said: why.
    missing: Option<String>,
}

impl Usage {
    /// An agent of this kind finished a turn: its limits are read again on the next ask.
    pub fn turn_ended(&self, agent: AgentKind) {
        self.entries.lock().unwrap().entry(agent).or_default().stale = true;
    }

    /// A chat's agent refused its credentials: signed out until a read or a login says otherwise.
    pub fn account_lost(&self, daemon: &Daemon, agent: AgentKind, message: String) {
        let refused = SignedOut {
            why: message,
            expired: true,
        };
        self.set_account(daemon, agent, AccountStatus::SignedOut, Some(refused));
    }

    /// Why the agent's CLI is not installed here, as the last read said; none when it is.
    pub fn missing(&self, agent: AgentKind) -> Option<String> {
        self.entries.lock().unwrap().get(&agent)?.missing.clone()
    }

    /// Why `agent` cannot take new work now, from the last reading (never read again here): it is
    /// not installed, signed out, or one of its plan's own windows (`5h`, `7d`, not a model's) is
    /// used up to `SPENT_PERCENT` and not reset yet. None when it can, or nothing is known.
    pub fn spent(&self, agent: AgentKind) -> Option<Spent> {
        let entries = self.entries.lock().unwrap();
        let entry = entries.get(&agent)?;
        if entry.missing.is_some() {
            return Some(Spent::NotInstalled);
        }
        if entry.account == AccountStatus::SignedOut {
            return Some(Spent::SignedOut);
        }
        let (reading, _) = entry.last.as_ref()?;
        let now = chrono::Utc::now();
        reading
            .windows
            .iter()
            .filter(|window| !window.label.contains(' ') && window.used_percent >= SPENT_PERCENT)
            .find(|window| {
                window.resets_at.as_deref().is_none_or(|at| {
                    chrono::DateTime::parse_from_rfc3339(at).is_ok_and(|at| at > now)
                })
            })
            .map(|window| Spent::Limit(window.label.clone(), window.used_percent))
    }

    /// Starts logging an agent's CLI in; the sidecar reports the end with `agent.login_ended`.
    /// Headless, for a browser on another machine: a flow whose page needs no callback here.
    pub async fn login(
        &self,
        daemon: &Daemon,
        agent: AgentKind,
        headless: bool,
    ) -> Result<AgentLoginResult> {
        let value = daemon
            .chats
            .sidecar
            .call(SidecarCall::AgentLogin(AgentLoginStartParams {
                agent,
                headless,
            }))
            .await?;
        Ok(serde_json::from_value(value)?)
    }

    /// Passes the code a headless login's page showed on to the agent's CLI. Never logged.
    pub async fn login_code(&self, daemon: &Daemon, params: AgentLoginCodeParams) -> Result<()> {
        daemon
            .chats
            .sidecar
            .call(SidecarCall::AgentLoginCode(params))
            .await?;
        Ok(())
    }

    pub async fn login_cancel(&self, daemon: &Daemon, agent: AgentKind) -> Result<()> {
        daemon
            .chats
            .sidecar
            .call(SidecarCall::AgentLoginCancel(AgentModelsParams { agent }))
            .await?;
        Ok(())
    }

    /// A login ended. A completed one signs the agent in; either way the next ask reads it again,
    /// which confirms it (clients ask on `account_changed`).
    pub fn login_ended(&self, daemon: &Daemon, ended: AgentLoginEndedParams) {
        self.entries
            .lock()
            .unwrap()
            .entry(ended.agent)
            .or_default()
            .stale = true;
        if ended.success {
            self.set_account(daemon, ended.agent, AccountStatus::SignedIn, None);
        } else {
            tracing::info!(agent = ?ended.agent, error = ?ended.error, "agent login did not complete");
        }
        daemon.events.registry(RegistryEvent::LoginEnded {
            agent: ended.agent,
            worker: None,
            success: ended.success,
            error: ended.error,
        });
    }

    /// Records whether an agent is logged in, and tells clients when it changed.
    pub(crate) fn set_account(
        &self,
        daemon: &Daemon,
        agent: AgentKind,
        account: AccountStatus,
        signed_out: Option<SignedOut>,
    ) {
        let expired = signed_out.as_ref().is_some_and(|out| out.expired);
        let error = signed_out.map(|out| out.why);
        let changed = {
            let mut entries = self.entries.lock().unwrap();
            let entry = entries.entry(agent).or_default();
            let changed = entry.account != account;
            entry.account = account;
            entry.account_error = error.clone();
            entry.expired = expired;
            changed
        };
        // Unknown is no news: the last word stands until a read says otherwise.
        if changed && account != AccountStatus::Unknown {
            daemon.events.registry(RegistryEvent::AccountChanged {
                agent,
                account,
                error,
            });
        }
    }

    pub async fn get(&self, daemon: &Daemon, refresh: bool) -> Vec<AgentUsage> {
        let _reading = self.reading.lock().await;
        for agent in AGENTS {
            let due = {
                let entries = self.entries.lock().unwrap();
                let entry = entries.get(&agent);
                refresh
                    || entry.is_none_or(|e| {
                        e.stale
                            || e.missing.is_some()
                            || e.account == AccountStatus::SignedOut
                            || e.read.is_none_or(|at| at.elapsed() >= FRESH)
                    })
            };
            if !due {
                continue;
            }
            let answer = tokio::time::timeout(
                READ_TIMEOUT,
                daemon
                    .chats
                    .sidecar
                    .call(SidecarCall::AgentUsage(AgentModelsParams { agent })),
            )
            .await;
            let reading = match answer {
                Ok(Ok(value)) => serde_json::from_value::<AgentUsageResult>(value)
                    .map_err(|error| error.to_string()),
                Ok(Err(error)) => Err(error.to_string()),
                Err(_) => Err(format!("no answer after {} s", READ_TIMEOUT.as_secs())),
            };
            let account = {
                let mut entries = self.entries.lock().unwrap();
                let entry = entries.entry(agent).or_default();
                entry.read = Some(Instant::now());
                entry.stale = false;
                if let Ok(result) = &reading {
                    entry.missing = result.not_installed.clone();
                }
                match reading {
                    // Not installed: nothing to sign in to, no limits to show.
                    Ok(AgentUsageResult {
                        not_installed: Some(_),
                        ..
                    }) => {
                        entry.last = None;
                        entry.error = None;
                        entry.failed_at = None;
                        None
                    }
                    // Signed out: the last limits read stay, behind the login to redo.
                    Ok(AgentUsageResult {
                        signed_out: Some(why),
                        expired,
                        ..
                    }) => {
                        entry.error = None;
                        entry.failed_at = None;
                        Some((AccountStatus::SignedOut, Some(SignedOut { why, expired })))
                    }
                    Ok(result) => {
                        entry.last = Some((result, crate::store::now()));
                        entry.error = None;
                        entry.failed_at = None;
                        Some((AccountStatus::SignedIn, None))
                    }
                    // A failed read says nothing of the login: what was known stands.
                    Err(error) => {
                        tracing::debug!(%error, ?agent, "could not read the plan's usage");
                        entry.error = Some(error);
                        entry.failed_at = Some(crate::store::now());
                        None
                    }
                }
            };
            if let Some((account, signed_out)) = account {
                self.set_account(daemon, agent, account, signed_out);
            }
        }
        let ran = AGENTS.map(|agent| daemon.store.has_chats_of(agent).unwrap_or(true));
        let default = crate::chats::default_choice(daemon).map(|choice| choice.agent);
        // Before the first chat, nothing is in use: the first launch says what to sign in to.
        let next = default.ok().filter(|_| ran.contains(&true));
        let entries = self.entries.lock().unwrap();
        AGENTS
            .iter()
            .zip(ran)
            .map(|(agent, ran)| {
                let entry = entries.get(agent).cloned().unwrap_or_default();
                let (plan, windows, extra_usage, reset_credits, read_at) = match entry.last {
                    Some((result, at)) => (
                        result.plan,
                        result.windows,
                        result.extra_usage,
                        result.reset_credits,
                        Some(at),
                    ),
                    None => (None, Vec::new(), None, None, None),
                };
                AgentUsage {
                    agent: *agent,
                    plan,
                    windows,
                    error: entry.error,
                    read_at,
                    failed_at: entry.failed_at,
                    extra_usage,
                    reset_credits,
                    account: entry.account,
                    account_error: entry.account_error,
                    expired: entry.expired,
                    not_installed: entry.missing,
                    used: ran || next == Some(*agent),
                }
            })
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn why_an_agent_takes_no_work_is_said_in_plain_words() {
        for (agent, spent, said) in [
            (
                AgentKind::Claude,
                ("7d", 100.0),
                "Claude's weekly limit is reached",
            ),
            (
                AgentKind::Codex,
                ("5h", 96.4),
                "Codex's 5-hour limit is nearly reached",
            ),
            (
                AgentKind::Vibe,
                ("month", 104.0),
                "Vibe's monthly limit is reached",
            ),
            (
                AgentKind::Codex,
                ("30d", 100.0),
                "Codex's usage limit is reached",
            ),
        ] {
            assert_eq!(Spent::Limit(spent.0.into(), spent.1).said(agent), said);
        }
        assert_eq!(
            Spent::SignedOut.said(AgentKind::Claude),
            "Claude is signed out"
        );
        assert_eq!(
            Spent::NotInstalled.said(AgentKind::Vibe),
            "Vibe is not installed"
        );
    }
}
