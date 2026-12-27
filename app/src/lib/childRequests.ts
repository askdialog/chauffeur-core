// A child workspace's open requests, shown in its parent's chats too (see
// docs/adr/child-questions-reach-the-parent.md): what `workspace.wait` says the child waits on,
// as the cards the child's own chat shows.

import type { ChatInfo, WaitResult, WorkspaceInfo } from "@chauffeur/protocol";
import {
  type ElicitationItem,
  emptyChatView,
  openRequests,
  type PermissionItem,
  type QuestionItem,
  reduceChat,
  type SessionRequestItem,
} from "./chat";

/** A request of a chat other than the one shown: a child's, or another chat's of the workspace. */
export type ChildRequest = {
  workspace: WorkspaceInfo;
  chatId: string;
  item: PermissionItem | QuestionItem | ElicitationItem | SessionRequestItem;
};

/** The requests a child's `workspace.wait` lists, oldest first in each chat, without the time each was asked at (`dateRequests`). */
export function childRequests(result: Pick<WaitResult, "workspace" | "open_requests">): ChildRequest[] {
  return result.open_requests.flatMap((open) => {
    const view = reduceChat(emptyChatView, {
      seq: null,
      ts: "",
      event: { scope: "chat", workspace_id: result.workspace.id, chat_id: open.chat_id, event: open.request },
    });
    return openRequests(view).map((item) => ({ workspace: result.workspace, chatId: open.chat_id, item }));
  });
}

/** The requests without a time given that of their chat's last event, when known: a chat that waits does little else. */
export function dateRequests(requests: ChildRequest[], chats: Record<string, ChatInfo>): ChildRequest[] {
  return requests.map((request) => {
    const ts = request.item.ts || chats[request.chatId]?.last_activity_at;
    return !ts || ts === request.item.ts ? request : { ...request, item: { ...request.item, ts } };
  });
}

/** `read` with the requests already known as they were: the same card, asked when it was first seen. */
export function keepRequests(known: ChildRequest[] | undefined, read: ChildRequest[]): ChildRequest[] {
  return read.map((request) => known?.find((k) => k.chatId === request.chatId && k.item.requestId === request.item.requestId) ?? request);
}

/** The children of `parentId` waiting on the user, oldest first. */
export function childrenNeedingInput(workspaces: Record<string, WorkspaceInfo>, parentId: string): WorkspaceInfo[] {
  return Object.values(workspaces)
    .filter((w) => w.parent_id === parentId && w.state === "ready" && w.activity === "needs_input")
    .sort((a, b) => a.created_at.localeCompare(b.created_at));
}
