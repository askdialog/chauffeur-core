import { expect } from "bun:test";
import type { Board, ChatEvent, ChatInfo, PrInfo, WorkspaceInfo } from "@chauffeur/protocol";
import { boardDaemon } from "@/test/boardDaemon";
import { deferred, domTest } from "@/test/dom";
import { stackLines } from "@/test/layout";

const file = import.meta.path;
const at = (minute: number) => `2026-12-27T10:${String(minute).padStart(2, "0")}:00Z`;

const workspace = (id: string, fields: Partial<WorkspaceInfo> = {}): WorkspaceInfo => ({
  id, slug: id, title: null, path: `/tmp/${id}`, branch: id, parent_id: null,
  state: "ready", activity: "idle", explore: false, weekly_review: false, tickets: [], port_base: 0, port_count: 0,
  created_at: at(0), archived_at: null, last_error: null, unread: false,
  pinned: false, position: 0, running_tasks: 0, section_id: null, section: null, worktrees: [], ...fields,
});
const own = workspace("ws");
const chat = (id: string, fields: Partial<ChatInfo> = {}): ChatInfo => ({
  id, workspace_id: "ws", agent: "claude", model: null, effort: null, fast: false, ultracode: false, permission_mode: "auto",
  title: null, status: "idle", agent_session_id: "session", created_at: at(0), running_tasks: 0, closed: false,
  last_activity_at: at(5), mcp_servers: [], kind: "chat", ...fields,
});
const permission = (request_id: string, command: string): ChatEvent => ({ type: "permission_request", request_id, tool_name: "Bash", input: { command }, title: null });

type Scene = {
  workspaces?: WorkspaceInfo[];
  chats?: ChatInfo[];
  board?: Board;
  prs?: Record<string, PrInfo[]>;
  /** What the daemon answers, by method. */
  answers?: Record<string, (params: Record<string, unknown>) => unknown>;
};

/** The Tasks view of the workspace `ws`, on what the app would know of it. */
async function scene({ workspaces = [], chats = [chat("main")], board = { steps: [], note: { text: "", version: 0 } }, prs = {}, answers = {} }: Scene) {
  stackLines();
  const daemon = await boardDaemon(async () => board, undefined, (method, params) => (method === "chat.list" && !answers[method] ? { chats: [] } : answers[method]?.(params)));
  const { useApp } = await import("@/state/app");
  const { useWorkspacePrs } = await import("@/state/workspacePrs");
  const { TasksProvider } = await import("./TasksProvider");
  const { TasksView } = await import("./TasksView");
  useApp.setState({ workspaces: Object.fromEntries([own, ...workspaces].map((w) => [w.id, w])), chats: Object.fromEntries(chats.map((c) => [c.id, c])), selectedId: "ws", selectedChat: { ws: "main" } });
  useWorkspacePrs.setState(prs);
  daemon.send({ type: "replayed" });
  return {
    ...daemon,
    useApp,
    view: <TasksProvider workspace={own} session={daemon.session}><TasksView workspace={own} session={daemon.session} /></TasksProvider>,
  };
}

/** Two delegated chats, each asking to run a command: `pay` first. */
async function twoPermissions(answers: Scene["answers"] = {}) {
  const asking = { parent_chat: "main", status: "needs_input" as const };
  const shown = await scene({ chats: [chat("main"), chat("pay", { title: "Pay in 3 parts", agent: "codex", ...asking }), chat("audit", { title: "Security review", ...asking })], answers });
  shown.chat("pay", permission("p1", "make seed-orders ENV=staging COUNT=200\n  --verbose"), at(1));
  shown.chat("audit", permission("p2", "rm -rf build"), at(2));
  for (const id of ["pay", "audit"]) shown.chat(id, { type: "status_changed", status: "needs_input" });
  return shown;
}

