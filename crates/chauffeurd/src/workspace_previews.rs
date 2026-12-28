//! A workspace's web previews (docs/workspace-development-services.md, decided with Justin
//! 2026-10-27): the ports of its block that answer HTTP, detected, then declared by the user in
//! its development profile by their place in the block; and what each declared port does now,
//! for the phone to list and open while the workspace runs on another machine. And where a run
//! script answers, for the app's Run button to open (docs/adr/run-button-replaces-processes.md).
//! Probing only connects to loopback: nothing is started or stopped here.
use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;
use std::time::{Duration, Instant};

use chauffeur_protocol::client::ProcessInfo;
use chauffeur_protocol::dev_services::{
    DeclaredPreview, DetectedPreview, Preview, PreviewChoice, PreviewState, Previews,
};
use chauffeur_protocol::events::ProcessKind;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;

use crate::store::PortBlock;
use crate::workspace_development_profile::{self as profiles, PreviewPort};
use crate::{Daemon, Error, Result};

/// How long a port has to accept a connection.
const CONNECT: Duration = Duration::from_millis(500);
/// How long what listens has to start an HTTP answer.
const ANSWER: Duration = Duration::from_secs(2);

/// Connects to `port` of this machine's loopback, over IPv4 then IPv6: a dev server given
/// `localhost` listens on one of the two only, `::1` for Node's on macOS.
pub(crate) async fn connect(port: u16) -> std::io::Result<TcpStream> {
    match TcpStream::connect(("127.0.0.1", port)).await {
        Ok(stream) => Ok(stream),
        Err(_) => TcpStream::connect(("::1", port)).await,
    }
}

/// Whether something accepts a connection on `port` of this machine's loopback.
async fn accepts(port: u16) -> bool {
    matches!(
        tokio::time::timeout(CONNECT, connect(port)).await,
        Ok(Ok(_))
    )
}

/// What listens on a port, by what it answers to an HTTP request.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Answer {
    Web,
    /// Something else: a database, a debugger.
    Other,
    /// Nothing yet: a dev server may first build the page.
    Silent,
}

async fn ask(port: u16) -> Answer {
    let attempt = async {
        let mut stream = connect(port).await.ok()?;
        let request = format!("HEAD / HTTP/1.0\r\nHost: localhost:{port}\r\n\r\n");
        stream.write_all(request.as_bytes()).await.ok()?;
        let mut head = [0u8; 5];
        stream.read_exact(&mut head).await.ok()?;
        (&head == b"HTTP/").then_some(())
    };
    match tokio::time::timeout(ANSWER, attempt).await {
        Ok(Some(())) => Answer::Web,
        Ok(None) => Answer::Other,
        Err(_) => Answer::Silent,
    }
}

/// Whether what listens on `port` answers HTTP: a database or a debugger port is no preview.
async fn answers_http(port: u16) -> bool {
    ask(port).await == Answer::Web
}

/// How often a run script's ports are looked at while it starts, then once it answers or has taken
/// `STARTING` to.
const LOOK: Duration = Duration::from_millis(500);
const LOOK_AGAIN: Duration = Duration::from_secs(2);
const STARTING: Duration = Duration::from_secs(120);
/// How often what listens at a script's address is read again while it lives: `lsof` takes a tenth of
/// a second of a processor.
const READ_AGAIN: Duration = Duration::from_secs(30);

