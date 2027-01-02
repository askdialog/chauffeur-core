// The settings, in one list: the window's pages, its search and its Modified filter are drawn from it
// (docs/adr/settings-in-nine-pages.md). What a setting was at first is not written here: the daemon
// says it (`AppSettings.defaults`), or this device's own preferences for its notifications. A
// setting's control is its page's (`components/settings/`): one without a control does not type.

import type { AppSettings, ErrorReports, KeepAwake, SettingsUpdate } from "@chauffeur/protocol";
import { BANNER_EVENTS, DESKTOP_DEFAULTS, type DesktopPrefs, levelOf } from "./desktopNotifications";
import { DEFAULT_CODE_SIZE, DEFAULT_TERMINAL_SIZE } from "./fonts";
import { forgeName } from "./forge";
import { isMac, kbd } from "./keys";
import { BUILT_IN_SOUNDS } from "./sounds";

const MACHINE = isMac ? "Mac" : "computer";

export const PAGES = [
  { id: "essentials", name: "Essentials" },
  { id: "agents", name: "Agents & models" },
  { id: "code", name: "Code" },
  { id: "connections", name: "Connections" },
  { id: "instructions", name: "Instructions" },
  { id: "notifications", name: "Notifications" },
  { id: "appearance", name: "Appearance & keyboard" },
  { id: "machine", name: `This ${MACHINE}` },
  { id: "about", name: "About" },
] as const;
export type PageId = (typeof PAGES)[number]["id"];

/** What the window shows: the settings as they are, and what decides which ones there are. */
export interface Now {
  settings: AppSettings;
  desktop: DesktopPrefs;
  /** The user is a member of the distribution (docs/adr/members-only-features.md). */
  member: boolean;
  /** The daemon offers tools to connect for every agent. */
  tools?: boolean;
}

/** What gives a setting a value: a change for the daemon, from the settings it holds, or for this device's own preferences. */
export type Change = { settings: (held: AppSettings) => SettingsUpdate } | { desktop: Partial<DesktopPrefs> };

/** The value a setting had at first. Those the user makes their own (an account, a key, their folders) have none. */
interface First {
  changed: (now: Now) => boolean;
  /** In words: "60% of this Mac". */
  said: (now: Now) => string;
  back: (now: Now) => Change;
}

interface Entry {
  page: PageId;
  /** Folded at the foot of its page: what few people change. */
  advanced?: true;
  /** Several lines under a title of their own, below its page's. */
  list?: true;
  title: string;
  /** What it is for, in one short sentence. */
  hint: string;
  /** What else it is searched by: everyday words, its former names, its technical ones. */
  words: string;
  first?: First;
  /** Whether there is such a setting here; always when absent. */
  here?: (now: Now) => boolean;
}

/** `write` and `said` are also given the settings as they are then. */
const daemon = <T>(
  read: (settings: AppSettings) => T,
  write: (value: T, held: AppSettings) => SettingsUpdate,
  said: (value: T, now: AppSettings) => string,
): First => {
  const first = ({ settings }: Now) => read(settings.defaults ?? settings);
  return {
    changed: (now) => JSON.stringify(read(now.settings)) !== JSON.stringify(first(now)),
    said: (now) => said(first(now), now.settings),
    back: (now) => ({ settings: (held) => write(first(now), held) }),
  };
};

const thisDevice = (keys: (keyof DesktopPrefs)[], said: (prefs: DesktopPrefs) => string): First => ({
  changed: ({ desktop }) => keys.some((key) => desktop[key] !== DESKTOP_DEFAULTS[key]),
  said: () => said(DESKTOP_DEFAULTS),
  back: () => ({ desktop: Object.fromEntries(keys.map((key) => [key, DESKTOP_DEFAULTS[key]])) }),
});

const onOff = (on: boolean) => (on ? "On" : "Off");

