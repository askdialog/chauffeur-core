import { afterEach, beforeEach, expect, mock, setSystemTime, spyOn } from "bun:test";
import type { ChatInfo, InboxLater, InboxSetLaterParams, OpenRequest, RoutineInfo, WorkspaceInfo } from "@chauffeur/protocol";
import { act, useLayoutEffect, useRef, useSyncExternalStore } from "react";
import type { InboxItem } from "@/lib/inbox";
import { cornersOf, deferred, domTest } from "@/test/dom";

/** The permission each conversation shows, as its session would tell it. */
const shows = new Map<string, string>();
const heard = new Set<() => void>();
const show = (chat: string, request: string | null) =>
  act(async () => {
    if (request) shows.set(chat, request);
    else shows.delete(chat);
    for (const hear of heard) hear();
  });

// The real conversation needs a browser's editor. This one says what it shows and takes the keyboard when told to.
void mock.module("./InboxDetail", () => ({
  InboxDetail: function Detail({ item, ready, autoFocus, onAsked }: { item: InboxItem; ready: boolean; autoFocus: boolean; onAsked: (request: string | null) => void }) {
    const chat = ("workspace" in item && item.chat) || "";
    const asked = useSyncExternalStore(
      (hear) => {
        heard.add(hear);
        return () => heard.delete(hear);
      },
      () => (ready ? (shows.get(chat) ?? null) : null),
    );
    useLayoutEffect(() => {
      onAsked(asked);
      return () => onAsked(null);
    }, [asked, onAsked]);
    return ready ? <Composer key={asked} chat={chat} autoFocus={autoFocus} /> : null;
  },
}));
/** Another request, another field: as a question answered gives way to the composer. */
function Composer({ chat, autoFocus }: { chat: string; autoFocus: boolean }) {
  const field = useRef<HTMLInputElement>(null);
  useLayoutEffect(() => {
    if (autoFocus) field.current?.focus();
  }, []);
  return <input ref={field} data-testid="composer" data-chat={chat} />;
}

let width = 1200;
beforeEach(() => {
  width = 1200;
  shows.clear();
  shows.set("p", "ask-p");
  Object.assign(globalThis, {
    ResizeObserver: class {
      observe() {}
      disconnect() {}
    },
  });
});
afterEach(() => mock.restore());

const ws = (id: string, more: Partial<WorkspaceInfo> = {}) =>
  ({ id, slug: id, title: id, state: "ready", activity: "idle", unread: false, running_tasks: 0, worktrees: [], created_at: "2026-12-27T08:00:00Z", ...more }) as unknown as WorkspaceInfo;
const chat = (id: string, workspace_id: string, more: Partial<ChatInfo> = {}) =>
  ({ id, workspace_id, agent: "claude", status: "idle", closed: false, kind: "chat", created_at: "2026-12-27T08:00:00Z", last_activity_at: "2026-12-27T14:00:00Z", running_tasks: 0, mcp_servers: [], ...more }) as unknown as ChatInfo;
const permission = (chat_id: string, command: string): OpenRequest => ({
  chat_id,
  request: { type: "permission_request", request_id: `ask-${chat_id}`, tool_name: "Bash", input: { command }, title: null },
});
const asking = (requests: string[], more: Partial<ChatInfo> = {}) => chat("p", "price", { status: "needs_input", open_requests: requests, last_activity_at: "2026-12-27T14:10:00Z", ...more });

/** Three things wait: a permission, a turn that failed, work that is done. The page shows over the workspace `other`. */
const state = () => ({
  page: "inbox" as const,
  selectedId: "other",
  workspacesLoaded: true,
  workspaces: { other: ws("other"), price: ws("price", { activity: "needs_input", unread: true }), react: ws("react", { unread: true }), hooks: ws("hooks", { unread: true }) },
  chats: { p: asking(["ask-p"]), r: chat("r", "react", { last_turn_error: "529 the service is overloaded" }), h: chat("h", "hooks", { last_activity_at: "2026-12-27T13:00:00Z" }) },
  inboxLater: [],
});

type Call = (method: string, params: { workspace?: string } & Partial<InboxSetLaterParams>) => Promise<unknown>;
function daemon(sent: Array<[string, unknown]>, other?: Call): Call {
  return async (method, params) => {
    sent.push([method, params]);
    const answer = await other?.(method, params);
    if (answer !== undefined) return answer;
    if (method === "workspace.wait") {
      return { last_text: params.workspace === "h" ? "Failed webhooks are **retried**." : "", open_requests: params.workspace === "p" ? [permission("p", "make reindex")] : [] };
    }
    return method === "inbox.set_later" ? { later: [] } : {};
  };
}

/** The page over a daemon that records what it is asked; `other` answers in its place when it returns something. */
async function open(render: (children: React.ReactNode) => Promise<void>, { other, given = state(), beside }: { other?: Call; given?: object; beside?: React.ReactNode } = {}) {
  Object.defineProperty(window.HTMLElement.prototype, "clientWidth", { configurable: true, get: () => width });
  Object.assign(globalThis, { CSS: window.CSS });
  const { client, useApp } = await import("@/state/app");
  const { InboxPage } = await import("./InboxPage");
  const sent: Array<[string, unknown]> = [];
  spyOn(client, "call").mockImplementation(daemon(sent, other) as never);
  useApp.setState(given);
  await render(
    <>
      <InboxPage />
      {beside}
    </>,
  );
  return { useApp, asked: (method: string) => sent.filter(([name]) => name === method).map(([, params]) => params) };
}

/** A key as the browser sends it: to what has the keyboard. */
const press = (key: string, more: KeyboardEventInit = {}) =>
  act(async () => {
    (document.activeElement ?? document.body).dispatchEvent(new window.KeyboardEvent("keydown", { key, cancelable: true, bubbles: true, ...more }));
  });
const rows = () => [...document.querySelectorAll("[data-inbox-item]")].map((row) => row.getAttribute("data-inbox-item"));
const itemOf = (element: Element | null | undefined) => element?.closest("[data-inbox-item]")?.getAttribute("data-inbox-item") ?? null;
const current = () => itemOf(document.querySelector('[aria-current="true"]'));
const focused = () => itemOf(document.activeElement);
const composer = () => document.querySelector<HTMLInputElement>('[data-testid="composer"]');
/** Long enough for the conversation to load, then for a key to answer what it shows. */
const settle = () => act(async () => void (await Bun.sleep(560)));

