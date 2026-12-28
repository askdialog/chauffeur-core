//! The agents' model catalogs, asked of the sidecar and cached: listing starts an agent process.

use std::collections::HashMap;
use std::sync::Arc;
use std::time::{Duration, Instant};

use chauffeur_protocol::client::ChildModelRule;
use chauffeur_protocol::model::{AgentKind, AgentModel, AgentModels, ChatInfo, LoadoutEntry};
use chauffeur_protocol::sidecar::{
    AgentModelsParams, AgentModelsResult, DelegateTier, SidecarCall,
};

use crate::usage::Spent;
use crate::{Daemon, Result};

const TTL: Duration = Duration::from_secs(60 * 60);
const LOADOUT_KEY: &str = "loadout";

/// How a chat's model was chosen: a sub-workspace's and a routine's run may have others to fall
/// back on.
#[derive(Default)]
pub(crate) enum ModelRoute {
    #[default]
    Ordinary,
    /// The first available of several, and what the chat says of it when it is not the first.
    Selected(Option<String>),
    /// None of them is: what the chat says.
    Unavailable(String),
}

/// The first of several models that can take new work.
pub(crate) struct Available {
    /// Its place among them.
    pub at: usize,
    /// Its name, as the user knows it.
    pub name: String,
    /// Why each one before it cannot: "Claude's weekly limit is reached".
    pub passed: Vec<String>,
}

/// What the user reads of a model used in place of the first one; none for the first.
pub(crate) fn used(name: &str, passed: &[String]) -> Option<String> {
    (!passed.is_empty()).then(|| format!("Used {name}: {}", passed.join(", ")))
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

    /// The first of `choices` that can take new work now, or why none can: not on the service of a
    /// `silent` agent. A failed catalog read is not proof that a model disappeared. The last usage
    /// reading is the same one delegate uses.
    pub(crate) async fn first_available(
        &self,
        daemon: &Arc<Daemon>,
        choices: &[LoadoutEntry],
        silent: &[AgentKind],
    ) -> std::result::Result<Available, Vec<String>> {
        // A CLI-only daemon may have no readings yet. A slow usage probe should
        // not block workspace creation for the full timeout of every agent.
        let usage = tokio::time::timeout(Duration::from_secs(5), daemon.usage.get(daemon, false));
        let (catalogs, _) = tokio::join!(self.list(daemon, false), Box::pin(usage));
        let mut passed = Vec::new();
        for (at, entry) in choices.iter().enumerate() {
            let catalog = catalogs.iter().find(|c| c.agent == entry.agent);
            let known = catalog.and_then(|c| known_model(&c.models, &entry.model));
            let local = crate::ollama::is_local(&entry.model);
            let spent = if local {
                daemon
                    .usage
                    .missing(entry.agent)
                    .map(|_| Spent::NotInstalled)
            } else {
                daemon.usage.spent(entry.agent)
            };
            let why = if let Some(spent) = spent {
                spent.said(entry.agent)
            } else if !local && silent.contains(&entry.agent) {
                format!("{}'s service does not answer", entry.agent.short_name())
            } else if !entry.model.is_empty()
                && known.is_none()
                && catalog.is_some_and(|c| c.error.is_none() || local)
            {
                not_offered(entry.agent, &entry.model)
            } else {
                let name = known.map_or_else(|| model_name(entry), |model| model.name.clone());
                return Ok(Available { at, name, passed });
            };
            // Two models of an agent share its limits: said once.
            if !passed.contains(&why) {
                passed.push(why);
            }
        }
        Err(passed)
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

/// An agent's model, by its catalog id before the one it resolves to; its default for an empty id.
fn known_model<'a>(catalog: &'a [AgentModel], id: &str) -> Option<&'a AgentModel> {
    if id.is_empty() {
        return catalog.iter().find(|m| m.is_default);
    }
    catalog
        .iter()
        .find(|m| m.id == id)
        .or_else(|| catalog.iter().find(|m| m.resolved.as_deref() == Some(id)))
}

/// How a model its agent's catalog does not name is named.
fn model_name(entry: &LoadoutEntry) -> String {
    match entry.model.as_str() {
        "" => format!("{}'s default model", entry.agent.short_name()),
        model => model.to_string(),
    }
}

/// Why a model its agent's catalog lacks cannot be used.
pub(crate) fn not_offered(agent: AgentKind, model: &str) -> String {
    format!("{} does not offer {model}", agent.short_name())
}

fn resolved_model<'a>(catalog: &'a [AgentModel], id: &'a str) -> &'a str {
    known_model(catalog, id).map_or(id, |m| m.resolved.as_deref().unwrap_or(&m.id))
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
