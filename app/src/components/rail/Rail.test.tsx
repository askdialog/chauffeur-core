import { expect, mock, spyOn } from "bun:test";
import type { ChatInfo, EventEnvelope, RoutineInfo, SectionInfo, UpdateStatus, WorkerInfo, WorkspaceInfo } from "@chauffeur/protocol";
import { act, type ReactNode } from "react";
import { DEFAULT_LAYOUT } from "@/lib/splitLayout";
import type { AppState } from "@/state/app";
import { domTest } from "@/test/dom";

const ws = (id: string, more: Partial<WorkspaceInfo> = {}) =>
  ({ id, slug: id, title: null, path: `/tmp/${id}`, branch: id, parent_id: null, state: "ready", activity: "idle", tickets: [], worktrees: [], created_at: "2026-12-27T08:00:00Z", pinned: false, unread: false, position: 0, running_tasks: 0, section_id: null, ...more }) as unknown as WorkspaceInfo;
/** Listed in this order, as the user would have put them. */
const listed = (...all: WorkspaceInfo[]) => Object.fromEntries(all.map((one, index) => [one.id, { ...one, position: all.length - index }]));

/** The mockup's: two pinned, three in a section that say something, four at rest. */
const shop = () =>
  listed(
    ws("design", { title: "Design system v2", pinned: true, section_id: null }),
    ws("relevance", { title: "Search relevance", pinned: true }),
    ws("webhooks", { title: "Retry failed Stripe webhooks", section_id: "checkout", unread: true }),
    ws("price", { title: "Price filter ignores discounts", section_id: "checkout", activity: "needs_input", unread: true }),
    ws("onepage", { title: "Checkout on one page", section_id: "checkout", activity: "working" }),
    ws("build", { title: "Why is the build slow?" }),
    ws("react", { title: "Upgrade React 19" }),
    ws("reviews", { title: "Product page reviews" }),
    ws("emails", { title: "Onboarding emails" }),
  );
const checkout: SectionInfo = { id: "checkout", name: "Checkout", folded: false };

type Call = (method: string, params: Record<string, unknown>) => unknown;
/**
 * The whole app on a daemon that records what it is asked. `onResize` is given what measures the
 * page; `view` shows the workspaces, as a field to type in, and `realView` for real.
 */
async function app(
  render: (children: ReactNode) => Promise<void>,
  given: Partial<AppState> = {},
  answer?: Call,
  { onResize = () => {}, view = () => <input data-testid="composer" />, realView = false }: { onResize?: (measure: () => void) => void; view?: (shown: { workspace: WorkspaceInfo }) => ReactNode; realView?: boolean } = {},
) {
  Object.assign(globalThis, {
    CSS: window.CSS,
    ResizeObserver: class {
      constructor(measure: () => void) {
        onResize(measure);
      }
      observe() {}
      disconnect() {}
    },
    // For the composer's editor.
    MutationObserver: window.MutationObserver,
    getComputedStyle: window.getComputedStyle.bind(window),
  });
  // The pages and the dialogs are not the matter here. Each domTest runs in a process of its own, the
  // only one these mocks reach.
  const extensions = await import("@/extensions");
  void mock.module("@/extensions", () => ({ ...extensions, GlobalExtensionView: () => null, ExtensionPageView: ({ page }: { page: string }) => <p>The {page} page</p> }));
  if (!realView) void mock.module("@/components/WorkspaceView", () => ({ WorkspaceView: view }));
  void mock.module("@/components/SharingPage", () => ({ SharingPage: () => null }));
  void mock.module("@/components/ReviewsPage", () => ({ ReviewsPage: () => null }));
  void mock.module("@/components/SettingsDialog", () => ({ SettingsDialog: () => null }));
  const create = await import("@/components/CreateWorkspaceDialog");
  void mock.module("@/components/CreateWorkspaceDialog", () => ({ ...create, CreateWorkspaceDialog: () => null }));
  const { client, useApp } = await import("@/state/app");
  spyOn(client, "start").mockImplementation(() => {});
  const told: Array<(envelope: EventEnvelope) => void> = [];
  spyOn(client, "subscribe").mockImplementation(((topics: { registry?: boolean }, onEvent: (envelope: EventEnvelope) => void) => {
    if (topics.registry) told.push(onEvent);
    return { lastSeq: null, close: () => {} };
  }) as never);
  // The window is in front.
  document.hasFocus = () => true;
  const sent: Array<[string, Record<string, unknown>]> = [];
  spyOn(client, "call").mockImplementation((async (method: string, params: Record<string, unknown>) => {
    sent.push([method, params]);
    return (await answer?.(method, params)) ?? { shares: [], agents: [], workspaces: [], later: [] };
  }) as never);
  const { App } = await import("@/App");
  // On a page, no workspace is the one shown.
  const identity = { email: "me@shop.example", team_domain: null, member: false, can_sign_in: true, can_share: true };
  useApp.setState({ sidebarFolded: true, workspacesLoaded: true, workspaces: shop(), sections: [checkout], page: "sharing", connection: { status: "open" } as never, identity, ...given });
  await render(<App />);
  return {
    useApp,
    sent,
    asked: (method: string) => sent.filter(([name]) => name === method).map(([, params]) => params),
    /** The daemon tells what a workspace is at now. */
    news: (workspace: WorkspaceInfo) => act(async () => told.forEach((tell) => tell({ seq: 1, ts: "2026-12-27T10:00:00Z", event: { scope: "registry", event: { type: "workspace_upserted", workspace } } } as EventEnvelope))),
  };
}

const find = (selector: string) => document.querySelector<HTMLElement>(selector);
const is = (selector: string) => find(selector) !== null;
const byId = (id: string) => `[data-testid="${id}"]`;
const OVER = byId("sidebar-over");
/** What shows of the sidebar: itself, its rail, or both once it is over the page. */
const shows = () => [is(byId("sidebar-rail")) && "rail", is("aside[data-sidebar]") && (is(`${OVER} aside`) ? "sidebar over the page" : "sidebar")].filter(Boolean).join(", ");
const rail = () => find(byId("sidebar-rail"))!;
const page = () => find("main")!;
const tile = (slug: string) => find(`[data-tile="${slug}"]`);
const tiles = () => [...document.querySelectorAll("[data-tile]")].map((one) => one.getAttribute("data-tile"));
/** The places of the tiles, from the top; null for one left empty. */
const places = () => [...find(byId("rail-tiles"))!.firstElementChild!.children].map((one) => one.querySelector("[data-tile]")?.getAttribute("data-tile") ?? null);
const others = () => find(byId("rail-others"));
const row = (slug: string) => find(`[data-workspace="${slug}"]`);
const tooltip = () => find('[role="tooltip"]')?.textContent ?? null;
const names = () => [...rail().querySelectorAll("button")].map((one) => one.getAttribute("aria-label"));
/** What has the keyboard, by its name; null when nothing has. */
const focused = () => {
  const says = (attribute: string) => document.activeElement?.getAttribute(attribute);
  const [onTile, onRow] = [says("data-tile"), says("data-workspace")];
  return onTile ? `tile ${onTile}` : onRow ? `row ${onRow}` : (says("data-testid") ?? says("aria-label") ?? null);
};

