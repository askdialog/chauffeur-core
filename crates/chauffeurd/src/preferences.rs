//! The app's settings window: what it shows (`settings.get`) and changes (`settings.set`). Workspace
//! defaults and Linear's switches go to `settings.toml` (its comments kept), the API keys to the
//! user's secrets, starting at login to a LaunchAgent or a systemd unit.

use std::sync::Arc;

use chauffeur_protocol::client::{
    AppSettings, Appearance, AppearanceUpdate, Forge, KeyboardSettings, KeyboardUpdate,
    LinearSettings, NotificationSettings, Palette, PowerSettings, PowerUpdate, RepoSetting,
    SearchUpdate, SettingsUpdate, WorkspaceDefaults, WorkspaceDefaultsUpdate,
};
use chauffeur_protocol::model::{AgentKind, KeepAwake};

use crate::linear::Linear;
use crate::login::Login;
use crate::secrets::{SecretName, Secrets};
use crate::settings::UserSettings;
use crate::store::Store;
use crate::{Daemon, Error, Result};

/// Chauffeur no longer compacts chats through Jev (docs/adr/agents-compact-their-own-way.md): what it
/// saved for that goes, once, starting with the TypeSafe key among the user's secrets.
pub fn forget_jev(store: &Store, secrets: &Secrets) -> Result<()> {
    if store.kv_get(JEV)?.is_none() {
        return Ok(());
    }
    secrets.delete(&JEV_KEY)?;
    store.kv_delete(JEV)
}

const JEV: &str = "jev";
const JEV_KEY: SecretName<'static> = SecretName {
    service: "chauffeur-jev",
    file: "jev-api-key",
    label: "Chauffeur: TypeSafe API key (Jev)",
};

pub async fn get(d: &Arc<Daemon>) -> Result<AppSettings> {
    let settings = d.settings.get();
    // Read on every call: the user's tools rewrite the theme when the wallpaper changes.
    let theme = settings.appearance.terminal_theme.trim();
    let (palette, palette_error) = if theme.is_empty() {
        (None, None)
    } else {
        match crate::palette::read(theme) {
            Ok(palette) => (Some(palette), None),
            Err(error) => (None, Some(error)),
        }
    };
    let daily_review_error =
        crate::daily_review::start_error(d)?.or(d.store.kv_get("daily_review.wake_error")?);
    // Known once it was read: `gh` is not asked here.
    let github_login = match settings.forge {
        Forge::Github => d.store.kv_get("gh_login")?,
        Forge::Gitlab => d
            .store
            .kv_get(&crate::gitlab::login_key(&settings.gitlab_host))?,
    };
    let key_saved = d.linear.key_saved();
    let shown = |settings: &UserSettings,
                 written: &UserSettings,
                 (palette, palette_error): (Option<Palette>, Option<String>),
                 start_at_login: bool| AppSettings {
        child_models: Some(settings.child_models.clone()),
        daily_review: settings.daily_review.clone(),
        daily_review_error: daily_review_error.clone(),
        workspaces: WorkspaceDefaults {
            default_repos: settings.default_repos.clone(),
            repo_order: settings.repo_order.clone(),
            branch_prefix: settings.branch_prefix.clone(),
            github_login: github_login.clone(),
            clone_roots: settings.clone_roots.clone(),
            github_org: settings.github_org.clone(),
            github_sources: settings.github_sources,
            forge: settings.forge,
            gitlab_host: settings.gitlab_host.clone(),
            gitlab_group: settings.gitlab_group.clone(),
            port_range_start: settings.port_range_start,
            port_block_size: settings.port_block_size,
            archive_script_timeout_secs: settings.archive_script_timeout_secs.min(u32::MAX.into())
                as u32,
            snapshot_retention_days: settings.snapshot_retention_days.max(0) as u32,
            idle_session_minutes: settings.idle_session_minutes.min(u32::MAX.into()) as u32,
            memory_guard_percent: settings.memory_guard_percent.min(100) as u32,
            // As the file names them: the window saves the whole table.
            repos: written
                .repos
                .iter()
                .map(|(name, repo)| RepoSetting {
                    name: name.clone(),
                    path: repo.path.clone(),
                    default_branch: repo.default_branch.clone(),
                })
                .collect(),
        },
        linear: LinearSettings {
            enabled: settings.linear_enabled,
            start_tickets: settings.linear_start_tickets,
            key_saved,
            key_from_env: Linear::key_from_env().is_some(),
        },
        appearance: Appearance {
            interface_font: settings.appearance.interface_font.clone(),
            code_font: settings.appearance.code_font.clone(),
            code_size: settings.appearance.code_size,
            terminal_font: settings.appearance.terminal_font.clone(),
            terminal_size: settings.appearance.terminal_size,
            terminal_theme: settings.appearance.terminal_theme.clone(),
            theme_interface: settings.appearance.theme_interface,
            sidebar_pr_status: settings.appearance.sidebar_pr_status,
            palette,
            palette_error,
        },
        notifications: NotificationSettings {
            sound: settings.notifications.sound.clone(),
            sound_error: match crate::sound::kind(&settings.notifications.sound) {
                crate::sound::Sound::File(path) => crate::sound::read(path).err(),
                _ => None,
            },
            sessions: settings.notifications.sessions,
        },
        keyboard: {
            let (bindings, binding_errors) = settings.keyboard.overrides();
            KeyboardSettings {
                vim_mode: settings.keyboard.vim_mode,
                bindings,
                binding_errors,
            }
        },
        power: PowerSettings {
            keep_awake: settings.keep_awake,
            min_battery_percent: settings.keep_awake_min_battery,
            lid_closed_available: d.power.lid_closed_available(),
            sudoers_rule: d.power.sudoers_rule(),
        },
        search: settings.search.clone(),
        default_agent: settings.default_agent.clone(),
        default_model: settings.default_model.clone(),
        default_effort: settings.default_effort.clone(),
        default_fast: settings.default_fast,
        chat_default: settings.chat_default.clone(),
        daemon_port: settings.daemon_port,
        start_at_login,
        prompt_suggestions: settings.prompt_suggestions,
        codex_auto_update: settings.codex_auto_update,
        agent_browser: settings.agent_browser,
        workers: Some(chauffeur_protocol::client::WorkerConfiguration {
            project: settings.workers.project.clone(),
            zone: settings.workers.zone.clone(),
        }),
        transfer: chauffeur_protocol::client::TransferSettings {
            controller: settings.transfer.controller.clone(),
            machines: settings
                .transfer
                .machines
                .iter()
                .map(|m| chauffeur_protocol::client::TransferMachine {
                    name: m.name.clone(),
                    socket: m.socket.clone(),
                })
                .collect(),
        },
        error_reports: settings.error_reports,
        error_reports_available: d.error_reports.available(),
        debug_until: crate::debug_mode::until(settings, chrono::Utc::now())
            .map(|until| until.to_rfc3339_opts(chrono::SecondsFormat::Secs, false)),
        file: d.settings.path().display().to_string(),
        file_error: d.settings.error(),
        defaults: None,
    };
    let first = crate::settings::parse("")?;
    Ok(AppSettings {
        defaults: Some(Box::new(shown(&first, &first, (None, None), false))),
        ..shown(
            &settings,
            &d.settings.as_written(),
            (palette, palette_error),
            Login::for_paths(&d.paths).enabled(),
        )
    })
}

