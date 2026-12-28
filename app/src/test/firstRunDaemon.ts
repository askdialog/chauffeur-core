// The first launch on a fake daemon, for its tests (inside a `domTest`): what it knows of the agents,
// of GitHub and of this computer changes as the test says, and every call is kept.

import { spyOn } from "bun:test";
import { type AgentKind, type AgentUsage, type ClaudeCodeImportResult, ErrorCode, type FirstRunFound, type FirstRunState, type GithubStatus, type OllamaStatus, type RepoInfo, type ReposPageResult, type WorkspaceInfo } from "@chauffeur/protocol";
import { act } from "react";
import { RpcCallError } from "@/lib/rpc";
import type { AppState } from "@/state/app";
import { repoPage } from "./repos";

export const usageOf = (agent: AgentKind, more: Partial<AgentUsage> = {}): AgentUsage => ({
  agent, plan: null, windows: [], error: null, read_at: null, failed_at: null, extra_usage: null, account: "signed_out", account_error: "not logged in", ...more,
});
export const readyOf = (agent: AgentKind, plan = "max") => usageOf(agent, { account: "signed_in", account_error: null, plan });

export const NO_GITHUB: GithubStatus = {
  git: true, git_install: "xcode", gh: null, own: false, version: "2", download_size: 1, account: null, organizations: [], organization: "", connecting: null,
};
export const GITHUB: GithubStatus = { ...NO_GITHUB, gh: "/gh", account: "tester", organizations: ["acme"] };

const model = (id: string) => ({ id, resolved: null, name: id, description: "", efforts: ["high"], default_effort: "high", supports_fast: false, is_default: true });

export type FirstRunDaemon = {
  state: FirstRunState;
  usage: AgentUsage[];
  github: GithubStatus;
  /** What the forge lists. */
  page: ReposPageResult;
  found: FirstRunFound;
  /** What the system's folder window gives. */
  folder: FirstRunFound["folders"][number] | null;
  /** This computer has no such window: a folder is named by its path. */
  noWindow: boolean;
  plan: ClaudeCodeImportResult | null;
  ollama: OllamaStatus;
  /** The settings' and the connections' part that "Getting started" reads. */
  linear: boolean;
  managedPhone: boolean;
};

export async function firstRunDaemon(given: Partial<FirstRunDaemon> = {}, app: Partial<AppState> = {}) {
  const { client, useApp } = await import("@/state/app");
  const { useFirstRun } = await import("@/state/firstRun");
  const daemon: FirstRunDaemon = {
    state: { phase: "steps", step: "agent", phone_paired: false },
    usage: [readyOf("claude"), usageOf("codex"), usageOf("vibe")],
    github: NO_GITHUB,
    page: repoPage([]),
    found: { folders: [], conversations: 0 },
    folder: null,
    noWindow: false,
    plan: null,
    ollama: { executable: null, own: false, version: "1", running: null, install: "brew install ollama", download_size: 200e6, installing: null, pulls: [], models: [] } as unknown as OllamaStatus,
    linear: false,
    managedPhone: false,
    ...given,
  };
  let repos: RepoInfo[] = app.repos ?? [];
  useFirstRun.setState({ state: daemon.state, found: null });
  useApp.setState({
    connection: { status: "open", daemonVersion: "test" }, workspaces: {}, workspacesLoaded: true, chats: {}, usage: null, signingIn: [], models: null, loadout: [], chatDefault: undefined, routines: {}, identity: null, repos, ...app,
  });
  const sent: [method: string, params: Record<string, unknown>][] = [];
  spyOn(client, "call").mockImplementation((async (method: string, params: Record<string, unknown>) => {
    sent.push([method, params]);
    switch (method) {
      case "usage.get": return { agents: daemon.usage };
      case "agent.login": return { url: `https://sign-in.test/${params.agent as string}` };
      case "models.list": return { agents: [{ agent: "claude", models: [model("opus")], error: null }, { agent: "codex", models: [model("astra")], error: null }] };
      case "github.status": return daemon.github;
      case "gitlab.status": return { enabled: false };
      case "repos.page": return daemon.page;
      case "repos.cached": return { repos };
      case "first_run.get": return daemon.state;
      case "first_run.set": {
        const { step, later, tips_closed } = params as { step?: FirstRunState["step"]; later?: boolean; tips_closed?: boolean };
        daemon.state = { ...daemon.state, step: step ?? daemon.state.step, phase: tips_closed ? "over" : later === undefined ? daemon.state.phase : later ? "later" : "steps" };
        return daemon.state;
      }
      case "first_run.look": return daemon.found;
      case "first_run.folder":
        if (daemon.noWindow && !params.path) throw new RpcCallError(method, { code: ErrorCode.UNAVAILABLE, message: "no folder window here: paste the folder's path" });
        return { folder: daemon.folder };
      case "first_run.repos": {
        if (daemon.state.step !== "code") throw new RpcCallError(method, { code: ErrorCode.CONFLICT, message: "Another window chose the repos" });
        const chosen = params.repos as { repo?: string; path?: string }[];
        repos = chosen.map(({ repo, path }) => {
          const name = (repo ?? path ?? "").split("/").at(-1)!;
          return { key: name, name, full_name: repo ?? name, owner: "", owner_is_org: false, private: false, local: !repo, clone_path: path ?? null, default_branch: "main", description: null, pushed_at: null, last_used: null, is_default: true };
        });
        daemon.state = { ...daemon.state, step: "start" };
        return daemon.state;
      }
      case "claudecode.import": return daemon.plan;
      case "ollama.status": return daemon.ollama;
      case "settings.get": return { linear: { enabled: true, key_saved: daemon.linear, key_from_env: false, start_tickets: false }, workspaces: { github_org: "", branch_prefix: "" } };
      case "mobile.status": return { managed: daemon.managedPhone };
      case "slack.status": return { identity: null, pending: false };
      case "workspace.create": return { workspace: { id: "first", slug: "first", title: null, path: "/w/first", state: "creating", activity: "idle", tickets: [], worktrees: [] } as unknown as WorkspaceInfo, chat: null };
      default: return {};
    }
  }) as never);
  const opened = spyOn(window, "open").mockReturnValue(null);
  return {
    daemon,
    sent,
    asked: (method: string) => sent.filter(([one]) => one === method).map(([, params]) => params),
    /** The pages opened in the browser. */
    opened: () => opened.mock.calls.map(([url]) => String(url)),
    /** The window comes back to the front, as after a page in the browser. */
    back: () => act(async () => { window.dispatchEvent(new Event("focus")); }),
    useApp,
    useFirstRun,
  };
}