const cards = () => [...document.querySelectorAll<HTMLElement>('[data-group="waiting"] article')];
const names = () => cards().map((card) => card.getAttribute("aria-label"));
const button = (within: Element | undefined | null, label: string) => [...(within?.querySelectorAll("button") ?? [])].find((b) => b.textContent?.trim() === label || b.title === label);
/** What has the focus, in words. */
const focused = () => document.activeElement?.getAttribute("data-testid") ?? document.activeElement?.textContent;

/** A press of the mouse as a browser gives it: the focus moves on the way down, unless that is refused. */
async function press(target: HTMLElement | null | undefined) {
  const { act } = await import("react");
  if (!target) throw new Error("Nothing to press");
  await act(async () => {
    const event = (type: string) => new window.MouseEvent(type, { bubbles: true, cancelable: true, detail: 1 });
    if (target.dispatchEvent(event("mousedown"))) target.focus();
    target.dispatchEvent(event("mouseup"));
    target.dispatchEvent(event("click"));
  });
}

/** Time for the user to see what just came or moved. */
let later = 0;
const now = Date.now;
Date.now = () => now() + later;
const wait = () => void (later += 1000);

domTest("a permission shows the whole command before its buttons, with what asks it, its agent and since when", file, async ({ render, until }) => {
  const { view, restore } = await twoPermissions();
  try {
    await render(view);
    await until(() => cards().length === 2);
    expect(names()).toEqual(["Pay in 3 parts", "Security review"]);
    const said = cards()[0].textContent ?? "";
    expect(said).toContain("Delegated chat");
    expect(said).toContain("Codex");
    expect(said).toContain("ago");
    const command = said.indexOf("make seed-orders ENV=staging COUNT=200\n  --verbose");
    expect(command).toBeGreaterThan(-1);
    expect(said.indexOf("Always allow")).toBeGreaterThan(command);
  } finally {
    restore();
  }
});

domTest("an answer goes to the request's own chat; its card leaves, and neither the focus nor a second press reaches the next one's Allow", file, async ({ render, until }) => {
  const { view, calls, restore } = await twoPermissions();
  try {
    await render(view);
    await until(() => cards().length === 2);
    // A card that just came was not read: a press on its way was for what was there.
    await press(button(cards()[0], "Allow"));
    expect([calls("chat.respond"), focused() === "Allow"]).toEqual([[], false]);
    wait();
    await press(button(cards()[0], "Allow"));
    await until(() => cards().length === 1);
    expect(names()).toEqual(["Security review"]);
    expect(calls("chat.respond")).toEqual([{ chat: "pay", request_id: "p1", response: { type: "allow", always: false } }]);
    expect(focused()).toBe("Waiting for you1");
    expect(document.querySelector('[data-testid="tasks-view"] [role="status"]')?.textContent).toBe("Answer sent to Pay in 3 parts");
    // The double click's second press, on what came under the pointer.
    await press(button(cards()[0], "Allow"));
    expect(focused()).toBe("Waiting for you1");
    expect(calls("chat.respond")).toHaveLength(1);
    // Later, it is meant.
    wait();
    await press(button(cards()[0], "Allow"));
    await until(() => cards().length === 0);
    expect(calls("chat.respond")[1]).toMatchObject({ chat: "audit", request_id: "p2" });
    // Nothing waits any more: the view itself takes the focus.
    expect(focused()).toBe("tasks-view");
  } finally {
    restore();
  }
});

