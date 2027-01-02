//! "Always allow" on a connected tool, kept for every chat of the agent it was given to, until the
//! tool is disconnected. The sidecar writes such a rule the same way for each agent, by the
//! connection's id (`connection:linear:create_issue`): whatever name a session gives its server,
//! and never one of the user's own. No settings of the agent's hold it: kept in its chat alone,
//! each new chat would ask again what the user already allowed for good.
use super::{CATALOG, Hub};
use crate::{Result, store::Store};
use chauffeur_protocol::{
    model::{AgentKind, ChatInfo},
    sidecar::SessionStartParams,
};

fn key(agent: AgentKind, id: &str) -> String {
    format!("connections.always.{}.{id}", agent.as_str())
}

/// Whether a rule is kept here: a chat that finds one in its own past leaves it there, as it may
/// have been taken back since.
pub(crate) fn is_kept(rule: &str) -> bool {
    CATALOG.iter().any(|(id, ..)| is_of(rule, id))
}

fn is_of(rule: &str, id: &str) -> bool {
    rule.starts_with(&format!("connection:{id}:"))
}

fn kept(store: &Store, agent: AgentKind, id: &str) -> Result<Vec<String>> {
    Ok(store
        .kv_get(&key(agent, id))?
        .and_then(|rules| serde_json::from_str(&rules).ok())
        .unwrap_or_default())
}

