//! Dispatch of client calls. Subscriptions are handled by the server, which owns the connection.

use std::sync::Arc;
use std::time::Duration;

use chauffeur_protocol::client::{
    ChatsResult, ClientCall, EmptyParams, HelloResult, HistoryResult, LoginSessionsResult,
    ReposListResult, SectionsResult, WorkspacesResult,
};
use chauffeur_protocol::{MIN_PROTOCOL_VERSION, PROTOCOL_VERSION};
use serde_json::Value;

use std::path::PathBuf;

use chauffeur_protocol::client::{
    CommandsListResult, DiffResult, FileContent, FileKind, FilesListResult, LinearIssuesResult,
    LinearProjectsResult, LinearSearchResult, LinearStatesResult, LoadoutParams, MergePrsResult,
    ModelsListResult, OpenAppsResult, PrOverviewResult, PrStatusResult, QueueResult,
    RemoteDeviceInfo, RemotePresence, ShippedResult, TerminalCwdResult, TerminalSnapshotResult,
    TerminalsResult,
};
use chauffeur_protocol::events::RegistryEvent;

use crate::access::Access;
use crate::chats::AgentCall;
use crate::git::Git;
use crate::store::EventFilter;
use crate::terminals::OpenSpec;
use crate::{Daemon, Error, Result, diff, files, inbox, models, open, prs, sections};

/// Who makes a call.
#[derive(Clone, Debug)]
pub struct Caller {
    pub access: Access,
    /// The chat an agent's command comes from (`access::chat_of`).
    pub chat: Option<String>,
}

impl From<Access> for Caller {
    fn from(access: Access) -> Caller {
        Caller { access, chat: None }
    }
}

/// A call as the connection that made it, answered by the machine its workspace runs on. The
/// phone's decisions on Reviews are checked as the phone's (`reviews::PERMISSIONS_STAY_ON_THE_MAC`),
/// and its answers carry what it shows. An agent's calls are held to its rights (`agent_rights`),
/// and those on the chats it delegates are its own, never taken for the user's.
pub async fn handle_from(
    daemon: &Arc<Daemon>,
    caller: impl Into<Caller>,
    mut call: ClientCall,
) -> Result<Value> {
    let Caller { access, chat } = caller.into();
    if access == Access::Agent {
        let bounded = apart(|| crate::agent_rights::bounded(daemon, chat.as_deref(), call));
        call = bounded.await?;
    }
    if let Some(target) = daemon.relay.target(daemon, &call).await? {
        if target.acts {
            daemon.idle_reminders.active(daemon, &target.workspace);
        }
        return apart(|| daemon.relay.forward(daemon, &target.machine, call)).await;
    }
    if let Some(chat) = chat.filter(|_| access == Access::Agent) {
        refuse_internal(daemon, &call)?;
        call = match apart(|| daemon.chats.agent_call(&chat, call)).await? {
            AgentCall::Answered(value) => return Ok(value),
            AgentCall::Other(call) => *call,
        };
    }
    let wrote = match access {
        Access::Agent => None,
        _ => crate::proposals::written_by(&call),
    };
    let value = answer_from(daemon, access, call).await?;
    if let Some(wrote) = wrote {
        crate::proposals::user_wrote(daemon, wrote, &value);
    }
    Ok(value)
}

async fn answer_from(daemon: &Arc<Daemon>, access: Access, call: ClientCall) -> Result<Value> {
    if access != Access::Phone {
        return handle(daemon, call).await;
    }
    let reviews = matches!(
        call,
        ClientCall::ReviewsInfo(_)
            | ClientCall::ReviewsDecide(_)
            | ClientCall::ReviewsUndo(_)
            | ClientCall::ReviewsPrepareFix(_)
    );
    let automations = matches!(
        call,
        ClientCall::RoutineList(_) | ClientCall::RoutineDecide(_)
    );
    // The history comes by pages, which the host sizes with the phone.
    let paged = matches!(call, ClientCall::EventsHistory(_));
    let mut value = match call {
        ClientCall::ConnectionsList(_)
        | ClientCall::ConnectionsConnect(_)
        | ClientCall::ConnectionsSetLevel(_)
        | ClientCall::ConnectionsDisconnect(_)
        | ClientCall::ConnectionsCancel(_) => {
            return Err(Error::Refused(
                "Manage connections on your computer.".into(),
            ));
        }
        ClientCall::ReviewsDecide(params) => {
            let info = Box::pin(crate::reviews::decide(
                daemon,
                params,
                crate::reviews::Origin::Phone,
            ))
            .await?;
            daemon.events.registry(RegistryEvent::ReviewsChanged);
            to_value(info)?
        }
        call => handle(daemon, call).await?,
    };
    if reviews {
        value = phone_reviews(value)?;
    }
    if automations {
        phone_automations(&mut value);
    }
    if !paged && too_large_for_a_phone(&value) {
        return Err(Error::Unavailable(
            "This is too large to show on the phone: open it on your Mac.".into(),
        ));
    }
    Ok(value)
}

/// Under the phone session's 1 MiB message limit, with room for the host's envelope.
const PHONE_ANSWER_BYTES: usize = 900 * 1024;

/// One over it is refused here, small, rather than closing the phone's connection on its way.
fn too_large_for_a_phone(value: &Value) -> bool {
    serde_json::to_vec(value).map_or(0, |bytes| bytes.len()) > PHONE_ANSWER_BYTES
}

/// What an automation does and when, without its instructions nor its file: the phone shows
/// neither.
fn phone_automations(value: &mut Value) {
    let trim = |routine: &mut Value| {
        if routine["file"].is_string() {
            routine["file"] = "".into();
            routine["spec"]["prompt"] = "".into();
        }
    };
    match value.get_mut("routines").and_then(Value::as_array_mut) {
        Some(routines) => routines.iter_mut().for_each(trim),
        None => trim(value),
    }
}

/// A Reviews answer as the phone shows it: the subjects and what moved. Patterns, experiments,
/// report history and follow-ups stay on the Mac's screen. One still too large says that a
/// decision sent is recorded all the same.
pub(crate) fn phone_reviews(mut value: Value) -> Result<Value> {
    if let Some(info) = value.as_object_mut() {
        info.insert("projection".into(), Value::Null);
        info.insert("reports".into(), Value::Array(Vec::new()));
        info.insert("followups".into(), Value::Array(Vec::new()));
    }
    if too_large_for_a_phone(&value) {
        return Err(Error::Unavailable("The weekly review is too large to show on the phone: open the Inbox on your Mac. A decision sent was recorded there.".into()));
    }
    Ok(value)
}

pub async fn handle(daemon: &Arc<Daemon>, call: ClientCall) -> Result<Value> {
    let mut call = daemon.repos.under_current_names(call);
    daemon.uploads.resolve(&mut call)?;
    refuse_internal(daemon, &call)?;
    if let Some(extension) = crate::extensions::owner(call.method()) {
        return daemon.extensions.dispatch(daemon, extension, call).await;
    }
    // Transfers reenter RPC for local endpoints. Keep their outer dispatch out of the large
    // general handler's poll frame so two copies cannot overflow a default worker stack.
    match call {
        ClientCall::CloudTransferStart(p) => {
            to_value(crate::cloud_transfer_driver::start(daemon, p).await?)
        }
        ClientCall::CloudTransferCancel(p) => {
            to_value(crate::cloud_transfer_driver::cancel(daemon, p).await?)
        }
        call => handle_other(daemon, call).await,
    }
}

/// The daemon's own workspaces (the brands' chats) are never changed as a user's workspace: a
/// client reaching one by its id (the CLI) is refused, as if it did not exist.
fn refuse_internal(daemon: &Daemon, call: &ClientCall) -> Result<()> {
    let key = match call {
        ClientCall::WorkspaceAddRepo(p) => &p.workspace,
        ClientCall::WorkspaceArchive(p) => &p.workspace,
        ClientCall::SecurityAuditList(p) => &p.workspace,
        ClientCall::SecurityAuditReport(p) | ClientCall::SecurityAuditCancel(p) => &p.workspace,
        ClientCall::WorkspaceRestore(p) | ClientCall::WorkspaceMarkUnread(p) => &p.workspace,
        ClientCall::WorkspaceRename(p) => &p.workspace,
        ClientCall::WorkspaceRetitle(p) => &p.workspace,
        ClientCall::WorkspacePromote(p) => &p.workspace,
        ClientCall::WorkspaceSetTickets(p) => &p.workspace,
        ClientCall::WorkspacePin(p) => &p.workspace,
        ClientCall::WorkspaceMove(p) => &p.workspace,
        ClientCall::WorkspaceSetSection(p) => &p.workspace,
        ClientCall::WorkspaceShareStart(p) | ClientCall::WorkspaceShareUpdate(p) => &p.workspace,
        ClientCall::CloudTransferStart(p) => &p.workspace,
        ClientCall::ChatCreate(p) => &p.workspace,
        ClientCall::BoardGet(p) => &p.workspace,
        ClientCall::BoardUpdate(p) => &p.workspace,
        _ => return Ok(()),
    };
    match daemon.store.find_workspace(key)? {
        Some(row) if daemon.store.is_internal_workspace(&row.id)? => {
            Err(Error::not_found(format!("workspace {key}")))
        }
        _ => Ok(()),
    }
}

/// Builds what a call awaits out of the handler's frame, on the heap. In a debug build that frame
/// holds the future of every call awaited there, whichever one runs, and transfers enter it twice:
/// 900 KiB of a worker's 2 MiB, before each had its own, which a deep enough call overflowed.
#[inline(never)]
fn apart<'a, T, F>(
    build: impl FnOnce() -> F,
) -> std::pin::Pin<Box<dyn std::future::Future<Output = T> + Send + 'a>>
where
    F: std::future::Future<Output = T> + Send + 'a,
{
    Box::pin(build())
}