export function duration(seconds: number): string {
  if (seconds > 0 && seconds % 3600 === 0) return `${seconds / 3600} h`;
  return seconds % 60 === 0 ? `${seconds / 60} min` : `${seconds} s`;
}
export const idleText = (minutes: number) => (minutes === 0 ? "Never" : `After ${duration(minutes * 60)}`);
export const memoryText = (percent: number) => (percent === 0 ? "No limit" : `${percent}% of this ${MACHINE}`);
export const listText = (values: string[]) => values.join(", ") || "None";
export const soundText = (sound: string) => (sound ? (BUILT_IN_SOUNDS[sound]?.label ?? "Your file") : "None");

export const SLEEP_TEXT: Record<KeepAwake, { name: string; detail: string }> = {
  while_working: { name: "Awake while an agent works", detail: isMac ? "Closing the lid still sleeps it" : "The display may sleep" },
  lid_closed: { name: "Awake even with the lid closed", detail: "Asks for your password. In a bag, it can get hot" },
  never: { name: "Sleeps as usual", detail: "Agents pause until it wakes" },
};
export const REPORTS_TEXT: Record<ErrorReports, string> = { always: "Always send", ask: "Ask each time", never: "Never send" };
export const LEVEL_TEXT: Record<ReturnType<typeof levelOf>, { name: string; hint: string }> = {
  calm: { name: "Calm", hint: "Only when an agent waits for you." },
  balanced: { name: "Balanced", hint: "When an agent waits or fails, or someone writes to you." },
  everything: { name: "Everything", hint: "Every event, each finished turn included." },
  custom: { name: "Custom", hint: "The events you chose under Advanced." },
  off: { name: "Off", hint: "Nothing: notifications are off." },
};

export type Badge = "number" | "dot" | "none";
export const BADGE_TEXT: Record<Badge, string> = { number: "The number", dot: "A dot", none: "Nothing" };
export const badgeOf = (prefs: DesktopPrefs): Badge => (!prefs.badge ? "none" : prefs.count ? "number" : "dot");

