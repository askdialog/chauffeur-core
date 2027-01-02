import { expect, test } from "bun:test";
import type { AppSettings } from "@chauffeur/protocol";
import { appSettings } from "@/test/settings";
import { DESKTOP_DEFAULTS } from "./desktopNotifications";
import { type Change, isModified, type Now, PAGES, placeOf, searchSettings, SETTINGS, settingOf, settingsHere, type SettingId } from "./settings";

const now = (settings: Partial<AppSettings> = {}, more: Partial<Now> = {}): Now =>
  ({ settings: appSettings(settings), desktop: DESKTOP_DEFAULTS, member: true, ...more });
const found = (query: string, where = now()) => searchSettings(query, where).map(({ id }) => id);

/** Every tab and every control the window had in 0.55: the name links gave it, its label, and the setting it went to when that has another name. */
const BEFORE: Record<string, [control: string, label: string, id?: SettingId][]> = {
  llms: [
    ["chat-default", "Default model for new chats and workspaces"], ["llm-favorites", "Favorites"], ["favorite-effort", "Reasoning effort for favorites", "llm-favorites"],
    ["favorite-fast", "Fast mode for favorites", "llm-favorites"], ["child-model-switch", "Model rules for sub-workspaces"],
    ["child-effort", "Reasoning effort for sub-workspaces", "child-model-switch"], ["child-fast", "Fast mode for sub-workspaces", "child-model-switch"],
    ["cli-model-switch", "Model for chauffeur new"], ["daily-review-model-override", "Daily review model", "daily-review"],
  ],
  agents: [
    ["prompt-suggestions", "Suggest my next message"], ["agent-browser", "Chauffeur browser for agents"], ["idle-minutes", "Idle agents"], ["memory-guard-percent", "Memory guard"],
    ["codex-auto-update", "Automatically update Codex"], ["codex-cli", "Codex CLI version", "codex-auto-update"],
  ],
  "local-models": [],
  workspaces: [["branch-prefix", "Branch prefix"], ["port-range-start", "Workspace ports"], ["archive-timeout", "Archive script timeout"], ["snapshot-days", "Snapshot retention"]],
  repositories: [
    ["default-repos", "Default repositories"], ["clone-roots", "Folders with your clones"], ["github-org", "Main GitHub organization"], ["gitlab-group", "Main GitLab group"],
    ["github-sources", "GitHub repository sources"], ["repo-order", "Repository display order"], ["repo-table", "Repositories elsewhere"],
  ],
  github: [["forge-gitlab", "GitLab host"]],
  brands: [["brands-settings", "Document brands"]],
  "daily-review": [["daily-review-enabled", "Daily session review", "daily-review"], ["daily-review-wake", "Wake for the daily review", "daily-review"]],
  weekly: [["weekly-review-settings", "Weekly synthesis", "daily-review"]],
  prompts: [["prompt-new", "Saved prompts"]],
  "global-instructions": [["instruction-new", "Global instructions"]],
  general: [
    ["start-at-login", "Start Chauffeur at login"], ["spotlight-row", "Spotlight"], ["debug-mode", "Debug mode"], ["export-logs", "Export logs"], ["daemon-port", "Daemon port"],
    ["open-settings-file", "Settings file"],
  ],
  appearance: [
    ["font-interface", "Interface font"], ["font-code", "Code font and size"], ["font-terminal", "Terminal font and size"], ["terminal-theme", "Terminal theme"],
    ["theme-interface", "Also colour the interface"], ["sidebar-pr-status", "Show pull request status in the sidebar"],
  ],
  keyboard: [["vim-mode", "Vim mode"], ["shortcuts-list", "Keyboard shortcuts"]],
  notifications: [
    ["notify-banners", "Show notifications"], ["notify-badge", "Show a badge"], ["sound-choice", "Sound"],
    ["notify-sessions", "Notify me when a chat waits on a login"],
  ],
  sleep: [["keep-awake-never", "Keep the machine awake"]],
  search: [["search-semantic", "Search by meaning"], ["search-embedding-model", "Embedding model"]],
  account: [["account-settings", "Sign in or out"]],
  linear: [["linear-key", "Linear API key"], ["linear-enabled", "Use Linear", "linear-key"], ["linear-start-tickets", "Move tickets to In Progress"]],
  slack: [],
  extensions: [["extension-marketplace", "Extension marketplace", "extensions"]],
  transfer: [["transfer-settings", "Remote machines"], ["worker-settings", "Cloud workers"]],
  mobile: [],
  about: [],
};