/// The answer of a call that awaits one thing, built in the same way.
#[inline(never)]
fn answer<'a, T, E, F>(
    build: impl FnOnce() -> F,
) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<Value>> + Send + 'a>>
where
    T: serde::Serialize,
    Error: From<E>,
    F: std::future::Future<Output = std::result::Result<T, E>> + Send + 'a,
{
    let answer = build();
    Box::pin(async move { to_value(answer.await?) })
}

/// Each call that awaits does it in `answer` or `apart`, or in the handler of its family, boxed too.
async fn handle_other(daemon: &Arc<Daemon>, call: ClientCall) -> Result<Value> {
    match call {
        ClientCall::DatabaseList(..)
        | ClientCall::DatabaseSave(..)
        | ClientCall::DatabaseDelete(..)
        | ClientCall::DatabaseTest(..)
        | ClientCall::DatabaseSchema(..)
        | ClientCall::DatabaseQuery(..)
        | ClientCall::DatabaseApply(..)
        | ClientCall::DatabaseCancel(..)
        | ClientCall::DatabaseHistory(..)
        | ClientCall::OfficeState(..)
        | ClientCall::OfficeSignIn(..)
        | ClientCall::OfficeSignOut(..)
        | ClientCall::OfficeSetVisibility(..)
        | ClientCall::OfficeSetMedia(..)
        | ClientCall::OfficeSetSkin(..)
        | ClientCall::OfficeSignal(..)
        | ClientCall::OfficeSay(..)
        | ClientCall::OfficeClear(..)
        | ClientCall::OfficeJukebox(..)
        | ClientCall::OfficeJukeboxResolve(..)
        | ClientCall::OfficeSpend(..)
        | ClientCall::OfficeUpgrade(..)
        | ClientCall::OfficeChangeClass(..)
        | ClientCall::OfficeChooseClass(..)
        | ClientCall::OfficeAttack(..)
        | ClientCall::OfficeStrikeDummy(..)
        | ClientCall::OfficeOpenInBrowser(..)
        | ClientCall::OfficeBrowserLink(..)
        | ClientCall::OfficeMove(..)
        | ClientCall::WorkspaceMoveHouse(..) => {
            unreachable!("extension methods are dispatched by their host")
        }
        ClientCall::ExtensionsList(_) => to_value(crate::extensions::list(daemon)?),
        ClientCall::ExtensionsSet(p) => to_value(daemon.extensions.set(daemon, p)?),
        ClientCall::ExtensionsConfigure(p) => to_value(daemon.extensions.configure(daemon, p)?),
        ClientCall::ExtensionsManage(p) => to_value(daemon.extensions.manage(daemon, p)?),
        ClientCall::ExtensionsCall(p) => {
            apart(move || async move { daemon.extensions.call(p).await }).await
        }
        ClientCall::ExtensionsAsk(p) => answer(|| daemon.extensions.ask(daemon, p)).await,
        ClientCall::ExtensionsWatch(_) => Err(Error::BadRequest(
            "Extension views require a persistent connection; subscribe through the WebSocket"
                .into(),
        )),
        ClientCall::IdentityState(_) => to_value(crate::identity::state(daemon)?),
        ClientCall::IdentitySignIn(_) => answer(|| crate::identity::sign_in(daemon)).await,
        ClientCall::IdentitySignOut(_) => to_value(crate::identity::sign_out(daemon)?),
        ClientCall::BoardGet(p) => to_value(crate::board::get(daemon, &p.workspace)?),
        ClientCall::BoardUpdate(p) => to_value(crate::board::update(
            daemon,
            &p,
            crate::board::Writer::User,
        )?),
        ClientCall::PromptsList(_) => to_value(crate::prompts::list(daemon)?),
        ClientCall::PromptsSave(p) => to_value(crate::prompts::save(daemon, &p)?),
        ClientCall::PromptsDelete(p) => to_value(crate::prompts::delete(daemon, &p.name)?),
        call @ (ClientCall::InstructionsGet(_) | ClientCall::InstructionsChange(_)) => {
            handle_instructions(daemon, call)
        }
        ClientCall::CloudTransferStart(_) | ClientCall::CloudTransferCancel(_) => {
            unreachable!("reentrant transfer entry points are dispatched separately")
        }
        ClientCall::CloudTransferStatus(p) => {
            let transfer = crate::cloud_transfer_driver::status(daemon, &p.workspace)?;
            crate::cloud_transfer_driver::refresh_discard(daemon, transfer.as_ref());
            to_value(chauffeur_protocol::cloud_transfer::CloudTransferStatus { transfer })
        }
        ClientCall::CloudTransferInterrupt(p) => to_value(crate::cloud_transfer_driver::interrupt(
            daemon,
            &p.workspace,
        )?),
        ClientCall::CloudTransferMachines(_) => {
            to_value(crate::cloud_transfer_driver::machines(daemon))
        }
        ClientCall::CloudBackupRecoveryPlan(p) => {
            answer(|| crate::cloud_backup_recovery::plan(daemon, &p.workspace)).await
        }
        ClientCall::CloudBackupRecover(p) => {
            answer(|| crate::cloud_backup_recovery::recover(daemon, p)).await
        }
        ClientCall::CloudBackupRun(p) => {
            answer(|| crate::cloud_workspace_backup::run(daemon, &p.workspace)).await
        }
        ClientCall::WorkerList(_) => to_value(crate::workers::list(daemon)?),
        ClientCall::WorkerCreate(p) => answer(|| crate::workers::create(daemon, p)).await,
        ClientCall::WorkerDelete(p) => to_value(crate::workers::delete(daemon, p)?),
        ClientCall::WorkerLogin(p) => answer(|| crate::worker_login::start(daemon, p)).await,
        ClientCall::WorkerLoginCode(p) => {
            apart(move || async move {
                crate::worker_login::code(daemon, p).await?;
                Ok(Value::Null)
            })
            .await
        }
        ClientCall::WorkerLoginCancel(p) => {
            apart(move || async move {
                crate::worker_login::cancel(daemon, p).await?;
                Ok(Value::Null)
            })
            .await
        }
        ClientCall::WorkerUsage(p) => answer(|| crate::worker_login::usage(daemon, &p.name)).await,
        ClientCall::MobileStatus(_) => to_value(daemon.mobile.status(&daemon.store)?),
        ClientCall::MobileConfigure(params) => {
            apart(move || async move {
                // Retry a first connection in the supervisor, but never replace a personal
                // relay and its key until the offered relay has answered.
                if params.enabled
                    && daemon.mobile.managed(&params.relay)
                    && let Err(error) = daemon.mobile.verify_access(daemon, &params.relay).await
                    && (!matches!(error, Error::Unavailable(_))
                        || !daemon.mobile.status(&daemon.store)?.managed)
                {
                    return Err(error);
                }
                to_value(daemon.mobile.configure(&daemon.store, params)?)
            })
            .await
        }
        ClientCall::MobilePairingKey(_) => answer(|| daemon.mobile.pairing_key()).await,
        call @ (ClientCall::RemotePushGet(_)
        | ClientCall::RemotePushSet(_)
        | ClientCall::RemoteState(_)
        | ClientCall::RemoteDevices(_)
        | ClientCall::RemoteApprove(_)
        | ClientCall::RemoteRevoke(_)
        | ClientCall::RemoteCheck(_)) => handle_remote(daemon, call),
        ClientCall::RemotePresence(_) => to_value(RemotePresence {
            at_mac: crate::presence::at_mac(),
        }),
        ClientCall::Hello(params) => {
            if !(MIN_PROTOCOL_VERSION..=PROTOCOL_VERSION).contains(&params.protocol_version) {
                return Err(Error::BadRequest(format!(
                    "protocol {} is not supported (daemon speaks {MIN_PROTOCOL_VERSION} to {PROTOCOL_VERSION}); update the client or the daemon",
                    params.protocol_version
                )));
            }
            let login_shell = daemon.shell_env.shell();
            to_value(HelloResult {
                // The client's own, once accepted: a client that checks it against its constant
                // (the 0.24 app and CLI do) keeps working against a newer daemon.
                protocol_version: params.protocol_version,
                min_protocol_version: MIN_PROTOCOL_VERSION,
                daemon_version: env!("CARGO_PKG_VERSION").to_string(),
                home: daemon.paths.home.to_string_lossy().into_owned(),
                workspaces_dir: daemon.paths.workspaces_dir.to_string_lossy().into_owned(),
                shell_profile: crate::shellenv::shell_profile(&login_shell).to_string(),
                login_shell,
            })
        }
        ClientCall::ReposList(params) => {
            apart(move || async move {
                let listing = daemon
                    .repos
                    .listing(params.refresh, &daemon.shell_env)
                    .await?;
                to_value(ReposListResult {
                    repos: listing.repos,
                    github_sources: Some(daemon.settings.get().github_sources),
                    refreshed_at: listing.refreshed_at,
                    github_error: listing.github_error,
                })
            })
            .await
        }
        ClientCall::ReposCached(params) => {
            if params.refresh {
                daemon.repos.clear_picker();
            }
            let listing = daemon.repos.picker_listing()?;
            to_value(ReposListResult {
                repos: listing.repos,
                github_sources: Some(daemon.settings.get().github_sources),
                refreshed_at: listing.refreshed_at,
                github_error: listing.github_error,
            })
        }
        ClientCall::ReposPage(params) => {
            answer(|| daemon.repos.page(params, &daemon.shell_env)).await
        }
        ClientCall::ReposCreate(params) => {
            apart(move || async move {
                let account = daemon.github.status().await.account;
                to_value(
                    daemon
                        .repos
                        .create(params, account.as_deref(), &daemon.shell_env)
                        .await?,
                )
            })
            .await
        }
        ClientCall::WorkspaceCreate(params) => answer(|| daemon.workspaces.create(params)).await,
        ClientCall::WorkspaceList(params) => to_value(WorkspacesResult {
            workspaces: daemon
                .workspaces
                .list(params.include_archived, params.parent.as_deref())?,
            sections: sections::list(daemon)?,
        }),
        ClientCall::WorkspaceSearchArchived(params) => {
            answer(|| daemon.search.search_archived(params.query)).await
        }
        ClientCall::SearchQuery(params) => answer(|| daemon.search.query(params)).await,
        ClientCall::SearchStatus(_) => answer(|| daemon.search.status()).await,
        ClientCall::SearchTurnOn(_) => answer(|| daemon.search.turn_on()).await,
        ClientCall::SearchTurnOff(params) => answer(|| daemon.search.turn_off(params.free)).await,
        ClientCall::DictationStatus(_) => to_value(daemon.dictation.status()),
        ClientCall::DictationDownload(_) => to_value(daemon.dictation.download()?),
        ClientCall::DictationRemove(_) => answer(|| daemon.dictation.remove()).await,
        ClientCall::DictationTranscribe(params) => {
            answer(|| daemon.dictation.transcribe(params)).await
        }
        ClientCall::DictationPreview(params) => answer(|| daemon.dictation.preview(params)).await,
        ClientCall::WorkspaceGet(params) => to_value(daemon.workspaces.get(&params.workspace)?),
        ClientCall::ServicesGet(p) => {
            to_value(crate::workspace_dev_services::get(daemon, &p.workspace)?)
        }
        ClientCall::ServicesDetect(p) => {
            answer(|| crate::workspace_dev_services::detect(daemon, &p.workspace)).await
        }
        ClientCall::ServicesSave(p) => {
            answer(|| crate::workspace_dev_services::save(daemon, p)).await
        }
        ClientCall::PreviewsList(p) => {
            answer(|| crate::workspace_previews::list(daemon, &p.workspace)).await
        }
        ClientCall::WorkspaceAddRepo(params) => {
            answer(|| daemon.workspaces.add_repo(&params.workspace, &params.repo)).await
        }
        // Moved to another machine, it comes back first, then is archived here.
        ClientCall::WorkspaceArchive(params)
            if let Some(info) = apart(|| {
                crate::cloud_transfer_driver::archive_moved(daemon, &params.workspace)
            })
            .await? =>
        {
            to_value(info)
        }
        ClientCall::WorkspaceArchive(params) if params.background => to_value(
            daemon
                .workspaces
                .archive_in_background(&params.workspace, params.force)?,
        ),
        ClientCall::WorkspaceArchive(params) => {
            answer(|| daemon.workspaces.archive(&params.workspace, params.force)).await
        }
        ClientCall::WorkspaceRestore(params) => {
            answer(|| daemon.workspaces.restore(&params.workspace)).await
        }
        call @ (ClientCall::RoutineList(_)
        | ClientCall::RoutineGet(_)
        | ClientCall::RoutineCreate(_)
        | ClientCall::RoutineCreateByHand(_)
        | ClientCall::RoutineEdit(_)
        | ClientCall::RoutineUpdateSettings(_)
        | ClientCall::RoutineRun(_)
        | ClientCall::RoutineRunAgain(_)
        | ClientCall::RoutineSetActive(_)
        | ClientCall::RoutineDecide(_)
        | ClientCall::RoutineHistory(_)
        | ClientCall::RoutineDelete(_)
        | ClientCall::RoutineSuggestions(_)
        | ClientCall::RoutineFind(_)
        | ClientCall::RoutineSuggestionCreate(_)
        | ClientCall::RoutineSuggestionSet(_)) => handle_routine(daemon, call).await,
        ClientCall::ActivityList(params) => to_value(crate::activity::list(&daemon.store, params)?),
        call @ (ClientCall::ReviewsInfo(_)
        | ClientCall::ReviewsRefresh(_)
        | ClientCall::ReviewsStart(_)
        | ClientCall::ReviewsFollowUp(_)
        | ClientCall::ReviewsDecide(_)
        | ClientCall::ReviewsUndo(_)
        | ClientCall::ReviewsPrepareFix(_)) => apart(|| handle_reviews(daemon, call)).await,
        ClientCall::ConductorImport(params) => {
            answer(|| crate::conductor::import(daemon, params)).await
        }
        ClientCall::ClaudeCodeImport(params) => {
            answer(|| crate::claudecode::import(daemon, params)).await
        }
        ClientCall::WorkspaceWait(params) => {
            answer(|| {
                daemon.workspaces.wait(
                    &params.workspace,
                    params.timeout_secs.map(Duration::from_secs),
                )
            })
            .await
        }
        ClientCall::WorktreeAdd(params) => {
            answer(|| daemon.workspaces.add_agent_worktrees(params)).await
        }
        ClientCall::WorktreeRemove(params) => {
            answer(|| {
                daemon
                    .workspaces
                    .remove_agent_worktrees(&params.workspace, &params.target)
            })
            .await
        }
        ClientCall::WorktreeSetups(params) => to_value(daemon.workspaces.worktree_setups(&params)?),
        call @ (ClientCall::SecurityAuditList(_)
        | ClientCall::SecurityAuditReport(_)
        | ClientCall::SecurityAuditCancel(_)) => handle_security_audits(daemon, call).await,
        ClientCall::ProcessList(params) => {
            to_value(daemon.workspaces.processes(&params.workspace)?)
        }
        ClientCall::ProcessRun(params) => {
            answer(|| {
                daemon.workspaces.run_script(
                    &params.workspace,
                    &params.repo,
                    params.name.as_deref(),
                    params.command.as_deref(),
                )
            })
            .await
        }
        ClientCall::SessionList(params) => {
            apart(move || async move {
                to_value(LoginSessionsResult {
                    sessions: daemon.sessions.list(daemon, &params.workspace).await?,
                })
            })
            .await
        }
        ClientCall::SessionCheck(params) => {
            answer(|| {
                daemon
                    .sessions
                    .check(daemon, &params.workspace, &params.name)
            })
            .await
        }
        ClientCall::SessionEnsure(params) => {
            answer(|| daemon.sessions.ensure(daemon, params)).await
        }
        ClientCall::SessionLogin(params) => {
            answer(|| {
                daemon.sessions.login(
                    daemon,
                    &params.workspace,
                    &params.name,
                    params.remote,
                    params.automatic_request.as_deref(),
                )
            })
            .await
        }
        ClientCall::ProcessSaveCommand(params) => {
            to_value(crate::run_commands::save(daemon, &params)?)
        }
        ClientCall::ProcessSetup(params) => to_value(
            daemon
                .workspaces
                .retry_setup(&params.workspace, &params.process)?,
        ),
        ClientCall::SetupSeen(params) => {
            crate::setups::seen(daemon, &params)?;
            to_value(EmptyParams {})
        }
        ClientCall::ProcessStop(params) => {
            apart(move || async move {
                to_value(
                    daemon
                        .procs
                        .stop(&params.process)
                        .await
                        .ok_or_else(|| Error::not_found(format!("process {}", params.process)))?,
                )
            })
            .await
        }
        ClientCall::ChatList(params) => to_value(ChatsResult {
            chats: daemon.chats.list(&params.workspace, params.all)?,
        }),
        ClientCall::ChatRename(params) => {
            to_value(daemon.chats.rename(&params.chat, &params.title)?)
        }
        ClientCall::ChatMove(params) => to_value(
            daemon
                .chats
                .move_tab(&params.chat, params.before.as_deref())?,
        ),
        call @ (ClientCall::ChatClose(_)
        | ClientCall::ChatReopen(_)
        | ClientCall::ChatDelete(_)
        | ClientCall::ChatFork(_)
        | ClientCall::ChatSendConfirmed(_)
        | ClientCall::ChatSend(_)
        | ClientCall::ChatShell(_)
        | ClientCall::ChatCreate(_)
        | ClientCall::ChatQueueSend(_)
        | ClientCall::ChatInterrupt(_)
        | ClientCall::ChatWithdrawMessage(_)
        | ClientCall::ChatRetry(_)
        | ClientCall::ChatStopTask(_)
        | ClientCall::ChatMcpConnect(_)
        | ClientCall::ChatContextUsage(_)
        | ClientCall::ChatSubagentMessages(_)
        | ClientCall::ChatRespond(_)
        | ClientCall::ChatConfigure(_)) => handle_chat_actions(daemon, call).await,
        ClientCall::ChatResumeFailed(_) => {
            daemon.chats.resume_failed_turns()?;
            to_value(EmptyParams {})
        }
        ClientCall::DesignClaudePreview(params) => {
            apart(move || async move {
                to_value(
                    crate::claude_artifact::read(daemon, &params.url)
                        .await?
                        .preview,
                )
            })
            .await
        }
        ClientCall::DesignCanvas(params) => to_value(crate::canvas::canvas(daemon, &params.chat)?),
        ClientCall::AttachmentUpload(params) => to_value(daemon.uploads.receive(params)?),
        ClientCall::AttachmentRead(params) => to_value(crate::attachments::read(daemon, params)?),
        ClientCall::ChatImage(params) => to_value(crate::attachments::shown(daemon, params)?),
        ClientCall::DesignResource(params) => {
            answer(|| crate::canvas::resource(daemon, params)).await
        }
        ClientCall::DesignExport(params) => {
            answer(|| crate::design_export::export(daemon, &params)).await
        }
        ClientCall::DesignComments(params) => {
            answer(|| crate::comments::list(daemon, &params.chat)).await
        }
        ClientCall::DesignCommentAdd(params) => {
            answer(|| crate::comments::add(daemon, &params)).await
        }
        ClientCall::DesignCommentEdit(params) => {
            answer(|| crate::comments::edit(daemon, &params)).await
        }
        ClientCall::DesignCommentDelete(params) => {
            apart(move || async move {
                crate::comments::delete(daemon, &params).await?;
                to_value(EmptyParams {})
            })
            .await
        }
        ClientCall::DesignCommentResolve(params) => {
            answer(|| crate::comments::resolve(daemon, &params)).await
        }
        ClientCall::DesignCommentsSend(params) => {
            answer(|| crate::comments::send(daemon, &params)).await
        }
        call @ (ClientCall::DesignShareStart(_)
        | ClientCall::DesignShareUpdate(_)
        | ClientCall::DesignQuestions(_)
        | ClientCall::DesignQuestionPublish(_)
        | ClientCall::DesignShareStop(_)
        | ClientCall::DesignShared(_)
        | ClientCall::FilesShareStart(_)
        | ClientCall::FilesShareUpdate(_)
        | ClientCall::FilesShareStop(_)) => handle_sharing(daemon, call).await,
        ClientCall::SharesList(_) => to_value(daemon.shares.list()?),
        ClientCall::DesignViewport(_) => Err(Error::BadRequest(
            "A live canvas needs a persistent WebSocket connection".into(),
        )),
        ClientCall::DesignParticipants(params) => {
            to_value(daemon.shares.participants(&params.chat))
        }
        ClientCall::DesignShareState(params) => to_value(daemon.shares.state(&params.chat)?),
        ClientCall::DesignImport(params) => answer(|| daemon.shares.import(&params)).await,
        ClientCall::MentionsList(_) => to_value(daemon.mentions.list()),
        ClientCall::MentionsSeen(params) => to_value(daemon.mentions.seen(&params.id)?),
        ClientCall::InboxLater(_) => to_value(inbox::later(daemon, chrono::Utc::now())?),
        ClientCall::InboxSetLater(params) => {
            to_value(inbox::set_later(daemon, params, chrono::Utc::now())?)
        }
        ClientCall::InboxPhone(params) => {
            to_value(inbox::phone(daemon, params, chrono::Utc::now())?)
        }
        ClientCall::InboxTold(params) => to_value(inbox::told(daemon, params, chrono::Utc::now())?),
        ClientCall::ChatRegenerateBrief(params) => {
            to_value(daemon.chats.regenerate_brief(&params.chat)?)
        }
        ClientCall::WorkspaceShareState(params) => {
            to_value(daemon.workspace_shares.state(&params.workspace)?)
        }
        ClientCall::WorkspaceShareStart(params) => {
            answer(|| daemon.workspace_shares.start(&params)).await
        }
        ClientCall::WorkspaceShareUpdate(params) => {
            answer(|| daemon.workspace_shares.update(&params)).await
        }
        ClientCall::WorkspaceShareStop(params) => {
            answer(|| daemon.workspace_shares.stop(&params.workspace)).await
        }
        ClientCall::WorkspaceSharePreview(params) => {
            answer(|| daemon.workspace_shares.preview(&params.url)).await
        }
        ClientCall::ChatSuggestions(params) => {
            to_value(daemon.workspace_shares.suggestions(&params.chat)?)
        }
        ClientCall::ChatSuggestionDismiss(params) => {
            to_value(daemon.workspace_shares.dismiss(&params)?)
        }
        ClientCall::ChatShareComments(params) => {
            to_value(daemon.workspace_shares.comments(&params.chat)?)
        }
        ClientCall::ChatShareCommentAdd(params) => {
            answer(|| daemon.workspace_shares.add_comment(&params)).await
        }
        ClientCall::ChatShareCommentDelete(params) => {
            answer(|| daemon.workspace_shares.delete_comment(&params)).await
        }
        ClientCall::ChatQueueSet(params) => to_value(QueueResult {
            messages: daemon.chats.queue_set(&params.chat, &params.items)?,
        }),
        ClientCall::EventsHistory(params) => {
            if params.tail && (params.chat.is_none() || params.workspace.is_some()) {
                return Err(crate::Error::BadRequest(
                    "Recent history needs exactly one chat".into(),
                ));
            }
            let mut filter = EventFilter {
                limit: params.limit,
                ..Default::default()
            };
            if let Some(chat) = &params.chat {
                filter.chats.push(daemon.chats.resolve(chat)?.id);
            }
            if let Some(workspace) = &params.workspace {
                filter.workspaces.push(daemon.workspaces.row(workspace)?.id);
            }
            if filter.chats.is_empty() && filter.workspaces.is_empty() {
                filter.all = true;
            }
            to_value(HistoryResult {
                events: daemon.store.events_page(
                    params.after_seq.unwrap_or(0),
                    params.before_seq,
                    &filter,
                    params
                        .tail
                        .then_some(chauffeur_protocol::client::Replay::Tail {
                            per_chat: params.limit.unwrap_or(200).clamp(1, 200),
                        }),
                )?,
                tail: params.tail,
            })
        }
        ClientCall::DiffGet(params) => {
            apart(move || async move {
                let row = daemon.workspaces.row(&params.workspace)?;
                let git = Git::new(daemon.shell_env.clone());
                let worktrees: Vec<_> = daemon
                    .store
                    .worktrees_of(&row.id)?
                    .into_iter()
                    .filter(|w| !w.removed)
                    .filter(|w| params.repo.as_ref().is_none_or(|r| &w.repo == r))
                    .collect();
                let mut repos = Vec::new();
                for worktree in &worktrees {
                    repos.push(diff::repo_diff(&git, worktree, params.stat_only).await?);
                }
                to_value(DiffResult { repos })
            })
            .await
        }
        ClientCall::WorkspacePin(params) => {
            to_value(daemon.workspaces.pin(&params.workspace, params.pinned)?)
        }
        ClientCall::WorkspaceMove(params) => to_value(daemon.workspaces.move_to(
            &params.workspace,
            params.before.as_deref(),
            params.pinned,
            params.section.as_deref(),
        )?),

        ClientCall::WorkspaceSetSection(params) => to_value(
            daemon
                .workspaces
                .set_section(&params.workspace, params.section.as_deref())?,
        ),
        ClientCall::SectionList(_) => to_value(SectionsResult {
            sections: sections::list(daemon)?,
        }),
        ClientCall::SectionCreate(params) => to_value(sections::create(
            daemon,
            &params.name,
            params.workspace.as_deref(),
            &params.repos,
        )?),
        ClientCall::SectionRename(params) => {
            to_value(sections::rename(daemon, &params.section, &params.name)?)
        }
        ClientCall::SectionSetRepos(params) => {
            to_value(sections::set_repos(daemon, &params.section, &params.repos)?)
        }
        ClientCall::SectionFold(params) => {
            to_value(sections::fold(daemon, &params.section, params.folded)?)
        }
        ClientCall::SectionMove(params) => to_value(SectionsResult {
            sections: sections::move_to(daemon, &params.section, params.before.as_deref())?,
        }),
        ClientCall::SectionDelete(params) => to_value(SectionsResult {
            sections: sections::delete(daemon, &params.section)?,
        }),
        ClientCall::WorkspaceMarkUnread(params) => {
            to_value(daemon.workspaces.mark_unread(&params.workspace)?)
        }
        ClientCall::WorkspacePromote(params) => {
            answer(|| daemon.workspaces.promote(&params.workspace, params.discard)).await
        }
        ClientCall::WorkspaceSetTickets(params) => {
            answer(|| {
                daemon
                    .workspaces
                    .set_tickets(&params.workspace, &params.tickets)
            })
            .await
        }
        ClientCall::WorkspaceRename(params) => {
            to_value(daemon.workspaces.rename(&params.workspace, &params.title)?)
        }
        ClientCall::WorkspaceRetitle(params) => {
            answer(|| {
                daemon
                    .chats
                    .regenerate_title(&params.workspace, params.last_messages)
            })
            .await
        }
        ClientCall::FilesList(params) => {
            apart(move || async move {
                let (_, roots) = file_roots(daemon, &params.workspace)?;
                let git = Git::new(daemon.shell_env.clone());
                to_value(FilesListResult {
                    roots: files::list(&git, &roots).await?,
                })
            })
            .await
        }
        ClientCall::FilesDownload(params) => {
            if !crate::server::downloadable_path(&params.path) {
                return Err(Error::BadRequest(
                    "choose an HTML or PDF document under .chauffeur/artifacts/".into(),
                ));
            }
            let row = daemon.workspaces.row(&params.workspace)?;
            to_value(daemon.downloads.issue(&row.id, &params.path)?)
        }
        ClientCall::FilesRead(params) => {
            let (row, roots) = file_roots(daemon, &params.workspace)?;
            let content = files::read(&row, &roots, &params.path)?;
            to_value(with_preview(daemon, &row.id, content))
        }
        ClientCall::FilesComments(params) => {
            answer(|| crate::file_comments::list(daemon, &params.workspace, &params.path)).await
        }
        call @ (ClientCall::DeckRead(_)
        | ClientCall::DeckChange(_)
        | ClientCall::DeckEditText(_)
        | ClientCall::DeckExport(_)
        | ClientCall::DeckPresent(_)
        | ClientCall::DeckApplyBrand(_)
        | ClientCall::DeliverablesVersions(_)
        | ClientCall::DeliverablesRestore(_)
        | ClientCall::BrandsList(_)
        | ClientCall::BrandsCreate(_)
        | ClientCall::BrandsEdit(_)
        | ClientCall::BrandsDelete(_)
        | ClientCall::BrandsSetDefault(_)
        | ClientCall::ChatSetBrand(_)) => handle_deliverables(daemon, call).await,
        ClientCall::FilesCommentAdd(params) => {
            answer(|| crate::file_comments::add(daemon, &params)).await
        }
        ClientCall::FilesCommentEdit(params) => {
            answer(|| crate::file_comments::edit(daemon, &params)).await
        }
        ClientCall::FilesCommentDelete(params) => {
            apart(move || async move {
                crate::file_comments::delete(daemon, &params).await?;
                to_value(EmptyParams {})
            })
            .await
        }
        ClientCall::FilesCommentResolve(params) => {
            answer(|| crate::file_comments::resolve(daemon, &params)).await
        }
        ClientCall::FilesCommentsSend(params) => to_value(crate::file_comments::send(
            daemon,
            &params.workspace,
            &params.path,
        )?),
        ClientCall::FilesShareState(params) => {
            to_value(daemon.shares.file_state(&params.workspace, &params.path)?)
        }
        ClientCall::FilesLinked(params) => {
            answer(|| daemon.shares.linked(&params.workspace, &params.path)).await
        }
        ClientCall::FilesWrite(params) => {
            let (row, roots) = file_roots(daemon, &params.workspace)?;
            let content = files::write(
                &row,
                &roots,
                &params.path,
                &params.text,
                params.expected_version.as_deref(),
            )?;
            to_value(with_preview(daemon, &row.id, content))
        }
        ClientCall::FilesOpen(params) => {
            apart(move || async move {
                let (_, roots) = file_roots(daemon, &params.workspace)?;
                let file = files::resolve(&roots, &params.path)?;
                if files::media_type(&file, &params.path).is_none() {
                    return Err(Error::BadRequest(format!(
                        "{}: only a video, an audio file or a PDF opens in its default app",
                        params.path
                    )));
                }
                open::open_default(daemon, &file).await?;
                to_value(EmptyParams {})
            })
            .await
        }
        ClientCall::FilesReveal(params) => {
            apart(move || async move {
                let (row, roots) = file_roots(daemon, &params.workspace)?;
                let file = files::resolve_to_reveal(
                    std::path::Path::new(&row.path),
                    &roots,
                    &daemon.paths.workspaces_dir,
                    &params.path,
                    params.exact,
                )?;
                open::reveal(daemon, &file).await?;
                to_value(EmptyParams {})
            })
            .await
        }
        ClientCall::FilesSearch(params) => {
            apart(move || async move {
                let (_, roots) = file_roots(daemon, &params.workspace)?;
                let git = Git::new(daemon.shell_env.clone());
                to_value(files::search(&git, &roots, &params).await?)
            })
            .await
        }
        ClientCall::TerminalOpen(params) => {
            let row = daemon.workspaces.row(&params.workspace)?;
            let (cwd, title) = match &params.repo {
                Some(repo) => {
                    let worktree = daemon
                        .store
                        .worktrees_of(&row.id)?
                        .into_iter()
                        .find(|w| !w.removed && &w.repo == repo)
                        .ok_or_else(|| Error::not_found(format!("repo {repo} in {}", row.slug)))?;
                    (PathBuf::from(worktree.path), repo.clone())
                }
                None => (PathBuf::from(&row.path), row.slug.clone()),
            };
            let mut env = daemon.shell_env.vars();
            env.extend(daemon.workspaces.agent_env(&row, false)?);
            to_value(daemon.terminals.open(OpenSpec {
                workspace_id: row.id.clone(),
                cwd,
                title,
                cols: params.cols,
                rows: params.rows,
                command: params.command,
                env,
            })?)
        }
        ClientCall::TerminalInput(params) => {
            daemon.terminals.input(&params.terminal, &params.data)?;
            to_value(EmptyParams {})
        }
        ClientCall::TerminalResize(params) => to_value(daemon.terminals.resize(
            &params.terminal,
            params.cols,
            params.rows,
        )?),
        ClientCall::TerminalClose(params) => to_value(daemon.terminals.close(&params.terminal)?),
        ClientCall::TerminalList(params) => {
            let row = daemon.workspaces.row(&params.workspace)?;
            to_value(TerminalsResult {
                terminals: daemon.terminals.list(&row.id),
            })
        }
        ClientCall::TerminalMove(params) => to_value(TerminalsResult {
            terminals: daemon
                .terminals
                .move_tab(&params.terminal, params.before.as_deref())?,
        }),
        ClientCall::TerminalSnapshot(params) => {
            let (terminal, data, end_offset) = daemon.terminals.snapshot(&params.terminal)?;
            to_value(TerminalSnapshotResult {
                terminal,
                data,
                end_offset,
            })
        }
        ClientCall::TerminalRename(params) => {
            to_value(daemon.terminals.rename(&params.terminal, &params.name)?)
        }
        ClientCall::TerminalCwd(params) => to_value(TerminalCwdResult {
            cwd: daemon
                .terminals
                .cwd(&params.terminal)?
                .to_string_lossy()
                .into_owned(),
        }),
        call @ (ClientCall::PrStatus(_)
        | ClientCall::PrDescribe(_)
        | ClientCall::PrChecks(_)
        | ClientCall::PrOverview(_)
        | ClientCall::PrCheckMerges(_)
        | ClientCall::PrMerge(_)
        | ClientCall::PrMergeReady(_)
        | ClientCall::PrShipped(_)
        | ClientCall::PrCreate(_)) => handle_prs(daemon, call).await,
        ClientCall::NewsState(_) => answer(|| crate::news::state(daemon)).await,
        ClientCall::NewsMarkRead(params) => {
            daemon.store.mark_news_read(&params.ids)?;
            to_value(EmptyParams {})
        }
        ClientCall::NewsAddFeed(params) => {
            answer(|| crate::news::add_feed(daemon, &params.url)).await
        }
        ClientCall::NewsRemoveFeed(params) => {
            answer(|| crate::news::remove_feed(daemon, &params.url)).await
        }
        ClientCall::NewsShowHackerNews(params) => {
            answer(|| crate::news::show_hacker_news(daemon, params.shown)).await
        }
        ClientCall::LinearSearch(_)
        | ClientCall::LinearIssue(_)
        | ClientCall::LinearStates(_)
        | ClientCall::LinearSetState(_)
        | ClientCall::LinearProjects(_)
        | ClientCall::LinearProject(_)
        | ClientCall::LinearIssues(_)
        | ClientCall::LinearLoneIssues(_)
        | ClientCall::LinearViewer(_)
            if !daemon.settings.get().linear_enabled =>
        {
            Err(Error::Unavailable(
                "Linear is turned off in the settings".into(),
            ))
        }
        ClientCall::LinearSearch(params) => {
            apart(move || async move {
                let query = params.query.as_deref();
                let (issues, milestones) = tokio::join!(
                    daemon
                        .linear
                        .search(query, params.mine, params.limit.unwrap_or(20)),
                    async {
                        if !params.milestones.unwrap_or(false) {
                            return Vec::new();
                        }
                        // The tickets matter more: milestones Linear cannot list are left out.
                        daemon
                            .linear
                            .milestones(query)
                            .await
                            .inspect_err(
                                |error| tracing::warn!(%error, "could not list Linear milestones"),
                            )
                            .unwrap_or_default()
                    },
                );
                let mut issues = issues?;
                for issue in &mut issues {
                    keep_known_repos(daemon, &mut issue.repos).await?;
                }
                to_value(LinearSearchResult { issues, milestones })
            })
            .await
        }
        ClientCall::LinearIssue(params) => {
            apart(move || async move {
                let mut issue = daemon.linear.issue(&params.identifier).await?.issue;
                keep_known_repos(daemon, &mut issue.repos).await?;
                to_value(issue)
            })
            .await
        }
        ClientCall::LinearStates(params) => {
            apart(move || async move {
                let identifier = crate::linear::ticket_identifier(&params.identifier)?;
                to_value(LinearStatesResult {
                    states: daemon.linear.states(&identifier).await?,
                })
            })
            .await
        }
        ClientCall::LinearSetState(params) => {
            apart(move || async move {
                let identifier = crate::linear::ticket_identifier(&params.identifier)?;
                let mut issue = daemon.linear.set_state(&identifier, &params.state).await?;
                keep_known_repos(daemon, &mut issue.repos).await?;
                to_value(issue)
            })
            .await
        }
        ClientCall::LinearProjects(params) => {
            apart(move || async move {
                to_value(LinearProjectsResult {
                    projects: daemon
                        .linear
                        .projects(params.query.as_deref(), params.mine.unwrap_or(false))
                        .await?,
                })
            })
            .await
        }
        ClientCall::LinearProject(params) => {
            answer(|| daemon.linear.project(&params.project)).await
        }
        ClientCall::LinearViewer(_) => answer(|| daemon.linear.viewer()).await,
        ClientCall::LinearLoneIssues(params) => {
            apart(move || async move {
                if let Some(since) = &params.completed_since {
                    chrono::DateTime::parse_from_rfc3339(since).map_err(|_| {
                        Error::BadRequest(format!("{since:?} is not an RFC 3339 date"))
                    })?;
                }
                to_value(LinearIssuesResult {
                    issues: daemon
                        .linear
                        .lone_issues(params.completed_since.as_deref())
                        .await?,
                })
            })
            .await
        }
        ClientCall::LinearIssues(params) => {
            apart(move || async move {
                if params.identifiers.len() > 50 {
                    return Err(Error::BadRequest("fifty issues at most".into()));
                }
                let identifiers = params
                    .identifiers
                    .iter()
                    .map(|identifier| crate::linear::ticket_identifier(identifier))
                    .collect::<Result<Vec<_>>>()?;
                to_value(LinearIssuesResult {
                    issues: daemon.linear.graph_issues(&identifiers).await?,
                })
            })
            .await
        }
        ClientCall::UsageGet(params) => {
            apart(move || async move {
                to_value(chauffeur_protocol::client::UsageResult {
                    agents: daemon.usage.get(daemon, params.refresh).await,
                    memory_take_up: crate::memory_pass::take_up::progress(daemon)?,
                })
            })
            .await
        }
        ClientCall::AgentLogin(params) => {
            answer(|| daemon.usage.login(daemon, params.agent, params.headless)).await
        }
        ClientCall::AgentLoginCode(params) => {
            apart(move || async move {
                daemon.usage.login_code(daemon, params).await?;
                Ok(Value::Null)
            })
            .await
        }
        ClientCall::AgentLoginCancel(params) => {
            apart(move || async move {
                daemon.usage.login_cancel(daemon, params.agent).await?;
                Ok(Value::Null)
            })
            .await
        }
        ClientCall::ModelsList(params) => {
            apart(move || async move {
                // A workspace moved where this machine does not reach (not one of `[transfer]`): its
                // agents' models are not this machine's.
                if let Some(workspace) = &params.workspace
                    && let Some(machine) = crate::cloud_transfer_driver::moved_to(daemon, workspace)
                {
                    return Err(Error::Conflict(format!("This workspace runs on {machine}, which this machine does not reach: its models are listed there")));
                }
                to_value(ModelsListResult {
                    agents: daemon.models.list(daemon, params.refresh).await,
                })
            })
            .await
        }
        ClientCall::CommandsList(params) => {
            apart(move || async move {
                to_value(CommandsListResult {
                    commands: daemon
                        .chats
                        .commands(&params.workspace, params.agent)
                        .await?,
                })
            })
            .await
        }
        ClientCall::CommandsForRepos(params) => {
            apart(move || async move {
                to_value(CommandsListResult {
                    commands: daemon
                        .chats
                        .commands_for_repos(&params.repos, params.agent)
                        .await?,
                })
            })
            .await
        }
        ClientCall::LoadoutGet(_) => to_value(LoadoutParams {
            entries: models::loadout(daemon)?,
        }),
        ClientCall::LoadoutSet(params) => {
            if params.entries.iter().any(|e| e.model.trim().is_empty()) {
                return Err(Error::BadRequest("a loadout entry needs a model".into()));
            }
            models::set_loadout(daemon, &params.entries)?;
            daemon.events.registry(RegistryEvent::LoadoutChanged {
                entries: params.entries.clone(),
            });
            to_value(params)
        }
        ClientCall::ConnectionsList(_)
        | ClientCall::ConnectionsConnect(_)
        | ClientCall::ConnectionsCancel(_)
        | ClientCall::ConnectionsSetLevel(_)
        | ClientCall::ConnectionsDisconnect(_) => answer(|| daemon.connections.handle(call)).await,
        ClientCall::SlackStatus(_) => answer(|| daemon.slack.status()).await,
        ClientCall::SlackLogin(_) => answer(|| daemon.slack.login()).await,
        ClientCall::SlackPoll(_) => answer(|| daemon.slack.poll()).await,
        ClientCall::SlackCancel(_) => answer(|| daemon.slack.cancel()).await,
        ClientCall::SlackLogout(_) => answer(|| daemon.slack.logout()).await,
        ClientCall::SlackReceive(params) => answer(|| daemon.slack.receive(params)).await,
        ClientCall::SlackContext(params) => answer(|| daemon.slack.context(&params.link)).await,
        ClientCall::SettingsGet(_) => answer(|| crate::preferences::get(daemon)).await,
        ClientCall::SettingsSet(params) => {
            answer(|| crate::preferences::set(daemon, *params)).await
        }
        ClientCall::SettingsOpen(_) => {
            apart(move || async move {
                crate::preferences::write_template(daemon)?;
                open::open_file(daemon, daemon.settings.path()).await?;
                to_value(EmptyParams {})
            })
            .await
        }
        call @ (ClientCall::SpotlightStatus(_)
        | ClientCall::SpotlightExclude(_)
        | ClientCall::SpotlightDismiss(_)) => handle_spotlight(daemon, call).await,
        call @ (ClientCall::FirstRunGet(_)
        | ClientCall::FirstRunSet(_)
        | ClientCall::FirstRunLook(_)
        | ClientCall::FirstRunFolder(_)
        | ClientCall::FirstRunRepos(_)) => handle_first_run(daemon, call).await,
        ClientCall::PowerGet(_) => to_value(daemon.power.state()),
        ClientCall::ErrorsReport(params) => {
            apart(move || async move {
                let mode = daemon.settings.get().error_reports;
                to_value(daemon.error_reports.report(mode, params).await?)
            })
            .await
        }
        ClientCall::LogsExport(params) => {
            answer(|| crate::logs_export::export(daemon, params)).await
        }
        ClientCall::MemoryGuardState(_) => to_value(daemon.memory_guard.state()),
        ClientCall::UpdateStatus(_) => to_value(daemon.updates.status()),
        ClientCall::UpdateCheck(_) => {
            apart(move || async move { to_value(daemon.updates.check_now(daemon).await) }).await
        }
        ClientCall::UpdateInstall(_) => to_value(daemon.updates.install(daemon)?),
        call @ (ClientCall::OllamaStatus(_)
        | ClientCall::OllamaInstall(_)
        | ClientCall::OllamaPull(_)
        | ClientCall::OllamaDelete(_)
        | ClientCall::CodexStatus(_)
        | ClientCall::CodexUpdate(_)
        | ClientCall::CodexReinstall(_)) => handle_local_tools(daemon, call).await,
        ClientCall::GithubStatus(_) => {
            apart(move || async move { to_value(daemon.github.status().await) }).await
        }
        ClientCall::GithubConnect(_) => {
            daemon.github.connect()?;
            to_value(EmptyParams {})
        }
        ClientCall::GithubCancel(_) => {
            daemon.github.cancel();
            to_value(EmptyParams {})
        }
        ClientCall::GithubDisconnect(_) => {
            apart(move || async move {
                daemon.github.disconnect().await?;
                to_value(EmptyParams {})
            })
            .await
        }
        ClientCall::GitlabStatus(_) => {
            apart(move || async move { to_value(daemon.gitlab.status().await) }).await
        }
        ClientCall::GitlabConnect(params) => {
            daemon.gitlab.connect(params.token)?;
            to_value(EmptyParams {})
        }
        ClientCall::GitlabDisconnect(_) => {
            apart(move || async move {
                daemon.gitlab.disconnect().await?;
                to_value(EmptyParams {})
            })
            .await
        }
        ClientCall::GitInstall(_) => {
            crate::github::install_git()?;
            to_value(EmptyParams {})
        }
        ClientCall::EnvReload(_) => answer(|| crate::envreload::reload(daemon)).await,
        ClientCall::WorkspaceRemindLater(params) => {
            let mut rows = Vec::new();
            for key in &params.workspaces {
                let row = daemon.workspaces.row(key)?;
                if crate::relay::machine_of(daemon, &row.id).is_none() {
                    return Err(Error::Conflict(format!(
                        "{} runs on this machine: there is nothing to be reminded of",
                        row.slug
                    )));
                }
                rows.push(row);
            }
            for row in rows {
                daemon.idle_reminders.snooze(daemon, &row.id);
            }
            to_value(EmptyParams {})
        }
        ClientCall::WorkspaceSeen(params) => {
            let row = daemon.workspaces.row(&params.workspace)?;
            if row.unread() {
                daemon.store.set_workspace_seen(&row.id)?;
                daemon.workspaces.publish(&row.id);
            }
            to_value(EmptyParams {})
        }
        ClientCall::OpenApps(_) => to_value(OpenAppsResult {
            apps: open::apps(daemon)?,
        }),
        ClientCall::WorkspaceOpen(params) => answer(|| open::open(daemon, &params)).await,
        ClientCall::DaemonShutdown(_) => {
            daemon.shutdown.cancel();
            to_value(EmptyParams {})
        }
        ClientCall::EventsSubscribe(_) | ClientCall::EventsUnsubscribe(_) => Err(
            Error::BadRequest("subscriptions are handled by the connection".into()),
        ),
    }
}