domTest("a button disabled while its answer is on its way loses the focus: it goes to the group once the card left, not when the user went elsewhere", file, async ({ render, until }) => {
  const answers = [deferred<object>(), deferred<object>()];
  let given = 0;
  const { view, restore } = await twoPermissions({ "chat.respond": () => answers[given++].promise });
  const { act } = await import("react");
  /** Chrome takes the focus from a button it finds disabled; the test's DOM leaves it there. */
  const disabled = async () => {
    const allow = document.activeElement as HTMLButtonElement;
    expect([allow.textContent, allow.disabled]).toEqual(["Allow", true]);
    allow.disabled = false;
    document.addEventListener("blur", () => void (allow.disabled = true), { capture: true, once: true });
    await act(async () => allow.blur());
  };
  try {
    await render(<><input data-composer />{view}</>);
    await until(() => cards().length === 2);
    wait();
    await press(button(cards()[0], "Allow"));
    await disabled();
    await act(async () => answers[0].resolve({}));
    await until(() => cards().length === 1);
    expect(focused()).toBe("Waiting for you1");
    wait();
    await press(button(cards()[0], "Allow"));
    await disabled();
    const composer = document.querySelector<HTMLInputElement>("[data-composer]");
    await act(async () => composer?.focus());
    await act(async () => answers[1].resolve({}));
    await until(() => cards().length === 0);
    expect(document.activeElement === composer).toBe(true);
  } finally {
    restore();
  }
});

domTest("an answer refused keeps its card, to be given again", file, async ({ render, until }) => {
  const { RpcCallError } = await import("@/lib/rpc");
  let refused = true;
  const { view, restore } = await twoPermissions({
    "chat.respond": () => {
      if (refused) throw new RpcCallError("chat.respond", { code: 503, message: "worker-1 does not answer" });
      return {};
    },
  });
  const { useToasts } = await import("@/state/toasts");
  try {
    await render(view);
    await until(() => cards().length === 2);
    wait();
    await press(button(cards()[0], "Deny"));
    await until(() => useToasts.getState().toasts.length === 1);
    expect(useToasts.getState().toasts[0].message).toBe("Could not answer: worker-1 does not answer");
    expect(names()).toEqual(["Pay in 3 parts", "Security review"]);
    refused = false;
    await press(button(cards()[0], "Deny"));
    await until(() => cards().length === 1);
  } finally {
    restore();
  }
});

domTest("a request answered elsewhere leaves, and a press already on its way does not allow the next one", file, async ({ render, until }) => {
  const { view, chat: say, calls, useApp, restore } = await twoPermissions();
  const { act } = await import("react");
  try {
    await render(view);
    await until(() => cards().length === 2);
    wait();
    await act(async () => {
      say("pay", { type: "request_resolved", request_id: "p1", outcome: "allowed" });
      say("pay", { type: "status_changed", status: "working" });
      useApp.setState((s) => ({ chats: { ...s.chats, pay: { ...s.chats.pay, status: "working" } } }));
    });
    await until(() => cards().length === 1);
    await press(button(cards()[0], "Allow"));
    expect(calls("chat.respond")).toEqual([]);
    expect(names()).toEqual(["Security review"]);
  } finally {
    restore();
  }
});

domTest("a child's question is answered in its card, and the card's name opens the child on the chat that asks", file, async ({ render, until }) => {
  const promo = workspace("promo", { parent_id: "ws", title: "Promo codes", activity: "needs_input" });
  const asked: ChatEvent = { type: "question", request_id: "q1", questions: [{ question: "Both at once?", header: "Codes", multi_select: false, options: [{ label: "Yes", description: "" }, { label: "No", description: "" }] }] };
  const { view, calls, useApp, restore } = await scene({
    workspaces: [promo],
    answers: {
      "workspace.wait": () => ({ workspace: promo, chats: [], last_text: null, timed_out: false, open_requests: [{ chat_id: "promo-chat", request: asked }] }),
      "chat.list": ({ workspace: id }) => ({ chats: id === "promo" ? [chat("promo-chat", { workspace_id: "promo", agent: "vibe", status: "needs_input" }), chat("promo-other", { workspace_id: "promo" })] : [] }),
    },
  });
  const { act } = await import("react");
  // The child was last seen on its Diff.
  useApp.setState({ tab: { promo: "diff" } });
  try {
    await render(view);
    await until(() => cards().length === 1);
    expect(cards()[0].textContent).toContain("Child workspace");
    expect(cards()[0].textContent).toContain("Both at once?");
    await act(async () => {
      button(cards()[0], "Open Promo codes")?.focus();
      button(cards()[0], "Open Promo codes")?.click();
    });
    // The keyboard is left to the chat that opens.
    expect(document.activeElement === document.body).toBe(true);
    const { selectedId, selectedChat, tab } = useApp.getState();
    expect([selectedId, selectedChat.promo, tab.promo]).toEqual(["promo", "promo-chat", "chat"]);
    await act(async () => document.querySelector<HTMLElement>('[data-option="No"]')?.click());
    await until(() => cards().length === 0);
    expect(calls("chat.respond")).toEqual([{ chat: "promo-chat", request_id: "q1", response: { type: "answer", answers: { "Both at once?": "No" } } }]);
  } finally {
    restore();
  }
});