const tap = (element: Element | null) => act(async () => (element as HTMLElement).click());
const focus = (element: HTMLElement | null) => act(async () => element!.focus());
/** A key as the browser sends it. This DOM takes any Alt for AltGr, which no shortcut goes with. */
const keydown = (init: KeyboardEventInit) => Object.assign(new window.KeyboardEvent("keydown", { cancelable: true, bubbles: true, ...init }), { getModifierState: () => false });
/** To what has the keyboard. */
const send = (event: Event) => act(async () => void (document.activeElement ?? document.body).dispatchEvent(event));
/** `mod` is ⌘, Ctrl outside macOS. */
const press = async (key: string, { mod = false, code }: { mod?: boolean; code?: string } = {}) => {
  const { isMac } = await import("@/lib/keys");
  await send(keydown({ key, code, metaKey: mod && isMac, ctrlKey: mod && !isMac }));
};
/** `to` is what the mouse goes to, leaving `element`. */
const mouse = (type: string, element: Element | null, to: Element | null = null) => act(async () => void element!.dispatchEvent(new window.MouseEvent(type, { bubbles: true, cancelable: true, relatedTarget: to })));
/** Clicked as the mouse does it: pressed first. */
const strike = async (element: Element | null) => {
  await mouse("mousedown", element);
  await tap(element);
};
/** The mouse goes on it. What only comes under a still mouse is told by a `mouseover` alone. */
const hover = async (element: Element | null) => {
  await mouse("mouseover", element);
  await mouse("mousemove", element);
};
const items = () => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')];
const choose = (label: string) => tap(items().find((one) => one.textContent!.startsWith(label))!);

domTest("⌘B folds the sidebar to its rail, unfolds it, and it is kept", import.meta.path, async ({ render, click }) => {
  await app(render, { sidebarFolded: false });
  expect(shows()).toBe("sidebar");
  await press("b", { mod: true });
  expect(shows()).toBe("rail");
  // Read again at the next launch, as the test below does.
  expect(localStorage.getItem("chauffeur.sidebarHidden")).toBe("1");
  await click(byId("unfold-sidebar"));
  expect(shows()).toBe("sidebar");
  expect(localStorage.getItem("chauffeur.sidebarHidden")).toBe("0");
  await click(byId("fold-sidebar"));
  expect(shows()).toBe("rail");
});

domTest("folded or unfolded from the keyboard, the sidebar keeps it, on the button that undoes it", import.meta.path, async ({ render, click }) => {
  await app(render, { page: null, selectedId: "react" });
  await focus(find(byId("unfold-sidebar")));
  await click(byId("unfold-sidebar"));
  expect(focused()).toBe("fold-sidebar");
  await focus(row("build"));
  await press("b", { mod: true });
  expect(focused()).toBe("unfold-sidebar");
  // Opened over the page, then for good.
  await tap(others());
  await press("b", { mod: true });
  expect(focused()).toBe("fold-sidebar");
  // From the page, it stays there.
  await focus(find(byId("composer")));
  await press("b", { mod: true });
  expect(focused()).toBe("composer");
});

domTest("an extension's page has its entry under Automations, open or folded, and its keys open it from anywhere; one without a page has none", import.meta.path, async ({ render, click }) => {
  const database = (version: string) => ({ extensions: [{ id: "database", name: "Database", version, enabled: true, package: { desired_installed: true } }] }) as unknown as Partial<AppState>;
  const { useApp } = await app(render, { sidebarFolded: false, selectedId: "react", page: null, ...database("0.33.0") });
  const entries = () => [...document.querySelectorAll('[data-testid$="-entry"]')].map((one) => one.getAttribute("data-testid"));
  const current = () => [...document.querySelectorAll('[aria-current="page"]')].map((one) => one.getAttribute("data-testid"));
  const keys = async () => {
    const { isMac } = await import("@/lib/keys");
    await send(keydown({ key: "6", code: "Digit6", altKey: true, metaKey: isMac }));
  };
  expect(entries()).toEqual(["inbox-entry", "automations-entry", "databases-entry"]);
  await click(byId("databases-entry"));
  expect([page().textContent, current()]).toEqual(["The databases page", ["databases-entry"]]);
  // From a workspace, whose views it is no more one of.
  await act(async () => useApp.setState({ page: null }));
  await focus(find(byId("composer")));
  await keys();
  expect(page().textContent).toBe("The databases page");
  await press("b", { mod: true });
  expect(names().slice(2, 4)).toEqual(["Automations", "Databases"]);
  expect(current()).toEqual(["rail-databases"]);
  await act(async () => useApp.setState({ page: "sharing" }));
  await click(byId("rail-databases"));
  expect(page().textContent).toBe("The databases page");

  await act(async () => useApp.setState({ page: "sharing", ...database("0.32.2") }));
  expect(names()).not.toContain("Databases");
  await keys();
  expect(useApp.getState().page).toBe("sharing");
});

domTest("whoever had the sidebar hidden finds its rail", import.meta.path, async ({ render }) => {
  localStorage.setItem("chauffeur.sidebarHidden", "1");
  const { useApp } = await import("@/state/app");
  await app(render, { sidebarFolded: useApp.getState().sidebarFolded });
  expect(shows()).toBe("rail");
});

domTest("what takes the whole window gives the sidebar back as it was", import.meta.path, async ({ render }) => {
  const { useApp } = await app(render);
  const { showLinearMap, toggleSidebar } = await import("@/state/app");
  for (const folded of [true, false]) {
    const before = folded ? "rail" : "sidebar";
    await act(async () => useApp.setState({ sidebarFolded: folded, linearMapShown: true }));
    expect(shows()).toBe("");
    // ⌘B there leaves the map, from the keyboard as from the macOS menu.
    await (folded ? press("b", { mod: true }) : act(async () => toggleSidebar()));
    expect(useApp.getState().linearMapShown).toBe(false);
    expect(shows()).toBe(before);
    await act(async () => useApp.setState({ officeShown: true }));
    expect(shows()).toBe("");
    await press("b", { mod: true });
    await act(async () => useApp.setState({ officeShown: false }));
    expect(shows()).toBe(before);
  }
  await act(async () => showLinearMap(false));
});

