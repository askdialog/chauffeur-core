// A workspace session on a fake daemon, for the board's tests (inside a `domTest`): `board.get`
// answers what `read` gives, `board.update` what `update` gives, the workspace's events are sent
// by hand.

import { spyOn } from "bun:test";
import type { Board, BoardUpdateParams, EventEnvelope, WorkspaceEvent } from "@chauffeur/protocol";

export async function boardDaemon(read: () => Promise<Board>, update?: (params: BoardUpdateParams) => Promise<Board>) {
  const { client } = await import("@/state/app");
  const { WorkspaceSession } = await import("@/state/session");
  const handlers: Array<(envelope: EventEnvelope) => void> = [];
  const subscribe = spyOn(client, "subscribe").mockImplementation((_params, onEvent) => {
    handlers.push(onEvent);
    return { lastSeq: null, close: () => {} };
  });
  const call = spyOn(client, "call").mockImplementation(async (method, params) => {
    if (method === "board.get") return read();
    if (method === "board.update" && update) return update(params as BoardUpdateParams);
    if (method === "files.list") return [];
    return { terminals: [] };
  });
  const session = new WorkspaceSession("ws");
  return {
    session,
    send: (event: WorkspaceEvent) =>
      handlers[0]?.({ seq: null, ts: "2026-11-30T10:00:00Z", event: { scope: "workspace", workspace_id: "ws", event } }),
    reads: () => call.mock.calls.filter(([method]) => method === "board.get").length,
    updates: () => call.mock.calls.filter(([method]) => method === "board.update").map(([, params]) => params as BoardUpdateParams),
    restore: () => {
      session.close();
      subscribe.mockRestore();
      call.mockRestore();
    },
  };
}
