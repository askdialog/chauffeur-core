import { expect, spyOn } from "bun:test";
import type { SearchHit, SearchStatus } from "@chauffeur/protocol";
import { act } from "react";
import { domTest, pressTab } from "@/test/dom";

const file = import.meta.path;
const OFFER = "Find it even when the words differ";
const status = (changes: Partial<SearchStatus>): SearchStatus => ({
  semantic: "ready", model: "embeddinggemma", embedded: 10, total: 10, messages: 10, messages_read: 10, download_size: 0, kept: 0, setup: null, ...changes,
});
const missing = status({ semantic: "no_ollama", messages_read: 0, download_size: 803_200_266 });
const reading = (read: number) => status({ messages: 60_000, messages_read: read, setup: { step: "reading", completed: 0, total: 0, error: null } });
const hit = (seq: number): SearchHit => ({ workspace_id: "w", kind: "message", chat_id: "c", chat_title: "Checkout", seq, path: null, url: null, title: null, snippet: `high latency ${seq}`, at: "2026-12-01T00:00:00Z", matched: "meaning" });
const row = () => document.querySelector('[data-testid="search-semantic"]')?.textContent ?? "";
const button = (name: string) => [...document.querySelectorAll("button")].find((b) => b.textContent === name || b.title === name);

/** A key pressed in the search's field. */
async function key(name: string, more: KeyboardEventInit = {}) {
  const event = new window.KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true, ...more });
  await act(async () => { document.querySelector("input")!.dispatchEvent(event); });
  return event;
}

/** ⌘K over a daemon that says `now` and finds `hits`; `tick` is the next time the app asks where it is. No typing pause. */
async function open(render: (node: React.ReactNode) => Promise<void>) {
  const { client, useApp } = await import("@/state/app");
  const { QuickSwitcher } = await import("./QuickSwitcher");
  const daemon = { now: missing, hits: [] as SearchHit[], calls: [] as string[], tick: () => {} };
  spyOn(globalThis, "setInterval").mockImplementation(((run: () => void) => ((daemon.tick = run), 0)) as typeof setInterval);
  const later = globalThis.setTimeout;
  spyOn(globalThis, "setTimeout").mockImplementation(((run: () => void, ms = 0) => later(run, ms === 180 ? 0 : ms)) as typeof setTimeout);
  spyOn(client, "call").mockImplementation(async (method, params) => {
    daemon.calls.push(method === "search.turn_off" ? `${method} ${JSON.stringify(params)}` : method);
    if (method === "search.query") return { hits: daemon.hits, status: daemon.now };
    if (method === "search.turn_on") daemon.now = status({ ...missing, setup: { step: "downloading", completed: 361_440_120, total: 803_200_266, error: null } });
    if (method === "search.turn_off") daemon.now = status({ semantic: "disabled" });
    return daemon.now;
  });
  useApp.setState({ switcherOpen: true, workspaces: {} });
  await render(<QuickSwitcher />);
  return daemon;
}

domTest("⌘K offers search by meaning in one row; one click turns it on and the row follows it", file, async ({ render, until }) => {
  const daemon = await open(render);
  await until(() => row().includes(OFFER));
  expect(row()).toContain("803 MB to download. Stays on this computer.");
  expect(document.querySelector('[data-testid="search-hint"]')).toBeNull();
  button("Turn on")!.focus();
  await act(async () => button("Turn on")!.click());
  await until(() => row().includes("Downloading, 45%"));
  expect(daemon.calls.filter((call) => call === "search.turn_on")).toHaveLength(1);
  expect(document.querySelector('[role="progressbar"]')?.getAttribute("aria-valuenow")).toBe("45");
  // The button is gone: the field takes the keys again.
  expect(document.activeElement?.tagName).toBe("INPUT");
  daemon.now = reading(12_000);
  await act(async () => daemon.tick());
  await until(() => row().includes("Reading your history, 12,000 of 60,000 messages"));
  daemon.now = status({});
  await act(async () => daemon.tick());
  await until(() => !row());
  expect(document.querySelector('[data-testid="search-hint"]')?.textContent).toStartWith("Describe it in your own words");
});

domTest("a failure stays with what to do and tries again on a click", file, async ({ render, until }) => {
  const daemon = await open(render);
  await until(() => !!row());
  const error = "Not enough space: it needs 1.7 GB, and 0.9 GB is free. Make some room, then try again.";
  await act(async () => button("Turn on")!.click());
  daemon.now = status({ ...missing, setup: { step: "downloading", completed: 0, total: 0, error } });
  await act(async () => daemon.tick());
  await until(() => document.querySelector('[role="alert"]')?.textContent === error);
  await act(async () => button("Try again")!.click());
  await until(() => row().includes("Downloading"));
  expect(daemon.calls.filter((call) => call === "search.turn_on")).toHaveLength(2);
});

