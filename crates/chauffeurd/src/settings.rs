//! User settings (`~/.chauffeur/settings.toml`) and repository settings
//! (`<repo>/.chauffeur/settings.toml`, falling back to Conductor's `.conductor/settings.toml`).

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime};

use anyhow::Context;
use chauffeur_protocol::client::ShortcutId;
use chauffeur_protocol::model::{ErrorReports, KeepAwake};
use serde::Deserialize;

use crate::paths::Paths;
use crate::repos::Renames;

#[derive(Clone, Debug, Deserialize)]
#[serde(default)]
pub struct UserSettings {
    pub child_models: chauffeur_protocol::client::ChildModelSettings,
    pub daily_review: chauffeur_protocol::client::DailyReviewSettings,
    /// The main GitHub organization: its repos are named without their owner. Empty: none.
    pub github_org: String,
    /// Also list the repos of every other owner the GitHub account reaches: its own, its other
    /// organizations', the ones it collaborates on. False: only `github_org`'s.
    pub github_sources: bool,
    /// The forge the installation goes through: GitHub unless set to a GitLab
    /// (docs/adr/gitlab-as-the-forge.md).
    pub forge: chauffeur_protocol::client::Forge,
    /// The GitLab's host when `forge` is GitLab: `gitlab.example.com`, no scheme nor path.
    pub gitlab_host: String,
    /// On GitLab, the main group (`team` or `team/sub`): its projects are named without their
    /// namespace. Empty: none.
    pub gitlab_group: String,
    /// Repos preselected for a new workspace.
    pub default_repos: Vec<String>,
    /// Preferred display order; unlisted repos follow in automatic order.
    pub repo_order: Vec<String>,
    /// Prefix of workspace branches, e.g. `justincuzin` gives `justincuzin/<slug>`.
    /// Empty: the GitHub login.
    pub branch_prefix: String,
    /// Folders searched for existing clones, by repo name.
    pub clone_roots: Vec<String>,
    /// First port handed out to workspaces.
    pub port_range_start: u16,
    pub port_block_size: u16,
    /// The agent and model a chat started without one gets (the CLI's `chauffeur new`). Unset:
    /// the first favorite of the app's model picker (the loadout), else Claude.
    pub default_agent: Option<String>,
    pub default_model: Option<String>,
    pub default_effort: Option<String>,
    pub default_fast: Option<bool>,
    pub chat_default: Option<chauffeur_protocol::model::LoadoutEntry>,
    /// TCP port of the daemon's WebSocket endpoint.
    pub daemon_port: u16,
    /// Seconds an archive script may run.
    pub archive_script_timeout_secs: u64,
    /// Days an archive snapshot is kept.
    pub snapshot_retention_days: i64,
    /// Minutes without activity after which a chat's agent session is closed (the next message
    /// resumes it) and a workspace's Nx daemons stopped; 0 keeps them.
    pub idle_session_minutes: u64,
    /// The memory guard's limit, in percent of the machine's memory: past it, what Chauffeur's
    /// processes use together has the idle sessions closed and the user told who uses the most
    /// (`memory_guard`); 0 turns it off.
    pub memory_guard_percent: u64,
    /// Keep the machine awake while agents work: `never`, `while_working` (no idle sleep) or
    /// `lid_closed` (macOS: no sleep at all, the lid closed included; see `power`).
    pub keep_awake: KeepAwake,
    /// In `lid_closed` mode, on battery below this charge (percent), sleep is given back.
    pub keep_awake_min_battery: u8,
    /// After each turn, Claude suggests the user's next message, offered in the empty composer.
    pub prompt_suggestions: bool,
    pub codex_auto_update: bool,
    /// Claude, Codex and Vibe chats browse with Chauffeur's browser, one shared Chrome with a context per
    /// chat, and their sessions do not start the user's own Playwright MCP servers
    /// (docs/adr/shared-browser-for-agents.md).
    pub agent_browser: bool,
    /// A chat whose turn a daemon restart or a sidecar crash cut, or that failed on a network
    /// error (when the user is back), resumes it on its own, once.
    pub resume_interrupted_turns: bool,
    /// Report the app's error toasts to Chauffeur's Sentry: `always`, `ask` (each toast offers it)
    /// or `never`. Only packaged builds can (docs/adr/error-reports-to-sentry.md).
    pub error_reports: ErrorReports,
    /// While debug mode is on, when it turns itself off: the daemon and the sidecar log at `debug`
    /// level and the daemon writes `logs/resources.log` until then
    /// (docs/adr/debug-mode-and-logs-export.md). Unset or past: off.
    pub debug_until: Option<chrono::DateTime<chrono::FixedOffset>>,
    /// Talk to Linear at all (tests and offline setups turn it off).
    pub linear_enabled: bool,
    /// Move attached Linear tickets to In Progress when a workspace starts on them.
    pub linear_start_tickets: bool,
    /// A workspace whose worktree of a repo has no `.claude/settings.local.json` reads the one of
    /// the repo's clone (docs/adr/clone-local-claude-settings.md); `[repos.<name>]` can say
    /// otherwise for one repo.
    pub clone_local_claude_settings: bool,
    /// A chat starts with the Claude Code memory of each of its workspace's repos' clones
    /// (docs/adr/memory-in-the-agents-own-files.md); `[repos.<name>]` can say otherwise for one
    /// repo.
    pub clone_claude_memory: bool,
    /// Chauffeur copies the notes a workspace's chats save in their memory to the Claude Code
    /// memory of the repo's clone (docs/adr/memory-in-the-agents-own-files.md); `[repos.<name>]`
    /// can say otherwise for one repo. Reading stays as `clone_claude_memory` says.
    pub clone_claude_memory_writes: bool,
    /// Explicit clone paths and default branches, by repo name.
    pub repos: BTreeMap<String, RepoOverride>,
    /// The repos GitHub renamed, under whose current names these settings are.
    #[serde(skip)]
    pub renames: Arc<Renames>,
    /// The app's fonts.
    pub appearance: AppearanceSettings,
    /// `[sessions.<name>]`: logins the user declares for every workspace, over the repos'
    /// (docs/adr/declared-sessions.md).
    pub sessions: BTreeMap<String, SessionDecl>,
    pub notifications: NotificationsSettings,
    pub keyboard: KeyboardSettings,
    pub office: OfficeSettings,
    pub news: NewsSettings,
    pub design_share: DesignShareSettings,
    pub connections: ConnectionSettings,
    pub slack: SlackSettings,
    pub mobile: MobileSettings,
    pub transfer: TransferSettings,
    pub workers: WorkerSettings,
    pub distribution: DistributionSettings,
    pub search: chauffeur_protocol::client::SearchSettings,
}

impl UserSettings {
    /// Whether a workspace reads `repo`'s clone's `.claude/settings.local.json`.
    pub fn clone_local_claude_settings_of(&self, repo: &str) -> bool {
        self.repos
            .get(repo)
            .and_then(|o| o.clone_local_claude_settings)
            .unwrap_or(self.clone_local_claude_settings)
    }

    /// Whether Claude chats read `repo`'s clone's Claude Code memory.
    pub fn clone_claude_memory_of(&self, repo: &str) -> bool {
        self.repos
            .get(repo)
            .and_then(|o| o.clone_claude_memory)
            .unwrap_or(self.clone_claude_memory)
    }

    /// Whether Chauffeur writes the notes of a workspace's chats to `repo`'s clone's memory.
    pub fn clone_claude_memory_writes_of(&self, repo: &str) -> bool {
        self.repos
            .get(repo)
            .and_then(|o| o.clone_claude_memory_writes)
            .unwrap_or(self.clone_claude_memory_writes)
    }
}

/// `[distribution]`: what a distribution says of its own users.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default)]
pub struct DistributionSettings {
    /// The domain of the distribution's members: a user signed in with a Google account of it is
    /// a member and sees the features that rely on the distribution's hosted services (the
    /// Office and Slack). Empty, the default: nobody is a member.
    pub member_domain: String,
}