const LIST = {
  "chat-default": {
    page: "agents",
    title: "Default model",
    hint: "For new chats and workspaces.",
    words: "agent ai claude codex vibe opus sonnet gpt reasoning effort thinking fast speed",
  },
  "llm-favorites": {
    page: "agents",
    title: "Favorites",
    hint: "Your shortcuts, with their effort and speed.",
    words: "favourites loadout models reasoning thinking fast",
  },
  "child-model-switch": {
    page: "agents",
    title: "Sub-workspaces",
    hint: "The model for delegated tasks, and its fallbacks.",
    words: "child parent orchestrator rules exceptions quota reasoning effort thinking fast speed default agent",
    // Turned off, what was chosen is kept.
    first: daemon((s) => s.child_models?.enabled ?? false, (enabled, held) => ({ child_models: { rules: [], ...held.child_models, enabled } }), () => "Same as new chats"),
  },
  "local-models": {
    page: "agents",
    title: `Models on this ${MACHINE}`,
    hint: "They work offline, but slower.",
    words: "local ollama private plane download",
  },
  "prompt-suggestions": {
    page: "agents",
    title: "Suggest my next message",
    hint: "Claude offers what comes next, Tab takes it.",
    words: "prompt suggestions autocomplete guess",
    first: daemon((s) => s.prompt_suggestions, (prompt_suggestions) => ({ prompt_suggestions }), onOff),
  },
  "agent-browser": {
    page: "agents",
    title: "Browser for agents",
    hint: "A Chrome without a window, separate for each chat.",
    words: "chauffeur playwright web internet site headless",
    first: daemon((s) => s.agent_browser, (agent_browser) => ({ agent_browser }), onOff),
  },
  "daily-review": {
    page: "agents",
    title: "Daily review",
    hint: "Set on its own page, in Automations.",
    words: "weekly synthesis sunday evening schedule 18:00 wake sessions agent model",
  },
  "idle-minutes": {
    page: "agents",
    advanced: true,
    title: "Close idle agents",
    hint: "Frees memory; the chat resumes at your next message.",
    words: "ram timeout inactive minutes stop",
    first: daemon((s) => s.workspaces.idle_session_minutes, (idle_session_minutes) => ({ workspaces: { idle_session_minutes } }), idleText),
  },
  "memory-guard-percent": {
    page: "agents",
    advanced: true,
    title: "Memory limit",
    hint: "Past it, Chauffeur closes idle agents.",
    words: "ram guard slow heavy warning percent",
    first: daemon((s) => s.workspaces.memory_guard_percent, (memory_guard_percent) => ({ workspaces: { memory_guard_percent } }), memoryText),
  },
  "codex-auto-update": {
    page: "agents",
    advanced: true,
    title: "Codex updates",
    hint: "Installed on their own.",
    words: "cli version automatically upgrade npm",
    first: daemon((s) => s.codex_auto_update, (codex_auto_update) => ({ codex_auto_update }), onOff),
  },
  "cli-model-switch": {
    page: "agents",
    advanced: true,
    title: "Model for chauffeur new",
    hint: "For workspaces made from a terminal.",
    words: "cli command line default agent effort fast",
    first: daemon(
      ({ default_agent, default_model, default_effort, default_fast }) => ({ default_agent, default_model, default_effort, default_fast }),
      (own) => ({ ...own, default_agent: own.default_agent ?? "", default_model: own.default_model ?? "" }),
      (own) => own.default_model ?? own.default_agent ?? "Same as new chats",
    ),
  },

  "forge-gitlab": {
    page: "code",
    title: "GitHub or GitLab",
    hint: "Where your repos live.",
    words: "forge account connect login sign in git host self-hosted pull merge requests pr mr",
  },
  "default-repos": {
    page: "code",
    title: "Default repos",
    hint: "Added to every new workspace.",
    words: "repositories projects start",
    first: daemon((s) => s.workspaces.default_repos, (default_repos) => ({ workspaces: { default_repos } }), listText),
  },
  "clone-roots": {
    page: "code",
    advanced: true,
    title: "Where your code is",
    hint: "Folders that already hold your repos.",
    words: "clones directory path repositories local disk",
  },
  "github-org": {
    page: "code",
    advanced: true,
    title: "Main organization",
    hint: "Its repos show without their owner's name.",
    words: "github company team repositories",
    here: ({ settings }) => settings.workspaces.forge !== "gitlab",
  },
  "gitlab-group": {
    page: "code",
    advanced: true,
    title: "Main group",
    hint: "Its projects show without their group's path.",
    words: "gitlab namespace subgroup organization team repositories",
    here: ({ settings }) => settings.workspaces.forge === "gitlab",
  },
  "github-sources": {
    page: "code",
    advanced: true,
    title: "Repos from all my accounts",
    hint: "Yours, and those you collaborate on.",
    words: "repositories sources github gitlab projects personal",
    first: daemon((s) => s.workspaces.github_sources, (github_sources) => ({ workspaces: { github_sources } }), onOff),
  },
  "repo-order": {
    page: "code",
    advanced: true,
    title: "Repo order",
    hint: "In the list, when you create a workspace.",
    words: "repositories sort arrange display",
    first: daemon((s) => s.workspaces.repo_order, (repo_order) => ({ workspaces: { repo_order } }), () => "Automatic"),
  },
  "repo-table": {
    page: "code",
    advanced: true,
    title: "Repos kept elsewhere",
    hint: "Their folder, and the branch they start from.",
    words: "repositories default branch path clone main master",
  },
  "branch-prefix": {
    page: "code",
    advanced: true,
    title: "Start of branch names",
    hint: "Then the name of the workspace.",
    words: "git branch prefix",
    first: daemon(
      (s) => s.workspaces.branch_prefix,
      (branch_prefix) => ({ workspaces: { branch_prefix } }),
      (prefix, { workspaces: { forge } }) => prefix || `Your ${forgeName(forge)} login`,
    ),
  },
  "port-range-start": {
    page: "code",
    advanced: true,
    title: "Reserved ports",
    hint: "A block per workspace, for your servers.",
    words: "network localhost block size",
    first: daemon(
      ({ workspaces: w }) => ({ port_range_start: w.port_range_start, port_block_size: w.port_block_size }),
      (workspaces) => ({ workspaces }),
      (ports) => `${ports.port_range_start}, by ${ports.port_block_size}`,
    ),
  },
  "archive-timeout": {
    page: "code",
    advanced: true,
    title: "Time to archive a workspace",
    hint: "Past it, the archive script is stopped.",
    words: "archiving timeout seconds clean up",
    first: daemon((s) => s.workspaces.archive_script_timeout_secs, (archive_script_timeout_secs) => ({ workspaces: { archive_script_timeout_secs } }), duration),
  },
  "snapshot-days": {
    page: "code",
    advanced: true,
    title: "Copy kept after archiving",
    hint: "To get back work that was never saved.",
    words: "snapshot retention restore archive days backup recover",
    first: daemon((s) => s.workspaces.snapshot_retention_days, (snapshot_retention_days) => ({ workspaces: { snapshot_retention_days } }), (days) => `${days} days`),
  },

  "account-settings": {
    page: "connections",
    title: "Google account",
    hint: "Who you are to Chauffeur.",
    words: "login email sign in out profile share designs workspaces phone",
  },
  "linear-key": {
    page: "connections",
    title: "Linear tickets",
    hint: "Pick a ticket when you create a workspace.",
    words: "api key token issues integration use",
    first: daemon((s) => s.linear.enabled, (enabled) => ({ linear: { enabled } }), onOff),
  },
  "slack-settings": {
    page: "connections",
    title: "Slack",
    hint: "Start a workspace from a message.",
    words: "thread sign in",
    here: ({ member }) => member,
  },
  "mobile-settings": {
    page: "connections",
    title: "Phone",
    hint: `Follow and answer away from your ${MACHINE}.`,
    words: "mobile iphone android qr code pair relay remote",
  },
  "worker-settings": {
    page: "connections",
    title: "Cloud machine",
    hint: `Carry on a workspace with your ${MACHINE} off.`,
    words: "workers gcp google vm remote server transfers",
  },
  "agent-tools": {
    page: "connections",
    list: true,
    title: "Tools for your agents",
    hint: "Connect once for Claude, Codex and Mistral; nothing changes in your terminal.",
    words: "mcp connector server integration oauth sign in linear sentry vibe",
    here: ({ tools }) => !!tools,
  },
  "linear-start-tickets": {
    page: "connections",
    advanced: true,
    title: "Move tickets along",
    hint: "A ticket goes In Progress when its workspace starts.",
    words: "linear issues status automatic",
    first: daemon((s) => s.linear.start_tickets, (start_tickets) => ({ linear: { start_tickets } }), onOff),
  },
  "transfer-settings": {
    page: "connections",
    advanced: true,
    title: "Other machines",
    hint: "Send a workspace to a machine of yours.",
    words: "remote ssh transfers controller server socket",
  },
  extensions: {
    page: "connections",
    advanced: true,
    title: "Extensions",
    hint: "Installed and updated apart.",
    words: "marketplace plugins add-ons database",
  },

  "instruction-new": {
    page: "instructions",
    title: "For all your chats",
    hint: "Language, tone, what an agent must never do.",
    words: "global instructions claude.md agents.md rules codex memory",
  },
  "prompt-new": {
    page: "instructions",
    title: "Saved messages",
    hint: "The ones you send often, written once.",
    words: "prompts snippets saved replies templates",
  },
  "brands-settings": {
    page: "instructions",
    advanced: true,
    title: "Look of your documents",
    hint: "Colors, fonts and logos of decks and documents.",
    words: "brands colours presentation slides design",
  },

  "notify-banners": {
    page: "notifications",
    title: "When to tell you",
    hint: "When an agent waits for you, fails or finishes.",
    words: "notifications banners alerts desktop macos calm balanced everything quiet mute less",
    first: thisDevice(["banners", ...BANNER_EVENTS], (prefs) => LEVEL_TEXT[levelOf(prefs)].name),
  },
  "sound-choice": {
    page: "notifications",
    title: "Sound",
    hint: "Played with a notification.",
    words: "audio noise chime bell station music file mute",
    first: daemon((s) => s.notifications.sound, (sound) => ({ notifications: { sound } }), soundText),
  },
  "notify-badge": {
    page: "notifications",
    advanced: true,
    title: "Dock badge",
    hint: "While something waits in your Inbox.",
    words: "show count number dot unread conversations red icon",
    first: thisDevice(["badge", "count"], (prefs) => BADGE_TEXT[badgeOf(prefs)]),
    here: () => isMac,
  },
  "notify-sessions": {
    page: "notifications",
    advanced: true,
    title: "A site asks you to sign in",
    hint: "Tells you when a chat waits for it.",
    words: "login session expired aws sso notification",
    first: daemon((s) => s.notifications.sessions, (sessions) => ({ notifications: { sessions } }), onOff),
  },
  "notify-kinds": {
    page: "notifications",
    advanced: true,
    title: "Choose by event",
    hint: "Questions, errors, mentions, finished work.",
    words: "show notifications approvals comments completed turns custom test off",
  },

  "font-code-size": {
    page: "appearance",
    title: "Code size",
    hint: "In chats, diffs and files.",
    words: "font text editor bigger smaller zoom typography",
    first: daemon((s) => s.appearance.code_size, (code_size) => ({ appearance: { code_size } }), (size) => `${size || DEFAULT_CODE_SIZE} px`),
  },
  "shortcuts-list": {
    page: "appearance",
    title: "Keyboard shortcuts",
    hint: "Click one to change it.",
    words: "key bindings hotkeys keys",
    first: daemon((s) => s.keyboard.bindings, (bindings) => ({ keyboard: { bindings } }), () => "The first keys"),
  },
  "font-code": {
    page: "appearance",
    advanced: true,
    title: "Code font",
    hint: `A font installed on this ${MACHINE}.`,
    words: "editor typography monospace size",
    first: daemon((s) => s.appearance.code_font, (code_font) => ({ appearance: { code_font } }), (font) => font || "The app's own"),
  },
  "font-interface": {
    page: "appearance",
    advanced: true,
    title: "App font",
    hint: `Its size is the zoom, ${kbd("⌘+")} and ${kbd("⌘−")}.`,
    words: "interface typography text bigger smaller",
    first: daemon((s) => s.appearance.interface_font, (interface_font) => ({ appearance: { interface_font } }), (font) => font || "The app's own"),
  },
  "font-terminal": {
    page: "appearance",
    advanced: true,
    title: "Terminal font",
    hint: "Its size is set here too.",
    words: "typography text bigger smaller",
    first: daemon(
      ({ appearance: a }) => ({ terminal_font: a.terminal_font, terminal_size: a.terminal_size }),
      (appearance) => ({ appearance }),
      (font) => `${font.terminal_font || "The app's own"}, ${font.terminal_size || DEFAULT_TERMINAL_SIZE} px`,
    ),
  },
  "terminal-theme": {
    page: "appearance",
    advanced: true,
    title: "Terminal colors",
    hint: "A theme file from kitty, Ghostty, pywal…",
    words: "colours palette dark light alacritty foot dracula wallust",
    first: daemon((s) => s.appearance.terminal_theme, (terminal_theme) => ({ appearance: { terminal_theme } }), (theme) => theme || "The app's own"),
  },
  "theme-interface": {
    page: "appearance",
    advanced: true,
    title: "These colors in the app",
    hint: "The terminal's palette, everywhere.",
    words: "theme colours interface dark also colour",
    first: daemon((s) => s.appearance.theme_interface, (theme_interface) => ({ appearance: { theme_interface } }), onOff),
  },
  "sidebar-pr-status": {
    page: "appearance",
    advanced: true,
    title: "Pull requests in the sidebar",
    hint: "A mark beside each workspace.",
    words: "show pr status badges merge requests checks reviews",
    first: daemon((s) => s.appearance.sidebar_pr_status, (sidebar_pr_status) => ({ appearance: { sidebar_pr_status } }), onOff),
  },
  "vim-mode": {
    page: "appearance",
    advanced: true,
    title: "Vim mode",
    hint: "In the file editor.",
    words: "vi keys",
    first: daemon((s) => s.keyboard.vim_mode, (vim_mode) => ({ keyboard: { vim_mode } }), onOff),
  },

  "keep-awake-never": {
    page: "machine",
    title: "Sleep",
    hint: `An agent stops when the ${MACHINE} sleeps.`,
    words: "keep machine awake battery lid closed power screen",
    first: daemon((s) => s.power.keep_awake, (keep_awake) => ({ power: { keep_awake } }), (mode) => SLEEP_TEXT[mode].name),
  },
  "start-at-login": {
    page: "machine",
    title: "Open at login",
    hint: "Chauffeur is ready as soon as you log in.",
    words: "start startup launch boot automatically",
    first: daemon((s) => s.start_at_login, (start_at_login) => ({ start_at_login }), onOff),
  },
  "search-semantic": {
    page: "machine",
    title: "Search by meaning",
    hint: `Finds a message without its exact words, on this ${MACHINE}.`,
    words: "semantic ollama words find history",
    first: daemon((s) => s.search.semantic, (semantic) => ({ search: { semantic } }), onOff),
  },
  dictation: {
    page: "machine",
    title: "Dictation",
    hint: `Your voice becomes text, on this ${MACHINE}.`,
    words: "voice speech microphone speak talk say transcribe parakeet nvidia",
  },
  "keep-awake-min-battery": {
    page: "machine",
    advanced: true,
    title: "Lowest battery with the lid closed",
    hint: "Below it, the Mac may sleep again.",
    words: "awake sleep power percent charge",
    first: daemon((s) => s.power.min_battery_percent, (min_battery_percent) => ({ power: { min_battery_percent } }), (percent) => `${percent}%`),
    here: ({ settings }) => settings.power.lid_closed_available,
  },
  "search-embedding-model": {
    page: "machine",
    advanced: true,
    title: "Search model",
    hint: "Changing it reads your whole history again.",
    words: "embedding search model ollama embeddinggemma semantic meaning",
    first: daemon((s) => s.search.embedding_model, (embedding_model) => ({ search: { embedding_model } }), String),
  },
  "spotlight-row": {
    page: "machine",
    advanced: true,
    title: "Lighten Spotlight",
    hint: "Spares the Mac indexing the copies of your code.",
    words: "index exclude privacy mds cpu battery hot fans slow",
    here: () => isMac,
  },
  "daemon-port": {
    page: "machine",
    advanced: true,
    title: "Chauffeur's port",
    hint: "Change it only if another app uses it.",
    words: "daemon network",
    first: daemon((s) => s.daemon_port, (daemon_port) => ({ daemon_port }), String),
  },

  version: {
    page: "about",
    title: "Version",
    hint: "What this Chauffeur is.",
    words: "about update upgrade release notes daemon",
  },
  "export-logs": {
    page: "about",
    title: "Export a diagnostic",
    hint: "Without your keys or your home folder's name.",
    words: "logs support zip send help bug",
  },
  "debug-mode": {
    page: "about",
    advanced: true,
    title: "Diagnostic mode",
    hint: "Notes more detail for 24 hours.",
    words: "debug logs memory cpu hot troubleshoot",
    first: daemon((s) => !!s.debug_until, (debug_mode) => ({ debug_mode }), onOff),
  },
  "error-reports": {
    page: "about",
    advanced: true,
    title: "Error reports",
    hint: "To Chauffeur's developers, never what you write.",
    words: "sentry crash telemetry privacy send",
    first: daemon((s) => s.error_reports, (error_reports) => ({ error_reports }), (mode) => REPORTS_TEXT[mode]),
    here: ({ settings }) => settings.error_reports_available,
  },
  "open-settings-file": {
    page: "about",
    advanced: true,
    title: "Settings file",
    hint: "All your settings, as text.",
    words: "settings.toml configuration config edit",
  },
} satisfies Record<string, Entry>;

