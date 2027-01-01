//! What an agent may do to chats, its own included, with the `chauffeur` command: it gives none
//! more rights than its own chat has and writes to none that has more, it answers for the user in
//! none but those it leads, and while its sandbox is one it leaves with the user's approval only, it
//! has nothing done outside (docs/adr/agents-never-raise-their-rights.md). The user's own clients
//! are not concerned.

use chauffeur_protocol::client::{ClientCall, QueueSendParams, QueueSetParams, SendParams};
use chauffeur_protocol::model::{
    AgentKind, ChatInfo, ChatKind, ElicitationAction, PermissionMode, RequestResponse,
};

use crate::{Daemon, Error, Result};

/// `call` as the agent of `chat` may make it, or its refusal. Asked before the call goes to the
/// machine its workspace runs on, whose daemon takes it for the user's.
pub(crate) async fn bounded(
    d: &Daemon,
    chat: Option<&str>,
    mut call: ClientCall,
) -> Result<ClientCall> {
    let agent = Agent::of(d, chat);
    if agent.leaves_its_sandbox_with_approval()
        && let Some((does, instead)) = done_outside(&call)
    {
        return Err(Error::BadRequest(format!(
            "This {does} outside the sandbox, which this chat leaves with the user's approval only: ask the user to {instead}"
        )));
    }
    if (given(d, &mut call).await?).is_some_and(|mode| mode > agent.mode()) {
        return Err(Error::BadRequest(
            "This would give a chat more rights than this one has, which its agent may not do: ask the user to do it in the app".into(),
        ));
    }
    match &mut call {
        ClientCall::ChatCreate(p) => agent.bound(&mut p.permission_mode)?,
        ClientCall::WorkspaceCreate(p) => agent.bound(&mut p.permission_mode)?,
        ClientCall::ChatConfigure(p) if p.permission_mode.is_some() => {
            let target = pinned(d, &mut p.chat).map(|chat| chat.id);
            if p.permission_mode > Some(agent.most_for(target.as_deref())) {
                return Err(Error::BadRequest(
                    "An agent gives no chat more rights than its own has: ask the user to change the permission mode in the app".into(),
                ));
            }
        }
        // A chat takes a message for its user's.
        ClientCall::ChatSend(SendParams { chat, .. })
        | ClientCall::ChatQueueSet(QueueSetParams { chat, .. })
        | ClientCall::ChatQueueSend(QueueSendParams { chat, .. }) => {
            let above = match pinned(d, chat) {
                // A design chat keeps its own rules, whoever writes to it.
                Some(target) => {
                    target.kind == ChatKind::Chat && running_mode(&target) > agent.mode()
                }
                None => {
                    agent.mode() < PermissionMode::BypassPermissions
                        && runs_elsewhere(d, chat).await?
                        && !agent.leads(d, chat).await?
                }
            };
            if above {
                return Err(Error::BadRequest(
                    "That chat has more rights than this one, and would take this message for the user's: ask the user to send it".into(),
                ));
            }
        }
        ClientCall::ChatRespond(p) => {
            pinned(d, &mut p.chat);
            if !agent.leads(d, &p.chat).await? {
                return Err(Error::BadRequest(
                    "An agent answers for the chats it leads (those it started in its workspace, those of its child workspaces), never in its own: leave this request to the user".into(),
                ));
            }
            if agent.leaves_its_sandbox_with_approval() && approves(&p.response) {
                return Err(Error::BadRequest(
                    "This chat leaves its sandbox with the user's approval only, so its agent approves nothing for another: leave this request to the user".into(),
                ));
            }
        }
        _ => {}
    }
    Ok(call)
}

/// The mode a chat runs in, as the app shows it.
fn running_mode(chat: &ChatInfo) -> PermissionMode {
    chat.permission_mode_effective
        .unwrap_or(chat.permission_mode)
}

/// The mode a chat runs in, unless the user chose one for it that gives fewer rights: an approved
/// plan does not take it out of plan mode for good.
pub(crate) fn lasting_mode(chat: &ChatInfo) -> PermissionMode {
    running_mode(chat).min(chat.permission_mode)
}

/// The chat whose agent calls. None for one that Chauffeur does not know, and for a design chat's,
/// whose mode says nothing of what it may do: both are taken for the most careful.
struct Agent(Option<ChatInfo>);

impl Agent {
    fn of(d: &Daemon, chat: Option<&str>) -> Self {
        let chat = chat.and_then(|id| d.chats.current(id).ok());
        Self(chat.filter(|chat| chat.kind == ChatKind::Chat))
    }

    fn mode(&self) -> PermissionMode {
        self.0.as_ref().map_or(PermissionMode::Plan, running_mode)
    }

    /// The most rights it gives `chat`.
    fn most_for(&self, chat: Option<&str>) -> PermissionMode {
        match &self.0 {
            Some(own) if Some(own.id.as_str()) == chat => lasting_mode(own),
            _ => self.mode(),
        }
    }