domTest("a child whose requests cannot be read still waits: it is opened to answer", file, async ({ render, until }) => {
  const promo = workspace("promo", { parent_id: "ws", activity: "needs_input" });
  const { view, restore } = await scene({ workspaces: [promo], answers: { "workspace.wait": () => { throw new Error("worker-1 does not answer"); } } });
  try {
    await render(view);
    await until(() => cards().length === 1);
    expect(cards()[0].textContent).toContain("It waits for you: open it to answer.");
    expect(button(cards()[0], "Open promo")).toBeDefined();
  } finally {
    restore();
  }
});

domTest("a pull request to review opens where it is, and one of a child names the child", file, async ({ render, until }) => {
  const pr = (number: number, title: string): PrInfo => ({
    repo: "shop-web", group: null, branch: `b${number}`, base_branch: "main", ahead: 1, dirty: false, number: BigInt(number), pr_base_branch: "main", url: `https://github.com/acme/shop-web/pull/${number}`,
    state: "OPEN", title, is_draft: false, checks: "SUCCESS", review_decision: number === 2 ? "CHANGES_REQUESTED" : null, mergeable: "MERGEABLE", merge_methods: [], can_merge: true, merge_blocker: null,
  });
  const { view, restore } = await scene({ workspaces: [workspace("promo", { parent_id: "ws", title: "Promo codes" })], prs: { ws: [pr(1, "Order summary always in view")], promo: [pr(2, "Promo codes apply once")] } });
  const { act } = await import("react");
  const opened: string[] = [];
  window.open = ((url: string) => void opened.push(url)) as never;
  try {
    await render(view);
    const rows = () => [...document.querySelectorAll('[data-group="review"] li')];
    await until(() => rows().length === 2);
    expect(rows().map((row) => row.textContent)).toEqual([
      "Order summary always in viewPR #1 · shop-web · checks passedReview",
      "Promo codes apply oncePR #2 · shop-web · checks passed · changes requested·\u00a0Promo codesReview",
    ]);
    await act(async () => button(rows()[1], "Review")?.click());
    expect(opened).toEqual(["https://github.com/acme/shop-web/pull/2"]);
  } finally {
    restore();
  }
});

