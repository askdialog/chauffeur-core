//! The memory guard (docs/adr/memory-guard.md): about every minute, one `ps` measures what the
//! daemon's process tree uses together (agents, their MCP servers and the builds they started,
//! Chauffeur's browser, run scripts, terminals). Past `memory_guard_percent` of the machine's
//! memory, the idle sessions close at once, their browser contexts with them; if that is not
//! enough, the user is told who uses the most. It never stops a working agent, a turn in
//! progress, a run script or a terminal: those are only named.
//!
//! It acts once when the use crosses the limit, and again only after it went back under
//! `REARM_PERCENT` of the limit or after `REPEAT_AFTER` still past it.

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::future::Future;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use chauffeur_protocol::client::MemoryGuardStateResult;
use chauffeur_protocol::events::{MemoryCulprit, MemoryWarning, ProcessKind, RegistryEvent};
use serde::Serialize;

use crate::Daemon;
use crate::procs::ProcessUsage;
use crate::resource_snapshot::{AgentRoot, summarize};

const CHECK_EVERY: Duration = Duration::from_secs(60);
/// Under this percent of the limit, the guard acts again at the next crossing.
const REARM_PERCENT: u64 = 90;
/// Still past the limit this long after it acted, the guard acts (and warns) again.
const REPEAT_AFTER: Duration = Duration::from_secs(3600);
/// Time given to the closed sessions' processes to exit before measuring again.
const SETTLE: Duration = Duration::from_secs(5);
/// A program an agent launched that uses this much is named on its own.
const HEAVY_MB: u64 = 1024;
const MAX_CULPRITS: usize = 5;

/// Where the guard stands between two checks.
#[derive(Default)]
pub struct MemoryGuard {
    state: Mutex<State>,
}

#[derive(Default, Debug)]
struct State {
    /// When it last acted, while the use has not gone back under the lower mark since.
    acted_at: Option<Instant>,
    /// The warning the user was given, until they are told it is over.
    warning: Option<MemoryWarning>,
}

#[derive(Serialize, Debug, PartialEq, Clone, Copy)]
#[serde(rename_all = "snake_case")]
enum Step {
    Wait,
    Act,
    Relieved,
}

impl State {
    fn step(&mut self, used_mb: u64, limit_mb: u64, now: Instant) -> Step {
        if used_mb * 100 < limit_mb * REARM_PERCENT {
            self.acted_at = None;
            return if self.warning.take().is_some() {
                Step::Relieved
            } else {
                Step::Wait
            };
        }
        if used_mb < limit_mb
            || self
                .acted_at
                .is_some_and(|at| now.duration_since(at) < REPEAT_AFTER)
        {
            return Step::Wait;
        }
        self.acted_at = Some(now);
        Step::Act
    }
}

/// A check's measure, in megabytes.
struct Figures {
    used_mb: u64,
    limit_mb: u64,
    ram_mb: u64,
}

/// A process the daemon started in a workspace outside the agents: a script or a terminal.
#[derive(Clone, Debug)]
pub struct WorkspaceRoot {
    pub pid: i32,
    pub workspace: String,
    pub what: String,
}

impl MemoryGuard {
    /// The warning standing now: what `memory_pressure` last said.
    pub fn state(&self) -> MemoryGuardStateResult {
        MemoryGuardStateResult {
            warning: self.state.lock().unwrap().warning.clone(),
        }
    }

