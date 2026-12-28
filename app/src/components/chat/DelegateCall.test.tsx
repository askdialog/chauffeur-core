import { expect } from "bun:test";
import type { ChatEvent, ChatInfo, ChatStatus } from "@chauffeur/protocol";
import { buildChatView, DELEGATE_TOOL, lateAnswers } from "@/lib/chat";
import { domTest } from "@/test/dom";

domTest("a task given in the background shows its delegated chat at work, then the answer that came as a message", import.meta.path, async ({ render, click }) => {
  const { ChatIdContext, ChatRowView, LateAnswersContext } = await import("./ChatItems");
  const { ChatHostContext, NO_HOST } = await import("./chatHost");
  const events: ChatEvent[] = [
    { type: "tool_call", tool_use_id: "call-1", name: DELEGATE_TOOL, input: { prompt: "Review the diff", review: true, background: true }, parent_tool_use_id: null },
    { type: "tool_result", tool_use_id: "call-1", output: "The delegated chat sub works on: its answer will come to you as a new message.", is_error: false },
  ];
  const answered: ChatEvent = { type: "user_message", text: "Codex answered:\n\nTwo bugs.", queued: false, delegated_answer: { chat: "sub", agent: "codex" } };
  const show = (told: ChatEvent[], status: ChatStatus) => {
    const { items } = buildChatView(told.map((event, i) => ({ seq: i + 1, ts: "2026-12-27T10:00:00Z", event: { scope: "chat", workspace_id: "w", chat_id: "main", event } })));
    const child = { id: "sub", workspace_id: "w", agent: "codex", title: null, status, parent_chat: "main", parent_tool_use: "call-1" } as unknown as ChatInfo;
    return render(
      <ChatHostContext.Provider value={{ ...NO_HOST, chats: { sub: child } }}>
        <ChatIdContext.Provider value="main">
          <LateAnswersContext.Provider value={lateAnswers(items)}>
            <ChatRowView row={items[0]} last={false} working readOnly={false} respond={async () => {}} />
          </LateAnswersContext.Provider>
        </ChatIdContext.Provider>
      </ChatHostContext.Provider>,
    );
  };
  const card = () => document.querySelector('[data-testid="delegate-call"]')?.textContent;
  const unfold = () => document.querySelector('[data-testid="delegate-answer"]');

  await show(events, "working");
  expect(card()).toContain("working");
  // The call's result is for the agent: there is no answer to read yet.
  expect(unfold()).toBeNull();
  await show(events, "needs_input");
  expect(card()).toContain("waiting for you");

  await show([...events, answered], "idle");
  expect(card()).toContain("answered");
  await click('[data-testid="delegate-answer"]');
  expect(card()).toContain("Two bugs.");
});
