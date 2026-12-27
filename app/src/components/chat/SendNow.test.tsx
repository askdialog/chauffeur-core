import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { UserItem } from "@/lib/chat";
import { ChatRowView, type SendNow, SendNowContext, sendNowTitle, WithdrawContext } from "./ChatItems";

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

const render = (item: UserItem, sendNow: SendNow | null) =>
  renderToStaticMarkup(
    <SendNowContext.Provider value={sendNow}>
      <ChatRowView row={item} last working readOnly={false} respond={async () => {}} />
    </SendNowContext.Provider>,
  );
const sendNow: SendNow = { run: async () => true, title: sendNowTitle("claude") };

test("a message steering the turn offers to send it now where the chat can be interrupted", () => {
  expect(render(message(true), sendNow)).toContain('data-testid="send-now"');
  expect(render(message(true), null)).not.toContain('data-testid="send-now"');
  expect(render(message(false), sendNow)).not.toContain('data-testid="send-now"');
});

test("Send now says what becomes of the agent's work: Claude's goes on, the others' is interrupted", () => {
  expect(render(message(true), sendNow)).toContain("goes on in the background");
  for (const agent of ["codex", "vibe"] as const) expect(sendNowTitle(agent)).toBe("Interrupt the agent so that it reads this now (as Esc does)");
});

test("a message steering the turn can be taken back where the chat can be written in", () => {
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
