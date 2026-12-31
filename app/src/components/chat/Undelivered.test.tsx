import { expect, spyOn } from "bun:test";
import type { ChatEvent, ChatInfo, UndeliveredMessage, WorkspaceInfo } from "@chauffeur/protocol";
import { type ChatView, emptyChatView, reduceChat, type UserItem } from "@/lib/chat";
import { deferred, domTest } from "@/test/dom";
import { stackLines } from "@/test/layout";

const at = "2026-12-28T10:00:00Z";
const message: UserItem = { kind: "user", key: "u1", ts: at, depth: 0, text: "fix the crash", queued: false, attachments: [], messageId: "m1" };

domTest("a message the agent did not get says so and can be taken back; one it may have read goes again on the user's word", import.meta.path, async ({ render }) => {
  const { ChatRowView, WithdrawContext } = await import("./ChatItems");
  const { UndeliveredContext } = await import("./Undelivered");
  const marks = async (item: UserItem, undelivered: [string, boolean][], withAnswer = false) => {
    await render(
      <WithdrawContext.Provider value={() => {}}>
        <UndeliveredContext.Provider value={{ messages: new Map(undelivered), retry: async () => {}, withAnswer }}>
          <ChatRowView row={item} last working={false} readOnly={false} respond={async () => {}} />
        </UndeliveredContext.Provider>
      </WithdrawContext.Provider>,
    );
    return document.body.textContent?.replace(item.text, "");
  };
  expect(await marks(message, [["m1", false]])).toBe("not receivedCancel");
  // Still marked as steering when its agent goes away.
  expect(await marks({ ...message, queued: true }, [["m1", false]])).toBe("not receivedCancel");
  expect(await marks(message, [["m1", true]])).toBe("maybe not receivedSend again");
  expect(await marks(message, [["m2", false]])).toBe("");
  // Its agent, stopped by a restart, waits for an answer.
  expect(await marks(message, [["m1", false]], true)).toBe("goes with your answerCancel");
  expect(await marks(message, [["m1", true]], true)).toBe("maybe not receivedSend again");
});

const workspace: WorkspaceInfo = {
  id: "ws", slug: "ws", title: null, path: "/tmp/ws", branch: "ws", parent_id: null, state: "ready", activity: "idle", explore: false, weekly_review: false,
  tickets: [], port_base: 0, port_count: 0, created_at: at, archived_at: null, last_error: null, unread: false, pinned: false,
  position: 0, running_tasks: 0, section_id: null, section: null, worktrees: [],
};
const chat: ChatInfo = {
  id: "main", workspace_id: "ws", agent: "codex", model: null, effort: null, fast: false, ultracode: false, permission_mode: "auto",
  title: null, status: "error", agent_session_id: null, created_at: at, running_tasks: 0, closed: false, last_activity_at: at, mcp_servers: [], kind: "chat",
};
const says = (message_id: string, text: string, more = {}): ChatEvent => ({ type: "user_message", message_id, text, queued: false, ...more }) as ChatEvent;

domTest("under the conversation, what did not reach the agent goes to it on Try again", import.meta.path, async ({ render, click, until }) => {
  stackLines();
  const { client, useApp } = await import("@/state/app");
  const { ChatConversation } = await import("./ChatPanel");
  const { VirtuosoMockContext } = await import("react-virtuoso");
  const retried: unknown[] = [];
  const answer = deferred<void>();
  spyOn(client, "subscribe").mockImplementation(() => ({ lastSeq: null, close: () => {} }));
  spyOn(client, "call").mockImplementation((async (method: string, params: unknown) => {
    if (method === "chat.retry") {
      retried.push(params);
      await answer.promise;
    }
    if (method === "commands.list") return { commands: [] };
    return method === "files.list" ? [] : {};
  }) as never);
  useApp.setState({ workspaces: { ws: workspace }, chats: { main: chat }, selectedId: "ws" });
  const events: ChatEvent[] = [
    says("m1", "fix the crash"),
    { type: "notice", level: "error", message: "could not start the agent: codex is not installed" } as ChatEvent,
    says("m2", "?"),
  ];
  const show = (undelivered: UndeliveredMessage[] | undefined, { archived = false, log = events } = {}) => {
    const view = log.reduce<ChatView>((read, event, i) => reduceChat(read, { seq: i + 1, ts: at, event: { scope: "chat", workspace_id: "ws", chat_id: "main", event } }), emptyChatView);
    return render(
      <VirtuosoMockContext.Provider value={{ viewportHeight: 900, itemHeight: 100 }}>
        <ChatConversation chat={{ ...chat, undelivered }} view={view} readOnly={archived} archived={archived} />
      </VirtuosoMockContext.Provider>,
    );
  };
  const row = () => document.querySelector('[data-testid="not-received"]');
  await show([{ message_id: "m1" }, { message_id: "m2" }]);
  expect(row()?.textContent).toBe("The agent did not get 2 messages: they go with your next one. Try again");
  expect(row()?.getAttribute("role")).toBe("status");
  await show([{ message_id: "m1" }, { message_id: "m2", in_doubt: true }]);
  expect(row()?.textContent).toBe("The agent did not get your message: it goes with your next one. Try again");
  const button = row()?.querySelector("button");
  button?.focus();
  await click('[data-testid="not-received"] button');
  expect(button?.disabled).toBe(true);
  expect(retried).toEqual([{ chat: "main", message_id: undefined }]);
  // The daemon says the message is on its way: the row goes, and the keyboard goes back to the composer.
  await show([{ message_id: "m2", in_doubt: true }]);
  expect(row()).toBe(null);
  answer.resolve();
  await until(() => document.activeElement?.getAttribute("data-testid") === "composer");
  await click('[data-testid="retry"]');
  expect(retried[1]).toEqual({ chat: "main", message_id: "m2" });

  // One Chauffeur sent is not theirs; one taken back is gone; an archived chat sends nothing.
  const merged = says("m1", "Chauffeur: it was merged", { merged_pr: { workspace: "ws", repo: "web", number: 7 } });
  await show([{ message_id: "m1" }], { log: [merged] });
  expect(row()?.textContent).toStartWith("The agent did not get this message: it goes");
  await show([{ message_id: "m1" }], { log: [...events, { type: "user_message_withdrawn", message_id: "m1" }] });
  expect(row()).toBe(null);
  await show([{ message_id: "m1" }], { archived: true });
  expect(row()).toBe(null);
  await show(undefined);
  expect(row()).toBe(null);
});
