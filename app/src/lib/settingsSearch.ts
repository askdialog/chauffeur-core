import type { Forge } from "@chauffeur/protocol";
import { MEMBERS_ONLY_SECTIONS } from "./members";

export const sectionNames = {
  llms: "Models", agents: "Agents", "local-models": "Local models", compaction: "Compaction",
  workspaces: "Workspaces", repositories: "Repositories", github: "GitHub / GitLab", brands: "Brands",
  "daily-review": "Daily review", weekly: "Weekly synthesis",
  prompts: "Prompts", "global-instructions": "Global instructions",
  general: "General", appearance: "Appearance", keyboard: "Keyboard", notifications: "Notifications",
  sleep: "Sleep", search: "Search", account: "Account", linear: "Linear", slack: "Slack",
  extensions: "Extensions", transfer: "Transfers", mobile: "Mobile", about: "About Chauffeur",
};

export type SettingsSection = keyof typeof sectionNames;

export const settingsGroups = [
  { label: "Agents & models", sections: ["llms", "agents", "local-models", "compaction"] },
  { label: "Workspaces", sections: ["workspaces", "repositories", "github", "brands"] },
  { label: "Daily review", sections: ["daily-review", "weekly"] },
  { label: "Instructions", sections: ["prompts", "global-instructions"] },
  { label: "Preferences", sections: ["general", "appearance", "keyboard", "notifications", "sleep", "search"] },
  { label: "Connections", sections: ["account", "linear", "slack", "extensions", "transfer", "mobile"] },
  { label: "About Chauffeur", sections: ["about"] },
] as const satisfies readonly { label: string; sections: readonly SettingsSection[] }[];

export function availableGroups(member: boolean) {
  return settingsGroups.map(({ label, sections }) => ({
    label, sections: sections.filter((id) => member || !MEMBERS_ONLY_SECTIONS.includes(id)),
  }));
}

export interface SettingsOption {
  section: SettingsSection;
  label: string;
  target: string;
  keywords?: string;
}

