import { describe, expect, test } from "bun:test";
import type { Board, BoardStep, ChatInfo, PrInfo, WorkspaceInfo } from "@chauffeur/protocol";
import type { ChildRequest } from "./childRequests";
import { type ChatItem, type ChatView, emptyChatView, type TaskView } from "./chat";
import { chatStep, chatWork, fromOthers, keepSame, lastStep, taskCounts, type TasksInput, turnStart, workspaceTasks } from "./workspaceTasks";

const at = (minute: number) => `2026-12-27T10:${String(minute).padStart(2, "0")}:00Z`;

const workspace = (id: string, fields: Partial<WorkspaceInfo> = {}): WorkspaceInfo => ({
  id, slug: id, title: null, path: `/tmp/${id}`, branch: id, parent_id: null,
  state: "ready", activity: "idle", explore: false, weekly_review: false, tickets: [], worktrees: [], port_base: 0, port_count: 0,
  created_at: at(0), archived_at: null, last_error: null, unread: false,
  pinned: false, position: 0, running_tasks: 0, section_id: null, section: null, ...fields,
});
const child = (id: string, fields: Partial<WorkspaceInfo> = {}) => workspace(id, { parent_id: "ws", ...fields });

/** A chat whose agent worked already, unless told otherwise. */
const chat = (id: string, fields: Partial<ChatInfo> = {}): ChatInfo => ({
  id, workspace_id: "ws", agent: "claude", model: null, effort: null, fast: false, ultracode: false, permission_mode: "auto",
  title: null, status: "idle", agent_session_id: "session", created_at: at(0), running_tasks: 0, closed: false,
  last_activity_at: at(5), mcp_servers: [], kind: "chat", ...fields,
});
const delegated = (id: string, fields: Partial<ChatInfo> = {}) => chat(id, { parent_chat: "main", ...fields });

const permission = (requestId: string, ts = ""): ChildRequest["item"] => ({
  kind: "permission", key: requestId, ts, depth: 0, requestId, toolName: "Bash", input: { command: "ls" }, title: null, summary: "ls",
  state: "open", outcome: null, rules: null, agent: null,
});
const asks = (owner: WorkspaceInfo, chatId: string, ...items: ChildRequest["item"][]): ChildRequest[] =>
  items.map((item) => ({ workspace: owner, chatId, item }));

const task = (taskId: string, fields: Partial<TaskView> = {}): TaskView => ({
  taskId, kind: "subagent", toolUseId: null, description: `Task ${taskId}`, subagentType: null, background: true,
  parentTaskId: null, startedAt: at(1), lastTool: null, activity: null, summary: null, toolUses: null, ...fields,
});

const link = (number: number) => `https://github.com/acme/shop-web/pull/${number}`;
const pr = (number: number, fields: Partial<PrInfo> = {}): PrInfo => ({
  repo: "shop-web", group: null, branch: `branch-${number}`, base_branch: "main", ahead: 1, dirty: false, number: BigInt(number),
  pr_base_branch: "main", url: link(number), state: "OPEN", title: `Change ${number}`,
  is_draft: false, checks: "SUCCESS", review_decision: null, mergeable: "MERGEABLE", merge_methods: [], can_merge: true, merge_blocker: null,
  ...fields,
});

const step = (id: string, fields: Partial<BoardStep> = {}): BoardStep => ({ id, text: `Step ${id}`, status: "pending", created_at: at(0), ...fields });
const board = (...steps: BoardStep[]): Board => ({ steps, note: { text: "", version: 0 } });

const input = (fields: Partial<TasksInput> = {}): TasksInput => {
  const own = fields.workspace ?? workspace("ws");
  return {
    workspace: own, workspaces: [own], chats: [chat("main")], shownChat: "main",
    requests: {}, running: {}, steps: {}, prs: {}, board: null, edited: [], ...fields,
  };
};