    /// Measures with `sample` (one `ps`), against `ram_mb` of memory, and acts when due. Returns
    /// the warning given to the user, if this check gave one.
    pub async fn check<F, Fut>(
        &self,
        daemon: &Daemon,
        ram_mb: u64,
        settle: Duration,
        sample: F,
    ) -> Option<MemoryWarning>
    where
        F: Fn() -> Fut,
        Fut: Future<Output = Vec<ProcessUsage>>,
    {
        let percent = daemon.settings.get().memory_guard_percent.min(95);
        if percent == 0 {
            let warned = std::mem::take(&mut *self.state.lock().unwrap()).warning;
            if warned.is_some() {
                tracing::info!("memory guard turned off: its warning is withdrawn");
                daemon
                    .events
                    .registry(RegistryEvent::MemoryPressure { warning: None });
            }
            return None;
        }
        let limit_mb = ram_mb * percent / 100;
        let daemon_pid = std::process::id() as i32;
        let procs = sample().await;
        let used_mb = tree_mb(&procs, daemon_pid);
        let step = self
            .state
            .lock()
            .unwrap()
            .step(used_mb, limit_mb, Instant::now());
        debug_line(daemon, used_mb, limit_mb, step);
        match step {
            Step::Wait => None,
            Step::Relieved => {
                tracing::info!(used_mb, limit_mb, "memory back under the guard's limit");
                daemon
                    .events
                    .registry(RegistryEvent::MemoryPressure { warning: None });
                None
            }
            Step::Act => {
                let figures = Figures {
                    used_mb,
                    limit_mb,
                    ram_mb,
                };
                self.act(daemon, procs, figures, settle, &sample).await
            }
        }
    }

    async fn act<F, Fut>(
        &self,
        daemon: &Daemon,
        procs: Vec<ProcessUsage>,
        Figures {
            used_mb,
            limit_mb,
            ram_mb,
        }: Figures,
        settle: Duration,
        sample: &F,
    ) -> Option<MemoryWarning>
    where
        F: Fn() -> Fut,
        Fut: Future<Output = Vec<ProcessUsage>>,
    {
        let daemon_pid = std::process::id() as i32;
        // The same sessions the idle sweep may close, without waiting for idle_session_minutes:
        // the sidecar keeps one a background task still holds.
        let closed = daemon.chats.close_idle_sessions(Duration::ZERO).await;
        let procs = if closed.is_empty() {
            procs
        } else {
            tokio::time::sleep(settle).await;
            sample().await
        };
        let after_mb = tree_mb(&procs, daemon_pid);
        tracing::info!(
            used_mb,
            after_mb,
            limit_mb,
            closed = closed.len(),
            chats = %closed.join(", "),
            "memory past the guard's limit: idle sessions closed"
        );
        if after_mb < limit_mb {
            return None;
        }
        let culprits = culprits(
            &procs,
            daemon_pid,
            &crate::resource_snapshot::agent_roots(daemon),
            &workspace_roots(daemon),
        );
        tracing::warn!(
            used_mb = after_mb,
            limit_mb,
            culprits = %describe(daemon, &culprits),
            "memory still past the guard's limit: the user is told who uses it"
        );
        let warning = MemoryWarning {
            used_mb: after_mb,
            limit_mb,
            total_mb: ram_mb,
            closed_sessions: closed.len() as u32,
            culprits,
        };
        self.state.lock().unwrap().warning = Some(warning.clone());
        daemon.events.registry(RegistryEvent::MemoryPressure {
            warning: Some(warning.clone()),
        });
        Some(warning)
    }
}

/// Checks every minute until the daemon stops.
pub fn spawn(daemon: Arc<Daemon>) {
    let Some(ram_mb) = physical_memory_mb() else {
        tracing::warn!("could not read the machine's memory: the memory guard is off");
        return;
    };
    tokio::spawn(async move {
        loop {
            tokio::select! {
                _ = daemon.shutdown.cancelled() => return,
                _ = tokio::time::sleep(CHECK_EVERY) => {}
            }
            daemon
                .memory_guard
                .check(&daemon, ram_mb, SETTLE, crate::procs::usage)
                .await;
        }
    });
}

fn physical_memory_mb() -> Option<u64> {
    // SAFETY: sysconf only reads system constants.
    let (pages, page_size) = unsafe {
        (
            libc::sysconf(libc::_SC_PHYS_PAGES),
            libc::sysconf(libc::_SC_PAGESIZE),
        )
    };
    (pages > 0 && page_size > 0).then(|| pages as u64 * page_size as u64 / (1024 * 1024))
}

