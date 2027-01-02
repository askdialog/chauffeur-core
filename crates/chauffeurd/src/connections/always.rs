//! "Always allow" on a connected tool, kept for every chat of the agent it was given to. The rule
//! goes by Chauffeur's name for the tool (`chauffeur-linear`), whatever name a session gives it, and
//! no settings of the agent's hold it: kept in its chat alone, each new chat would ask again what the
//! user already allowed for good.
use super::{Hub, server};
use crate::{Result, store::Store};
use chauffeur_protocol::{
    model::{AgentKind, ChatInfo},
    sidecar::SessionStartParams,
};

fn key(agent: AgentKind, id: &str) -> String {
    format!("connections.always.{}.{id}", agent.as_str())
}

/// Whether a rule is of a server, as each agent writes its own:
/// `mcp__chauffeur-linear__create_issue` (Claude Code), `mcp__chauffeur_linear__create_issue`
/// (Mistral Vibe), `chauffeur-linear: Allow the chauffeur-linear MCP server to…` (Codex).
fn is_of(rule: &str, server: &str) -> bool {
    let after = |start: &str| rule.strip_prefix(start);
    let tool = after(&format!("mcp__{server}"))
        .or_else(|| after(&format!("mcp__{}", server.replace('-', "_"))));
    tool.is_some_and(|tool| tool.is_empty() || tool.starts_with("__"))
        || after(server).is_some_and(|said| said.starts_with(": "))
}

fn kept(store: &Store, agent: AgentKind, id: &str) -> Result<Vec<String>> {
    Ok(store
        .kv_get(&key(agent, id))?
        .and_then(|rules| serde_json::from_str(&rules).ok())
        .unwrap_or_default())
}

impl Hub {
    /// Keeps, of the rules an answer gave in a chat, those of the tools its session was given:
    /// another server that took such a name, a repo's, earns nothing.
    pub fn allow_always(&self, store: &Store, chat: &ChatInfo, rules: &[String]) -> Result<()> {
        let given: Vec<String> = match self.sessions.lock().unwrap().get(&chat.id) {
            Some(session) => session.grants.keys().cloned().collect(),
            None => return Ok(()),
        };
        for id in given {
            let mut all = kept(store, chat.agent, &id)?;
            let before = all.len();
            for rule in rules {
                if is_of(rule, &server(&id)) && !all.contains(rule) {
                    all.push(rule.clone());
                }
            }
            if all.len() > before {
                let all = serde_json::to_string(&all).expect("strings serialize");
                store.kv_set(&key(chat.agent, &id), &all)?;
            }
        }
        Ok(())
    }

    /// Adds to a session's rules what the user always allowed its agent of its tools, in any chat.
    pub fn recall(&self, store: &Store, params: &mut SessionStartParams) -> Result<()> {
        for connection in &params.connections {
            for rule in kept(store, params.agent, &connection.id)? {
                if !params.always_allow.contains(&rule) {
                    params.always_allow.push(rule);
                }
            }
        }
        Ok(())
    }

