import { expect, test } from "bun:test";
import type { ChatInfo, InboxLater, InboxScreen, WorkspaceInfo } from "@chauffeur/protocol";
import { type Ask, isToTell, tellEach } from "./comeBack";

const ws = (id: string, more: Partial<WorkspaceInfo> = {}) => ({ id, state: "ready", activity: "idle", unread: false, running_tasks: 0, ...more }) as WorkspaceInfo;
const chat = (id: string, workspace_id: string, more: Partial<ChatInfo> = {}) => ({ id, workspace_id, status: "idle", closed: false, last_activity_at: "2026-12-27T14:00:00Z", ...more }) as ChatInfo;

let asked = 0;
const came = (key: string, to_tell: InboxScreen[] = ["desktop"]): InboxLater => ({ key, at: null, until: "2026-12-27T14:30:00Z", id: `${key}#${++asked}`, came_at: "2026-12-27T14:30:00Z", to_tell });

/** A daemon with these in its Inbox. `before` runs ahead of an answer: it may hold it back, or fail it. */
function daemon(later: InboxLater[], { workspaces = [] as WorkspaceInfo[], chats = [] as ChatInfo[], before = async (_method: string, _params: { workspace?: string }) => {} } = {}) {
  const answer = async (method: string, params: { workspace?: string; id?: string; on?: InboxScreen }) => {
    await before(method, params);
    switch (method) {
      case "inbox.later":
        return { later };
      case "inbox.told": {
        const entry = later.find((one) => one.id === params.id && isToTell(one, params.on!));
        later = later.map((one) => (one === entry ? { ...one, to_tell: one.to_tell!.filter((screen) => screen !== params.on) } : one));
        return { first: !!entry };
      }
      case "workspace.list":
        return { workspaces };
      case "routine.list":
        return { routines: [] };
      case "mentions.list":
        return { mentions: [] };
      case "chat.list":
        return { chats: chats.filter((one) => one.workspace_id === params.workspace) };
      case "workspace.wait": {
        const found = chats.find((one) => one.id === params.workspace);
        if (!found) throw Object.assign(new Error("chat not found"), { code: 404 });
        return { workspace: ws(found.workspace_id), chats: [found] };
      }
      default:
        return null;
    }
  };
  return { ask: answer as unknown as Ask, left: (on: InboxScreen = "desktop") => later.filter((entry) => isToTell(entry, on)).map(({ key }) => key) };
}

/** Whoever tells on a screen, and what they said, in the words of the item and its conversation. */
function screen(ask: Ask, on: InboxScreen = "desktop", retryMs?: number) {
  const said: string[] = [];
  const { look, stop } = tellEach(ask, on, async ({ item, chat }, take) => void ((await take()) && said.push(`${item.key} ${chat?.id}`)), retryMs);
  return { said, look, stop };
}

test("what still waits is told once, and what no longer does is taken without a word", async () => {
  const later = ["request:asks", "failed:stopped", "finished:done", "reminder:quiet", "reminder:quiet:old", "finished:seen", "finished:away", "request:deleted", "proposal:gone"].map((key) => came(key));
  const { ask, left } = daemon(later, {
    workspaces: [ws("price", { activity: "needs_input" }), ws("react", { unread: true }), ws("done", { unread: true }), ws("quiet"), ws("seen"), ws("away", { state: "archived", unread: true })],
    chats: [
      chat("asks", "price", { status: "needs_input" }),
      chat("stopped", "react", { last_turn_error: "529" }),
      chat("d", "done"),
      chat("q", "quiet"),
      chat("old", "quiet", { closed: true }),
      chat("s", "seen"),
      chat("a", "away"),
    ],
  });
  const here = screen(ask);
  here.look();
  await Bun.sleep(10);
  expect(here.said.sort()).toEqual(["failed:stopped stopped", "finished:done d", "reminder:quiet q", "request:asks asks"]);
  expect(left()).toEqual([]);
  // Nor again, whoever looks.
  here.look();
  const reopened = screen(ask);
  reopened.look();
  await Bun.sleep(10);
  expect([here.said.length, reopened.said]).toEqual([4, []]);
});

