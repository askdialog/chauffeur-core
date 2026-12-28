import { expect, spyOn } from "bun:test";
import type { ChatInfo, EventEnvelope, InboxLater, InboxSetLaterParams, InboxToldParams, Mentioned, OpenRequest, ReviewsInfo, RoutineInfo, WorkspaceInfo } from "@chauffeur/protocol";
import { domTest } from "@/test/dom";

const ws = (id: string, more: Partial<WorkspaceInfo> = {}) =>
  ({ id, slug: id, title: id, state: "ready", activity: "idle", unread: false, running_tasks: 0, worktrees: [], tickets: [], created_at: "2026-12-27T08:00:00Z", ...more }) as unknown as WorkspaceInfo;
const chat = (id: string, workspace_id: string, more: Partial<ChatInfo> = {}) =>
  ({ id, workspace_id, agent: "claude", title: `About ${id}`, status: "idle", closed: false, kind: "chat", running_tasks: 0, mcp_servers: [], created_at: "2026-12-27T08:00:00Z", last_activity_at: "2026-12-27T14:00:00Z", ...more }) as unknown as ChatInfo;
const byId = <T extends { id: string }>(all: T[]) => Object.fromEntries(all.map((one) => [one.id, one]));
let named = 0;
/** An entry whose moment came, as the daemon tells of it: the user is still to hear of it here, unless `to_tell` says otherwise. */
const came = (key: string, more: Partial<InboxLater> = {}): InboxLater => ({ key, at: null, until: "2026-12-27T14:30:00Z", id: `#${++named}`, came_at: "2026-12-27T14:30:00Z", to_tell: ["desktop"], ...more });

type Held = { workspaces: WorkspaceInfo[]; chats: ChatInfo[]; routines: RoutineInfo[]; mentions: Mentioned[]; reviews: ReviewsInfo | null };
/**
 * The Mac app on a fake daemon that holds these, in the background unless `focused`. `reads` holds back what the
 * daemon says of a workspace's conversations; `second`, another window takes each reminder just before.
 */
async function app({ focused = false, later = [], more = {}, reads, second = false, ...given }: Partial<Held> & { focused?: boolean; later?: InboxLater[]; more?: object; reads?: Promise<void>; second?: boolean } = {}) {
  const held: Held = { workspaces: [], chats: [], routines: [], mentions: [], reviews: null, ...given };
  const banners: Record<string, unknown>[] = [];
  Object.defineProperty(navigator, "platform", { value: "MacIntel" });
  window.__TAURI_INTERNALS__ = {
    metadata: { currentWindow: { label: "main" } },
    transformCallback: () => 1,
    async invoke(command: string, args: Record<string, unknown>) {
      if (command === "send_banner") banners.push({ ...args, target: String(args.target).startsWith("{") ? JSON.parse(args.target as string) : null });
      if (command === "take_slack_links") return [];
    },
  };
  let front = focused;
  Object.defineProperty(document, "hasFocus", { value: () => front });
  const { client, startApp, useApp } = await import("./app");
  const { followReminders } = await import("./reminders");
  const { useToasts } = await import("./toasts");
  let kept = later;
  const sent: Array<[string, unknown]> = [];
  spyOn(client, "start").mockImplementation(() => {});
  const subscribe = spyOn(client, "subscribe");
  const tell = (event: unknown) => subscribe.mock.calls[0]![1]({ seq: null, ts: "", event: { scope: "registry", event } } as EventEnvelope);
  const keep = (next: InboxLater[]) => {
    kept = next;
    tell({ type: "inbox_later_changed", later: kept });
  };
  const daemon = async (method: string, params: { workspace?: string } & Partial<InboxSetLaterParams & InboxToldParams>) => {
    sent.push([method, params]);
    switch (method) {
      case "inbox.later":
        return { later: kept };
      case "inbox.set_later":
        keep([...kept.filter((entry) => entry.key !== params.key), ...(params.until ? [{ key: params.key!, at: params.at ?? null, until: params.until, id: `#${++named}` }] : [])]);
        return { later: kept };
      case "inbox.told": {
        const entry = kept.find((one) => one.id === params.id && one.to_tell?.includes(params.on!));
        if (entry) keep(kept.map((one) => (one === entry ? { ...one, to_tell: one.to_tell!.filter((screen) => screen !== params.on) } : one)));
        return { first: !!entry && !second };
      }
      case "workspace.list":
        return { workspaces: held.workspaces, sections: [] };
      case "routine.list":
        return { routines: held.routines };
      case "mentions.list":
        return { mentions: held.mentions };
      case "reviews.info":
        return held.reviews;
      case "chat.list":
        await reads;
        return { chats: held.chats.filter((one) => one.workspace_id === params.workspace) };
      case "workspace.wait": {
        const asks: OpenRequest = { chat_id: "asks", request: { type: "permission_request", request_id: "r", tool_name: "Bash", input: { command: "make reindex" }, title: null } };
        const one = held.chats.find(({ id }) => id === params.workspace)!;
        return { workspace: held.workspaces.find(({ id }) => id === one.workspace_id), chats: [one], last_text: "The **filter** works.", open_requests: one.id === "asks" ? [asks] : [] };
      }
      default:
        return {};
    }
  };
  spyOn(client, "call").mockImplementation(daemon as never);
  startApp();
  followReminders();
  useApp.setState({ workspaces: byId(held.workspaces), chats: byId(held.chats), routines: byId(held.routines), mentions: held.mentions, reviews: held.reviews, workspacesLoaded: true, ...more });
  return {
    useApp,
    banners,
    titles: () => banners.map(({ title }) => title),
    toasts: () => useToasts.getState().toasts,
    asked: (method: string) => sent.filter(([name]) => name === method).map(([, params]) => params),
    /** Those the user is still to be told of here. */
    left: () => kept.filter((entry) => entry.to_tell?.includes("desktop")).map(({ key }) => key),
    /** The daemon says that some came. */
    comes: async (...entries: InboxLater[]) => {
      keep([...kept.filter((one) => !entries.some(({ key }) => key === one.key)), ...entries]);
      await Bun.sleep(20);
    },
    tell,
    focus: (now: boolean) => {
      front = now;
    },
  };
}