impl DistributionSettings {
    /// Whether `email` is a member's: its domain is `member_domain`, case aside.
    pub fn is_member(&self, email: &str) -> bool {
        let domain = self.member_domain.trim();
        !domain.is_empty()
            && email
                .rsplit_once('@')
                .is_some_and(|(_, of)| of.eq_ignore_ascii_case(domain))
    }
}

/// `[transfer]`: the machines a workspace can be transferred to, each a Chauffeur daemon reached
/// on a Unix socket (another machine's, forwarded over SSH), and the controller daemon keeping
/// the transfers' journal (decided with Justin 2026-10-26, before GCP workers).
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default)]
pub struct TransferSettings {
    /// A custom controller socket; empty, the daemon starts and manages a local controller.
    pub controller: String,
    pub machines: Vec<TransferMachine>,
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
pub struct TransferMachine {
    pub name: String,
    pub socket: String,
}

/// `[news]`: what the Office's news kiosk shows (docs/office.md), the user's own.
#[derive(Clone, Debug, Deserialize)]
#[serde(default)]
pub struct NewsSettings {
    /// Hacker News's top stories, beside the feeds.
    pub hacker_news: bool,
    /// The user's RSS and Atom feeds, `https://…`.
    pub feeds: Vec<String>,
}

impl Default for NewsSettings {
    fn default() -> Self {
        NewsSettings {
            hacker_news: true,
            feeds: Vec::new(),
        }
    }
}

/// `[workers]`: where GCP workers are created (docs/cloud-workers.md).
#[derive(Clone, Debug, Deserialize)]
#[serde(default)]
pub struct WorkerSettings {
    pub project: String,
    pub zone: String,
    /// A Linux bundle (`scripts/package-linux.sh`) installed instead of the release's, for a
    /// build that is not released.
    pub bundle: String,
    /// The GCS bucket a workspace running on a worker is backed up to, every five minutes
    /// (docs/cloud-workspace-backups.md); none: `<project>-chauffeur-backups`, made with the
    /// first worker.
    pub backup_bucket: String,
}

impl Default for WorkerSettings {
    fn default() -> Self {
        WorkerSettings {
            project: String::new(),
            zone: "europe-west9-a".into(),
            bundle: String::new(),
            backup_bucket: String::new(),
        }
    }
}

/// `[design_share]` (story 51): the share service a design chat, a workspace share and an import
/// go through. Empty, the default: sharing is off. The user's identity is the Google sign-in.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default)]
pub struct DesignShareSettings {
    /// The service, `https://…` (no path): its API, and the address of its design links.
    pub url: String,
    /// The service's other addresses, `https://…` (no path), whose share links the daemon takes
    /// as its own: where its workspace links live when that is elsewhere, and addresses it had
    /// before. The daemon still only calls `url`.
    pub link_urls: Vec<String>,
}

/// `[mobile]`: the relay the mobile companion goes through, offered until the user names one in
/// the settings window (which keeps it in the store). Empty, the default: no relay is offered.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default)]
pub struct MobileSettings {
    /// The relay, `wss://…`.
    pub relay: String,
    /// Use Google sign-in for the distribution's relay.
    pub google_access: bool,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default)]
pub struct ConnectionSettings {
    pub preview: bool,
}

/// `[slack]`: the service the Slack integration signs in through and reads context from. Empty,
/// the default: the integration is off.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default)]
pub struct SlackSettings {
    /// The service, `https://…` (no path).
    pub url: String,
}

/// `[office]` (docs/office.md): the office server, and the Google OAuth client every sign-in to
/// Chauffeur uses (the keys kept their first home). Empty, the default: no Office and no sign-in;
/// a distribution supplies its own (`set_distribution_defaults`).
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default)]
pub struct OfficeSettings {
    /// Unset: on when `url` names a server. The daemon hooks the Office in at its start only, so
    /// turning it on takes a restart.
    pub enabled: Option<bool>,
    /// The office server, `wss://…/ws`.
    pub url: String,
    /// The Google OAuth client (a desktop app) to sign in with; Google does not treat a desktop
    /// app's secret as confidential.
    pub google_client_id: String,
    pub google_client_secret: String,
    /// The Google Workspace domain sign-in is limited to (Google's `hd`); empty, any account.
    pub google_hosted_domain: String,
    /// For a server started with `--insecure-dev`: the e-mail to say, without Google.
    pub dev_email: String,
    /// The repositories of `github_org` whose pull requests the EOW board shows, by name; empty,
    /// every repository of the organization but Chauffeur's own.
    pub board_repos: Vec<String>,
}

impl OfficeSettings {
    /// Off without a server, whatever `enabled` says.
    pub fn enabled(&self) -> bool {
        !self.url.trim().is_empty() && self.enabled.unwrap_or(true)
    }
}

/// `[notifications]`.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default)]
pub struct NotificationsSettings {
    /// Empty (none), `chime`, `bell`, `station`, or an audio file's path.
    pub sound: String,
    /// A chat waiting on a declared session's login notifies on the Mac: off unless turned on
    /// (docs/adr/declared-sessions.md).
    pub sessions: bool,
}

/// `[keyboard]`.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default)]
pub struct KeyboardSettings {
    /// The Files editor takes Vim's keys.
    pub vim_mode: bool,
    /// `[keyboard.bindings]`: other keys for the app's shortcuts, by id (`"chat.new" = "⇧⌘T"`).
    /// Read as written, any value: `overrides` leaves out what the app could not use, so that one
    /// bad entry never fails the whole file.
    pub bindings: BTreeMap<String, toml::Value>,
}

impl KeyboardSettings {
    /// The bindings the app can use, and why each other one is left out: an id that names no
    /// shortcut, a value that is not keys in quotes, keys that are not a binding or are reserved.
    pub fn overrides(&self) -> (BTreeMap<ShortcutId, String>, Vec<String>) {
        let mut overrides = BTreeMap::new();
        let mut errors = Vec::new();
        for (name, value) in &self.bindings {
            let Some(keys) = value.as_str() else {
                errors.push(not_keys(name, value));
                continue;
            };
            match (ShortcutId::parse(name), binding_error(keys)) {
                (None, _) => errors.push(format!(
                    "[keyboard.bindings] \"{name}\" is not a shortcut the app lets you change: ignored"
                )),
                (Some(_), Some(error)) => {
                    errors.push(format!("[keyboard.bindings] \"{name}\": {error}: ignored"))
                }
                (Some(id), None) => {
                    overrides.insert(id, keys.to_string());
                }
            }
        }
        (overrides, errors)
    }
}

/// Why a value of `[keyboard.bindings]` that is not a string is left out. An id written without
/// quotes (`chat.new = "⇧⌘J"`) is a TOML dotted key: it reads as a table `chat` holding `new`.
fn not_keys(name: &str, value: &toml::Value) -> String {
    let Some(table) = value.as_table() else {
        return format!(
            "[keyboard.bindings] \"{name}\" = {value}: keys go in quotes, as in \"⇧⌘J\": ignored"
        );
    };
    let example = match table.iter().next() {
        Some((key, keys)) if table.len() == 1 && keys.is_str() => {
            format!("\"{name}.{key}\" = {keys}")
        }
        _ => "\"chat.new\" = \"⇧⌘J\"".to_string(),
    };
    format!("[keyboard.bindings] {name}.…: an id goes in quotes, as in {example}: ignored")
}

/// Keys a binding may name besides a printable ASCII character, as the app's `shortcuts.ts` reads
/// them (`NAMED` there), F1 to F12 aside.
const NAMED_KEYS: &[&str] = &[
    "Tab", "PgUp", "PgDn", "Home", "End", "Space", "Del", "↑", "↓", "←", "→", "↵",
];

/// Keys no shortcut may take, written the one way `canonical` writes them, and what they are: the
/// Edit menu's and macOS's own, and the terminal's that a running program needs (outside macOS ⌘
/// is Ctrl: Ctrl+C interrupts, Ctrl+D ends input, Ctrl+Z suspends; on macOS that is ⌃). The app's
/// `RESERVED` in `shortcuts.ts` holds the same.
const RESERVED: &[(&str, &str)] = &[
    ("⌘A", "Select All"),
    ("⌘C", "Copy, and the terminal's interrupt outside macOS"),
    (
        "⌘D",
        "Dictate, and the terminal's end of input outside macOS",
    ),
    ("⌘H", "macOS's Hide"),
    ("⌘M", "macOS's Minimize"),
    ("⌘Q", "Quit"),
    ("⌘V", "Paste"),
    ("⌘X", "Cut"),
    ("⌘Z", "Undo, and the terminal's suspend outside macOS"),
    ("⇧⌘Z", "Redo"),
    ("⌃C", "the terminal's interrupt on macOS"),
    ("⌃D", "the terminal's end of input on macOS"),
    ("⌃Z", "the terminal's suspend on macOS"),
    ("⌃⌘F", "macOS's Full Screen"),
];

