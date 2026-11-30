import { expect } from "bun:test";
import type { Board, WorkspaceInfo } from "@chauffeur/protocol";
import { boardDaemon } from "@/test/boardDaemon";
import { domTest } from "@/test/dom";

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
  note: { text: "Staging is [the preview](https://example.com).\n\n<i>raw</i>", version: 3 },
};

const steps = () => [...document.querySelectorAll("[data-step]")].map((row) => [row.getAttribute("data-status"), row.textContent]);

domTest("the tab waits for the board, then shows its steps in order and its note", file, async ({ render, until }) => {
  const daemon = await boardDaemon(async () => board);
  try {
    const { BoardPanel } = await import("./BoardPanel");
    await render(<BoardPanel workspace={workspace} session={daemon.session} />);
    expect(document.querySelector('[data-testid="board-loading"]')).not.toBeNull();
    daemon.send({ type: "replayed" });
    await until(() => !!document.querySelector('[data-testid="board-panel"]'));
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
    // No raw HTML in the note, as in a chat message.
    expect(note?.querySelector("i")).toBeNull();
  } finally {
    daemon.restore();
  }
});

domTest("a board without steps or note says the agent starts one", file, async ({ render, until }) => {
  const daemon = await boardDaemon(async () => ({ steps: [], note: { text: "", version: 0 } }));
  try {
    const { BoardPanel } = await import("./BoardPanel");
    await render(<BoardPanel workspace={workspace} session={daemon.session} />);
    daemon.send({ type: "replayed" });
    await until(() => document.body.textContent === "No board yet: the agent starts one when the work spans several steps.");
  } finally {
    daemon.restore();
  }
});

domTest("a board that cannot be read says why with the daemon's message, and Try again reads it again", file, async ({ render, click, until }) => {
  const { RpcCallError } = await import("@/lib/rpc");
  let broken = true;
  const daemon = await boardDaemon(async () => {
    if (broken) throw new RpcCallError("board.get", { code: 500, message: "could not read .chauffeur/board.json: expected value at line 1" });
    return board;
  });
  try {
    const { BoardPanel } = await import("./BoardPanel");
    await render(<BoardPanel workspace={workspace} session={daemon.session} />);
    daemon.send({ type: "replayed" });
    await until(() => document.body.textContent?.includes("Could not read the board") === true);
    expect(document.body.textContent).toContain("could not read .chauffeur/board.json: expected value at line 1");
    expect(document.querySelector("[data-step]")).toBeNull();
    broken = false;
    await click("button");
    await until(() => steps().length === 4);
  } finally {
    daemon.restore();
  }
});

domTest("an agent's change shows at once", file, async ({ render, until }) => {
  const daemon = await boardDaemon(async () => board);
  try {
    const { BoardPanel } = await import("./BoardPanel");
    await render(<BoardPanel workspace={workspace} session={daemon.session} />);
    daemon.send({ type: "replayed" });
    await until(() => steps()[1]?.[0] === "in_progress");
    const done = board.steps.map((step) => (step.id === "s2" ? { ...step, status: "done" as const, done_at: "2026-11-30T09:30:00Z" } : step));
    daemon.send({ type: "board_updated", board: { ...board, steps: done } });
    await until(() => steps()[1]?.[0] === "done");
    expect(daemon.reads()).toBe(1);
  } finally {
    daemon.restore();
  }
});