fn tree_mb(procs: &[ProcessUsage], daemon_pid: i32) -> u64 {
    summarize(procs, daemon_pid, &[]).tree.memory_mb
}

/// The guard's check in `logs/resources.log`, while debug mode is on.
fn debug_line(daemon: &Daemon, used_mb: u64, limit_mb: u64, step: Step) {
    if crate::debug_mode::until(&daemon.settings.get(), chrono::Utc::now()).is_none() {
        return;
    }
    let line = serde_json::json!({
        "at": chrono::Local::now().to_rfc3339_opts(chrono::SecondsFormat::Secs, false),
        "memory_guard": { "used_mb": used_mb, "limit_mb": limit_mb, "step": step },
    });
    if let Err(error) = crate::debug_mode::append(daemon, &line) {
        tracing::warn!(%error, "could not write the memory guard's check");
    }
}

/// The run scripts, setup and archive scripts and terminals running now.
fn workspace_roots(daemon: &Daemon) -> Vec<WorkspaceRoot> {
    let scripts = daemon
        .procs
        .running_roots()
        .into_iter()
        .map(|(pid, workspace, kind, name)| WorkspaceRoot {
            pid,
            workspace,
            what: match kind {
                ProcessKind::Run => format!("run script {name}"),
                ProcessKind::Setup => "setup script".into(),
                ProcessKind::Archive => "archive script".into(),
            },
        });
    let terminals = daemon
        .terminals
        .roots()
        .into_iter()
        .map(|(pid, workspace)| WorkspaceRoot {
            pid,
            workspace,
            what: "terminal".into(),
        });
    scripts.chain(terminals).collect()
}

/// The culprits as the log says them: `rustc in my-workspace: 4.9 GB, …`.
fn describe(daemon: &Daemon, culprits: &[MemoryCulprit]) -> String {
    culprits
        .iter()
        .map(|c| {
            let place = c
                .workspace_id
                .as_deref()
                .map(|id| {
                    let slug = daemon
                        .workspaces
                        .get(id)
                        .map(|w| w.slug)
                        .unwrap_or_else(|_| id.to_string());
                    format!(" in {slug}")
                })
                .unwrap_or_default();
            format!("{}{place}: {:.1} GB", c.what, c.memory_mb as f64 / 1024.0)
        })
        .collect::<Vec<_>>()
        .join(", ")
}