domTest("the rail shows a tile for each workspace that says something, by name and state, and counts the others", import.meta.path, async ({ render }) => {
  const { useApp } = await app(render);
  expect(rail().tagName).toBe("NAV");
  expect(names()).toEqual([
    "Unfold the sidebar",
    "Inbox, 2 items wait for you",
    "Automations",
    "Design system v2",
    "Search relevance",
    "Retry failed Stripe webhooks, not seen",
    "Price filter ignores discounts, waits for you",
    "Checkout on one page, working",
    "4 other workspaces, open the list",
    "New workspace",
    "Search everything",
    "Sharing",
    "Settings",
  ]);
  expect(tiles().map((slug) => tile(slug!)!.textContent)).toEqual(["DS", "SR", "RF", "PF", "CO"]);
  expect(tiles().map((slug) => tile(slug!)!.querySelector("[data-mark]")?.getAttribute("data-mark"))).toEqual([undefined, undefined, "unseen", "waits", "works"]);
  expect(others()!.textContent).toBe("+4");
  // The one shown has a tile too, until another one is.
  await act(async () => useApp.setState({ page: null, selectedId: "react" }));
  expect(tiles()).toEqual(["design", "relevance", "webhooks", "price", "onepage", "react"]);
  expect(tile("react")!.getAttribute("aria-current")).toBe("page");
  expect(others()!.textContent).toBe("+3");
  // Nothing behind it: no button.
  await act(async () => useApp.setState({ workspaces: listed(ws("one", { pinned: true })) }));
  expect(tiles()).toEqual(["one"]);
  expect(is(byId("rail-others"))).toBe(false);
});

domTest("the tiles that do not fit scroll between the rest, and fade where there are more", import.meta.path, async ({ render }) => {
  const heights = { clientHeight: 300, scrollHeight: 300 };
  for (const key of ["clientHeight", "scrollHeight"] as const) Object.defineProperty(window.HTMLElement.prototype, key, { configurable: true, get: () => heights[key] });
  const measures = new Set<() => void>();
  await app(render, {}, undefined, { onResize: (measure) => measures.add(measure) });
  const list = find(byId("rail-tiles"))!;
  const fades = async (scrollTop: number, scrollHeight: number) => {
    Object.assign(heights, { scrollHeight });
    list.scrollTop = scrollTop;
    await act(async () => measures.forEach((measure) => measure()));
    const [top, , , bottom] = list.style.maskImage.slice("linear-gradient(".length, -1).split(/, (?!100)/);
    return [top, bottom];
  };
  expect(await fades(0, 300)).toEqual(["black", "black"]);
  expect(is(byId("rail-more-notices"))).toBe(false);
  expect(await fades(0, 900)).toEqual(["black", "transparent"]);
  expect(await fades(200, 900)).toEqual(["transparent", "transparent"]);
  // The notices say it with an arrow: their icons may leave nothing to fade at the edge.
  expect(is(byId("rail-more-notices"))).toBe(true);
  expect(await fades(600, 900)).toEqual(["transparent", "black"]);
  // What leads to the others is not among them.
  expect(list.contains(others())).toBe(false);
});

domTest("the pages keep on the rail what their entries say", import.meta.path, async ({ render }) => {
  const broken = { id: "seo", workspace_id: "seo", state: "active", error: "Log in to Search Console", spec: { name: "SEO", schedule: { days: [], times: [] } } } as unknown as RoutineInfo;
  const { useApp } = await app(render, { workspaces: listed(...Array.from({ length: 120 }, (_, index) => ws(`w${index}`, { unread: true }))) });
  const button = (id: string) => find(byId(`rail-${id}`))!;
  expect(button("inbox").textContent).toBe("99+");
  expect(button("inbox").getAttribute("aria-label")).toBe("Inbox, 120 items wait for you");
  await act(async () => useApp.setState({ workspaces: listed(ws("seo"), ws("w", { unread: true })), routines: { seo: broken }, page: "reviews" }));
  // The automation that could not start waits too.
  expect(button("inbox").textContent).toBe("2");
  expect(button("automations").getAttribute("aria-label")).toBe("Automations, an automation needs attention");
  expect(button("automations").getAttribute("aria-current")).toBe("page");
  await tap(button("inbox"));
  expect(useApp.getState().page).toBe("inbox");
  expect([button("inbox"), button("automations")].map((one) => one.getAttribute("aria-current"))).toEqual(["page", null]);
});

domTest("a tile's tooltip gives its full name, its ⌘ number and what it is at, to the mouse and to the keyboard", import.meta.path, async ({ render }) => {
  const { useApp } = await app(render, { sections: [checkout, { id: "later", name: "Later", folded: true }] });
  const { kbd } = await import("@/lib/keys");
  expect(tooltip()).toBeNull();
  await hover(tile("price"));
  expect(tooltip()).toBe(`Price filter ignores discounts${kbd("⌘4")}Waits for you`);
  await mouse("mouseout", tile("price"));
  expect(tooltip()).toBeNull();
  // One that comes under a still mouse, as the user types in the page, says nothing until the mouse moves.
  await mouse("mouseover", tile("webhooks"));
  expect(tooltip()).toBeNull();
  await mouse("mousemove", tile("webhooks"));
  expect(tooltip()).toContain("Retry failed Stripe webhooks");
  // Clicked, it does not come back before the mouse does.
  await tap(tile("webhooks"));
  await mouse("mousemove", tile("webhooks"));
  expect(tooltip()).toBeNull();
  await mouse("mouseout", tile("webhooks"));
  await hover(tile("webhooks"));
  expect(tooltip()).toContain("Retry failed Stripe webhooks");
  await mouse("mouseout", tile("webhooks"));
  await focus(tile("design"));
  expect(tooltip()).toBe(`Design system v2${kbd("⌘1")}`);
  // Esc puts it away, and goes no further.
  let heard = 0;
  window.addEventListener("keydown", () => heard++);
  await press("Escape");
  expect([tooltip(), heard]).toEqual([null, 0]);
  // In a folded section, ⌘1–9 pass it over: it has no number.
  await act(async () => useApp.setState((s) => ({ workspaces: { ...s.workspaces, price: { ...s.workspaces.price, section_id: "later" } } })));
  await focus(tile("price"));
  expect(tooltip()).toBe("Price filter ignores discountsWaits for you");
});

domTest("nothing moves while the mouse is on the tiles: what comes and goes waits until it leaves", import.meta.path, async ({ render }) => {
  // The one shown has nothing else to say: it has a tile until another is chosen.
  const { useApp, news } = await app(render, { page: null, selectedId: "quiet", workspaces: listed(ws("quiet"), ws("price", { activity: "needs_input", unread: true }), ws("onepage", { activity: "working" })) });
  let scrolled = 0;
  window.HTMLElement.prototype.scrollIntoView = () => void scrolled++;
  await mouse("mouseover", tile("price"));
  await tap(tile("price"));
  expect(useApp.getState().selectedId).toBe("price");
  // Before a second click, one above asks something, and another is put away on the phone.
  await news(ws("late", { activity: "needs_input", unread: true, position: 9 }));
  await news(ws("onepage", { state: "archived" }));
  expect(places()).toEqual(["quiet", "price", null]);
  expect(scrolled).toBe(0);
  // The counts tell meanwhile.
  expect(others()!.textContent).toBe("+1");
  expect(find(byId("rail-inbox"))!.textContent).toBe("2");
  await mouse("mouseout", tile("price"));
  expect(places()).toEqual(["late", "price"]);
  expect(others()!.textContent).toBe("+1");
  // The one chosen is brought into view, once.
  expect(scrolled).toBe(1);
  await mouse("mouseover", tile("price"));
  await news(ws("later", { unread: true, position: 8 }));
  expect(places()).toEqual(["late", "price"]);
  // The window left, nothing says that the mouse leaves the tiles.
  await act(async () => void window.dispatchEvent(new window.Event("blur")));
  expect(places()).toEqual(["late", "later", "price"]);
  await mouse("mousemove", tile("price"));
  await news(ws("later", { position: 8 }));
  expect(places()).toEqual(["late", "later", "price"]);
  expect(scrolled).toBe(1);
});