pub async fn set(d: &Arc<Daemon>, update: SettingsUpdate) -> Result<AppSettings> {
    if let Some(models) = &update.child_models {
        let section = toml_edit::ser::to_document(models).map_err(anyhow::Error::from)?;
        d.settings
            .update(|doc| doc["child_models"] = section.into_table().into())
            .map_err(refused)?;
    }
    if let Some(workspaces) = &update.workspaces {
        set_workspace_limits(d, workspaces)?;
    }
    set_agent_and_port(d, &update)?;
    if let Some(workspaces) = update.workspaces {
        let repos = workspaces.default_repos.map(cleaned);
        let order = workspaces.repo_order.map(cleaned);
        let roots = workspaces.clone_roots.map(cleaned);
        let prefix = workspaces.branch_prefix.map(|p| p.trim().to_string());
        if let Some(prefix) = &prefix {
            check_prefix(prefix)?;
        }
        d.settings
            .update(|doc| {
                if let Some(repos) = &repos {
                    doc["default_repos"] = strings(repos);
                }
                if let Some(order) = &order {
                    doc["repo_order"] = strings(order);
                }
                if let Some(roots) = &roots {
                    doc["clone_roots"] = strings(roots);
                }
                match prefix.as_deref() {
                    Some("") => {
                        doc.remove("branch_prefix");
                    }
                    Some(prefix) => doc["branch_prefix"] = toml_edit::value(prefix),
                    None => {}
                }
            })
            .map_err(refused)?;
    }
    if let Some(linear) = update.linear {
        if let Some(key) = &linear.api_key {
            d.linear.save_key(key).map_err(refused)?;
        }
        if linear.enabled.is_some() || linear.start_tickets.is_some() {
            d.settings
                .update(|doc| {
                    if let Some(enabled) = linear.enabled {
                        doc["linear_enabled"] = toml_edit::value(enabled);
                    }
                    if let Some(start) = linear.start_tickets {
                        doc["linear_start_tickets"] = toml_edit::value(start);
                    }
                })
                .map_err(refused)?;
        }
    }
    if let Some(appearance) = update.appearance {
        set_appearance(d, appearance)?;
    }
    let notifications = update.notifications.unwrap_or_default();
    if let Some(sessions) = notifications.sessions {
        d.settings
            .update(|doc| {
                if !doc.contains_key("notifications") {
                    doc["notifications"] = toml_edit::table();
                }
                doc["notifications"]["sessions"] = toml_edit::value(sessions);
            })
            .map_err(refused)?;
    }
    if let Some(sound) = notifications.sound {
        let sound = sound.trim().to_string();
        if sound.len() > 1024 || sound.contains('\n') {
            return Err(Error::BadRequest("not a sound or a file path".into()));
        }
        d.settings
            .update(|doc| {
                if !doc.contains_key("notifications") {
                    doc["notifications"] = toml_edit::table();
                }
                if sound.is_empty() || sound == "none" {
                    doc["notifications"]
                        .as_table_like_mut()
                        .map(|t| t.remove("sound"));
                } else {
                    doc["notifications"]["sound"] = toml_edit::value(sound.as_str());
                }
            })
            .map_err(refused)?;
    }
    if let Some(keyboard) = update.keyboard {
        set_keyboard(d, keyboard)?;
    }
    if let Some(search) = update.search {
        set_search(d, search)?;
    }
    if let Some(power) = update.power {
        set_power(d, power).await?;
    }
    if let Some(suggest) = update.prompt_suggestions
        && suggest != d.settings.get().prompt_suggestions
    {
        d.settings
            .update(|doc| doc["prompt_suggestions"] = toml_edit::value(suggest))
            .map_err(refused)?;
        // Idle Claude chats take the change at their next message.
        d.chats.renew_sessions(AgentKind::Claude).await;
    }
    if let Some(on) = update.codex_auto_update {
        d.settings
            .update(|doc| doc["codex_auto_update"] = toml_edit::value(on))
            .map_err(refused)?;
    }
    if let Some(on) = update.agent_browser
        && on != d.settings.get().agent_browser
    {
        d.settings
            .update(|doc| doc["agent_browser"] = toml_edit::value(on))
            .map_err(refused)?;
        // Idle chats take the change at their next message: their tools and MCP servers are
        // given when their session starts.
        d.chats.renew_sessions(AgentKind::Claude).await;
        d.chats.renew_sessions(AgentKind::Codex).await;
        d.chats.renew_sessions(AgentKind::Vibe).await;
    }
    if let Some(mode) = update.error_reports
        && mode != d.settings.get().error_reports
    {
        d.settings
            .update(|doc| doc["error_reports"] = toml_edit::value(mode.as_str()))
            .map_err(refused)?;
    }
    if let Some(on) = update.debug_mode {
        let until = on.then(|| {
            (chrono::Local::now() + crate::debug_mode::LENGTH)
                .to_rfc3339_opts(chrono::SecondsFormat::Secs, false)
        });
        d.settings
            .update(|doc| match &until {
                Some(until) => doc["debug_until"] = toml_edit::value(until.as_str()),
                None => {
                    doc.remove("debug_until");
                }
            })
            .map_err(refused)?;
        d.debug_mode.sync(d).await;
    }
    if let Some(review) = update.daily_review {
        crate::daily_review::set_settings(d, review).await?;
    }
    if let Some(transfer) = update.transfer {
        set_transfer(d, transfer)?;
    }
    if let Some(workers) = update.workers {
        set_workers(d, workers)?;
    }
    if let Some(start) = update.start_at_login {
        let login = Login::for_paths(&d.paths);
        if start {
            login.enable()
        } else {
            login.disable()
        }
        .map_err(refused)?;
    }
    get(d).await
}