describe("what waits for the user", () => {
  test("a child's request, a delegated chat's and another chat's, the oldest first", () => {
    const own = workspace("ws");
    const promo = child("promo", { title: "Promo codes", activity: "needs_input" });
    const tasks = workspaceTasks(input({
      workspace: own,
      workspaces: [own, promo],
      chats: [
        chat("main"),
        chat("other", { title: "Totals", status: "needs_input" }),
        delegated("pay", { title: "Pay in 3 parts", agent: "codex", status: "needs_input" }),
        chat("promo-chat", { workspace_id: "promo", agent: "vibe", status: "needs_input" }),
      ],
      requests: {
        ws: [...asks(own, "other", permission("r3", at(3))), ...asks(own, "pay", permission("r2", at(2)))],
        promo: asks(promo, "promo-chat", permission("r1", at(1))),
      },
    }));
    expect(tasks.waiting.map((t) => [t.kind, t.name, t.agent, t.since, t.workspaceId, t.chatId, t.request?.item.requestId])).toEqual([
      ["child", "Promo codes", "vibe", at(1), "promo", "promo-chat", "r1"],
      ["delegated", "Pay in 3 parts", "codex", at(2), "ws", "pay", "r2"],
      ["chat", "Totals", "claude", at(3), "ws", "other", "r3"],
    ]);
  });

  test("the chat on screen shows its own request: it is listed only once another view hides it", () => {
    const own = workspace("ws");
    const asked = { workspace: own, chats: [chat("main", { status: "needs_input" as const })], requests: { ws: asks(own, "main", permission("r1", at(1))) } };
    expect(workspaceTasks(input({ ...asked, shownChat: "main" })).waiting).toEqual([]);
    expect(workspaceTasks(input({ ...asked, shownChat: null })).waiting.map((t) => t.kind)).toEqual(["chat"]);
  });

  test("two requests of one chat are two tasks, told apart", () => {
    const own = workspace("ws");
    const tasks = workspaceTasks(input({
      workspace: own,
      chats: [chat("main"), delegated("pay", { status: "needs_input" })],
      requests: { ws: asks(own, "pay", permission("r1", at(1)), permission("r2", at(1))) },
    }));
    expect(tasks.waiting.map((t) => t.request?.item.requestId)).toEqual(["r1", "r2"]);
    expect(new Set(tasks.waiting.map((t) => t.key)).size).toBe(2);
  });

  test("a child is not shown before its requests were read, and still waits when they cannot be", () => {
    const own = workspace("ws");
    const promo = child("promo", { activity: "needs_input" });
    const read = (requests: TasksInput["requests"]) => workspaceTasks(input({ workspace: own, workspaces: [own, promo], requests })).waiting;
    expect(read({})).toEqual([]);
    expect(read({ promo: [] }).map((t) => [t.name, t.request, t.workspaceId])).toEqual([["promo", null, "promo"]]);
  });

  test("a request read just before its child or its chat went on is not a task any more", () => {
    const own = workspace("ws");
    const promo = child("promo", { activity: "working" });
    const tasks = workspaceTasks(input({
      workspace: own,
      workspaces: [own, promo],
      chats: [chat("main"), delegated("pay", { status: "working" }), delegated("shut", { status: "needs_input", closed: true })],
      requests: {
        ws: [...asks(own, "pay", permission("r1")), ...asks(own, "shut", permission("r2")), ...asks(own, "deleted", permission("r3"))],
        promo: asks(promo, "promo-chat", permission("r4")),
      },
    }));
    expect(tasks.waiting).toEqual([]);
  });

  test("only the workspace's own children count: not a child of its child, another's, nor an archived one", () => {
    const own = workspace("ws");
    const needs = { activity: "needs_input" as const };
    const others = [workspace("grandchild", { parent_id: "promo", ...needs }), workspace("stranger", { parent_id: "elsewhere", ...needs }), child("gone", { state: "archived", ...needs })];
    const tasks = workspaceTasks(input({
      workspace: own,
      workspaces: [own, child("promo"), ...others],
      requests: Object.fromEntries(others.map((w) => [w.id, asks(w, `${w.id}-chat`, permission(w.id))])),
    }));
    expect(tasks.waiting).toEqual([]);
  });
});

