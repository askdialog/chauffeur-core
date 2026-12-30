import { expect, spyOn } from "bun:test";
import type { ChatEvent, ChatInfo, EventEnvelope } from "@chauffeur/protocol";
import { buildChatView, type ToolItem } from "@/lib/chat";
import { domTest } from "@/test/dom";

let seq = 0;
const said = (event: ChatEvent): EventEnvelope => ({ seq: ++seq, ts: "2026-10-18T10:00:00Z", event: { scope: "chat", workspace_id: "w", chat_id: "c", event } });
const ASKED = [
  said({ type: "turn_started" }),
  said({ type: "tool_call", tool_use_id: "later", name: "Agent", input: { description: "Hunt paths", prompt: "Look for them" }, parent_tool_use_id: null }),
];
const STARTED = said({ type: "task_started", task_id: "t", kind: "subagent", description: "Hunt paths", subagent_type: "general-purpose", tool_use_id: "later", background: true, parent_task_id: null });

domTest("a subagent the agent has only asked for is not said to run", import.meta.path, async ({ render }) => {
  const { ChatRowView, SubagentOpenContext, WaitingSubagentsContext } = await import("./ChatItems");
  const item = buildChatView(ASKED).items.find((one): one is ToolItem => one.kind === "tool")!;
  const row = (waiting: string[], working = true) => (
    <SubagentOpenContext.Provider value={() => {}}>
      <WaitingSubagentsContext.Provider value={new Set(waiting)}>
        <ChatRowView row={item} last working={working} readOnly respond={async () => {}} />
      </WaitingSubagentsContext.Provider>
    </SubagentOpenContext.Provider>
  );
  const waits = () => document.querySelector('[data-testid="subagent-waits"]')?.textContent ?? null;
  const spins = () => !!document.querySelector(".text-working");
  await render(row(["later"]));
  expect([waits(), spins()]).toEqual(["Not started yet", false]);
  await render(row([]));
  expect([waits(), spins()]).toEqual([null, true]);
  await render(row(["later"], false));
  expect([waits(), spins()]).toEqual([null, false]);
});

domTest("its panel says so too, then follows it once it starts", import.meta.path, async ({ render, until }) => {
  Object.assign(globalThis, { ResizeObserver: class { observe() {} disconnect() {} } });
  const { client } = await import("@/state/app");
  const { SubagentPanel } = await import("./SubagentPanel");
  const call = spyOn(client, "call").mockImplementation((async () => ({ found: false, events: [] })) as never);
  const stack = [{ toolUseId: "later", agentId: null }];
  const panel = (events: EventEnvelope[]) => (
    <SubagentPanel chat={{ id: "c" } as ChatInfo} view={buildChatView(events)} stack={stack} readOnly onPush={() => {}} onBack={() => {}} onClose={() => {}} />
  );
  const text = () => document.querySelector('[data-testid="subagent-panel"]')!.textContent!;
  const status = () => document.querySelector<HTMLElement>('[data-testid="subagent-status"]')!.dataset.status;
  try {
    await render(panel(ASKED));
    await until(() => call.mock.calls.length > 0);
    expect(status()).toBe("not started");
    expect(text()).toContain("Look for them");
    expect(text()).toContain("Claude starts its subagents once it has written its whole message.");
    expect(text()).not.toContain("Working…");
    expect(text()).not.toContain("not available");
    await render(panel([...ASKED, STARTED]));
    expect(status()).toBe("running");
    await until(() => text().includes("Working…"));
    expect(text()).not.toContain("once it has written");
  } finally {
    call.mockRestore();
  }
});

domTest("a subagent known by its transcript alone is followed as one that runs", import.meta.path, async ({ render, until }) => {
  Object.assign(globalThis, { ResizeObserver: class { observe() {} disconnect() {} } });
  const { client } = await import("@/state/app");
  const { SubagentPanel } = await import("./SubagentPanel");
  const events: ChatEvent[] = [{ type: "assistant_text", message_id: "m", text: "I look for them.", parent_tool_use_id: null }];
  const call = spyOn(client, "call").mockImplementation((async () => ({ found: true, events })) as never);
  try {
    const stack = [{ toolUseId: "later", agentId: null }];
    const panel = (seen: EventEnvelope[]) => <SubagentPanel chat={{ id: "c" } as ChatInfo} view={buildChatView(seen)} stack={stack} readOnly onPush={() => {}} onBack={() => {}} onClose={() => {}} />;
    await render(panel(ASKED));
    const text = () => document.querySelector('[data-testid="subagent-panel"]')!.textContent!;
    await until(() => text().includes("I look for them."));
    expect(document.querySelector<HTMLElement>('[data-testid="subagent-status"]')!.dataset.status).toBe("running");
    expect(text()).toContain("Working…");
    expect(text()).not.toContain("once it has written");
    // Read again once it ends, for what nothing told live.
    events.push({ type: "assistant_text", message_id: "n", text: "None left.", parent_tool_use_id: null });
    await render(panel([...ASKED, said({ type: "tool_result", tool_use_id: "later", output: "Done.", is_error: false })]));
    await until(() => text().includes("None left."));
  } finally {
    call.mockRestore();
  }
});