/// `[search]`, by the settings window and by turning search by meaning on or off in one click.
pub(crate) fn set_search(d: &Arc<Daemon>, update: SearchUpdate) -> Result<()> {
    let previous = d.settings.get().search.embedding_model.clone();
    let model = update.embedding_model.map(|model| model.trim().to_string());
    if let Some(model) = model.as_deref().filter(|model| !model.is_empty()) {
        crate::ollama::check_name(model)?;
    }
    d.settings
        .update(|doc| {
            if !doc.contains_key("search") {
                doc["search"] = toml_edit::table();
            }
            if let Some(semantic) = update.semantic {
                doc["search"]["semantic"] = toml_edit::value(semantic);
            }
            match model.as_deref() {
                Some("") => {
                    doc["search"]
                        .as_table_like_mut()
                        .map(|t| t.remove("embedding_model"));
                }
                Some(model) => doc["search"]["embedding_model"] = toml_edit::value(model),
                None => {}
            }
        })
        .map_err(refused)?;
    if previous != d.settings.get().search.embedding_model {
        d.search.end_setup(d);
    }
    d.search.wake();
    Ok(())
}

/// `keep_awake` and its battery threshold. Choosing `lid_closed` installs the sudoers rule that
/// lets the daemon run `pmset -a disablesleep 1|0`, and leaving it removes the rule once sleep is
/// back on, each behind one administrator password prompt, which the daemon asks macOS to show
/// (`osascript`, in the user's session: the daemon owns every write, and the app waits on this
/// call meanwhile). A prompt cancelled or failed leaves the setting as it was, and says why.
async fn set_power(d: &Arc<Daemon>, update: PowerUpdate) -> Result<()> {
    let min_battery = update
        .min_battery_percent
        .map(|v| in_range("Battery threshold", v, 5, 95))
        .transpose()?;
    let current = d.settings.get().keep_awake;
    let mode = update.keep_awake.filter(|mode| *mode != current);
    if mode == Some(KeepAwake::LidClosed) && !d.power.lid_closed_available() {
        return Err(Error::BadRequest(
            "keeping the machine awake with the lid closed works on macOS only".into(),
        ));
    }
    let power = d.clone();
    let changed = tokio::task::spawn_blocking(move || -> Result<()> {
        match mode {
            Some(KeepAwake::LidClosed) if !power.power.sudoers_rule() => {
                power.power.install_rule().map_err(|error| {
                    Error::BadRequest(format!("Lid closed mode was not turned on: {error}"))
                })
            }
            Some(_) if current == KeepAwake::LidClosed => {
                // Sleep back on first, while the rule still allows it; kept on until the end.
                power.power.give_sleep_back().map_err(|error| {
                    Error::BadRequest(format!(
                        "Lid closed mode was kept: sleep could not be turned back on ({error})"
                    ))
                })?;
                if power.power.sudoers_rule() {
                    power.power.remove_rule().map_err(|error| {
                        Error::BadRequest(format!(
                            "Lid closed mode was kept, its sudoers rule could not be removed: {error}"
                        ))
                    })?;
                }
                Ok(())
            }
            _ => Ok(()),
        }
    })
    .await
    .map_err(|error| Error::Internal(anyhow::anyhow!("{error}")));
    let written = changed.and_then(|result| result).and_then(|()| {
        if mode.is_none() && min_battery.is_none() {
            return Ok(());
        }
        d.settings
            .update(|doc| {
                if let Some(mode) = mode {
                    doc["keep_awake"] = toml_edit::value(mode.as_str());
                }
                if let Some(min) = min_battery {
                    doc["keep_awake_min_battery"] = toml_edit::value(i64::from(min));
                }
            })
            .map_err(refused)
    });
    d.power.unblock_lid();
    written
}

/// What `settings.toml` starts as: every key the window does not show, commented out at its
/// default value.
const TEMPLATE: &str = r#"# Chauffeur's settings. The app's Settings (⌘,) change some of them here; a change made by hand
# applies within a second. Each key below is commented out at its default value.

# The main GitHub organization: its repos are named without their owner.
# github_org = ""
# Also list the repos of every other owner your GitHub account reaches (yours, your other
# organizations', the ones you collaborate on).
# github_sources = true
# The forge Chauffeur goes through: "github", or "gitlab" with your GitLab's host.
# forge = "github"
# gitlab_host = ""
# On GitLab, the main group (`team` or `team/sub`): its projects are named without their namespace.
# gitlab_group = ""
# default_repos = []
# clone_roots = []

# The agent and model of a chat started without one (`chauffeur new`). Unset: the first favorite
# of the app's model picker.
# default_agent = "claude"
# default_model = "claude-opus-5-5"

# First port handed out to workspaces, and ports per workspace.
# port_range_start = 41000
# port_block_size = 10

# Port of the daemon's WebSocket.
# daemon_port = 47833

# Seconds a repo's archive script may run.
# archive_script_timeout_secs = 300

# Days an archived workspace's snapshot is kept.
# snapshot_retention_days = 30