domTest("the list says what each one asks, why it stopped or its last words", import.meta.path, async ({ render, until }) => {
  const { useApp, asked } = await open(render);
  await until(() => document.body.textContent!.includes("make reindex"));
  expect(rows()).toEqual(["request:p", "failed:r", "finished:hooks"]);
  expect([...document.querySelectorAll('[data-testid="inbox-text"]')].map((line) => line.textContent)).toEqual([
    "Bash: make reindex",
    "Stopped: 529 the service is overloaded",
    "Failed webhooks are retried.",
  ]);
  // Said with the item's name to who does not see it.
  const row = document.querySelector("[data-inbox-row]")!;
  expect(document.getElementById(row.getAttribute("aria-describedby")!)?.textContent).toBe("Bash: make reindex");
  // Each conversation is read once, however often the list renders; not the one that says why it stopped.
  await act(async () => useApp.setState((s) => ({ workspaces: { ...s.workspaces } })));
  expect(asked("workspace.wait")).toEqual([
    { workspace: "p", timeout_secs: 0 },
    { workspace: "h", timeout_secs: 0 },
  ]);
  // Another request of the same conversation is read in its turn.
  await act(async () => useApp.setState((s) => ({ chats: { ...s.chats, p: asking(["ask-p", "ask-q"]) } })));
  expect(asked("workspace.wait")).toHaveLength(3);
});

domTest("what a run, a login or a review needs is said in a line, with the one thing to do about it", import.meta.path, async ({ render, until }) => {
  const ran = (id: string, last_run: object) => ({ id, workspace_id: `${id}-ws`, error: null, state: "active", spec: { name: id }, last_run: { chat_id: `${id}-run`, trigger: "schedule", started_at: "2026-12-27T14:00:00Z", ...last_run } }) as unknown as RoutineInfo;
  const logins = [{ name: "aws", label: "AWS (staging)" }];
  const routines = Object.fromEntries(
    [
      ran("Triage", { state: "blocked", summary: "The tickets cannot be read.", said_at: "2026-12-27T14:30:00Z" }),
      ran("Costs", { state: "partial", summary: "Two services of three.", logins }),
      ran("Audit", { state: "blocked", summary: "No access.", logins }),
      ran("Digest", { state: "undeclared" }),
    ].map((one) => [one.id, one]),
  );
  const names = Object.keys(routines);
  const given = {
    ...state(),
    workspaces: Object.fromEntries(names.map((name) => [`${name}-ws`, ws(`${name}-ws`, { unread: true })])),
    chats: Object.fromEntries(names.map((name) => [`${name}-run`, chat(`${name}-run`, `${name}-ws`)])),
    routines,
    reviews: { counted_week: null, subjects: [], not_started: { error: "The daily review for 2026-12-26 could not start: agent unavailable", at: "2026-12-27T12:00:00Z" } },
  };
  const other: Call = async (method) => {
    if (method === "workspace.wait") return { last_text: "I read the night's errors.", open_requests: [] };
    if (method === "reviews.start" || method === "reviews.info") return given.reviews;
    if (method === "session.login") return { session: {}, url: null, output: "" };
  };
  const { asked } = await open(render, { given, other });
  await until(() => document.body.textContent!.includes("night's errors"));
  const row = (at: number) => document.querySelectorAll<HTMLElement>("[data-inbox-item]")[at]!;
  const shown = [...document.querySelectorAll<HTMLElement>("[data-inbox-item]")].map((one) => [
    one.querySelector("[data-inbox-row]")!.getAttribute("aria-label"),
    one.querySelector('[data-testid="inbox-text"]')!.textContent,
    [...one.querySelectorAll("button")].at(-1)!.textContent,
  ]);
  expect(shown).toEqual([
    ["Triage", "Blocked: The tickets cannot be read.", "Run again"],
    ["AWS (staging)", "Expired: Costs and Audit go without it", "Log in"],
    ["Weekly review", "The daily review for 2026-12-26 could not start: agent unavailable", "Try again"],
    ["Costs", "Partly done: Two services of three.", "Mark as seen"],
    ["Digest", "Result not declared: I read the night's errors.", "Mark as seen"],
  ]);
  expect(row(1).textContent).toContain("2 automations");
  const act_ = (at: number) => act(async () => [...row(at).querySelectorAll("button")].at(-1)!.click());
  await act_(0);
  // What the login prints shows beside the list.
  await act_(1);
  expect(current()).toStartWith("login:");
  await act_(2);
  expect(asked("routine.run")).toEqual([{ routine: "Triage" }]);
  expect(asked("session.login")).toEqual([{ workspace: "Costs-ws", name: "aws", remote: false }]);
  expect(asked("reviews.start")).toEqual([{}]);
});

domTest("the outline of the item picked follows the corners of its group's card", import.meta.path, async ({ render }) => {
  await open(render);
  // Two wait, one is to look at.
  expect([...document.querySelectorAll("[data-inbox-item]")].map(cornersOf)).toEqual([["top"], ["bottom"], ["top", "bottom"]]);
  expect([...document.querySelectorAll("[data-inbox-row]")].every((row) => row.classList.contains("rounded-[inherit]"))).toBe(true);
});

domTest("three conversations are read at a time, and one that could not be is read again", import.meta.path, async ({ render, until }) => {
  const ids = ["a", "b", "c", "d", "e"];
  let reading = 0;
  let most = 0;
  let away = true;
  const { useApp, asked } = await open(render, {
    given: { ...state(), workspaces: Object.fromEntries(ids.map((id) => [id, ws(id, { unread: true })])), chats: Object.fromEntries(ids.map((id) => [id, chat(id, id)])) },
    other: async (method, { workspace }) => {
      if (method !== "workspace.wait") return;
      most = Math.max(most, ++reading);
      await Bun.sleep(5);
      reading--;
      if (away && workspace === "b") throw new Error("the daemon is away");
      return { last_text: `${workspace} is done`, open_requests: [] };
    },
  });
  await until(() => document.body.textContent!.includes("e is done"));
  expect(most).toBe(3);
  expect(document.body.textContent).not.toContain("b is done");
  away = false;
  await act(async () => useApp.setState((s) => ({ workspaces: { ...s.workspaces } })));
  await until(() => document.body.textContent!.includes("b is done"));
  // The others were not.
  expect(asked("workspace.wait").filter((params) => (params as { workspace: string }).workspace !== "b")).toHaveLength(4);
});