domTest("a key typed in the page lets go of the tiles the mouse was left on; one for the rail or its menu does not", import.meta.path, async ({ render }) => {
  const { news } = await app(render, { page: null, selectedId: "price", workspaces: listed(ws("price", { activity: "needs_input", unread: true }), ws("onepage", { activity: "working" })) });
  await mouse("mouseover", tile("price"));
  await news(ws("late", { activity: "working", position: 9 }));
  await focus(tile("onepage"));
  await press("ArrowUp");
  expect(focused()).toBe("tile price");
  expect(places()).toEqual(["price", "onepage"]);
  // A menu opened with the mouse leaves the keyboard where it was: its keys are its own all the same.
  await focus(find(byId("composer")));
  await mouse("contextmenu", tile("price"));
  await press("ArrowDown");
  await press("Escape");
  expect(items()).toHaveLength(0);
  expect(places()).toEqual(["price", "onepage"]);
  // Held alone, ⌘ or ⇧ comes before a click.
  await focus(find(byId("composer")));
  for (const key of ["Meta", "Shift"]) await press(key);
  expect(places()).toEqual(["price", "onepage"]);
  await press("a");
  expect(places()).toEqual(["late", "price", "onepage"]);
  await news(ws("later", { activity: "working", position: 8 }));
  expect(places()).toEqual(["late", "later", "price", "onepage"]);
});

domTest("let go, the tiles are held again by a click, though the mouse has not moved: a double click opens one workspace", import.meta.path, async ({ render }) => {
  // The one shown has a tile for that alone, above the others.
  const { useApp } = await app(render, { page: null, selectedId: "quiet", workspaces: listed(ws("quiet"), ws("price", { activity: "working" }), ws("onepage", { activity: "working" })) });
  for (const [how, letGo] of [["a key typed", () => press("a")], ["the window left", () => act(async () => void window.dispatchEvent(new window.Event("blur")))]] as const) {
    await act(async () => useApp.setState({ selectedId: "quiet" }));
    await hover(tile("price"));
    await focus(find(byId("composer")));
    await letGo();
    await strike(tile("price"));
    expect(useApp.getState().selectedId).toBe("price");
    expect([how, ...places()]).toEqual([how, "quiet", "price", "onepage"]);
    await mouse("mouseout", tile("price"));
  }
});

domTest("⌘1–9 follow the open sidebar, whatever the rail shows", import.meta.path, async ({ render }) => {
  const { useApp } = await app(render);
  // The ninth of the sidebar, which has no tile.
  expect(tiles()).not.toContain("emails");
  await press("9", { mod: true, code: "Digit9" });
  expect(useApp.getState().selectedId).toBe("emails");
});

domTest("the number a tile tells is the one that leads to it; what is folded in the sidebar has none", import.meta.path, async ({ render }) => {
  const unseen = (id: string, more: Partial<WorkspaceInfo> = {}) => ws(id, { unread: true, ...more });
  const { useApp } = await app(render, {
    sections: [{ id: "away", name: "Away", folded: true }, { id: "later", name: "Later", folded: false }],
    collapsedParents: ["parent"],
    workspaces: listed(
      unseen("pinned", { pinned: true }),
      unseen("away-1", { section_id: "away" }),
      unseen("parent", { section_id: "later" }),
      unseen("child", { parent_id: "parent" }),
      ...Array.from({ length: 9 }, (_, index) => unseen(`w${index + 1}`)),
    ),
  });
  const { kbd } = await import("@/lib/keys");
  const told: Record<string, string> = {};
  for (const slug of tiles() as string[]) {
    await hover(tile(slug));
    const keys = find('[role="tooltip"] kbd')?.textContent;
    if (keys) told[keys] = slug;
    await mouse("mouseout", tile(slug));
  }
  const led: Record<string, string | null> = {};
  for (let digit = 1; digit <= 9; digit++) {
    await press(String(digit), { mod: true, code: `Digit${digit}` });
    led[kbd(`⌘${digit}`)] = useApp.getState().selectedId;
  }
  expect(told).toEqual(led as Record<string, string>);
  expect(Object.values(led)).toEqual(["pinned", "parent", "w1", "w2", "w3", "w4", "w5", "w6", "w7"]);
});

domTest("+N opens the whole sidebar over the page, which stays where it is, and Esc gives the keyboard back", import.meta.path, async ({ render }) => {
  await app(render);
  const before = page();
  await focus(others());
  await tap(others());
  expect(others()!.getAttribute("aria-expanded")).toBe("true");
  // The sidebar's own component, beside the rail.
  expect(shows()).toBe("rail, sidebar over the page");
  expect(document.querySelectorAll(`${OVER} [data-workspace]`)).toHaveLength(9);
  expect(page() === before).toBe(true);
  expect(page().inert).toBe(true);
  expect(focused()).toBe("row design");
  await press("Escape");
  expect(shows()).toBe("rail");
  expect(page().inert).toBe(false);
  expect(focused()).toBe("rail-others");
});