# Minutes without activity after which an agent's session is closed, to free its memory (the next
# message reopens it with the whole conversation), and the workspace's Nx daemons are stopped when
# nothing else runs there (the next nx command starts one). 0 keeps them.
# idle_session_minutes = 30

# The memory guard: when what Chauffeur launched (agents, their MCP servers, builds and browsers,
# run scripts, terminals) uses more than this percent of the machine's memory together, the idle
# agents' sessions close at once, and if that is not enough you are told who uses the most. A
# working agent, a run script or a terminal is never stopped. 0 turns it off.
# memory_guard_percent = 60

# Keep the machine awake while agents work: "never"; "while_working" (no idle sleep, the display
# may sleep, closing a laptop's lid still sleeps it); or "lid_closed" (macOS: no sleep at all,
# even with the lid closed, through a sudoers rule the settings window installs with your
# administrator password; given back on battery below keep_awake_min_battery percent).
# keep_awake = "while_working"
# keep_awake_min_battery = 20

# After each turn, Claude suggests your next message, offered in the empty composer (Tab takes it).
# prompt_suggestions = true

# Claude, Codex and Vibe chats browse with Chauffeur's browser: one Google Chrome, yours, without a
# window, shared by every chat, each chat in a browser context of its own (cookies, storage and
# tabs no other chat sees). Their sessions then do not start your own Playwright MCP servers; your
# Claude Code and Codex configuration stays as it is outside Chauffeur.
# agent_browser = false

# Install newer versions of the Codex CLI at startup and hourly.
# codex_auto_update = true

# Report the errors the app shows to Chauffeur's developers (Sentry): "always", "ask" (each error
# offers to send its report) or "never". A report carries the error, the versions and the daemon's
# log lines of the failed request, without your home folder nor anything like a token, and an
# anonymous id. Only packaged builds send any.
# error_reports = "ask"

# Debug mode, until this time (RFC 3339; the settings window sets it 24 hours ahead): the daemon
# and the agent sidecar log at debug level, and every 5 minutes logs/resources.log gets what the
# agents and what they launched use (memory, CPU). Never what is said to or by the agents. Unset
# or past: off.
# debug_until = "2026-12-03T10:00:00+01:00"

# A workspace whose worktree of a repo has no .claude/settings.local.json (it is gitignored) reads
# the one of the repo's clone: the permissions you granted and the hooks you set in your terminal
# apply in workspaces too, but for the allow rules naming the clone. false: never read.
# clone_local_claude_settings = true

# A chat of any agent starts with the Claude Code memory of each of its workspace's repos, read
# from the repo's clone (what was learned there); all read-only. false: no clone's memory is
# read.
# clone_claude_memory = true

# A note a Claude chat saves in its workspace's memory about one of the workspace's repos (a fact
# or a pointer, not a preference) is copied within minutes to that repo's Claude Code memory,
# saying Chauffeur wrote it and that it is not checked yet. Chauffeur never touches a note it did
# not write, nor writes again one you deleted. false: Chauffeur writes no clone's memory; reading
# stays as clone_claude_memory says.
# clone_claude_memory_writes = true

# Daily session review at 18:00 local time. Model unset: the usual default.
# [daily_review]
# enabled = true
# agent = "claude"
# model = "claude-opus-5-5"
# wake = false

# When Chauffeur restarts, or its agent process crashes, in the middle of an agent's turn, the agent
# resumes the turn on its own, told that its commands were killed; once only, so a turn that keeps
# crashing waits for your message. A turn that failed on a network or overloaded-API error is
# resumed the same way when you come back to the app. false: every such chat waits for your message.
# resume_interrupted_turns = true

# The app's fonts: a family as CSS names it ("JetBrains Mono", or several separated by commas)
# and a size in pixels; unset, the app's own. The interface's size is the app's zoom (⌘+ / ⌘−).
# [appearance]
# interface_font = "Inter"
# code_font = "JetBrains Mono"        # the Files editor, the Diff and the code in chats
# code_size = 12
# terminal_font = "JetBrains Mono"
# terminal_size = 12
# A colour theme your tools write (pywal JSON, kitty, Ghostty, foot or Alacritty; wallust from a
# template), read again
# when it changes; the terminal takes its colours, the code its 16 ANSI colours.
# terminal_theme = "~/.cache/wal/colors.json"
# The interface too (background, panels, text, accent; a light theme is ignored, the interface is
# dark only):
# theme_interface = true
# Each workspace's pull requests in the sidebar (checks, review, merged), read from GitHub every
# 30 seconds while the app is open:
# sidebar_pr_status = true

# The sound played when a chat finishes or needs you while the app is not in front: one of the
# app's own ("chime", "bell", "station"), or an audio file of yours (MP3, WAV, AIFF, M4A, OGG,
# FLAC, at most 5 MB). Unset: no sound.
# [notifications]
# sound = "station"
# A chat waiting on a declared session's login notifies too (off unless set).
# sessions = true

# The Files editor takes Vim's keys (normal, insert and visual modes, :w saves).
# [keyboard]
# vim_mode = false

# Other keys for the app's shortcuts (Settings › Appearance & keyboard lists them), written the macOS way:
# ⌘ is Ctrl elsewhere, ⌃ Ctrl+Alt there, ⌥ Alt, ⇧ Shift.
# [keyboard.bindings]
# "chat.new" = "⇧⌘T"

# Cloud workers need your own Google Cloud project before one can be created.
# [workers]
# project = ""
# zone = "europe-west9-a"

# A clone outside the clone folders, or another default branch, for one repo; and whether its
# clone's .claude/settings.local.json and Claude memory are read, and its memory written, over the
# settings above:
# [repos.my-app]
# path = "~/code/my-app"
# default_branch = "main"
# clone_local_claude_settings = false
# clone_claude_memory = false
# clone_claude_memory_writes = false
"#;

/// Writes `settings.toml` from the template when it does not exist.
pub fn write_template(d: &Daemon) -> Result<()> {
    let path = d.settings.path();
    if !path.exists() {
        std::fs::write(path, TEMPLATE)?;
    }
    Ok(())
}