/// Why `keys` is not a binding the app can match, or None. A binding is written the macOS way:
/// modifiers among ⌃ ⌥ ⇧ ⌘, ⌘, ⌃ or ⌥ among them, then one key (`⇧⌘T`, `⌘/`, `⌘↑`, `⌃Tab`, `⌥⌘1`,
/// `⌘F5`): a printable ASCII character or a named key, never a reserved one.
pub fn binding_error(keys: &str) -> Option<String> {
    let mut modifiers = String::new();
    let mut rest = keys;
    while let Some(symbol) = rest.chars().next().filter(|c| "⌃⌥⇧⌘".contains(*c)) {
        if modifiers.contains(symbol) {
            return Some(format!("\"{keys}\" has {symbol} twice"));
        }
        modifiers.push(symbol);
        rest = &rest[symbol.len_utf8()..];
    }
    if !modifiers.contains(['⌘', '⌃', '⌥']) {
        return Some(format!("\"{keys}\" needs ⌘, ⌃ or ⌥"));
    }
    let mut chars = rest.chars();
    let ascii = matches!((chars.next(), chars.next()), (Some(c), None) if c.is_ascii_graphic());
    let function = (1..=12).any(|n| rest == format!("F{n}"));
    if !(ascii || function || NAMED_KEYS.contains(&rest)) {
        return Some(format!(
            "\"{keys}\": \"{rest}\" is not a key (a letter, a digit, an ASCII sign or a named key)"
        ));
    }
    let canonical = format!(
        "{}{}{}{}{}",
        if modifiers.contains('⌃') { "⌃" } else { "" },
        if modifiers.contains('⌥') { "⌥" } else { "" },
        if modifiers.contains('⇧') { "⇧" } else { "" },
        if modifiers.contains('⌘') { "⌘" } else { "" },
        rest.to_ascii_uppercase()
    );
    RESERVED
        .iter()
        .find(|(reserved, _)| *reserved == canonical)
        .map(|(_, what)| format!("\"{keys}\" stays {what}: choose other keys"))
}

/// `[appearance]`: font families as CSS names them, sizes in pixels; empty or 0: the app's own.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default)]
pub struct AppearanceSettings {
    pub interface_font: String,
    pub code_font: String,
    pub code_size: u16,
    pub terminal_font: String,
    pub terminal_size: u16,
    /// A colour theme file the user's tools write (pywal, kitty, Ghostty, foot, Alacritty; wallust
    /// from a template).
    pub terminal_theme: String,
    /// The theme colours the interface too.
    pub theme_interface: bool,
    /// Each workspace's pull request status in the sidebar.
    pub sidebar_pr_status: bool,
}

/// `[repos.<name>]`: what the user sets for one repo on this machine, never in the repo.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default)]
pub struct RepoOverride {
    pub path: Option<String>,
    pub default_branch: Option<String>,
    /// Scripts the user typed (the import from Conductor writes those of its UI), over the
    /// repo's committed settings and under its `settings.local.toml`.
    pub scripts: Option<UserScripts>,
    /// Variables given to the repo's scripts and to the agents of a workspace holding it.
    pub env: RepoEnv,
    /// Over the global `clone_local_claude_settings`, for this repo.
    pub clone_local_claude_settings: Option<bool>,
    /// Over the global `clone_claude_memory`, for this repo.
    pub clone_claude_memory: Option<bool>,
    /// Over the global `clone_claude_memory_writes`, for this repo.
    pub clone_claude_memory_writes: Option<bool>,
    /// `[repos.<name>.sessions.<session>]`, over the repo's own declarations.
    pub sessions: BTreeMap<String, SessionDecl>,
}

/// `[sessions.<name>]`: a login a repo's work needs, as a layer declares it. Keys merge layer by
/// layer; a session missing one of the three in the end is not offered.
#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(default)]
pub struct SessionDecl {
    pub label: Option<String>,
    /// Exits 0 while the session holds; may end with a line `expires_at=<RFC 3339>`.
    pub check: Option<String>,
    /// Renews it, with no terminal, from the Mac: may open its browser, or print the link to open.
    pub login: Option<String>,
    /// Renews it for an approval from another device (the phone): prints the link, and the code
    /// its page asks for. Optional: without it, the session is renewed from the Mac only.
    pub login_remote: Option<String>,
    /// The local login waits for explicit consent in the browser.
    pub browser_consent: Option<bool>,
}

/// A session every key of which was declared.
#[derive(Clone, Debug, PartialEq)]
pub struct SessionSpec {
    pub label: String,
    pub check: String,
    pub login: String,
    pub login_remote: Option<String>,
    pub browser_consent: bool,
}

impl SessionDecl {
    /// Takes the keys `over` sets.
    pub fn merge(&mut self, over: &SessionDecl) {
        if over.label.is_some() {
            self.label.clone_from(&over.label);
        }
        if over.check.is_some() {
            self.check.clone_from(&over.check);
        }
        if over.browser_consent.is_some() || over.login.is_some() {
            self.browser_consent = over.browser_consent;
        }
        if over.login.is_some() {
            self.login.clone_from(&over.login);
        }
        if over.login_remote.is_some() {
            self.login_remote.clone_from(&over.login_remote);
        }
    }

    pub fn spec(&self) -> Option<SessionSpec> {
        let present = |value: &Option<String>| {
            value
                .as_deref()
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .map(String::from)
        };
        Some(SessionSpec {
            label: present(&self.label)?,
            check: present(&self.check)?,
            login: present(&self.login)?,
            login_remote: present(&self.login_remote),
            browser_consent: self.browser_consent.unwrap_or(false),
        })
    }
}

/// Merges `over` into `into`, session by session and key by key.
pub fn merge_sessions(
    into: &mut BTreeMap<String, SessionDecl>,
    over: &BTreeMap<String, SessionDecl>,
) {
    for (name, decl) in over {
        into.entry(name.clone()).or_default().merge(decl);
    }
}

/// `[repos.<name>.scripts]`, keyed as a repo's `settings.toml` `[scripts]`.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(transparent)]
pub struct UserScripts(RawScripts);

impl UserScripts {
    /// Whether it sets `script` (`setup`, `run`, `archive` or `run_mode`).
    pub fn has(&self, script: &str) -> bool {
        match script {
            "setup" => self.0.setup.is_some(),
            "run" => self.0.run.is_some(),
            "archive" => self.0.archive.is_some(),
            "run_mode" => self.0.run_mode.is_some(),
            _ => false,
        }
    }
}

/// `[repos.<name>.env]`. Its values may be secrets: its `Debug` names the variables only, so
/// that no log carries a value.
#[derive(Clone, Default, Deserialize)]
#[serde(transparent)]
pub struct RepoEnv(pub BTreeMap<String, String>);

impl std::fmt::Debug for RepoEnv {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_list().entries(self.0.keys()).finish()
    }
}

