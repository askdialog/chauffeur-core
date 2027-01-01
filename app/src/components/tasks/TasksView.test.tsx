import { expect, spyOn } from "bun:test";
import type { Board, BoardUpdateParams, WorkspaceInfo } from "@chauffeur/protocol";
import { plannedText } from "@/lib/board";
import type { WorkspaceSession } from "@/state/session";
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

const EMPTY =
  "Nothing here yetThe work of this workspace's agents shows here by itself: child workspaces, delegated chats, subagents, and the pull requests to review. What waits for you comes first, and you answer it here.";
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

/** What renders a workspace's Tasks view, its folded groups open unless `folded`. */
async function tasksView(folded = false) {
  const { TasksProvider } = await import("./TasksProvider");
  const { TasksView } = await import("./TasksView");
  const { useOpenGroups } = await import("@/state/tasksView");
  if (!folded) useOpenGroups.setState({ ws: { next: true, done: true, note: true } });
  return (shown: WorkspaceInfo, session: WorkspaceSession) => (
    <TasksProvider workspace={shown} session={session}>
      <TasksView workspace={shown} session={session} />
    </TasksProvider>
  );
}

const steps = () => [...document.querySelectorAll("[data-step]")].map((row) => [row.getAttribute("data-status"), row.textContent]);
const statusOf = (step: string) => document.querySelector(`[data-step="${step}"]`)?.getAttribute("data-status");
/** The operations of each `board.update` the view sent, in order. */
const sent = (daemon: { updates: () => BoardUpdateParams[] }) => daemon.updates().map((params) => params.ops);
const answered = (change: (steps: Board["steps"]) => Board["steps"]): Board => ({ ...board, steps: change(board.steps) });
const key = (selector: string, key: string) => {
  const target = document.querySelector(selector);
  if (!target) throw new Error(`Missing: ${selector}`);
  target.dispatchEvent(new window.KeyboardEvent("keydown", { key, bubbles: true }));
};
const menuItem = (label: string) =>
  [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find((item) => item.textContent?.trim() === label);

domTest("the view waits for the board, then shows its steps to come in order, those done after, and its note", file, async ({ render, until }) => {
  const daemon = await boardDaemon(async () => board);
  try {
    const view = await tasksView();
    await render(view(workspace, daemon.session));
    expect(document.querySelector('[data-testid="board-loading"]')).not.toBeNull();
    daemon.send({ type: "replayed" });
    await until(() => steps().length === 4);
    expect(document.querySelector('[data-testid="board-loading"]')).toBeNull();
    // With its year once that is over.
    const planned = plannedText("2026-12-02", new Date());
    expect(steps()).toEqual([
      ["in_progress", `In progress: Test on stagingIn progress · Planned ${planned}`],
      ["blocked", "Blocked: <b>Wait</b> for the reviewBlocked"],
      ["pending", "Pending: Ship ticket 2"],
      ["done", expect.stringMatching(/^Done: Ship ticket 1Done .+$/)],
    ]);
    expect([...document.querySelectorAll('section[aria-label="Next"] [data-step]')].map((row) => row.getAttribute("data-step"))).toEqual(["s2", "s3", "s4"]);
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

domTest("an image of the note is loaded from the workspace's folder", file, async ({ render, until }) => {
  const daemon = await boardDaemon(async () => ({ ...board, note: { text: "![Shot](.chauffeur/shots/a.png)", version: 3 } }));
  const { client } = await import("@/state/app");
  const url = spyOn(client, "httpUrl").mockImplementation((route) => `http://daemon.test${route}?token=test`);
  try {
    const view = await tasksView();
    await render(view(workspace, daemon.session));
    daemon.send({ type: "replayed" });
    await until(() => !!document.querySelector('section[aria-label="Note"] img'));
    expect(document.querySelector('section[aria-label="Note"] img')?.getAttribute("src")).toBe(
      "http://daemon.test/images/ws?token=test&path=.chauffeur%2Fshots%2Fa.png",
    );
  } finally {
    url.mockRestore();
    daemon.restore();
  }
});

domTest("an empty view says what will show there, and Add a note writes the board's first note", file, async ({ render, click, fill, until }) => {
  const empty: Board = { steps: [], note: { text: "", version: 0 } };
  const daemon = await boardDaemon(async () => empty, async (params) => ({ ...empty, note: { text: noteOf(params), version: 1 } }));
  try {
    const view = await tasksView(true);
    await render(view(workspace, daemon.session));
    daemon.send({ type: "replayed" });
    await until(() => document.body.textContent === `${EMPTY} Add step Add a note`);
    await click(EDIT);
    expect(editor()?.value).toBe("");
    await fill(TEXT, "Staging is *down* until Monday.");
    await click(SAVE);
    await until(() => !editor());
    expect(daemon.updates()).toEqual([{ workspace: "ws", ops: [{ op: "set_note", text: "Staging is *down* until Monday.", version: 0 }] }]);
    // Written, it is there to read: its group does not fold on it.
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
    const view = await tasksView();
    await render(view(workspace, daemon.session));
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
    const view = await tasksView();
    await render(view(workspace, daemon.session));
    daemon.send({ type: "replayed" });
    await until(() => statusOf("s2") === "in_progress");
    const done = board.steps.map((step) => (step.id === "s2" ? { ...step, status: "done" as const, done_at: "2026-11-30T09:30:00Z" } : step));
    daemon.send({ type: "board_updated", board: { ...board, steps: done } });
    await until(() => statusOf("s2") === "done");
    // Out of the steps to come, and first of those done.
    expect(steps().map(([status]) => status)).toEqual(["blocked", "pending", "done", "done"]);
    expect(daemon.reads()).toBe(1);
  } finally {
    daemon.restore();
  }
});

domTest("the note's Edit opens its markdown, and Save sends it at the version read and shows it rendered", file, async ({ render, click, fill, until }) => {
  const daemon = await boardDaemon(async () => board, async (params) => ({ ...board, note: { text: noteOf(params), version: 4 } }));
  try {
    const view = await tasksView();
    await render(view(workspace, daemon.session));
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
    const view = await tasksView();
    await render(view(workspace, daemon.session));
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
    const view = await tasksView();
    await render(view(workspace, daemon.session));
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
    const view = await tasksView();
    await render(view(workspace, daemon.session));
    daemon.send({ type: "replayed" });
    await until(() => !!document.querySelector(EDIT));
    await click(EDIT);
    await fill(TEXT, "x".repeat(200_000));
    document.querySelector<HTMLButtonElement>(SAVE)?.focus();
    await click(SAVE);
    expect(editor()?.readOnly).toBe(true);
    expect(document.querySelector<HTMLButtonElement>('[data-testid="note-cancel"]')?.disabled).toBe(true);
    answered.resolve();
    await until(() => document.querySelector('[data-testid="note-error"]')?.textContent === "Could not save the note: a note holds at most 100 KB; nothing was changed");
    expect(document.activeElement).toBe(editor());
  } finally {
    daemon.restore();
  }
});

domTest("the board updating live leaves the text being edited as it is", file, async ({ render, click, fill, until }) => {
  const daemon = await boardDaemon(async () => board, async () => board);
  try {
    const view = await tasksView();
    await render(view(workspace, daemon.session));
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

domTest("the text being edited, and its Save on its way, are kept while the view is hidden", file, async ({ render, click, fill, until }) => {
  const answered = deferred<void>();
  const daemon = await boardDaemon(async () => board, async (params) => {
    await answered.promise;
    return { ...board, note: { text: noteOf(params), version: 4 } };
  });
  try {
    const view = await tasksView();
    await render(view(workspace, daemon.session));
    daemon.send({ type: "replayed" });
    await until(() => !!document.querySelector(EDIT));
    await click(EDIT);
    await fill(TEXT, "Mine");
    await render(<div />);
    await render(view(workspace, daemon.session));
    expect(editor()?.value).toBe("Mine");
    // Shown again, the view does not take the focus.
    expect(document.activeElement).not.toBe(editor());
    await click(SAVE);
    await render(<div />);
    await render(view(workspace, daemon.session));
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
    const view = await tasksView();
    const archived: WorkspaceInfo = { ...workspace, state: "archived", archived_at: "2026-11-30T09:00:00Z" };
    await render(view(archived, daemon.session));
    daemon.send({ type: "replayed" });
    await until(() => !!noteSection());
    expect(document.querySelector(EDIT)).toBeNull();
    answer = { steps: [], note: { text: "", version: 0 } };
    daemon.session.readBoard();
    await until(() => document.body.textContent === "This workspace is archived: restore it to change its steps and note.Nothing here");
    expect(document.querySelector("button")).toBeNull();
    answer = null;
    await render(view(workspace, daemon.session));
    daemon.session.readBoard();
    await until(() => document.body.textContent?.includes("Could not read the board") === true);
    expect(document.querySelector(EDIT)).toBeNull();
  } finally {
    daemon.restore();
  }
});

domTest("a step's checkbox marks it done or pending, and the view shows the board board.update answers", file, async ({ render, click, until }) => {
  const daemon = await boardDaemon(async () => board, async ({ ops: [op] }) =>
    answered((steps) => steps.map((step) => (op.op === "set_status" && step.id === op.id ? { ...step, status: op.status } : step))));
  try {
    const view = await tasksView();
    await render(view(workspace, daemon.session));
    daemon.send({ type: "replayed" });
    await until(() => steps().length === 4);
    expect(document.querySelector('[data-step="s1"] [role="checkbox"]')?.getAttribute("aria-checked")).toBe("true");
    expect(document.querySelector('[data-step="s3"] [role="checkbox"]')?.getAttribute("aria-checked")).toBe("false");
    await click('[data-step="s4"] [role="checkbox"]');
    await until(() => steps()[3]?.[0] === "done");
    expect(sent(daemon)).toEqual([[{ op: "set_status", id: "s4", status: "done" }]]);
  } finally {
    daemon.restore();
  }
});

domTest("a step's menu sets any status, moves it up or down and removes it", file, async ({ render, click, until }) => {
  const daemon = await boardDaemon(async () => board, async () => board);
  try {
    const view = await tasksView();
    const { act } = await import("react");
    await render(view(workspace, daemon.session));
    daemon.send({ type: "replayed" });
    await until(() => steps().length === 4);
    const choose = async (step: string, label: string) => {
      await click(`[data-step="${step}"] [data-step-menu]`);
      const item = menuItem(label);
      if (!item) throw new Error(`No menu item ${label}`);
      expect(item.getAttribute("aria-disabled")).toBeNull();
      await act(async () => item.click());
    };
    await choose("s4", "Blocked");
    // The status it already has changes nothing.
    await choose("s3", "Blocked");
    await choose("s4", "In progress");
    await choose("s3", "Move up");
    await choose("s2", "Move down");
    await choose("s3", "Delete");
    // Done, a step no longer has a place among those to come: it is put back there, or removed.
    await choose("s1", "Pending");
    expect(sent(daemon)).toEqual([
      [{ op: "set_status", id: "s4", status: "blocked" }],
      [{ op: "set_status", id: "s4", status: "in_progress" }],
      [{ op: "move", id: "s3", position: 1 }],
      [{ op: "move", id: "s2", position: 2 }],
      [{ op: "remove", id: "s3" }],
      [{ op: "set_status", id: "s1", status: "pending" }],
    ]);
    // The first step to come cannot go up, the last cannot go down; the step's status is marked as current.
    await click('[data-step="s2"] [data-step-menu]');
    expect(menuItem("Move up")?.getAttribute("aria-disabled")).toBe("true");
    expect(menuItem("In progress")?.getAttribute("aria-current")).toBe("true");
    await click('[data-step="s2"] [data-step-menu]');
    await click('[data-step="s1"] [data-step-menu]');
    expect(menuItem("Done")?.getAttribute("aria-current")).toBe("true");
    expect(menuItem("Move up") ?? menuItem("Move down")).toBeUndefined();
  } finally {
    daemon.restore();
  }
});

domTest("dropping a dragged step on another puts it at that step's place", file, async ({ render, until }) => {
  const daemon = await boardDaemon(async () => board, async () => board);
  try {
    const view = await tasksView();
    await render(view(workspace, daemon.session));
    daemon.send({ type: "replayed" });
    await until(() => steps().length === 4);
    const { act } = await import("react");
    const fire = async (step: string, type: string) => {
      await act(async () => {
        document.querySelector(`[data-step="${step}"]`)?.dispatchEvent(new window.Event(type, { bubbles: true, cancelable: true }));
      });
    };
    await fire("s4", "dragstart");
    await fire("s2", "dragover");
    await fire("s2", "drop");
    await until(() => daemon.updates().length === 1);
    expect(sent(daemon)).toEqual([[{ op: "move", id: "s4", position: 1 }]]);
  } finally {
    daemon.restore();
  }
});

domTest("a step's text and planned day are edited in place: Enter saves, Escape cancels, a live update keeps the text typed", file, async ({ render, click, fill, until }) => {
  const daemon = await boardDaemon(async () => board, async () =>
    answered((steps) => steps.map((step) => (step.id === "s2" ? { ...step, text: "Test on prod", planned_on: undefined } : step))));
  try {
    const view = await tasksView();
    await render(view(workspace, daemon.session));
    daemon.send({ type: "replayed" });
    await until(() => steps().length === 4);
    // Escape leaves the step as it was.
    await click('[data-step="s2"] [data-step-text]');
    await fill('[data-step="s2"] [aria-label="Step text"]', "Something else");
    key('[data-step="s2"] [aria-label="Step text"]', "Escape");
    await until(() => !document.querySelector('[aria-label="Step text"]'));
    expect(document.querySelector('[data-step="s2"]')?.textContent).toContain("Test on staging");
    // The editor opens on the step as it is; an agent's change meanwhile does not touch what is typed.
    await click('[data-step="s2"] [data-step-text]');
    expect(document.querySelector<HTMLInputElement>('input[aria-label="Planned day"]')?.value).toBe("2026-12-02");
    await fill('[data-step="s2"] [aria-label="Step text"]', "Test on prod");
    await fill('[data-step="s2"] input[aria-label="Planned day"]', "");
    daemon.send({ type: "board_updated", board: answered((steps) => steps.map((step) => (step.id === "s2" ? { ...step, text: "Agent's text" } : step))) });
    await until(() => {
      const load = daemon.session.state.board;
      return load.status === "ready" && load.board.steps[1]?.text === "Agent's text" && !!document.querySelector('[data-testid="step-changed"]');
    });
    expect(document.querySelector<HTMLInputElement>('[aria-label="Step text"]')?.value).toBe("Test on prod");
    key('[data-step="s2"] [aria-label="Step text"]', "Enter");
    await until(() => !document.querySelector('[aria-label="Step text"]'));
    expect(sent(daemon)).toEqual([[{ op: "edit", id: "s2", text: "Test on prod", planned_on: "" }]]);
    expect(document.querySelector('[data-step="s2"]')?.textContent).toContain("Test on prod");
    expect(document.querySelector('[data-step="s2"]')?.textContent).not.toContain("Planned");
    // Only what the user changed is sent: an agent's new text, come while the day was set, is kept.
    await click('[data-step="s4"] [data-step-text]');
    daemon.send({ type: "board_updated", board: answered((steps) => steps.map((step) => (step.id === "s4" ? { ...step, text: "Ship ticket 2 and 3" } : step))) });
    await until(() => {
      const load = daemon.session.state.board;
      return load.status === "ready" && load.board.steps[3]?.text === "Ship ticket 2 and 3";
    });
    await fill('[data-step="s4"] input[aria-label="Planned day"]', "2026-12-04");
    key('[data-step="s4"] input[aria-label="Planned day"]', "Enter");
    await until(() => daemon.updates().length === 2);
    expect(sent(daemon)[1]).toEqual([{ op: "edit", id: "s4", planned_on: "2026-12-04" }]);
  } finally {
    daemon.restore();
  }
});

const FIELD = '[aria-label="Step text"]';
const field = () => document.querySelector<HTMLTextAreaElement>(FIELD);
const groupOf = (step: string) => document.querySelector(`[data-step="${step}"]`)?.closest("section")?.getAttribute("aria-label");
const stepNow = (id: string, changed: Partial<Board["steps"][number]>) => answered((steps) => steps.map((step) => (step.id === id ? { ...step, ...changed } : step)));
const editorSays = () => document.querySelector('[data-testid="step-changed"]')?.textContent ?? null;

domTest("a step finished by an agent while it is edited keeps its field, its place and what is typed; saved, it joins those done", file, async ({ render, click, fill, until }) => {
  const daemon = await boardDaemon(async () => board, async () => stepNow("s4", { text: "Ship ticket 2 and 3", status: "done", done_at: "2026-11-30T10:00:00Z" }));
  try {
    const view = await tasksView();
    await render(view(workspace, daemon.session));
    daemon.send({ type: "replayed" });
    await until(() => steps().length === 4);
    await click('[data-step="s4"] [data-step-text]');
    await fill(FIELD, "Ship ticket 2 and 3");
    const typing = field();
    daemon.send({ type: "board_updated", board: stepNow("s4", { status: "done", done_at: "2026-11-30T10:00:00Z" }) });
    await until(() => statusOf("s4") === "done");
    expect([field() === typing, document.activeElement === typing, field()?.value, groupOf("s4")]).toEqual([true, true, "Ship ticket 2 and 3", "Next"]);
    key(FIELD, "Enter");
    await until(() => !field());
    expect(sent(daemon)).toEqual([[{ op: "edit", id: "s4", text: "Ship ticket 2 and 3" }]]);
    expect(groupOf("s4")).toBe("Done");
    // The other way: one done, put back to do.
    await click('[data-step="s1"] [data-step-text]');
    daemon.send({ type: "board_updated", board: stepNow("s1", { status: "pending", done_at: undefined }) });
    await until(() => statusOf("s1") === "pending");
    expect([!!field(), groupOf("s1")]).toEqual([true, "Done"]);
    key(FIELD, "Escape");
    await until(() => groupOf("s1") === "Next");
  } finally {
    daemon.restore();
  }
});

domTest("a field another changed while the user edits it is told, with what it now reads; one they left alone shows it", file, async ({ render, click, fill, until }) => {
  const daemon = await boardDaemon(async () => board, async () => board);
  try {
    const view = await tasksView();
    await render(view(workspace, daemon.session));
    daemon.send({ type: "replayed" });
    await until(() => steps().length === 4);
    await click('[data-step="s2"] [data-step-text]');
    await fill('[data-step="s2"] input[aria-label="Planned day"]', "2026-12-04");
    daemon.send({ type: "board_updated", board: stepNow("s2", { text: "Test on prod" }) });
    await until(() => field()?.value === "Test on prod");
    await fill(FIELD, "Test on both");
    // They typed over it, having it in front of them.
    expect(editorSays()).toBeNull();
    daemon.send({ type: "board_updated", board: stepNow("s2", { text: "Test on prod, then roll out", planned_on: undefined }) });
    await until(() => editorSays() !== null);
    expect(field()?.value).toBe("Test on both");
    expect(editorSays()).toBe("Changed meanwhile: it now reads “Test on prod, then roll out” and has no planned day. Save replaces that with yours.");
    key(FIELD, "Enter");
    await until(() => !field());
    expect(sent(daemon)).toEqual([[{ op: "edit", id: "s2", text: "Test on both", planned_on: "2026-12-04" }]]);
  } finally {
    daemon.restore();
  }
});

domTest("a step removed while it is edited keeps what is typed, and Save adds it again where it was", file, async ({ render, click, fill, until }) => {
  const daemon = await boardDaemon(async () => board, async () => board);
  try {
    const view = await tasksView();
    await render(view(workspace, daemon.session));
    daemon.send({ type: "replayed" });
    await until(() => steps().length === 4);
    await click('[data-step="s3"] [data-step-text]');
    await fill(FIELD, "Wait for both reviews");
    const typing = field();
    daemon.send({ type: "board_updated", board: answered((steps) => steps.filter((step) => step.id !== "s3")) });
    await until(() => editorSays() !== null);
    expect(editorSays()).toBe("Removed from the board meanwhile: Save adds it again.");
    expect([field() === typing, document.activeElement === typing]).toEqual([true, true]);
    // Nothing else can be done to a step that is no longer there.
    expect(document.querySelector('[data-step="s3"] [role="checkbox"], [data-step="s3"] [data-step-menu]')).toBeNull();
    key(FIELD, "Enter");
    await until(() => !field());
    expect(sent(daemon)).toEqual([[{ op: "add", text: "Wait for both reviews", position: 2 }]]);
  } finally {
    daemon.restore();
  }
});

domTest("a step being edited, its Save refused included, is kept while the view is hidden or its group folded, and does not take the focus back", file, async ({ render, click, fill, until }) => {
  const { RpcCallError } = await import("@/lib/rpc");
  const refusal = deferred<void>();
  const daemon = await boardDaemon(async () => board, async () => {
    await refusal.promise;
    throw new RpcCallError("board.update", { code: 400, message: "operation 1 (edit): a step holds at most 500 characters; nothing was changed" });
  });
  try {
    const view = await tasksView();
    await render(view(workspace, daemon.session));
    daemon.send({ type: "replayed" });
    await until(() => steps().length === 4);
    await click('[data-step="s4"] [data-step-text]');
    await fill(FIELD, "Ship ticket 2 and 3");
    await click('[data-group="next"] [data-heading]');
    expect(field()).toBeNull();
    await click('[data-group="next"] [data-heading]');
    expect([field()?.value, document.activeElement === field()]).toEqual(["Ship ticket 2 and 3", false]);
    key(FIELD, "Enter");
    await until(() => field()?.readOnly === true);
    await render(<div />);
    refusal.resolve();
    await until(() => daemon.reads() === 2);
    await render(view(workspace, daemon.session));
    await until(() => !!document.querySelector('[data-step="s4"] [role="alert"]'));
    expect(document.querySelector('[data-step="s4"] [role="alert"]')?.textContent).toBe("Could not save the step: a step holds at most 500 characters; nothing was changed");
    expect([field()?.value, field()?.readOnly, document.activeElement === field()]).toEqual(["Ship ticket 2 and 3", false, false]);
  } finally {
    daemon.restore();
  }
});

domTest("a refused change shows the daemon's message by the step and the board as it is now", file, async ({ render, click, fill, until }) => {
  const { RpcCallError } = await import("@/lib/rpc");
  let now = board;
  const daemon = await boardDaemon(async () => now, async ({ ops: [op] }) => {
    if (op.op === "edit") throw new RpcCallError("board.update", { code: 400, message: "operation 1 (edit): a step's text is empty; nothing was changed" });
    // Another chat removed the step meanwhile.
    now = answered((steps) => steps.filter((step) => step.id !== "s3"));
    throw new RpcCallError("board.update", { code: 400, message: "operation 1 (set_status): the board has no step s3; nothing was changed" });
  });
  try {
    const view = await tasksView();
    await render(view(workspace, daemon.session));
    daemon.send({ type: "replayed" });
    await until(() => steps().length === 4);
    // An emptied text: refused, the editor kept open with what was typed.
    await click('[data-step="s2"] [data-step-text]');
    await fill('[data-step="s2"] [aria-label="Step text"]', " ");
    key('[data-step="s2"] [aria-label="Step text"]', "Enter");
    await until(() => !!document.querySelector('[data-step="s2"] [role="alert"]'));
    expect(document.querySelector('[data-step="s2"] [role="alert"]')?.textContent).toBe("Could not save the step: a step's text is empty; nothing was changed");
    expect(document.querySelector<HTMLInputElement>('[data-step="s2"] [aria-label="Step text"]')?.value).toBe(" ");
    key('[data-step="s2"] [aria-label="Step text"]', "Escape");
    // A step gone meanwhile: its message stays in view, the board read again without it.
    await click('[data-step="s3"] [role="checkbox"]');
    await until(() => steps().length === 3);
    expect(document.querySelector('[data-testid="tasks-view"] [role="alert"]')?.textContent).toBe("Could not change the step's status: the board has no step s3; nothing was changed");
  } finally {
    daemon.restore();
  }
});

domTest("Add step adds one at the end, also from the empty view, its field open for the next one", file, async ({ render, click, fill, until }) => {
  let now: Board = { steps: [], note: { text: "", version: 0 } };
  const daemon = await boardDaemon(async () => now, async ({ ops: [op] }) => {
    if (op.op !== "add") throw new Error("not an add");
    now = { ...now, steps: [...now.steps, { id: `s${now.steps.length + 1}`, text: op.text, status: "pending", created_at: "2026-11-30T10:00:00Z" }] };
    return now;
  });
  try {
    const view = await tasksView(true);
    await render(view(workspace, daemon.session));
    daemon.send({ type: "replayed" });
    await until(() => document.body.textContent?.includes(EMPTY) === true);
    await click('[data-testid="board-add-step"]');
    // Nothing to add yet.
    key('input[aria-label="New step"]', "Enter");
    await fill('input[aria-label="New step"]', "Ship ticket 1");
    key('input[aria-label="New step"]', "Enter");
    await until(() => steps().length === 1);
    // The field stays open and in use, empty, for the next step, though the view is laid out anew around it.
    expect(document.querySelector<HTMLInputElement>('input[aria-label="New step"]')?.value).toBe("");
    expect(document.activeElement).toBe(document.querySelector('input[aria-label="New step"]'));
    await fill('input[aria-label="New step"]', "Test on staging");
    key('input[aria-label="New step"]', "Enter");
    await until(() => steps().length === 2);
    expect(sent(daemon)).toEqual([[{ op: "add", text: "Ship ticket 1" }], [{ op: "add", text: "Test on staging" }]]);
    key('input[aria-label="New step"]', "Escape");
    await until(() => !document.querySelector('input[aria-label="New step"]'));
  } finally {
    daemon.restore();
  }
});

domTest("an archived workspace's board is read-only and says to restore the workspace to change it", file, async ({ render, click, until }) => {
  const daemon = await boardDaemon(async () => board);
  try {
    const view = await tasksView();
    await render(view({ ...workspace, state: "archived" }, daemon.session));
    daemon.send({ type: "replayed" });
    await until(() => steps().length === 4);
    expect(document.querySelector('[data-testid="board-locked"]')).not.toBeNull();
    expect(document.querySelector('[role="checkbox"], [data-step-menu], [data-step-text], [data-testid="board-add-step"]')).toBeNull();
    expect(document.querySelector('[draggable="true"]')).toBeNull();
    await click('[data-step="s4"] span');
    expect(sent(daemon)).toEqual([]);
  } finally {
    daemon.restore();
  }
});

domTest("a moved workspace's board is read-only while its machine does not answer", file, async ({ render, until }) => {
  const daemon = await boardDaemon(async () => board);
  try {
    const view = await tasksView();
    await render(view({ ...workspace, moved_to: "worker-1" }, daemon.session));
    daemon.send({ type: "replayed" });
    await until(() => !!document.querySelector('[role="checkbox"]'));
    daemon.send({ type: "relay", machine: "worker-1", connected: false, error: "no route" });
    await until(() => !!document.querySelector('[data-testid="board-locked"]'));
    expect(document.querySelector('[role="checkbox"], [data-step-menu], [data-testid="board-add-step"]')).toBeNull();
  } finally {
    daemon.restore();
  }
});

domTest("while a step's Save is on its way, its editor is read as sent and a second Enter sends nothing", file, async ({ render, click, fill, until }) => {
  const answer = deferred<Board>();
  const daemon = await boardDaemon(async () => board, () => answer.promise);
  try {
    const view = await tasksView();
    await render(view(workspace, daemon.session));
    daemon.send({ type: "replayed" });
    await until(() => steps().length === 4);
    await click('[data-step="s4"] [data-step-text]');
    await fill('[data-step="s4"] [aria-label="Step text"]', "Ship ticket 2 and 3");
    key('[data-step="s4"] [aria-label="Step text"]', "Enter");
    await until(() => document.querySelector<HTMLTextAreaElement>('[aria-label="Step text"]')?.readOnly === true);
    key('[data-step="s4"] [aria-label="Step text"]', "Enter");
    key('[data-step="s4"] [aria-label="Step text"]', "Escape");
    expect(sent(daemon)).toEqual([[{ op: "edit", id: "s4", text: "Ship ticket 2 and 3" }]]);
    expect(document.querySelector('[aria-label="Step text"]')).not.toBeNull();
    answer.resolve(answered((steps) => steps.map((step) => (step.id === "s4" ? { ...step, text: "Ship ticket 2 and 3" } : step))));
    await until(() => !document.querySelector('[aria-label="Step text"]'));
  } finally {
    daemon.restore();
  }
});

domTest("a note being edited when the workspace is archived stays to be read, and cannot be saved", file, async ({ render, click, fill, until }) => {
  const daemon = await boardDaemon(async () => board, async () => board);
  try {
    const view = await tasksView();
    await render(view(workspace, daemon.session));
    daemon.send({ type: "replayed" });
    await until(() => !!document.querySelector(EDIT));
    await click(EDIT);
    await fill(TEXT, "Mine");
    await render(view({ ...workspace, state: "archived" }, daemon.session));
    await until(() => !!document.querySelector('[data-testid="board-locked"]'));
    expect(editor()?.value).toBe("Mine");
    expect(editor()?.readOnly).toBe(true);
    expect(document.querySelector<HTMLButtonElement>(SAVE)?.disabled).toBe(true);
    expect(daemon.updates()).toEqual([]);
  } finally {
    daemon.restore();
  }
});

domTest("a refused change whose board then cannot be read still says why it was refused", file, async ({ render, click, until }) => {
  const { RpcCallError } = await import("@/lib/rpc");
  let reads = 0;
  const daemon = await boardDaemon(
    async () => {
      reads += 1;
      if (reads > 1) throw new RpcCallError("board.get", { code: 409, message: "cloud-1 does not answer" });
      return board;
    },
    async () => {
      throw new RpcCallError("board.update", { code: 409, message: "cloud-1 does not answer" });
    },
  );
  try {
    const view = await tasksView();
    await render(view(workspace, daemon.session));
    daemon.send({ type: "replayed" });
    await until(() => steps().length === 4);
    await click('[data-step="s4"] [role="checkbox"]');
    await until(() => document.body.textContent?.includes("Could not read the board") === true);
    expect(document.querySelector('[role="alert"]')?.textContent).toBe("Could not change the step's status: cloud-1 does not answer");
  } finally {
    daemon.restore();
  }
});

domTest("Add step closed while its add is on its way still says why it was refused, and gives the text back", file, async ({ render, click, fill, until }) => {
  const { RpcCallError } = await import("@/lib/rpc");
  let refuse!: (error: unknown) => void;
  const answer = new Promise<Board>((_, reject) => {
    refuse = reject;
  });
  const daemon = await boardDaemon(async () => board, () => answer);
  try {
    const view = await tasksView();
    await render(view(workspace, daemon.session));
    daemon.send({ type: "replayed" });
    await until(() => steps().length === 4);
    await click('[data-testid="board-add-step"]');
    await fill('input[aria-label="New step"]', "Ship ticket 3");
    key('input[aria-label="New step"]', "Enter");
    key('input[aria-label="New step"]', "Escape");
    await until(() => !document.querySelector('input[aria-label="New step"]'));
    refuse(new RpcCallError("board.update", { code: 400, message: "operation 1 (add): a board holds at most 200 steps; nothing was changed" }));
    await until(() => !!document.querySelector('[role="alert"]'));
    expect(document.querySelector('[role="alert"]')?.textContent).toBe("Could not add the step: a board holds at most 200 steps; nothing was changed");
    await click('[data-testid="board-add-step"]');
    expect(document.querySelector<HTMLInputElement>('input[aria-label="New step"]')?.value).toBe("Ship ticket 3");
  } finally {
    daemon.restore();
  }
});
