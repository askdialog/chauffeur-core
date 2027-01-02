//! Who may call what, and where a call about a moved workspace goes. Every `ClientCall` variant
//! declares both beside it (`#[access(..)]`, `#[relay(..)]`): a method without them does not
//! compile, so none is open, or relayed, by accident.
//!
//! The private Unix socket serves the user's CLI, the mobile host, and the agents, whose sandbox
//! reaches it (the `chauffeur` command is theirs by design). The daemon tells an agent apart by its
//! process: a descendant of a sidecar the daemon started.

use crate::client::ClientCall;
use crate::cloud_transfer::TransferEndpoint;
use crate::methods::Method;

/// What a connection may call.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Access {
    /// The Unix socket, from a process that is not an agent's: everything, endpoint trust included.
    Private,
    /// The Unix socket, from a process under a sidecar: what an agent may do in a workspace.
    Agent,
    /// The Unix socket, for the phone: from the mobile host the daemon supervises, or a phone
    /// session's connection that says so. The user's rights, as `Private`, the host forwarding
    /// only the phone's methods. Kept apart for what stays on the
    /// Mac (`chauffeurd`'s `reviews::PERMISSIONS_STAY_ON_THE_MAC`).
    Phone,
    /// The TCP endpoint with the daemon's token: the app.
    Token,
    /// A browser's Office session: the methods marked `office` only.
    Office,
}

/// Who a method is for.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Scope {
    /// Every connection.
    Any,
    /// The user's own clients, the app included, never an agent: terminals, settings, updates.
    User,
    /// The app only: a shell command run from the composer leaves an agent's sandbox, and the
    /// phones' pairing page works in the window the app opens.
    App,
    /// The user over the private Unix socket only: endpoint trust, devices, cloud peers.
    Owner,
}

/// What becomes of a call about a workspace that runs on another machine (docs/workspace-relay.md).
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Relay {
    /// Answered here, whatever the workspace.
    Local,
    /// Sent to the machine the workspace runs on: the user acts on it.
    Act,
    /// Sent there too, but a read a client makes on its own to show the workspace, which does not
    /// keep it from being reminded of as idle.
    Read,
    /// Refused: it opens one of the workspace's files with an app of this machine, where its
    /// files are not.
    Here,
}

/// Who `call` is for: its method's scope, narrowed by its params.
pub fn scope(call: &ClientCall) -> Scope {
    match call {
        // Sockets named directly are the CLI's; apps name the machines of `[transfer]`.
        ClientCall::CloudTransferStart(p) | ClientCall::CloudTransferCancel(p)
            if p.controller.is_some()
                || matches!(p.source, TransferEndpoint::Socket { .. })
                || matches!(p.destination, TransferEndpoint::Socket { .. }) =>
        {
            Scope::Owner
        }
        _ => call.method().scope(),
    }
}