test("every setting the window had keeps a place, every link to it still leads there, and its former label still finds it", () => {
  const gitlab = now({ workspaces: { ...appSettings().workspaces, forge: "gitlab" } });
  const lost: string[] = [];
  for (const [tab, controls] of Object.entries(BEFORE)) {
    expect([tab, placeOf(tab) !== null]).toEqual([tab, true]);
    for (const [control, label, id = control as SettingId] of controls) {
      expect([control, placeOf(control)]).toEqual([control, { page: settingOf(id).page, setting: id }]);
      const where = control === "gitlab-group" ? gitlab : now();
      // Three choices took the place of that switch, which is where the events are chosen.
      const holds = label === "Show notifications" ? "notify-kinds" : id;
      if (settingsHere(where).some((setting) => setting.id === holds) && !found(label, where).includes(holds)) lost.push(label);
    }
  }
  expect(lost).toEqual([]);
  expect(found("show notifications")[0]).toBe("notify-kinds");
  expect([placeOf("search"), placeOf("local-models"), placeOf("general")]).toEqual([
    { page: "machine", setting: "search-semantic" }, { page: "agents", setting: "local-models" }, { page: "machine" },
  ]);
  expect([placeOf(null), placeOf("no-such-place")]).toEqual([null, null]);
});

test("nine pages, each setting on one of them, said in one short sentence", () => {
  expect(PAGES).toHaveLength(9);
  for (const { page, hint } of SETTINGS) {
    expect(PAGES.some(({ id }) => id === page)).toBe(true);
    expect([hint, hint.split(/\s+/).length <= 12, /^[^.!?…]+[.…]$/.test(hint)]).toEqual([hint, true, true]);
  }
});

test("everyday words find a setting as well as its technical ones, the one they name first", () => {
  const asked: [query: string, first: SettingId | null][] = [
    ["memory", "memory-guard-percent"], ["ram", "idle-minutes"], ["battery", "keep-awake-min-battery"], ["lid", "keep-awake-min-battery"], ["startup", "start-at-login"],
    ["start automatically", "start-at-login"], ["iphone", "mobile-settings"], ["tickets", "linear-key"], ["dark", "terminal-theme"],
    ["how do I turn off the sound", "sound-choice"], ["notifications", "notify-banners"], ["Keyboard", "shortcuts-list"], ["offline", "local-models"],
    ["code", "clone-roots"], ["codex", "codex-auto-update"], ["claude.md", "instruction-new"], ["snippets", "prompt-new"], ["embeddinggemma", "search-embedding-model"], ["pmset", null],
    ["find words history", "search-semantic"], ["embedding", "search-embedding-model"], ["search model", "search-embedding-model"],
    ["  TERMINAL font ", "font-terminal"], ["reasoning effort", "chat-default"], ["wake", "daily-review"], ["plugins", "extensions"],
  ];
  for (const [query, first] of asked) expect<unknown>({ query, first: found(query)[0] ?? null }).toEqual({ query, first });
  // Linear is there for its tickets and for the agents, by two names.
  expect(found("linear", now({}, { tools: true })).map((id) => [id, settingOf(id).title])).toEqual([
    ["linear-key", "Linear tickets"], ["agent-tools", "Tools for your agents"], ["linear-start-tickets", "Move tickets along"],
  ]);
  expect(found("   ")).toEqual([]);
  expect(found("font sound")).toEqual([]);
  // A page's name lists all it holds, after what speaks of it.
  expect(found("appearance")).toEqual(settingsHere(now()).filter(({ page }) => page === "appearance").map(({ id }) => id));
  expect(found("notifications").filter((id) => id !== "notify-badge")).toEqual(["notify-banners", "sound-choice", "notify-sessions", "notify-kinds"]);
});

