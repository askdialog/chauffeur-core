import { expect } from "bun:test";
import type { UserItem } from "@/lib/chat";
import { deferred, domTest } from "@/test/dom";

domTest("Send now is busy until the agent reads the message, and can be pressed again when it failed", import.meta.path, async ({ render, click }) => {
  const { ChatRowView, SendNowContext } = await import("./ChatItems");
  const first = deferred<boolean>();
  const answers = [first.promise, Promise.resolve(true)];
  let pressed = 0;
  const sendNow = { run: () => answers[pressed++]!, title: "The agent reads this now" };
  const show = (queued: boolean) => {
    const item: UserItem = { kind: "user", key: "u1", ts: "2026-11-03T16:52:59Z", depth: 0, text: "where are we?", queued, attachments: [], messageId: "m1" };
    return render(
      <SendNowContext.Provider value={sendNow}>
        <ChatRowView row={item} last working readOnly={false} respond={async () => {}} />
      </SendNowContext.Provider>,
    );
  };
  const button = () => document.querySelector<HTMLButtonElement>('[data-testid="send-now"]');

  await show(true);
  await click('[data-testid="send-now"]');
  expect(button()?.disabled).toBe(true);
  first.resolve(false);
  await show(true);
  expect(button()?.disabled).toBe(false);

  await click('[data-testid="send-now"]');
  expect(pressed).toBe(2);
  expect(button()?.disabled).toBe(true);
  await show(false);
  expect(button()).toBeNull();
});