domTest("what works says what it did last, a child's read from its own chat, and Stop ends the turn or the task it is on", file, async ({ render, until }) => {
  const { RpcCallError } = await import("@/lib/rpc");
  const phone = workspace("phone", { parent_id: "ws", title: "Page on a phone", activity: "working" });
  const { view, chat: say, chatEvent, followed, calls, useApp, restore } = await scene({
    workspaces: [phone],
    chats: [chat("main", { status: "working", running_tasks: 1 }), chat("audit", { title: "Security review", parent_chat: "main", status: "working" }), chat("phone-chat", { workspace_id: "phone", status: "working" })],
    answers: { "chat.stop_task": () => { throw new RpcCallError("chat.stop_task", { code: 404, message: "no such task" }); } },
  });
  const { act } = await import("react");
  const { useToasts } = await import("@/state/toasts");
  say("main", { type: "task_started", task_id: "t1", kind: "command", description: "bun test --watch", subagent_type: null, tool_use_id: null, background: true, parent_task_id: null });
  say("audit", { type: "turn_started" });
  say("audit", { type: "tool_call", tool_use_id: "u1", name: "Read", input: { file_path: "/tmp/ws/shop-api/totals.ts" }, parent_tool_use_id: null });
  try {
    await render(view);
    const rows = () => [...document.querySelectorAll('[data-group="working"] li')];
    await until(() => rows().length === 3);
    const childChat = followed.find((f) => f.params.chats[0] === "phone-chat");
    // Followed without its tokens, from the end of its conversation.
    expect(childChat?.params).toMatchObject({ ephemeral: false, replay: { part: "tail" } });
    await act(async () => childChat?.onEvent(chatEvent("phone", "phone-chat", { type: "tool_call", tool_use_id: "u2", name: "Edit", input: { file_path: "/tmp/phone/shop-web/pay.css" }, parent_tool_use_id: null })));
    expect(rows().map((row) => row.querySelector("[title].truncate.text-muted")?.textContent)).toEqual(["Edit shop-web/pay.css", "Read shop-api/totals.ts", undefined]);
    for (const name of ["Page on a phone", "Security review", "bun test --watch"]) await act(async () => button(document.querySelector('[data-group="working"]'), `Stop ${name}`)?.click());
    expect(calls("chat.interrupt")).toEqual([{ chat: "phone-chat" }, { chat: "audit" }]);
    expect(calls("chat.stop_task")).toEqual([{ chat: "main", task_id: "t1" }]);
    expect(useToasts.getState().toasts.map((t) => t.message)).toEqual(["Could not stop bun test --watch: no such task"]);
    // Moved to another machine, the child is followed there.
    await act(async () => useApp.setState((s) => ({ workspaces: { ...s.workspaces, phone: { ...phone, moved_to: "worker-1" } } })));
    expect(followed.filter((f) => f.params.chats[0] === "phone-chat").map((f) => f.closed)).toEqual([true, false]);
  } finally {
    restore();
  }
});

domTest("a double press on an option answers neither the next question of its card nor the card that a shorter one brings under the pointer", file, async ({ render, until }) => {
  const options = (...labels: string[]) => labels.map((label) => ({ label, description: "" }));
  const asking = { parent_chat: "main", status: "needs_input" as const };
  const { view, chat: say, calls, restore } = await scene({ chats: [chat("main"), chat("pay", { title: "Pay in 3 parts", ...asking }), chat("audit", { title: "Security review", ...asking })] });
  say("pay", {
    type: "question", request_id: "q1",
    questions: [
      { question: "Which cards?", header: "Cards", multi_select: false, options: options("Yes", "Debit", "Credit", "Both", "None") },
      // Its first answer reads as the one before: it is another question all the same.
      { question: "Refunds too?", header: "Refunds", multi_select: false, options: options("Yes", "No") },
    ],
  }, at(1));
  say("audit", permission("p2", "rm -rf build"), at(2));
  for (const id of ["pay", "audit"]) say(id, { type: "status_changed", status: "needs_input" });
  const option = (label: string) => cards()[0].querySelector<HTMLElement>(`[data-option="${label}"]`);
  try {
    await render(view);
    await until(() => cards().length === 2);
    wait();
    await press(option("Yes"));
    expect(cards()[0].textContent).toContain("Refunds too?");
    await press(option("Yes"));
    await press(button(cards()[1], "Allow"));
    expect(cards()[0].textContent).not.toContain("Review your answers");
    expect(calls("chat.respond")).toEqual([]);
    wait();
    await press(option("No"));
    expect(cards()[0].textContent).toContain("Review your answers");
  } finally {
    restore();
  }
});