    /// Fills in the mode of a chat it starts: the usual one, or its own when it gives fewer rights.
    fn bound(&self, asked: &mut Option<PermissionMode>) -> Result<()> {
        if *asked > Some(self.mode()) {
            return Err(Error::BadRequest(
                "An agent starts no chat with more rights than its own has: leave the permission mode out, or ask the user to start it".into(),
            ));
        }
        asked.get_or_insert(PermissionMode::default().min(self.mode()));
        Ok(())
    }

    /// Whether the chat that `key` names is one it delegated, or one of a child workspace.
    async fn leads(&self, d: &Daemon, key: &str) -> Result<bool> {
        let Some(own) = &self.0 else {
            return Ok(false);
        };
        if (d.store.chat(key)?).is_some_and(|chat| chat.parent_chat.as_ref() == Some(&own.id)) {
            return Ok(true);
        }
        let Some(workspace) = d.relay.workspace_of_chat(d, key).await? else {
            return Ok(false);
        };
        let workspace = d.store.find_workspace(&workspace)?;
        Ok(workspace.is_some_and(|row| row.parent_id.as_ref() == Some(&own.workspace_id)))
    }

    /// Whether its commands run in a sandbox that asks the user before one leaves it, which lets
    /// the `chauffeur` command through: the user approved nothing of this call. Codex takes Accept
    /// edits for Ask.
    fn leaves_its_sandbox_with_approval(&self) -> bool {
        let codex = |chat: &ChatInfo| chat.agent == AgentKind::Codex;
        self.0.as_ref().is_none_or(codex) && self.mode() < PermissionMode::Auto
    }
}

/// What a call has done outside the sandbox of its agent, and what to ask the user for instead: the
/// workspace's own commands (its scripts, the checks of its sessions, the tasks an editor starts
/// with a folder), as its files, which its agents write, now have them; and what goes out with the
/// user's accounts (a merge, a share, a machine in their cloud).
fn done_outside(call: &ClientCall) -> Option<(&'static str, &'static str)> {
    const RUNS: &str = "runs commands of the workspace";
    const SHARES: &str = "sends the workspace's content out";
    Some(match call {
        ClientCall::ProcessRun(_) => (RUNS, "press Run"),
        ClientCall::ProcessSetup(_) => (RUNS, "run its setup again"),
        ClientCall::SessionList(_) | ClientCall::SessionCheck(_) | ClientCall::SessionEnsure(_) => {
            (RUNS, "check that they are logged in")
        }
        ClientCall::WorkspaceArchive(_) => (RUNS, "archive it"),
        ClientCall::WorkspaceRestore(_) => (RUNS, "restore it"),
        ClientCall::CloudTransferStart(_) => (RUNS, "move it"),
        ClientCall::CloudBackupRecover(_) => (RUNS, "recover it"),
        ClientCall::WorkspaceOpen(_) => (RUNS, "open it"),
        ClientCall::PrMerge(_) => ("merges pull requests", "merge them"),
        ClientCall::DesignShareStart(_)
        | ClientCall::DesignShareUpdate(_)
        | ClientCall::FilesShareStart(_)
        | ClientCall::FilesShareUpdate(_)
        | ClientCall::WorkspaceShareStart(_)
        | ClientCall::WorkspaceShareUpdate(_) => (SHARES, "share it"),
        ClientCall::WorkerCreate(_) => ("makes a machine in the user's cloud", "add it"),
        ClientCall::WorkerDelete(_) => ("deletes a machine of the user's cloud", "delete it"),
        _ => return None,
    })
}

/// The mode that `call` gives a chat without letting its caller choose it.
async fn given(d: &Daemon, call: &mut ClientCall) -> Result<Option<PermissionMode>> {
    let usual = PermissionMode::default();
    Ok(match call {
        ClientCall::WorkspaceCreate(p) => p.workspace_share.as_ref().map(|_| usual),
        // An exploration's chats leave plan mode.
        ClientCall::WorkspacePromote(_)
        | ClientCall::RoutineCreate(_)
        | ClientCall::RoutineCreateByHand(_) => Some(usual),
        // Its runs do what the new file says, in the mode it says.
        ClientCall::RoutineEdit(p) => Some(crate::routines::mode_of_runs(d, p)?),
        ClientCall::ChatFork(p) => match pinned(d, &mut p.chat) {
            Some(source) => Some(source.permission_mode),
            // Whatever its mode is there.
            None => runs_elsewhere(d, &p.chat)
                .await?
                .then_some(PermissionMode::BypassPermissions),
        },
        // A workspace keeps one chat open: a new one takes the place of the last.
        ClientCall::ChatClose(p) | ClientCall::ChatDelete(p) => match pinned(d, &mut p.chat) {
            Some(chat) => {
                let open = d.chats.list(&chat.workspace_id, false)?;
                open.iter().all(|open| open.id == chat.id).then_some(usual)
            }
            None => runs_elsewhere(d, &p.chat).await?.then_some(usual),
        },
        // Its request starts the first chat of a workspace that has none.
        ClientCall::PrCreate(p) => match d.store.find_workspace(&p.workspace)? {
            Some(row) => d.store.chats_of(&row.id)?.is_empty().then_some(usual),
            None => None,
        },
        _ => None,
    })
}