/// Follows where a run script answers among the ports of its workspace, until it ends.
pub async fn follow(daemon: Arc<Daemon>, process: String, block: PortBlock) {
    let Some(group) = daemon.procs.group(&process) else {
        return;
    };
    let look = async {
        let started = Instant::now();
        let mut ports = Ports {
            before: open_ports(&block).await,
            ..Default::default()
        };
        let mut server: Option<Server> = None;
        let mut read = Instant::now();
        loop {
            let open = open_ports(&block).await;
            // Between two looks, another program may take the port of a server that stopped.
            if let (Some(address), Some(pid)) = (ports.address, server.and_then(|s| s.pid)) {
                let gone = !crate::procs::alive(pid as i32);
                if gone || read.elapsed() > READ_AGAIN {
                    read = Instant::now();
                    let now = listener(block.base + address).await.map(|(pid, _)| pid);
                    if gone || now.is_some_and(|now| now != pid) {
                        ports.forget(address);
                    }
                }
            }
            for offset in ports.look(&open) {
                let before = ports.before.contains(&offset);
                let found = server_at(&daemon, group, &block, offset, before, server).await;
                let answer = match found {
                    Some(_) => ask(block.base + offset).await,
                    None => Answer::Other,
                };
                ports.learn(offset, answer);
                if ports.address.is_some() {
                    (server, read) = (found, Instant::now());
                    break;
                }
            }
            daemon.procs.listening(&process, ports.address);
            let starting = ports.address.is_none() && started.elapsed() < STARTING;
            tokio::time::sleep(if starting { LOOK } else { LOOK_AGAIN }).await;
        }
    };
    tokio::select! {
        _ = daemon.procs.wait(&process) => {}
        () = look => {}
    }
}

/// The places of a port block where something accepts a connection.
async fn open_ports(block: &PortBlock) -> BTreeSet<u16> {
    let looks = (0..block.size).map(|offset| accepts(block.base + offset));
    let open = futures_util::future::join_all(looks).await;
    (0..block.size)
        .zip(open)
        .filter_map(|(offset, open)| open.then_some(offset))
        .collect()
}

/// What listens at a run script's address.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Server {
    /// None when `lsof` does not say.
    pid: Option<u32>,
    /// It is a process of the script; else it listens for it, as Docker does for a container.
    own: bool,
}

/// What listens at `offset`, when it is for the run script of the process group `group`: a process
/// of its own, else one that Chauffeur did not start. `before`: it was there before the script ran.
/// `last` is what listened where the script last answered.
async fn server_at(
    daemon: &Daemon,
    group: i32,
    block: &PortBlock,
    offset: u16,
    before: bool,
    last: Option<Server>,
) -> Option<Server> {
    let listening = listener(block.base + offset).await;
    let pid = listening.map(|(pid, _)| pid);
    if let Some((pid, its_group)) = listening {
        // SAFETY: getsid only reads the session a process belongs to.
        let session = unsafe { libc::getsid(pid as libc::pid_t) };
        let below = |root: u32| crate::access::descends_from(pid, &[root]);
        if its_group == group || session == group || below(group as u32) {
            let pid = Some(pid);
            return Some(Server { pid, own: true });
        }
        if below(std::process::id()) {
            return None;
        }
    }
    let alone = daemon.procs.running_run_groups(&block.workspace_id).len() == 1;
    listens_for_it(pid, !before && alone, last).then_some(Server { pid, own: false })
}

/// Whether a program that is not the script's listens for it. `may`: it came while the script ran, and
/// no other did. Once the script has answered, only what listened for it then does: another program
/// may have taken the port its server left.
fn listens_for_it(pid: Option<u32>, may: bool, last: Option<Server>) -> bool {
    match last {
        Some(last) => !last.own && last.pid == pid,
        None => may,
    }
}

/// What is known of the ports of a block while a run script runs.
#[derive(Default)]
struct Ports {
    /// Open before the script was, and since.
    before: BTreeSet<u16>,
    /// Those that were asked, as long as they stay open: how many looks to wait before asking
    /// again, for one that did not answer yet.
    known: BTreeMap<u16, Option<Silent>>,
    /// Where the script answers.
    address: Option<u16>,
    /// Looks in a row that did not find it there.
    missed: u8,
}

#[derive(Clone, Copy)]
struct Silent {
    times: u32,
    looks: u32,
}

/// How many looks a silent port is left alone for, at most.
const MAX_LOOKS: u32 = 16;

