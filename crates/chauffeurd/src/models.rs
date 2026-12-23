//! The agents' model catalogs, asked of the sidecar and cached: listing starts an agent process.

use std::collections::HashMap;
use std::sync::Arc;
use std::time::{Duration, Instant};

use chauffeur_protocol::client::ChildModelRule;
use chauffeur_protocol::model::{AgentKind, AgentModel, AgentModels, ChatInfo, LoadoutEntry};
use chauffeur_protocol::sidecar::{
    AgentModelsParams, AgentModelsResult, DelegateTier, SidecarCall,
};

use crate::{Daemon, Result};

const TTL: Duration = Duration::from_secs(60 * 60);
const LOADOUT_KEY: &str = "loadout";

#[derive(Default)]
pub(crate) enum ChildRoute {
    #[default]
    Ordinary,
    Selected(Option<String>),
    Unavailable(String),
}

#[derive(Default)]
pub struct ModelCatalog {
    /// An old in-flight listing must finish before its cached result is discarded.
    codex_listing: tokio::sync::Mutex<()>,
    /// Successful listings only: a failure is retried on the next call.
    cache: tokio::sync::Mutex<HashMap<AgentKind, (Instant, Vec<AgentModel>)>>,
}

impl ModelCatalog {
    pub async fn list(&self, daemon: &Arc<Daemon>, refresh: bool) -> Vec<AgentModels> {
        // Each probe may also renew Codex sessions. Keep the three futures off the RPC task stack.
        let [claude, codex, vibe] =
            AgentKind::ALL.map(|agent| Box::pin(self.agent(daemon, agent, refresh)));
        let (claude, mut codex, vibe) = tokio::join!(claude, codex, vibe);
        // Read from disk at each call, never cached: a pull or a delete shows at once.
        codex.models.extend(daemon.ollama.agent_models());
        vec![claude, codex, vibe]
    }

    pub async fn child_rule<'a>(
        &self,
        daemon: &Arc<Daemon>,
        rules: &'a [ChildModelRule],
        chat: &ChatInfo,
    ) -> Option<&'a ChildModelRule> {
        let rules = rules.iter().filter(|rule| rule.parent_agent == chat.agent);
        let wide = rules.clone().find(|rule| rule.parent_model.is_none());
        let Some(model) = chat.model.as_deref() else {
            return wide;
        };
        let mut named = rules.filter(|rule| rule.parent_model.is_some());
        if let Some(exact) = named
            .clone()
            .find(|rule| rule.parent_model.as_deref() == Some(model))
        {
            return Some(exact);
        }
        if named.clone().next().is_none() {
            return wide;
        }
        let catalog = self.agent(daemon, chat.agent, false).await;
        let key = resolved_model(&catalog.models, model);
        named
            .find(|rule| {
                rule.parent_model
                    .as_deref()
                    .is_some_and(|id| resolved_model(&catalog.models, id) == key)
            })
            .or(wide)
    }

    /// Choose once before creating the chat. A failed catalog read is not proof
    /// that a model disappeared. The last usage reading is the same one delegate uses.
    pub(crate) async fn child_target(
        &self,
        daemon: &Arc<Daemon>,
        primary: LoadoutEntry,
        fallbacks: &[LoadoutEntry],
    ) -> (LoadoutEntry, ChildRoute) {
        // A CLI-only daemon may have no readings yet. A slow usage probe should
        // not block workspace creation for the full timeout of every agent.
        let usage = tokio::time::timeout(Duration::from_secs(5), daemon.usage.get(daemon, false));
        let (catalogs, _) = tokio::join!(self.list(daemon, false), Box::pin(usage));
        let mut skipped = Vec::new();
        for entry in std::iter::once(&primary).chain(fallbacks) {
            let name = format!(
                "{} / {}",
                crate::chats::agent_name(entry.agent),
                entry.model
            );
            let catalog = catalogs.iter().find(|c| c.agent == entry.agent);
            let why = if crate::ollama::is_local(&entry.model) {
                daemon.usage.missing(entry.agent)
            } else {
                daemon.usage.spent(entry.agent)
            };
            if let Some(reason) = why {
                skipped.push(format!("{name} {reason}"));
            } else if catalog.is_some_and(|c| {
                (c.error.is_none() || crate::ollama::is_local(&entry.model))
                    && !c
                        .models
                        .iter()
                        .any(|m| m.id == entry.model || m.resolved.as_deref() == Some(&entry.model))
            }) {
                skipped.push(format!("{name} is missing from the catalog"));
            } else {
                let notice = (!skipped.is_empty())
                    .then(|| format!("Using {name} because {}.", skipped.join(", ")));
                return (entry.clone(), ChildRoute::Selected(notice));
            }
        }
        let notice = format!(
            "No child model is available ({}). Choose another model and send the task again.",
            skipped.join(", ")
        );
        (primary, ChildRoute::Unavailable(notice))
    }

    /// The model a delegated chat of `tier` runs on: the newest of the tier's that `agent` offers,
    /// as an older `codex` is not given the latest and a chat on it fails at once. None for
    /// `default`, which follows the parent or the user's default.
    pub(crate) async fn tier_model(
        &self,
        daemon: &Arc<Daemon>,
        agent: AgentKind,
        tier: DelegateTier,
    ) -> Option<&'static str> {
        let models = tier_models(agent, tier);
        let newest = models.first().copied();
        if models.len() < 2 {
            return newest;
        }
        let catalog = self.agent(daemon, agent, false).await;
        let offered = |id: &&str| catalog.models.iter().any(|known| known.id == *id);
        models.iter().copied().find(offered).or(newest)
    }

    /// Drops `agent`'s cached catalog: its CLI changed, and its next listing asks it again.
    pub async fn forget(&self, agent: AgentKind) {
        let _listing = self.codex_listing.lock().await;
        self.cache.lock().await.remove(&agent);
    }

    async fn agent(&self, daemon: &Arc<Daemon>, agent: AgentKind, refresh: bool) -> AgentModels {
        let _codex_listing = if agent == AgentKind::Codex {
            daemon.codex_cli.installed(daemon).await;
            Some(self.codex_listing.lock().await)
        } else {
            None
        };
        if !refresh
            && let Some((at, models)) = self.cache.lock().await.get(&agent)
            && at.elapsed() < TTL
        {
            return AgentModels {
                agent,
                models: models.clone(),
                error: None,
            };
        }
        let listed = daemon
            .chats
            .sidecar
            .call(SidecarCall::AgentModels(AgentModelsParams { agent }))
            .await
            .and_then(|value| Ok(serde_json::from_value::<AgentModelsResult>(value)?));
        match listed {
            Ok(result) => {
                self.cache
                    .lock()
                    .await
                    .insert(agent, (Instant::now(), result.models.clone()));
                AgentModels {
                    agent,
                    models: result.models,
                    error: None,
                }
            }
            Err(error) => {
                tracing::warn!(%error, agent = agent.as_str(), "could not list the agent's models");
                AgentModels {
                    agent,
                    models: Vec::new(),
                    error: Some(format!("{error:#}")),
                }
            }
        }
    }
}

