// A workspace session on a fake daemon, for the board's tests (inside a `domTest`): `board.get`
// answers what `read` gives, the workspace's events are sent by hand.

import { spyOn } from "bun:test";
import type { Board, EventEnvelope, WorkspaceEvent } from "@chauffeur/protocol";

export async function boardDaemon(read: () => Promise<Board>) {
  const { client } = await import("@/state/app");
  const { WorkspaceSession } = await import("@/state/session");
  const handlers: Array<(envelope: EventEnvelope) => void> = [];
  const subscribe = spyOn(client, "subscribe").mockImplementation((_params, onEvent) => {
    handlers.push(onEvent);
    return { lastSeq: null, close: () => {} };
  });
  const call = spyOn(client, "call").mockImplementation(async (method) => {
    if (method === "board.get") return read();
    if (method === "files.list") return [];
    return { terminals: [] };
  });
  const session = new WorkspaceSession("ws");
  return {
    session,
    send: (event: WorkspaceEvent) =>
      handlers[0]?.({ seq: null, ts: "2026-11-30T10:00:00Z", event: { scope: "workspace", workspace_id: "ws", event } }),
    reads: () => call.mock.calls.filter(([method]) => method === "board.get").length,
    restore: () => {
      session.close();
      subscribe.mockRestore();
      call.mockRestore();
    },
  };
}
