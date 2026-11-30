import { expect } from "bun:test";
import type { Board, BoardUpdateParams, WorkspaceInfo } from "@chauffeur/protocol";
import { boardDaemon } from "@/test/boardDaemon";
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
  note: { text: "Staging is [the preview](https://example.com).\n\n<i>raw</i>", version: 3 },
};

const EDIT = '[data-testid="note-edit"]';
const TEXT = '[data-testid="note-text"]';
const SAVE = '[data-testid="note-save"]';
const editor = () => document.querySelector<HTMLTextAreaElement>(TEXT);
const noteSection = () => document.querySelector('section[aria-label="Note"]');
const noteOf = (params: BoardUpdateParams) => {
  const [op] = params.ops;
  if (op?.op !== "set_note") throw new Error(`Not a note: ${JSON.stringify(params.ops)}`);
  return op.text;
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

domTest("a board without steps or note says the agent starts one, and Add a note writes its first note", file, async ({ render, click, fill, until }) => {
  const empty: Board = { steps: [], note: { text: "", version: 0 } };
  const daemon = await boardDaemon(async () => empty, async (params) => ({ ...empty, note: { text: noteOf(params), version: 1 } }));
  try {
    const { BoardPanel } = await import("./BoardPanel");
    await render(<BoardPanel workspace={workspace} session={daemon.session} />);
    daemon.send({ type: "replayed" });
    await until(() => document.body.textContent === "No board yet: the agent starts one when the work spans several steps. Add a note");
    await click(EDIT);
    expect(editor()?.value).toBe("");
    await fill(TEXT, "Staging is *down* until Monday.");
    await click(SAVE);
    await until(() => !editor());
    expect(daemon.updates()).toEqual([{ workspace: "ws", ops: [{ op: "set_note", text: "Staging is *down* until Monday.", version: 0 }] }]);
    expect(noteSection()?.querySelector("em")?.textContent).toBe("down");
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

domTest("the note's Edit opens its markdown, and Save sends it at the version read and shows it rendered", file, async ({ render, click, fill, until }) => {
  const daemon = await boardDaemon(async () => board, async (params) => ({ ...board, note: { text: noteOf(params), version: 4 } }));
  try {
    const { BoardPanel } = await import("./BoardPanel");
    await render(<BoardPanel workspace={workspace} session={daemon.session} />);
    daemon.send({ type: "replayed" });
    await until(() => !!document.querySelector(EDIT));
    await click(EDIT);
    expect(editor()?.value).toBe(board.note.text);
    expect(document.activeElement).toBe(editor());
    // Nothing to save until the text changes.
    expect(document.querySelector<HTMLButtonElement>(SAVE)?.disabled).toBe(true);
    await fill(TEXT, "Deployed on **staging**.");
    await click(SAVE);
    await until(() => !editor());
    expect(daemon.updates()).toEqual([{ workspace: "ws", ops: [{ op: "set_note", text: "Deployed on **staging**.", version: 3 }] }]);
    expect(noteSection()?.querySelector("strong")?.textContent).toBe("staging");
    expect(document.activeElement).toBe(document.querySelector(EDIT));
  } finally {
    daemon.restore();
  }
});

domTest("Cancel leaves the note as it was", file, async ({ render, click, fill, until }) => {
  const daemon = await boardDaemon(async () => board, async () => board);
  try {
    const { BoardPanel } = await import("./BoardPanel");
    await render(<BoardPanel workspace={workspace} session={daemon.session} />);
    daemon.send({ type: "replayed" });
    await until(() => !!document.querySelector(EDIT));
    await click(EDIT);
    await fill(TEXT, "Something else");
    await click('[data-testid="note-cancel"]');
    expect(editor()).toBeNull();
    expect(noteSection()?.querySelector("a")?.getAttribute("href")).toBe("https://example.com");
    expect(daemon.updates()).toEqual([]);
  } finally {
    daemon.restore();
  }
});

domTest("a note changed meanwhile refuses the save, shows the current note and keeps the text, and Save again replaces it", file, async ({ render, click, fill, until }) => {
  const { RpcCallError } = await import("@/lib/rpc");
  const current = { text: "The agent's **own** note", version: 5 };
  const daemon = await boardDaemon(async () => board, async (params) => {
    const [op] = params.ops;
    if (op?.op === "set_note" && op.version !== current.version) {
      throw new RpcCallError("board.update", {
        code: 409,
        message: `operation 1 (set_note): the note is no longer at version ${op.version}: read the board again; nothing was changed`,
        data: { note: current },
      });
    }
    return { ...board, note: { text: noteOf(params), version: 6 } };
  });
  try {
    const { BoardPanel } = await import("./BoardPanel");
    await render(<BoardPanel workspace={workspace} session={daemon.session} />);
    daemon.send({ type: "replayed" });
    await until(() => !!document.querySelector(EDIT));
    await click(EDIT);
    await fill(TEXT, "Mine");
    await click(SAVE);
    await until(() => !!document.querySelector('[data-testid="note-changed"]'));
    const changed = document.querySelector('[data-testid="note-changed"]');
    expect(changed?.textContent).toContain("The note changed while you were editing it");
    expect(changed?.querySelector("strong")?.textContent).toBe("own");
    expect(editor()?.value).toBe("Mine");
    // The text read first now differs from the note: it can be put back.
    await fill(TEXT, board.note.text);
    expect(document.querySelector<HTMLButtonElement>(SAVE)?.disabled).toBe(false);
  } finally {
    daemon.restore();
  }
});

domTest("a refused note shows the daemon's message and keeps the text, which cannot change while it is saved", file, async ({ render, click, fill, until }) => {
  const { RpcCallError } = await import("@/lib/rpc");
  const message = "operation 1 (set_note): a note holds at most 100 KB; nothing was changed";
  const answered = deferred<void>();
  const daemon = await boardDaemon(async () => board, async () => {
    await answered.promise;
    throw new RpcCallError("board.update", { code: 400, message });
  });
  try {
    const { BoardPanel } = await import("./BoardPanel");
    await render(<BoardPanel workspace={workspace} session={daemon.session} />);
    daemon.send({ type: "replayed" });
    await until(() => !!document.querySelector(EDIT));
    await click(EDIT);
    await fill(TEXT, "x".repeat(200_000));
    document.querySelector<HTMLButtonElement>(SAVE)?.focus();
    await click(SAVE);
    expect(editor()?.readOnly).toBe(true);
    expect(document.querySelector<HTMLButtonElement>('[data-testid="note-cancel"]')?.disabled).toBe(true);
    answered.resolve();
    await until(() => document.querySelector('[data-testid="note-error"]')?.textContent === `Could not save the note: ${message}`);
    expect(document.activeElement).toBe(editor());
  } finally {
    daemon.restore();
  }
});

domTest("the board updating live leaves the text being edited as it is", file, async ({ render, click, fill, until }) => {
  const daemon = await boardDaemon(async () => board, async () => board);
  try {
    const { BoardPanel } = await import("./BoardPanel");
    await render(<BoardPanel workspace={workspace} session={daemon.session} />);
    daemon.send({ type: "replayed" });
    await until(() => !!document.querySelector(EDIT));
    await click(EDIT);
    await fill(TEXT, "Mine");
    daemon.send({ type: "board_updated", board: { steps: board.steps.slice(0, 1), note: { text: "The agent's note", version: 4 } } });
    await until(() => steps().length === 1);
    expect(editor()?.value).toBe("Mine");
  } finally {
    daemon.restore();
  }
});

domTest("the text being edited, and its Save on its way, are kept while the tab is hidden", file, async ({ render, click, fill, until }) => {
  const answered = deferred<void>();
  const daemon = await boardDaemon(async () => board, async (params) => {
    await answered.promise;
    return { ...board, note: { text: noteOf(params), version: 4 } };
  });
  try {
    const { BoardPanel } = await import("./BoardPanel");
    await render(<BoardPanel workspace={workspace} session={daemon.session} />);
    daemon.send({ type: "replayed" });
    await until(() => !!document.querySelector(EDIT));
    await click(EDIT);
    await fill(TEXT, "Mine");
    await render(<div />);
    await render(<BoardPanel workspace={workspace} session={daemon.session} />);
    expect(editor()?.value).toBe("Mine");
    // Shown again, the tab does not take the focus.
    expect(document.activeElement).not.toBe(editor());
    await click(SAVE);
    await render(<div />);
    await render(<BoardPanel workspace={workspace} session={daemon.session} />);
    expect(editor()?.readOnly).toBe(true);
    answered.resolve();
    await until(() => !editor());
    expect(noteSection()?.querySelector("p")?.textContent).toBe("Mine");
  } finally {
    daemon.restore();
  }
});

domTest("an archived workspace's note, or a board that could not be read, offers no Edit", file, async ({ render, until }) => {
  const { RpcCallError } = await import("@/lib/rpc");
  let answer: Board | null = board;
  const daemon = await boardDaemon(async () => {
    if (!answer) throw new RpcCallError("board.get", { code: 503, message: "the Mac mini does not answer" });
    return answer;
  });
  try {
    const { BoardPanel } = await import("./BoardPanel");
    const archived: WorkspaceInfo = { ...workspace, state: "archived", archived_at: "2026-11-30T09:00:00Z" };
    await render(<BoardPanel workspace={archived} session={daemon.session} />);
    daemon.send({ type: "replayed" });
    await until(() => !!noteSection());
    expect(document.querySelector(EDIT)).toBeNull();
    answer = { steps: [], note: { text: "", version: 0 } };
    daemon.session.readBoard();
    await until(() => document.body.textContent === "No board yet: the agent starts one when the work spans several steps.");
    expect(document.querySelector("button")).toBeNull();
    answer = null;
    await render(<BoardPanel workspace={workspace} session={daemon.session} />);
    daemon.session.readBoard();
    await until(() => document.body.textContent?.includes("Could not read the board") === true);
    expect(document.querySelector(EDIT)).toBeNull();
  } finally {
    daemon.restore();
  }
});