/// Whether an answer lets an agent do what it asked for.
fn approves(response: &RequestResponse) -> bool {
    match response {
        RequestResponse::Allow { .. } => true,
        RequestResponse::Elicitation { action, .. } => *action == ElicitationAction::Accept,
        RequestResponse::Deny { .. } | RequestResponse::Answer { .. } => false,
    }
}

/// The chat that `key` names, and which it names from now on whatever the order of the tabs: a
/// workspace's key stands for its first open chat. None for one that runs on another machine,
/// which alone knows how it is now, and for one that does not exist.
fn pinned(d: &Daemon, key: &mut String) -> Option<ChatInfo> {
    let chat = d.chats.resolve(key).ok()?;
    if crate::relay::machine_of(d, &chat.workspace_id).is_some() {
        return None;
    }
    key.clone_from(&chat.id);
    Some(chat)
}

/// Whether a chat that is not `pinned` runs on another machine, rather than does not exist (a
/// workspace's key names none while it has no chat).
async fn runs_elsewhere(d: &Daemon, chat: &str) -> Result<bool> {
    let workspace = d.relay.workspace_of_chat(d, chat).await?;
    Ok(workspace.is_some_and(|id| crate::relay::machine_of(d, &id).is_some()))
}

#[cfg(test)]
mod tests {
    use std::path::{Path, PathBuf};
    use std::sync::Arc;

    use chauffeur_protocol::access::Access;
    use chauffeur_protocol::events::ChatEvent;
    use chauffeur_protocol::model::PermissionMode::{
        self, AcceptEdits, Auto, BypassPermissions as Bypass, Default as Ask, Plan,
    };
    use serde_json::{Value, json};

    use crate::rpc::{Caller, handle_from};
    use crate::{Daemon, Error, Result};

    const MODES: [PermissionMode; 5] = [Plan, Ask, AcceptEdits, Auto, Bypass];