domTest("what comes back is told as it was the first time, once, and not when it was dealt with", import.meta.path, async () => {
  const asking = chat("asks", "price", { status: "needs_input", open_requests: ["r"], last_activity_at: "2026-12-27T14:10:00Z" });
  const { banners, comes, left, toasts } = await app({
    workspaces: [ws("price", { activity: "needs_input", unread: true }), ws("hooks", { unread: true }), ws("seen"), ws("away", { state: "archived", unread: true })],
    chats: [asking, chat("done", "hooks"), chat("read", "seen"), chat("gone", "away")],
  });
  const request = came("request:asks", { at: "2026-12-27T14:10:00Z" });
  await comes(request, came("finished:seen"), came("finished:away"), came("reminder:away"), came("finished:hooks", { at: "2026-12-27T13:00:00Z" }));
  expect(banners).toEqual([{ title: "price", subtitle: "Claude needs your input", body: "Bash: make reindex", target: { workspace: "price", chat: "asks" } }]);
  expect(left()).toEqual([]);
  // The same list told again, as after another change, says nothing more; put off again, it is told again.
  await comes();
  expect(banners).toHaveLength(1);
  await comes(came("request:asks"));
  expect(banners).toHaveLength(2);
  expect(toasts()).toEqual([]);
});

domTest("a conversation where nothing waits is told with its last words, and opens from its banner", import.meta.path, async () => {
  const { banners, comes, useApp } = await app({ workspaces: [ws("hooks")], chats: [chat("a", "hooks"), chat("b", "hooks", { last_activity_at: "2026-12-27T09:00:00Z" })] });
  await comes(came("reminder:hooks:b"));
  expect(banners).toEqual([{ title: "hooks", subtitle: "You asked to be reminded", body: "The filter works.", target: { workspace: "hooks", chat: "b" } }]);
  const { inboxOf } = await import("@/lib/inbox");
  expect(inboxOf(useApp.getState()).map((item) => item.key)).toEqual(["reminder:hooks:b"]);
});

