//! Debug mode's resource snapshots (docs/adr/debug-mode-and-logs-export.md): what the processes
//! under the daemon use, agent by agent, as one JSON line appended to `logs/resources.log`.
//! Process names and figures only: never a command's arguments beyond a script's file name, nor
//! anything said to or by an agent.

use std::collections::{BTreeMap, HashMap, HashSet};

use serde::Serialize;

use crate::Daemon;
use crate::procs::ProcessUsage;

/// An agent's own process, as the sidecar registered it for a chat.
#[derive(Clone, Debug)]
pub struct AgentRoot {
    pub pid: i32,
    pub chat: String,
    pub workspace: String,
}

#[derive(Serialize, Debug, Default, PartialEq)]
pub struct Totals {
    pub processes: usize,
    pub memory_mb: u64,
    pub cpu_percent: f64,
}

/// Processes of the same name in a subtree.
#[derive(Serialize, Debug, PartialEq)]
pub struct Group {
    pub name: String,
    pub count: usize,
    pub memory_mb: u64,
    pub cpu_percent: f64,
}

#[derive(Serialize, Debug, PartialEq)]
pub struct AgentUsage {
    pub agent: String,
    pub chat: String,
    pub workspace: String,
    pub pid: i32,
    pub age_secs: u64,
    /// The agent and everything it launched.
    #[serde(flatten)]
    pub totals: Totals,
    pub by_name: Vec<Group>,
}

/// Chauffeur's browser for agents (docs/adr/shared-browser-for-agents.md): the sidecar's browser
/// host and its Chrome, which every chat given the browser shares.
#[derive(Serialize, Debug, PartialEq)]
pub struct BrowserUsage {
    pub pid: i32,
    pub age_secs: u64,
    #[serde(flatten)]
    pub totals: Totals,
    pub by_name: Vec<Group>,
}

/// A chat whose agent session is open.
#[derive(Serialize, Debug)]
pub struct LiveSession {
    pub chat: String,
    pub workspace: String,
    pub agent: String,
    pub status: String,
    pub idle: bool,
    /// Seconds since it last did anything.
    pub quiet_secs: u64,
    /// Background tasks still running.
    pub running_tasks: u32,
    /// What kept the session open when closing it idle was last tried, in this quiet spell; none
    /// before it was tried (quiet for less than `idle_session_minutes`).
    pub kept_by: Option<Vec<String>>,
}

#[derive(Serialize, Debug)]
pub struct Snapshot {
    pub at: String,
    /// Every process under the daemon, the daemon included.
    pub tree: Totals,
    pub swap_used_mb: Option<u64>,
    pub agents: Vec<AgentUsage>,
    /// Chauffeur's browser, while it runs.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub browser: Option<BrowserUsage>,
    /// The processes under the daemon outside every agent's subtree and the browser's: the
    /// sidecar, run scripts, terminals, Ollama…
    pub others: Vec<Group>,
    pub sessions: Vec<LiveSession>,
}

/// Takes a snapshot of the daemon's process tree now.
pub async fn take(daemon: &Daemon) -> Snapshot {
    let procs = crate::procs::usage().await;
    let roots = agent_roots(daemon);
    let Summary {
        tree,
        mut agents,
        browser,
        others,
        ..
    } = summarize(&procs, std::process::id() as i32, &roots);
    let mut slugs: HashMap<String, String> = HashMap::new();
    let mut slug = |id: &str| -> String {
        slugs
            .entry(id.to_string())
            .or_insert_with(|| {
                daemon
                    .workspaces
                    .get(id)
                    .map(|w| w.slug)
                    .unwrap_or_else(|_| id.to_string())
            })
            .clone()
    };
    for agent in &mut agents {
        agent.workspace = slug(&agent.workspace);
        if let Ok(chat) = daemon.chats.current(&agent.chat) {
            agent.agent = chat.agent.as_str().to_string();
        }
    }
    let sessions = daemon
        .chats
        .live_sessions()
        .into_iter()
        .filter_map(|(id, quiet, kept_by)| {
            let chat = daemon.chats.current(&id).ok()?;
            Some(LiveSession {
                workspace: slug(&chat.workspace_id),
                agent: chat.agent.as_str().to_string(),
                status: chat.status.as_str().to_string(),
                idle: chat.status == chauffeur_protocol::model::ChatStatus::Idle,
                quiet_secs: quiet.as_secs(),
                running_tasks: chat.running_tasks,
                kept_by,
                chat: id,
            })
        })
        .collect();
    Snapshot {
        at: chrono::Local::now().to_rfc3339_opts(chrono::SecondsFormat::Secs, false),
        tree,
        swap_used_mb: swap_used_mb().await,
        agents,
        browser,
        others,
        sessions,
    }
}