describe("what is to review", () => {
  const review = (prs: TasksInput["prs"], ...children: WorkspaceInfo[]) => {
    const own = workspace("ws");
    return workspaceTasks(input({ workspace: own, workspaces: [own, ...children], prs })).review;
  };

  test("the open pull requests with green checks, not the drafts nor those whose checks run or fail", () => {
    const tasks = review({
      ws: [
        pr(1), pr(2, { is_draft: true }), pr(3, { checks: "PENDING" }), pr(4, { checks: "FAILURE" }), pr(5, { checks: null }),
        pr(6, { state: "MERGED" }), pr(7, { state: "CLOSED" }), pr(8, { number: null, url: null, state: null }),
        pr(9, { review_decision: "CHANGES_REQUESTED" }),
      ],
    });
    expect(tasks.map((t) => [Number(t.pr.number), t.status, t.child])).toEqual([[1, "ready", null], [9, "changes", null]]);
  });

  test("a child's pull request names the child, archived or not", () => {
    const tasks = review({ ws: [pr(1)], promo: [pr(2)], old: [pr(3)] }, child("promo", { title: "Promo codes" }), child("old", { state: "archived" }));
    expect(tasks.map((t) => [Number(t.pr.number), t.child?.id ?? null])).toEqual([[1, null], [2, "promo"], [3, "old"]]);
  });

  test("the same pull request on the workspace and on its child is listed once, as the workspace's", () => {
    const unlinked = (repo: string) => pr(2, { url: null, repo });
    const tasks = review({ promo: [pr(1), unlinked("shop-api")], ws: [pr(1), unlinked("shop-api"), unlinked("shop-web")] }, child("promo"));
    expect(tasks.map((t) => [t.pr.repo, Number(t.pr.number), t.child])).toEqual([["shop-web", 1, null], ["shop-api", 2, null], ["shop-web", 2, null]]);
  });
});

describe("what works", () => {
  test("a child at work says what it does and since when, and stopping it interrupts its turns", () => {
    const own = workspace("ws");
    // Its turn is what it does, whatever its agent also left in the background.
    const phone = child("phone", { title: "Page on a phone", activity: "working", running_tasks: 1 });
    const tasks = workspaceTasks(input({
      workspace: own,
      workspaces: [own, phone],
      chats: [
        chat("main"),
        chat("p0", { workspace_id: "phone" }),
        chat("p1", { workspace_id: "phone", agent: "codex", status: "working" }),
        chat("p2", { workspace_id: "phone", status: "starting" }),
        chat("p3", { workspace_id: "phone", status: "working", closed: true }),
      ],
      steps: { p1: { text: "Fixes the keyboard that hides the Pay button", since: at(3) } },
    }));
    expect(tasks.working).toEqual([
      {
        key: "phone", kind: "child", name: "Page on a phone", agent: "codex", since: at(3), step: "Fixes the keyboard that hides the Pay button",
        depth: 0, workspaceId: "phone", chatId: "p1", stop: { chats: ["p1", "p2"] },
      },
    ]);
  });

  test("a child whose chats are not read yet still shows at work", () => {
    const own = workspace("ws");
    const [task] = workspaceTasks(input({ workspace: own, workspaces: [own, child("phone", { activity: "working" })] })).working;
    expect(task).toMatchObject({ name: "phone", agent: null, since: null, step: null, chatId: null, stop: null });
  });

  test("a child being created works; one that left tasks running after its turn too, with no turn to stop", () => {
    const own = workspace("ws");
    const tasks = workspaceTasks(input({
      workspace: own,
      workspaces: [own, child("a", { state: "creating", created_at: at(1) }), child("b", { running_tasks: 2, created_at: at(2) })],
      chats: [chat("main"), chat("b1", { workspace_id: "b", running_tasks: 2 })],
      steps: { b1: { text: "Started the tests", since: null } },
    }));
    expect(tasks.working.map((t) => [t.key, t.step, t.since, t.stop])).toEqual([
      ["a", "Being created", at(1), null],
      ["b", "2 tasks in the background", null, null],
    ]);
  });

  test("a delegated chat at work, with the subagents it started under it", () => {
    const tasks = workspaceTasks(input({
      chats: [chat("main", { status: "working" }), delegated("audit", { title: "Security review", agent: "codex", status: "working" })],
      steps: { audit: { text: "Reads the totals", since: at(2) }, main: { text: "Waits", since: at(1) } },
      running: { audit: [task("s1", { description: "Read the API", activity: "Reads totals.ts" }), task("s2", { parentTaskId: "s1", kind: "command" })] },
    }));
    expect(tasks.working.map((t) => [t.kind, t.name, t.step, t.since, t.depth, t.stop])).toEqual([
      ["delegated", "Security review", "Reads the totals", at(2), 0, { chats: ["audit"] }],
      ["subagent", "Read the API", "Reads totals.ts", at(1), 1, { chat: "audit", task: "s1" }],
      ["command", "Task s2", null, at(1), 2, { chat: "audit", task: "s2" }],
    ]);
  });

  test("the subagents and commands of every other chat, not the chats themselves", () => {
    const tasks = workspaceTasks(input({
      chats: [chat("main", { status: "working", running_tasks: 2 }), chat("other", { agent: "vibe" })],
      running: { main: [task("s1"), task("c1", { parentTaskId: "s1", kind: "command" })], other: [task("w1", { kind: "other" })], deleted: [task("x")] },
    }));
    expect(tasks.working.map((t) => [t.kind, t.key, t.agent, t.depth, t.chatId])).toEqual([
      ["subagent", "main:s1", "claude", 0, "main"],
      ["command", "main:c1", "claude", 1, "main"],
      ["other", "other:w1", "vibe", 0, "other"],
    ]);
  });

  test("a delegated chat waiting for the user does not work, what it left running does", () => {
    const tasks = workspaceTasks(input({
      chats: [chat("main"), delegated("audit", { status: "needs_input", running_tasks: 1 })],
      running: { audit: [task("s1")] },
    }));
    expect(tasks.working.map((t) => [t.kind, t.depth])).toEqual([["subagent", 0]]);
  });
});