domTest("the keys go through the list and answer, and the next item takes the place", import.meta.path, async ({ render, until }) => {
  const { useApp, asked } = await open(render);
  await until(() => document.body.textContent!.includes("make reindex"));
  // The keyboard is on the item selected, and goes with it; the conversation beside does not take it.
  expect([current(), focused()]).toEqual(["request:p", "request:p"]);
  await press("j");
  expect([current(), focused()]).toEqual(["failed:r", "failed:r"]);
  await press("ArrowDown");
  await press("j");
  expect([current(), focused()]).toEqual(["finished:hooks", "finished:hooks"]);
  await press("k");
  await press("ArrowUp");
  expect([current(), focused()]).toEqual(["request:p", "request:p"]);

  // Pressed as the item appears, or held: it answers nothing.
  await press("a");
  await settle();
  await press("a", { repeat: true });
  await press("a", { metaKey: true });
  expect(asked("chat.respond")).toEqual([]);
  await press("a");
  await press("a");
  expect(asked("chat.respond")).toEqual([{ chat: "p", request_id: "ask-p", response: { type: "allow", always: false } }]);

  // Answered, it leaves; the item after it is shown, and has the keyboard.
  await act(async () => useApp.setState((s) => ({ workspaces: { ...s.workspaces, price: ws("price", { activity: "working" }) }, chats: { ...s.chats, p: chat("p", "price", { status: "working" }) } })));
  expect([current(), focused()]).toEqual(["failed:r", "failed:r"]);
  // Nothing to deny there; A marks it as seen, as it does work that is done.
  await settle();
  await press("d");
  expect(asked("chat.respond")).toHaveLength(1);
  await press("a");
  await press("j");
  await settle();
  await press("a");
  expect(asked("workspace.seen")).toEqual([{ workspace: "react" }, { workspace: "hooks" }]);
  // None of it left the page.
  expect(useApp.getState()).toMatchObject({ page: "inbox", selectedId: "other" });
  await press("Enter");
  expect(useApp.getState()).toMatchObject({ page: null, selectedId: "hooks" });
});

domTest("a permission is answered once its conversation shows it, and it alone", import.meta.path, async ({ render, until }) => {
  shows.clear();
  const { useApp, asked } = await open(render);
  await until(() => document.body.textContent!.includes("make reindex"));
  const hints = () => document.querySelector('[data-testid="inbox-keys"]')!.textContent!;
  // Its line is known, its conversation still loads.
  await settle();
  await press("a");
  expect(hints()).not.toContain("Allow once");
  await show("p", "ask-p");
  expect(hints()).toContain("Allow once");
  await press("a");
  expect(asked("chat.respond")).toEqual([]);
  await settle();

  // Another takes its place in the same conversation: it has to be read as well.
  await act(async () => useApp.setState((s) => ({ chats: { ...s.chats, p: asking(["ask-q"]) } })));
  await press("a");
  await show("p", "ask-q");
  await press("a");
  expect(asked("chat.respond")).toEqual([]);
  await settle();
  // A second one waits, a subagent's: a key would not say which.
  await act(async () => useApp.setState((s) => ({ chats: { ...s.chats, p: asking(["ask-q", "ask-r"]) } })));
  await settle();
  await press("a");
  expect(asked("chat.respond")).toEqual([]);
  await act(async () => useApp.setState((s) => ({ chats: { ...s.chats, p: asking(["ask-q"]) } })));
  await settle();
  await press("d");
  expect(asked("chat.respond")).toEqual([{ chat: "p", request_id: "ask-q", response: { type: "deny", message: null } }]);
});

domTest("a proposed run command is kept by the A key as its card shows it, and the key says what it does", import.meta.path, async ({ render, until }) => {
  const { useRunCommandDraft } = await import("@/state/runCommandDraft");
  const proposal = { chat_id: "p", request: { type: "permission_request", request_id: "ask-p", tool_name: "mcp__chauffeur__propose_run_command", input: { repo: "web", command: "npm run dev" }, title: "Run web with this command?" } };
  const { asked } = await open(render, { other: async (method) => (method === "workspace.wait" ? { last_text: "", open_requests: [proposal] } : undefined) });
  await until(() => document.body.textContent!.includes("Run web: npm run dev"));
  expect(document.querySelector('[data-testid="inbox-keys"]')!.textContent).toContain("ASave and runDNot now");
  // Changed on the card, then answered from the list.
  const run_command = { command: "npm start", keep: "team" as const };
  await act(async () => useRunCommandDraft.setState({ "ask-p": run_command }));
  await settle();
  await press("a");
  expect(asked("chat.respond")).toEqual([{ chat: "p", request_id: "ask-p", response: { type: "allow", always: false, run_command } }]);
});

domTest("a key deals with an item only from the list", import.meta.path, async ({ render, until }) => {
  const { asked } = await open(render, {
    beside: (
      <>
        <textarea data-testid="elsewhere" />
        <button type="button" data-testid="sidebar" />
      </>
    ),
  });
  await until(() => document.body.textContent!.includes("make reindex"));
  await settle();
  const answers = async () => {
    for (const key of ["a", "d", "l"]) await press(key);
    return asked("chat.respond").length + asked("inbox.set_later").length;
  };
  for (const id of ["elsewhere", "sidebar"]) {
    document.querySelector<HTMLElement>(`[data-testid="${id}"]`)!.focus();
    expect(await answers()).toBe(0);
  }
  expect(current()).toBe("request:p");
  (document.activeElement as HTMLElement).blur();
  expect(await answers()).toBe(0);
  // An open menu has the keys, wherever the keyboard is.
  document.querySelector<HTMLElement>("[data-inbox-row]")!.focus();
  const menu = document.createElement("div");
  menu.setAttribute("role", "menu");
  document.body.append(menu);
  expect(await answers()).toBe(0);
  menu.remove();
  await press("a");
  expect(asked("chat.respond")).toHaveLength(1);
});

domTest("replying goes to the conversation, which stays while the user writes in it", import.meta.path, async ({ render, until }) => {
  const { useApp, asked } = await open(render);
  await until(() => composer() !== null);
  expect(document.activeElement).not.toBe(composer());
  await press("r");
  expect(document.activeElement).toBe(composer());
  const conversation = composer();

  // Answered: the agent works again, and what is typed next is still for it.
  await act(async () => useApp.setState((s) => ({ workspaces: { ...s.workspaces, price: ws("price", { activity: "working" }) }, chats: { ...s.chats, p: chat("p", "price", { status: "working" }) } })));
  await settle();
  expect(rows()).toEqual(["failed:r", "finished:hooks"]);
  expect(current()).toBeNull();
  for (const key of ["a", "l", "j"]) await press(key);
  expect(asked("workspace.seen")).toEqual([]);
  expect(document.activeElement).toBe(conversation);
  // Done, its result is the item of the same conversation, still there.
  await act(async () => useApp.setState((s) => ({ workspaces: { ...s.workspaces, price: ws("price", { unread: true }) }, chats: { ...s.chats, p: chat("p", "price") } })));
  expect(current()).toBe("finished:price");
  expect(document.activeElement).toBe(conversation);

  // The shortcut of the Inbox goes back to the list.
  const { isMac } = await import("@/lib/keys");
  await press("i", isMac ? { metaKey: true } : { ctrlKey: true });
  expect(focused()).toBe("finished:price");
  expect(useApp.getState().page).toBe("inbox");
  // Dealt with from there, the next one takes its place without the keyboard going to its composer.
  await act(async () => useApp.setState((s) => ({ workspaces: { ...s.workspaces, price: ws("price") } })));
  await settle();
  expect(composer()?.dataset.chat).toBe("h");
  expect(focused()).toBe("finished:hooks");
});

