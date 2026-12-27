import { afterEach, beforeEach, expect, mock, spyOn } from "bun:test";
import type { ChatInfo, OpenRequest, RoutineInfo, WorkspaceInfo } from "@chauffeur/protocol";
import { act, useLayoutEffect, useRef, useSyncExternalStore } from "react";
import type { InboxItem } from "@/lib/inbox";
import { domTest } from "@/test/dom";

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

type Call = (method: string, params: { workspace?: string; key?: string; at?: string; until?: string }) => Promise<unknown>;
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

domTest("Later takes an item out at once, and Undo brings it back", import.meta.path, async ({ render, until }) => {
  const { useToasts } = await import("@/state/toasts");
  let refuse = false;
  const kept: Array<{ key: string; at: string | null; until: string }> = [];
  const { asked } = await open(render, {
    other: async (method, params) => {
      if (method === "inbox.later") return { later: kept };
      if (method !== "inbox.set_later") return;
      if (refuse) throw new Error("the daemon is away");
      return { later: params.until ? [{ key: params.key!, at: params.at ?? null, until: params.until }] : [] };
    },
  });
  const told = () => useToasts.getState().toasts.map((toast) => toast.message);
  await until(() => rows().length === 3);
  await settle();
  await press("l");
  expect(rows()).toEqual(["failed:r", "finished:hooks"]);
  const params = asked("inbox.set_later")[0] as { key: string; at: string; until: string };
  expect(params).toMatchObject({ key: "request:p", at: "2026-12-27T14:10:00Z" });
  expect(new Date(params.until).getHours()).toBe(9);
  expect(told().at(-1)).toContain("price comes back tomorrow at");
  await act(async () => useToasts.getState().toasts.at(-1)!.action!.run());
  expect(rows()).toEqual(["request:p", "failed:r", "finished:hooks"]);

  // Refused, it stays and says why, and nothing else.
  refuse = true;
  await settle();
  await act(async () => useToasts.setState({ toasts: [] }));
  await press("l");
  await until(() => rows().length === 3);
  expect(told()).toEqual(["Could not put it off: the daemon is away"]);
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

domTest("nothing to do says so, with what is at work", import.meta.path, async ({ render }) => {
  await open(render, { given: { ...state(), workspaces: { a: ws("a", { activity: "working" }), b: ws("b", { activity: "working" }) }, chats: {} } });
  expect(document.body.textContent).toContain("Nothing waits for you");
  expect(document.body.textContent).toContain("2 workspaces are at work.");
});
