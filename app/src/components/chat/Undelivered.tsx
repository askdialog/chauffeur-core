// What the agent of a chat did not get of it (`ChatInfo.undelivered`): said on each message, and
// under the conversation, with the way to give it to the agent. It also goes with the next message.

import { RotateCcw } from "lucide-react";
import { type ComponentProps, createContext, useContext, useState } from "react";
import { Badge, Button } from "../ui";

export interface Undelivered {
  /** By message id; true when the agent may have read it all the same. */
  messages: ReadonlyMap<string, boolean>;
  /**
   * Gives the agent what it did not get, and with it a message in doubt when it is named; the user is
   * told when it fails. Null where nothing can be sent.
   */
  retry: ((messageId?: string) => Promise<void>) | null;
  /** The agent, stopped by a restart, waits for an answer: what it did not get goes right after it. */
  withAnswer?: boolean;
}

export const NOTHING_UNDELIVERED: ReadonlyMap<string, boolean> = new Map();

export const UndeliveredContext = createContext<Undelivered>({ messages: NOTHING_UNDELIVERED, retry: null });

/** On a message the agent did not get; in doubt, whether it goes again is the user's to say. */
export function NotReceivedMark({ messageId, inDoubt }: { messageId: string; inDoubt: boolean }) {
  const { withAnswer } = useContext(UndeliveredContext);
  if (!inDoubt && withAnswer) {
    return (
      <Badge tone="neutral" title="The agent gets this message once you have answered its question">
        goes with your answer
      </Badge>
    );
  }
  if (!inDoubt) {
    return (
      <Badge tone="danger" title="The agent did not get this message">
        not received
      </Badge>
    );
  }
  return (
    <>
      <Badge tone="attention" title="The agent stopped as it was given this message">
        maybe not received
      </Badge>
      <RetryButton messageId={messageId} size="xs" variant="ghost" title="Send this message again: the agent reads it twice if it had got it">
        Send again
      </RetryButton>
    </>
  );
}

/** Under the conversation: `count` of its messages did not reach the agent, `yours` when you wrote them. */
export function NotReceived({ count, yours }: { count: number; yours: boolean }) {
  const what = count > 1 ? `${count} messages: they go` : `${yours ? "your" : "this"} message: it goes`;
  return (
    <div role="status" className="mx-auto flex w-full max-w-[860px] flex-wrap items-center gap-x-2 gap-y-1 px-5 pt-2 text-[12px] text-muted" data-testid="not-received">
      The agent did not get {what} with your next one.
      <RetryButton size="sm" title={count > 1 ? "Send them to the agent now" : "Send it to the agent now"}>
        <RotateCcw size={12} /> Try again
      </RetryButton>
    </div>
  );
}

function RetryButton({ messageId, ...button }: { messageId?: string } & Pick<ComponentProps<typeof Button>, "size" | "variant" | "title" | "children">) {
  const { retry } = useContext(UndeliveredContext);
  const [busy, setBusy] = useState(false);
  if (!retry) return null;
  const run = async () => {
    setBusy(true);
    await retry(messageId);
    setBusy(false);
  };
  return <Button {...button} busy={busy} onClick={() => void run()} data-testid="retry" />;
}