domTest("Esc goes back a step: from the conversation to the list, from the list to what showed before", import.meta.path, async ({ render, until }) => {
  const { showPage } = await import("@/state/app");
  const { drafts } = await import("@/lib/drafts");
  const { useApp, asked } = await open(render, { given: { ...state(), page: null } });
  await until(() => composer() !== null);
  const page = () => useApp.getState().page;
  const enter = (from: "automations" | null) =>
    act(async () => {
      if (from) showPage(from, "hunt");
      else useApp.setState({ page: null });
      showPage("inbox");
    });
  const esc = async () => {
    await press("Escape");
    await act(async () => void (await Bun.sleep(5)));
  };
  const hints = () => document.querySelector('[data-testid="inbox-keys"]')!.textContent!;

  // From the list, to the page it was opened from; ⌘I does the same.
  await enter("automations");
  expect(hints()).toContain("EscBack");
  await esc();
  expect(useApp.getState()).toMatchObject({ page: "automations", automation: "hunt" });
  await settle();

  // From the conversation to the list, and no further with one typed right after.
  await enter(null);
  await press("r");
  await esc();
  expect([page(), focused(), current()]).toEqual(["inbox", "request:p", "request:p"]);
  await esc();
  await press("Escape", { repeat: true });
  expect([page(), focused()]).toEqual(["inbox", "request:p"]);
  await settle();
  await esc();
  expect(useApp.getState()).toMatchObject({ page: null, selectedId: "other" });
  // None of it dealt with an item.
  expect([asked("workspace.seen"), asked("chat.respond"), asked("inbox.set_later")]).toEqual([[], [], []]);

  // What the conversation does with it comes first: its agent interrupted, what is written there kept or emptied.
  await enter(null);
  await settle();
  await press("r");
  const interrupts = (event: Event) => (event as KeyboardEvent).key === "Escape" && event.preventDefault();
  composer()!.addEventListener("keydown", interrupts);
  await esc();
  composer()!.removeEventListener("keydown", interrupts);
  // Nor does one more in its wake go to the list.
  await esc();
  expect(document.activeElement).toBe(composer());
  await settle();
  drafts.setText("p", "wait");
  await esc();
  expect(document.activeElement).toBe(composer());
  await settle();
  drafts.setText("p", "");
  await esc();
  expect(focused()).toBe("request:p");
});

domTest("an Esc that closes something else, or leads nowhere, stays in the Inbox", import.meta.path, async ({ render, until }) => {
  const { showPage } = await import("@/state/app");
  const { useTransfers } = await import("@/state/transfers");
  const sidebar = (
    <div data-sidebar>
      <button type="button" data-testid="row" />
      <input data-testid="name" />
    </div>
  );
  const { useApp } = await open(render, { given: { ...state(), page: null }, beside: sidebar });
  await until(() => composer() !== null);
  await act(async () => showPage("inbox"));
  const page = () => useApp.getState().page;
  // A menu's, and one typed right after it closed.
  const menu = document.createElement("div");
  menu.setAttribute("role", "menu");
  document.body.append(menu);
  await press("Escape");
  menu.remove();
  await press("Escape");
  expect(page()).toBe("inbox");
  await settle();
  // In the sidebar, a name being typed and the workspaces picked go first.
  const row = document.activeElement as HTMLElement;
  for (const [place, picked] of [
    ["name", []],
    ["row", ["react"]],
  ] as const) {
    await act(async () => useTransfers.setState({ picked: [...picked] }));
    document.querySelector<HTMLElement>(`[data-testid="${place}"]`)!.focus();
    await press("Escape");
    expect(page()).toBe("inbox");
    await settle();
  }
  await act(async () => useTransfers.setState({ picked: [] }));
  await press("Escape");
  expect(page()).toBeNull();
  await settle();

  // Nothing showed before it.
  row.focus();
  await act(async () => useApp.setState({ page: "inbox", selectedId: null, beforeInbox: null }));
  expect(document.querySelector('[data-testid="inbox-keys"]')!.textContent).not.toContain("Esc");
  await press("Escape");
  expect([page(), current()]).toEqual(["inbox", "request:p"]);
});

domTest("a question answered leads to the next item, the keyboard back in the list", import.meta.path, async ({ render, until }) => {
  const { useApp } = await open(render);
  await until(() => composer() !== null);
  await press("r");
  expect(document.activeElement).toBe(composer());
  // Its card goes, the composer takes its place.
  await show("p", null);
  expect(document.activeElement).not.toBe(composer());
  await act(async () => useApp.setState((s) => ({ workspaces: { ...s.workspaces, price: ws("price", { activity: "working" }) }, chats: { ...s.chats, p: chat("p", "price", { status: "working" }) } })));
  expect([current(), focused()]).toEqual(["failed:r", "failed:r"]);
});

domTest("going through the list loads none of the conversations passed by", import.meta.path, async ({ render, until }) => {
  await open(render);
  await until(() => composer()?.dataset.chat === "p");
  await press("j");
  expect(composer()).toBeNull();
  await press("j");
  await until(() => composer() !== null);
  expect(composer()?.dataset.chat).toBe("h");
});

domTest("without room beside the list, an item opens where it lives and no key allows what is not read", import.meta.path, async ({ render, until }) => {
  width = 700;
  const { useApp, asked } = await open(render);
  await until(() => document.body.textContent!.includes("make reindex"));
  await settle();
  expect(composer()).toBeNull();
  await press("a");
  expect(asked("chat.respond")).toEqual([]);
  await press("r");
  expect(useApp.getState()).toMatchObject({ page: null, selectedId: "price" });
});

/** The daemon's side of Later: it keeps what it is told and names it, until it refuses. */
function laterDaemon() {
  // By day: in the night, the morning to come is not tomorrow's.
  setSystemTime(new Date(2026, 11, 29, 14, 0));
  let kept: InboxLater[] = [];
  let named = 0;
  const daemon = {
    refuses: false,
    other: (async (method, params) => {
      if (method === "inbox.later") return { later: kept };
      if (method !== "inbox.set_later") return;
      if (daemon.refuses) throw new Error("the daemon is away");
      const came = params.to_tell && { came_at: new Date().toISOString(), to_tell: params.to_tell };
      kept = [...kept.filter((entry) => entry.key !== params.key), ...(params.until ? [{ key: params.key!, at: params.at ?? null, until: params.until, id: `#${++named}`, ...came }] : [])];
      return { later: kept };
    }) as Call,
  };
  return daemon;
}
const moments = () => [...document.querySelectorAll<HTMLElement>('[role="menu"] [role="menuitem"]')];
/** Enter, on what has the keyboard: the browser clicks it. */
const enter = () => act(async () => (document.activeElement as HTMLElement).click());

