import { expect, test } from "bun:test";
import { dockLabel, bannerEnabled, useDesktopNotifications } from "./desktopNotifications";

const prefs = { badge: true, count: true };
const workspaces = { w: { state: "ready", activity: "needs_input", unread: true } } as const;
const a = { id: "a", workspace_id: "w", closed: false, status: "needs_input" } as const;
const b = { ...a, id: "b" };
const mention = { seen: false, share_id: "s", chat: "a", thread: "t" };

test("two agents in one workspace take priority over finished turns until answered", () => {
  expect(dockLabel(workspaces, { a, b }, [], prefs)).toBe("2");
  expect(dockLabel(workspaces, { a, b: { ...b, status: "idle" } }, [], prefs)).toBe("1");
  expect(dockLabel(workspaces, {}, [], prefs)).toBe("•");
  expect(dockLabel({ w: { state: "ready", activity: "needs_input", unread: false } }, {}, [], prefs)).toBeUndefined();
});

test("questions survive reading, while unread failures and mentions clear", () => {
  const failed = { ...b, status: "error" } as const;
  const read = { w: { state: "ready", activity: "needs_input", unread: false } } as const;
  expect(dockLabel(workspaces, { a, failed }, [mention, mention], prefs)).toBe("2");
  expect(dockLabel(read, { a, failed }, [], prefs)).toBe("1");
  expect(dockLabel(read, {}, [mention], prefs)).toBe("1");
  expect(dockLabel(read, {}, [{ ...mention, seen: true }], prefs)).toBeUndefined();
});

test("closed conversations and archived workspaces leave the count", () => {
  expect(dockLabel(workspaces, { a: { ...a, closed: true } }, [], prefs)).toBe("•");
  expect(dockLabel({ w: { state: "archived", activity: "idle", unread: true } }, { a }, [], prefs)).toBeUndefined();
});

test("a request answered during a disconnect no longer counts from a cached chat", () => {
  expect(dockLabel({ w: { state: "ready", activity: "idle", unread: true } }, { a }, [], prefs)).toBe("•");
});

test("the badge can hide just the number or disappear entirely", () => {
  expect(dockLabel(workspaces, { a }, [], { ...prefs, count: false })).toBe("•");
  expect(dockLabel(workspaces, { a }, [], { ...prefs, badge: false })).toBeUndefined();
});

test("muting banners preserves category choices and leaves the badge on", () => {
  const initial = useDesktopNotifications.getState();
  try {
    useDesktopNotifications.setState({ finished: false, banners: false });
    expect(bannerEnabled()).toBeFalse();
    expect(bannerEnabled("needs_input")).toBeFalse();
    expect(useDesktopNotifications.getState().badge).toBeTrue();
    useDesktopNotifications.setState({ banners: true });
    expect(bannerEnabled("finished")).toBeFalse();
    expect(bannerEnabled("needs_input")).toBeTrue();
  } finally {
    useDesktopNotifications.setState(initial);
  }
});