describe("the board's steps", () => {
  test("those not done come next, in the board's order; the others are done", () => {
    const steps = [step("s1", { status: "done", done_at: at(9) }), step("s2", { status: "in_progress" }), step("s3", { status: "blocked" }), step("s4")];
    const tasks = workspaceTasks(input({ board: board(...steps) }));
    expect(tasks.next).toEqual(steps.slice(1));
    expect(tasks.done).toEqual([{ kind: "step", key: "s1", at: at(9), failed: false, step: steps[0] }]);
  });

  test("one being edited stays where its editor opened, finished, reopened or removed meanwhile", () => {
    const [s1, s2, s3] = [step("s1", { status: "done", done_at: at(9) }), step("s2"), step("s3")];
    const edited = [{ step: s1, place: 0 }, { step: s2, place: 1 }];
    const swapped = [{ ...s1, status: "pending" as const, done_at: undefined }, { ...s2, status: "done" as const, done_at: at(20) }, s3];
    const during = workspaceTasks(input({ board: board(...swapped), edited }));
    // As they now are, where they were.
    expect(during.next).toEqual([swapped[1], s3]);
    expect(during.done).toMatchObject([{ key: "s1", at: at(9), step: { status: "pending" } }]);
    const removed = workspaceTasks(input({ board: board(s3), edited }));
    expect(removed.next).toEqual([s2, s3]);
    expect(removed.done.map((t) => t.key)).toEqual(["s1"]);
    const closed = workspaceTasks(input({ board: board(...swapped) }));
    expect([closed.next.map((s) => s.id), closed.done.map((t) => t.key)]).toEqual([["s1", "s3"], ["s2"]]);
    // A board that cannot be read has no step to edit.
    expect(workspaceTasks(input({ edited })).next).toEqual([]);
  });

  test("a workspace without a board has none", () => {
    expect(workspaceTasks(input())).toEqual({ waiting: [], review: [], working: [], next: [], done: [] });
    expect(workspaceTasks(input({ board: board() })).next).toEqual([]);
  });
});

