import { expect, spyOn } from "bun:test";
import type { ChatEvent, ChatInfo } from "@chauffeur/protocol";
import { act } from "react";
import { emptyChatView } from "@/lib/chat";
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