/// Within reach of what the daemon can use: a number out of range is refused, not clamped.
fn in_range<T: PartialOrd + std::fmt::Display + Copy>(
    what: &str,
    value: T,
    min: T,
    max: T,
) -> Result<T> {
    if value < min || value > max {
        return Err(Error::BadRequest(format!(
            "{what}: {value} is not between {min} and {max}"
        )));
    }
    Ok(value)
}

/// The organization, the limits, the ports, the delays and the `[repos.*]` tables.
fn set_workspace_limits(d: &Daemon, update: &WorkspaceDefaultsUpdate) -> Result<()> {
    let mut numbers: Vec<(&str, i64)> = Vec::new();
    if let Some(v) = update.port_range_start {
        numbers.push((
            "port_range_start",
            in_range("First port", v, 1024, 64000)?.into(),
        ));
    }
    if let Some(v) = update.port_block_size {
        numbers.push((
            "port_block_size",
            in_range("Ports per workspace", v, 1, 100)?.into(),
        ));
    }
    if let Some(v) = update.archive_script_timeout_secs {
        let v = in_range("Archive script timeout", v, 10, 3600)?;
        numbers.push(("archive_script_timeout_secs", v as i64));
    }
    if let Some(v) = update.snapshot_retention_days {
        numbers.push((
            "snapshot_retention_days",
            in_range("Snapshot retention", v, 1, 365)?.into(),
        ));
    }
    if let Some(v) = update.idle_session_minutes {
        let v = in_range("Idle agents", v, 0, 1440)?;
        numbers.push(("idle_session_minutes", v as i64));
    }
    if let Some(v) = update.memory_guard_percent {
        let v = in_range("Memory guard", v, 0, 95)?;
        numbers.push(("memory_guard_percent", v as i64));
    }
    let org = update.github_org.as_ref().map(|o| o.trim().to_string());
    if let Some(org) = &org
        && !org.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')
    {
        return Err(Error::BadRequest(format!(
            "\"{org}\" is not a GitHub organization name"
        )));
    }
    let repos = update
        .repos
        .as_ref()
        .map(|repos| check_repos(repos))
        .transpose()?;
    let sources = update.github_sources;
    let gitlab_host = update
        .gitlab_host
        .as_deref()
        .map(crate::gitlab::check_host)
        .transpose()?;
    if update.forge == Some(Forge::Gitlab)
        && gitlab_host
            .as_deref()
            .unwrap_or(&d.settings.get().gitlab_host)
            .is_empty()
    {
        return Err(Error::BadRequest(
            "GitLab needs its host: gitlab.example.com".into(),
        ));
    }
    let forge = update.forge;
    let gitlab_group = update
        .gitlab_group
        .as_deref()
        .map(|group| {
            let group = group.trim().trim_matches('/');
            if group.is_empty() || crate::repos::is_gitlab_namespace(group) {
                Ok(group.to_string())
            } else {
                Err(Error::BadRequest(format!(
                    "\"{group}\" is not a GitLab group path"
                )))
            }
        })
        .transpose()?;
    if numbers.is_empty()
        && org.is_none()
        && repos.is_none()
        && sources.is_none()
        && forge.is_none()
        && gitlab_host.is_none()
        && gitlab_group.is_none()
    {
        return Ok(());
    }
    d.settings
        .update(|doc| {
            for (key, value) in &numbers {
                doc[key] = toml_edit::value(*value);
            }
            if let Some(org) = &org {
                // Empty: only the repos named in [repos.*] can be picked.
                doc["github_org"] = toml_edit::value(org.as_str());
            }
            if let Some(sources) = sources {
                doc["github_sources"] = toml_edit::value(sources);
            }
            if let Some(forge) = forge {
                doc["forge"] = toml_edit::value(match forge {
                    Forge::Github => "github",
                    Forge::Gitlab => "gitlab",
                });
            }
            if let Some(host) = &gitlab_host {
                doc["gitlab_host"] = toml_edit::value(host.as_str());
            }
            if let Some(group) = &gitlab_group {
                doc["gitlab_group"] = toml_edit::value(group.as_str());
            }
            if let Some(repos) = &repos {
                set_repo_tables(doc, repos);
            }
        })
        .map_err(refused)
}

/// Writes the settings window's repos table into `[repos.<name>]`: a row sets only the `path`
/// and `default_branch` the table shows, so that what it does not show (`scripts`, `env`, any
/// other key, comments) stays; a row removed takes its whole table with it.
fn set_repo_tables(doc: &mut toml_edit::DocumentMut, repos: &[RepoSetting]) {
    let item = doc.entry("repos").or_insert(toml_edit::Item::None);
    if item.as_table_like().is_none() {
        let mut tables = toml_edit::Table::new();
        tables.set_implicit(true);
        *item = toml_edit::Item::Table(tables);
    }
    let tables = item
        .as_table_like_mut()
        .expect("`repos` is a table, or was made one just above");
    let removed: Vec<String> = tables
        .iter()
        .map(|(name, _)| name.to_string())
        .filter(|name| !repos.iter().any(|repo| &repo.name == name))
        .collect();
    for name in removed {
        tables.remove(&name);
    }
    for repo in repos {
        let table = tables
            .entry(&repo.name)
            .or_insert(toml_edit::Item::Table(toml_edit::Table::new()));
        let Some(table) = table.as_table_like_mut() else {
            continue;
        };
        set_or_remove(table, "path", repo.path.as_deref());
        set_or_remove(table, "default_branch", repo.default_branch.as_deref());
    }
}

/// Sets `key` to `value`, or removes it; an unchanged value is left as written, and a changed one
/// keeps its comments.
fn set_or_remove(table: &mut dyn toml_edit::TableLike, key: &str, value: Option<&str>) {
    let Some(value) = value else {
        table.remove(key);
        return;
    };
    match table.get_mut(key) {
        Some(item) if item.as_str() == Some(value) => {}
        Some(item) => {
            let decor = item.as_value().map(|old| old.decor().clone());
            *item = toml_edit::value(value);
            if let (Some(decor), Some(new)) = (decor, item.as_value_mut()) {
                *new.decor_mut() = decor;
            }
        }
        None => {
            table.insert(key, toml_edit::value(value));
        }
    }
}