impl Ports {
    /// Takes in which ports are open now, and gives those to ask, while the script has no address.
    /// Each is asked once when it opens: a dev server logs every request, and may build a page.
    fn look(&mut self, open: &BTreeSet<u16>) -> Vec<u16> {
        self.before.retain(|offset| open.contains(offset));
        self.known.retain(|offset, _| open.contains(offset));
        if let Some(address) = self.address {
            // A dev server that restarts is back by the next look.
            self.missed = if open.contains(&address) {
                0
            } else {
                self.missed + 1
            };
            if self.missed < 2 {
                return Vec::new();
            }
            self.address = None;
        }
        self.missed = 0;
        let mut ask = Vec::new();
        for offset in open {
            match self.known.get_mut(offset) {
                None | Some(Some(Silent { looks: 0, .. })) => ask.push(*offset),
                Some(Some(silent)) => silent.looks -= 1,
                Some(None) => {}
            }
        }
        ask
    }

    /// The script no longer answers at `offset`: what listens there now is asked as any other.
    fn forget(&mut self, offset: u16) {
        self.address = None;
        self.known.remove(&offset);
    }

    fn learn(&mut self, offset: u16, answer: Answer) {
        let times = match self.known.get(&offset) {
            Some(Some(silent)) => silent.times + 1,
            _ => 1,
        };
        let silent = (answer == Answer::Silent).then(|| Silent {
            times,
            looks: MAX_LOOKS.min(1 << times.min(8) >> 1),
        });
        self.known.insert(offset, silent);
        if answer == Answer::Web {
            self.address = Some(offset);
        }
    }
}

/// What a declared port does: something accepts on it, else what the workspace's run scripts
/// say (one running is still starting it; the last one failing is an error).
pub fn state(listening: bool, processes: &[ProcessInfo]) -> PreviewState {
    if listening {
        return PreviewState::Ready;
    }
    let mut runs: Vec<&ProcessInfo> = processes
        .iter()
        .filter(|p| p.kind == ProcessKind::Run)
        .collect();
    if runs.iter().any(|p| p.running) {
        return PreviewState::Starting;
    }
    // Ids are time-ordered (UUID v7): the last one ran last.
    runs.sort_by(|a, b| a.id.cmp(&b.id));
    match runs.last() {
        Some(last) if last.exit_code.is_some_and(|code| code != 0) => PreviewState::Error,
        _ => PreviewState::Stopped,
    }
}

/// The port of `block` at `offset`, when the block has that place.
fn port_at(block: Option<&PortBlock>, offset: u16) -> Option<u16> {
    block
        .filter(|b| offset < b.size)
        .and_then(|b| b.base.checked_add(offset))
}

/// The declared previews of a profile, with their port on this machine.
pub fn declared(block: Option<&PortBlock>, previews: &[PreviewPort]) -> Vec<DeclaredPreview> {
    previews
        .iter()
        .map(|p| DeclaredPreview {
            name: p.name.clone(),
            offset: p.offset,
            port: port_at(block, p.offset),
        })
        .collect()
}

/// `workspace`'s declared previews and what each port does now, on this machine.
pub async fn list(daemon: &Daemon, workspace: &str) -> Result<Previews> {
    let row = daemon.workspaces.row(workspace)?;
    let block = daemon.store.port_block(&row.id)?;
    let profile = profiles::load(&daemon.store, &row.id)?;
    let processes = daemon.procs.list(&row.id);
    let mut previews = Vec::new();
    for declared in profile.iter().flat_map(|p| &p.profile.preview_ports) {
        let Some(port) = port_at(block.as_ref(), declared.offset) else {
            continue;
        };
        previews.push(Preview {
            name: declared.name.clone(),
            offset: declared.offset,
            port,
            state: state(accepts(port).await, &processes),
        });
    }
    Ok(Previews {
        machine: None,
        previews,
    })
}

