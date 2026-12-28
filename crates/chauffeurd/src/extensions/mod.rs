//! Official runtime registrations. Core owns activation and admission, while the distribution
//! supplies implementations built against these services; catalogue metadata never loads code.
use crate::{Daemon, Error, Result, paths::Paths, store::Store};
use chauffeur_protocol::client::{ClientCall, ClientMethod};
use chauffeur_protocol::events::RegistryEvent;
use chauffeur_protocol::extensions::{
    ExtensionAskParams, ExtensionAskResult, ExtensionId, ExtensionInfo, ExtensionSetParams,
};
use chauffeur_protocol::model::AgentKind;
use chauffeur_protocol::sidecar::{AgentAskParams, AgentAskResult, SidecarCall};
use futures_util::future::BoxFuture;
use serde_json::Value;
use std::{
    any::Any,
    sync::{Arc, Weak},
    time::Duration,
};
use tokio::sync::RwLock;

pub mod assets;
mod download;
pub mod managed;
pub mod packages;
pub mod process;
pub mod services;
pub mod storage;
pub mod web;

pub trait Runtime: Any + Send + Sync {
    fn as_any(&self) -> &dyn Any;
    fn dispatch<'a>(
        &'a self,
        daemon: &'a Arc<Daemon>,
        call: ClientCall,
    ) -> BoxFuture<'a, Result<Value>>;
    fn resume(&self) {}
    fn identity_changed(&self) {}
    fn activation_changed(&self) {}
    fn package_info(&self) -> Option<chauffeur_protocol::extensions::ExtensionPackageInfo> {
        None
    }
    fn busy(&self) -> bool {
        false
    }
    fn activation_lease(&self) -> Result<Option<Box<dyn Send>>> {
        Ok(None)
    }
    fn version(&self) -> Option<String> {
        None
    }
    fn viewer(&self, _daemon: &Arc<Daemon>) -> Option<Box<dyn Send>> {
        None
    }
}

pub type BuildRuntime = dyn Fn(Weak<Daemon>, &Paths, Store) -> Arc<dyn Runtime> + Send + Sync;

pub struct Registration {
    pub id: ExtensionId,
    pub name: &'static str,
    pub description: &'static str,
    pub version: &'static str,
    pub capabilities: &'static [&'static str],
    pub build: Arc<BuildRuntime>,
}

struct Entry {
    registration: Registration,
    runtime: Arc<dyn Runtime>,
    gate: RwLock<()>,
}

pub struct Extensions {
    entries: Vec<Entry>,
}

pub fn validate(registrations: &[Registration]) -> anyhow::Result<()> {
    for (index, registration) in registrations.iter().enumerate() {
        anyhow::ensure!(
            !registrations[..index]
                .iter()
                .any(|other| other.id == registration.id),
            "extension {:?} is registered twice",
            registration.id
        );
    }
    Ok(())
}

/// How long the user's agent has to answer an extension, the user waiting.
const ASK_TIMEOUT: Duration = Duration::from_secs(120);
/// What an extension may have it read at most, about 100,000 tokens.
const MAX_ASK_BYTES: usize = 400_000;

/// Whether an extension may put questions to the user's agent, on their plan: said to the user in
/// its `capabilities`, and given by Core, never by the package.
fn may_ask(id: ExtensionId) -> bool {
    id == ExtensionId::Database
}

fn key(id: ExtensionId) -> &'static str {
    match id {
        ExtensionId::Database => "extension_database_enabled",
        ExtensionId::Office => "extension_office_enabled",
        ExtensionId::LinearMap => "extension_linear_map_enabled",
    }
}

fn name(id: ExtensionId) -> &'static str {
    match id {
        ExtensionId::Database => "Database",
        ExtensionId::Office => "Office",
        ExtensionId::LinearMap => "Linear Map",
    }
}

/// Existing installations keep registered extensions until their owner chooses otherwise.
pub fn enabled(daemon: &Daemon, id: ExtensionId) -> Result<bool> {
    Ok(daemon.extensions.entry(id).is_some()
        && daemon.store.kv_get(key(id))?.as_deref() != Some("false"))
}

fn require_enabled(daemon: &Daemon, id: ExtensionId) -> Result<()> {
    if enabled(daemon, id)? {
        return Ok(());
    }
    Err(Error::Unavailable(format!(
        "{} is disabled; enable it from Extensions, at the foot of the sidebar",
        name(id)
    )))
}