domTest("under the sidebar opened over it, a workspace's own shortcuts do nothing; those of the app still act", import.meta.path, async ({ render }) => {
  const { SHORTCUT_IDS, SHORTCUTS, keysOf, pressed } = await import("@/lib/shortcuts");
  const { isMac } = await import("@/lib/keys");
  const chat = (id: string) => ({ id, workspace_id: "react", agent: "claude", kind: "chat", title: id, status: "working", closed: false, mcp_servers: [], open_requests: [], running_tasks: 0, created_at: "2026-12-27T08:00:00Z", last_activity_at: "2026-12-27T08:00:00Z", last_turn_error: null }) as unknown as ChatInfo;
  const { useApp, sent } = await app(render, { page: null, selectedId: "react", chats: { one: chat("one"), two: chat("two") } }, undefined, { realView: true });
  const named: Record<string, string> = { "↑": "ArrowUp", "↓": "ArrowDown", "↵": "Enter", PgDn: "PageDown", PgUp: "PageUp", "/": "?" };
  /** Its keys on this platform, as the browser sends them. */
  const keysFor = (id: (typeof SHORTCUT_IDS)[number]) => {
    const [, modifiers, key] = /^([⌃⌥⇧⌘]*)(.+)$/u.exec(keysOf(id)[0])!;
    const [control, option, shift, command] = ["⌃", "⌥", "⇧", "⌘"].map((one) => modifiers.includes(one));
    const event = keydown({
      key: named[key] ?? key,
      code: /^[A-Z]$/.test(key) ? `Key${key}` : /^\d$/.test(key) ? `Digit${key}` : key === "`" ? "Backquote" : key === "/" ? "Slash" : key,
      metaKey: isMac && command,
      ctrlKey: isMac ? control : command || control,
      altKey: option || (!isMac && control),
      shiftKey: shift,
    });
    expect([id, pressed(event, id)]).toEqual([id, true]);
    return event;
  };
  /** Whether a shortcut changes anything of the page, or asks the daemon anything. */
  const acts = async (id: (typeof SHORTCUT_IDS)[number]) => {
    const seen = () => {
      const { tab, split, splitFocus, filesRequest, terminalRequest, selectedChat, chats } = useApp.getState();
      return JSON.stringify([tab, split, splitFocus, filesRequest, terminalRequest, selectedChat, chats, sent, page().innerHTML]);
    };
    const before = seen();
    await send(keysFor(id));
    return seen() !== before;
  };
  const own = SHORTCUT_IDS.filter((id) => SHORTCUTS[id].where !== "Anywhere");
  expect(own.length).toBeGreaterThan(20);
  await tap(others());
  for (const id of own) expect([id, await acts(id)]).toEqual([id, false]);
  // The app's own: the search opens, and a number leads to its workspace, which closes the sidebar.
  await press("k", { mod: true });
  expect(useApp.getState().switcherOpen).toBe(true);
  await act(async () => useApp.setState({ switcherOpen: false }));
  await press("7", { mod: true, code: "Digit7" });
  expect([useApp.getState().selectedId, shows()]).toEqual(["react", "rail"]);
  // Once the page shows again, its own act.
  for (const id of ["chat.new", "view.board", "view.split", "files.goto", "files.search"] as const) expect([id, await acts(id)]).toEqual([id, true]);
});

domTest("a click outside closes the sidebar over the page, its button and its cross too; not a click inside", import.meta.path, async ({ render, click }) => {
  await app(render);
  // The page, and what of the rail is no button.
  for (const outside of ["sidebar-over-page", "sidebar-rail"]) {
    await tap(others());
    await mouse("mousedown", find(`${OVER} nav`));
    expect(shows()).toBe("rail, sidebar over the page");
    await mouse("mousedown", find(byId(outside)));
    expect(shows()).toBe("rail");
    expect(focused()).toBe("rail-others");
  }
  await tap(others());
  await mouse("mousedown", others());
  await tap(others());
  expect(shows()).toBe("rail");
  await tap(others());
  await click(byId("fold-sidebar"));
  expect(shows()).toBe("rail");
  // ⌘B unfolds for good what was only over the page.
  await tap(others());
  await press("b", { mod: true });
  expect(shows()).toBe("sidebar");
  expect(page().inert).toBe(false);
});

domTest("choosing a workspace there shows it and closes the sidebar; so does a page", import.meta.path, async ({ render, click }) => {
  const { useApp } = await app(render);
  const revealed: Element[] = [];
  window.HTMLElement.prototype.scrollIntoView = function (this: HTMLElement) {
    revealed.push(this);
  };
  await tap(others());
  await tap(row("react"));
  expect(shows()).toBe("rail");
  // Its tile may be among those that do not fit.
  expect(revealed.some((one) => one.contains(tile("react")))).toBe(true);
  expect(useApp.getState()).toMatchObject({ selectedId: "react", page: null, sidebarFolded: true });
  expect(tile("react")!.getAttribute("aria-current")).toBe("page");
  await tap(others());
  // Open on the workspace shown.
  expect(focused()).toBe("row react");
  await click(byId("automations-entry"));
  expect(shows()).toBe("rail");
  expect(useApp.getState().page).toBe("automations");
});

domTest("what opens from the sidebar over the page takes Esc first, then the rows picked there", import.meta.path, async ({ render }) => {
  await app(render);
  const { useTransfers } = await import("@/state/transfers");
  await tap(others());
  await mouse("contextmenu", row("build"));
  expect(items().length).toBeGreaterThan(3);
  await press("Escape");
  expect(items()).toHaveLength(0);
  expect(shows()).toBe("rail, sidebar over the page");
  await mouse("contextmenu", row("build"));
  await choose("Select");
  await mouse("contextmenu", row("react"));
  await choose("Select");
  expect(useTransfers.getState().picked).toEqual(["build", "react"]);
  await press("Escape");
  expect(useTransfers.getState().picked).toEqual([]);
  expect(shows()).toBe("rail, sidebar over the page");
  // A name being typed keeps its Esc.
  await mouse("contextmenu", row("build"));
  await choose("Rename");
  expect(focused()).toBe("rename-field");
  await press("Escape");
  expect(is(byId("rename-field"))).toBe(false);
  expect(shows()).toBe("rail, sidebar over the page");
  await press("Escape");
  expect(shows()).toBe("rail");
});

domTest("what comes behind the sidebar opened over the page is read once the page shows again", import.meta.path, async ({ render }) => {
  const { asked, news } = await app(render, { page: null, selectedId: "onepage" }, (method) => (method === "workspace.mark_unread" ? { ...shop().onepage, unread: true } : undefined));
  const done = { ...shop().onepage, activity: "idle", unread: true } as WorkspaceInfo;
  const read = { ...done, unread: false };
  // The page in front, its news is read at once.
  await news(done);
  expect(asked("workspace.seen")).toEqual([{ workspace: "onepage" }]);
  await news(read);
  for (const close of [() => press("Escape"), () => press("b", { mod: true })]) {
    const before = asked("workspace.seen").length;
    await tap(others());
    await news(done);
    expect(asked("workspace.seen")).toHaveLength(before);
    await close();
    expect(asked("workspace.seen")).toHaveLength(before + 1);
    await news(read);
    if (shows() === "sidebar") await press("b", { mod: true });
  }
  // Marked as unread from there, it stays so.
  const before = asked("workspace.seen").length;
  await tap(others());
  await mouse("contextmenu", row("onepage"));
  await choose("Mark as unread");
  await press("Escape");
  expect(shows()).toBe("rail");
  expect(asked("workspace.seen")).toHaveLength(before);
});

