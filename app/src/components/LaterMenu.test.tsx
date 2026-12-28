import { expect, setSystemTime, spyOn } from "bun:test";
import type { InboxLater, WorkspaceInfo } from "@chauffeur/protocol";
import { act } from "react";
import { domTest } from "@/test/dom";

const shop = { id: "shop", slug: "shop", title: "Checkout", path: "shop", branch: "shop", parent_id: null, state: "ready", activity: "idle", tickets: [], worktrees: [], created_at: "2026-01-01", pinned: false, position: 0, running_tasks: 0, section_id: null } as unknown as WorkspaceInfo;
const items = () => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')];
const labels = () => items().map((one) => one.textContent!);
const pickItem = (label: string) => act(async () => items().find((one) => one.textContent!.startsWith(label))!.click());

async function daemon() {
  // In an hour is still today: past eleven at night, it is said otherwise.
  setSystemTime(new Date(2026, 10, 3, 14, 0));
  const { client, useApp } = await import("@/state/app");
  const { useToasts } = await import("@/state/toasts");
  const sent: Array<{ key: string; until?: string }> = [];
  const later = new Map<string, InboxLater>();
  spyOn(client, "call").mockImplementation((async (method: string, params: { key: string; until?: string }) => {
    if (method !== "inbox.set_later") return { apps: [] };
    sent.push(params);
    later.delete(params.key);
    if (params.until) later.set(params.key, { key: params.key, at: null, until: params.until, id: `#${sent.length}` });
    return { later: [...later.values()] };
  }) as never);
  return { sent, useApp, said: () => useToasts.getState().toasts.at(-1)!, minutes: () => Math.round((Date.parse(sent.at(-1)!.until!) - Date.now()) / 60_000) };
}

domTest("a workspace's menu sets a reminder of it, then says when it is and cancels it", import.meta.path, async ({ render }) => {
  const { sent, useApp, said, minutes } = await daemon();
  const { Sidebar } = await import("./Sidebar");
  useApp.setState({ workspacesLoaded: true, workspaces: { shop, gone: { ...shop, id: "gone", slug: "gone", state: "cleanup_failed" } }, inboxLater: [] });
  await render(<Sidebar />);
  const menu = (slug: string) => act(async () => void document.querySelector(`[data-workspace="${slug}"]`)!.dispatchEvent(new window.MouseEvent("contextmenu", { bubbles: true, cancelable: true })));
  await menu("shop");
  await pickItem("Remind me…");
  expect(labels()).toContain("Pick a time…");
  await pickItem("In 1 hour");
  expect([sent[0]!.key, minutes()]).toEqual(["reminder:shop", 60]);
  expect(said().message).toStartWith("You will be reminded of Checkout at ");
  expect(items()).toEqual([]);

  // To come, it is said where it was asked for; there it goes, and Undo keeps its moment.
  const until = sent[0]!.until!;
  await menu("shop");
  expect(labels()).not.toContain("Remind me…");
  await pickItem("Reminder at ");
  expect(sent.at(-1)).toEqual({ key: "reminder:shop" });
  expect(said().message).toBe("No reminder of Checkout any more");
  await act(async () => said().action!.run());
  expect(sent.at(-1)).toEqual({ key: "reminder:shop", until });
  // One that came is no longer to come.
  await act(async () => useApp.setState({ inboxLater: [{ key: "reminder:shop", at: null, until: "2026-01-01T09:00:00Z" }] }));
  await menu("shop");
  expect(labels()).toContain("Remind me…");
  await act(async () => void document.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
  // A workspace half put away has nothing to come back for.
  await menu("gone");
  expect(labels()).toContain("Rename");
  expect(labels()).not.toContain("Remind me…");
});

domTest("a conversation has a reminder of its own, beside its workspace's", import.meta.path, async ({ render }) => {
  const { sent, useApp } = await daemon();
  const { reminderItem } = await import("./LaterMenu");
  const { ContextMenu } = await import("./ContextMenu");
  const tomorrow = new Date(Date.now() + 86_400_000).toISOString();
  useApp.setState({ inboxLater: [{ key: "reminder:shop", at: null, until: tomorrow }] });
  const show = (key: string) => render(<ContextMenu key={key} x={0} y={0} items={[reminderItem({ workspace: shop, chat: "one" })]} onClose={() => {}} />);
  await show("before");
  await pickItem("Remind me…");
  await pickItem("Tomorrow at ");
  expect(sent[0]!.key).toBe("reminder:shop:one");
  await show("after");
  expect(labels()).toEqual([expect.stringMatching(/^Reminder tomorrow at .* · Cancel$/)]);
});

domTest("a menu left open keeps the morning it says, and counts half an hour from the click", import.meta.path, async ({ render }) => {
  const { sent, useApp } = await daemon();
  const { reminderItem } = await import("./LaterMenu");
  const { ContextMenu } = await import("./ContextMenu");
  const night = (hour: number, minute: number) => new Date(2026, 10, 3, hour, minute);
  for (const [label, until] of [["This morning at ", night(9, 0)], ["In 30 minutes", night(5, 31)]] as const) {
    useApp.setState({ inboxLater: [] });
    setSystemTime(night(4, 59));
    await render(<ContextMenu key={label} x={0} y={0} items={[reminderItem({ workspace: shop })]} onClose={() => {}} />);
    await pickItem("Remind me…");
    setSystemTime(night(5, 1));
    await pickItem(label);
    expect(sent.at(-1)!.until).toBe(until.toISOString());
  }
});

domTest("an Undo undoes what it was shown for, and nothing asked for since", import.meta.path, async () => {
  const { useApp, said } = await daemon();
  const { cancelReminder, remindOf } = await import("@/state/inbox");
  const { useToasts } = await import("@/state/toasts");
  useApp.setState({ inboxLater: [] });
  const until = () => useApp.getState().inboxLater.map((entry) => entry.until);
  const about = { workspace: shop };
  await remindOf(about, new Date("2099-01-01T09:00:00Z"));
  await cancelReminder(about);
  await remindOf(about, new Date("2099-01-01T12:00:00Z"));
  const [set, dropped, again] = useToasts.getState().toasts.map(({ action }) => action!);
  for (const old of [set, dropped]) {
    await act(async () => old!.run());
    expect(until()).toEqual(["2099-01-01T12:00:00.000Z"]);
    expect(said().message).toBe("Nothing undone: that was changed since");
  }
  await act(async () => again!.run());
  expect(until()).toEqual([]);
});
