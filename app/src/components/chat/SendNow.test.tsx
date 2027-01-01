import { expect } from "bun:test";
import { domTest } from "@/test/dom";
import { renderToStaticMarkup } from "react-dom/server";
import type { UserItem } from "@/lib/chat";
import type { SendNow } from "./ChatItems";

const message = (queued: boolean): UserItem => ({
  kind: "user",
  key: "u1",
  ts: "2026-11-03T16:52:59Z",
  depth: 0,
  text: "dis moi où on en est",
  queued,
  attachments: [],
  messageId: "m1",
});

async function steeringMessage() {
  const { ChatRowView, SendNowContext, sendNowTitle } = await import("./ChatItems");
  const render = (item: UserItem, sendNow: SendNow | null) =>
    renderToStaticMarkup(
      <SendNowContext.Provider value={sendNow}>
        <ChatRowView row={item} last working readOnly={false} respond={async () => {}} />
      </SendNowContext.Provider>,
    );
  const sendNow: SendNow = { run: async () => true, title: sendNowTitle("claude") };
  return { render, sendNow, sendNowTitle };
}

domTest("a message steering the turn offers to send it now where the chat can be interrupted", import.meta.path, async () => {
  const { render, sendNow } = await steeringMessage();
  expect(render(message(true), sendNow)).toContain('data-testid="send-now"');
  expect(render(message(true), null)).not.toContain('data-testid="send-now"');
  expect(render(message(false), sendNow)).not.toContain('data-testid="send-now"');
});

domTest("Send now says what becomes of the agent's work: Claude's goes on, the others' is interrupted", import.meta.path, async () => {
  const { render, sendNow, sendNowTitle } = await steeringMessage();
  expect(render(message(true), sendNow)).toContain("goes on in the background");
  for (const agent of ["codex", "vibe"] as const) expect(sendNowTitle(agent)).toBe("Interrupt the agent so that it reads this now (as Esc does)");
});

domTest("a message steering the turn can be taken back where the chat can be written in", import.meta.path, async () => {
  const { ChatRowView, WithdrawContext } = await import("./ChatItems");
  const withdrawable = (item: UserItem, withdraw: ((item: UserItem) => void) | null) =>
    renderToStaticMarkup(
      <WithdrawContext.Provider value={withdraw}>
        <ChatRowView row={item} last working readOnly={false} respond={async () => {}} />
      </WithdrawContext.Provider>,
    );
  expect(withdrawable(message(true), () => {})).toContain('data-testid="withdraw"');
  expect(withdrawable(message(true), null)).not.toContain('data-testid="withdraw"');
  expect(withdrawable(message(false), () => {})).not.toContain('data-testid="withdraw"');
  expect(withdrawable({ ...message(true), messageId: null }, () => {})).not.toContain('data-testid="withdraw"');
});