/// The ports of `workspace`'s block that answer HTTP now, and those declared (listed even when
/// nothing answers, never left out unseen). One not declared is named after the run script
/// listening on it, else `port-<port>`.
pub async fn detect(
    daemon: &Daemon,
    workspace_id: &str,
    declared: &[PreviewPort],
) -> Result<Vec<DetectedPreview>> {
    let Some(block) = daemon.store.port_block(workspace_id)? else {
        return Ok(Vec::new());
    };
    let offsets: Vec<u16> = (0..block.size).collect();
    let answering = futures_util::future::join_all(
        offsets
            .iter()
            .map(|offset| answers_http(block.base + offset)),
    )
    .await;
    let scripts = daemon.procs.running_run_groups(workspace_id);
    let mut names: BTreeSet<String> = declared.iter().map(|p| p.name.clone()).collect();
    let mut found = Vec::new();
    for (offset, listening) in offsets.into_iter().zip(answering) {
        let port = block.base + offset;
        let known = declared.iter().find(|p| p.offset == offset);
        if !listening && known.is_none() {
            continue;
        }
        let name = match known {
            Some(p) => p.name.clone(),
            None => {
                let script = match listener(port).await {
                    Some((_, group)) => scripts
                        .iter()
                        .find(|(pgid, _)| *pgid == group)
                        .map(|(_, name)| preview_name(name)),
                    None => None,
                };
                let name = script
                    .filter(|name| !names.contains(name))
                    .unwrap_or_else(|| format!("port-{port}"));
                names.insert(name.clone());
                name
            }
        };
        found.push(DetectedPreview {
            name,
            port,
            offset,
            listening,
            declared: known.is_some(),
        });
    }
    Ok(found)
}

/// The process that listens on `port` and its group, from `lsof`; none when it cannot tell.
async fn listener(port: u16) -> Option<(u32, i32)> {
    let output = tokio::time::timeout(
        ANSWER,
        tokio::process::Command::new("lsof")
            .args(["-nP", &format!("-iTCP:{port}"), "-sTCP:LISTEN", "-Fpg"])
            .output(),
    )
    .await
    .ok()?
    .ok()?;
    let output = String::from_utf8_lossy(&output.stdout);
    let field = |name| output.lines().find_map(|line| line.strip_prefix(name));
    Some((field('p')?.parse().ok()?, field('g')?.parse().ok()?))
}

/// A preview name a profile accepts, from a run script's name.
fn preview_name(raw: &str) -> String {
    let name: String = raw
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '_' || c == '-' {
                c
            } else {
                '-'
            }
        })
        .take(80)
        .collect();
    if name.is_empty() { "web".into() } else { name }
}