pub fn list(daemon: &Daemon) -> Result<Vec<ExtensionInfo>> {
    daemon
        .extensions
        .entries
        .iter()
        .map(|entry| {
            let registration = &entry.registration;
            Ok(ExtensionInfo {
                id: registration.id,
                name: registration.name.into(),
                description: registration.description.into(),
                publisher: "Chauffeur".into(),
                version: entry
                    .runtime
                    .version()
                    .unwrap_or_else(|| registration.version.into()),
                enabled: enabled(daemon, registration.id)?,
                capabilities: registration
                    .capabilities
                    .iter()
                    .map(|s| String::from(*s))
                    .collect(),
                package: entry.runtime.package_info(),
            })
        })
        .collect()
}

impl Extensions {
    fn managed(&self, id: ExtensionId) -> Result<&managed::Managed> {
        self.get(id).ok_or_else(|| {
            Error::Unavailable(format!(
                "{} does not support independent packages in this build; update Chauffeur",
                name(id)
            ))
        })
    }

    pub fn configure(
        &self,
        daemon: &Arc<Daemon>,
        params: chauffeur_protocol::extensions::ExtensionConfigureParams,
    ) -> Result<Vec<ExtensionInfo>> {
        self.managed(params.id)?.configure(params.auto_update)?;
        list(daemon)
    }

    pub fn manage(
        &self,
        daemon: &Arc<Daemon>,
        params: chauffeur_protocol::extensions::ExtensionManageParams,
    ) -> Result<Vec<ExtensionInfo>> {
        self.managed(params.id)?.manage(params.command)?;
        list(daemon)
    }

    pub fn watch(&self, id: ExtensionId) -> Result<Box<dyn Send>> {
        self.managed(id)?.watch()
    }

    pub fn asset(
        &self,
        id: ExtensionId,
        revision: &str,
        nonce: &str,
    ) -> Option<assets::VerifiedRevision> {
        self.get::<managed::Managed>(id)?.asset(revision, nonce)
    }

    pub async fn call(
        &self,
        params: chauffeur_protocol::extensions::ExtensionCallParams,
    ) -> Result<Value> {
        self.managed(params.id)?
            .call(params.method, params.params, params.workspace)
            .await
    }

    /// One question to the user's default agent, in one turn and without tools, or to Claude when that
    /// agent answers none so (Vibe). What the extension gives here is all the agent reads.
    pub async fn ask(
        &self,
        daemon: &Arc<Daemon>,
        params: ExtensionAskParams,
    ) -> Result<ExtensionAskResult> {
        if !may_ask(params.id) {
            return Err(Error::BadRequest(format!(
                "{} may not ask your agent; only an extension that says so among its abilities may",
                name(params.id)
            )));
        }
        require_enabled(daemon, params.id)?;
        if params.instructions.len() + params.request.len() > MAX_ASK_BYTES {
            return Err(Error::BadRequest(
                "This question is too long for the agent to read at once; ask about less".into(),
            ));
        }
        let choice = match crate::chats::default_choice(daemon)? {
            vibe if vibe.agent == AgentKind::Vibe => {
                crate::chats::agent_choice(daemon, AgentKind::Claude)?
            }
            choice => choice,
        };
        let call = SidecarCall::AgentAsk(AgentAskParams {
            agent: choice.agent,
            instructions: params.instructions,
            request: params.request,
            model: Some(choice.model).filter(|model| !model.is_empty()),
            effort: choice.effort,
            timeout_ms: ASK_TIMEOUT.as_millis() as u64,
        });
        let answer: AgentAskResult =
            serde_json::from_value(daemon.chats.sidecar.call(call).await?)?;
        Ok(ExtensionAskResult {
            text: answer.text,
            agent: choice.agent,
        })
    }

    pub fn new(
        registrations: Vec<Registration>,
        daemon: Weak<Daemon>,
        paths: &Paths,
        store: Store,
    ) -> Self {
        Self {
            entries: registrations
                .into_iter()
                .map(|registration| {
                    let runtime = (registration.build)(daemon.clone(), paths, store.clone());
                    Entry {
                        registration,
                        runtime,
                        gate: RwLock::new(()),
                    }
                })
                .collect(),
        }
    }

    fn entry(&self, id: ExtensionId) -> Option<&Entry> {
        self.entries
            .iter()
            .find(|entry| entry.registration.id == id)
    }

    /// A registered implementation can recover its own state without Core depending on its type.
    pub fn get<T: Any>(&self, id: ExtensionId) -> Option<&T> {
        self.entry(id)?.runtime.as_any().downcast_ref()
    }