    /// Disconnecting a tool takes back what was always allowed of it.
    pub(super) fn forget_always(&self, id: &str) -> Result<()> {
        if let Some(d) = self.daemon.upgrade() {
            for agent in AgentKind::ALL {
                d.store.kv_delete(&key(agent, id))?;
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{Daemon, connections::vault, paths::Paths, secrets::Secrets};
    use chauffeur_protocol::{
        client::{ClientCall, ConnectionParams, CreateChatParams, CreateWorkspaceParams},
        events::ChatEvent,
    };
    use serde_json::{Value, json};
    use std::{os::unix::fs::PermissionsExt, path::Path, process::Command, time::Duration};

    /// Writes down what each session is started with.
    const SIDECAR: &str = r#"#!/usr/bin/env python3
import json, pathlib, sys
log = pathlib.Path(__file__).with_name("starts")
for line in sys.stdin:
    call = json.loads(line)
    if call.get("id") is None: continue
    if call["method"] == "session.start":
        with log.open("a") as starts: starts.write(json.dumps(call["params"]) + "\n")
    print(json.dumps({"jsonrpc": "2.0", "id": call["id"], "result": {"closed": True}}), flush=True)
"#;

    #[test]
    fn a_rule_is_of_the_server_it_names_and_of_no_other() {
        for rule in [
            "mcp__chauffeur-linear__create_issue",
            "mcp__chauffeur_linear__create_issue",
            "mcp__chauffeur-linear",
            "chauffeur-linear: Allow the chauffeur-linear MCP server to run tool \"create_issue\"?",
        ] {
            assert!(is_of(rule, "chauffeur-linear"), "{rule}");
        }
        for rule in [
            "mcp__linear__create_issue",
            "mcp__chauffeur-linear-two__create_issue",
            "mcp__chauffeur__delegate",
            "linear: Allow the chauffeur-linear MCP server to run tool \"create_issue\"?",
            "Bash(echo mcp__chauffeur-linear__create_issue)",
        ] {
            assert!(!is_of(rule, "chauffeur-linear"), "{rule}");
        }
    }
    /// A daemon with Linear connected and a workspace of one repo; its id.
    async fn connected(root: &Path) -> (std::sync::Arc<Daemon>, String) {
        let repo = root.join("repo");
        std::fs::create_dir(&repo).unwrap();
        for args in [
            &["init", "-q", "-b", "main"][..],
            &["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q"][..],
        ] {
            let more: &[&str] = match args[0] {
                "init" => &[],
                _ => &["--allow-empty", "-m", "init"],
            };
            let git = Command::new("git")
                .arg("-C")
                .arg(&repo)
                .args(args)
                .args(more)
                .status();
            assert!(git.unwrap().success());
        }
        let paths = Paths::new(
            root.join("home"),
            root.join("workspaces"),
            root.join("repos"),
        );
        paths.ensure().unwrap();
        let settings = format!(
            "linear_enabled = false\ngithub_sources = false\ndefault_repos = ['repo']\n\
             [connections]\npreview = true\n[search]\nsemantic = false\n\
             [repos.repo]\npath = {repo:?}\ndefault_branch = 'main'\n"
        );
        std::fs::write(&paths.settings, settings).unwrap();
        let grant = json!({
            "level": "write", "client_id": "c", "resource": "https://mcp.linear.app/mcp",
            "token": "https://mcp.linear.app/token", "revoke": null, "refresh": "r",
        });
        let grant = serde_json::from_value(grant).unwrap();
        vault::save(
            &Secrets::for_paths(&paths),
            "chauffeur.connection.linear",
            &grant,
        )
        .unwrap();
        let d = Daemon::open(paths).unwrap();
        let sidecar = root.join("sidecar.py");
        std::fs::write(&sidecar, SIDECAR).unwrap();
        std::fs::set_permissions(&sidecar, std::fs::Permissions::from_mode(0o755)).unwrap();
        d.chats.sidecar.use_binary(sidecar);
        let params = CreateWorkspaceParams {
            name: Some("issues".into()),
            ..Default::default()
        };
        let workspace = d.workspaces.create(params).await.unwrap().workspace.id;
        (d, workspace)
    }

    /// A new chat, and the rules its session starts with.
    async fn started(
        d: &Daemon,
        root: &Path,
        workspace: &str,
        agent: AgentKind,
    ) -> (String, Value) {
        let params = CreateChatParams {
            workspace: workspace.into(),
            agent: Some(agent),
            prompt: Some("Go on".into()),
            ..Default::default()
        };
        let chat = d.chats.create(params).await.unwrap().id;
        let start = tokio::time::timeout(Duration::from_secs(20), async {
            loop {
                let starts = std::fs::read_to_string(root.join("starts")).unwrap_or_default();
                let mut starts = starts
                    .lines()
                    .filter_map(|line| serde_json::from_str::<Value>(line).ok());
                if let Some(start) = starts.find(|start| start["chat_id"] == chat.as_str()) {
                    return start;
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        });
        let rules = start.await.unwrap()["always_allow"].clone();
        (chat, rules)
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn what_is_always_allowed_of_a_connected_tool_holds_in_the_agent_s_next_chats() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        let (d, workspace) = connected(root).await;
        let (chat, rules) = started(&d, root, &workspace, AgentKind::Claude).await;
        assert_eq!(rules, Value::Null);
        let create = "mcp__chauffeur-linear__create_issue";
        // Of these, only the first is of a tool Chauffeur connected.
        for rule in [create, "Bash(npm test:*)", "mcp__chauffeur-sentry__update"] {
            let answer = ChatEvent::RequestResolved {
                request_id: rule.into(),
                outcome: "allowed".into(),
                rules: Some(vec![rule.into()]),
                run_command: None,
                answers: None,
            };
            d.chats.on_event(&chat, answer);
        }
        let (_, next) = started(&d, root, &workspace, AgentKind::Claude).await;
        assert_eq!(next, json!([create]));
        let (_, other) = started(&d, root, &workspace, AgentKind::Codex).await;
        assert_eq!(other, Value::Null, "another agent asks for itself");

        let linear = ConnectionParams {
            id: "linear".into(),
        };
        let off = d
            .connections
            .handle(ClientCall::ConnectionsDisconnect(linear))
            .await;
        off.unwrap();
        assert_eq!(
            kept(&d.store, AgentKind::Claude, "linear").unwrap(),
            Vec::<String>::new()
        );
        d.chats.sidecar.shutdown().await;
        d.shutdown.cancel();
    }
}