domTest("each kind of item says what it is about", import.meta.path, async () => {
  const what = { title: "`GET /orders/:id` opens without a session.", evidence: "", impact: "", change: "", question: "Real?" };
  const hunt = { id: "hunt", workspace_id: "w", error: null, spec: { name: "Security hunt" }, proposal: { id: "p", chat_id: "run", created_at: "2026-12-27T09:00:00Z", what } } as unknown as RoutineInfo;
  const failing = { id: "digest", workspace_id: "d", error: "Log in to Search Console", spec: { name: "Digest" } } as unknown as RoutineInfo;
  const mention = { id: "m", seen: false, at: Date.parse("2026-12-27T13:00:00Z"), author: { name: "Sam", email: "" }, text: "What about this?", share_title: "Checkout" } as unknown as Mentioned;
  const reviews = { counted_week: "2026-12-20", subjects: [{ id: "s", title: "Shorter replies", summary: "You ask for fewer words", state: "open", weight: { value: 30 } }], not_started: { error: "The daily review for 2026-12-26 could not start: agent unavailable", at: "2026-12-27T13:00:00Z" } } as unknown as ReviewsInfo;
  const ran = { trigger: "schedule", started_at: "2026-12-27T09:00:00Z", state: "blocked" };
  const triage = { id: "triage", workspace_id: "t", error: null, spec: { name: "Triage" }, last_run: { ...ran, chat_id: "sorts", summary: "The tickets cannot be read." } } as unknown as RoutineInfo;
  const costs = { id: "costs", workspace_id: "c", error: null, spec: { name: "Costs" }, last_run: { ...ran, chat_id: "adds", logins: [{ name: "aws", label: "AWS (staging)" }] } } as unknown as RoutineInfo;
  const { banners, comes, useApp } = await app({ workspaces: ["w", "d", "t", "c"].map((id) => ws(id)), chats: [chat("run", "w"), chat("sorts", "t")], routines: [hunt, failing, triage, costs], mentions: [mention], reviews });
  const { inboxOf } = await import("@/lib/inbox");
  await comes(...inboxOf(useApp.getState()).map(({ key }) => came(key)));
  const said = Object.fromEntries(banners.map(({ title, body, target }) => [title, [body, target]]));
  expect(said).toEqual({
    Digest: ["Log in to Search Console", null],
    "Security hunt": ["GET /orders/:id opens without a session.", { workspace: "w", chat: "run" }],
    "Shorter replies": ["You ask for fewer words", null],
    "Weekly review": ["The daily review for 2026-12-26 could not start: agent unavailable", null],
    Triage: ["Blocked: The tickets cannot be read.", { workspace: "t", chat: "sorts" }],
    "AWS (staging)": ["Expired: Costs goes without it", null],
    Chauffeur: ["Sam mentioned you on Checkout: What about this?", { mention: "m" }],
  });
  // Asked to be reminded of a run that is blocked: that is what is said, not its last words.
  await comes(came("reminder:t:sorts"));
  expect(banners.at(-1)).toMatchObject({ title: "Triage", body: "Blocked: The tickets cannot be read.", target: { workspace: "t", chat: "sorts" } });
});

domTest("several that come together ring once", import.meta.path, async () => {
  const sounds = await import("@/lib/sounds");
  const played = spyOn(sounds, "playSound").mockResolvedValue(undefined);
  const { comes, titles } = await app({ workspaces: ["a", "b", "c"].map((id) => ws(id)), chats: ["a", "b", "c"].map((id) => chat(id, id)) });
  await comes(...["a", "b", "c"].map((id) => came(`reminder:${id}`)));
  expect(titles().sort()).toEqual(["a", "b", "c"]);
  expect(played).toHaveBeenCalledTimes(1);
});

domTest("one that another window of the app tells is not told again by this one", import.meta.path, async () => {
  const { asked, banners, comes, toasts } = await app({ second: true, workspaces: [ws("hooks")], chats: [chat("a", "hooks")] });
  await comes(came("reminder:hooks"));
  expect([asked("inbox.told").length, banners, toasts()]).toEqual([1, [], []]);
});

domTest("a clock set back after one was told keeps no other from being told", import.meta.path, async () => {
  const { comes, titles } = await app({ workspaces: [ws("hooks"), ws("price")], chats: [chat("a", "hooks"), chat("p", "price")] });
  await comes(came("reminder:hooks", { came_at: "2026-12-27T15:30:00Z" }));
  await comes(came("reminder:price", { came_at: "2026-12-27T14:30:00Z" }));
  expect(titles()).toEqual(["hooks", "price"]);
});

domTest("what came while Chauffeur was closed is told as it opens, however long its conversations take to load", import.meta.path, async () => {
  let load = () => {};
  const reads = new Promise<void>((resolve) => (load = resolve));
  const later = [came("reminder:hooks:a"), came("reminder:price", { to_tell: [] })];
  const { banners, comes, left, titles } = await app({ later, reads, workspaces: [ws("hooks"), ws("price")], chats: [chat("a", "hooks"), chat("p", "price")], more: { workspacesLoaded: false, workspaces: {}, chats: {} } });
  await comes();
  // Closed again before that, it would be told the next time.
  expect([banners, left()]).toEqual([[], ["reminder:hooks:a"]]);
  load();
  await Bun.sleep(20);
  expect([titles(), left()]).toEqual([["hooks"], []]);
  expect(banners[0]!.body).toBe("The filter works.");
});