// Targets name stable controls, including the controlling option for conditional fields.
export const SETTINGS_OPTIONS: readonly SettingsOption[] = [
  { section: "repositories", label: "Repository display order", target: "repo-order", keywords: "sort repos" },
  { section: "appearance", label: "Show pull request status in the sidebar", target: "sidebar-pr-status", keywords: "pr badges merge requests" },
  { section: "agents", label: "Codex CLI version", target: "codex-cli", keywords: "update upgrade" },
  { section: "transfer", label: "Remote machines", target: "transfer-settings", keywords: "ssh transfers controller" },
  { section: "transfer", label: "Cloud workers", target: "worker-settings", keywords: "gcp" },
  { section: "account", label: "Sign in or out", target: "account-settings", keywords: "login email" },
  { section: "extensions", label: "Extension marketplace", target: "extension-marketplace", keywords: "install plugins" },
  { section: "brands", label: "Document brands", target: "brands-settings", keywords: "presentation slides" },
  { section: "general", label: "Start Chauffeur at login", target: "start-at-login", keywords: "startup launch boot"  },
  { section: "general", label: "Spotlight", target: "spotlight-row", keywords: "index indexing exclude privacy mds cpu battery hot fans slow"  },
  { section: "general", label: "Debug mode", target: "debug-mode", keywords: "logs diagnostics memory cpu hot troubleshoot"  },
  { section: "general", label: "Export logs", target: "export-logs", keywords: "logs diagnostics support zip send"  },
  { section: "general", label: "Daemon port", target: "daemon-port", keywords: "network"  },
  { section: "general", label: "Settings file", target: "open-settings-file", keywords: "settings.toml configuration"  },
  { section: "appearance", label: "Interface font", target: "font-interface", keywords: "typography text zoom"  },
  { section: "appearance", label: "Code font and size", target: "font-code", keywords: "editor typography"  },
  { section: "appearance", label: "Terminal font and size", target: "font-terminal", keywords: "typography"  },
  { section: "appearance", label: "Terminal theme", target: "terminal-theme", keywords: "colors colours palette dark light"  },
  { section: "appearance", label: "Also colour the interface", target: "theme-interface", keywords: "theme colors colours"  },
  { section: "keyboard", label: "Vim mode", target: "vim-mode", keywords: "editor"  },
  { section: "keyboard", label: "Keyboard shortcuts", target: "shortcuts-list", keywords: "key bindings hotkeys"  },
  { section: "notifications", label: "Show notifications", target: "notify-banners", keywords: "desktop macOS banners errors approvals comments mentions test" },
  { section: "notifications", label: "Show a badge", target: "notify-badge", keywords: "dock count unread conversations" },
  { section: "notifications", label: "Sound", target: "sound-choice", keywords: "audio chime bell station file notification"  },
  { section: "repositories", label: "Default repositories", target: "default-repos", keywords: "repos new workspace"  },
  { section: "workspaces", label: "Branch prefix", target: "branch-prefix", keywords: "git"  },
  { section: "repositories", label: "Folders with your clones", target: "clone-roots", keywords: "repositories directory"  },
  { section: "github", label: "GitLab host", target: "forge-gitlab", keywords: "forge gitlab self-hosted merge requests mr"  },
  { section: "repositories", label: "Main GitHub organization", target: "github-org", keywords: "repos"  },
  { section: "repositories", label: "Main GitLab group", target: "gitlab-group", keywords: "projects gitlab namespace subgroup"  },
  { section: "repositories", label: "GitHub repository sources", target: "github-sources", keywords: "account repos"  },
  { section: "repositories", label: "Repositories elsewhere", target: "repo-table", keywords: "repos default branch"  },
  { section: "workspaces", label: "Workspace ports", target: "port-range-start", keywords: "port block size"  },
  { section: "workspaces", label: "Archive script timeout", target: "archive-timeout", keywords: "archiving"  },
  { section: "workspaces", label: "Snapshot retention", target: "snapshot-days", keywords: "archiving days"  },
  { section: "llms", label: "Default model for new chats and workspaces", target: "chat-default", keywords: "agent reasoning" },
  { section: "llms", label: "Favorites", target: "llm-favorites", keywords: "favourites shortcuts loadout models" },
  { section: "llms", label: "Reasoning effort for favorites", target: "favorite-effort", keywords: "thinking" },
  { section: "llms", label: "Fast mode for favorites", target: "favorite-fast", keywords: "speed" },
  { section: "llms", label: "Reasoning effort for sub-workspaces", target: "child-effort", keywords: "thinking child" },
  { section: "llms", label: "Fast mode for sub-workspaces", target: "child-fast", keywords: "speed child" },
  { section: "agents", label: "Chauffeur browser for agents", target: "agent-browser", keywords: "chrome playwright web" },
  { section: "weekly", label: "Weekly synthesis", target: "weekly-review-settings", keywords: "review sunday" },
  { section: "notifications", label: "Notify me when a chat waits on a login", target: "notify-sessions", keywords: "session" },
  { section: "llms", label: "Model rules for sub-workspaces", target: "child-model-switch", keywords: "parent child orchestrator agent model default exceptions fallback quota" },
  { section: "llms", label: "Model for chauffeur new", target: "cli-model-switch", keywords: "cli default"  },
  { section: "daily-review", label: "Daily session review", target: "daily-review-enabled", keywords: "schedule 18:00"  },
  { section: "llms", label: "Daily review model", target: "daily-review-model-override", keywords: "agent"  },
  { section: "agents", label: "Automatically update Codex", target: "codex-auto-update", keywords: "CLI automatic updates models" },
  { section: "agents", label: "Idle agents", target: "idle-minutes", keywords: "memory timeout"  },
  { section: "agents", label: "Memory guard", target: "memory-guard-percent", keywords: "memory ram limit warning"  },
  { section: "agents", label: "Suggest my next message", target: "prompt-suggestions", keywords: "prompt suggestions"  },
  { section: "daily-review", label: "Wake for the daily review", target: "daily-review-wake", keywords: "schedule"  },
  { section: "sleep", label: "Keep the machine awake", target: "keep-awake-never", keywords: "battery lid power sleep"  },
  { section: "linear", label: "Linear API key", target: "linear-key", keywords: "integration token"  },
  { section: "linear", label: "Use Linear", target: "linear-enabled", keywords: "integration"  },
  { section: "linear", label: "Move tickets to In Progress", target: "linear-start-tickets", keywords: "issues status"  },
  { section: "compaction", label: "Compact with Jev", target: "jev-switch", keywords: "context typesafe"  },
  { section: "compaction", label: "TypeSafe API key", target: "jev-key", keywords: "jev token"  },
  { section: "compaction", label: "Compaction threshold", target: "jev-threshold", keywords: "context percentage compact from"  },
  { section: "search", label: "Search by meaning", target: "search-semantic", keywords: "semantic ollama"  },
  { section: "search", label: "Embedding model", target: "search-embedding-model", keywords: "ollama embeddinggemma"  },
  { section: "prompts", label: "Saved prompts", target: "prompt-new", keywords: "snippets saved replies"  },
  { section: "global-instructions", label: "Global instructions", target: "instruction-new", keywords: "claude.md agents.md rules codex memory"  },
];

/** All query words must match; member-only options never appear outside a member session. */
export function searchSettings(query: string, member: boolean, forge?: Forge): SettingsOption[] {
  const words = query.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return [];
  return SETTINGS_OPTIONS.flatMap((option) => {
    if (option.target === "notify-badge" && !/Mac/.test(globalThis.navigator?.platform ?? "")) return [];
    if (!member && MEMBERS_ONLY_SECTIONS.includes(option.section)) return [];
    if (forge === "github" && option.target === "gitlab-group") return [];
    if (forge === "gitlab" && option.target === "github-org") return [];
    const result = forge === "gitlab" && option.target === "github-sources"
      ? { ...option, label: "GitLab project sources" } : option;
    const text = `${result.section} ${result.label} ${result.keywords ?? ""}`.toLocaleLowerCase();
    return words.every((word) => text.includes(word)) ? [result] : [];
  });
}