/// The agents' own processes the sidecar registered, the newest first.
pub fn agent_roots(daemon: &Daemon) -> Vec<AgentRoot> {
    crate::workspace_launches::recent_roots(&daemon.store)
        .unwrap_or_else(|error| {
            tracing::debug!(%error, "could not read the agents' processes");
            Vec::new()
        })
        .into_iter()
        .map(|(pid, workspace, chat)| AgentRoot {
            pid,
            chat,
            workspace,
        })
        .collect()
}

/// The daemon's process tree, split.
#[derive(Default)]
pub struct Summary {
    pub tree: Totals,
    pub agents: Vec<AgentUsage>,
    pub browser: Option<BrowserUsage>,
    pub others: Vec<Group>,
    /// The pids of the processes counted in `others`.
    pub other_pids: Vec<i32>,
}

/// The daemon's subtree in total, each agent's own subtree (agents found among `roots`, the
/// newest registration of a pid winning), the browser host's subtree, and the rest of the
/// daemon's subtree by name.
pub fn summarize<'a>(procs: &'a [ProcessUsage], daemon_pid: i32, roots: &[AgentRoot]) -> Summary {
    let mut children: HashMap<i32, Vec<&'a ProcessUsage>> = HashMap::new();
    for p in procs {
        children.entry(p.ppid).or_default().push(p);
    }
    let subtree = |root: &'a ProcessUsage| -> Vec<&'a ProcessUsage> {
        let mut all = vec![root];
        let mut i = 0;
        while i < all.len() {
            if let Some(kids) = children.get(&all[i].pid) {
                all.extend(kids.iter().copied().filter(|k| k.pid != k.ppid));
            }
            i += 1;
        }
        all
    };
    let Some(daemon) = procs.iter().find(|p| p.pid == daemon_pid) else {
        return Default::default();
    };
    let tree = subtree(daemon);
    let in_tree: HashMap<i32, &ProcessUsage> = tree.iter().map(|p| (p.pid, *p)).collect();
    let mut seen = HashSet::new();
    let mut claimed: HashSet<i32> = HashSet::new();
    let mut agents = Vec::new();
    for root in roots {
        if !seen.insert(root.pid) {
            continue;
        }
        let Some(process) = in_tree.get(&root.pid) else {
            continue;
        };
        let own = subtree(process);
        claimed.extend(own.iter().map(|p| p.pid));
        agents.push(AgentUsage {
            agent: name(&process.command),
            chat: root.chat.clone(),
            workspace: root.workspace.clone(),
            pid: root.pid,
            age_secs: process.age_secs,
            totals: totals(&own),
            by_name: groups(&own),
        });
    }
    agents.sort_by_key(|a| std::cmp::Reverse(a.totals.memory_mb));
    let browser = tree
        .iter()
        .find(|p| !claimed.contains(&p.pid) && is_browser_host(&p.command))
        .map(|host| {
            let own = subtree(host);
            claimed.extend(own.iter().map(|p| p.pid));
            BrowserUsage {
                pid: host.pid,
                age_secs: host.age_secs,
                totals: totals(&own),
                by_name: groups(&own),
            }
        });
    let rest: Vec<&ProcessUsage> = tree
        .iter()
        .copied()
        .filter(|p| !claimed.contains(&p.pid))
        .collect();
    Summary {
        tree: totals(&tree),
        agents,
        browser,
        others: groups(&rest),
        other_pids: rest.iter().map(|p| p.pid).collect(),
    }
}

/// The sidecar run as the browser host: `chauffeur-sidecar browser-host`, or from its sources
/// `bun …/main.ts browser-host`.
fn is_browser_host(command: &str) -> bool {
    let mut words = command.split_whitespace();
    let program = base(words.next().unwrap_or(""));
    let mode = if program == "bun" {
        words.nth(1)
    } else {
        words.next()
    };
    (program == "chauffeur-sidecar" || program == "bun") && mode == Some("browser-host")
}

fn totals(procs: &[&ProcessUsage]) -> Totals {
    Totals {
        processes: procs.len(),
        memory_mb: procs.iter().map(|p| p.memory_kb).sum::<u64>() / 1024,
        cpu_percent: tenths(procs.iter().map(|p| p.cpu_percent).sum()),
    }
}