describe("what is done", () => {
  test("children finished or archived, delegated chats finished, pull requests merged and steps done, the latest first", () => {
    const own = workspace("ws");
    const tasks = workspaceTasks(input({
      workspace: own,
      workspaces: [own, child("rested"), child("gone", { state: "archived", archived_at: at(30) }), child("busy", { activity: "working" })],
      chats: [
        chat("main"),
        chat("r1", { workspace_id: "rested", last_activity_at: at(20) }),
        delegated("closed", { title: "Feasibility", closed: true, last_activity_at: at(10) }),
        delegated("kept", { title: "Naming", last_activity_at: at(40) }),
        delegated("audit", { status: "working" }),
      ],
      prs: { ws: [pr(1, { state: "MERGED" }), pr(2)], gone: [pr(3, { state: "MERGED" }), pr(1, { state: "MERGED" })] },
      board: board(step("s1", { status: "done", done_at: at(25) }), step("s2")),
    }));
    expect(tasks.done.map((t) => [t.kind, t.key])).toEqual([
      ["pr", link(1)], ["pr", link(3)],
      ["delegated", "kept"], ["child", "gone"], ["step", "s1"], ["child", "rested"], ["delegated", "closed"],
    ]);
  });

  test("a child or a delegated chat stopped by an error comes first and says so, until it is archived or closed", () => {
    const own = workspace("ws");
    const tasks = workspaceTasks(input({
      workspace: own,
      workspaces: [own, child("broken", { activity: "error" }), child("old", { activity: "error", state: "archived", archived_at: at(50) })],
      chats: [chat("main"), chat("b1", { workspace_id: "broken", last_activity_at: at(4) }), delegated("failed", { status: "error" }), delegated("shut", { status: "error", closed: true, last_activity_at: at(45) })],
    }));
    expect(tasks.done.map((t) => [t.key, t.failed])).toEqual([["failed", true], ["broken", true], ["old", false], ["shut", false]]);
  });

  test("a delegated chat whose last turn failed says so too, though its session rests", () => {
    const failed = { text: null, since: null, failed: true };
    const tasks = workspaceTasks(input({
      chats: [chat("main"), delegated("limit"), delegated("shut", { closed: true }), delegated("fine", { last_activity_at: at(9) })],
      steps: { limit: failed, shut: failed, fine: { text: null, since: null } },
    }));
    expect(tasks.done.map((t) => [t.key, t.failed])).toEqual([["limit", true], ["fine", false], ["shut", false]]);
  });

  test("a child or a delegated chat whose agent never worked is no task", () => {
    const own = workspace("ws");
    const fresh = { last_activity_at: at(0) };
    const tasks = workspaceTasks(input({
      workspace: own,
      workspaces: [own, child("blank")],
      chats: [chat("main"), chat("b1", { workspace_id: "blank", ...fresh }), delegated("starting", fresh)],
    }));
    expect(tasks.done).toEqual([]);
  });

  test("a child whose chats are not read, or cannot be, is not said to be done; archived, it is", () => {
    const own = workspace("ws");
    const done = (...children: WorkspaceInfo[]) => workspaceTasks(input({ workspace: own, workspaces: [own, ...children] })).done.map((t) => t.key);
    expect(done(child("unread"), child("broken", { activity: "error" }))).toEqual([]);
    expect(done(child("gone", { state: "archived", archived_at: at(9) }))).toEqual(["gone"]);
  });

  test("a child being archived, or whose archive failed, is not done yet", () => {
    const own = workspace("ws");
    const worked = (id: string) => chat(`${id}-chat`, { workspace_id: id });
    const tasks = workspaceTasks(input({
      workspace: own,
      workspaces: [own, child("leaving", { state: "archiving" }), child("stuck", { state: "cleanup_failed" })],
      chats: [chat("main"), worked("leaving"), worked("stuck")],
    }));
    expect(tasks.done).toEqual([]);
  });
});

test("the counts: what waits, and all that is open, the steps to come included", () => {
  const own = workspace("ws");
  const promo = child("promo", { activity: "needs_input" });
  const tasks = workspaceTasks(input({
    workspace: own,
    workspaces: [own, promo, child("phone", { activity: "working" }), child("done")],
    requests: { promo: asks(promo, "c", permission("r1")) },
    prs: { ws: [pr(1), pr(2, { state: "MERGED" })] },
    board: board(step("s1"), step("s2", { status: "done" })),
  }));
  expect(taskCounts(tasks)).toEqual({ waiting: 1, open: 4 });
  expect(taskCounts(workspaceTasks(input()))).toEqual({ waiting: 0, open: 0 });
});