impl Default for UserSettings {
    fn default() -> Self {
        UserSettings {
            daily_review: Default::default(),
            github_org: String::new(),
            github_sources: true,
            forge: Default::default(),
            gitlab_host: String::new(),
            gitlab_group: String::new(),
            default_repos: Vec::new(),
            repo_order: Vec::new(),
            branch_prefix: String::new(),
            clone_roots: Vec::new(),
            port_range_start: 41000,
            port_block_size: 10,
            child_models: Default::default(),
            default_agent: None,
            default_model: None,
            default_effort: None,
            default_fast: None,
            chat_default: None,
            daemon_port: 47833,
            archive_script_timeout_secs: 300,
            snapshot_retention_days: 30,
            idle_session_minutes: 30,
            memory_guard_percent: 60,
            keep_awake: KeepAwake::default(),
            keep_awake_min_battery: 20,
            prompt_suggestions: true,
            codex_auto_update: true,
            agent_browser: false,
            resume_interrupted_turns: true,
            error_reports: ErrorReports::default(),
            debug_until: None,
            linear_enabled: true,
            linear_start_tickets: true,
            clone_local_claude_settings: true,
            clone_claude_memory: true,
            clone_claude_memory_writes: true,
            repos: BTreeMap::new(),
            renames: Arc::default(),
            sessions: BTreeMap::new(),
            appearance: AppearanceSettings::default(),
            notifications: NotificationsSettings::default(),
            keyboard: KeyboardSettings::default(),
            office: OfficeSettings::default(),
            news: NewsSettings::default(),
            design_share: DesignShareSettings::default(),
            connections: ConnectionSettings::default(),
            slack: SlackSettings::default(),
            mobile: MobileSettings::default(),
            transfer: TransferSettings::default(),
            workers: WorkerSettings::default(),
            distribution: DistributionSettings::default(),
            search: Default::default(),
        }
    }
}

/// The settings a distribution ships under the user's `settings.toml` (its office server, share
/// service, Google client…): Core itself names no service of anyone's. Set once, by the
/// distribution's daemon, before it opens.
static DISTRIBUTION_DEFAULTS: OnceLock<toml::Table> = OnceLock::new();

/// Sets the distribution's default settings, a `settings.toml` of its own; refused when they do
/// not parse as settings, or were set already.
pub fn set_distribution_defaults(text: &str) -> anyhow::Result<()> {
    let defaults: toml::Table =
        toml::from_str(text).context("parsing the distribution's default settings")?;
    parse_with(Some(&defaults), "").context("the distribution's default settings are not valid")?;
    DISTRIBUTION_DEFAULTS
        .set(defaults)
        .map_err(|_| anyhow::anyhow!("the distribution's default settings are already set"))
}

/// A `settings.toml`, over the distribution's defaults when there are some.
pub(crate) fn parse(text: &str) -> anyhow::Result<UserSettings> {
    let settings = parse_with(DISTRIBUTION_DEFAULTS.get(), text)?;
    let mut sources = std::collections::HashSet::new();
    let children = &settings.child_models;
    for target in settings
        .chat_default
        .iter()
        .chain(children.default.iter())
        .chain(children.fallbacks.iter().flatten())
        .chain(
            children
                .rules
                .iter()
                .flat_map(|rule| rule.fallbacks.iter().flatten()),
        )
    {
        anyhow::ensure!(
            !target.model.is_empty() && target.model.trim() == target.model,
            "choose a model id without leading or trailing whitespace"
        );
    }
    for rule in &children.rules {
        for model in std::iter::once(&rule.child_model).chain(rule.parent_model.as_ref()) {
            anyhow::ensure!(
                !model.is_empty() && model.trim() == model,
                "choose a model id without leading or trailing whitespace"
            );
        }
        anyhow::ensure!(
            sources.insert((rule.parent_agent, &rule.parent_model)),
            "choose only one child model for each parent agent and model"
        );
    }
    Ok(settings)
}

fn parse_with(defaults: Option<&toml::Table>, text: &str) -> anyhow::Result<UserSettings> {
    // Parsed alone first: its errors keep their line and column.
    let settings: UserSettings = toml::from_str(text)?;
    let Some(defaults) = defaults else {
        return Ok(settings);
    };
    let user: toml::Table = toml::from_str(text)?;
    Ok(toml::Value::Table(overlay(defaults.clone(), user)).try_into()?)
}

/// `over`'s keys over `base`'s, table by table: a key the user set, even to `""`, wins.
pub(crate) fn overlay(mut base: toml::Table, over: toml::Table) -> toml::Table {
    for (key, value) in over {
        let merged = match (base.remove(&key), value) {
            (Some(toml::Value::Table(base)), toml::Value::Table(over)) => {
                toml::Value::Table(overlay(base, over))
            }
            (_, value) => value,
        };
        base.insert(key, merged);
    }
    base
}

impl UserSettings {
    pub fn load(paths: &Paths) -> anyhow::Result<UserSettings> {
        Self::read(&paths.settings)
    }

    fn read(path: &Path) -> anyhow::Result<UserSettings> {
        if !path.exists() {
            return parse("");
        }
        let text =
            std::fs::read_to_string(path).with_context(|| format!("reading {}", path.display()))?;
        let settings: UserSettings =
            parse(&text).with_context(|| format!("parsing {}", path.display()))?;
        for error in settings.keyboard.overrides().1 {
            tracing::warn!(%error, "keyboard binding not applied");
        }
        Ok(settings)
    }
}

/// How often `settings.toml` is checked for changes made by hand.
const RECHECK: Duration = Duration::from_secs(1);

/// The user settings in force: `settings.toml` as last read. A change made by hand applies within
/// a second; one that does not parse leaves the previous settings in force (see `error`). The
/// app's settings window writes through `update`, which keeps the file's comments and layout.
pub struct LiveSettings {
    path: PathBuf,
    state: Mutex<Live>,
}

struct Live {
    /// The file as last read, then with the repos renamed since under their current names.
    written: Arc<UserSettings>,
    settings: Arc<UserSettings>,
    renames: Arc<Renames>,
    modified: Option<SystemTime>,
    checked: Instant,
    error: Option<String>,
}

impl Live {
    fn put(&mut self, path: &Path, written: UserSettings) {
        self.written = Arc::new(written);
        self.settings = self.written.clone();
        if *self.renames != Renames::default()
            && self.written.forge == chauffeur_protocol::client::Forge::Github
        {
            let text = std::fs::read_to_string(path).unwrap_or_default();
            match self.renames.applied_to(&text) {
                Ok(settings) => self.settings = Arc::new(settings),
                Err(error) => tracing::warn!(%error, "settings read under the old names of repos"),
            }
        }
    }
}

fn modified(path: &Path) -> Option<SystemTime> {
    std::fs::metadata(path).and_then(|m| m.modified()).ok()
}