test("one that is slow to read holds back no other, and stays to be told until it is", async () => {
  let read = () => {};
  const slow = new Promise<void>((resolve) => (read = resolve));
  const { ask, left } = daemon([came("finished:far"), came("finished:here")], {
    workspaces: [ws("far", { unread: true }), ws("here", { unread: true })],
    chats: [chat("f", "far"), chat("h", "here")],
    before: async (method, { workspace }) => (method === "chat.list" && workspace === "far" ? slow : undefined),
  });
  const here = screen(ask);
  here.look();
  await Bun.sleep(10);
  expect([here.said, left()]).toEqual([["finished:here h"], ["finished:far"]]);
  // Looked for again meanwhile, it is not told twice.
  here.look();
  read();
  await Bun.sleep(10);
  expect([here.said, left()]).toEqual([["finished:here h", "finished:far f"], []]);
});

test("on a machine that does not answer, what is known to wait is told on time, without its conversation", async () => {
  const { ask, left } = daemon([came("finished:far"), came("finished:seen"), came("failed:stopped")], {
    workspaces: [ws("far", { unread: true }), ws("seen"), ws("react", { unread: true })],
    chats: [chat("f", "far"), chat("s", "seen"), chat("stopped", "react", { last_turn_error: "529" })],
    before: async (method) => {
      if (method === "chat.list") throw new Error("the machine does not answer");
    },
  });
  const here = screen(ask);
  here.look();
  await Bun.sleep(10);
  // The others are for that machine to say.
  expect([here.said, left()]).toEqual([["finished:far undefined"], ["finished:seen", "failed:stopped"]]);
  here.stop();
});

test("what could not be read, or told, stays to be told and is tried again", async () => {
  let failures = 1;
  const { ask, left } = daemon([came("request:asks")], {
    workspaces: [ws("a", { activity: "needs_input" })],
    chats: [chat("asks", "a", { status: "needs_input" })],
    before: async (method) => {
      if (method === "chat.list" && failures-- > 0) throw new Error("the machine does not answer");
    },
  });
  let refusals = 1;
  const said: string[] = [];
  const phone = async ({ item }: { item: { key: string } }, take: () => Promise<boolean>) => {
    if (refusals-- > 0) throw new Error("the relay is away");
    said.push(item.key);
    await take();
  };
  const { look, stop } = tellEach(ask, "desktop", phone, 5);
  look();
  await Bun.sleep(1);
  expect([said, left()]).toEqual([[], ["request:asks"]]);
  await Bun.sleep(40);
  expect([said, left()]).toEqual([["request:asks"], []]);
  stop();
});

test("one being told is not looked for again, on a screen that has it kept only once it is", async () => {
  const { ask, left } = daemon([came("finished:a", ["phone"])], { workspaces: [ws("a", { unread: true })], chats: [chat("one", "a")] });
  const sent: string[] = [];
  const { look } = tellEach(ask, "phone", async ({ item }, take) => {
    sent.push(item.key);
    await Bun.sleep(10);
    await take();
  });
  look();
  await Bun.sleep(5);
  look();
  await Bun.sleep(20);
  look();
  await Bun.sleep(5);
  expect([sent, left("phone")]).toEqual([["finished:a"], []]);
});

test("each screen is told for itself, and one that stopped looks no more", async () => {
  let away = true;
  const { ask, left } = daemon([came("finished:a", ["phone"]), came("finished:b", ["desktop", "phone"])], {
    workspaces: [ws("a", { unread: true }), ws("b", { unread: true })],
    chats: [chat("one", "a"), chat("two", "b")],
    before: async (method) => {
      if (method === "routine.list" && away) throw new Error("the daemon is away");
    },
  });
  const phone = screen(ask, "phone", 5);
  phone.look();
  await Bun.sleep(1);
  phone.stop();
  away = false;
  await Bun.sleep(20);
  expect(phone.said).toEqual([]);
  const desktop = screen(ask);
  desktop.look();
  await Bun.sleep(10);
  expect([desktop.said, left(), left("phone")]).toEqual([["finished:b two"], [], ["finished:a", "finished:b"]]);
});