impl Hub {
    /// Keeps, of the rules an answer gave in a chat, those of the tools its session has: one that
    /// comes once a tool is disconnected keeps nothing of it.
    pub fn allow_always(&self, store: &Store, chat: &ChatInfo, rules: &[String]) -> Result<()> {
        let given: Vec<String> = match self.sessions.lock().unwrap().get(&chat.id) {
            Some(session) => session.grants.keys().cloned().collect(),
            None => return Ok(()),
        };
        for id in given {
            let mut all = kept(store, chat.agent, &id)?;
            let before = all.len();
            for rule in rules {
                if is_of(rule, &id) && !all.contains(rule) {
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
}

/// Adds to a session's rules what the user always allowed its agent of its tools, in any chat.
pub(super) fn recall(store: &Store, params: &mut SessionStartParams) -> Result<()> {
    for connection in &params.connections {
        params
            .always_allow
            .extend(kept(store, params.agent, &connection.id)?);
    }
    Ok(())
}

/// Disconnecting a tool takes back what was always allowed of it.
pub(super) fn forget(store: &Store, id: &str) -> Result<()> {
    for agent in AgentKind::ALL {
        store.kv_delete(&key(agent, id))?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{Daemon, connections::vault, paths::Paths, secrets::Secrets};
    use chauffeur_protocol::{
        client::{ClientCall, ConnectionParams, CreateChatParams, CreateWorkspaceParams},
        events::ChatEvent,
        sidecar::ToolDelegateParams,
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
    fn a_rule_is_of_the_connection_it_names_and_of_no_server_of_the_user_s() {
        assert!(is_of("connection:linear:create_issue", "linear"));
        assert!(is_kept("connection:sentry:update_issue"));
        for rule in [
            "connection:linear-two:create_issue",
            "connection: Allow the connection MCP server to run tool \"create_issue\"?",
            "mcp__chauffeur-linear__create_issue",
            "Bash(echo connection:linear:create_issue)",
        ] {
            assert!(!is_of(rule, "linear") && !is_kept(rule), "{rule}");
        }
    }

    /// Linear's grant, as signing in leaves it in the keyring.
    fn sign_in(paths: &Paths) {
        let grant = json!({
            "level": "write", "client_id": "c", "resource": "https://mcp.linear.app/mcp",
            "token": "https://mcp.linear.app/token", "revoke": null, "refresh": "r",
        });
        let grant = serde_json::from_value(grant).unwrap();
        let key = "chauffeur.connection.linear";
        vault::save(&Secrets::for_paths(paths), key, &grant).unwrap();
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
        sign_in(&paths);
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

    /// What each session of a chat was started with so far, once it has had `count`.
    async fn starts(root: &Path, chat: &str, count: usize) -> Vec<Value> {
        let read = async {
            loop {
                let log = std::fs::read_to_string(root.join("starts")).unwrap_or_default();
                let starts = log
                    .lines()
                    .filter_map(|line| serde_json::from_str(line).ok());
                let starts: Vec<Value> = starts
                    .filter(|start: &Value| start["chat_id"] == chat)
                    .collect();
                if starts.len() >= count {
                    return starts;
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        };
        tokio::time::timeout(Duration::from_secs(20), read)
            .await
            .unwrap()
    }

    /// The chat's session is over; the next message starts another.
    async fn again(d: &Daemon, root: &Path, chat: &str, count: usize) -> Value {
        d.chats.on_sidecar_exit();
        d.chats.send(chat, "And now?").await.unwrap();
        starts(root, chat, count).await.remove(count - 1)
    }

    /// The user allows a call in a chat, and always from then on.
    fn allow(d: &Daemon, chat: &str, rule: &str) {
        let answer = ChatEvent::RequestResolved {
            request_id: rule.into(),
            outcome: "allowed".into(),
            rules: Some(vec![rule.into()]),
            run_command: None,
            answers: None,
        };
        d.chats.on_event(chat, answer);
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
        let rules = starts(root, &chat, 1).await[0]["always_allow"].clone();
        (chat, rules)
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn what_is_always_allowed_of_a_connected_tool_holds_in_the_agent_s_next_chats() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        let (d, workspace) = connected(root).await;
        let (chat, rules) = started(&d, root, &workspace, AgentKind::Claude).await;
        assert_eq!(rules, Value::Null);
        let create = "connection:linear:create_issue";
        // Of these, only the first is of a tool its session was given.
        for rule in [create, "Bash(npm test:*)", "connection:sentry:update"] {
            allow(&d, &chat, rule);
        }
        let (_, next) = started(&d, root, &workspace, AgentKind::Claude).await;
        assert_eq!(next, json!([create]));
        let (_, other) = started(&d, root, &workspace, AgentKind::Codex).await;
        assert_eq!(other, Value::Null, "another agent asks for itself");
        d.chats.sidecar.shutdown().await;
        d.shutdown.cancel();
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_disconnected_tool_is_asked_again_once_it_is_back_in_the_chat_that_allowed_it_too() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        let (d, workspace) = connected(root).await;
        let (chat, _) = started(&d, root, &workspace, AgentKind::Claude).await;
        let (npm, create) = ("Bash(npm test:*)", "connection:linear:create_issue");
        allow(&d, &chat, npm);
        allow(&d, &chat, create);
        let resumed = again(&d, root, &chat, 2).await;
        assert_eq!(resumed["always_allow"], json!([npm, create]));

        let linear = ConnectionParams {
            id: "linear".into(),
        };
        let off = ClientCall::ConnectionsDisconnect(linear);
        d.connections.handle(off).await.unwrap();
        sign_in(&d.paths);
        d.connections.services[0].state.lock().unwrap().last_probe = None;
        let back = again(&d, root, &chat, 3).await;
        assert_eq!(back["connections"][0]["id"], "linear");
        assert_eq!(back["always_allow"], json!([npm]));
        d.chats.sidecar.shutdown().await;
        d.shutdown.cancel();
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_review_chat_given_more_work_still_only_reads() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        let (d, workspace) = connected(root).await;
        let (parent, _) = started(&d, root, &workspace, AgentKind::Claude).await;
        let task = |chat: Option<&str>, review: bool| ToolDelegateParams {
            chat_id: parent.clone(),
            agent: None,
            prompt: "Look at it".into(),
            chat: chat.map(Into::into),
            tool_use_id: None,
            review: review.then_some(true),
            tier: None,
            model: None,
            effort: None,
        };
        let reads_only = |start: &Value| start["connections"][0]["reads_only"] == true;
        let review = d.chats.tool_delegate(task(None, true)).await.unwrap().chat;
        assert!(reads_only(&starts(root, &review, 1).await[0]));
        // Its session over since, and nothing said of a review this time.
        d.chats.on_sidecar_exit();
        d.chats
            .tool_delegate(task(Some(&review), false))
            .await
            .unwrap();
        assert!(reads_only(&starts(root, &review, 2).await[1]));
        let other = d.chats.tool_delegate(task(None, false)).await.unwrap().chat;
        assert!(!reads_only(&starts(root, &other, 1).await[0]));
        d.chats.sidecar.shutdown().await;
        d.shutdown.cancel();
    }
}