// Slide decks, deliverable versions and brands (docs/adr/slide-decks.md): their exports and a
// brand chat's creation hold large futures, kept out of the general dispatch's frame.
#[inline(never)]
fn handle_deliverables(
    daemon: &Arc<Daemon>,
    call: ClientCall,
) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<Value>> + Send + '_>> {
    Box::pin(async move {
        match call {
            ClientCall::DeckRead(params) => to_value(crate::deck::read(daemon, &params)?),
            ClientCall::DeckChange(params) => to_value(crate::deck::change(daemon, &params)?),
            ClientCall::DeckEditText(params) => to_value(crate::deck::edit_text(daemon, &params)?),
            ClientCall::DeckExport(params) => {
                to_value(crate::deck_export::export(daemon, &params).await?)
            }
            ClientCall::DeckPresent(params) => {
                to_value(crate::deck_export::presenter(daemon, &params)?)
            }
            ClientCall::DeckApplyBrand(params) => {
                to_value(crate::deck::apply_brand(daemon, &params)?)
            }
            ClientCall::DeliverablesVersions(params) => {
                let (row, _) = file_roots(daemon, &params.workspace)?;
                to_value(
                    crate::versions::folder_of(std::path::Path::new(&row.path), &params.path)
                        .map(|folder| crate::versions::list(&folder))
                        .unwrap_or_default(),
                )
            }
            ClientCall::DeliverablesRestore(params) => {
                let (row, _) = file_roots(daemon, &params.workspace)?;
                let folder =
                    crate::versions::folder_of(std::path::Path::new(&row.path), &params.path)
                        .ok_or_else(|| {
                            Error::BadRequest(format!("{} keeps no versions", params.path))
                        })?;
                to_value(crate::versions::restore(&folder, params.n)?)
            }
            ClientCall::BrandsList(_) => to_value(crate::brands::list(daemon)),
            ClientCall::BrandsCreate(params) => {
                to_value(crate::brands::create(daemon, params).await?)
            }
            ClientCall::BrandsEdit(params) => {
                to_value(crate::brands::edit(daemon, &params.id).await?)
            }
            ClientCall::BrandsDelete(params) => {
                to_value(crate::brands::delete(daemon, &params.id)?)
            }
            ClientCall::BrandsSetDefault(params) => {
                to_value(crate::brands::set_default(daemon, params.id.as_deref())?)
            }
            ClientCall::ChatSetBrand(params) => to_value(
                daemon
                    .chats
                    .set_brand(&params.chat, params.brand.as_deref())?,
            ),
            _ => unreachable!("only deliverable calls reach this handler"),
        }
    })
}