/// By name, the heaviest first.
fn groups(procs: &[&ProcessUsage]) -> Vec<Group> {
    let mut by_name: BTreeMap<String, (usize, u64, f64)> = BTreeMap::new();
    for p in procs {
        let entry = by_name.entry(name(&p.command)).or_default();
        entry.0 += 1;
        entry.1 += p.memory_kb;
        entry.2 += p.cpu_percent;
    }
    let mut groups: Vec<Group> = by_name
        .into_iter()
        .map(|(name, (count, memory_kb, cpu))| Group {
            name,
            count,
            memory_mb: memory_kb / 1024,
            cpu_percent: tenths(cpu),
        })
        .collect();
    groups.sort_by(|a, b| b.memory_mb.cmp(&a.memory_mb).then(a.name.cmp(&b.name)));
    groups
}

fn tenths(value: f64) -> f64 {
    (value * 10.0).round() / 10.0
}

/// Programs that run a script: the script's file name tells them apart
/// (`node mcp-server-playwright`).
const INTERPRETERS: &[&str] = &[
    "node", "bun", "deno", "python", "python3", "ruby", "java", "npx", "uvx", "uv", "npm", "pnpm",
    "yarn",
];

/// A process's name from its command line: its program's file name, and for an interpreter its
/// script's (or its subcommand's) file name; never the rest of its arguments.
pub(crate) fn name(command: &str) -> String {
    let mut words = command.split_whitespace();
    let program = base(words.next().unwrap_or(""));
    let mut name = program.to_string();
    if INTERPRETERS.contains(&program)
        && let Some(script) = words.find(|w| !w.starts_with('-') && *w != "exec" && *w != "run")
    {
        name = format!("{program} {}", base(script));
    }
    name.chars().take(60).collect()
}

fn base(path: &str) -> &str {
    path.rsplit('/').next().unwrap_or(path)
}