domTest("L asks when an item comes back: Enter takes tomorrow at nine, then the last choice, and Undo undoes", import.meta.path, async ({ render, until }) => {
  const { useToasts } = await import("@/state/toasts");
  const daemon = laterDaemon();
  const { asked } = await open(render, { other: daemon.other });
  const told = () => useToasts.getState().toasts.map((toast) => toast.message);
  const sent = () => asked("inbox.set_later") as Array<{ key: string; at?: string; until?: string }>;
  await until(() => rows().length === 3);
  await settle();
  await press("l");
  expect(moments().map((one) => one.textContent!.replace(/\d+:\d+(\s?[AP]M)?/, "…")).filter((one) => !one.startsWith("Monday"))).toEqual([
    "In 30 minutes · …",
    "In 1 hour · …",
    "In 3 hours · …",
    "Tomorrow at …",
    "Pick a time…",
  ]);
  expect(document.activeElement!.textContent).toStartWith("Tomorrow at");
  // Closed, nothing was asked, and the keyboard is back on the item.
  await press("Escape");
  expect([moments().length, sent().length, focused()]).toEqual([0, 0, "request:p"]);

  await settle();
  await press("l");
  await enter();
  expect(rows()).toEqual(["failed:r", "finished:hooks"]);
  expect(focused()).toBe("failed:r");
  expect(sent()).toMatchObject([{ key: "request:p", at: "2026-12-27T14:10:00Z" }]);
  expect(new Date(sent()[0]!.until!).getHours()).toBe(9);
  expect(told().at(-1)).toStartWith("price comes back tomorrow at");
  await act(async () => useToasts.getState().toasts.at(-1)!.action!.run());
  expect(rows()).toEqual(["request:p", "failed:r", "finished:hooks"]);

  // Another moment, taken with the arrows or the mouse: the next one starts there.
  await settle();
  await press("l");
  await act(async () => moments().find((one) => one.textContent!.startsWith("In 3 hours"))!.click());
  expect(Math.round((Date.parse(sent().at(-1)!.until!) - Date.now()) / 60_000)).toBe(180);
  await settle();
  await press("l");
  expect(document.activeElement!.textContent).toStartWith("In 3 hours");
  await press("Escape");

  // Refused, it stays and says why, and nothing else.
  daemon.refuses = true;
  await settle();
  await act(async () => useToasts.setState({ toasts: [] }));
  await press("l");
  await enter();
  await until(() => rows().length === 2);
  expect(told()).toEqual(["Could not put it off: the daemon is away"]);
});

domTest("a moment of the user's own is picked in a dialog, within what the daemon keeps", import.meta.path, async ({ render, until, fill }) => {
  const { fieldValue } = await import("@/lib/later");
  const { PickTime } = await import("../PickTime");
  const { asked } = await open(render, { other: laterDaemon().other, beside: <PickTime /> });
  await until(() => rows().length === 3);
  await settle();
  await press("l");
  await act(async () => moments().at(-1)!.click());
  const field = () => document.querySelector<HTMLInputElement>('[data-testid="reminder-time"]');
  expect(document.querySelector("[role=dialog]")!.textContent).toContain("Remind me of price");
  expect(document.activeElement).toBe(field());
  const day = (days: number) => fieldValue(new Date(Date.now() + days * 86_400_000)).slice(0, 10);
  expect([field()!.type, field()!.min.slice(0, 10), field()!.max.slice(0, 10)]).toEqual(["datetime-local", day(0), day(31)]);
  // Past, too far or unfinished, it says what to choose and asks nothing.
  const submit = () => {
    field()!.focus();
    return press("Enter");
  };
  for (const value of ["2026-01-01T09:00", `${day(40)}T09:00`, ""]) {
    await fill('[data-testid="reminder-time"]', value);
    await submit();
    expect(document.querySelector("[role=alert]")!.textContent).toStartWith("Choose a moment to come, on ");
  }
  expect(asked("inbox.set_later")).toEqual([]);
  await fill('[data-testid="reminder-time"]', `${day(3)}T17:45`);
  expect(document.querySelector("[role=alert]")).toBeNull();
  // Said in words too: the field alone may read as another day, by the order it writes them in.
  expect(document.querySelector("[role=dialog]")!.textContent).toMatch(/It comes back on \w+day at \d+:45/);
  await submit();
  expect(asked("inbox.set_later")).toMatchObject([{ key: "request:p", until: new Date(`${day(3)}T17:45`).toISOString() }]);
  expect(field()).toBeNull();
  // The next item takes the keyboard, as after any other answer.
  expect([rows(), focused()]).toEqual([["failed:r", "finished:hooks"], "failed:r"]);
});

domTest("what comes back says it is a reminder, and one of a conversation goes once marked as seen", import.meta.path, async ({ render, until }) => {
  const past = (key: string, at: string | null = null): InboxLater => ({ key, at, until: "2026-12-27T14:30:00Z" });
  const { asked, useApp } = await open(render, {
    other: laterDaemon().other,
    given: { ...state(), inboxLater: [past("finished:hooks", "2026-12-27T13:00:00Z"), past("reminder:other"), past("reminder:react:r"), past("reminder:react")], chats: { ...state().chats, o: chat("o", "other") } },
  });
  await until(() => document.body.textContent!.includes("Failed webhooks are retried."));
  const lines = () => [...document.querySelectorAll("[data-inbox-item]")].map((row) => [row.getAttribute("data-inbox-item"), row.textContent!.includes("Reminder")]);
  // On top of its group; a conversation where nothing waits has a line of its own.
  expect(lines()).toEqual([
    ["failed:r", true],
    ["request:p", false],
    ["finished:hooks", true],
    ["reminder:other", false],
  ]);
  expect(document.querySelector('[data-inbox-item="reminder:other"]')!.textContent).toContain("You asked to be reminded");
  const mark = (key: string) => act(async () => [...document.querySelectorAll<HTMLElement>(`[data-inbox-item="${key}"] button`)].at(-1)!.click());
  await mark("reminder:other");
  expect(asked("inbox.set_later")).toEqual([{ key: "reminder:other" }]);
  expect(rows()).not.toContain("reminder:other");
  // Seen, what failed takes every reminder of its conversation with it.
  expect(current()).toBe("failed:r");
  await settle();
  await press("a");
  expect(asked("workspace.seen")).toEqual([{ workspace: "react" }]);
  expect(asked("inbox.set_later")).toEqual([{ key: "reminder:other" }, { key: "reminder:react:r" }, { key: "reminder:react" }]);
  await act(async () => useApp.setState((s) => ({ workspaces: { ...s.workspaces, react: ws("react") } })));
  expect(rows()).toEqual(["request:p", "finished:hooks"]);
});

