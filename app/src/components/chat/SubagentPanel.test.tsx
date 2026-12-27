import { expect, spyOn } from "bun:test";
import type { ChatEvent, ChatInfo } from "@chauffeur/protocol";
import { act } from "react";
import { buildChatView, emptyChatView } from "@/lib/chat";
import { domTest } from "@/test/dom";

domTest("a subagent opens on the end of its conversation and follows it, until the reader scrolls up", import.meta.path, async ({ render, until }) => {
  // The page has no layout here: what it holds is given a height, and its growth is announced.
  let height = 300;
  let grown = () => {};
  Object.defineProperty(HTMLElement.prototype, "scrollHeight", { configurable: true, get: () => height });
  Object.defineProperty(HTMLElement.prototype, "clientHeight", { configurable: true, get: () => 100 });
  Object.assign(globalThis, { ResizeObserver: class { constructor(callback: () => void) { grown = callback; } observe() {} disconnect() {} } });
  const { client } = await import("@/state/app");
  const { SubagentPanel } = await import("./SubagentPanel");
  const events: ChatEvent[] = [{ type: "assistant_text", message_id: "m", text: "I read the tests first.", parent_tool_use_id: null }];
  const call = spyOn(client, "call").mockImplementation((async () => ({ found: true, events })) as never);
  const panel = (id: string) => (
    <SubagentPanel chat={{ id: "c" } as ChatInfo} view={emptyChatView} stack={[{ toolUseId: id, agentId: null }]} readOnly onPush={() => {}} onBack={() => {}} onClose={() => {}} />
  );
  const view = () => document.querySelector<HTMLElement>('[data-testid="subagent-scroll"]')!;
  const grow = (to: number) => act(async () => { height = to; grown(); });
  const scrollTo = (top: number) => act(async () => { view().scrollTop = top; view().dispatchEvent(new Event("scroll")); });
  try {
    await render(panel("first"));
    await until(() => !!view().textContent?.includes("I read the tests first."));
    await grow(900);
    expect(view().scrollTop).toBe(900);
    // The browser stops at the last screen; what comes next is followed from there.
    await scrollTo(800);
    await grow(1000);
    expect(view().scrollTop).toBe(1000);
    // Reading further up: what arrives below does not move the page.
    await scrollTo(900);
    await scrollTo(400);
    await grow(1200);
    expect(view().scrollTop).toBe(400);
    // Back at the end, it follows again.
    await scrollTo(1100);
    await grow(1300);
    expect(view().scrollTop).toBe(1300);
    // Another subagent opens on its end too, wherever this one was left.
    await scrollTo(200);
    await render(panel("second"));
    expect(view().scrollTop).toBe(1300);
    // So does the one shown when it is clicked again.
    await scrollTo(200);
    await render(panel("second"));
    expect(view().scrollTop).toBe(1300);
  } finally {
    call.mockRestore();
  }
});

/** One stack from a render to the next, as the app keeps it: another one opens the subagent anew, on its end. */
const OPENED = [{ toolUseId: "agent", agentId: null }];

domTest("a running subagent stays on its end as its transcript takes the place of what was seen live, and follows from there", import.meta.path, async ({ render, until }) => {
  let height = 900;
  let row: Element | null = null;
  const view = () => document.querySelector<HTMLElement>('[data-testid="subagent-scroll"]')!;
  // The first layout after the rows were replaced is WebKit's halfway one, the old gone and the new not there yet:
  // nothing is left to scroll.
  Object.defineProperty(HTMLElement.prototype, "scrollHeight", { configurable: true, get: () => {
    if (row && !row.isConnected) view().scrollTop = 0;
    row = document.querySelector('[data-testid="subagent-conversation"] > *');
    return height;
  } });
  Object.defineProperty(HTMLElement.prototype, "clientHeight", { configurable: true, get: () => 100 });
  let grown = () => {};
  Object.assign(globalThis, { ResizeObserver: class { constructor(callback: () => void) { grown = callback; } observe() {} disconnect() {} } });
  const { client } = await import("@/state/app");
  const { SubagentPanel } = await import("./SubagentPanel");
  const said = (n: number, parent_tool_use_id: string | null): ChatEvent => ({ type: "assistant_text", message_id: `m${n}`, text: `Part ${n} read.`, parent_tool_use_id });
  const transcript = Promise.withResolvers<unknown>();
  const call = spyOn(client, "call").mockImplementation((async () => transcript.promise) as never);
  const events: ChatEvent[] = [
    { type: "tool_call", tool_use_id: "agent", name: "Agent", input: { description: "Read it all", prompt: "Read." }, parent_tool_use_id: null },
    said(3, "agent"),
  ];
  const seen = buildChatView(events.map((event, i) => ({ seq: i + 1, ts: "2026-12-27T10:00:00Z", event: { scope: "chat", workspace_id: "w", chat_id: "c", event } })));
  try {
    await render(<SubagentPanel chat={{ id: "c" } as ChatInfo} view={{ ...seen, working: true }} stack={OPENED} readOnly onPush={() => {}} onBack={() => {}} onClose={() => {}} />);
    await until(() => !!view().textContent?.includes("Part 3 read."));
    expect(view().scrollTop).toBe(900);
    height = 3000;
    await act(async () => transcript.resolve({ found: true, events: [said(1, null), said(2, null), said(3, null)] }));
    await until(() => !!view().textContent?.includes("Part 1 read."));
    void view().scrollHeight;
    // The browser tells of the scroll it made, then of the new size.
    await act(async () => { view().dispatchEvent(new Event("scroll")); grown(); });
    expect(view().scrollTop).toBe(3000);
    await act(async () => { height = 3100; grown(); });
    expect(view().scrollTop).toBe(3100);
  } finally {
    call.mockRestore();
  }
});