impl LiveSettings {
    /// Reads the file; one that does not parse stops the daemon from starting, as it always has.
    pub fn load(paths: &Paths) -> anyhow::Result<LiveSettings> {
        let settings = Arc::new(UserSettings::load(paths)?);
        Ok(LiveSettings {
            path: paths.settings.clone(),
            state: Mutex::new(Live {
                written: settings.clone(),
                settings,
                renames: Arc::default(),
                modified: modified(&paths.settings),
                checked: Instant::now(),
                error: None,
            }),
        })
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    /// The settings in force, read again when the file changed.
    pub fn get(&self) -> Arc<UserSettings> {
        let mut live = self.state.lock().unwrap();
        if live.checked.elapsed() >= RECHECK {
            live.checked = Instant::now();
            let now = modified(&self.path);
            if now != live.modified {
                live.modified = now;
                match UserSettings::read(&self.path) {
                    Ok(settings) => {
                        live.put(&self.path, settings);
                        live.error = None;
                    }
                    Err(error) => {
                        tracing::warn!(error = format!("{error:#}"), "settings.toml not applied");
                        live.error = Some(format!("{error:#}"));
                    }
                }
            }
        }
        live.settings.clone()
    }

    /// The settings with each repo under the name the file has for it.
    pub fn as_written(&self) -> Arc<UserSettings> {
        self.get();
        self.state.lock().unwrap().written.clone()
    }

    pub fn rename_repos(&self, renames: Arc<Renames>) {
        let mut live = self.state.lock().unwrap();
        live.renames = renames;
        let written = UserSettings::clone(&live.written);
        live.put(&self.path, written);
    }

    /// Why the file's current content is not in force, if it is not.
    pub fn error(&self) -> Option<String> {
        self.get();
        self.state.lock().unwrap().error.clone()
    }

    /// Changes the file through `edit` (comments and layout kept) and applies it at once. Refused
    /// when the file, or the result, is not valid.
    pub fn update(&self, edit: impl FnOnce(&mut toml_edit::DocumentMut)) -> anyhow::Result<()> {
        let mut live = self.state.lock().unwrap();
        let text = match std::fs::read_to_string(&self.path) {
            Ok(text) => text,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => String::new(),
            Err(error) => {
                return Err(error).with_context(|| format!("reading {}", self.path.display()));
            }
        };
        let mut document: toml_edit::DocumentMut = text
            .parse()
            .with_context(|| format!("{} is not valid TOML: fix it first", self.path.display()))?;
        edit(&mut document);
        let text = document.to_string();
        let settings: UserSettings =
            parse(&text).context("the settings would no longer be valid")?;
        if let Some(dir) = self.path.parent() {
            std::fs::create_dir_all(dir)?;
        }
        let staging = self.path.with_extension("toml.new");
        std::fs::write(&staging, &text)
            .with_context(|| format!("writing {}", staging.display()))?;
        std::fs::rename(&staging, &self.path)
            .with_context(|| format!("writing {}", self.path.display()))?;
        live.put(&self.path, settings);
        live.modified = modified(&self.path);
        live.checked = Instant::now();
        live.error = None;
        Ok(())
    }
}

/// Expands a leading `~/`.
pub fn expand_home(path: &str) -> PathBuf {
    match path.strip_prefix("~/") {
        Some(rest) => std::env::var_os("HOME")
            .map(PathBuf::from)
            .unwrap_or_default()
            .join(rest),
        None => PathBuf::from(path),
    }
}

/// A repo's scripts and files to copy, merged from its settings layers.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct RepoSettings {
    pub setup: Option<String>,
    pub archive: Option<String>,
    pub run: Vec<RunScript>,
    /// `false` when only one workspace may run this repo's scripts at a time.
    pub run_concurrent: bool,
    /// Gitignored files copied from the clone into each new worktree (gitignore-style globs).
    pub files_to_copy: Vec<String>,
    /// The file the settings came from, for display.
    pub source: Option<PathBuf>,
    /// `[sessions.<name>]`, merged key by key; Conductor's file has none.
    pub sessions: BTreeMap<String, SessionDecl>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct RunScript {
    pub name: String,
    pub command: String,
    pub default: bool,
    /// The user's on this machine, rather than the repo's.
    pub own: bool,
}

#[derive(Debug, Default, Deserialize)]
#[serde(default)]
struct RawRepoSettings {
    scripts: RawScripts,
    sessions: BTreeMap<String, SessionDecl>,
    file_include_globs: Option<Vec<String>>,
    files: Option<RawFiles>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(default)]
struct RawFiles {
    include: Option<Vec<String>>,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default)]
struct RawScripts {
    setup: Option<String>,
    archive: Option<String>,
    run_mode: Option<String>,
    run: Option<RawRun>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(untagged)]
enum RawRun {
    Single(String),
    Named(BTreeMap<String, RawRunEntry>),
}

#[derive(Clone, Debug, Deserialize)]
struct RawRunEntry {
    command: String,
    #[serde(default)]
    default: bool,
    #[serde(default)]
    available_in: Option<Vec<String>>,
}

impl RepoSettings {
    /// Reads a repo's settings. Shared settings come from the worktree (the committed state of the
    /// base branch); machine-local ones from the clone, where they live untracked, and from the
    /// user's `[repos.<name>.scripts]` (`user`).
    ///
    /// Layers, first found wins per key: `<clone>/.chauffeur/settings.local.toml`, `user`,
    /// `<worktree>/.chauffeur/settings.toml`, `<clone>/.chauffeur/settings.toml`, then Conductor's
    /// committed `<worktree>/.conductor/settings.toml`. The run scripts the user names join the
    /// repo's, each in place of the one of its name. Conductor's machine-local files are
    /// ignored on purpose: they hold Conductor workarounds (such as the companion worktree
    /// script) that Chauffeur makes unnecessary. Files to copy default to `.worktreeinclude`,
    /// then `.env*`.
    pub fn load(
        clone: &Path,
        worktree: &Path,
        user: Option<&UserScripts>,
    ) -> anyhow::Result<RepoSettings> {
        let (mut merged, mut files_set) = Self::committed(clone, worktree)?;
        if let Some(UserScripts(scripts)) = user {
            merged.apply_scripts(scripts.clone(), true);
        }
        let local = clone.join(".chauffeur/settings.local.toml");
        if let Some(raw) = read_layer(&local)? {
            files_set |= merged.apply(raw, &local, true);
        }
        if !files_set {
            let include_file = [
                worktree.join(".worktreeinclude"),
                clone.join(".worktreeinclude"),
            ]
            .into_iter()
            .find(|p| p.exists());
            merged.files_to_copy = match include_file {
                Some(file) => std::fs::read_to_string(&file)?
                    .lines()
                    .map(str::trim)
                    .filter(|line| !line.is_empty() && !line.starts_with('#'))
                    .map(String::from)
                    .collect(),
                None => vec![".env*".into(), "**/.env*".into()],
            };
        }
        Ok(merged)
    }

    /// The layers of `load` that are the repo's, the same for all who work on it; and whether one of
    /// them sets the files to copy.
    pub fn committed(clone: &Path, worktree: &Path) -> anyhow::Result<(RepoSettings, bool)> {
        let files = [
            worktree.join(".conductor/settings.toml"),
            clone.join(".chauffeur/settings.toml"),
            worktree.join(".chauffeur/settings.toml"),
        ];
        let mut merged = RepoSettings {
            run_concurrent: true,
            ..Default::default()
        };
        let mut files_set = false;
        // Lowest priority first: each layer overwrites the keys it sets.
        for (layer, path) in files.iter().enumerate() {
            if let Some(mut raw) = read_layer(path)? {
                // Conductor knows no sessions: a table of that name there is something else.
                if layer == 0 {
                    raw.sessions.clear();
                }
                files_set |= merged.apply(raw, path, false);
            }
        }
        Ok((merged, files_set))
    }

    /// The sessions `load` gives, a commit's `.chauffeur/settings.toml` (its text, `committed`) in
    /// place of the worktree's.
    pub fn sessions_at_commit(
        clone: &Path,
        committed: Option<&str>,
    ) -> anyhow::Result<BTreeMap<String, SessionDecl>> {
        let shared = clone.join(".chauffeur/settings.toml");
        let layers = [
            read_layer(&shared)?,
            committed
                .map(|text| parse_layer(text, &shared))
                .transpose()?,
            read_layer(&clone.join(".chauffeur/settings.local.toml"))?,
        ];
        let mut sessions = BTreeMap::new();
        for layer in layers.into_iter().flatten() {
            merge_sessions(&mut sessions, &layer.sessions);
        }
        Ok(sessions)
    }

    /// Takes the keys `raw` sets, the user's `own` layer or the repo's; returns whether it set the
    /// files to copy.
    fn apply(&mut self, raw: RawRepoSettings, path: &Path, own: bool) -> bool {
        self.apply_scripts(raw.scripts, own);
        merge_sessions(&mut self.sessions, &raw.sessions);
        self.source = Some(path.to_path_buf());
        let globs = raw
            .files
            .and_then(|files| files.include)
            .or(raw.file_include_globs);
        match globs {
            Some(globs) => {
                self.files_to_copy = globs;
                true
            }
            None => false,
        }
    }

    fn apply_scripts(&mut self, scripts: RawScripts, own: bool) {
        if scripts.setup.is_some() {
            self.setup = scripts.setup;
        }
        if scripts.archive.is_some() {
            self.archive = scripts.archive;
        }
        if let Some(mode) = scripts.run_mode {
            self.run_concurrent = mode != "nonconcurrent";
        }
        let named = matches!(scripts.run, Some(RawRun::Named(_)));
        let run: Vec<RunScript> = match scripts.run {
            None => return,
            Some(RawRun::Single(command)) => vec![RunScript {
                name: "run".into(),
                command,
                default: true,
                own,
            }],
            Some(RawRun::Named(entries)) => entries
                .into_iter()
                .filter(|(_, entry)| {
                    entry
                        .available_in
                        .as_ref()
                        .is_none_or(|places| places.iter().any(|p| p == "local"))
                })
                .map(|(name, entry)| RunScript {
                    name,
                    command: entry.command,
                    default: entry.default,
                    own,
                })
                .collect(),
        };
        // A repo's file says all its scripts, and `run = "…"` is the only one.
        if !(own && named) {
            self.run = run;
            return;
        }
        if run.iter().any(|script| script.default) {
            self.run.iter_mut().for_each(|other| other.default = false);
        }
        for mut script in run {
            match self.run.iter_mut().find(|other| other.name == script.name) {
                Some(other) => {
                    script.default |= other.default;
                    *other = script;
                }
                None => self.run.push(script),
            }
        }
    }