domTest("a line pushed down by the one above, grown by its step, takes no press either; scrolled there, it does", file, async ({ render, until }) => {
  const working = { parent_chat: "main", status: "working" as const };
  const { view, chat: say, calls, restore } = await scene({ chats: [chat("main"), chat("pay", working), chat("audit", working)] });
  const { act } = await import("react");
  const rows = () => [...document.querySelectorAll('[data-group="working"] li')];
  const stop = (row: number) => rows()[row].querySelector<HTMLElement>('[data-testid="stop-working"]');
  const list = () => document.querySelector<HTMLElement>('[data-testid="tasks-view"]')!;
  const step = async (text: string) => {
    say("pay", { type: "assistant_text", message_id: text, text, parent_tool_use_id: null });
    await until(() => !!rows()[0].textContent?.includes(text));
  };
  try {
    await render(view);
    await until(() => rows().length === 2);
    wait();
    await step("Reads the totals.");
    const scrolled = () => act(async () => void list().dispatchEvent(new window.Event("scroll")));
    await press(stop(1));
    // Scrolled at that very moment, it moved all the same.
    list().scrollTop = 40;
    await scrolled();
    await press(stop(1));
    expect(calls("chat.interrupt")).toEqual([]);
    wait();
    // The page is drawn again as it scrolls, as at each second: a browser tells of the scroll only after that.
    list().scrollTop = 100;
    await step("Reads the fees.");
    await scrolled();
    await step("Reads the taxes.");
    await press(stop(1));
    expect(calls("chat.interrupt")).toEqual([{ chat: "audit" }]);
  } finally {
    restore();
  }
});

domTest("a double press on the last Stop of a scrolled list does not reach the line that the shorter list brings down", file, async ({ render, until }) => {
  const working = { parent_chat: "main", status: "working" as const };
  const { view, calls, useApp, restore } = await scene({ chats: [chat("main"), chat("pay", working), chat("audit", working)] });
  const { act } = await import("react");
  const stops = () => [...document.querySelectorAll<HTMLElement>('[data-testid="stop-working"]')];
  try {
    await render(view);
    await until(() => stops().length === 2);
    const list = document.querySelector<HTMLElement>('[data-testid="tasks-view"]')!;
    list.scrollTop = 60;
    await act(async () => void list.dispatchEvent(new window.Event("scroll")));
    wait();
    await press(stops()[1]);
    // The line gone, the browser scrolls the list back by its height.
    await act(async () => {
      list.scrollTop = 20;
      useApp.setState((s) => ({ chats: { ...s.chats, audit: chat("audit", { parent_chat: "main" }) } }));
    });
    expect(stops()).toHaveLength(1);
    await press(stops()[0]);
    expect(calls("chat.interrupt")).toEqual([{ chat: "audit" }]);
  } finally {
    restore();
  }
});

domTest("a heading that just moved still unfolds its group: a press there does nothing to regret", file, async ({ render, until }) => {
  const step = { id: "s1", text: "Test on staging", status: "pending" as const, created_at: at(0) };
  const { view, chat: say, restore } = await scene({
    chats: [chat("main"), chat("pay", { parent_chat: "main", status: "working" })],
    board: { steps: [step], note: { text: "", version: 0 } },
  });
  const heading = () => document.querySelector<HTMLElement>('[data-group="next"] [data-heading]');
  try {
    await render(view);
    await until(() => !!heading());
    wait();
    say("pay", { type: "assistant_text", message_id: "m", text: "Reads the totals.", parent_tool_use_id: null });
    await until(() => !!document.querySelector('[data-group="working"]')?.textContent?.includes("Reads the totals."));
    await press(heading());
    expect(heading()?.getAttribute("aria-expanded")).toBe("true");
  } finally {
    restore();
  }
});