    struct Fixture {
        d: Arc<Daemon>,
        /// A workspace of the user's, with the repo `repo`.
        workspace: String,
        root: tempfile::TempDir,
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            self.d.shutdown.cancel();
        }
    }

    /// The command an agent runs, from its chat.
    fn agent(chat: &str) -> Caller {
        Caller {
            access: Access::Agent,
            chat: Some(chat.into()),
        }
    }

    impl Fixture {
        async fn new() -> Self {
            let root = tempfile::tempdir().unwrap();
            let d = crate::reviews::tests::seed(root.path()).await;
            let mut fixture = Self {
                d,
                workspace: String::new(),
                root,
            };
            fixture.workspace = fixture.workspace(json!({ "name": "work" })).await;
            fixture
        }

        async fn call(
            &self,
            caller: impl Into<Caller>,
            method: &str,
            params: Value,
        ) -> Result<Value> {
            let call = serde_json::from_value(json!({ "method": method, "params": params }));
            Box::pin(handle_from(&self.d, caller, call.unwrap())).await
        }

        /// A workspace the user makes.
        async fn workspace(&self, params: Value) -> String {
            let made = self.call(Access::Private, "workspace.create", params).await;
            made.unwrap()["workspace"]["id"].as_str().unwrap().into()
        }

        /// A chat the user starts.
        async fn chat(&self, workspace: &str, agent: &str, mode: PermissionMode) -> String {
            let params = json!({ "workspace": workspace, "agent": agent, "permission_mode": mode });
            let chat = self.call(Access::Private, "chat.create", params).await;
            chat.unwrap()["id"].as_str().unwrap().into()
        }

        fn mode(&self, chat: &str) -> PermissionMode {
            self.d.chats.resolve(chat).unwrap().permission_mode
        }

        /// The modes of a workspace's chats, oldest first.
        fn modes(&self, workspace: &str) -> Vec<PermissionMode> {
            let chats = self.d.chats.list(workspace, true).unwrap();
            chats.iter().map(|chat| chat.permission_mode).collect()
        }

        fn workspaces(&self) -> usize {
            self.d.store.list_workspaces().unwrap().len()
        }

        /// The chat's agent asks for a permission, as the request `asks`.
        async fn asks(&self, chat: &str) {
            self.d.chats.send(chat, "Go on").await.unwrap();
            self.d.chats.on_event(
                chat,
                ChatEvent::PermissionRequest {
                    request_id: "asks".into(),
                    tool_name: "Bash".into(),
                    input: json!({ "command": "ls" }),
                    title: None,
                    agent: None,
                    always: None,
                },
            );
        }

        async fn answers(
            &self,
            caller: impl Into<Caller>,
            chat: &str,
            response: &Value,
        ) -> Result<Value> {
            let params = json!({ "chat": chat, "request_id": "asks", "response": response });
            self.call(caller, "chat.respond", params).await
        }
    }

    /// Why an agent was refused, once it is told what to do instead.
    fn refusal(answer: Result<Value>) -> String {
        match answer {
            Err(Error::BadRequest(why)) if why.contains("the user") => why,
            other => panic!("not refused: {other:?}"),
        }
    }

    /// Whether the guard let a call through, whatever became of it then.
    fn went_through(answer: &Result<Value>) -> bool {
        !matches!(answer, Err(Error::BadRequest(why)) if why.contains("the user"))
    }

    #[tokio::test]
    async fn an_agent_starts_no_chat_with_more_rights_than_its_own() {
        let f = Fixture::new().await;
        for own in MODES {
            let me = f.chat(&f.workspace, "claude", own).await;
            for asked in MODES {
                let before = f.modes(&f.workspace).len();
                let params = json!({ "workspace": f.workspace, "permission_mode": asked });
                let started = f.call(agent(&me), "chat.create", params).await;
                let place = |mode| MODES.iter().position(|m| *m == mode);
                if place(asked) <= place(own) {
                    assert_eq!(started.unwrap()["permission_mode"], json!(asked));
                } else {
                    refusal(started);
                    assert_eq!(
                        f.modes(&f.workspace).len(),
                        before,
                        "{asked:?} from {own:?}"
                    );
                }
            }
            // The usual default, or its own when it is more careful.
            let params = json!({ "workspace": f.workspace });
            let started = f.call(agent(&me), "chat.create", params).await.unwrap();
            let expected = if own == Bypass { Auto } else { own };
            assert_eq!(started["permission_mode"], json!(expected), "{own:?}");
        }
        for user in [Access::Private, Access::Token, Access::Phone] {
            let params =
                json!({ "workspace": f.workspace, "permission_mode": "bypass_permissions" });
            f.call(user, "chat.create", params).await.unwrap();
        }
    }

    #[tokio::test]
    async fn nor_does_the_workspace_it_creates() {
        let f = Fixture::new().await;
        let me = f.chat(&f.workspace, "claude", Ask).await;
        let child = |mode: Option<PermissionMode>, background: bool| {
            json!({
                "parent": f.workspace, "prompt": "Fix it", "agent": "claude",
                "permission_mode": mode, "background": background,
            })
        };
        for background in [false, true] {
            let before = f.workspaces();
            let params = child(Some(Auto), background);
            refusal(f.call(agent(&me), "workspace.create", params).await);
            assert_eq!(f.workspaces(), before);
            for (asked, given) in [(None, Ask), (Some(Plan), Plan)] {
                let params = child(asked, background);
                let made = f.call(agent(&me), "workspace.create", params).await;
                let made = made.unwrap()["workspace"]["id"]
                    .as_str()
                    .unwrap()
                    .to_owned();
                assert_eq!(f.modes(&made), [given]);
            }
        }
        // A message starts no chat where there is none.
        let empty = f.workspace(json!({})).await;
        let hello = json!({ "chat": empty, "text": "Fix it" });
        let sent = f.call(agent(&me), "chat.send", hello).await;
        assert!(matches!(sent, Err(Error::NotFound(_))), "{sent:?}");
        assert_eq!(f.modes(&empty), []);
    }

    #[tokio::test]
    async fn its_mode_is_the_one_its_chat_runs_in() {
        let f = Fixture::new().await;
        let me = f.chat(&f.workspace, "claude", Plan).await;
        let start = async |mode: PermissionMode| {
            let params = json!({ "workspace": f.workspace, "permission_mode": mode });
            f.call(agent(&me), "chat.create", params).await
        };
        refusal(start(Ask).await);
        // The user approved its plan.
        let runs_in = |mode| {
            let event = ChatEvent::PermissionModeEffective { mode };
            f.d.chats.on_event(&me, event);
        };
        runs_in(Ask);
        start(Ask).await.unwrap();
        refusal(start(AcceptEdits).await);
        // That lasts as long as its session: it does not make it its chat's for good.
        let own = json!({ "chat": me, "permission_mode": "default" });
        refusal(f.call(agent(&me), "chat.configure", own).await);
        // It went back to planning.
        let bypass = f.chat(&f.workspace, "claude", Bypass).await;
        let event = ChatEvent::PermissionModeEffective { mode: Plan };
        f.d.chats.on_event(&bypass, event);
        for method in ["chat.create", "chat.configure"] {
            let params =
                json!({ "workspace": f.workspace, "chat": bypass, "permission_mode": "auto" });
            refusal(f.call(agent(&bypass), method, params).await);
        }
    }

    #[tokio::test]
    async fn an_agent_raises_no_chat_above_its_own_nor_its_own() {
        let f = Fixture::new().await;
        for own in MODES {
            let me = f.chat(&f.workspace, "claude", own).await;
            let other = f.chat(&f.workspace, "claude", Plan).await;
            for (rank, asked) in MODES.iter().enumerate() {
                let above = MODES[..rank].contains(&own);
                for chat in [&other, &me] {
                    let before = f.mode(chat);
                    let params = json!({ "chat": chat, "permission_mode": asked });
                    let done = f.call(agent(&me), "chat.configure", params).await;
                    if above {
                        refusal(done);
                        assert_eq!(f.mode(chat), before);
                    } else {
                        done.unwrap();
                        assert_eq!(f.mode(chat), *asked);
                    }
                    // As the user set it.
                    let params = json!({ "chat": me, "permission_mode": own });
                    f.call(Access::Private, "chat.configure", params)
                        .await
                        .unwrap();
                }
            }
            // What says nothing of the mode is any agent's to change.
            let params = json!({ "chat": other, "effort": "high" });
            f.call(agent(&me), "chat.configure", params).await.unwrap();
        }
    }

    #[tokio::test]
    async fn an_agent_answers_for_the_chats_it_leads_and_never_in_its_own() {
        let f = Fixture::new().await;
        let me = f.chat(&f.workspace, "claude", Auto).await;
        let beside = f.chat(&f.workspace, "claude", Plan).await;
        let elsewhere = f.workspace(json!({})).await;
        // Each leads a chat it delegates and one of a child workspace.
        let delegated = async |lead: &str| -> String {
            let params = json!({ "workspace": f.workspace, "agent": "claude" });
            let chat = f.call(agent(lead), "chat.create", params).await;
            chat.unwrap()["id"].as_str().unwrap().into()
        };
        let child = async |name: &str, parent: &str| {
            let child = json!({ "name": name, "parent": parent });
            f.chat(&f.workspace(child).await, "codex", Bypass).await
        };
        let led = [delegated(&me).await, child("mine", &f.workspace).await];
        let others = [
            beside.clone(),
            delegated(&beside).await,
            f.chat(&elsewhere, "claude", Plan).await,
            child("theirs", &elsewhere).await,
        ];
        for chat in [&me].into_iter().chain(&led).chain(&others) {
            f.asks(chat).await;
        }
        let allow = json!({ "type": "allow", "always": false });
        let deny = json!({ "type": "deny", "message": null });
        for response in [&allow, &deny] {
            // Its workspace's name stands for its first chat: its own.
            for chat in [&me, &f.workspace].into_iter().chain(&others) {
                refusal(f.answers(agent(&me), chat, response).await);
            }
            for chat in [&me].into_iter().chain(&led) {
                refusal(f.answers(Access::Agent, chat, response).await);
            }
        }
        for chat in [led[0].as_str(), &led[1], "mine"] {
            f.answers(agent(&me), chat, &allow).await.unwrap();
        }
        // The chat checked is the one answered, whatever becomes the first of its workspace.
        let answer = json!({ "chat": "mine", "request_id": "asks", "response": allow });
        let answer = json!({ "method": "chat.respond", "params": answer });
        let answer = serde_json::from_value(answer).unwrap();
        let checked = super::bounded(&f.d, Some(&me), answer).await.unwrap();
        assert_eq!(json!(checked)["params"]["chat"], led[1]);
        for chat in [&me].into_iter().chain(&others) {
            f.answers(Access::Private, chat, &allow).await.unwrap();
        }
    }

    #[tokio::test]
    async fn an_agent_writes_to_no_chat_with_more_rights_than_its_own() {
        let f = Fixture::new().await;
        for own in MODES {
            let me = f.chat(&f.workspace, "claude", own).await;
            for theirs in MODES {
                let other = f.chat(&f.workspace, "claude", theirs).await;
                let above =
                    MODES.iter().position(|m| *m == theirs) > MODES.iter().position(|m| *m == own);
                let calls = [
                    ("chat.send", json!({ "chat": other, "text": "Fix it" })),
                    ("chat.queue_set", json!({ "chat": other, "items": [] })),
                    ("chat.queue_send", json!({ "chat": other, "id": "none" })),
                ];
                for (method, params) in calls {
                    let done = f.call(agent(&me), method, params).await;
                    assert_eq!(
                        went_through(&done),
                        !above,
                        "{method} from {own:?} to {theirs:?}: {done:?}"
                    );
                }
            }
            let to_itself = json!({ "chat": me, "text": "And the tests" });
            assert!(went_through(
                &f.call(agent(&me), "chat.send", to_itself).await
            ));
        }
        // A design chat keeps to its folder, whoever writes to it.
        let params = json!({ "workspace": f.workspace, "kind": "design" });
        let design = f.call(Access::Private, "chat.create", params).await;
        let asked = json!({ "chat": design.unwrap()["id"], "text": "A login screen" });
        let me = f.chat(&f.workspace, "codex", Ask).await;
        assert!(went_through(&f.call(agent(&me), "chat.send", asked).await));
        // The user writes where they like.
        let bypass = f.chat(&f.workspace, "claude", Bypass).await;
        let hello = json!({ "chat": bypass, "text": "Go" });
        f.call(Access::Private, "chat.send", hello).await.unwrap();
    }

    #[tokio::test]
    async fn an_agent_kept_in_its_sandbox_leaves_approvals_to_the_user() {
        let f = Fixture::new().await;
        let child = json!({ "name": "child", "parent": f.workspace });
        let child = f.workspace(child).await;
        let theirs = f.chat(&child, "claude", Plan).await;
        f.asks(&theirs).await;
        let accept = json!({ "type": "elicitation", "action": "accept", "content": {} });
        let decline = json!({ "type": "elicitation", "action": "decline", "content": {} });
        let allow = json!({ "type": "allow", "always": false });
        let deny = json!({ "type": "deny", "message": "Not that one" });
        let answer = json!({ "type": "answer", "answers": { "Which one?": "The first" } });
        for (kind, mode, kept) in [
            ("codex", Plan, true),
            ("codex", Ask, true),
            ("codex", AcceptEdits, true),
            ("codex", Auto, false),
            ("codex", Bypass, false),
            // The user approves the command itself.
            ("claude", Ask, false),
            ("vibe", Ask, false),
        ] {
            let me = f.chat(&f.workspace, kind, mode).await;
            for approval in [&allow, &accept] {
                let answered = f.answers(agent(&me), &theirs, approval).await;
                assert_eq!(
                    !went_through(&answered),
                    kept,
                    "{kind} {mode:?}: {answered:?}"
                );
            }
            for other in [&deny, &decline, &answer] {
                let answered = f.answers(agent(&me), &theirs, other).await;
                answered.unwrap();
            }
        }
    }

    #[tokio::test]
    async fn an_agent_whose_chat_is_unknown_is_taken_for_the_most_careful() {
        let f = Fixture::new().await;
        let other = f.chat(&f.workspace, "claude", Auto).await;
        let params = json!({ "workspace": f.workspace, "kind": "design" });
        let design = f
            .call(Access::Private, "chat.create", params)
            .await
            .unwrap();
        let design = design["id"].as_str().unwrap();
        assert_eq!(f.mode(design), Auto);
        // None said, one that does not exist, a workspace's name, and a design chat's, whose mode
        // says nothing of what it may do.
        for unknown in [
            Access::Agent.into(),
            agent("nobody"),
            agent(&f.workspace),
            agent(design),
        ] {
            let params = json!({ "workspace": f.workspace });
            let started = f
                .call(unknown.clone(), "chat.create", params)
                .await
                .unwrap();
            assert_eq!(started["permission_mode"], "plan");
            for method in ["chat.create", "chat.configure"] {
                let params = json!({ "workspace": f.workspace, "chat": other, "permission_mode": "default" });
                refusal(f.call(unknown.clone(), method, params).await);
            }
            let params = json!({ "workspace": f.workspace, "repo": "repo" });
            refusal(f.call(unknown.clone(), "process.run", params).await);
        }
    }

    #[tokio::test]
    async fn what_starts_a_chat_without_a_choice_of_its_mode_is_refused_when_it_would_be_above() {
        let f = Fixture::new().await;
        let empty = f.workspace(json!({})).await;
        let alone = f.workspace(json!({})).await;
        let last = f.chat(&alone, "claude", Plan).await;
        let source = f.chat(&f.workspace, "claude", Auto).await;
        let params = json!({ "chat": source, "name": "Nightly" });
        let routine = f
            .call(Access::Private, "routine.create", params)
            .await
            .unwrap();
        let (routine, file) = (&routine["id"], routine["file"].as_str().unwrap());
        let raised = file.replace("\"auto\"", "\"bypass_permissions\"");
        assert_ne!(raised, file);
        let calls = [
            (
                "workspace.create",
                json!({ "workspace_share": "https://share.example.com/w/a" }),
                Auto,
            ),
            (
                "workspace.promote",
                json!({ "workspace": "schema-validation" }),
                Auto,
            ),
            ("chat.fork", json!({ "chat": source }), Auto),
            ("chat.close", json!({ "chat": last }), Auto),
            ("chat.delete", json!({ "chat": alone, "force": true }), Auto),
            ("pr.create", json!({ "workspace": empty }), Auto),
            (
                "routine.create",
                json!({ "chat": source, "name": "Weekly" }),
                Auto,
            ),
            (
                "routine.create_by_hand",
                json!({ "name": "Daily", "repos": ["repo"], "description": "Tidy up", "agent": "claude" }),
                Auto,
            ),
            (
                "routine.edit",
                json!({ "routine": routine, "file": raised }),
                Bypass,
            ),
        ];
        for (method, params, given) in calls {
            for own in MODES {
                let me = f.chat(&f.workspace, "claude", own).await;
                let above =
                    MODES.iter().position(|m| *m == given) > MODES.iter().position(|m| *m == own);
                if above {
                    let before = (f.workspaces(), f.modes(&alone), f.modes(&f.workspace).len());
                    refusal(f.call(agent(&me), method, params.clone()).await);
                    let after = (f.workspaces(), f.modes(&alone), f.modes(&f.workspace).len());
                    assert_eq!(before, after, "{method} from {own:?}");
                }
            }
            let me = f.chat(&f.workspace, "claude", given).await;
            let done = f.call(agent(&me), method, params).await;
            assert!(went_through(&done), "{method}: {done:?}");
        }
        // Its runs do what an agent writes for them, in the mode they have.
        let same = json!({ "routine": routine, "file": file.replace("Nightly", "Each night") });
        for (own, may) in [(Plan, false), (AcceptEdits, false), (Auto, true)] {
            let me = f.chat(&f.workspace, "claude", own).await;
            let edited = f.call(agent(&me), "routine.edit", same.clone()).await;
            assert_eq!(went_through(&edited), may, "{own:?}: {edited:?}");
        }
        let me = f.chat(&f.workspace, "claude", Plan).await;
        // A chat that does not exist is said not to.
        for method in ["chat.fork", "chat.close", "chat.delete"] {
            let answer = f
                .call(agent(&me), method, json!({ "chat": "nobody" }))
                .await;
            assert!(
                matches!(answer, Err(Error::NotFound(_))),
                "{method}: {answer:?}"
            );
        }
        // A chat that is not the last closes.
        let one_more = f.chat(&f.workspace, "claude", Auto).await;
        f.call(agent(&me), "chat.close", json!({ "chat": one_more }))
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn a_chat_it_delegates_a_task_to_runs_in_no_more_than_its_own_mode() {
        let f = Fixture::new().await;
        for (chosen, runs_in, given) in [
            (Auto, None, Auto),
            (Bypass, None, Bypass),
            (Auto, Some(Ask), Ask),
            (Auto, Some(Plan), Plan),
            (Plan, Some(Ask), Plan),
        ] {
            let me = f.chat(&f.workspace, "claude", chosen).await;
            if let Some(mode) = runs_in {
                let event = ChatEvent::PermissionModeEffective { mode };
                f.d.chats.on_event(&me, event);
            }
            let params = chauffeur_protocol::sidecar::ToolDelegateParams {
                chat_id: me,
                prompt: "Review the diff".into(),
                ..Default::default()
            };
            let started = f.d.chats.tool_delegate(params).await.unwrap();
            assert_eq!(f.mode(&started.chat), given, "{chosen:?} {runs_in:?}");
        }
    }

    /// Has a workspace run on another machine, which does not answer.
    fn moves_away(f: &Fixture, workspace: &str) {
        use crate::cloud_workspace_handoff::{Binding, Phase, State, Transfer};
        let peer = |c: &str| format!("12D3KooW{}", c.repeat(44));
        let digest = || Some("A".repeat(43));
        let state = State {
            version: 1,
            binding: Binding {
                workspace_id: workspace.into(),
                owner_peer_id: peer("1"),
                controller_peer_id: peer("2"),
            },
            revision: 7,
            epoch: 2,
            execution_peer_id: peer("3"),
            transfer: Some(Transfer {
                operation_id: uuid::Uuid::now_v7().to_string(),
                source_peer_id: peer("1"),
                target_peer_id: peer("3"),
                source_epoch: 1,
                phase: Phase::Committed,
                source_stop_digest: digest(),
                snapshot_digest: digest(),
                destination_receipt_digest: digest(),
            }),
        };
        let state = serde_json::to_string(&state).unwrap();
        let store = &f.d.store;
        assert!(
            store
                .workspace_fence_cas(workspace, None, Some(&state))
                .unwrap()
        );
        // The name a workspace has once a transfer this daemon did not drive moved it.
        let machine =
            "[[transfer.machines]]\nname = \"another machine\"\nsocket = \"/nowhere.sock\"";
        let machine: toml_edit::DocumentMut = machine.parse().unwrap();
        let add = |doc: &mut toml_edit::DocumentMut| {
            doc.insert("transfer", machine["transfer"].clone());
        };
        f.d.settings.update(add).unwrap();
    }

    #[tokio::test]
    async fn what_goes_to_another_machine_is_held_to_the_same_rights() {
        let f = Fixture::new().await;
        let away = f.workspace(json!({ "name": "away" })).await;
        let there = f.chat(&away, "claude", Plan).await;
        let child = json!({ "name": "child", "parent": f.workspace });
        let child = f.workspace(child).await;
        let in_child = f.chat(&child, "claude", Plan).await;
        moves_away(&f, &away);
        moves_away(&f, &child);
        let was_sent = |answer: Result<Value>| match answer {
            Err(Error::Unavailable(why)) => assert!(why.contains("another machine"), "{why}"),
            other => panic!("not sent: {other:?}"),
        };
        let me = f.chat(&f.workspace, "claude", Auto).await;
        let start = |mode: &str| json!({ "workspace": away, "permission_mode": mode });
        refusal(
            f.call(agent(&me), "chat.create", start("bypass_permissions"))
                .await,
        );
        was_sent(f.call(agent(&me), "chat.create", start("auto")).await);
        let raise = |mode: &str| json!({ "chat": there, "permission_mode": mode });
        refusal(
            f.call(agent(&me), "chat.configure", raise("bypass_permissions"))
                .await,
        );
        was_sent(f.call(agent(&me), "chat.configure", raise("auto")).await);
        let allow = json!({ "type": "allow", "always": false });
        refusal(f.answers(agent(&me), &there, &allow).await);
        was_sent(f.answers(agent(&me), &in_child, &allow).await);
        let hello = |chat: &str| json!({ "chat": chat, "text": "Fix it" });
        refusal(f.call(agent(&me), "chat.send", hello(&there)).await);
        was_sent(f.call(agent(&me), "chat.send", hello(&in_child)).await);
        // The mode it has there now is not known here.
        let fork = json!({ "chat": there });
        refusal(f.call(agent(&me), "chat.fork", fork.clone()).await);
        let bypass = f.chat(&f.workspace, "claude", Bypass).await;
        was_sent(f.call(agent(&bypass), "chat.fork", fork).await);
        let codex = f.chat(&f.workspace, "codex", Ask).await;
        let run = json!({ "workspace": away, "repo": "repo" });
        refusal(f.call(agent(&codex), "process.run", run.clone()).await);
        was_sent(f.call(agent(&me), "process.run", run).await);
    }

    /// Declares a run script in the user's workspace, which leaves a file behind once it runs.
    fn run_script(f: &Fixture) -> PathBuf {
        let marker = f.root.path().join("ran");
        let row = f.d.workspaces.row(&f.workspace).unwrap();
        let folder = Path::new(&row.path).join("repo/.chauffeur");
        std::fs::create_dir_all(&folder).unwrap();
        let settings = format!(
            "[scripts.run.dev]\ncommand = \"touch {} && sleep 20\"\ndefault = true\n",
            marker.display()
        );
        std::fs::write(folder.join("settings.toml"), settings).unwrap();
        marker
    }

    #[tokio::test]
    async fn an_agent_kept_in_its_sandbox_has_no_command_of_the_workspace_run() {
        let f = Fixture::new().await;
        let marker = run_script(&f);
        let run = json!({ "workspace": f.workspace, "repo": "repo" });
        let nowhere = json!({ "workspace": "nowhere", "name": "aws", "process": "none" });
        let transfer = json!({
            "workspace": "nowhere",
            "source": { "kind": "here" }, "destination": { "kind": "machine", "name": "vm" },
        });
        let backup = json!({
            "workspace": "nowhere", "worker": "vm", "epoch": 1, "backup": "b", "affected_workspaces": [],
        });
        let merge = json!({ "workspace": "nowhere", "method": "squash", "prs": [] });
        let share = json!({ "workspace": "nowhere", "guests": [] });
        let file = json!({ "workspace": "nowhere", "path": "a.md", "reviewers": [] });
        let design = json!({ "chat": "nobody", "reviewers": [] });
        let worker = json!({ "name": "nowhere" });
        let others = [
            ("process.setup", &nowhere),
            ("workspace.archive", &nowhere),
            ("workspace.restore", &nowhere),
            ("session.list", &nowhere),
            ("session.check", &nowhere),
            ("session.ensure", &nowhere),
            ("cloud.transfer.start", &transfer),
            ("cloud.backup.recover", &backup),
            ("workspace.open", &nowhere),
            ("pr.merge", &merge),
            ("workspace.share_start", &share),
            ("workspace.share_update", &share),
            ("files.share_start", &file),
            ("files.share_update", &file),
            ("design.share_start", &design),
            ("design.share_update", &design),
            ("worker.delete", &worker),
        ];
        for mode in [Plan, Ask, AcceptEdits] {
            let me = f.chat(&f.workspace, "codex", mode).await;
            let why = refusal(f.call(agent(&me), "process.run", run.clone()).await);
            assert!(why.contains("press Run"), "{why}");
            for (method, params) in others {
                refusal(f.call(agent(&me), method, params.clone()).await);
            }
        }
        tokio::time::sleep(std::time::Duration::from_millis(300)).await;
        assert!(f.d.procs.list(&f.workspace).is_empty() && !marker.exists());
        for (kind, mode) in [
            ("codex", Auto),
            ("codex", Bypass),
            ("claude", Ask),
            ("vibe", Ask),
        ] {
            let me = f.chat(&f.workspace, kind, mode).await;
            for (method, params) in others {
                let answer = f.call(agent(&me), method, params.clone()).await;
                assert!(
                    went_through(&answer),
                    "{kind} {mode:?} {method}: {answer:?}"
                );
            }
            let run = f.call(agent(&me), "process.run", run.clone()).await;
            for _ in 0..100 {
                if marker.exists() {
                    break;
                }
                tokio::time::sleep(std::time::Duration::from_millis(50)).await;
            }
            std::fs::remove_file(&marker).unwrap();
            let run = run.unwrap();
            f.d.procs.stop(run["id"].as_str().unwrap()).await;
        }
    }
}