/** Also the `data-testid` of its control. */
export type SettingId = keyof typeof LIST;
export type Setting = Entry & { id: SettingId };

const ENTRIES: Record<SettingId, Entry> = LIST;
export const settingOf = (id: SettingId): Setting => ({ id, ...ENTRIES[id] });

/** Every setting, each page's in its order. */
export const SETTINGS: readonly Setting[] = (Object.keys(LIST) as SettingId[]).map(settingOf);

export const pageName = (id: PageId): string => PAGES.find((page) => page.id === id)?.name ?? id;

/** "Agents & models › Advanced". */
export const whereText = ({ page, advanced }: Setting): string => `${pageName(page)}${advanced ? " › Advanced" : ""}`;

export const settingsHere = (now: Now): Setting[] => SETTINGS.filter((setting) => setting.here?.(now) ?? true);

export const isModified = (setting: Setting, now: Now): boolean => setting.first?.changed(now) ?? false;

/** Words of a request that name no setting: "how do I turn off the sound". */
const FILLER = new Set("a an and by change disable do enable for how i in is it make me my of off on set stop the to turn with".split(" "));

/** Without case nor accents. */
const plain = (text: string) => text.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
/** What a word and its plural begin with: "repositor" for a repository and repositories. */
const stem = (word: string) => (word.length > 3 ? word.replace(/(?<=.{4})(ies|y)$|s$/, "") : word);