/// Who uses the most of the daemon's process tree, the heaviest first: a program an agent
/// launched that uses `HEAVY_MB` or more on its own (`rustc` in a workspace), each workspace's
/// agents with the rest of what they launched (`3 agents`), Chauffeur's browser, each script or
/// terminal, and a heavy program outside all of them.
pub fn culprits(
    procs: &[ProcessUsage],
    daemon_pid: i32,
    agents: &[AgentRoot],
    roots: &[WorkspaceRoot],
) -> Vec<MemoryCulprit> {
    let summary = summarize(procs, daemon_pid, agents);
    // (what, workspace) → (megabytes, chats)
    let mut rows: BTreeMap<(String, Option<String>), (u64, BTreeSet<String>)> = BTreeMap::new();
    let mut agents_of: BTreeMap<String, (u64, BTreeSet<String>)> = BTreeMap::new();
    for agent in &summary.agents {
        let mut rest = agent.totals.memory_mb;
        for group in &agent.by_name {
            if group.name == agent.agent || group.memory_mb < HEAVY_MB {
                continue;
            }
            rest = rest.saturating_sub(group.memory_mb);
            let row = rows
                .entry((group.name.clone(), Some(agent.workspace.clone())))
                .or_default();
            row.0 += group.memory_mb;
            row.1.insert(agent.chat.clone());
        }
        let entry = agents_of.entry(agent.workspace.clone()).or_default();
        entry.0 += rest;
        entry.1.insert(agent.chat.clone());
    }
    for (workspace, (memory_mb, chats)) in agents_of {
        let what = match chats.len() {
            1 => "1 agent".to_string(),
            n => format!("{n} agents"),
        };
        rows.insert((what, Some(workspace)), (memory_mb, chats));
    }
    if let Some(browser) = &summary.browser {
        rows.insert(
            ("Chauffeur's browser".into(), None),
            (browser.totals.memory_mb, BTreeSet::new()),
        );
    }
    let by_pid: HashMap<i32, &ProcessUsage> = summary
        .other_pids
        .iter()
        .filter_map(|pid| procs.iter().find(|p| p.pid == *pid).map(|p| (*pid, p)))
        .collect();
    let mut children: HashMap<i32, Vec<i32>> = HashMap::new();
    for p in by_pid.values() {
        children.entry(p.ppid).or_default().push(p.pid);
    }
    let mut seen: HashSet<i32> = HashSet::new();
    for root in roots {
        if !by_pid.contains_key(&root.pid) || seen.contains(&root.pid) {
            continue;
        }
        let mut stack = vec![root.pid];
        let mut kb = 0;
        while let Some(pid) = stack.pop() {
            if !seen.insert(pid) {
                continue;
            }
            kb += by_pid[&pid].memory_kb;
            stack.extend(children.get(&pid).into_iter().flatten().copied());
        }
        rows.entry((root.what.clone(), Some(root.workspace.clone())))
            .or_default()
            .0 += kb / 1024;
    }
    let mut leftover: BTreeMap<String, u64> = BTreeMap::new();
    for p in by_pid.values().filter(|p| !seen.contains(&p.pid)) {
        *leftover
            .entry(crate::resource_snapshot::name(&p.command))
            .or_default() += p.memory_kb;
    }
    for (name, kb) in leftover {
        if kb / 1024 >= HEAVY_MB {
            rows.entry((name, None)).or_default().0 += kb / 1024;
        }
    }
    let mut culprits: Vec<MemoryCulprit> = rows
        .into_iter()
        .filter(|(_, (memory_mb, _))| *memory_mb > 0)
        .map(|((what, workspace_id), (memory_mb, chats))| MemoryCulprit {
            what,
            workspace_id,
            chat_id: (chats.len() == 1).then(|| chats.into_iter().next().expect("one chat")),
            memory_mb,
        })
        .collect();
    culprits.sort_by(|a, b| b.memory_mb.cmp(&a.memory_mb).then(a.what.cmp(&b.what)));
    culprits.truncate(MAX_CULPRITS);
    culprits
}

#[cfg(test)]
mod tests {
    use super::*;

    fn p(pid: i32, ppid: i32, memory_mb: u64, command: &str) -> ProcessUsage {
        ProcessUsage {
            pid,
            ppid,
            memory_kb: memory_mb * 1024,
            cpu_percent: 0.0,
            age_secs: 60,
            command: command.into(),
        }
    }

    fn agent(pid: i32, chat: &str, workspace: &str) -> AgentRoot {
        AgentRoot {
            pid,
            chat: chat.into(),
            workspace: workspace.into(),
        }
    }