domTest("a reader who begins to go up in a subagent is not taken back to its end by what arrives before the view moves", import.meta.path, async ({ render }) => {
  let height = 900;
  let messages = 1;
  const view = () => document.querySelector<HTMLElement>('[data-testid="subagent-scroll"]')!;
  Object.defineProperty(HTMLElement.prototype, "scrollHeight", { configurable: true, get: () => height });
  Object.defineProperty(HTMLElement.prototype, "clientHeight", { configurable: true, get: () => 100 });
  Object.defineProperty(HTMLElement.prototype, "getBoundingClientRect", { configurable: true, value: () => ({ right: 400 }) });
  Object.assign(globalThis, { Element: window.Element, ResizeObserver: class { observe() {} disconnect() {} } });
  const { client } = await import("@/state/app");
  const { USER_SCROLL_SETTLE_MS } = await import("./scrollSignals");
  const { SubagentPanel } = await import("./SubagentPanel");
  const call = spyOn(client, "call").mockImplementation((() => new Promise(() => {})) as never);
  // The time a gesture takes to settle passes by hand.
  let time = 0;
  const settling = new Map<unknown, { at: number; run: () => void }>();
  const { setTimeout: start, clearTimeout: stop } = globalThis;
  Object.assign(globalThis, {
    setTimeout: (run: () => void, ms?: number) => {
      if (ms !== USER_SCROLL_SETTLE_MS) return start(run, ms);
      const timer = {};
      settling.set(timer, { at: time + ms, run });
      return timer;
    },
    clearTimeout: (timer: never) => void (settling.delete(timer) || stop(timer)),
  });
  const pass = (ms: number) => act(async () => {
    time += ms;
    for (const [timer, { at, run }] of settling) if (at <= time && settling.delete(timer)) run();
  });
  const show = () => {
    const events: ChatEvent[] = [
      { type: "tool_call", tool_use_id: "agent", name: "Agent", input: { description: "Read it all", prompt: "Read." }, parent_tool_use_id: null },
      ...Array.from({ length: messages }, (_, n): ChatEvent => ({ type: "assistant_text", message_id: `m${n}`, text: `Part ${n} read.`, parent_tool_use_id: "agent" })),
    ];
    const seen = buildChatView(events.map((event, i) => ({ seq: i + 1, ts: "2026-12-27T10:00:00Z", event: { scope: "chat", workspace_id: "w", chat_id: "c", event } })));
    return render(<SubagentPanel chat={{ id: "c" } as ChatInfo} view={{ ...seen, working: true }} stack={OPENED} readOnly onPush={() => {}} onBack={() => {}} onClose={() => {}} />);
  };
  /** A message arrives: whether the view goes with it. */
  const follows = async () => {
    [height, messages] = [height + 90, messages + 1];
    await show();
    return view().scrollTop === height;
  };
  const input = (type: string, fields: object) => act(async () => void view().dispatchEvent(Object.assign(new Event(type, { bubbles: true }), fields)));
  try {
    await show();
    for (const [type, fields] of [["wheel", { deltaX: 0, deltaY: -1 }], ["touchstart", { touches: [{}] }], ["keydown", { key: "PageUp" }], ["pointerdown", { clientX: 395 }]] as const) {
      expect([type, await follows()]).toEqual([type, true]);
      await input(type, fields);
      expect([type, await follows()]).toEqual([type, false]);
      // Their gesture over, they come back to the end.
      await pass(200);
      view().scrollTop = height - 100;
      await input("scroll", {});
    }
    // WebKit animates a notch of the wheel over several frames, the first of them still at the end.
    await input("wheel", { deltaX: 0, deltaY: -1 });
    await pass(100);
    await input("scroll", {});
    await pass(100);
    expect(await follows()).toBe(false);
    view().scrollTop = height - 100;
    await pass(200);
    // One that moved nothing leaves them at the end once it is over; neither does going down, nor a click, let go of it.
    await input("wheel", { deltaX: 0, deltaY: -1 });
    await pass(200);
    expect(await follows()).toBe(true);
    for (const [type, fields] of [["wheel", { deltaX: 0, deltaY: 1 }], ["keydown", { key: "PageDown" }], ["pointerdown", { clientX: 100 }]] as const) {
      await input(type, fields);
      expect([type, await follows()]).toEqual([type, true]);
    }
  } finally {
    Object.assign(globalThis, { setTimeout: start, clearTimeout: stop });
    call.mockRestore();
  }
});