    pub fn resume(&self) {
        for entry in &self.entries {
            entry.runtime.resume();
        }
    }
    pub fn identity_changed(&self) {
        for entry in &self.entries {
            entry.runtime.identity_changed();
        }
    }
    pub fn viewer(&self, id: ExtensionId, daemon: &Arc<Daemon>) -> Option<Box<dyn Send>> {
        self.entry(id)?.runtime.viewer(daemon)
    }

    pub fn set(
        &self,
        daemon: &Arc<Daemon>,
        params: ExtensionSetParams,
    ) -> Result<Vec<ExtensionInfo>> {
        let entry = self.entry(params.id).ok_or_else(|| {
            Error::Unavailable(format!(
                "{} is not included in this build; install Chauffeur with this official extension",
                name(params.id)
            ))
        })?;
        // Never cut off a SQL commit or a sign-in halfway through an operation.
        let _exclusive = entry.gate.try_write().map_err(|_| {
            Error::Conflict(format!(
                "{} is busy; finish or cancel its current operation before changing its activation",
                name(params.id)
            ))
        })?;
        let _runtime_lease = entry.runtime.activation_lease()?;
        daemon.store.kv_set(
            key(params.id),
            if params.enabled { "true" } else { "false" },
        )?;
        entry.runtime.activation_changed();
        let extensions = list(daemon)?;
        daemon.events.registry(RegistryEvent::ExtensionsChanged {
            extensions: extensions.clone(),
        });
        Ok(extensions)
    }

    pub async fn dispatch(
        &self,
        daemon: &Arc<Daemon>,
        id: ExtensionId,
        call: ClientCall,
    ) -> Result<Value> {
        let entry = self.entry(id);
        // Older clients may ask for Office state even when its runtime is absent or disabled.
        if matches!(call, ClientCall::OfficeState(_)) && entry.is_none() {
            return crate::rpc::to_value(chauffeur_protocol::office::OfficeState::default());
        }
        let entry = entry.ok_or_else(|| {
            Error::Unavailable(format!("{} is not included in this build", name(id)))
        })?;
        let _lease = entry.gate.read().await;
        if !matches!(call, ClientCall::OfficeState(_)) {
            require_enabled(daemon, id)?;
        }
        entry.runtime.dispatch(daemon, call).await
    }
}