    pub fn default_run(&self) -> Option<&RunScript> {
        self.run
            .iter()
            .find(|script| script.default)
            .or_else(|| self.run.first())
    }
}

/// A repo's committed settings file (`.chauffeur/settings.toml`, Conductor's) sets a setup; one
/// that cannot be read counts as setting one, which is left as it is.
pub fn sets_setup(text: &str) -> bool {
    toml::from_str::<RawRepoSettings>(text).map_or(true, |raw| raw.scripts.setup.is_some())
}

/// A settings file, when it exists.
fn read_layer(path: &Path) -> anyhow::Result<Option<RawRepoSettings>> {
    if !path.exists() {
        return Ok(None);
    }
    let text =
        std::fs::read_to_string(path).with_context(|| format!("reading {}", path.display()))?;
    parse_layer(&text, path).map(Some)
}

fn parse_layer(text: &str, path: &Path) -> anyhow::Result<RawRepoSettings> {
    toml::from_str(text).with_context(|| format!("parsing {}", path.display()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn new_users_have_no_team_repos_and_explicit_team_settings_are_kept() {
        let dir = tempfile::tempdir().unwrap();
        let settings = UserSettings::read(&dir.path().join("settings.toml")).unwrap();
        assert!(settings.github_org.is_empty());
        assert!(settings.default_repos.is_empty());
        assert!(settings.clone_roots.is_empty());
        assert!(settings.workers.project.is_empty());

        let configured: UserSettings = toml::from_str(
            r#"github_org = "example"
                default_repos = ["my-app"]
                clone_roots = ["~/code"]
                [workers]
                project = "my-cloud-project"
            "#,
        )
        .unwrap();
        assert_eq!(configured.github_org, "example");
        assert_eq!(configured.default_repos, ["my-app"]);
        assert_eq!(configured.clone_roots, ["~/code"]);
        assert_eq!(configured.workers.project, "my-cloud-project");
    }

    #[test]
    fn a_clones_claude_memory_is_written_unless_turned_off_globally_or_for_the_repo_whatever_reads_it()
     {
        let default: UserSettings = toml::from_str("").unwrap();
        assert!(default.clone_claude_memory_writes_of("web"));

        let settings: UserSettings = toml::from_str(
            r#"clone_claude_memory_writes = false
                [repos.web]
                clone_claude_memory_writes = true
                [repos.api]
                clone_claude_memory = true
            "#,
        )
        .unwrap();
        assert!(settings.clone_claude_memory_writes_of("web"));
        assert!(!settings.clone_claude_memory_writes_of("api"));
        assert!(settings.clone_claude_memory_of("api"));
    }

    #[test]
    fn a_clones_claude_memory_is_read_unless_turned_off_globally_or_for_the_repo() {
        let default: UserSettings = toml::from_str("").unwrap();
        assert!(default.clone_claude_memory_of("web"));

        let settings: UserSettings = toml::from_str(
            r#"clone_claude_memory = false
                [repos.web]
                clone_claude_memory = true
                [repos.api]
                path = "~/code/api"
            "#,
        )
        .unwrap();
        assert!(settings.clone_claude_memory_of("web"));
        assert!(!settings.clone_claude_memory_of("api"));
        assert!(!settings.clone_claude_memory_of("docs"));

        let settings: UserSettings = toml::from_str(
            r#"[repos.web]
                clone_claude_memory = false
            "#,
        )
        .unwrap();
        assert!(!settings.clone_claude_memory_of("web"));
        assert!(settings.clone_claude_memory_of("api"));
    }

    #[test]
    fn a_clones_local_claude_settings_are_read_unless_turned_off_globally_or_for_the_repo() {
        let default: UserSettings = toml::from_str("").unwrap();
        assert!(default.clone_local_claude_settings_of("web"));

        let settings: UserSettings = toml::from_str(
            r#"clone_local_claude_settings = false
                [repos.web]
                clone_local_claude_settings = true
                [repos.api]
                path = "~/code/api"
            "#,
        )
        .unwrap();
        assert!(settings.clone_local_claude_settings_of("web"));
        assert!(!settings.clone_local_claude_settings_of("api"));
        assert!(!settings.clone_local_claude_settings_of("docs"));

        let settings: UserSettings = toml::from_str(
            r#"[repos.web]
                clone_local_claude_settings = false
            "#,
        )
        .unwrap();
        assert!(!settings.clone_local_claude_settings_of("web"));
        assert!(settings.clone_local_claude_settings_of("api"));
    }

    #[test]
    fn the_app_changes_settings_toml_keeping_its_comments_and_applies_it_at_once() {
        let dir = tempfile::tempdir().unwrap();
        let paths = Paths::new(
            dir.path().join("home"),
            dir.path().join("workspaces"),
            dir.path().join("repos"),
        );
        std::fs::create_dir_all(&paths.home).unwrap();
        std::fs::write(
            &paths.settings,
            "# my repos\ndefault_repos = [\"web\"] # the usual\n\n[repos.web]\npath = \"~/code/web\"\n",
        )
        .unwrap();
        let live = LiveSettings::load(&paths).unwrap();
        assert_eq!(live.get().default_repos, ["web"]);
        live.update(|doc| {
            doc["default_repos"] = toml_edit::value(toml_edit::Array::from_iter(["a", "b"]));
            doc["branch_prefix"] = toml_edit::value("jc");
        })
        .unwrap();
        assert_eq!(live.get().default_repos, ["a", "b"]);
        assert_eq!(live.get().branch_prefix, "jc");
        let text = std::fs::read_to_string(&paths.settings).unwrap();
        assert!(text.starts_with("# my repos\n"), "{text}");
        assert!(text.contains("[repos.web]"), "{text}");
        // Before the [repos.*] tables, so that it stays a top-level key.
        assert!(
            text.find("branch_prefix").unwrap() < text.find("[repos").unwrap(),
            "{text}"
        );

        // A change by hand applies; one that does not parse leaves the settings in force.
        std::thread::sleep(RECHECK + Duration::from_millis(50));
        std::fs::write(&paths.settings, "port_block_size = 2\n").unwrap();
        bump_modified(&paths.settings);
        std::thread::sleep(RECHECK + Duration::from_millis(50));
        assert_eq!(live.get().port_block_size, 2);
        std::fs::write(&paths.settings, "port_block_size = [").unwrap();
        bump_modified(&paths.settings);
        std::thread::sleep(RECHECK + Duration::from_millis(50));
        assert_eq!(live.get().port_block_size, 2);
        assert!(live.error().is_some());
        assert!(live.update(|_| {}).is_err());
    }

    /// Some file systems keep a modification time to the second.
    fn bump_modified(path: &Path) {
        let file = std::fs::File::options().write(true).open(path).unwrap();
        file.set_modified(SystemTime::now() + Duration::from_secs(5))
            .unwrap();
    }

    #[test]
    fn a_binding_the_app_cannot_use_is_left_out_with_its_reason_and_the_file_still_applies() {
        let settings: UserSettings = toml::from_str(
            "port_block_size = 2\n[keyboard.bindings]\n\"chat.new\" = \"⇧⌘T\"\n\"tab.next\" = \"⌃Tab\"\n\
             \"chat.nwe\" = \"⌘J\"\n\"chat.close\" = \"⌘Foo\"\n\"chat.reopen\" = \"⇧T\"\n",
        )
        .unwrap();
        assert_eq!(settings.port_block_size, 2);
        let (overrides, errors) = settings.keyboard.overrides();
        assert_eq!(
            overrides.into_iter().collect::<Vec<_>>(),
            [
                (ShortcutId::ChatNew, "⇧⌘T".to_string()),
                (ShortcutId::TabNext, "⌃Tab".to_string())
            ]
        );
        assert_eq!(errors.len(), 3, "{errors:?}");
        assert!(errors.iter().any(|e| e.contains("chat.nwe")), "{errors:?}");
        assert!(
            errors.iter().any(|e| e.contains("\"Foo\" is not a key")),
            "{errors:?}"
        );
        assert!(
            errors.iter().any(|e| e.contains("needs ⌘, ⌃ or ⌥")),
            "{errors:?}"
        );
        // Without the table, nothing changes.
        let settings: UserSettings = toml::from_str("[keyboard]\nvim_mode = true\n").unwrap();
        assert_eq!(settings.keyboard.overrides(), (BTreeMap::new(), vec![]));
    }

    #[test]
    fn one_binding_that_is_not_keys_in_quotes_is_left_out_and_the_rest_kept() {
        // `chat.new` without quotes is a dotted key: a table `chat` holding `new`.
        let settings: UserSettings = toml::from_str(
            "port_block_size = 2\n[keyboard.bindings]\nchat.new = \"⇧⌘J\"\n\"chat.close\" = 5\n\
             \"tab.next\" = \"⌃Tab\"\n",
        )
        .unwrap();
        assert_eq!(settings.port_block_size, 2);
        let (overrides, errors) = settings.keyboard.overrides();
        assert_eq!(
            overrides.into_iter().collect::<Vec<_>>(),
            [(ShortcutId::TabNext, "⌃Tab".to_string())]
        );
        assert_eq!(errors.len(), 2, "{errors:?}");
        assert!(
            errors
                .iter()
                .any(|e| e.contains("an id goes in quotes") && e.contains("\"chat.new\" = \"⇧⌘J\"")),
            "{errors:?}"
        );
        assert!(
            errors
                .iter()
                .any(|e| e.contains("\"chat.close\" = 5") && e.contains("keys go in quotes")),
            "{errors:?}"
        );
    }

    // The same cases as "a binding is modifiers once, …" and "reserved keys" in the app's
    // shortcuts.test.ts.
    #[test]
    fn bindings_name_modifiers_once_then_one_ascii_or_named_key() {
        for keys in [
            "⌘T", "⇧⌘t", "⌃⌘1", "⌥⌘1", "⌘\\", "⇧⌘/", "⌘↑", "⌃Tab", "⌘PgDn", "⌘F5", "⌘,", "⌘+",
            "⌘↵", "⌃`", "⌥1",
        ] {
            assert_eq!(binding_error(keys), None, "{keys}");
        }
        for keys in [
            "T", "⇧T", "⌥⌥T", "⌘⌘T", "⌘", "⌘TT", "⌘ ", "⌘F13", "⌘F01", "Ctrl+T", "⌘é", "⌘⌥", "⌘€",
        ] {
            assert!(binding_error(keys).is_some(), "{keys}");
        }
    }

    #[test]
    fn reserved_keys_are_refused_however_they_are_written() {
        for keys in [
            "⌘C", "⌘c", "⌘V", "⌘X", "⌘A", "⌘Z", "⇧⌘Z", "⌘⇧Z", "⌘Q", "⌘D", "⌘H", "⌘M", "⌃C", "⌃D",
            "⌃Z", "⌃⌘F", "⌘⌃F",
        ] {
            let error = binding_error(keys);
            assert!(
                error.as_deref().is_some_and(|e| e.contains("stays")),
                "{keys}: {error:?}"
            );
        }
        for keys in ["⇧⌘C", "⌃⌘C", "⇧⌘V", "⌃⇧C", "⌘F", "⌃⌘Z", "⌥⌘C"] {
            assert_eq!(binding_error(keys), None, "{keys}");
        }
        assert_eq!(
            binding_error("⌘C").as_deref(),
            Some(
                "\"⌘C\" stays Copy, and the terminal's interrupt outside macOS: choose other keys"
            )
        );
    }

    #[test]
    fn keep_awake_defaults_to_while_working_and_reads_its_three_values() {
        let settings: UserSettings = toml::from_str("").unwrap();
        assert_eq!(settings.keep_awake, KeepAwake::WhileWorking);
        assert_eq!(settings.keep_awake_min_battery, 20);
        for (text, mode) in [
            ("never", KeepAwake::Never),
            ("while_working", KeepAwake::WhileWorking),
            ("lid_closed", KeepAwake::LidClosed),
        ] {
            let settings: UserSettings = toml::from_str(&format!(
                "keep_awake = \"{text}\"\nkeep_awake_min_battery = 35\n"
            ))
            .unwrap();
            assert_eq!(settings.keep_awake, mode);
            assert_eq!(settings.keep_awake_min_battery, 35);
        }
        assert!(toml::from_str::<UserSettings>("keep_awake = \"always\"").is_err());
    }

    #[test]
    fn core_names_no_hosted_service_and_a_distribution_supplies_its_own_under_the_users_file() {
        let core = parse_with(None, "").unwrap();
        assert!(!core.office.enabled());
        assert!(
            core.office.google_client_id.is_empty() && core.office.google_hosted_domain.is_empty()
        );
        assert!(core.office.board_repos.is_empty());
        assert!(core.design_share.url.is_empty() && core.slack.url.is_empty());
        assert!(core.distribution.member_domain.is_empty());
        assert!(core.design_share.link_urls.is_empty());

        let defaults: toml::Table = toml::from_str(
            "[office]\nurl = \"wss://office.example/ws\"\ngoogle_client_id = \"id\"\ngoogle_hosted_domain = \"example.com\"\n[design_share]\nurl = \"https://share.example\"\nlink_urls = [\"https://old.example\"]\n",
        )
        .unwrap();
        let shipped = parse_with(Some(&defaults), "").unwrap();
        assert!(shipped.office.enabled());
        assert_eq!(shipped.office.url, "wss://office.example/ws");
        assert_eq!(shipped.design_share.url, "https://share.example");
        assert_eq!(shipped.design_share.link_urls, ["https://old.example"]);
        // A key the user set wins, even empty; the section's other keys keep the distribution's.
        let user = parse_with(
            Some(&defaults),
            "port_block_size = 3\n[office]\nurl = \"\"\n",
        )
        .unwrap();
        assert!(!user.office.enabled());
        assert_eq!(user.office.google_client_id, "id");
        assert_eq!(user.office.google_hosted_domain, "example.com");
        assert_eq!(user.port_block_size, 3);
        // The user's own mistakes keep their position.
        let error = parse_with(Some(&defaults), "port_block_size = \"three\"\n").unwrap_err();
        assert!(format!("{error:#}").contains("line 1"), "{error:#}");
    }

    #[test]
    fn a_member_is_an_email_of_the_member_domain_and_nobody_is_one_without_it() {
        let distribution = DistributionSettings {
            member_domain: "Example.com".into(),
        };
        assert!(distribution.is_member("alice@example.com"));
        assert!(distribution.is_member("Bob@EXAMPLE.COM"));
        assert!(!distribution.is_member("carol@other.com"));
        assert!(!distribution.is_member("dave@sub.example.com"));
        assert!(!distribution.is_member("example.com"));
        assert!(!DistributionSettings::default().is_member("alice@example.com"));
    }

    #[test]
    fn the_office_is_off_without_a_url_or_when_disabled() {
        let office =
            toml::from_str::<UserSettings>("[office]\nurl = \"ws://127.0.0.1:41250/ws\"\n")
                .unwrap()
                .office;
        assert!(office.enabled());
        let office = toml::from_str::<UserSettings>("[office]\nurl = \"\"\nenabled = true\n")
            .unwrap()
            .office;
        assert!(!office.enabled());
        let office = toml::from_str::<UserSettings>(
            "[office]\nurl = \"ws://127.0.0.1:41250/ws\"\nenabled = false\n",
        )
        .unwrap()
        .office;
        assert!(!office.enabled());
    }

    #[test]
    fn settings_of_older_versions_still_load() {
        // Removed settings may still be present in existing files.
        let settings: UserSettings =
            toml::from_str("auto_archive_on_merge = true\nmax_children = 3\nport_block_size = 3\n")
                .unwrap();
        assert_eq!(settings.port_block_size, 3);
    }

    #[test]
    fn sessions_merge_key_by_key_and_never_come_from_conductor() {
        let clone = tempfile::tempdir().unwrap();
        let worktree = tempfile::tempdir().unwrap();
        for dir in [".conductor", ".chauffeur"] {
            std::fs::create_dir_all(worktree.path().join(dir)).unwrap();
        }
        std::fs::create_dir_all(clone.path().join(".chauffeur")).unwrap();
        std::fs::write(
            worktree.path().join(".conductor/settings.toml"),
            "[sessions.conductor]\nlabel = \"C\"\ncheck = \"true\"\nlogin = \"true\"\n",
        )
        .unwrap();
        std::fs::write(
            worktree.path().join(".chauffeur/settings.toml"),
            "[sessions.aws]\nlabel = \"AWS\"\ncheck = \"aws check\"\nbrowser_consent = true\nlogin = \"aws login\"\n\
             [sessions.half]\nlabel = \"Half\"\n",
        )
        .unwrap();
        std::fs::write(
            clone.path().join(".chauffeur/settings.local.toml"),
            "[sessions.aws]\nlogin = \"aws login --no-browser\"\nlogin_remote = \"aws login --device\"\n",
        )
        .unwrap();
        let settings = RepoSettings::load(clone.path(), worktree.path(), None).unwrap();

        assert!(!settings.sessions.contains_key("conductor"));
        assert_eq!(
            settings.sessions["aws"].spec(),
            Some(SessionSpec {
                label: "AWS".into(),
                check: "aws check".into(),
                login: "aws login --no-browser".into(),
                login_remote: Some("aws login --device".into()),
                browser_consent: false,
            })
        );
        assert_eq!(settings.sessions["half"].spec(), None);

        // An exploration's are read from its commit, in the same place among the layers.
        std::fs::write(
            clone.path().join(".chauffeur/settings.toml"),
            "[sessions.aws]\nlabel = \"The clone's\"\ncheck = \"clone\"\n",
        )
        .unwrap();
        let own = worktree.path().join(".chauffeur/settings.toml");
        let own = std::fs::read_to_string(own).unwrap();
        let at_commit = |text| RepoSettings::sessions_at_commit(clone.path(), text).unwrap();
        let loaded = RepoSettings::load(clone.path(), worktree.path(), None).unwrap();
        assert_eq!(at_commit(Some(&own)), loaded.sessions);
        assert_eq!(at_commit(None)["aws"].check.as_deref(), Some("clone"));
    }

    #[test]
    fn the_user_declares_sessions_globally_and_per_repo() {
        let settings: UserSettings = toml::from_str(
            "[sessions.gh]\nlabel = \"GitHub\"\ncheck = \"gh auth status\"\nlogin = \"gh auth login\"\n\
             [repos.app.sessions.aws]\ncheck = \"mine\"\n",
        )
        .unwrap();
        assert!(settings.sessions["gh"].spec().is_some());
        assert_eq!(
            settings.repos["app"].sessions["aws"].check.as_deref(),
            Some("mine")
        );
    }

    #[test]
    fn conductor_settings_are_read_when_chauffeur_has_none() {
        let clone = tempfile::tempdir().unwrap();
        let worktree = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(worktree.path().join(".conductor")).unwrap();
        std::fs::write(
            worktree.path().join(".conductor/settings.toml"),
            r#"
[scripts]
setup = "pnpm install"
run_mode = "nonconcurrent"

[scripts.run.dev]
command = "pnpm dev --port $CONDUCTOR_PORT"
default = true

[scripts.run.cloud-only]
command = "echo cloud"
available_in = ["cloud"]
"#,
        )
        .unwrap();
        let settings = RepoSettings::load(clone.path(), worktree.path(), None).unwrap();
        assert_eq!(settings.setup.as_deref(), Some("pnpm install"));
        assert!(!settings.run_concurrent);
        assert_eq!(settings.run.len(), 1);
        assert_eq!(settings.default_run().unwrap().name, "dev");
        assert_eq!(settings.files_to_copy, vec![".env*", "**/.env*"]);
    }

    #[test]
    fn conductor_machine_local_settings_are_ignored() {
        let clone = tempfile::tempdir().unwrap();
        let worktree = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(clone.path().join(".conductor")).unwrap();
        std::fs::write(
            clone.path().join(".conductor/settings.local.toml"),
            "[scripts]\nsetup = \"bash scripts/conductor/worktree.sh setup\"\n",
        )
        .unwrap();
        std::fs::write(
            clone.path().join(".conductor/settings.toml"),
            "[scripts]\nsetup = \"untracked in the clone\"\n",
        )
        .unwrap();
        let settings = RepoSettings::load(clone.path(), worktree.path(), None).unwrap();
        assert_eq!(settings.setup, None);
    }

    #[test]
    fn a_run_script_the_user_names_joins_the_repos_or_replaces_the_one_of_its_name() {
        let clone = tempfile::tempdir().unwrap();
        let worktree = tempfile::tempdir().unwrap();
        let dir = worktree.path().join(".chauffeur");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(
            dir.join("settings.toml"),
            "[scripts.run.admin]\ncommand = \"admin\"\n[scripts.run.dev]\ncommand = \"dev\"\ndefault = true\n",
        )
        .unwrap();
        let run = |own: &str| {
            let own: UserScripts = toml::from_str(own).unwrap();
            let settings = RepoSettings::load(clone.path(), worktree.path(), Some(&own)).unwrap();
            let first = settings.default_run().map(|s| s.name.clone());
            let all = settings.run.into_iter().map(|s| (s.name, s.command, s.own));
            (all.collect::<Vec<_>>(), first.unwrap())
        };
        let script = |name: &str, command: &str, own| (name.to_string(), command.to_string(), own);
        assert_eq!(
            run("[run.dev]\ncommand = \"mine\"\n[run.logs]\ncommand = \"logs\"\n"),
            (
                vec![
                    script("admin", "admin", false),
                    script("dev", "mine", true),
                    script("logs", "logs", true),
                ],
                "dev".into()
            )
        );
        assert_eq!(
            run("[run.logs]\ncommand = \"logs\"\ndefault = true\n").1,
            "logs"
        );
        // Conductor's one script, as its import writes it, is still the only one.
        assert_eq!(
            run("run = \"only\"\n"),
            (vec![script("run", "only", true)], "run".into())
        );
    }

    #[test]
    fn local_chauffeur_settings_win_over_shared_ones() {
        let clone = tempfile::tempdir().unwrap();
        let worktree = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(clone.path().join(".chauffeur")).unwrap();
        std::fs::create_dir_all(worktree.path().join(".chauffeur")).unwrap();
        std::fs::write(
            worktree.path().join(".chauffeur/settings.toml"),
            "[scripts]\nsetup = \"shared\"\narchive = \"shared-archive\"\n",
        )
        .unwrap();
        std::fs::write(
            clone.path().join(".chauffeur/settings.local.toml"),
            "[scripts]\nsetup = \"local\"\n",
        )
        .unwrap();
        std::fs::write(
            worktree.path().join(".worktreeinclude"),
            "# comment\n.env\nconfig/*.pem\n",
        )
        .unwrap();
        let settings = RepoSettings::load(clone.path(), worktree.path(), None).unwrap();
        assert_eq!(settings.setup.as_deref(), Some("local"));
        assert_eq!(settings.archive.as_deref(), Some("shared-archive"));
        assert_eq!(settings.files_to_copy, vec![".env", "config/*.pem"]);
    }

    #[test]
    fn a_build_can_offer_a_google_relay_without_a_team_or_office() {
        let defaults = toml::from_str(
            r#"
            [mobile]
            relay = "wss://relay.example"
            google_access = true
            [office]
            google_client_id = "test"
            google_client_secret = "test"
            google_hosted_domain = ""
        "#,
        )
        .unwrap();
        let settings = parse_with(Some(&defaults), "").unwrap();
        assert_eq!(settings.mobile.relay, "wss://relay.example");
        assert!(settings.mobile.google_access);
        assert!(crate::google::Client::from_settings(&settings.office).is_some());
        assert!(!settings.office.enabled());
        assert!(settings.distribution.member_domain.is_empty());
    }
}