describe("the tasks another agent works on open the view", () => {
  const own = workspace("ws");
  const of = (fields: Partial<TasksInput>) => fromOthers(workspaceTasks(input({ workspace: own, ...fields })));

  test("a child or a delegated chat that works, asks, or has a pull request to review", () => {
    const promo = child("promo", { activity: "needs_input" });
    expect(of({ workspaces: [own, child("phone", { activity: "working" })] })).toBe(true);
    expect(of({ workspaces: [own, promo], requests: { promo: asks(promo, "c", permission("r1")) } })).toBe(true);
    expect(of({ workspaces: [own, child("rested")], prs: { rested: [pr(1)] } })).toBe(true);
    expect(of({ chats: [chat("main"), delegated("audit", { status: "working" })] })).toBe(true);
  });

  test("not a lone subagent or command, another chat's question, the workspace's own pull request, steps or finished work", () => {
    expect(of({ running: { main: [task("s1"), task("c1", { kind: "command" })] } })).toBe(false);
    expect(of({ chats: [chat("main"), chat("other", { status: "needs_input" })], requests: { ws: asks(own, "other", permission("r1")) } })).toBe(false);
    expect(of({ prs: { ws: [pr(1)] }, board: board(step("s1")) })).toBe(false);
    expect(of({ workspaces: [own, child("rested")], chats: [chat("main"), delegated("kept")] })).toBe(false);
  });
});

describe("a chat's last step", () => {
  const base = { key: "k", ts: at(1), depth: 0 };
  const says = (text: string, streaming = false): ChatItem => ({ ...base, kind: "assistant", messageId: "m", text, streaming, parentToolUseId: null });
  const calls = (name: string, toolInput: Record<string, string>, fields: Partial<Extract<ChatItem, { kind: "tool" }>> = {}): ChatItem => ({
    ...base, kind: "tool", toolUseId: "t", name, input: toolInput, parentToolUseId: null, summary: toolInput.file_path ?? toolInput.command ?? "", result: null, ...fields,
  });
  const turn: ChatItem = {
    ...base, kind: "turn", turn: 1, outcome: "success", durationMs: 1, costUsd: null, costEstimated: false, tokens: null, contextTokens: null, error: null, remedy: null, forkable: false,
  };

  test("is the last tool it called, a command by what it says it does", () => {
    expect(lastStep([says("I start."), calls("Read", { file_path: "/tmp/ws/shop-web/README.md" })], "/tmp/ws")).toBe("Read shop-web/README.md");
    expect(lastStep([calls("Bash", { command: "bun test", description: "Run the tests" })])).toBe("Run the tests");
    expect(lastStep([calls("Bash", { command: "bun test" })])).toBe("Bash bun test");
    expect(lastStep([calls("mcp__linear__list_issues", {})])).toBe("linear list_issues");
  });

  test("is what it said last, as plain text", () => {
    expect(lastStep([calls("Bash", { command: "ls" }), says("**Done** with `totals.ts`.\n\nNow the page.")])).toBe("Done with totals.ts. Now the page.");
  });

  test("leaves out a text still coming, which would change at each token, and what its subagents do", () => {
    const step = calls("Bash", { command: "ls" });
    expect(lastStep([step, says("Now I", true)])).toBe("Bash ls");
    expect(lastStep([step, calls("Grep", {}, { depth: 1 })])).toBe("Bash ls");
  });

  test("says what the user just answered", () => {
    const asked = { ...base, requestId: "r", state: "resolved" as const };
    const allowed: ChatItem = { ...asked, kind: "permission", toolName: "Bash", input: null, title: null, summary: "make seed", outcome: "allowed", rules: null, agent: null };
    expect(lastStep([allowed])).toBe("Allowed: make seed");
    expect(lastStep([{ ...allowed, outcome: "denied" }])).toBe("Denied: make seed");
    const question: ChatItem = { ...asked, kind: "question", questions: [], outcome: "answered", answers: { "Both?": "Yes", "Why?": "As before" } };
    expect(lastStep([question])).toBe("You answered: Yes, As before");
    // Still open, it is no step.
    expect(lastStep([{ ...allowed, state: "open", outcome: null }])).toBeNull();
  });

  test("a new turn has none before its first", () => {
    expect(lastStep([says("Done."), turn, { ...base, kind: "user", text: "Go on", queued: false, attachments: [], messageId: null }])).toBeNull();
    expect(lastStep([])).toBeNull();
  });

  test("a chat's step comes with the start of its turn", () => {
    expect(chatStep({ items: [says("Hello")], turnStartedAt: at(2) }, null)).toEqual({ text: "Hello", since: at(2), failed: false });
  });

  test("a turn that ended on an error is told until the next message", () => {
    const user: ChatItem = { ...base, kind: "user", text: "Go on", queued: false, attachments: [], messageId: null };
    const error: ChatItem = { ...turn, outcome: "error", error: "Usage limit reached" } as ChatItem;
    const failed = (...items: ChatItem[]) => chatStep({ items, turnStartedAt: null }, null).failed;
    expect(failed(user, says("I start."), error)).toBe(true);
    expect(failed(user, error, user)).toBe(false);
    expect(failed(user, error, user, turn)).toBe(false);
    expect(failed(user, { ...turn, outcome: "interrupted" } as ChatItem)).toBe(false);
  });
});

