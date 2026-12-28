// The Automations page on a fake daemon, for its tests (inside a `domTest`): `answer` gives what a
// method returns, the rest is what any automation needs; the events of its workspace are sent by hand.

import { spyOn } from "bun:test";
import type { Board, ChatEvent, ChatInfo, EventEnvelope, RoutineHistory, RoutineInfo, WorkspaceInfo } from "@chauffeur/protocol";
import { act } from "react";
import type { AppState } from "@/state/app";

export const workspaceOf = (id: string, more: Partial<WorkspaceInfo> = {}) =>
  ({ id, slug: id, title: null, path: `/tmp/${id}`, state: "ready", activity: "idle", tickets: [], worktrees: [], created_at: "2026-12-10T09:00:00Z", section_id: null, pinned: false, unread: false, ...more }) as WorkspaceInfo;

export const routineOf = (id: string, more: Partial<Omit<RoutineInfo, "spec">> & { spec?: Partial<RoutineInfo["spec"]> } = {}): RoutineInfo => ({
  id,
  workspace_id: `${id}-ws`,
  version: 3,
  state: "active",
  pending: false,
  last_run: null,
  created_at: "2026-12-10T09:00:00Z",
  next_run_at: "2026-12-11T09:10:00Z",
  error: null,
  refine_chat: `${id}-refine`,
  source_chat: null,
  file: "original TOML",
  ...more,
  spec: {
    name: id,
    prompt: "Check changes",
    repos: [],
    agent: "claude",
    fallbacks: [],
    permission_mode: "auto",
    sessions: [],
    notifications: "every_run",
    notify_on_failure: false,
    schedule: { times: [], days: [], every_minutes: 10 },
    ...more.spec,
  },
});

export const chatOf = (id: string, workspace_id: string, more: Partial<ChatInfo> = {}) =>
  ({ id, workspace_id, agent: "claude", kind: "chat", status: "idle", closed: false, running_tasks: 0, mcp_servers: [], created_at: "2026-12-10T09:00:00Z", last_activity_at: "2026-12-10T09:01:00Z", ...more }) as ChatInfo;

const byId = <T extends { id: string }>(all: T[]) => Object.fromEntries(all.map((one) => [one.id, one]));

type Answer = (method: string, params: never) => unknown;
type Given = { answer?: Answer; routines?: RoutineInfo[]; workspaces?: WorkspaceInfo[]; chats?: ChatInfo[]; history?: RoutineHistory; board?: Board; state?: Partial<AppState>; width?: number };

export async function automationDaemon({ answer, routines = [], workspaces, chats = [], history = { runs: [], versions: [] }, board, state, width = 1200 }: Given) {
  Object.assign(globalThis, {
    ResizeObserver: class {
      observe() {}
      disconnect() {}
    },
  });
  Object.defineProperty(window.HTMLElement.prototype, "clientWidth", { configurable: true, get: () => width });
  const { client, useApp } = await import("@/state/app");
  const handlers: Array<(envelope: EventEnvelope) => void> = [];
  spyOn(client, "subscribe").mockImplementation((_params, onEvent) => {
    handlers.push(onEvent);
    return { lastSeq: null, close: () => {} };
  });
  const sent: Array<[string, unknown]> = [];
  spyOn(client, "call").mockImplementation((async (method: string, params: never) => {
    sent.push([method, params]);
    const given = await answer?.(method, params);
    if (given !== undefined) return given;
    switch (method) {
      case "routine.history":
        return history;
      case "chat.list":
        return { chats };
      case "terminal.list":
        return { terminals: [] };
      case "board.get":
        return board ?? { steps: [], note: { text: "", version: 0 } };
      case "reviews.info":
        return null;
      case "models.list":
        return { agents: [] };
      default:
        throw new Error(`Unexpected RPC ${method}`);
    }
  }) as never);
  useApp.setState({
    connection: { status: "open", daemonVersion: "1" },
    page: "automations",
    workspacesLoaded: true,
    routines: byId(routines),
    workspaces: byId(workspaces ?? routines.map((one) => workspaceOf(one.workspace_id))),
    chats: byId(chats),
    ...state,
  });
  let seq = 0;
  const tell = (event: EventEnvelope["event"]) => handlers.forEach((handle) => handle({ seq: ++seq, ts: "2026-12-10T09:00:00Z", event }));
  return {
    useApp,
    /** The app loses the daemon while `meanwhile` happens there, then finds it again. */
    cut: async (meanwhile: () => void) => {
      await act(async () => useApp.setState({ connection: { status: "connecting", attempt: 1 } }));
      meanwhile();
      await act(async () => useApp.setState({ connection: { status: "open", daemonVersion: "1" } }));
    },
    asked: (method: string) => sent.filter(([name]) => name === method).map(([, params]) => params),
    /** An event of a conversation, as its workspace's session hears it. */
    say: (chat: ChatInfo, event: ChatEvent) => tell({ scope: "chat", workspace_id: chat.workspace_id, chat_id: chat.id, event }),
    /** The workspace's history is all there. */
    replayed: (workspace: string) => tell({ scope: "workspace", workspace_id: workspace, event: { type: "replayed" } }),
  };
}
