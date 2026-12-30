//! Who is calling: an agent is told apart from the user by its process, a descendant of a sidecar
//! the daemon started. The sidecar runs in its own process group, killed when it exits, so that
//! its agents do not outlive it under PID 1, where the walk would not find them. A process that
//! detaches itself from that tree (`setsid`, a double fork), or the agents of a daemon killed
//! outright, escape this check; it is a guard rail against a prompt injection, not a sandbox.
//! What each kind of connection may call is declared with the methods
//! (`chauffeur_protocol::access`).

pub(crate) use chauffeur_protocol::access::Access;
use chauffeur_protocol::client::ClientCall;

use crate::{Daemon, Error};

/// Refuses a call the connection may not make, saying who may.
pub(crate) fn check(access: Access, call: &ClientCall) -> Result<(), Error> {
    chauffeur_protocol::access::check(access, call).map_err(Error::BadRequest)
}

/// Whether the process behind a Unix socket connection runs under one of the daemon's sidecars.
/// A peer the socket cannot name (no credentials, no pid) counts as one: unknown is the least
/// trusted, never the user.
pub(crate) fn is_agent(daemon: &Daemon, peer_pid: Option<i32>) -> bool {
    let Some(pid) = peer_pid.and_then(|pid| u32::try_from(pid).ok()) else {
        return true;
    };
    descends_from(pid, &daemon.chats.sidecar.pids())
}

/// The chat an agent's connection comes from: the one whose session its process descends from,
/// whatever its command says of itself, or the one it says (`said`) when it descends from none the
/// daemon knows (a session's first moments, one that could not be registered).
pub(crate) fn chat_of(
    daemon: &Daemon,
    peer_pid: Option<i32>,
    said: Option<String>,
) -> Option<String> {
    let pid = peer_pid.and_then(|pid| u32::try_from(pid).ok());
    let known =
        pid.and_then(|pid| ancestry(pid).find_map(|pid| daemon.chats.sidecar.chat_run_by(pid)));
    known.or(said)
}

/// Whether `pid` is one of `ancestors` or has one of them above it.
pub(crate) fn descends_from(pid: u32, ancestors: &[u32]) -> bool {
    !ancestors.is_empty() && ancestry(pid).any(|pid| ancestors.contains(&pid))
}

/// `pid`, then those above it, up to PID 1 excluded.
fn ancestry(pid: u32) -> impl Iterator<Item = u32> {
    std::iter::successors(Some(pid), |pid| crate::cloud_process::parent(*pid))
        .take_while(|pid| *pid > 1)
        // Deep enough for any shell under an agent; a cycle cannot happen but a bound costs nothing.
        .take(64)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_peer_without_a_pid_is_taken_for_an_agent() {
        let temp = tempfile::tempdir().unwrap();
        let paths = crate::paths::Paths::new(
            temp.path().join("home"),
            temp.path().join("workspaces"),
            temp.path().join("repos"),
        );
        paths.ensure().unwrap();
        std::fs::write(&paths.settings, "linear_enabled = false\n").unwrap();
        let daemon = Daemon::open(paths).unwrap();
        assert!(is_agent(&daemon, None));
        assert!(is_agent(&daemon, Some(-1)));
        assert!(!is_agent(&daemon, Some(std::process::id() as i32)));
        daemon.shutdown.cancel();
    }

    #[tokio::test]
    async fn an_agent_s_command_is_its_session_s_chat_s_whatever_it_says() {
        use std::os::unix::fs::PermissionsExt;
        let temp = tempfile::tempdir().unwrap();
        let daemon = crate::reviews::tests::seed(temp.path()).await;
        // Its sessions run in a process of their own, a shell with a command under it.
        let sidecar = temp.path().join("sidecar.py");
        std::fs::write(
            &sidecar,
            r#"#!/usr/bin/env python3
import json, pathlib, subprocess, sys
folder = pathlib.Path(__file__).parent
for line in sys.stdin:
    call = json.loads(line)
    if call.get('id') is None: continue
    result = {}
    if call['method'] == 'session.start':
        chat = call['params']['chat_id']
        agent = subprocess.Popen(['sh', '-c', 'sleep 30 & echo $! > "$0.new"; mv "$0.new" "$0"; wait', str(folder / chat)])
        result = {'native_pid': agent.pid}
    print(json.dumps({'jsonrpc': '2.0', 'id': call['id'], 'result': result}), flush=True)
"#,
        )
        .unwrap();
        std::fs::set_permissions(&sidecar, std::fs::Permissions::from_mode(0o755)).unwrap();
        daemon.chats.sidecar.use_binary(sidecar);
        let mut commands = Vec::new();
        for name in ["one", "other"] {
            let params = chauffeur_protocol::client::CreateWorkspaceParams {
                name: Some(name.into()),
                prompt: Some("Go on".into()),
                ..Default::default()
            };
            let chat = daemon.workspaces.create(params).await.unwrap().chat;
            let chat = chat.unwrap().id;
            let written = temp.path().join(&chat);
            while !written.exists() {
                tokio::time::sleep(std::time::Duration::from_millis(20)).await;
            }
            let command = std::fs::read_to_string(written).unwrap();
            commands.push((chat, command.trim().parse::<i32>().unwrap()));
        }
        let [(one, command), (other, _)] = &commands[..] else {
            unreachable!()
        };
        assert!(is_agent(&daemon, Some(*command)));
        for said in [None, Some(other.clone()), Some(one.clone())] {
            assert_eq!(chat_of(&daemon, Some(*command), said).as_ref(), Some(one));
        }
        // One of no session known here is taken at its word.
        let me = std::process::id();
        for peer in [None, Some(me as i32)] {
            let said = Some(other.clone());
            assert_eq!(chat_of(&daemon, peer, said.clone()), said);
            assert_eq!(chat_of(&daemon, peer, None), None);
        }
        // So is a process that has the pid of a session that ended.
        let ended = crate::cloud_process::NativeProcessPin {
            pid: me,
            stamp: "before".into(),
        };
        daemon.chats.sidecar.runs_session(one, ended);
        assert_eq!(chat_of(&daemon, Some(me as i32), None), None);
        daemon.chats.sidecar.shutdown().await;
        daemon.shutdown.cancel();
    }

    #[test]
    fn a_child_process_descends_from_this_one_and_not_the_reverse() {
        let mut child = std::process::Command::new("sleep")
            .arg("30")
            .spawn()
            .unwrap();
        let me = std::process::id();
        assert!(descends_from(child.id(), &[me]));
        assert!(descends_from(child.id(), &[child.id()]));
        assert!(!descends_from(me, &[child.id()]));
        assert!(!descends_from(child.id(), &[]));
        child.kill().unwrap();
        child.wait().unwrap();
    }
}
