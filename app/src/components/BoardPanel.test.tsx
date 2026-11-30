import { expect, spyOn } from "bun:test";
import type { Board, EventEnvelope, WorkspaceEvent, WorkspaceInfo } from "@chauffeur/protocol";
import { deferred, domTest } from "@/test/dom";

const file = import.meta.path;

const workspace: WorkspaceInfo = {
  id: "ws", slug: "ws", title: null, path: "/tmp/ws", branch: "ws", parent_id: null,
  state: "ready", activity: "idle", explore: false, weekly_review: false, tickets: [], port_base: 0, port_count: 0,
  created_at: "2026-11-16T00:00:00Z", archived_at: null, last_error: null, unread: false,
  pinned: false, position: 0, running_tasks: 0, section_id: null, section: null, worktrees: [],
};

const board: Board = {
  steps: [
    { id: "s1", text: "Ship ticket 1", status: "done", created_at: "2026-11-28T09:00:00Z", done_at: "2026-11-29T16:20:00Z" },
    { id: "s2", text: "Test on staging", status: "in_progress", created_at: "2026-11-28T09:00:00Z", planned_on: "2026-12-02" },
    { id: "s3", text: "<b>Wait</b> for the review", status: "blocked", created_at: "2026-11-28T09:00:00Z" },
    { id: "s4", text: "Ship ticket 2", status: "pending", created_at: "2026-11-28T09:00:00Z" },
  ],
  note: { text: "Staging is [the preview](https://example.com), run `make check`.\n\n| Env | URL |\n| --- | --- |\n| staging | s.example.com |\n\n<i>raw</i>", version: 3 },
};

const workspaceEvent = (event: WorkspaceEvent): EventEnvelope => ({
  seq: null, ts: "2026-11-30T10:00:00Z", event: { scope: "workspace", workspace_id: "ws", event },
});

/** A session on a fake daemon: `board.get` answers what `read` gives, events are sent by hand. */
async function fakeDaemon(read: () => Promise<Board>) {
  const { client } = await import("@/state/app");
  const { WorkspaceSession } = await import("@/state/session");
  const { BoardPanel } = await import("./BoardPanel");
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
  const session = new WorkspaceSession(workspace.id);
  const send = (event: WorkspaceEvent) => handlers[0]?.(workspaceEvent(event));
  const reads = () => call.mock.calls.filter(([method]) => method === "board.get");
  const restore = () => {
    session.close();
    subscribe.mockRestore();
    call.mockRestore();
  };
  return { session, send, reads, restore, BoardPanel };
}

const steps = () => [...document.querySelectorAll("[data-step]")].map((row) => [row.getAttribute("data-status"), row.textContent]);

domTest("the tab reads the board once the history is out and shows its steps in order, then the note", file, async ({ render, until }) => {
  const daemon = await fakeDaemon(async () => board);
  try {
    await render(<daemon.BoardPanel workspace={workspace} session={daemon.session} />);
    expect(document.querySelector('[data-testid="board-loading"]')).not.toBeNull();
    expect(daemon.reads()).toEqual([]);
    daemon.send({ type: "replayed" });
    await until(() => !!document.querySelector('[data-testid="board-panel"]'));
    expect(daemon.reads()).toEqual([["board.get", { workspace: "ws" }]]);
    const planned = new Date(2026, 11, 2).toLocaleDateString("en-GB", { day: "numeric", month: "short" });
    expect(steps()).toEqual([
      ["done", expect.stringMatching(/^Done: Ship ticket 1Done .+$/)],
      ["in_progress", `In progress: Test on stagingIn progress · Planned ${planned}`],
      ["blocked", "Blocked: <b>Wait</b> for the reviewBlocked"],
      ["pending", "Pending: Ship ticket 2"],
    ]);
    // A step's text is text: its markup reads literally.
    expect(document.querySelector("[data-step] b")).toBeNull();
    const note = document.querySelector('section[aria-label="Note"]');
    expect(note?.querySelector("a")?.getAttribute("href")).toBe("https://example.com");
    expect(note?.querySelector("code")?.textContent).toBe("make check");
    expect(note?.querySelector("table td")?.textContent).toBe("staging");
    // No raw HTML in the note, as in a chat message.
    expect(note?.querySelector("i")).toBeNull();
  } finally {
    daemon.restore();
  }
});

domTest("a board without steps or note says the agent starts one", file, async ({ render, until }) => {
  const daemon = await fakeDaemon(async () => ({ steps: [], note: { text: "", version: 0 } }));
  try {
    await render(<daemon.BoardPanel workspace={workspace} session={daemon.session} />);
    daemon.send({ type: "replayed" });
    await until(() => document.body.textContent === "No board yet: the agent starts one when the work spans several steps.");
  } finally {
    daemon.restore();
  }
});

domTest("a board that cannot be read says why with the daemon's message, and Try again reads it again", file, async ({ render, click, until }) => {
  const { RpcCallError } = await import("@/lib/rpc");
  let broken = true;
  const daemon = await fakeDaemon(async () => {
    if (broken) throw new RpcCallError("board.get", { code: 500, message: "could not read .chauffeur/board.json: expected value at line 1" });
    return board;
  });
  try {
    await render(<daemon.BoardPanel workspace={workspace} session={daemon.session} />);
    daemon.send({ type: "replayed" });
    await until(() => document.body.textContent?.includes("Could not read the board") === true);
    expect(document.body.textContent).toContain("could not read .chauffeur/board.json: expected value at line 1");
    expect(document.querySelector("[data-step]")).toBeNull();
    broken = false;
    await click("button");
    await until(() => steps().length === 4);
    expect(daemon.reads()).toHaveLength(2);
  } finally {
    daemon.restore();
  }
});

domTest("a board_updated of the workspace shows at once, and a read answered after it does not take it back", file, async ({ render, until }) => {
  const answer = deferred<Board>();
  const daemon = await fakeDaemon(() => answer.promise);
  try {
    await render(<daemon.BoardPanel workspace={workspace} session={daemon.session} />);
    daemon.send({ type: "replayed" });
    const updated: Board = { ...board, steps: board.steps.map((step) => (step.id === "s2" ? { ...step, status: "done", done_at: "2026-11-30T09:30:00Z" } : step)) };
    daemon.send({ type: "board_updated", board: updated });
    await until(() => steps()[1]?.[0] === "done");
    answer.resolve(board);
    await new Promise((resolve) => setTimeout(resolve, 20));
    await until(() => steps()[1]?.[0] === "done");
    expect(daemon.reads()).toHaveLength(1);
    // A reconnection replays the history again: the board is read again, events missed meanwhile included.
    daemon.send({ type: "replayed" });
    expect(daemon.reads()).toHaveLength(2);
  } finally {
    daemon.restore();
  }
});