domTest("closed, the sidebar over the page has the page read; left for another workspace or page, it does not", import.meta.path, async ({ render }) => {
  const { useApp, asked, news } = await app(render, { page: null, selectedId: "onepage" });
  const done = { ...shop().onepage, activity: "idle", unread: true } as WorkspaceInfo;
  const reads = () => asked("workspace.seen").filter(({ workspace }) => workspace === "onepage").length;
  /** How often the page behind is read as the mouse clicks there, its agent done meanwhile. */
  const readBy = async (element: () => Element | null) => {
    await act(async () => useApp.setState({ page: null, selectedId: "onepage" }));
    await news({ ...done, unread: false });
    await tap(others());
    await news(done);
    const before = reads();
    await strike(element());
    return reads() - before;
  };
  for (const [what, element] of [["another tile", () => tile("design")], ["the Inbox", () => find(byId("rail-inbox"))], ["Automations", () => find(byId("rail-automations"))]] as const) {
    expect([what, await readBy(element), shows()]).toEqual([what, 0, "rail"]);
  }
  for (const [what, element] of [["the page", () => find(byId("sidebar-over-page"))], ["+N again", others], ["the cross", () => find(byId("fold-sidebar"))]] as const) {
    expect([what, await readBy(element), shows()]).toEqual([what, 1, "rail"]);
  }
  // The button clicked keeps the keyboard it took.
  await tap(others());
  await focus(find(byId("rail-automations")));
  await strike(find(byId("rail-automations")));
  expect([shows(), focused()]).toEqual(["rail", "rail-automations"]);
  // A dialog opens over it, as from the sidebar itself: closed, the sidebar is still there.
  expect([await readBy(() => find('[aria-label="Search everything"]')), useApp.getState().switcherOpen]).toEqual([0, true]);
  await act(async () => useApp.setState({ switcherOpen: false }));
  expect(shows()).toBe("rail, sidebar over the page");
});

domTest("behind the Office or the Linear Map, a workspace is not looked at: what comes there is read on the way back", import.meta.path, async ({ render }) => {
  const { useApp, asked, news } = await app(render, { page: null, selectedId: "onepage" });
  const { showLinearMap, showOffice } = await import("@/state/app");
  const done = { ...shop().onepage, activity: "idle", unread: true } as WorkspaceInfo;
  const reads = () => asked("workspace.seen").length;
  for (const [view, leave] of [["officeShown", () => showOffice(false)], ["linearMapShown", () => showLinearMap(false)]] as const) {
    const before = reads();
    await act(async () => useApp.setState({ [view]: true }));
    await news(done);
    expect([view, reads() - before]).toEqual([view, 0]);
    await act(async () => leave());
    expect([view, reads() - before]).toEqual([view, 1]);
    await news({ ...done, unread: false });
  }
});

domTest("a number key, or the history, leaves the Linear Map for its workspace, read once it shows", import.meta.path, async ({ render }) => {
  const { useApp, asked, news } = await app(render, { page: null, selectedId: "react" });
  // From there to the eighth of the sidebar, then back.
  for (const [key, code, to] of [["8", "Digit8", "reviews"], ["[", "BracketLeft", "react"]] as const) {
    await act(async () => useApp.setState({ linearMapShown: true }));
    const before = asked("workspace.seen").length;
    await news({ ...shop()[to], unread: true });
    expect([key, asked("workspace.seen").length - before]).toEqual([key, 0]);
    await press(key, { mod: true, code });
    expect([useApp.getState().linearMapShown, useApp.getState().selectedId, shows()]).toEqual([false, to, "rail"]);
    expect(asked("workspace.seen").slice(before)).toEqual([{ workspace: to }]);
  }
});

domTest("a workspace whose view crashed is not looked at: what comes there waits for the view, whatever is chosen meanwhile", import.meta.path, async ({ render, click }) => {
  // React tells the console of each crash.
  spyOn(console, "error").mockImplementation(() => {});
  let broken = true;
  const view = ({ workspace }: { workspace: WorkspaceInfo }) => {
    if (broken && workspace.id === "react") throw new Error("no such step");
    return <input data-testid="composer" />;
  };
  const { asked, news } = await app(render, { page: null, selectedId: "react" }, undefined, { view });
  await news({ ...shop().react, unread: true });
  await news({ ...shop().build, unread: true });
  expect(asked("workspace.seen")).toEqual([]);
  await tap(tile("build"));
  expect(asked("workspace.seen")).toEqual([{ workspace: "build" }]);
  // It crashes again as it opens.
  await tap(tile("react"));
  expect(page().textContent).toContain("This view crashed");
  expect(asked("workspace.seen")).toHaveLength(1);
  broken = false;
  await click("main button");
  expect(asked("workspace.seen").slice(1)).toEqual([{ workspace: "react" }]);
});

domTest("a conversation beside another view is read once there is room for it, not as its workspace opens", import.meta.path, async ({ render }) => {
  const size = { clientWidth: 500, clientHeight: 700 };
  for (const key of ["clientWidth", "clientHeight"] as const) Object.defineProperty(window.HTMLElement.prototype, key, { configurable: true, get: () => size[key] });
  const measures = new Set<() => void>();
  const workspaces = shop();
  workspaces.react.unread = true;
  const { asked } = await app(
    render,
    { workspaces, tab: { react: "terminal" }, split: { react: { ...DEFAULT_LAYOUT, side: "chat" } } },
    undefined,
    { realView: true, onResize: (measure) => measures.add(measure) },
  );
  await tap(tile("react"));
  expect([is('[data-view="terminal"]'), is('[data-view="chat"]')]).toEqual([true, false]);
  expect(asked("workspace.seen")).toEqual([]);
  size.clientWidth = 1200;
  await act(async () => {
    for (const measure of measures) measure();
    await new Promise((drawn) => requestAnimationFrame(() => requestAnimationFrame(drawn)));
  });
  expect(is('[data-view="chat"][data-pane="side"]')).toBe(true);
  expect(asked("workspace.seen")).toEqual([{ workspace: "react" }]);
});

domTest("a workspace selected and gone since is let go of behind the Linear Map, which stays", import.meta.path, async ({ render }) => {
  const { useApp } = await app(render, { page: null, selectedId: "gone", linearMapShown: true });
  expect(useApp.getState()).toMatchObject({ selectedId: null, linearMapShown: true });
});

domTest("an archive from there leaves the sidebar open; the next workspace shows behind it, and is read once it is in front", import.meta.path, async ({ render }) => {
  const workspaces = shop();
  workspaces.reviews.unread = true;
  const { useApp, asked } = await app(render, { page: null, selectedId: "react", workspaces }, (method) => (method === "workspace.archive" ? { ...shop().react, state: "archiving" } : undefined));
  await tap(others());
  await mouse("contextmenu", row("react"));
  await choose("Archive");
  expect(is('[data-workspace="react"]')).toBe(false);
  expect(shows()).toBe("rail, sidebar over the page");
  expect(useApp.getState().selectedId).toBe("reviews");
  expect(asked("workspace.seen")).toEqual([]);
  await press("Escape");
  expect(asked("workspace.seen")).toEqual([{ workspace: "reviews" }]);
});