/// The global instruction files. Their locals stay in this frame, gone once it returns.
#[inline(never)]
fn handle_instructions(daemon: &Arc<Daemon>, call: ClientCall) -> Result<Value> {
    match call {
        ClientCall::InstructionsGet(_) => to_value(crate::global_instructions::get_for(daemon)?),
        ClientCall::InstructionsChange(params) => {
            to_value(crate::global_instructions::change_for(daemon, &params)?)
        }
        _ => unreachable!("only global instruction calls reach this handler"),
    }
}

/// The mobile host's device trust. Its locals stay in this frame, gone once it returns.
#[inline(never)]
fn handle_remote(daemon: &Arc<Daemon>, call: ClientCall) -> Result<Value> {
    match call {
        ClientCall::RemotePushGet(params) => to_value(daemon.remote.push_get(&params.device_id)?),
        ClientCall::RemotePushSet(params) => {
            let preferences = daemon.remote.push_set(params)?;
            (daemon.events).registry(RegistryEvent::RemoteTrustChanged { added: None });
            to_value(preferences)
        }
        ClientCall::RemoteState(_) => to_value(daemon.remote.state()?),
        ClientCall::RemoteDevices(_) => to_value(daemon.remote.devices()?),
        ClientCall::RemoteApprove(params) => {
            let device = daemon.remote.approve(params)?;
            let RemoteDeviceInfo { name, peer_id, .. } = &device.info;
            let added = Some(format!("{name} …{}", &peer_id[peer_id.len() - 8..]));
            (daemon.events).registry(RegistryEvent::RemoteTrustChanged { added });
            to_value(device)
        }
        ClientCall::RemoteRevoke(params) => {
            daemon.remote.revoke(&params.device_id)?;
            (daemon.events).registry(RegistryEvent::RemoteTrustChanged { added: None });
            to_value(EmptyParams {})
        }
        ClientCall::RemoteCheck(params) => to_value(daemon.remote.check(&params.device_id)?),
        _ => unreachable!("only remote trust calls reach this handler"),
    }
}