domTest("put off again, one that came back is undone as it was: told already", import.meta.path, async ({ render }) => {
  const { useToasts } = await import("@/state/toasts");
  const back: InboxLater = { key: "finished:hooks", at: "2026-12-27T13:00:00Z", until: "2026-12-27T14:30:00Z", id: "first", came_at: "2026-12-27T14:30:00.004Z", to_tell: ["phone"] };
  const { asked, useApp } = await open(render, { other: laterDaemon().other, given: { ...state(), inboxLater: [back] } });
  await act(async () => document.querySelector<HTMLElement>('[data-inbox-item="finished:hooks"] button[title^="Later"]')!.click());
  await act(async () => moments()[1]!.click());
  expect(rows()).toEqual(["request:p", "failed:r"]);
  await act(async () => useToasts.getState().toasts.at(-1)!.action!.run());
  expect(rows()).toEqual(["request:p", "failed:r", "finished:hooks"]);
  const { key, at, until, to_tell } = back;
  expect(asked("inbox.set_later").at(-1)).toEqual({ key, at, until, to_tell });
  expect(useApp.getState().inboxLater).toMatchObject([{ key, at, until, to_tell, came_at: expect.any(String) }]);
});

/** An automation, and the change its run `run` proposes. */
const hunt = (id: string | null) =>
  ({
    id: "hunt",
    workspace_id: "w",
    error: null,
    spec: { name: "Security hunt" },
    ...(id ? { proposal: { id, chat_id: "run", created_at: "2026-12-27T09:04:00Z", what: FOUND } } : {}),
  }) as unknown as RoutineInfo;
const FOUND = { title: "An order opens without being logged in.", evidence: "A test.", impact: "The address.", change: "10 lines.", question: "Is it a real flaw?" };
const proposing = () => ({ ...state(), workspaces: { w: ws("w", { unread: true }) }, chats: { run: chat("run", "w") }, routines: { hunt: hunt("p1") } });

domTest("a change an automation proposes is accepted or declined once it shows beside the list", import.meta.path, async ({ render, until }) => {
  const { useProposalNote } = await import("@/state/inbox");
  let refuse = true;
  const { asked } = await open(render, {
    given: proposing(),
    other: async (method) => {
      if (method !== "routine.decide") return;
      if (refuse) throw new Error("the daemon is away");
      return hunt(null);
    },
  });
  await until(() => rows().length === 1);
  expect(rows()).toEqual(["proposal:p1"]);
  expect(document.querySelector('[data-testid="inbox-text"]')?.textContent).toBe(FOUND.title);
  await press("a");
  expect(asked("routine.decide")).toEqual([]);
  await settle();
  // Refused, it stays, and can be answered again, with the word typed beside it.
  await press("a");
  expect(rows()).toEqual(["proposal:p1"]);
  refuse = false;
  useProposalNote.setState({ p1: " known since May " });
  await press("d");
  await press("d");
  expect(asked("routine.decide")).toEqual([
    { routine: "hunt", proposal: "p1", accept: true, note: undefined },
    { routine: "hunt", proposal: "p1", accept: false, note: "known since May" },
  ]);
  // Answered, what its run did is to look at.
  expect(rows()).toEqual(["finished:w"]);
});

domTest("a reminder marks the change its conversation proposes, and goes with the answer", import.meta.path, async ({ render }) => {
  const { asked } = await open(render, {
    given: { ...proposing(), inboxLater: [{ key: "reminder:w:run", at: null, until: "2026-12-27T14:30:00Z" }] },
    other: async (method) => (method === "routine.decide" ? hunt(null) : undefined),
  });
  const line = () => [rows(), document.querySelector("[data-inbox-item]")!.textContent!.includes("Reminder")];
  expect(line()).toEqual([["proposal:p1"], true]);
  await settle();
  await press("d");
  expect(asked("inbox.set_later")).toEqual([{ key: "reminder:w:run" }]);
  // What its run did is to look at, as if there had been none.
  expect(line()).toEqual([["finished:w"], false]);
});

domTest("a line reads as plain text, whatever its agent wrote it in", import.meta.path, async ({ render, until }) => {
  const asks: OpenRequest = { chat_id: "p", request: { type: "question", request_id: "ask-p", questions: [{ question: "In src/price.js, `filterByPrice` compares **listPrice**: keep it?" }] } as never };
  const proposal = { id: "p1", chat_id: "run", created_at: "2026-12-27T09:04:00Z", what: { ...FOUND, title: "`GET /orders/:id` opens **without** a session." } };
  await open(render, {
    given: { ...state(), workspaces: { price: ws("price", { activity: "needs_input" }), w: ws("w") }, chats: { p: asking(["ask-p"]) }, routines: { hunt: { ...hunt(null), proposal } } },
    other: async (method) => (method === "workspace.wait" ? { last_text: null, open_requests: [asks] } : undefined),
  });
  await until(() => document.body.textContent!.includes("filterByPrice"));
  expect([...document.querySelectorAll('[data-testid="inbox-text"]')].map((line) => line.textContent)).toEqual([
    "In src/price.js, filterByPrice compares listPrice: keep it?",
    "GET /orders/:id opens without a session.",
  ]);
});

domTest("a change an automation proposes opens on that automation's page", import.meta.path, async ({ render }) => {
  const { useApp } = await open(render, { given: proposing() });
  await press("Enter");
  expect(useApp.getState()).toMatchObject({ page: "automations", automation: "hunt", selectedId: "other" });
});

domTest("without room to show it, no key answers a change an automation proposes", import.meta.path, async ({ render, until }) => {
  width = 700;
  const { asked } = await open(render, { given: proposing() });
  await until(() => rows().length === 1);
  await settle();
  await press("a");
  expect(asked("routine.decide")).toEqual([]);
  expect(document.querySelector('[data-testid="inbox-keys"]')?.textContent).not.toContain("Accept");
});

domTest("an automation that could not start opens on its own page", import.meta.path, async ({ render }) => {
  const seo = { id: "seo", workspace_id: "seo-ws", error: "Log in to Search Console", spec: { name: "SEO report" } } as RoutineInfo;
  const { useApp } = await open(render, { given: { ...state(), workspaces: { "seo-ws": ws("seo-ws") }, chats: {}, routines: { seo } } });
  expect(rows()).toEqual([expect.stringMatching(/^routine:seo:/)]);
  await press("Enter");
  expect(useApp.getState()).toMatchObject({ page: "automations", automation: "seo", selectedId: "other" });
});

