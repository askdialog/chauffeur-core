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
  } finally {
    call.mockRestore();
  }
});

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
    await render(<SubagentPanel chat={{ id: "c" } as ChatInfo} view={{ ...seen, working: true }} stack={[{ toolUseId: "agent", agentId: null }]} readOnly onPush={() => {}} onBack={() => {}} onClose={() => {}} />);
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