/// The pull requests of a workspace.
#[inline(never)]
fn handle_prs(
    daemon: &Arc<Daemon>,
    call: ClientCall,
) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<Value>> + Send + '_>> {
    Box::pin(async move {
        match call {
            ClientCall::PrStatus(params) => {
                let workspace = &params.workspace;
                let prs = match params.fresh {
                    // An agent's: the user looks at nothing.
                    Some(true) => {
                        prs::forget_status(&daemon.workspaces.row(workspace)?.id);
                        prs::watched_status(daemon, workspace).await?
                    }
                    _ => {
                        let prs = prs::cached_status(daemon, workspace).await?;
                        // On a worker, all that the app asks for while it shows.
                        crate::released_prs::look_soon(daemon);
                        prs
                    }
                };
                to_value(PrStatusResult { prs })
            }
            ClientCall::PrDescribe(params) => to_value(prs::describe(daemon, &params).await?),
            ClientCall::PrChecks(params) => to_value(prs::checks(daemon, &params).await?),
            ClientCall::PrOverview(_) => {
                let workspaces = prs::overview(daemon).await?;
                crate::released_prs::look_soon(daemon);
                to_value(PrOverviewResult { workspaces })
            }
            ClientCall::PrCheckMerges(_) => {
                crate::merged_prs::check_open(daemon).await?;
                crate::released_prs::look_soon(daemon);
                to_value(EmptyParams {})
            }
            ClientCall::PrMerge(params) => to_value(MergePrsResult {
                outcomes: prs::merge(daemon, &params).await?,
            }),
            ClientCall::PrMergeReady(params) => to_value(prs::merge_ready(daemon, &params).await?),
            ClientCall::PrShipped(params) => {
                let prs = crate::shipped::shipped(daemon, &params.since, params.team).await?;
                let (projects, unassigned) = match params.team {
                    true => crate::shipped::board(daemon, &prs).await,
                    false => (Vec::new(), Vec::new()),
                };
                to_value(ShippedResult {
                    prs,
                    projects,
                    unassigned,
                })
            }
            ClientCall::PrCreate(params) => {
                let row = daemon.workspaces.row(&params.workspace)?;
                crate::workspaces::read_only(&row, "it opens no pull request")?;
                let statuses = prs::status(daemon, &row.id).await?;
                let tickets: Vec<String> =
                    row.tickets.iter().map(|t| t.identifier.clone()).collect();
                let prompt = prs::create_prompt(
                    daemon.settings.get().forge,
                    &statuses,
                    &tickets,
                    params.draft,
                    params.instructions.as_deref(),
                );
                let sent = daemon.chats.send(&row.id, &prompt).await;
                to_value(daemon.chats.kept(&row.id, sent)?)
            }
            _ => unreachable!("only pull request calls reach this handler"),
        }
    })
}