/// A repo's name, clone path and default branch, trimmed; blanks dropped, a name only once.
fn check_repos(repos: &[RepoSetting]) -> Result<Vec<RepoSetting>> {
    let mut out: Vec<RepoSetting> = Vec::new();
    for repo in repos {
        let name = repo.name.trim().to_string();
        let path = repo
            .path
            .as_deref()
            .map(str::trim)
            .filter(|p| !p.is_empty());
        let branch = repo
            .default_branch
            .as_deref()
            .map(str::trim)
            .filter(|b| !b.is_empty());
        if name.is_empty() {
            continue;
        }
        let is_name = |part: &str| {
            let plain = |c: char| c.is_ascii_alphanumeric() || "-_.".contains(c);
            !part.is_empty() && !part.starts_with('.') && part.chars().all(plain)
        };
        // Another owner's is named with it: `owner/name`.
        if !name.split('/').all(is_name) {
            return Err(Error::BadRequest(format!("\"{name}\" is not a repo name")));
        }
        if out.iter().any(|r| r.name == name) {
            return Err(Error::BadRequest(format!("{name} is listed twice")));
        }
        if path.is_some_and(|p| p.len() > 1024 || p.contains('\n')) {
            return Err(Error::BadRequest(format!("{name}: not a folder path")));
        }
        if let Some(branch) = branch
            && (check_prefix(branch).is_err() || branch.contains(' '))
        {
            return Err(Error::BadRequest(format!(
                "{name}: \"{branch}\" is not a branch name"
            )));
        }
        out.push(RepoSetting {
            name,
            path: path.map(str::to_string),
            default_branch: branch.map(str::to_string),
        });
    }
    Ok(out)
}

/// The agent and model of chats started without one, and the daemon's port.
fn set_agent_and_port(d: &Daemon, update: &SettingsUpdate) -> Result<()> {
    let agent = update.default_agent.as_ref().map(|a| a.trim().to_string());
    if let Some(agent) = agent.as_deref()
        && !agent.is_empty()
        && AgentKind::parse(agent).is_none()
    {
        return Err(Error::BadRequest(format!(
            "\"{agent}\" is not an agent: claude, codex or vibe"
        )));
    }
    let model = update.default_model.as_ref().map(|m| m.trim().to_string());
    if let Some(model) = model.as_deref()
        && (model.len() > 200 || model.contains(['\n', '"']))
    {
        return Err(Error::BadRequest("not a model name".into()));
    }
    let port = update
        .daemon_port
        .map(|p| in_range("Daemon port", p, 1024, 65535))
        .transpose()?;
    let effort = update.default_effort.as_ref().map(|e| e.trim().to_string());
    let chat = update
        .chat_default
        .as_ref()
        .filter(|entry| !entry.model.is_empty())
        .map(toml_edit::ser::to_document)
        .transpose()
        .map_err(anyhow::Error::from)?;
    if agent.is_none()
        && model.is_none()
        && port.is_none()
        && effort.is_none()
        && update.default_fast.is_none()
        && update.chat_default.is_none()
    {
        return Ok(());
    }
    d.settings
        .update(|doc| {
            if let Some(chat) = chat {
                doc["chat_default"] = chat.into_table().into();
            } else if update.chat_default.is_some() {
                doc.remove("chat_default");
            }
            // Older clients can change the CLI model without sending its new options.
            if agent.is_some() || model.is_some() {
                doc.remove("default_effort");
                doc.remove("default_fast");
            }
            if let Some(fast) = update.default_fast {
                doc["default_fast"] = toml_edit::value(fast);
            }
            for (key, value) in [
                ("default_agent", &agent),
                ("default_model", &model),
                ("default_effort", &effort),
            ] {
                match value.as_deref() {
                    Some("") => {
                        doc.remove(key);
                    }
                    Some(value) => doc[key] = toml_edit::value(value),
                    None => {}
                }
            }
            if let Some(port) = port {
                doc["daemon_port"] = toml_edit::value(i64::from(port));
            }
        })
        .map_err(refused)
}

/// Writes the fonts to `[appearance]`; an empty font or a 0 size removes its key.
fn set_appearance(d: &Daemon, update: AppearanceUpdate) -> Result<()> {
    let mut fonts = [
        ("interface_font", update.interface_font),
        ("code_font", update.code_font),
        ("terminal_font", update.terminal_font),
    ]
    .into_iter()
    .filter_map(|(key, value)| value.map(|v| font_family(&v).map(|v| (key, v))))
    .collect::<Result<Vec<_>>>()?;
    // A path, kept as the user wrote it (`~/` allowed); whether it reads is shown, not enforced:
    // their tools may write it later.
    if let Some(theme) = update.terminal_theme {
        let theme = theme.trim().to_string();
        if theme.len() > 1024 || theme.contains('\n') {
            return Err(Error::BadRequest("not a file path".into()));
        }
        fonts.push(("terminal_theme", theme));
    }
    let sizes = [
        ("code_size", update.code_size),
        ("terminal_size", update.terminal_size),
    ]
    .into_iter()
    .filter_map(|(key, value)| value.map(|v| font_size(v).map(|v| (key, v))))
    .collect::<Result<Vec<_>>>()?;
    if fonts.is_empty()
        && sizes.is_empty()
        && update.theme_interface.is_none()
        && update.sidebar_pr_status.is_none()
    {
        return Ok(());
    }
    d.settings
        .update(|doc| {
            if !doc.contains_key("appearance") {
                doc["appearance"] = toml_edit::table();
            }
            let table = &mut doc["appearance"];
            for (key, font) in &fonts {
                if font.is_empty() {
                    table.as_table_like_mut().map(|t| t.remove(key));
                } else {
                    table[key] = toml_edit::value(font.as_str());
                }
            }
            for (key, size) in &sizes {
                if *size == 0 {
                    table.as_table_like_mut().map(|t| t.remove(key));
                } else {
                    table[key] = toml_edit::value(i64::from(*size));
                }
            }
            match update.theme_interface {
                Some(true) => table["theme_interface"] = toml_edit::value(true),
                Some(false) => {
                    table
                        .as_table_like_mut()
                        .map(|t| t.remove("theme_interface"));
                }
                None => {}
            }
            match update.sidebar_pr_status {
                Some(true) => table["sidebar_pr_status"] = toml_edit::value(true),
                Some(false) => {
                    table
                        .as_table_like_mut()
                        .map(|t| t.remove("sidebar_pr_status"));
                }
                None => {}
            }
        })
        .map_err(refused)
}