domTest("without room beside the list, a login started there shows where the code it asks for reads", import.meta.path, async ({ render }) => {
  width = 700;
  const last_run = { chat_id: "run", state: "blocked", trigger: "schedule", started_at: "2026-12-27T14:00:00Z", logins: [{ name: "aws", label: "AWS (staging)" }] };
  const costs = { id: "costs", workspace_id: "costs-ws", error: null, spec: { name: "Costs" }, last_run } as unknown as RoutineInfo;
  const other: Call = async (method) => (method === "session.login" ? { session: {}, url: null, output: "Enter the code WDJB-MJHT" } : undefined);
  const { useApp, asked } = await open(render, { given: { ...state(), workspaces: { "costs-ws": ws("costs-ws") }, chats: {}, routines: { costs } }, other });
  await act(async () => [...document.querySelectorAll<HTMLButtonElement>("[data-inbox-item] button")].at(-1)!.click());
  expect(asked("session.login")).toHaveLength(1);
  expect(useApp.getState()).toMatchObject({ page: "automations", automation: "costs" });
});

domTest("nothing to do says so, with what is at work", import.meta.path, async ({ render }) => {
  await open(render, { given: { ...state(), workspaces: { a: ws("a", { activity: "working" }), b: ws("b", { activity: "working" }) }, chats: {} } });
  expect(document.body.textContent).toContain("Nothing waits for you");
  expect(document.body.textContent).toContain("2 workspaces are at work.");
});

const failedSetup = (ended_at: string) => ({ process_id: "s1", repo: "shop-api", command: "uv sync", exit_code: 2, started_at: "2026-12-27T13:00:00Z", ended_at, tail: ["error: too old"], retrying: false });
/** Nothing waits but a setup, which failed in two workspaces. */
const failing = () => ({
  ...state(),
  chats: {},
  workspaces: { other: ws("other"), orders: ws("orders", { failed_setups: [failedSetup("2026-12-27T14:00:00Z")] }), more: ws("more", { failed_setups: [failedSetup("2026-12-27T13:00:14Z")] }) },
});

domTest("a setup that fails is one line whatever the workspaces, that A marks as seen and Later puts off for good", import.meta.path, async ({ render }) => {
  const { useApp, asked } = await open(render, { given: failing() });
  expect(rows()).toHaveLength(1);
  expect(document.querySelector("[data-inbox-row]")!.getAttribute("aria-label")).toBe("Setup of shop-api failed");
  expect(document.querySelector('[data-testid="inbox-text"]')!.textContent).toBe("2 workspaces, orders last · its dependencies may be missing");
  await settle();
  await press("a");
  expect(asked("setup.seen")).toEqual([{ repo: "shop-api", command: "uv sync", exit_code: 2 }]);
  await press("Enter");
  expect(useApp.getState()).toMatchObject({ page: null, selectedId: "orders" });
  // Put off with no event to go by: one more workspace where it fails the same way is none.
  await press("l");
  await enter();
  const [later] = asked("inbox.set_later") as { key: string; at?: string }[];
  expect([later!.key.startsWith("setup:shop-api:"), later!.at]).toEqual([true, undefined]);
});

domTest("without room beside the list, a setup that failed opens over it, and goes with it", import.meta.path, async ({ render }) => {
  width = 700;
  const { useApp } = await open(render, { given: failing() });
  await act(async () => document.querySelector<HTMLElement>("[data-inbox-row]")!.click());
  expect(useApp.getState().page).toBe("inbox");
  expect(document.querySelector("[role=dialog]")!.textContent).toContain("uv sync stopped after 1h 0m, with exit code 2.");
  await act(async () => useApp.setState({ workspaces: { other: ws("other") } }));
  expect(document.querySelector("[role=dialog]") === null).toBe(true);
});

const fold = "button[aria-expanded]";
const future = (key: string, at: string | null = null): InboxLater => ({ key, at, until: new Date(Date.now() + 3_600_000).toISOString() });

domTest("Later stays folded until opened, remembers it and disappears on Bring back", import.meta.path, async ({ render, click }) => {
  const given = { ...state(), inboxLater: [future("request:p", "2026-12-27T14:10:00Z")] };
  await open(render, { given });
  expect(document.querySelector(fold)?.textContent).toBe("Later 1");
  expect(document.querySelector(fold)?.getAttribute("aria-expanded")).toBe("false");
  expect(rows()).toEqual(["failed:r", "finished:hooks"]);
  await click(fold);
  await render(null);
  const { asked } = await open(render, { given });
  expect(document.querySelector(fold)?.getAttribute("aria-expanded")).toBe("true");
  expect(rows()).toEqual(["failed:r", "finished:hooks", "request:p"]);
  await click('[data-inbox-item="request:p"] [data-inbox-row]');
  await click('[aria-label="Bring back price"]');
  expect(focused()).toBe("request:p");
  expect(asked("inbox.set_later")).toEqual([{ key: "request:p" }]);
  expect(rows()).toEqual(["request:p", "failed:r", "finished:hooks"]);
  expect(document.querySelector(fold)).toBeNull();
});

domTest("Later shows below an empty Inbox and changes or cancels a workspace reminder on a narrow page", import.meta.path, async ({ render, click }) => {
  width = 700;
  const other = laterDaemon().other;
  const given = { ...state(), workspaces: { other: ws("other") }, chats: { o: chat("o", "other") }, inboxLater: [future("reminder:other")] };
  const { asked } = await open(render, { given, other });
  expect(document.body.textContent).toContain("Nothing waits for you");
  await click(fold);
  expect(rows()).toEqual(["reminder:other"]);
  await click('[aria-label="Change time for other"]');
  await enter();
  expect(asked("inbox.set_later")).toMatchObject([{ key: "reminder:other", until: expect.any(String), at: undefined }]);
  expect(document.querySelector("[data-inbox-item]")?.textContent).toContain("tomorrow at");
  await click('[aria-label="Cancel reminder for other"]');
  expect(asked("inbox.set_later").at(-1)).toEqual({ key: "reminder:other" });
  expect(document.querySelector(fold)).toBeNull();
});