/// Reviews.
async fn handle_reviews(daemon: &Arc<Daemon>, call: ClientCall) -> Result<Value> {
    match call {
        ClientCall::ReviewsInfo(_) => to_value(crate::reviews::info(daemon)?),
        ClientCall::ReviewsRefresh(_) => to_value(crate::reviews::refresh(daemon)?),
        ClientCall::ReviewsStart(_) => {
            crate::daily_review::start_again(daemon)?;
            to_value(crate::reviews::info(daemon)?)
        }
        ClientCall::ReviewsFollowUp(params) => to_value(crate::reviews::follow_up(daemon, params)?),
        ClientCall::ReviewsDecide(params) => {
            let info = crate::reviews::decide(daemon, params, crate::reviews::Origin::Mac).await?;
            daemon.events.registry(RegistryEvent::ReviewsChanged);
            to_value(info)
        }
        ClientCall::ReviewsUndo(params) => {
            let info = crate::reviews::undo(daemon, params).await?;
            daemon.events.registry(RegistryEvent::ReviewsChanged);
            to_value(info)
        }
        ClientCall::ReviewsPrepareFix(params) => {
            to_value(crate::reviews::prepare_fix(daemon, params).await?)
        }
        _ => unreachable!("only Reviews calls reach this handler"),
    }
}

