// The daemon's settings as a new installation has them, and a daemon that keeps them, for the tests of what shows them.
import type { AppSettings, SettingsUpdate } from "@chauffeur/protocol";

const FIRST: Omit<AppSettings, "defaults"> = {
  child_models: { enabled: false, rules: [] },
  daily_review: { enabled: true, wake: false, agent: null, model: null },
  daily_review_error: null,
  workspaces: {
    default_repos: [], repo_order: [], branch_prefix: "", github_login: null, clone_roots: [], github_org: "", github_sources: true,
    forge: "github", gitlab_host: "", gitlab_group: "", port_range_start: 41000, port_block_size: 10, archive_script_timeout_secs: 300,
    snapshot_retention_days: 30, idle_session_minutes: 30, memory_guard_percent: 60, repos: [],
  },
  linear: { enabled: true, start_tickets: true, key_saved: false, key_from_env: false },
  appearance: {
    interface_font: "", code_font: "", code_size: 0, terminal_font: "", terminal_size: 0, terminal_theme: "", theme_interface: false,
    sidebar_pr_status: false, palette: null, palette_error: null,
  },
  notifications: { sound: "", sound_error: null, sessions: false },
  keyboard: { vim_mode: false, bindings: {}, binding_errors: [] },
  power: { keep_awake: "while_working", min_battery_percent: 20, lid_closed_available: true, sudoers_rule: false },
  search: { semantic: true, embedding_model: "embeddinggemma" },
  default_agent: null,
  default_model: null,
  daemon_port: 47833,
  start_at_login: false,
  prompt_suggestions: true,
  codex_auto_update: true,
  agent_browser: false,
  transfer: { controller: "", machines: [] },
  workers: { project: "", zone: "europe-west9-a" },
  error_reports: "ask",
  error_reports_available: false,
  debug_until: null,
  file: "/tmp/settings.toml",
  file_error: null,
};

/** With `changes` made since. */
export const appSettings = (changes: Partial<AppSettings> = {}): AppSettings => ({ ...FIRST, defaults: FIRST, ...changes });

/** Keeps the settings as the daemon does. `answers` holds what the other calls get, by method, an `Error` to refuse one;
 *  a call without an answer stays under way. */
export function settingsDaemon(settings: AppSettings, answers: Record<string, unknown> = {}) {
  const daemon = {
    settings,
    changes: [] as SettingsUpdate[],
    answers,
    /** What each change waits for, as with a daemon that is slow. */
    slow: null as Promise<void> | null,
    call: async (method: string, params: unknown): Promise<unknown> => {
      const answer = daemon.answers[method];
      if (answer instanceof Error) throw answer;
      if (answer !== undefined) return answer;
      if (method === "settings.set") {
        const change = params as SettingsUpdate;
        daemon.changes.push(change);
        await daemon.slow;
        daemon.settings = { ...daemon.settings, ...merged(daemon.settings, change) };
      }
      return method.startsWith("settings.") ? daemon.settings : new Promise(() => {});
    },
  };
  return daemon;
}

/** A table takes the keys given, the rest of it stays. */
const merged = (settings: AppSettings, change: SettingsUpdate) =>
  Object.fromEntries(Object.entries(change).map(([key, value]) => {
    const now = settings[key as keyof AppSettings];
    return [key, value && now && typeof value === "object" && typeof now === "object" ? { ...now, ...value } : value];
  }));