/// A font family as CSS names it, one or several separated by commas: letters, digits, spaces,
/// quotes, dashes and dots only, so that it cannot carry other CSS.
fn font_family(value: &str) -> Result<String> {
    let value = value.trim();
    let fine = value.len() <= 200
        && value
            .chars()
            .all(|c| c.is_alphanumeric() || " ,-_.'\"".contains(c));
    if !fine {
        return Err(Error::BadRequest(format!(
            "{value:?} is not a font name: letters, digits, spaces, commas and quotes only"
        )));
    }
    Ok(value.to_string())
}

/// A font size in pixels, 0 for the app's own.
fn font_size(size: u16) -> Result<u16> {
    if size == 0 || (8..=32).contains(&size) {
        Ok(size)
    } else {
        Err(Error::BadRequest(format!(
            "a font size of {size} px: from 8 to 32"
        )))
    }
}

/// Vim mode, and the shortcuts' keys: the whole `[keyboard.bindings]` table at once, refused when
/// one of them is not a binding.
fn set_keyboard(d: &Daemon, keyboard: KeyboardUpdate) -> Result<()> {
    for (id, keys) in keyboard.bindings.iter().flatten() {
        if let Some(error) = crate::settings::binding_error(keys) {
            return Err(Error::BadRequest(format!("{}: {error}", id.name())));
        }
    }
    d.settings
        .update(|doc| {
            if !doc.contains_key("keyboard") {
                doc["keyboard"] = toml_edit::table();
            }
            if let Some(vim) = keyboard.vim_mode {
                doc["keyboard"]["vim_mode"] = toml_edit::value(vim);
            }
            match keyboard.bindings {
                Some(bindings) if bindings.is_empty() => {
                    if let Some(table) = doc["keyboard"].as_table_like_mut() {
                        table.remove("bindings");
                    }
                }
                Some(bindings) => {
                    let mut table = toml_edit::Table::new();
                    for (id, keys) in bindings {
                        table[&id.name()] = toml_edit::value(keys);
                    }
                    doc["keyboard"]["bindings"] = toml_edit::Item::Table(table);
                }
                None => {}
            }
        })
        .map_err(refused)
}

fn refused(error: anyhow::Error) -> Error {
    Error::BadRequest(format!("{error:#}"))
}

/// Trimmed, without blanks or repeats, in order.
fn cleaned(values: Vec<String>) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for value in values {
        let value = value.trim().to_string();
        if !value.is_empty() && !out.contains(&value) {
            out.push(value);
        }
    }
    out
}

fn strings(values: &[String]) -> toml_edit::Item {
    toml_edit::value(toml_edit::Array::from_iter(
        values.iter().map(String::as_str),
    ))
}

/// What git accepts at the head of a branch name, kept simple: `jc`, `team/jc`.
fn check_prefix(prefix: &str) -> Result<()> {
    let fine = prefix.is_empty()
        || (prefix
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || "-_./".contains(c))
            && !prefix.starts_with(['/', '.', '-'])
            && !prefix.ends_with(['/', '.'])
            && !prefix.contains("//")
            && !prefix.contains(".."));
    if fine {
        Ok(())
    } else {
        Err(Error::BadRequest(format!(
            "\"{prefix}\" cannot start a branch name: use letters, digits, - _ . and /"
        )))
    }
}

/// `[transfer]` replaced whole: each machine named once, every socket absolute or under `~/`.
fn set_transfer(d: &Daemon, transfer: chauffeur_protocol::client::TransferSettings) -> Result<()> {
    let socket_ok = |s: &str| s.starts_with('/') || s.starts_with("~/");
    let workers = crate::workers::list(d)?.workers;
    let mut names = std::collections::BTreeSet::new();
    for machine in &transfer.machines {
        let name = machine.name.trim();
        if name.is_empty() || !names.insert(name.to_lowercase()) {
            return Err(Error::BadRequest(format!(
                "Name each machine once: \"{name}\" is empty or used twice"
            )));
        }
        if workers.iter().any(|w| w.name.eq_ignore_ascii_case(name)) {
            return Err(Error::BadRequest(format!(
                "{name} is a GCP worker already; name the machine otherwise"
            )));
        }
        if !socket_ok(machine.socket.trim()) {
            return Err(Error::BadRequest(format!(
                "The socket of {name} must be an absolute path or start with ~/"
            )));
        }
    }
    let controller = transfer.controller.trim();
    if !controller.is_empty() && !socket_ok(controller) {
        return Err(Error::BadRequest(
            "The controller's socket must be an absolute path or start with ~/".into(),
        ));
    }
    d.settings
        .update(|doc| {
            let mut table = toml_edit::Table::new();
            if !controller.is_empty() {
                table["controller"] = toml_edit::value(controller);
            }
            let mut machines = toml_edit::ArrayOfTables::new();
            for machine in &transfer.machines {
                let mut row = toml_edit::Table::new();
                row["name"] = toml_edit::value(machine.name.trim());
                row["socket"] = toml_edit::value(machine.socket.trim());
                machines.push(row);
            }
            if !machines.is_empty() {
                table.insert("machines", toml_edit::Item::ArrayOfTables(machines));
            }
            doc["transfer"] = toml_edit::Item::Table(table);
        })
        .map_err(refused)
}