pub fn owner(method: ClientMethod) -> Option<ExtensionId> {
    match method {
        ClientMethod::DatabaseList
        | ClientMethod::DatabaseSave
        | ClientMethod::DatabaseDelete
        | ClientMethod::DatabaseTest
        | ClientMethod::DatabaseSchema
        | ClientMethod::DatabaseQuery
        | ClientMethod::DatabaseCancel
        | ClientMethod::DatabaseApply
        | ClientMethod::DatabaseHistory => Some(ExtensionId::Database),
        ClientMethod::OfficeState
        | ClientMethod::OfficeSignIn
        | ClientMethod::OfficeSignOut
        | ClientMethod::OfficeSetVisibility
        | ClientMethod::OfficeMove
        | ClientMethod::OfficeSetMedia
        | ClientMethod::OfficeSetSkin
        | ClientMethod::OfficeSignal
        | ClientMethod::OfficeSay
        | ClientMethod::OfficeClear
        | ClientMethod::OfficeJukebox
        | ClientMethod::OfficeJukeboxResolve
        | ClientMethod::OfficeSpend
        | ClientMethod::OfficeUpgrade
        | ClientMethod::OfficeChooseClass
        | ClientMethod::OfficeChangeClass
        | ClientMethod::OfficeAttack
        | ClientMethod::OfficeStrikeDummy
        | ClientMethod::OfficeOpenInBrowser
        | ClientMethod::OfficeBrowserLink
        | ClientMethod::WorkspaceMoveHouse => Some(ExtensionId::Office),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    struct Pending;
    impl Runtime for Pending {
        fn as_any(&self) -> &dyn Any {
            self
        }
        fn dispatch<'a>(
            &'a self,
            _: &'a Arc<Daemon>,
            _: ClientCall,
        ) -> BoxFuture<'a, Result<Value>> {
            Box::pin(std::future::pending())
        }
    }
    fn registration() -> Registration {
        Registration {
            id: ExtensionId::Database,
            name: "Database",
            version: "test",
            description: "Test runtime",
            capabilities: &[],
            build: Arc::new(|_, _, _| Arc::new(Pending)),
        }
    }
    fn daemon(settings: &str) -> (tempfile::TempDir, Arc<Daemon>) {
        let dir = tempfile::tempdir().unwrap();
        let paths = Paths::new(
            dir.path().join("home"),
            dir.path().join("workspaces"),
            dir.path().join("repos"),
        );
        paths.ensure().unwrap();
        std::fs::write(
            &paths.settings,
            format!("linear_enabled = false\n{settings}"),
        )
        .unwrap();
        let daemon = Daemon::open_with_extensions(paths, vec![registration()]).unwrap();
        (dir, daemon)
    }

    /// A daemon whose agents answer with what they were asked.
    fn asked_daemon(settings: &str) -> (tempfile::TempDir, Arc<Daemon>) {
        let (dir, daemon) = daemon(settings);
        let script = dir.path().join("sidecar");
        std::fs::write(
            &script,
            r#"#!/usr/bin/env python3
import json, sys
for line in sys.stdin:
    call = json.loads(line)
    text = json.dumps(call["params"]) if call["method"] == "agent.ask" else ""
    print(json.dumps({"jsonrpc": "2.0", "id": call["id"], "result": {"text": text}}), flush=True)
"#,
        )
        .unwrap();
        std::fs::set_permissions(&script, std::os::unix::fs::PermissionsExt::from_mode(0o755))
            .unwrap();
        daemon.chats.sidecar.use_binary(script);
        (dir, daemon)
    }

    fn question(id: ExtensionId, request: &str) -> ExtensionAskParams {
        ExtensionAskParams {
            id,
            instructions: "Reply with JSON only.".into(),
            request: request.into(),
        }
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn an_extension_that_may_ask_gets_the_default_agents_answer_to_these_words_alone() {
        let (_dir, daemon) =
            asked_daemon("default_agent = \"codex\"\ndefault_model = \"gpt-5.6\"\n");
        let ask = |params| daemon.extensions.ask(&daemon, params);

        let answer = ask(question(ExtensionId::Database, "How many orders?"))
            .await
            .unwrap();
        assert_eq!(answer.agent, AgentKind::Codex);
        assert_eq!(
            serde_json::from_str::<Value>(&answer.text).unwrap(),
            serde_json::json!({
                "agent": "codex", "model": "gpt-5.6", "timeout_ms": 120_000,
                "instructions": "Reply with JSON only.", "request": "How many orders?",
            })
        );

        for id in [ExtensionId::Office, ExtensionId::LinearMap] {
            let refused = ask(question(id, "Hello")).await.unwrap_err();
            assert!(refused.to_string().contains("may not ask"), "{refused}");
        }
        let long = "x".repeat(MAX_ASK_BYTES);
        assert!(matches!(
            ask(question(ExtensionId::Database, &long)).await,
            Err(Error::BadRequest(_))
        ));
        daemon
            .extensions
            .set(
                &daemon,
                ExtensionSetParams {
                    id: ExtensionId::Database,
                    enabled: false,
                },
            )
            .unwrap();
        let refused = ask(question(ExtensionId::Database, "How many orders?"))
            .await
            .unwrap_err();
        assert!(refused.to_string().contains("is disabled"), "{refused}");
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn claude_answers_an_extension_when_the_default_agent_cannot_without_tools() {
        let (_dir, daemon) =
            asked_daemon("default_agent = \"vibe\"\ndefault_model = \"mistral-large\"\n");
        let answer = daemon
            .extensions
            .ask(&daemon, question(ExtensionId::Database, "How many?"))
            .await
            .unwrap();
        let asked: Value = serde_json::from_str(&answer.text).unwrap();
        assert_eq!(
            (answer.agent, &asked["agent"], &asked["model"]),
            (AgentKind::Claude, &"claude".into(), &Value::Null)
        );
    }

    #[tokio::test]
    async fn an_operation_in_progress_prevents_disabling_until_it_finishes() {
        let (_dir, daemon) = daemon("");
        let operation = daemon
            .extensions
            .entry(ExtensionId::Database)
            .unwrap()
            .gate
            .read()
            .await;
        let params = || ExtensionSetParams {
            id: ExtensionId::Database,
            enabled: false,
        };
        assert!(matches!(
            daemon.extensions.set(&daemon, params()),
            Err(Error::Conflict(_))
        ));
        assert!(enabled(&daemon, ExtensionId::Database).unwrap());
        drop(operation);
        daemon.extensions.set(&daemon, params()).unwrap();
        assert!(!enabled(&daemon, ExtensionId::Database).unwrap());
    }
    #[test]
    fn a_distribution_cannot_register_the_same_extension_twice() {
        assert!(validate(&[registration(), registration()]).is_err());
    }
}
