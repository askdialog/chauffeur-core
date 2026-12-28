import { mock } from "bun:test";
import type { ProcessInfo, RunCommand } from "@chauffeur/protocol";
import { act } from "react";
import { emptyWorkspaceLive, listedProcesses, listedSessions, type WorkspaceLive, withProcess } from "@/lib/workspaceLive";
import type { WorkspaceSession } from "@/state/session";

/** A workspace's session that follows no daemon: what it holds is what a test gives it. */
export function liveSession(start: Partial<WorkspaceLive> = {}) {
  const listeners = new Set<() => void>();
  const session = {
    workspaceId: "w",
    state: { ...emptyWorkspaceLive, live: true, ...start } as WorkspaceLive,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    readProcesses: mock(async () => {}),
    listSessions: (sessions: Parameters<typeof listedSessions>[1]) => become((state) => listedSessions(state, sessions)),
    closeOutput: (id: string) => become((state) => withProcess(state, id, { closed: true })),
    viewTerminal: () => {},
    listTerminals: () => {},
    onTerminal: () => () => {},
  };
  const become = (change: (state: WorkspaceLive) => WorkspaceLive) => {
    session.state = change(session.state);
    for (const listener of listeners) listener();
  };
  return {
    session: session as unknown as WorkspaceSession,
    /** What the daemon says runs, and ran. */
    list: (commands: RunCommand[], ...processes: ProcessInfo[]) => act(async () => become((state) => listedProcesses(state, { commands, processes, scripts: [] }, state.processOrder))),
  };
}

export const runCommand = (name: string, more: Partial<RunCommand> = {}): RunCommand => ({
  repo: "shop-web",
  name,
  command: `npm run ${name}`,
  default: name === "dev",
  keep: "team",
  ...more,
});

/** A run of a command, just started. */
export const processOf = (name: string, more: Partial<ProcessInfo> = {}): ProcessInfo => ({
  id: name,
  workspace_id: "w",
  kind: "run",
  repo: "shop-web",
  name: `shop-web:${name}`,
  command: `npm run ${name}`,
  running: true,
  exit_code: null,
  tail: [],
  started_at: new Date().toISOString(),
  stopped: false,
  ...more,
});