domTest("one told before the app was closed still has its conversation, and goes once that is opened", import.meta.path, async () => {
  const { selectWorkspace } = await import("./app");
  const { inboxOf } = await import("@/lib/inbox");
  const { banners, comes, useApp } = await app({
    later: [came("reminder:hooks", { to_tell: [] }), came("reminder:price:p", { to_tell: [] })],
    workspaces: [ws("hooks"), ws("price")],
    chats: [chat("a", "hooks"), chat("p", "price")],
    more: { chats: {} },
  });
  const listed = () => inboxOf(useApp.getState()).map((item) => [item.key, "workspace" in item && item.chat, item.at]);
  await comes();
  expect(listed()).toEqual([
    ["reminder:hooks", "a", "2026-12-27T14:00:00Z"],
    ["reminder:price:p", "p", "2026-12-27T14:00:00Z"],
  ]);
  selectWorkspace("price");
  expect(listed()).toHaveLength(1);
  expect(banners).toEqual([]);
});

domTest("in front of its conversation, a message says it and the line stays; elsewhere the message opens it", import.meta.path, async () => {
  const { useDesktopNotifications } = await import("@/lib/desktopNotifications");
  const { inboxOf } = await import("@/lib/inbox");
  const { asked, banners, comes, titles, toasts, useApp } = await app({ focused: true, workspaces: [ws("hooks"), ws("price")], chats: [chat("a", "hooks"), chat("p", "price")], more: { selectedId: "hooks", page: null } });
  const listed = () => inboxOf(useApp.getState()).map((item) => item.key);
  await comes(came("reminder:hooks:a"));
  expect(banners).toEqual([]);
  expect(toasts().map(({ message, action }) => [message, action?.label])).toEqual([["Reminder: hooks", undefined]]);
  expect(listed()).toEqual(["reminder:hooks:a"]);
  // Another one gets its banner, as an agent's news would.
  await comes(came("reminder:price"));
  expect(titles()).toEqual(["price"]);
  // With the banners off, the app itself says it; from there it opens, and has done its work.
  useDesktopNotifications.setState({ banners: false });
  await comes(came("reminder:price"));
  const { message, action } = toasts().at(-1)!;
  expect([message, action?.label]).toEqual(["Reminder: price", "Open"]);
  action!.run();
  await Bun.sleep(5);
  expect(useApp.getState()).toMatchObject({ page: null, selectedId: "price" });
  expect(listed()).toEqual(["reminder:hooks:a"]);
  expect(asked("inbox.set_later")).toEqual([{ key: "reminder:price" }]);
});

domTest("a reminder leaves once its conversation is opened or its agent at work again, not before it came", import.meta.path, async () => {
  const { selectChat, selectWorkspace, setTab } = await import("./app");
  const { comes, tell, useApp } = await app({ workspaces: [ws("hooks"), ws("price")], chats: [chat("a", "hooks"), chat("b", "hooks"), chat("p", "price")], more: { selectedId: "price", selectedChat: { hooks: "a" }, page: null } });
  const kept = () => useApp.getState().inboxLater.map((entry) => entry.key);
  const toCome = { key: "reminder:price:p", at: null, until: new Date(Date.now() + 3_600_000).toISOString() };
  await comes(came("reminder:hooks"), came("reminder:hooks:a"), came("reminder:hooks:b"), toCome);
  // The window back in front is no visit: the user may look for it in the Inbox.
  window.dispatchEvent(new Event("focus"));
  expect(kept()).toHaveLength(4);
  selectWorkspace("hooks");
  expect(kept()).toEqual(["reminder:hooks:b", "reminder:price:p"]);
  selectChat("hooks", "b");
  expect(kept()).toEqual(["reminder:price:p"]);
  selectWorkspace("price");
  expect(kept()).toEqual(["reminder:price:p"]);
  // Another view of its workspace is not its conversation.
  useApp.setState({ tab: { hooks: "terminal" } });
  await comes(came("reminder:hooks:b"));
  selectWorkspace("hooks");
  expect(kept()).toContain("reminder:hooks:b");
  setTab("hooks", "chat");
  expect(kept()).toEqual(["reminder:price:p"]);

  await comes(came("reminder:hooks:b"));
  tell({ type: "chat_upserted", chat: chat("a", "hooks", { status: "working" }) });
  expect(kept()).toContain("reminder:hooks:b");
  tell({ type: "chat_upserted", chat: chat("b", "hooks", { status: "working" }) });
  expect(kept()).toEqual(["reminder:price:p"]);
});