/// The model picker looks up the catalog id before looking up its resolved id.
fn resolved_model<'a>(catalog: &'a [AgentModel], id: &'a str) -> &'a str {
    catalog
        .iter()
        .find(|m| m.id == id)
        .or_else(|| catalog.iter().find(|m| m.resolved.as_deref() == Some(id)))
        .map_or(id, |m| m.resolved.as_deref().unwrap_or(&m.id))
}

/// The models of a tier, by their id in the agent's catalog, the newest first. Kept by hand: the
/// `release` skill checks it against `chauffeur models`. No tier picks Fable: it runs only when the
/// user names it.
fn tier_models(agent: AgentKind, tier: DelegateTier) -> &'static [&'static str] {
    match (agent, tier) {
        (_, DelegateTier::Default) => &[],
        (AgentKind::Claude, DelegateTier::Fast) => &["haiku"],
        (AgentKind::Claude, DelegateTier::Strongest) => &["opus"],
        (AgentKind::Codex, DelegateTier::Fast) => &["gpt-6-luna"],
        (AgentKind::Codex, DelegateTier::Strongest) => &["gpt-6.3-astra", "gpt-6.2-astra"],
        (AgentKind::Vibe, DelegateTier::Fast) => &["zai-glm-5-3-flash"],
        (AgentKind::Vibe, DelegateTier::Strongest) => &["mistral-large-4-0"],
    }
}

/// The user's favorite model settings; empty until the user picks some.
pub fn loadout(daemon: &Daemon) -> Result<Vec<LoadoutEntry>> {
    Ok(match daemon.store.kv_get(LOADOUT_KEY)? {
        Some(json) => serde_json::from_str(&json).unwrap_or_default(),
        None => Vec::new(),
    })
}

pub fn set_loadout(daemon: &Daemon, entries: &[LoadoutEntry]) -> Result<()> {
    daemon
        .store
        .kv_set(LOADOUT_KEY, &serde_json::to_string(entries)?)
}