test("a turn started when its chat went to work, and until it rests", () => {
  const seen = (before: ChatInfo["status"] | undefined, after: ChatInfo["status"], known?: string) => turnStart(before, after, known, at(9));
  expect(seen("idle", "starting")).toBe(at(9));
  expect(seen("error", "working")).toBe(at(9));
  // A question answered, a session that started: the same turn.
  expect(seen("starting", "working", at(3))).toBe(at(3));
  expect(seen("working", "needs_input", at(3))).toBe(at(3));
  expect(seen("needs_input", "working", at(3))).toBe(at(3));
  expect(seen("working", "idle", at(3))).toBeUndefined();
  // First heard of at work: it began before, nobody knows when. A chat made with its workspace starts then.
  expect(seen(undefined, "working")).toBeUndefined();
  expect(seen(undefined, "starting")).toBe(at(9));
});

describe("what the live chats tell of their tasks", () => {
  const view = (fields: Partial<ChatView>): ChatView => ({ ...emptyChatView, ...fields });
  const read = (views: Record<string, ChatView>, previous?: ReturnType<typeof chatWork>) => chatWork(views, new Set(["audit"]), "/tmp/ws", previous);
  const says = (text: string, streaming: boolean): ChatItem => ({ key: "k", ts: at(1), depth: 0, kind: "assistant", messageId: "m", text, streaming, parentToolUseId: null });

  test("their open requests, the tasks their agents run, and where the chats followed stand", () => {
    const tasks = [task("s1")];
    const work = read({
      main: view({ tasks, items: [says("Hello", false)] }),
      audit: view({ status: "needs_input", turnStartedAt: at(2), items: [permission("r1"), { ...permission("r0"), state: "resolved", outcome: "allowed" } as ChatItem] }),
      // A request its log left open, which a restart cut.
      old: view({ status: "idle", items: [permission("r2")] }),
      quiet: view({}),
    });
    expect(work.running).toEqual({ main: tasks });
    expect(Object.entries(work.asked).map(([id, items]) => [id, items.map((item) => item.requestId)])).toEqual([["audit", ["r1"]]]);
    expect(work.steps).toEqual({ audit: { text: "Allowed: ls", since: at(2), failed: false } });
  });

  test("a streamed token changes nothing of it, whatever chat it comes in", () => {
    const tasks = [task("s1")];
    const at1 = read({ main: view({ tasks, items: [says("He", true)] }), audit: view({ items: [says("Re", true)] }) });
    const at2 = read({ main: view({ tasks, items: [says("Hello", true)] }), audit: view({ items: [says("Reads", true)] }) }, at1);
    expect(at2).toBe(at1);
    expect(read({ main: view({ tasks: [] }), audit: view({}) }, at2)).not.toBe(at2);
  });
});

describe("what did not change stays the same object", () => {
  test("a task that reads the same is kept, so that its line is not drawn again", () => {
    const own = workspace("ws");
    const read = (text: string, ...more: BoardStep[]) => workspaceTasks(input({
      workspace: own,
      workspaces: [own, child("a", { activity: "working" }), child("b", { activity: "working" })],
      chats: [chat("main"), chat("a1", { workspace_id: "a", status: "working" }), chat("b1", { workspace_id: "b", status: "working" })],
      steps: { a1: { text, since: at(1) } },
      prs: { ws: [pr(1)] },
      board: board(step("s1"), ...more),
    }));
    const before = read("Reads");
    const after = keepSame(before, read("Writes"));
    expect(after.working[0].step).toBe("Writes");
    expect(after.working[1]).toBe(before.working[1]);
    expect(after.review).toBe(before.review);
    expect(keepSame(before, read("Reads"))).toBe(before);
    // A line that leaves does not change the others.
    const kept = keepSame(before, { ...read("Reads"), working: read("Reads").working.slice(1) });
    expect(kept.working[0]).toBe(before.working[1]);
  });
});