domTest("a tile has its row's menu: it is renamed beside it, and several are picked in the list", import.meta.path, async ({ render, fill, until }) => {
  const { asked } = await app(render, {}, (method, params) => (method === "workspace.rename" ? { ...shop().price, title: params.title } : undefined));
  const menu = () => mouse("contextmenu", tile("price"));
  await menu();
  const onTile = items().map((one) => one.textContent);
  await press("Escape");
  await tap(others());
  await mouse("contextmenu", row("price"));
  expect(items().map((one) => one.textContent)).toEqual(onTile);
  await press("Escape");
  await press("Escape");

  await menu();
  await choose("Rename");
  await until(() => focused() === "rename-field");
  expect(shows()).toBe("rail");
  await fill(byId("rename-field"), "Discounts in the price filter");
  await press("Enter");
  await until(() => tile("price")!.textContent === "DP");
  expect(is(byId("rename-field"))).toBe(false);

  await menu();
  await choose("Move to section");
  await choose("New section…");
  await until(() => focused() === "new-section-field");
  await fill(byId("new-section-field"), "Prices");
  await press("Enter");
  expect(asked("section.create")).toEqual([{ name: "Prices", workspace: "price", repos: [] }]);

  await menu();
  await choose("Select");
  expect(shows()).toBe("rail, sidebar over the page");
  expect(row("price")!.getAttribute("aria-pressed")).toBe("true");
  // Put away with the list, where they show.
  await mouse("mousedown", find(byId("sidebar-over-page")));
  expect(shows()).toBe("rail");
  const { useTransfers } = await import("@/state/transfers");
  expect(useTransfers.getState().picked).toEqual([]);
});

domTest("nor does anything move while a tile's menu, or the name it asks for, is open", import.meta.path, async ({ render }) => {
  const { news } = await app(render, { workspaces: listed(ws("unseen", { unread: true }), ws("pinned", { pinned: true })) });
  await mouse("mouseover", tile("unseen"));
  await mouse("contextmenu", tile("unseen"));
  await mouse("mouseout", tile("unseen"), items()[0]);
  // Seen meanwhile, on the phone, and another comes above.
  await news(ws("unseen", { position: 2 }));
  await news(ws("late", { unread: true, position: 9 }));
  expect(places()).toEqual(["pinned", "unseen"]);
  await choose("Rename");
  expect(focused()).toBe("rename-field");
  expect(places()).toEqual(["pinned", "unseen"]);
  await press("Escape");
  expect(is(byId("rename-field"))).toBe(false);
  expect(places()).toEqual(["pinned", "late"]);
  // One put away with its menu open takes the menu along, and holds nothing any more.
  await mouse("contextmenu", tile("late"));
  expect(items().length).toBeGreaterThan(3);
  await news(ws("late", { state: "archived" }));
  expect(items()).toHaveLength(0);
  expect(places()).toEqual(["pinned"]);
});

domTest("a search or a dialog opened over the app closes a workspace's menu, which would take its keys", import.meta.path, async ({ render }) => {
  const { useApp, asked } = await app(render);
  for (const [key, state] of [["k", "switcherOpen"], ["n", "createOpen"], [",", "settingsOpen"]] as const) {
    await mouse("contextmenu", tile("price"));
    expect(items().length).toBeGreaterThan(3);
    await press(key, { mod: true });
    expect([key, useApp.getState()[state], items().length]).toEqual([key, true, 0]);
    // Typed in the search, not chosen in the menu.
    await press("p");
    expect(asked("workspace.pin")).toEqual([]);
    await act(async () => useApp.setState({ [state]: false }));
  }
  // From its row too.
  await tap(others());
  await mouse("contextmenu", row("price"));
  await press("k", { mod: true });
  expect(items()).toHaveLength(0);
});

domTest("a tile's menu knows the apps a workspace opens in, the sidebar never open since the launch", import.meta.path, async ({ render }) => {
  await app(render, {}, (method) => (method === "open.apps" ? { apps: [{ id: "zed", name: "Zed", kind: "editor" }] } : undefined));
  await mouse("contextmenu", tile("price"));
  await choose("Open in");
  expect(items().map((one) => one.textContent)).toContain("Zed");
});

domTest("the arrows go along the rail, and along the list over the page", import.meta.path, async ({ render }) => {
  await app(render, { page: "inbox" });
  const selected = () => find('[data-inbox-item] [aria-current="true"]')?.textContent;
  const item = selected();
  await focus(tile("webhooks"));
  await press("ArrowDown");
  expect(focused()).toBe("tile price");
  await press("ArrowUp");
  await press("ArrowUp");
  expect(focused()).toBe("tile relevance");
  await press("End");
  await press("ArrowDown");
  expect(focused()).toBe("Settings");
  await press("Home");
  expect(focused()).toBe("unfold-sidebar");
  // The Inbox beside it kept its own selection.
  expect(selected()).toBe(item);

  await tap(others());
  await press("End");
  expect(focused()).toBe("row emails");
  await press("ArrowUp");
  expect(focused()).toBe("row reviews");
});

domTest("an update to install reaches who lives with the rail, and a restart planned from there happens", import.meta.path, async ({ render, click, until }) => {
  let phase: UpdateStatus["phase"] = "idle";
  let working = 1;
  await app(render, {}, (method) => {
    if (method === "update.install") phase = "downloading";
    if (method === "power.get") return { working_chats: working, creating_workspaces: 0, running_tasks: 0, holding: "none" };
    return method.startsWith("update.") ? { current: "0.9.0", available: "0.10.0", phase, error: null, releases_url: null } : undefined;
  });
  let relaunched = 0;
  const native = await import("@/lib/native");
  void mock.module("@/lib/native", () => ({ ...native, isTauri: true, relaunchApp: async () => void relaunched++ }));
  const icon = () => find(byId("rail-update-card"))?.getAttribute("aria-label");
  await until(() => icon() === "Chauffeur 0.10.0 is available");
  await click(byId("rail-update-card"));
  expect(find(`${OVER} ${byId("update-card")}`)!.textContent).toContain("Chauffeur 0.10.0 is available");
  // On what the card offers, not on the cross that hides it.
  expect(focused()).toBe("update-when-idle");
  await click(byId("update-when-idle"));
  await press("Escape");
  expect(shows()).toBe("rail");
  expect(focused()).toBe("rail-update-card");
  phase = "installed";
  await until(() => icon() === "Chauffeur 0.10.0 is installed");
  expect(relaunched).toBe(0);
  working = 0;
  await act(async () => void (await Bun.sleep(3_100)));
  expect(relaunched).toBe(1);
});

domTest("the menu's Check for Updates… shows the card again, a version the user hid included, the folded sidebar opened on it", import.meta.path, async ({ render, click }) => {
  localStorage.setItem("chauffeur.update.dismissed", "0.10.0");
  const { useApp } = await app(render, { page: null, selectedId: "react" }, (method) => (method.startsWith("update.") ? { current: "0.9.0", available: "0.10.0", phase: "idle", error: null, releases_url: null } : undefined));
  const { checkForUpdates } = await import("@/lib/checkForUpdates");
  const icon = byId("rail-update-card");
  const card = `${OVER} ${byId("update-card")}`;
  expect(is(icon)).toBe(false);
  await focus(find(byId("composer")));
  await act(async () => checkForUpdates());
  expect(is(card)).toBe(true);
  await press("Escape");
  expect(focused()).toBe("composer");
  // From the Linear Map too, which has no sidebar.
  await act(async () => useApp.setState({ linearMapShown: true }));
  await act(async () => checkForUpdates());
  expect(is(card)).toBe(true);
  expect(useApp.getState()).toMatchObject({ linearMapShown: false, sidebarFolded: true });
  await press("Escape");
  // Hidden again from the card, it leaves the rail: the keyboard goes to what is left there.
  await click(icon);
  await click(byId("update-card-close"));
  expect(is(icon)).toBe(false);
  await press("Escape");
  expect(shows()).toBe("rail");
  expect(focused()).toBe("unfold-sidebar");
  // In the open sidebar, it shows in its place.
  await press("b", { mod: true });
  expect(is(byId("update-card"))).toBe(false);
  await act(async () => checkForUpdates());
  expect(is(byId("update-card"))).toBe(true);
  expect(shows()).toBe("sidebar");
});