domTest("hidden, it is turned off and ⌘K no longer offers it", file, async ({ render, until }) => {
  const daemon = await open(render);
  await until(() => !!row());
  await act(async () => button("Do not offer it again")!.click());
  await until(() => !row());
  const { useToasts } = await import("@/state/toasts");
  expect(useToasts.getState().toasts[0]?.message).toMatch(/^Hidden\. Settings › This (Mac|computer) turns it on\.$/);
  expect(daemon.calls).toContain('search.turn_off {"free":false}');
  expect(document.querySelector('[data-testid="search-hint"]')?.textContent).toStartWith("Type words you remember");
});

domTest("a search that found nothing is asked again as more of the history is read, one that found something is not", file, async ({ render, fill, until }) => {
  const daemon = await open(render);
  const asked = () => daemon.calls.filter((call) => call === "search.query").length;
  daemon.now = reading(12_000);
  await fill("input", "slow page");
  await until(() => document.body.textContent!.includes("Nothing matches."));
  daemon.hits = [hit(1)];
  daemon.now = reading(13_000);
  await act(async () => daemon.tick());
  await until(() => document.querySelectorAll('[data-testid="search-hit"]').length === 1);
  const before = asked();
  daemon.now = reading(14_000);
  await act(async () => daemon.tick());
  let turns = 0;
  await until(() => row().includes("14,000") && turns++ > 3);
  expect(asked()).toBe(before);
  // Once at the end, for what the rest of the history holds.
  daemon.hits = [hit(1), hit(2)];
  daemon.now = status({});
  await act(async () => daemon.tick());
  await until(() => document.querySelectorAll('[data-testid="search-hit"]').length === 2);
  expect(asked()).toBe(before + 1);
});

domTest("Tab goes from the results, one stop, to the row, and Escape closes ⌘K from there", file, async ({ render, fill, until }) => {
  const daemon = await open(render);
  const { useApp } = await import("@/state/app");
  daemon.hits = [1, 2, 3].map(hit);
  await fill("input", "latency");
  await until(() => document.querySelectorAll('[data-testid="search-hit"]').length === 3);
  document.querySelector<HTMLElement>('[data-testid="search-filters"] button:last-child')!.focus();
  await pressTab();
  expect(document.activeElement?.getAttribute("data-testid")).toBe("search-hit");
  await pressTab();
  expect(document.activeElement?.textContent).toBe("Turn on");
  await act(async () => { document.activeElement!.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
  expect(useApp.getState().switcherOpen).toBe(false);
});

domTest("Enter opens the result and stops there: the message's box, which takes the focus, gets no line from it", file, async ({ render, fill, until }) => {
  const daemon = await open(render);
  daemon.hits = [hit(1)];
  await fill("input", "latency");
  await until(() => document.querySelectorAll('[data-testid="search-hit"]').length === 1);
  expect((await key("Enter")).defaultPrevented).toBe(true);
});

domTest("an input method's keys are its own, and Down with nothing found leaves Enter nothing to open", file, async ({ render, fill, until }) => {
  const daemon = await open(render);
  const { useApp } = await import("@/state/app");
  daemon.hits = [hit(1)];
  await fill("input", "kyo");
  await until(() => document.querySelectorAll('[data-testid="search-hit"]').length === 1);
  expect((await key("Enter", { isComposing: true })).defaultPrevented).toBe(false);
  await key("Escape", { isComposing: true });
  expect(useApp.getState().switcherOpen).toBe(true);
  daemon.hits = [];
  await fill("input", "nothing like it");
  await until(() => document.body.textContent!.includes("Nothing matches."));
  await key("ArrowDown");
  await key("Enter");
  expect(useApp.getState().switcherOpen).toBe(true);
});

domTest("a filter picked leaves the keyboard in the search, for its results", file, async ({ render, click, fill, until }) => {
  const daemon = await open(render);
  daemon.hits = [hit(1)];
  await fill("input", "latency");
  await until(() => document.querySelectorAll('[data-testid="search-hit"]').length === 1);
  // From a filter to another: the first one's menu closes.
  const other = document.querySelector('[data-testid="search-filters"] button:last-child')!;
  await click('[data-testid="search-filters"] button:last-child');
  expect(document.querySelectorAll("[role=listbox]")).toHaveLength(1);
  await act(async () => void document.querySelector('[data-testid="search-filters"] button')!.dispatchEvent(new window.MouseEvent("mousedown", { bubbles: true, cancelable: true })));
  expect([document.querySelectorAll("[role=listbox]").length, other.getAttribute("aria-expanded")]).toEqual([0, "false"]);
  await click('[data-testid="search-filters"] button');
  await click('[role=option][data-value="archived"]');
  expect([document.querySelector('[data-testid="search-filters"] button')?.textContent, document.activeElement]).toEqual(["Archived", document.querySelector("input")]);
});