domTest("a double press on Stop, or on a step's checkbox, does not reach the line that takes its place", file, async ({ render, until }) => {
  const steps = ["s1", "s2"].map((id) => ({ id, text: id, status: "pending" as const, created_at: at(0) }));
  const working = { parent_chat: "main", status: "working" as const };
  const note = { text: "", version: 0 };
  const { view, chat: say, calls, useApp, restore } = await scene({
    chats: [chat("main"), chat("pay", working), chat("audit", working)],
    board: { steps, note },
    answers: { "board.update": () => ({ steps: [{ ...steps[0], status: "done" }, steps[1]], note }) },
  });
  const { act } = await import("react");
  const stop = () => document.querySelector<HTMLElement>('[data-testid="stop-working"]');
  const tick = () => document.querySelector<HTMLElement>('[data-group="next"] [role="checkbox"]');
  try {
    await render(view);
    await until(() => document.querySelectorAll('[data-group="working"] li').length === 2);
    await press(document.querySelector<HTMLElement>('[data-group="next"] [data-heading]'));
    wait();
    // Drawn again where it was, a line takes the press at once.
    say("audit", { type: "assistant_text", message_id: "m", text: "Reads the totals.", parent_tool_use_id: null });
    await until(() => !!document.querySelector('[data-group="working"]')?.textContent?.includes("Reads the totals."));
    await press(stop());
    await act(async () => useApp.setState((s) => ({ chats: { ...s.chats, pay: chat("pay", { parent_chat: "main" }) } })));
    await press(stop());
    expect(calls("chat.interrupt")).toEqual([{ chat: "pay" }]);
    wait();
    await press(tick());
    await until(() => document.querySelectorAll('[data-group="next"] [data-step]').length === 1);
    await press(tick());
    expect(calls("board.update").map(({ ops }) => ops)).toEqual([[{ op: "set_status", id: "s1", status: "done" }]]);
    // The keyboard is on the control it is on, wherever that went.
    await act(async () => tick()?.click());
    expect(calls("board.update")).toHaveLength(2);
    // What the user just unfolded came for them.
    const heading = document.querySelector<HTMLElement>('[data-group="next"] [data-heading]');
    wait();
    await press(heading);
    await press(heading);
    await press(tick());
    expect(calls("board.update")).toHaveLength(3);
  } finally {
    restore();
  }
});

domTest("what is done stays folded behind its count; opened, dozens of tasks come twenty at a time to begin with", file, async ({ render, until }) => {
  const steps = Array.from({ length: 30 }, (_, i) => ({ id: `s${i}`, text: `Step ${i}`, status: "done" as const, created_at: at(0), done_at: at(i) }));
  const { view, calls, useApp, restore } = await scene({
    chats: [chat("main"), chat("closed", { title: "Feasibility", parent_chat: "main", closed: true, last_activity_at: at(40) })],
    board: { steps, note: { text: "", version: 0 } },
    answers: { "chat.reopen": () => chat("closed", { title: "Feasibility", parent_chat: "main" }) },
  });
  const { act } = await import("react");
  const rows = () => document.querySelectorAll('[data-group="done"] li').length;
  const fold = () => document.querySelector<HTMLButtonElement>('[data-group="done"] [data-heading]');
  try {
    await render(view);
    await until(() => fold()?.textContent === "Done31");
    expect([rows(), fold()?.getAttribute("aria-expanded")]).toEqual([0, "false"]);
    await act(async () => fold()?.click());
    expect([rows(), fold()?.getAttribute("aria-expanded")]).toEqual([20, "true"]);
    await act(async () => button(document.querySelector('[data-group="done"]'), "Show all 31")?.click());
    expect(rows()).toBe(31);
    // A closed delegated chat comes back among the tabs to be read.
    await act(async () => button(document.querySelector('[data-group="done"]'), "Open Feasibility")?.click());
    expect(calls("chat.reopen")).toEqual([{ chat: "closed" }]);
    await until(() => useApp.getState().selectedChat.ws === "closed");
  } finally {
    restore();
  }
});