/// Refuses a call the connection may not make, saying who may.
pub fn check(access: Access, call: &ClientCall) -> Result<(), String> {
    let method = call.method().name();
    if access == Access::Office {
        // Its subscription follows the registry and the Office only, never a chat.
        let allowed = call.method().office()
            && !matches!(call, ClientCall::EventsSubscribe(p)
                if p.all || !p.workspaces.is_empty() || !p.chats.is_empty());
        return match allowed {
            true => Ok(()),
            false => Err(format!(
                "The Office in the browser may not call {method}: do it in the Chauffeur app"
            )),
        };
    }
    let refusal = match (scope(call), access) {
        (Scope::Any, _) => return Ok(()),
        (Scope::Owner, Access::Private | Access::Phone) => return Ok(()),
        (Scope::Owner, Access::Agent) => {
            format!("An agent may not call {method}: endpoint trust is the user's")
        }
        (Scope::Owner, _) => "Endpoint trust is only available over the private Unix socket".into(),
        (Scope::User, Access::Private | Access::Phone | Access::Token) => return Ok(()),
        (Scope::User, _) => {
            format!(
                "An agent may not call {method}: terminals, settings and updates are the user's"
            )
        }
        (Scope::App, Access::Token) => return Ok(()),
        (Scope::App, _) => match call {
            ClientCall::MobilePairingKey(_) => {
                "Phones are connected from the Chauffeur app only: open it there"
            }
            _ => "Shell commands run from the app's composer only",
        }
        .into(),
    };
    Err(refusal)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::client::ClientMethod;
    use crate::client::{RemoteDeviceParams, ShellParams};
    use crate::methods::Method;
    use serde_json::json;

    fn call(method: &str, params: serde_json::Value) -> ClientCall {
        serde_json::from_value(json!({ "method": method, "params": params })).unwrap()
    }

    #[test]
    fn only_the_owner_can_read_presence_and_phone_receipts() {
        for method in ["remote.presence", "inbox.phone"] {
            let request = call(method, json!({}));
            assert!(check(Access::Private, &request).is_ok());
            assert!(check(Access::Agent, &request).is_err());
            assert!(!request.method().phone());
        }
    }

    #[test]
    fn endpoint_trust_is_the_user_s_over_the_private_socket_only() {
        let revoke = ClientCall::RemoteRevoke(RemoteDeviceParams {
            device_id: "d".into(),
        });
        assert!(check(Access::Private, &revoke).is_ok());
        for access in [Access::Agent, Access::Token, Access::Office] {
            assert!(check(access, &revoke).is_err(), "{access:?}");
        }
        assert_eq!(
            check(Access::Agent, &revoke).unwrap_err(),
            "An agent may not call remote.revoke: endpoint trust is the user's"
        );
    }

    #[test]
    fn a_transfer_naming_a_socket_or_a_controller_is_the_user_s() {
        let to_machine = call(
            "cloud.transfer.start",
            json!({"workspace":"w","source":{"kind":"here"},"destination":{"kind":"machine","name":"vm"}}),
        );
        assert_eq!(scope(&to_machine), Scope::Any);
        let to_socket = call(
            "cloud.transfer.start",
            json!({"workspace":"w","source":{"kind":"here"},"destination":{"kind":"socket","path":"/tmp/x.sock"}}),
        );
        assert_eq!(scope(&to_socket), Scope::Owner);
        let with_controller = call(
            "cloud.transfer.cancel",
            json!({"workspace":"w","source":{"kind":"here"},"destination":{"kind":"machine","name":"vm"},"controller":"/tmp/c.sock"}),
        );
        assert_eq!(scope(&with_controller), Scope::Owner);
    }

    #[test]
    fn an_agent_keeps_its_workspace_but_not_the_user_s_terminals_settings_or_daemon() {
        for method in [
            "workspace.list",
            "chat.send",
            "process.run",
            "worktree.add",
            "files.read",
            "settings.get",
        ] {
            let params = match method {
                "chat.send" => json!({"chat":"c","text":"hi"}),
                "process.run" => json!({"workspace":"w","repo":"r"}),
                "worktree.add" => json!({"workspace":"w","repos":["r"]}),
                "files.read" => json!({"workspace":"w","path":"a"}),
                _ => json!({}),
            };
            let call = call(method, params);
            assert!(check(Access::Agent, &call).is_ok(), "{method}");
        }
        for method in [
            "terminal.list",
            "settings.set",
            "slack.login",
            "slack.poll",
            "slack.cancel",
            "slack.logout",
            "slack.context",
            "slack.status",
            "slack.receive",
            "daemon.shutdown",
            "update.install",
            "repos.create",
            "process.save_command",
            "setup.seen",
            "files.write",
            "mobile.configure",
        ] {
            let params = match method {
                "terminal.list" => json!({"workspace":"w"}),
                "slack.receive" => json!({"focused":false,"ack":null}),
                "slack.context" => json!({"link":"chauffeur://slack/test"}),
                "repos.create" => json!({"owner":"o","name":"n","private":true}),
                "process.save_command" => {
                    json!({"workspace":"w","repo":"r","command":"c","keep":"me"})
                }
                "setup.seen" => json!({"repo":"r","command":"c","exit_code":1}),
                "files.write" => json!({"workspace":"w","path":"a","text":""}),
                "mobile.configure" => json!({"enabled":true,"relay":"","operator_token":null}),
                _ => json!({}),
            };
            let call = call(method, params);
            let error = check(Access::Agent, &call).unwrap_err();
            assert!(
                error.starts_with("An agent may not call"),
                "{method}: {error}"
            );
            assert!(check(Access::Private, &call).is_ok(), "{method}");
            assert!(check(Access::Token, &call).is_ok(), "{method}");
        }
    }

    #[test]
    fn database_credentials_and_queries_are_available_only_to_the_users_clients() {
        for (method, params) in [
            ("database.list", json!({"workspace":null})),
            (
                "database.query",
                json!({"connection":"db","workspace":"w","request":"q","sql":"SELECT 1"}),
            ),
            ("database.cancel", json!({"request":"q"})),
            (
                "database.delete",
                json!({"connection":"db","workspace":"w"}),
            ),
        ] {
            let call = call(method, params);
            for access in [Access::Agent, Access::Office] {
                assert!(check(access, &call).is_err(), "{method} {access:?}");
            }
            for access in [Access::Private, Access::Token] {
                assert!(check(access, &call).is_ok(), "{method} {access:?}");
            }
        }
    }

    #[test]
    fn shell_commands_are_the_app_s_only() {
        let shell = ClientCall::ChatShell(ShellParams {
            chat: "c".into(),
            command: "id".into(),
        });
        assert!(check(Access::Token, &shell).is_ok());
        for access in [Access::Private, Access::Agent] {
            assert_eq!(
                check(access, &shell).unwrap_err(),
                "Shell commands run from the app's composer only"
            );
        }
    }

    #[test]
    fn a_key_to_the_pairing_page_is_the_app_s_only() {
        let key = call("mobile.pairing_key", json!({}));
        assert!(check(Access::Token, &key).is_ok());
        for access in [
            Access::Private,
            Access::Agent,
            Access::Phone,
            Access::Office,
        ] {
            assert!(check(access, &key).is_err(), "{access:?}");
        }
        assert_eq!(
            check(Access::Agent, &key).unwrap_err(),
            "Phones are connected from the Chauffeur app only: open it there"
        );
        assert_eq!(ClientMethod::MobilePairingKey.relay(), Relay::Local);
    }

    #[test]
    fn opening_the_development_services_panel_is_a_read_and_saving_them_is_not() {
        assert_eq!(ClientMethod::ServicesDetect.relay(), Relay::Read);
        assert_eq!(ClientMethod::ServicesSave.relay(), Relay::Act);
        assert_eq!(ClientMethod::ChatSend.relay(), Relay::Act);
        assert_eq!(ClientMethod::TerminalInput.relay(), Relay::Act);
        // Its files are on the machine it runs on, not here.
        assert_eq!(ClientMethod::FilesOpen.relay(), Relay::Here);
        assert_eq!(ClientMethod::OpenApps.relay(), Relay::Local);
    }

    #[test]
    fn uploads_stay_here_and_images_are_read_where_the_workspace_runs() {
        assert_eq!(ClientMethod::AttachmentUpload.relay(), Relay::Local);
        assert_eq!(ClientMethod::AttachmentRead.relay(), Relay::Read);
        assert_eq!(ClientMethod::ChatImage.relay(), Relay::Read);
    }

    #[test]
    fn only_selected_phone_methods_require_a_user() {
        for method in ClientMethod::ALL {
            if matches!(
                method,
                ClientMethod::AttachmentRead
                    | ClientMethod::ChatImage
                    | ClientMethod::AttachmentUpload
                    | ClientMethod::DesignResource
                    | ClientMethod::SessionLogin
                    | ClientMethod::ReviewsInfo
                    | ClientMethod::ReviewsDecide
                    | ClientMethod::ReviewsUndo
                    | ClientMethod::ReviewsPrepareFix
                    | ClientMethod::RoutineDecide
                    | ClientMethod::PrMergeReady
                    | ClientMethod::InboxLater
                    | ClientMethod::InboxSetLater
                    | ClientMethod::SetupSeen
            ) {
                assert!(method.phone());
                assert!(!method.office());
                assert_eq!(method.scope(), Scope::User);
            } else if method.phone() || method.office() {
                assert_eq!(method.scope(), Scope::Any, "{method:?}");
            }
        }
    }

    #[test]
    fn agents_and_the_phone_read_a_board_and_only_the_user_changes_it_where_the_workspace_runs() {
        assert_eq!(ClientMethod::BoardGet.scope(), Scope::Any);
        assert_eq!(ClientMethod::BoardGet.relay(), Relay::Read);
        assert_eq!(ClientMethod::BoardUpdate.scope(), Scope::User);
        assert_eq!(ClientMethod::BoardUpdate.relay(), Relay::Act);
        let update: ClientCall = serde_json::from_value(json!({
            "method": "board.update",
            "params": { "workspace": "w", "ops": [{ "op": "remove", "id": "s1" }] },
        }))
        .unwrap();
        assert!(check(Access::Agent, &update).is_err());
        assert!(check(Access::Token, &update).is_ok());
        assert!(check(Access::Private, &update).is_ok());
        assert!(ClientMethod::BoardGet.phone() && !ClientMethod::BoardUpdate.phone());
        assert!(!ClientMethod::BoardGet.office() && !ClientMethod::BoardUpdate.office());
    }

    #[test]
    fn the_phone_merges_a_pull_request_but_opens_none_and_runs_no_routine() {
        for method in [
            ClientMethod::PrStatus,
            ClientMethod::PrDescribe,
            ClientMethod::PrMergeReady,
            ClientMethod::RoutineList,
            ClientMethod::RoutineDecide,
            ClientMethod::WorkspaceWait,
        ] {
            assert!(method.phone(), "{method:?}");
        }
        assert_eq!(ClientMethod::PrMergeReady.scope(), Scope::User);
        for method in [
            // The Mac's: the forge alone decides what it merges.
            ClientMethod::PrMerge,
            ClientMethod::PrCreate,
            ClientMethod::PrOverview,
            ClientMethod::RoutineRun,
            ClientMethod::RoutineEdit,
            ClientMethod::RoutineSetActive,
        ] {
            assert!(!method.phone(), "{method:?}");
        }
    }

    #[test]
    fn the_phone_reaches_reviews_but_not_their_refresh_nor_follow_up() {
        for method in [
            ClientMethod::ReviewsInfo,
            ClientMethod::ReviewsDecide,
            ClientMethod::ReviewsUndo,
            ClientMethod::ReviewsPrepareFix,
        ] {
            assert!(method.phone(), "{method:?}");
        }
        for method in [
            ClientMethod::ReviewsRefresh,
            ClientMethod::ReviewsStart,
            ClientMethod::ReviewsFollowUp,
        ] {
            assert!(!method.phone(), "{method:?}");
        }
        let decide = call(
            "reviews.decide",
            json!({"subject_ids":["s"],"action":"apply","note":null,"idempotency_key":"k"}),
        );
        assert!(check(Access::Phone, &decide).is_ok());
        assert!(check(Access::Agent, &decide).is_err());
    }

    #[test]
    fn a_dictation_is_the_user_s_and_stays_on_this_computer() {
        for (method, params) in [
            ("dictation.status", json!({})),
            ("dictation.download", json!({})),
            ("dictation.remove", json!({})),
            ("dictation.transcribe", json!({ "audio": "" })),
            ("dictation.preview", json!({ "audio": "" })),
        ] {
            let call = call(method, params);
            assert!(check(Access::Token, &call).is_ok(), "{method}");
            assert!(check(Access::Private, &call).is_ok(), "{method}");
            assert!(check(Access::Agent, &call).is_err(), "{method}");
            assert!(check(Access::Office, &call).is_err(), "{method}");
            assert_eq!(call.method().relay(), Relay::Local, "{method}");
            assert!(!call.method().phone(), "{method}");
        }
    }

    #[test]
    fn saved_prompts_are_never_relayed_nor_offered_to_the_phone() {
        for method in [
            ClientMethod::PromptsList,
            ClientMethod::PromptsSave,
            ClientMethod::PromptsDelete,
        ] {
            assert_eq!(method.relay(), Relay::Local, "{method:?}");
            assert!(!method.phone(), "{method:?}");
        }
    }
}