/// Swap in use, in megabytes.
async fn swap_used_mb() -> Option<u64> {
    #[cfg(target_os = "macos")]
    {
        let output = tokio::process::Command::new("sysctl")
            .args(["-n", "vm.swapusage"])
            .stdin(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .output()
            .await
            .ok()?;
        macos_swap_used(&String::from_utf8_lossy(&output.stdout))
    }
    #[cfg(not(target_os = "macos"))]
    {
        let meminfo = tokio::fs::read_to_string("/proc/meminfo").await.ok()?;
        let field = |key: &str| -> Option<u64> {
            meminfo
                .lines()
                .find_map(|l| l.strip_prefix(key))?
                .split_whitespace()
                .next()?
                .parse()
                .ok()
        };
        Some(field("SwapTotal:")?.saturating_sub(field("SwapFree:")?) / 1024)
    }
}

/// `sysctl vm.swapusage`: `total = 3072.00M  used = 1868.75M  free = 1203.25M  (encrypted)`.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))] // only macOS reads sysctl; tested everywhere
fn macos_swap_used(text: &str) -> Option<u64> {
    let used = text.split("used = ").nth(1)?.split_whitespace().next()?;
    let (number, unit) = used.split_at(used.len().checked_sub(1)?);
    let number: f64 = number.parse().ok()?;
    let mb = match unit {
        "K" => number / 1024.0,
        "M" => number,
        "G" => number * 1024.0,
        _ => return None,
    };
    Some(mb.round() as u64)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn p(pid: i32, ppid: i32, memory_mb: u64, cpu: f64, command: &str) -> ProcessUsage {
        ProcessUsage {
            pid,
            ppid,
            memory_kb: memory_mb * 1024,
            cpu_percent: cpu,
            age_secs: 60,
            command: command.into(),
        }
    }

    #[test]
    fn each_agent_carries_what_it_launched_and_the_rest_goes_to_others() {
        let procs = vec![
            p(1, 0, 10, 0.0, "/sbin/launchd"),
            p(
                100,
                1,
                50,
                1.0,
                "/Applications/Chauffeur.app/Contents/MacOS/chauffeurd",
            ),
            p(200, 100, 80, 0.5, "/x/chauffeur-sidecar"),
            p(
                300,
                200,
                400,
                20.0,
                "/Users/me/.local/bin/claude --output-format stream-json",
            ),
            p(
                301,
                300,
                150,
                3.0,
                "node /Users/me/.npm/_npx/abc/node_modules/.bin/mcp-server-playwright --headless",
            ),
            p(
                302,
                300,
                160,
                2.0,
                "node /Users/me/.npm/_npx/abc/node_modules/.bin/mcp-server-playwright",
            ),
            p(
                303,
                301,
                900,
                40.0,
                "/Applications/Chromium.app/Contents/MacOS/Chromium --headless",
            ),
            p(400, 100, 30, 0.0, "bun run dev"),
            p(500, 1, 999, 99.0, "/usr/bin/unrelated"),
        ];
        let roots = vec![
            AgentRoot {
                pid: 300,
                chat: "c1".into(),
                workspace: "w1".into(),
            },
            // An older registration of the same pid, and one of a process gone since.
            AgentRoot {
                pid: 300,
                chat: "old".into(),
                workspace: "w0".into(),
            },
            AgentRoot {
                pid: 999,
                chat: "gone".into(),
                workspace: "w2".into(),
            },
        ];
        let Summary {
            tree,
            agents,
            browser,
            others,
            ..
        } = summarize(&procs, 100, &roots);
        assert_eq!(browser, None);
        assert_eq!(
            tree,
            Totals {
                processes: 7,
                memory_mb: 1770,
                cpu_percent: 66.5
            }
        );
        assert_eq!(agents.len(), 1);
        let agent = &agents[0];
        assert_eq!((agent.chat.as_str(), agent.pid), ("c1", 300));
        assert_eq!(
            agent.totals,
            Totals {
                processes: 4,
                memory_mb: 1610,
                cpu_percent: 65.0
            }
        );
        assert_eq!(
            agent
                .by_name
                .iter()
                .map(|g| (g.name.as_str(), g.count, g.memory_mb))
                .collect::<Vec<_>>(),
            vec![
                ("Chromium", 1, 900),
                ("claude", 1, 400),
                ("node mcp-server-playwright", 2, 310)
            ]
        );
        assert_eq!(
            others.iter().map(|g| g.name.as_str()).collect::<Vec<_>>(),
            vec!["chauffeur-sidecar", "chauffeurd", "bun dev"]
        );
    }

    #[test]
    fn the_browser_host_and_its_chrome_are_shown_apart_from_the_sidecar() {
        let chrome = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
        let procs = vec![
            p(100, 1, 50, 0.0, "/x/chauffeurd"),
            p(200, 100, 80, 0.5, "/x/chauffeur-sidecar"),
            p(210, 200, 120, 1.0, "/x/chauffeur-sidecar browser-host"),
            p(211, 210, 300, 5.0, &format!("{chrome} --headless")),
            p(212, 211, 700, 9.0, &format!("{chrome} --type=renderer")),
            p(300, 200, 400, 20.0, "/x/claude"),
        ];
        let roots = vec![AgentRoot {
            pid: 300,
            chat: "c1".into(),
            workspace: "w1".into(),
        }];
        let summary = summarize(&procs, 100, &roots);
        let browser = summary.browser.expect("the browser host is found");
        assert_eq!((browser.pid, browser.totals.processes), (210, 3));
        assert_eq!(browser.totals.memory_mb, 1120);
        assert_eq!(
            summary
                .others
                .iter()
                .map(|g| g.name.as_str())
                .collect::<Vec<_>>(),
            vec!["chauffeur-sidecar", "chauffeurd"]
        );
        assert!(is_browser_host(
            "/opt/homebrew/bin/bun /w/sidecar/src/main.ts browser-host"
        ));
        assert!(!is_browser_host("/x/chauffeur-sidecar"));
        assert!(!is_browser_host(
            "/x/chauffeur-sidecar codex-hook pre-tool-use"
        ));
    }

    #[test]
    fn names_keep_no_argument_but_a_script_file_name() {
        assert_eq!(
            name("/usr/bin/python3 -u /home/me/secret/serve.py --token abc"),
            "python3 serve.py"
        );
        assert_eq!(name("npm exec @playwright/mcp@latest"), "npm mcp@latest");
        assert_eq!(name("/opt/homebrew/bin/ollama serve"), "ollama");
    }

    #[test]
    fn swap_usage_is_read_from_sysctl() {
        assert_eq!(
            macos_swap_used("total = 3072.00M  used = 1868.75M  free = 1203.25M  (encrypted)"),
            Some(1869)
        );
        assert_eq!(
            macos_swap_used("total = 0.00M  used = 0.00M  free = 0.00M"),
            Some(0)
        );
        assert_eq!(macos_swap_used("nonsense"), None);
    }
}