domTest("an account to log in to again, and whatever a card of the sidebar tells, is on the rail until dealt with", import.meta.path, async ({ render, click }) => {
  const usage = [{ agent: "claude", account: "signed_out", windows: [] }, { agent: "codex", account: "signed_in", windows: [] }];
  const { useApp, asked } = await app(render, { slackSignedOut: true }, (method) => (method === "usage.get" ? { agents: usage } : undefined));
  expect(asked("usage.get")).toHaveLength(1);
  expect(names()).toContain("Claude Code is signed out, its chats cannot run until you sign in again");
  expect(is(byId("rail-signed-out-codex"))).toBe(false);
  await click(byId("rail-signed-out-claude"));
  // Opened on its Sign in button.
  await tap(document.activeElement);
  expect(asked("agent.login")).toEqual([{ agent: "claude" }]);

  // A card closed in the sidebar goes from the rail with it, and stays closed.
  expect(names()).toContain("Slack est déconnecté");
  await click(byId("slack-signed-out-close"));
  expect(names()).not.toContain("Slack est déconnecté");
  await press("b", { mod: true });
  expect(is(byId("slack-signed-out"))).toBe(false);
  expect(useApp.getState().slackSignedOut).toBe(true);
});

domTest("two cloud machines left on are told apart on the rail", import.meta.path, async ({ render }) => {
  const machine = (name: string) => ({ name, hourly_usd: 0.17, stop_error: "gcloud is signed out" }) as unknown as WorkerInfo;
  await app(render, { workersStillOn: [machine("cloud-one"), machine("cloud-two")] });
  const machines = names().filter((name) => name!.includes("cloud"));
  expect(machines).toEqual(["The cloud machine cloud-one is still on", "The cloud machine cloud-two is still on"]);
});

domTest("three tiles at least always fit: the notices scroll in what is left, on the rail as in the sidebar they open", import.meta.path, async ({ render, click }) => {
  const { useApp } = await app(render, { slackSignedOut: true });
  const height = () => find(byId("rail-tiles"))!.style.minHeight;
  // Three whole tiles, and half of the next, which fades out.
  expect(height()).toBe("132.5px");
  expect(find(byId("rail-notices"))!.contains(find(byId("rail-slack-signed-out")))).toBe(true);
  const revealed: Array<string | null> = [];
  window.HTMLElement.prototype.scrollIntoView = function (this: HTMLElement) {
    revealed.push(this.getAttribute("data-card"));
  };
  await click(byId("rail-slack-signed-out"));
  expect(find(`${OVER} ${byId("sidebar-notices")}`)!.contains(find(byId("slack-signed-out")))).toBe(true);
  // The whole card, not only its button that takes the keyboard.
  expect(revealed).toContain("slack-signed-out");
  // No more room than there are tiles.
  await act(async () => useApp.setState({ workspaces: listed(ws("one", { pinned: true })) }));
  expect(height()).toBe("40px");
});

for (const [view, name] of [["officeShown", "the Office"], ["linearMapShown", "the Linear Map"]] as const) {
  domTest(`a restart planned for when no agent works happens from ${name} too, which has no sidebar`, import.meta.path, async ({ render, click, until }) => {
    let phase: UpdateStatus["phase"] = "idle";
    const { useApp } = await app(render, {}, (method) => {
      if (method === "update.install") phase = "downloading";
      if (method === "power.get") return { working_chats: 0, creating_workspaces: 0, running_tasks: 0, holding: "none" };
      return method.startsWith("update.") ? { current: "0.9.0", available: "0.10.0", phase, error: null, releases_url: null } : undefined;
    });
    let relaunched = 0;
    const native = await import("@/lib/native");
    void mock.module("@/lib/native", () => ({ ...native, isTauri: true, relaunchApp: async () => void relaunched++ }));
    await until(() => is(byId("rail-update-card")));
    await click(byId("rail-update-card"));
    await click(byId("update-when-idle"));
    await act(async () => useApp.setState({ [view]: true, sidebarOver: null }));
    expect(shows()).toBe("");
    phase = "installed";
    await until(() => relaunched === 1);
  });
}

domTest("a daemon that is away is said above the page, beside the rail as beside the sidebar", import.meta.path, async ({ render }) => {
  await app(render, { connection: { status: "closed" } as never });
  expect(shows()).toBe("rail");
  expect(find(byId("connection-banner"))!.textContent).toContain("Chauffeur is unavailable");
});

domTest("beside 80 workspaces, a chat that streams draws no tile again, and one workspace's news draws its own", import.meta.path, async ({ render }) => {
  // A tile reads its workspace's name each time it is drawn, and nothing else on the rail does.
  const drawn: string[] = [];
  const watched = (one: WorkspaceInfo) =>
    Object.defineProperty({ ...one }, "title", {
      enumerable: true,
      get: () => {
        drawn.push(one.id);
        return `Workspace ${one.id}`;
      },
    });
  const all = Array.from({ length: 80 }, (_, index) => ws(`w${index}`, index < 30 ? { unread: true } : {}));
  const workspaces = Object.fromEntries(Object.entries(listed(...all)).map(([id, one]) => [id, watched(one)]));
  const { useApp, sent } = await app(render, { workspaces });
  expect(tiles()).toHaveLength(30);
  expect(others()!.textContent).toBe("+50");
  const asked = sent.length;

  drawn.length = 0;
  const chat = (at: number) => ({ id: "c", workspace_id: "w1", status: "working", closed: false, mcp_servers: [], last_activity_at: `2026-12-27T10:00:${10 + at}Z` }) as unknown as ChatInfo;
  for (let at = 0; at < 20; at++) await act(async () => useApp.setState((s) => ({ chats: { ...s.chats, c: chat(at) } })));
  expect(drawn).toEqual([]);
  await act(async () => useApp.setState((s) => ({ workspaces: { ...s.workspaces, w1: watched({ ...s.workspaces.w1, activity: "working" }) } })));
  expect(new Set(drawn)).toEqual(new Set(["w1"]));
  expect(tile("w1")!.querySelector("[data-mark]")!.getAttribute("data-mark")).toBe("works");
  // Nor does it ask the daemon anything.
  expect(sent.slice(asked)).toEqual([]);
});