/** The settings every word of `query` is about: those it names first, then those that speak of it, then the page it names. */
export function searchSettings(query: string, now: Now): Setting[] {
  const all = plain(query).split(/\s+/).filter(Boolean);
  const telling = all.filter((word) => !FILLER.has(word));
  const words = (telling.length ? telling : all).map(stem);
  if (!words.length) return [];
  const about = (text: string) => words.every((word) => plain(text).includes(word));
  // "code" names Code size before Codex updates.
  const names = ({ title }: Setting) => {
    const own = plain(title).split(/\s+/).map(stem);
    return words.every((word) => own.includes(word));
  };
  const rank = (setting: Setting) => {
    const { title, hint, page } = setting;
    return [names(setting), about(title), about(`${title} ${hint} ${setting.words}`), about(pageName(page))].indexOf(true);
  };
  return settingsHere(now)
    .map((setting) => ({ setting, rank: rank(setting) }))
    .filter((found) => found.rank >= 0)
    .sort((a, b) => a.rank - b.rank)
    .map((found) => found.setting);
}

/** A page of the window, or one of its settings. */
export type Place = { page: PageId; setting?: SettingId };

/** Where what the window called otherwise went: its tabs until 0.55, and controls now part of another setting. */
const FORMER: Record<string, PageId | SettingId> = {
  llms: "agents",
  workspaces: "code",
  repositories: "code",
  github: "forge-gitlab",
  brands: "brands-settings",
  weekly: "daily-review",
  prompts: "prompt-new",
  "global-instructions": "instruction-new",
  general: "machine",
  keyboard: "shortcuts-list",
  sleep: "keep-awake-never",
  search: "search-semantic",
  account: "account-settings",
  linear: "linear-key",
  slack: "slack-settings",
  transfer: "worker-settings",
  mobile: "mobile-settings",
  "codex-cli": "codex-auto-update",
  "extension-marketplace": "extensions",
  "favorite-effort": "llm-favorites",
  "favorite-fast": "llm-favorites",
  "child-effort": "child-model-switch",
  "child-fast": "child-model-switch",
  "daily-review-enabled": "daily-review",
  "daily-review-wake": "daily-review",
  "daily-review-model-override": "daily-review",
  "weekly-review-settings": "daily-review",
  "linear-enabled": "linear-key",
};

/** Where a link to the window leads, by the name of a page or of a setting, former ones included. */
export function placeOf(link: string | null): Place | null {
  const name = link && (FORMER[link] ?? link);
  const setting = SETTINGS.find(({ id }) => id === name);
  if (setting) return { page: setting.page, setting: setting.id };
  const page = PAGES.find(({ id }) => id === name);
  return page ? { page: page.id } : null;
}