domTest("Later previews a conversation without answering it and only L changes it", import.meta.path, async ({ render, click, until }) => {
  const other = laterDaemon().other;
  const given = { ...state(), inboxLater: [future("request:p", "2026-12-27T14:10:00Z")] };
  const { asked, useApp } = await open(render, { given, other });
  await press("j");
  await press("j");
  expect(current()).toBe("finished:hooks");
  await click(fold);
  await press("ArrowDown");
  expect(current()).toBe("request:p");
  await press("k");
  expect(current()).toBe("finished:hooks");
  await click('[data-inbox-item="request:p"] [data-inbox-row]');
  await until(() => composer()?.dataset.chat === "p");
  await press("Enter");
  await settle();
  for (const key of ["a", "d", "r"]) await press(key);
  expect(focused()).toBe("request:p");
  expect(useApp.getState().page).toBe("inbox");
  expect(asked("chat.respond")).toEqual([]);
  expect(asked("inbox.set_later")).toEqual([]);
  await press("l");
  await enter();
  expect(asked("inbox.set_later")).toMatchObject([{ key: "request:p", until: expect.any(String) }]);
  await act(async () => useApp.setState((s) => ({ workspaces: { ...s.workspaces, price: ws("price", { activity: "working" }) } })));
  expect(document.querySelector(fold)).toBeNull();
});

domTest("a refused Bring back restores the line in Later and explains why", import.meta.path, async ({ render, click }) => {
  const { useToasts } = await import("@/state/toasts");
  const inboxLater = [future("finished:hooks", "2026-12-27T13:00:00Z")];
  const other: Call = async (method) => {
    if (method === "inbox.set_later") throw new Error("the daemon is away");
    if (method === "inbox.later") return { later: inboxLater };
  };
  await open(render, { given: { ...state(), inboxLater }, other });
  await click(fold);
  await click('[aria-label="Bring back hooks"]');
  expect(document.querySelector('[aria-label="Bring back hooks"]')).not.toBeNull();
  expect(useToasts.getState().toasts.at(-1)?.message).toBe("Could not bring it back: the daemon is away");
});

domTest("Later reads the missing chats of a quiet workspace to show its reminders", import.meta.path, async ({ render, click }) => {
  const given = { ...state(), inboxLater: [future("reminder:other"), future("reminder:other:o")] };
  const other: Call = async (method) => method === "chat.list" ? { chats: [chat("o", "other")] } : undefined;
  const { asked } = await open(render, { given, other });
  expect(asked("chat.list")).toEqual([{ workspace: "other", all: true }]);
  await click(fold);
  expect(rows().slice(-2)).toEqual(["reminder:other", "reminder:other:o"]);
});

const weekly = { first_proposed: "2026-12-22T10:00:00Z", id: "brief", state: "open", title: "Shorter replies", summary: "You ask for fewer words", fix: { kind: "instruction", line: "Be brief.", agents: ["codex"] } };
const week = { subjects: [weekly], counted_week: "2026-12-27", stale: true, auto_refresh_enabled: true };
const reviewing = { ...state(), workspaces: {}, chats: {}, reviews: week };

domTest("a weekly answer leaves at once, comes back on refusal and can be retried and undone", import.meta.path, async ({ render }) => {
  const { useToasts } = await import("@/state/toasts");
  const { useProposalNote } = await import("@/state/inbox");
  const slow = deferred<void>();
  let refuse = true;
  const { asked } = await open(render, {
    given: reviewing,
    other: async (method) => {
      if (method === "reviews.info" || method === "reviews.undo") return week;
      if (method !== "reviews.decide") return;
      if (refuse) {
        await slow.promise;
        throw new Error("The file changed");
      }
      const decision = { id: "answer", undone_at: null };
      return { ...week, subjects: [{ ...weekly, state: "applied", decisions: [decision] }] };
    },
  });
  const last = () => useToasts.getState().toasts.at(-1)!;
  expect(rows()).toEqual(["subject:brief"]);
  const row = document.querySelector("[data-inbox-item]")!;
  for (const word of [weekly.title, weekly.summary, "Decide"]) expect(row.textContent).toContain(word);
  useProposalNote.setState({ "subject:brief": "  All chats  " });
  await settle();
  await press("a");
  expect(rows()).toEqual([]);
  await act(async () => slow.resolve());
  expect(last().message).toContain("The file changed");
  expect(rows()).toEqual(["subject:brief"]);
  refuse = false;
  await settle();
  await press("a");
  const answers = asked("reviews.decide");
  expect(answers).toHaveLength(2);
  expect(answers[0]).toMatchObject({ action: "apply", fix: weekly.fix, subject_ids: ["brief"], note: "All chats", idempotency_key: expect.any(String) });
  expect(answers[1]).toEqual(answers[0]);
  expect(rows()).toEqual([]);
  expect(last().action?.label).toBe("Undo");
  await act(async () => last().action!.run());
  expect(asked("reviews.undo")).toEqual([{ decision_id: "answer" }]);
  expect(rows()).toEqual(["subject:brief"]);
  expect(asked("reviews.refresh")).toEqual([]);
});

domTest("D declines just the weekly proposal shown beside the list", import.meta.path, async ({ render }) => {
  const { asked } = await open(render, { given: reviewing, other: async (method) => method === "reviews.info" ? week : { subjects: [] } });
  await settle();
  await press("d");
  expect(asked("reviews.decide")).toMatchObject([{ action: "decline", subject_ids: ["brief"] }]);
  expect(rows()).toEqual([]);
});

domTest("L puts off a weekly proposal with the Inbox menu without recording an answer", import.meta.path, async ({ render }) => {
  const daemon = laterDaemon();
  const { asked } = await open(render, { given: reviewing, other: async (method, params) => method === "reviews.info" ? week : daemon.other(method, params) });
  await settle();
  await press("l");
  expect(moments().length).toBeGreaterThan(1);
  await enter();
  expect(asked("inbox.set_later")).toMatchObject([{ key: "subject:brief", at: weekly.first_proposed }]);
  expect(asked("reviews.decide")).toEqual([]);
  expect(rows()).toEqual([]);
});

domTest("a missing draft hides A and still allows D", import.meta.path, async ({ render }) => {
  const reviews = { ...week, subjects: [{ ...weekly, fix: { kind: "code", brief: "Fix it", repos: ["repo"] } }] };
  const { asked } = await open(render, { given: { ...reviewing, reviews }, other: async (method) => method === "reviews.info" ? reviews : { subjects: [] } });
  await settle();
  expect(document.body.textContent).not.toContain("Accept");
  await press("a");
  expect(asked("reviews.decide")).toEqual([]);
  await press("d");
  expect(asked("reviews.decide")).toMatchObject([{ action: "decline" }]);
});

domTest("undo after a lost reply lets the same answer use a fresh key", import.meta.path, async ({ render }) => {
  const { undoReview } = await import("@/state/reviews");
  const keys: string[] = [];
  await open(render, { given: reviewing, other: async (method, params) => {
    if (method === "reviews.decide" && "idempotency_key" in params) {
      keys.push(String(params.idempotency_key));
      throw new Error("Disconnected");
    }
    return week;
  } });
  await settle();
  await press("a");
  expect(keys).toHaveLength(1);
  await act(async () => undoReview(keys[0]!));
  await settle();
  await press("a");
  expect(new Set(keys).size).toBe(2);
});