/// The previews chosen, each by its port on this machine, as the profile keeps them.
pub fn chosen(
    daemon: &Daemon,
    workspace_id: &str,
    choices: &[PreviewChoice],
) -> Result<Vec<PreviewPort>> {
    let block = daemon
        .store
        .port_block(workspace_id)?
        .ok_or_else(|| Error::Conflict("The workspace has no ports for a preview".into()))?;
    let mut names = BTreeSet::new();
    let mut offsets = BTreeSet::new();
    let mut previews = Vec::new();
    for choice in choices {
        let valid = !choice.name.is_empty()
            && choice.name.len() <= 80
            && choice
                .name
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"_-".contains(&b));
        if !valid {
            return Err(Error::BadRequest(format!(
                "Name the preview on port {} with letters, digits, `_` or `-` only",
                choice.port
            )));
        }
        let offset = choice
            .port
            .checked_sub(block.base)
            .filter(|offset| *offset < block.size)
            .ok_or_else(|| {
                Error::BadRequest(format!(
                    "Port {} is not one of the workspace's ({}–{}); choose one of them",
                    choice.port,
                    block.base,
                    block.base + block.size - 1
                ))
            })?;
        if !names.insert(choice.name.as_str()) || !offsets.insert(offset) {
            return Err(Error::BadRequest(format!(
                "{} or port {} is chosen twice",
                choice.name, choice.port
            )));
        }
        previews.push(PreviewPort {
            name: choice.name.clone(),
            offset,
        });
    }
    Ok(previews)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn run(id: &str, running: bool, exit_code: Option<i32>) -> ProcessInfo {
        ProcessInfo {
            id: id.into(),
            workspace_id: "w".into(),
            kind: ProcessKind::Run,
            repo: Some("shop".into()),
            name: "dev".into(),
            command: "bun run dev".into(),
            running,
            exit_code,
            tail: Vec::new(),
            started_at: None,
            ended_at: None,
            stopped: false,
            port_offset: None,
        }
    }

    #[test]
    fn a_preview_is_ready_when_its_port_accepts_else_told_by_the_run_scripts() {
        assert_eq!(state(true, &[]), PreviewState::Ready);
        assert_eq!(state(false, &[]), PreviewState::Stopped);
        assert_eq!(
            state(false, &[run("1", false, Some(1)), run("2", true, None)]),
            PreviewState::Starting
        );
        assert_eq!(
            state(false, &[run("1", false, Some(0)), run("2", false, Some(1))]),
            PreviewState::Error
        );
        // Stopped by the user (a signal, no code), after an earlier failure.
        assert_eq!(
            state(false, &[run("1", false, Some(1)), run("2", false, None)]),
            PreviewState::Stopped
        );
        let mut setup = run("3", true, None);
        setup.kind = ProcessKind::Setup;
        assert_eq!(state(false, &[setup]), PreviewState::Stopped);
    }

    #[test]
    fn a_declared_preview_names_its_port_on_this_machine_only_within_the_block() {
        let block = PortBlock {
            owner: "w".into(),
            workspace_id: "w".into(),
            base: 41000,
            size: 10,
        };
        let previews = [
            PreviewPort {
                name: "web".into(),
                offset: 0,
            },
            PreviewPort {
                name: "api".into(),
                offset: 12,
            },
        ];
        let shown = declared(Some(&block), &previews);
        assert_eq!(shown[0].port, Some(41000));
        assert_eq!(shown[1].port, None);
        assert_eq!(declared(None, &previews)[0].port, None);
    }

    #[test]
    fn a_run_script_name_becomes_a_preview_name() {
        assert_eq!(preview_name("dev"), "dev");
        assert_eq!(preview_name("shop:dev server"), "shop-dev-server");
        assert_eq!(preview_name(""), "web");
    }

    /// One look at a script's ports, each asked giving `answer`: which ones were asked.
    fn looked(ports: &mut Ports, open: &[u16], answer: Answer) -> Vec<u16> {
        let asked = ports.look(&open.iter().copied().collect());
        for offset in &asked {
            ports.learn(*offset, answer);
        }
        asked
    }

    #[test]
    fn a_run_script_is_opened_where_it_answers_and_asked_once() {
        let mut ports = Ports::default();
        assert!(looked(&mut ports, &[], Answer::Web).is_empty());
        assert_eq!(ports.address, None, "it starts");
        assert_eq!(looked(&mut ports, &[2], Answer::Web), [2]);
        assert_eq!(ports.address, Some(2));
        // It answers there: it is left alone, whatever else opens.
        assert!(looked(&mut ports, &[0, 2, 3], Answer::Web).is_empty());
        assert_eq!(ports.address, Some(2));
        // A restart is over by the next look; a server gone for longer has no address.
        looked(&mut ports, &[], Answer::Web);
        assert_eq!(ports.address, Some(2));
        looked(&mut ports, &[], Answer::Web);
        assert_eq!(ports.address, None);
        assert_eq!(looked(&mut ports, &[2], Answer::Web), [2]);
        assert_eq!(ports.address, Some(2));
    }

    #[test]
    fn a_port_that_is_no_web_server_is_asked_once_and_a_slow_one_less_and_less() {
        let mut ports = Ports::default();
        assert_eq!(looked(&mut ports, &[1], Answer::Other), [1]);
        for _ in 0..5 {
            assert!(looked(&mut ports, &[1], Answer::Web).is_empty());
        }
        // Closed, then open again: it may be another program.
        looked(&mut ports, &[], Answer::Web);
        let looks = (0..40).filter(|_| !looked(&mut ports, &[1], Answer::Silent).is_empty());
        assert_eq!(looks.collect::<Vec<_>>(), [0, 2, 5, 10, 19, 36]);
        assert_eq!(ports.address, None);
    }

    #[test]
    fn a_port_open_before_the_script_is_told_as_such_until_it_closes() {
        let mut ports = Ports {
            before: BTreeSet::from([0, 1]),
            ..Default::default()
        };
        looked(&mut ports, &[0, 1], Answer::Other);
        looked(&mut ports, &[1], Answer::Other);
        looked(&mut ports, &[0, 1], Answer::Other);
        assert_eq!(ports.before, BTreeSet::from([1]));
    }

    #[tokio::test]
    async fn a_server_that_listens_on_ipv6_only_is_found() {
        let Ok(web) = tokio::net::TcpListener::bind("[::1]:0").await else {
            return;
        };
        let port = web.local_addr().unwrap().port();
        tokio::spawn(async move {
            while let Ok((mut stream, _)) = web.accept().await {
                let mut request = [0u8; 256];
                let _ = stream.read(&mut request).await;
                let _ = stream.write_all(b"HTTP/1.1 200 OK\r\n\r\n").await;
            }
        });
        assert!(accepts(port).await);
        assert_eq!(ask(port).await, Answer::Web);
    }

    #[tokio::test]
    async fn a_server_an_agent_or_a_terminal_started_is_not_the_run_scripts() {
        let dir = tempfile::tempdir().unwrap();
        let folder = |name: &str| dir.path().join(name);
        let paths = crate::paths::Paths::new(folder("home"), folder("w"), folder("repos"));
        paths.ensure().unwrap();
        std::fs::write(&paths.settings, "linear_enabled = false\n").unwrap();
        let daemon = Daemon::open(paths).unwrap();
        let server = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let block = PortBlock {
            owner: "w".into(),
            workspace_id: "w".into(),
            base: server.local_addr().unwrap().port(),
            size: 1,
        };
        let Some((pid, group)) = listener(block.base).await else {
            return; // no `lsof` here
        };
        assert_eq!(pid, std::process::id());
        // Its own process group, then another's: what listens is under the daemon, not under it.
        let its = server_at(&daemon, group, &block, 0, true, None).await;
        assert_eq!(
            its,
            Some(Server {
                pid: Some(pid),
                own: true
            })
        );
        let others = server_at(&daemon, i32::MAX, &block, 0, false, None).await;
        assert_eq!(others, None);
        daemon.shutdown.cancel();
    }

    #[test]
    fn what_listens_for_a_script_is_not_replaced_by_another_program() {
        let docker = Server {
            pid: Some(7),
            own: false,
        };
        let own = Server {
            pid: Some(8),
            own: true,
        };
        assert!(listens_for_it(Some(7), true, None));
        assert!(!listens_for_it(Some(7), false, None));
        // A container that starts again, whatever else runs by then.
        assert!(listens_for_it(Some(7), false, Some(docker)));
        assert!(!listens_for_it(Some(9), true, Some(docker)));
        assert!(!listens_for_it(Some(9), true, Some(own)));
    }

    #[tokio::test]
    async fn only_a_port_that_answers_http_is_a_preview() {
        let web = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let web_port = web.local_addr().unwrap().port();
        tokio::spawn(async move {
            while let Ok((mut stream, _)) = web.accept().await {
                let mut request = [0u8; 256];
                let _ = stream.read(&mut request).await;
                let _ = stream.write_all(b"HTTP/1.0 200 OK\r\n\r\n").await;
            }
        });
        let raw = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let raw_port = raw.local_addr().unwrap().port();
        tokio::spawn(async move {
            while let Ok((mut stream, _)) = raw.accept().await {
                let _ = stream.write_all(b"-ERR not http\r\n").await;
            }
        });
        assert!(answers_http(web_port).await);
        assert!(!answers_http(raw_port).await);
        assert!(accepts(raw_port).await);
        drop(TcpStream::connect(("127.0.0.1", web_port)).await);
    }
}