/// Ollama and the Codex CLI.
#[inline(never)]
fn handle_local_tools(
    daemon: &Arc<Daemon>,
    call: ClientCall,
) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<Value>> + Send + '_>> {
    Box::pin(async move {
        match call {
            ClientCall::OllamaStatus(_) => to_value(daemon.ollama.status().await),
            ClientCall::OllamaInstall(_) => {
                daemon.ollama.install()?;
                to_value(EmptyParams {})
            }
            ClientCall::OllamaPull(params) => {
                daemon.ollama.pull(&params.model)?;
                to_value(EmptyParams {})
            }
            ClientCall::OllamaDelete(params) => {
                daemon.ollama.delete(&params.model).await?;
                to_value(EmptyParams {})
            }
            ClientCall::CodexStatus(_) => to_value(daemon.codex_cli.status(daemon).await),
            ClientCall::CodexUpdate(_) => to_value(daemon.codex_cli.update(daemon).await?),
            ClientCall::CodexReinstall(_) => to_value(daemon.codex_cli.reinstall(daemon).await?),
            _ => unreachable!("only Ollama and Codex CLI calls reach this handler"),
        }
    })
}

/// The first launch.
#[inline(never)]
fn handle_first_run(
    daemon: &Arc<Daemon>,
    call: ClientCall,
) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<Value>> + Send + '_>> {
    Box::pin(async move {
        match call {
            ClientCall::FirstRunGet(_) => to_value(crate::first_run::get(daemon)?),
            ClientCall::FirstRunSet(params) => to_value(crate::first_run::set(daemon, params)?),
            ClientCall::FirstRunLook(_) => to_value(crate::first_run::look(daemon).await?),
            ClientCall::FirstRunFolder(params) => {
                to_value(crate::first_run::folder(daemon, params).await?)
            }
            ClientCall::FirstRunRepos(params) => {
                to_value(crate::first_run::choose_repos(daemon, params).await?)
            }
            _ => unreachable!("only calls of the first launch reach this handler"),
        }
    })
}

/// Spotlight's exclusion of the workspaces folder.
#[inline(never)]
fn handle_spotlight(
    daemon: &Arc<Daemon>,
    call: ClientCall,
) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<Value>> + Send + '_>> {
    Box::pin(async move {
        match call {
            ClientCall::SpotlightStatus(_) => to_value(crate::spotlight::status(daemon).await?),
            ClientCall::SpotlightExclude(_) => {
                crate::spotlight::exclude(daemon).await?;
                to_value(EmptyParams {})
            }
            ClientCall::SpotlightDismiss(_) => {
                crate::spotlight::dismiss(daemon)?;
                to_value(EmptyParams {})
            }
            _ => unreachable!("only Spotlight calls reach this handler"),
        }
    })
}