test("a setting that is not there is neither listed nor found", () => {
  const ids = (where: Now) => settingsHere(where).map(({ id }) => id);
  expect(ids(now({}, { member: false }))).not.toContain("slack-settings");
  expect(found("slack", now({}, { member: false }))).toEqual([]);
  expect(ids(now()).includes("github-org") && !ids(now()).includes("gitlab-group")).toBe(true);
  const gitlab = now({ workspaces: { ...appSettings().workspaces, forge: "gitlab" } });
  expect(ids(gitlab).includes("gitlab-group") && !ids(gitlab).includes("github-org")).toBe(true);
  expect(ids(now({ error_reports_available: true })).includes("error-reports") && !ids(now()).includes("error-reports")).toBe(true);
});

const modified = (where: Now) => settingsHere(where).filter((setting) => isModified(setting, where)).map(({ id }) => id);

test("what is modified is told from what the daemon says each setting was at first, a distribution's own values included", () => {
  expect(modified(now())).toEqual([]);
  const { workspaces: w, appearance: a } = appSettings();
  const changed = { prompt_suggestions: false, workspaces: { ...w, memory_guard_percent: 75, branch_prefix: "nadia" }, appearance: { ...a, code_size: 13 } };
  expect(modified(now(changed))).toEqual(["prompt-suggestions", "memory-guard-percent", "branch-prefix", "font-code-size"]);
  const said = (id: SettingId, where: Now) => settingOf(id).first?.said(where);
  expect(["prompt-suggestions", "memory-guard-percent", "branch-prefix", "font-code-size"].map((id) => said(id as SettingId, now(changed))))
    .toEqual(["On", expect.stringMatching(/^60% of this (Mac|computer)$/), "Your GitHub login", "12 px"]);
  // The same value is the first one where the distribution ships it.
  const shipped = now({ ...changed, defaults: appSettings({ workspaces: { ...w, memory_guard_percent: 75 } }) });
  expect(modified(shipped)).toEqual(["prompt-suggestions", "branch-prefix", "font-code-size"]);
  // A daemon older than this app says no first value: nothing is told modified.
  expect(modified(now({ ...changed, defaults: undefined }))).toEqual([]);
});

test("going back gives each modified setting its first value, and nothing else", () => {
  const first = appSettings();
  const rule = { parent_agent: "claude", child_agent: "codex", child_model: "sol" } as const;
  const where = now({
    agent_browser: true, default_agent: "codex", default_model: "sol", default_effort: "high", default_fast: true,
    workspaces: { ...first.workspaces, port_range_start: 48000, default_repos: ["shop-web"] },
    child_models: { enabled: true, rules: [rule] },
  }, { desktop: { ...DESKTOP_DEFAULTS, finished: false, count: false } });
  // Another rule was added elsewhere since these settings were read.
  const held = { ...where.settings, child_models: { enabled: true, rules: [rule, rule] } };
  const changes = (change: Change | undefined) => (change && "settings" in change ? { settings: change.settings(held) } : change);
  const back = Object.fromEntries(settingsHere(where).filter((s) => isModified(s, where)).map((s) => [s.id, changes(s.first?.back(where))]));
  expect(back).toEqual({
    "agent-browser": { settings: { agent_browser: false } },
    "default-repos": { settings: { workspaces: { default_repos: [] } } },
    "port-range-start": { settings: { workspaces: { port_range_start: 41000, port_block_size: 10 } } },
    // What was chosen for the sub-workspaces is kept, unused.
    "child-model-switch": { settings: { child_models: { enabled: false, rules: [rule, rule] } } },
    "cli-model-switch": { settings: { default_agent: "", default_model: "" } },
    "notify-banners": { desktop: { banners: true, needs_input: true, failed: true, comments: true, finished: true } },
    ...(back["notify-badge"] && { "notify-badge": { desktop: { badge: true, count: true } } }),
  });
});