fn set_workers(d: &Daemon, workers: chauffeur_protocol::client::WorkerConfiguration) -> Result<()> {
    let project = workers.project.trim();
    let zone = workers.zone.trim();
    for (name, value) in [("Project", project), ("Zone", zone)] {
        if value.len() > 200
            || value.starts_with('-')
            || value.chars().any(|c| c.is_whitespace() || c.is_control())
        {
            return Err(Error::BadRequest(format!(
                "{name} contains an invalid identifier; enter its Google Cloud ID"
            )));
        }
    }
    if zone.is_empty() {
        return Err(Error::BadRequest(
            "Choose a Google Cloud zone before saving".into(),
        ));
    }
    d.settings
        .update(|doc| {
            doc["workers"]["project"] = toml_edit::value(project);
            doc["workers"]["zone"] = toml_edit::value(zone);
        })
        .map_err(refused)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn what_jev_left_goes_once_and_its_key_first() {
        let dir = tempfile::tempdir().unwrap();
        let folder = |name: &str| dir.path().join(name);
        let paths = crate::paths::Paths::new(folder("home"), folder("workspaces"), folder("repos"));
        let secrets = Secrets::for_paths(&paths);
        let store = Store::open_in_memory().unwrap();
        // Never turned on: nothing to look for.
        forget_jev(&store, &secrets).unwrap();

        store.kv_set(JEV, "{}").unwrap();
        // A folder in the key's place stands for a store that cannot let go of it.
        let key = folder("home").join("secrets").join(JEV_KEY.file);
        std::fs::create_dir_all(&key).unwrap();
        forget_jev(&store, &secrets).unwrap_err();
        assert!(
            store.kv_get(JEV).unwrap().is_some(),
            "tried again at the next start"
        );

        std::fs::remove_dir(&key).unwrap();
        secrets.store(&JEV_KEY, "ts_key").unwrap();
        forget_jev(&store, &secrets).unwrap();
        assert_eq!(secrets.read(&JEV_KEY), None);
        assert_eq!(store.kv_get(JEV).unwrap(), None);
    }

    #[test]
    fn saving_the_repos_table_changes_only_the_path_and_branch_of_each_repo() {
        let mut doc: toml_edit::DocumentMut = r#"github_org = ""

[repos.web]
# The work clone.
path = "~/code/web" # synced
default_branch = "main"
other = 1

[repos.web.scripts]
setup = "pnpm install"

[repos.web.env]
API_TOKEN = "s3cret-fixture-value"

[repos.api]
# Kept as written.
path = '~/code/api'

[repos.gone]
path = "~/code/gone"

[repos.gone.env]
KEEP = "1"
"#
        .parse()
        .unwrap();
        let row = |name: &str, path: Option<&str>, branch: Option<&str>| RepoSetting {
            name: name.into(),
            path: path.map(Into::into),
            default_branch: branch.map(Into::into),
        };

        set_repo_tables(
            &mut doc,
            &[
                row("web", Some("~/src/web"), None),
                row("api", Some("~/code/api"), None),
                row("new", Some("~/code/new"), Some("develop")),
            ],
        );

        assert_eq!(
            doc.to_string(),
            r#"github_org = ""

[repos.web]
# The work clone.
path = "~/src/web" # synced
other = 1

[repos.web.scripts]
setup = "pnpm install"

[repos.web.env]
API_TOKEN = "s3cret-fixture-value"

[repos.api]
# Kept as written.
path = '~/code/api'

[repos.new]
path = "~/code/new"
default_branch = "develop"
"#
        );

        set_repo_tables(&mut doc, &[]);
        assert_eq!(doc.to_string(), "github_org = \"\"\n");

        // A hand-written `repos` that is not a table is replaced, as before.
        let mut doc: toml_edit::DocumentMut = "repos = []\n".parse().unwrap();
        set_repo_tables(&mut doc, &[row("web", Some("~/code/web"), None)]);
        assert_eq!(doc.to_string(), "[repos.web]\npath = \"~/code/web\"\n");
    }

    #[test]
    fn a_repo_is_named_alone_or_with_its_owner() {
        let named = |name: &str| {
            check_repos(&[RepoSetting {
                name: name.into(),
                path: None,
                default_branch: None,
            }])
        };
        for name in ["web", "next.js", "friend/tool", "team/shop/api"] {
            assert!(named(name).is_ok(), "{name}");
        }
        for name in ["../web", "friend//tool", "/web", "friend/", "my web"] {
            assert!(named(name).is_err(), "{name}");
        }
    }

    #[test]
    fn branch_prefixes_git_takes() {
        for prefix in ["", "jc", "alice.martin", "team/jc", "jc_2"] {
            assert!(check_prefix(prefix).is_ok(), "{prefix}");
        }
        for prefix in ["j c", "/jc", "jc/", "a..b", "a//b", "-jc", "jc."] {
            assert!(check_prefix(prefix).is_err(), "{prefix}");
        }
    }

    #[test]
    fn the_template_parses_to_the_defaults_and_its_keys_uncomment_where_they_belong() {
        let settings: crate::settings::UserSettings = toml::from_str(TEMPLATE).unwrap();
        assert!(settings.github_org.is_empty());
        assert!(settings.default_repos.is_empty());
        assert!(settings.clone_roots.is_empty());
        assert!(settings.workers.project.is_empty());
        assert!(settings.prompt_suggestions);
        assert!(settings.clone_claude_memory);
        // Uncommented where the template has it, the key is a top-level one, not a table's.
        let off: crate::settings::UserSettings = toml::from_str(&TEMPLATE.replace(
            "# clone_claude_memory = true",
            "clone_claude_memory = false",
        ))
        .unwrap();
        assert!(!off.clone_claude_memory);
        assert!(settings.clone_claude_memory_writes);
        let off: crate::settings::UserSettings = toml::from_str(&TEMPLATE.replace(
            "# clone_claude_memory_writes = true",
            "clone_claude_memory_writes = false",
        ))
        .unwrap();
        assert!(!off.clone_claude_memory_writes);
        assert!(off.clone_claude_memory);
    }

    #[test]
    fn lists_are_trimmed_without_blanks_or_repeats() {
        assert_eq!(
            cleaned(vec![" a ".into(), "".into(), "b".into(), "a".into()]),
            ["a", "b"]
        );
    }
}