/// Security audits. A cancellation sends through their Codex chat.
#[inline(never)]
fn handle_security_audits(
    daemon: &Arc<Daemon>,
    call: ClientCall,
) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<Value>> + Send + '_>> {
    Box::pin(async move {
        match call {
            ClientCall::SecurityAuditList(params) => {
                to_value(crate::security_audits::list(daemon, &params.workspace).await?)
            }
            ClientCall::SecurityAuditReport(params) => {
                to_value(crate::security_audits::report(daemon, params).await?)
            }
            ClientCall::SecurityAuditCancel(params) => {
                crate::security_audits::cancel(daemon, params).await?;
                to_value(EmptyParams {})
            }
            _ => unreachable!("only security audit calls reach this handler"),
        }
    })
}

/// What is awaited of a chat.
#[inline(never)]
fn handle_chat_actions(
    daemon: &Arc<Daemon>,
    call: ClientCall,
) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<Value>> + Send + '_>> {
    Box::pin(async move {
        match call {
            ClientCall::ChatClose(params) => {
                answer(|| daemon.chats.close(&params.chat, params.force)).await
            }
            ClientCall::ChatReopen(params) => to_value(daemon.chats.reopen(&params.chat)?),
            ClientCall::ChatDelete(params) => {
                answer(|| daemon.chats.delete(&params.chat, params.force)).await
            }
            ClientCall::ChatFork(params) => {
                answer(|| daemon.chats.fork(&params.chat, params.turn, params.agent)).await
            }
            ClientCall::ChatSendConfirmed(params) => {
                apart(move || async move {
                    if params.client_id.is_none() || params.suggestion.is_some() {
                        return Err(Error::BadRequest(
                        "A confirmed send requires a client identifier and cannot send a suggestion"
                            .into(),
                    ));
                    }
                    to_value(crate::chat_sends::send(daemon, &params).await?)
                })
                .await
            }
            ClientCall::ChatSend(params) => {
                apart(move || async move {
                    match &params.suggestion {
                        Some(suggestion) => {
                            to_value(daemon.workspace_shares.send(&params, suggestion).await?)
                        }
                        None => to_value(crate::chat_sends::send(daemon, &params).await?),
                    }
                })
                .await
            }
            ClientCall::ChatShell(params) => {
                answer(|| daemon.chats.shell(&params.chat, &params.command)).await
            }
            ClientCall::ChatCreate(params) => answer(|| daemon.chats.create(params)).await,
            ClientCall::ChatQueueSend(params) => {
                answer(|| daemon.chats.queue_send(&params.chat, &params.id)).await
            }
            ClientCall::ChatInterrupt(params) => {
                apart(move || async move {
                    to_value(match params.send_now {
                        true => daemon.chats.send_now(&params.chat).await?,
                        false => daemon.chats.interrupt(&params.chat).await?,
                    })
                })
                .await
            }
            ClientCall::ChatWithdrawMessage(params) => {
                answer(|| {
                    daemon
                        .chats
                        .withdraw_message(&params.chat, &params.message_id)
                })
                .await
            }
            ClientCall::ChatRetry(params) => {
                apart(move || async move {
                    let retried = daemon
                        .chats
                        .retry(&params.chat, params.message_id.as_deref())
                        .await;
                    to_value(daemon.chats.kept(&params.chat, retried)?)
                })
                .await
            }
            ClientCall::ChatStopTask(params) => {
                answer(|| daemon.chats.stop_task(&params.chat, &params.task_id)).await
            }
            ClientCall::ChatMcpConnect(params) => {
                answer(|| daemon.chats.mcp_connect(&params.chat, &params.server)).await
            }
            ClientCall::ChatContextUsage(params) => {
                answer(|| daemon.chats.context_usage(&params.chat, params.detail)).await
            }
            ClientCall::ChatSubagentMessages(params) => {
                answer(|| daemon.chats.subagent_messages(params)).await
            }
            ClientCall::ChatRespond(params) => {
                answer(|| {
                    daemon
                        .chats
                        .respond(&params.chat, &params.request_id, params.response)
                })
                .await
            }
            ClientCall::ChatConfigure(params) => answer(|| daemon.chats.configure(params)).await,
            _ => unreachable!("only chat actions reach this handler"),
        }
    })
}

/// Shares of a design or a file, and their questions.
#[inline(never)]
fn handle_sharing(
    daemon: &Arc<Daemon>,
    call: ClientCall,
) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<Value>> + Send + '_>> {
    Box::pin(async move {
        match call {
            ClientCall::DesignQuestions(params) => {
                to_value(daemon.shares.questions(&params.chat, None).await?)
            }
            ClientCall::DesignQuestionPublish(params) => to_value(
                daemon
                    .shares
                    .questions(&params.chat, Some(&params.question))
                    .await?,
            ),
            ClientCall::DesignShareStart(params) => to_value(daemon.shares.start(&params).await?),
            ClientCall::DesignShareUpdate(params) => to_value(daemon.shares.update(&params).await?),
            ClientCall::DesignShareStop(params) => {
                to_value(daemon.shares.stop(&params.chat).await?)
            }
            ClientCall::FilesShareStart(params) => {
                to_value(daemon.shares.start_file(&params).await?)
            }
            ClientCall::FilesShareUpdate(params) => {
                to_value(daemon.shares.update_file(&params).await?)
            }
            ClientCall::FilesShareStop(params) => to_value(
                daemon
                    .shares
                    .stop_file(&params.workspace, &params.path)
                    .await?,
            ),
            ClientCall::DesignShared(_) => to_value(daemon.shares.shared().await?),
            _ => unreachable!("only sharing calls reach this handler"),
        }
    })
}

/// Automations.
#[inline(never)]
fn handle_routine(
    daemon: &Arc<Daemon>,
    call: ClientCall,
) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<Value>> + Send + '_>> {
    Box::pin(async move {
        match call {
            ClientCall::RoutineList(_) => to_value(chauffeur_protocol::routines::RoutinesResult {
                routines: crate::routines::list(daemon)?,
            }),
            ClientCall::RoutineGet(params) => {
                to_value(crate::routines::get(daemon, &params.routine)?)
            }
            ClientCall::RoutineCreate(params) => {
                answer(|| crate::routines::create(daemon, params)).await
            }
            ClientCall::RoutineCreateByHand(params) => {
                answer(|| crate::routines::create_by_hand(daemon, params)).await
            }
            ClientCall::RoutineUpdateSettings(params) => {
                answer(|| crate::routines::update_settings(daemon, params)).await
            }
            ClientCall::RoutineEdit(params) => {
                answer(|| crate::routines::edit(daemon, params)).await
            }
            ClientCall::RoutineRun(params) => {
                answer(|| crate::routines::run_now(daemon, &params.routine)).await
            }
            ClientCall::RoutineRunAgain(params) => {
                answer(|| crate::routines::run_again(daemon, params)).await
            }
            ClientCall::RoutineDecide(params) => {
                answer(|| crate::proposals::decide(daemon, params)).await
            }
            ClientCall::RoutineSetActive(params) => {
                answer(|| crate::routines::set_active(daemon, &params.routine, params.active)).await
            }
            ClientCall::RoutineHistory(params) => {
                to_value(crate::routines::history(daemon, &params.routine)?)
            }
            ClientCall::RoutineDelete(params) => {
                apart(move || async move {
                    to_value(chauffeur_protocol::routines::RoutinesResult {
                        routines: crate::routines::delete(daemon, &params.routine).await?,
                    })
                })
                .await
            }
            ClientCall::RoutineSuggestions(_) => to_value(crate::find_routines::info(daemon)?),
            ClientCall::RoutineFind(params) => {
                answer(|| crate::find_routines::start(daemon, params)).await
            }
            ClientCall::RoutineSuggestionCreate(params) => {
                answer(|| crate::find_routines::create(daemon, &params.suggestion)).await
            }
            ClientCall::RoutineSuggestionSet(params) => to_value(crate::find_routines::set(
                daemon,
                &params.suggestion,
                params.state,
            )?),
            _ => unreachable!("only routine methods are routed here"),
        }
    })
}

/// A ticket's `## Repo` section is free text ("web-app (one sub-issue each)"): keep the words
/// that name a repo Chauffeur knows.
async fn keep_known_repos(daemon: &Arc<Daemon>, repos: &mut Vec<String>) -> Result<()> {
    if repos.is_empty() {
        return Ok(());
    }
    let known = daemon.repos.known_names_loaded(&daemon.shell_env).await?;
    for repo in repos.iter_mut() {
        *repo = daemon.settings.get().current_repo(repo);
    }
    if !known.is_empty() {
        repos.retain(|repo| known.contains(repo));
    }
    Ok(())
}

pub fn to_value<T: serde::Serialize>(value: T) -> Result<Value> {
    Ok(serde_json::to_value(value)?)
}

/// A workspace and the folders its files are browsed in.
/// An HTML file's content with the URL the Files tab renders it from (story 43). A page too large
/// for the editor still has one, as long as the design server serves it: it is read from disk, not
/// sent in the message.
fn with_preview(daemon: &Daemon, workspace: &str, mut content: FileContent) -> FileContent {
    let served = match content.kind {
        FileKind::Text => true,
        FileKind::TooLarge => content.size <= chauffeur_design::MAX_FILE_BYTES,
        _ => false,
    };
    if served && files::is_html(&content.path) {
        content.preview_url = daemon.designs.file_url(workspace, &content.path);
    }
    content
}

pub(crate) fn file_roots(
    daemon: &Arc<Daemon>,
    workspace: &str,
) -> Result<(crate::store::WorkspaceRow, Vec<files::Root>)> {
    let row = daemon.workspaces.row(workspace)?;
    let worktrees = daemon.store.worktrees_of(&row.id)?;
    let roots = files::roots(&row, &worktrees);
    Ok((row, roots))
}