    #[test]
    fn culprits_name_heavy_builds_apart_and_group_the_rest_by_workspace_heaviest_first() {
        let procs = vec![
            p(100, 1, 50, "/x/chauffeurd"),
            p(200, 100, 80, "/x/chauffeur-sidecar"),
            // Workspace w1: one agent running a 4.9 GB rustc.
            p(300, 200, 500, "/x/claude"),
            p(301, 300, 5017, "/x/rustc --crate-name big"),
            p(302, 300, 400, "node /x/mcp-server"),
            // Workspace w2: three agents, 1 GB each with their MCP servers.
            p(310, 200, 600, "/x/claude"),
            p(311, 310, 424, "node /x/mcp-server"),
            p(320, 200, 1024, "/x/codex"),
            p(330, 200, 1024, "/x/claude"),
            // The browser host and its Chrome.
            p(400, 200, 100, "/x/chauffeur-sidecar browser-host"),
            p(401, 400, 1900, "/x/Google Chrome --headless"),
            // A run script of w1 and a terminal of w2 with a 1.2 GB build.
            p(500, 100, 10, "zsh -c bun dev"),
            p(501, 500, 700, "node /x/vite.js"),
            p(600, 100, 5, "/bin/zsh -l"),
            p(601, 600, 1200, "/x/cargo build"),
            // Outside the daemon: never counted.
            p(900, 1, 9000, "/x/Slack"),
        ];
        let agents = [
            agent(300, "c1", "w1"),
            agent(310, "c2", "w2"),
            agent(320, "c3", "w2"),
            agent(330, "c4", "w2"),
        ];
        let roots = [
            WorkspaceRoot {
                pid: 500,
                workspace: "w1".into(),
                what: "run script dev".into(),
            },
            WorkspaceRoot {
                pid: 600,
                workspace: "w2".into(),
                what: "terminal".into(),
            },
        ];
        let found = culprits(&procs, 100, &agents, &roots);
        let rows: Vec<_> = found
            .iter()
            .map(|c| {
                (
                    c.what.as_str(),
                    c.workspace_id.as_deref(),
                    c.chat_id.as_deref(),
                    c.memory_mb,
                )
            })
            .collect();
        assert_eq!(
            rows,
            vec![
                ("rustc", Some("w1"), Some("c1"), 5017),
                ("3 agents", Some("w2"), None, 3072),
                ("Chauffeur's browser", None, None, 2000),
                ("terminal", Some("w2"), None, 1205),
                ("1 agent", Some("w1"), Some("c1"), 900),
            ]
        );
    }

    #[test]
    fn a_heavy_program_outside_every_workspace_is_named_and_light_ones_are_not() {
        let procs = vec![
            p(100, 1, 50, "/x/chauffeurd"),
            p(200, 100, 2048, "/opt/homebrew/bin/ollama serve"),
            p(201, 100, 80, "/x/chauffeur-sidecar"),
        ];
        let found = culprits(&procs, 100, &[], &[]);
        assert_eq!(found.len(), 1);
        assert_eq!(
            (found[0].what.as_str(), found[0].workspace_id.as_deref()),
            ("ollama", None)
        );
    }

    #[test]
    fn the_guard_acts_once_per_crossing_then_after_a_long_delay_or_a_fall_under_the_lower_mark() {
        let mut state = State::default();
        let t0 = Instant::now();
        assert_eq!(state.step(500, 1000, t0), Step::Wait);
        assert_eq!(state.step(1000, 1000, t0), Step::Act);
        state.warning = Some(MemoryWarning {
            used_mb: 1000,
            limit_mb: 1000,
            total_mb: 2000,
            closed_sessions: 0,
            culprits: Vec::new(),
        });
        // Still past the limit, or just under it: nothing more.
        let minute = Duration::from_secs(60);
        assert_eq!(state.step(1200, 1000, t0 + minute), Step::Wait);
        assert_eq!(state.step(950, 1000, t0 + 2 * minute), Step::Wait);
        assert_eq!(state.step(1100, 1000, t0 + 3 * minute), Step::Wait);
        // An hour later, still past it: once more.
        assert_eq!(state.step(1100, 1000, t0 + REPEAT_AFTER), Step::Act);
        assert_eq!(
            state.step(1100, 1000, t0 + REPEAT_AFTER + minute),
            Step::Wait
        );
        // Under the lower mark: the warning is withdrawn, once, and the next crossing acts.
        assert_eq!(
            state.step(800, 1000, t0 + REPEAT_AFTER + 2 * minute),
            Step::Relieved
        );
        assert_eq!(
            state.step(800, 1000, t0 + REPEAT_AFTER + 3 * minute),
            Step::Wait
        );
        assert_eq!(
            state.step(1000, 1000, t0 + REPEAT_AFTER + 4 * minute),
            Step::Act
        );
    }
}
