// The open requests of child workspaces, for what shows them: their parent's chats and its Tasks view
// (docs/adr/child-questions-reach-the-parent.md). A child that waits on the user is followed once, whoever
// shows its requests, and read again when they may have changed.

import { ErrorCode, type RequestResponse, type WorkspaceInfo } from "@chauffeur/protocol";
import { useEffect, useMemo, useRef, useState } from "react";
import { create } from "zustand";
import { useShallow } from "zustand/react/shallow";
import { type ChildRequest, childRequests, childrenNeedingInput, dateRequests, keepRequests } from "@/lib/childRequests";
import { errorMessage, RpcCallError } from "@/lib/rpc";
import { client, loadChats, toast, useApp } from "./app";

/** The events after which a child's open requests may have changed. */
const REQUEST_EVENTS = new Set(["question", "permission_request", "mcp_elicitation", "session_request", "request_resolved", "status_changed"]);

/** By child, as last read. */
const useOpenRequests = create<Record<string, ChildRequest[]>>(() => ({}));

/** Each child followed, by how many. */
const followed = new Map<string, { users: number; stop: () => void }>();

/** A child where it runs: moved to another machine, it is followed anew there. */
const keyOf = ({ id, moved_to }: WorkspaceInfo) => (moved_to ? `${id} ${moved_to}` : id);

const idOf = (key: string) => key.split(" ", 1)[0];

/** Follows a child until the function returned is called. */
function follow(key: string): () => void {
  const entry = followed.get(key) ?? { users: 0, stop: start(idOf(key), key !== idOf(key)) };
  followed.set(key, entry);
  entry.users += 1;
  return () => {
    entry.users -= 1;
    if (entry.users > 0) return;
    followed.delete(key);
    entry.stop();
  };
}

/** `away`: on another machine, which may not answer at first. */
function start(id: string, away: boolean): () => void {
  let turn = 0;
  const chats = () => useApp.getState().chats;
  const read = async () => {
    const mine = ++turn;
    // The registry told of its chat as it began to wait, and so since when; else they are listed.
    if (!Object.values(chats()).some((chat) => chat.workspace_id === id)) void loadChats(id).then(date);
    const result = await client.call("workspace.wait", { workspace: id, timeout_secs: 0 }).catch(() => null);
    // A later reading was asked since: this one would bring back what was answered meanwhile.
    if (mine !== turn) return;
    useOpenRequests.setState(({ [id]: known }) => ({ [id]: result ? dateRequests(keepRequests(known, childRequests(result)), chats()) : (known ?? []) }));
  };
  const date = () => useOpenRequests.setState(({ [id]: known }) => (known ? { [id]: dateRequests(known, chats()) } : {}));
  void read();
  // On its own: the daemon refuses to follow a child on another machine with others. It says that this
  // machine answers again to an ephemeral subscription alone, which also hears the agent's every token.
  const subscription = client.subscribe({ all: false, registry: false, workspaces: [id], chats: [], ephemeral: away }, ({ event }) => {
    const again =
      event.scope === "chat" ? REQUEST_EVENTS.has(event.event.type) : event.scope === "workspace" && event.event.type === "relay" && event.event.connected;
    if (again) void read();
  });
  return () => {
    turn += 1;
    subscription.close();
    useOpenRequests.setState(({ [id]: _, ...others }) => others, true);
  };
}

/**
 * The open requests of each of `workspaceId`'s children that wait on the user, kept up to date: a child
 * is absent until they were read, and has none when they cannot be.
 */
export function useRequestsByChild(workspaceId: string): Record<string, ChildRequest[]> {
  const keys = useApp(useShallow((s) => childrenNeedingInput(s.workspaces, workspaceId).map(keyOf)));
  const mine = useRef(new Map<string, () => void>());
  useEffect(() => {
    for (const [key, leave] of mine.current) {
      if (keys.includes(key)) continue;
      mine.current.delete(key);
      leave();
    }
    for (const key of keys) if (!mine.current.has(key)) mine.current.set(key, follow(key));
  }, [keys]);
  useEffect(() => {
    const all = mine.current;
    return () => {
      for (const leave of all.values()) leave();
      all.clear();
    };
  }, []);
  return useOpenRequests(useShallow((read) => Object.fromEntries(keys.map(idOf).flatMap((id) => (read[id] ? [[id, read[id]]] : [])))));
}

/**
 * The open requests of `workspaceId`'s children, for its chats, the oldest child's first. They come a step
 * after they are read: the first may open the Tasks view, beside which the chat does not show them, and its
 * composer must not leave for an instant, the user's message in it.
 */
export function useChildRequests(workspaceId: string): ChildRequest[] {
  const children = useApp(useShallow((s) => childrenNeedingInput(s.workspaces, workspaceId)));
  const byChild = useRequestsByChild(workspaceId);
  const read = useMemo(() => children.flatMap((child) => byChild[child.id] ?? []), [children, byChild]);
  const [requests, setRequests] = useState(read);
  useEffect(() => setRequests(read), [read]);
  return requests;
}

export const answerRequest = (request: ChildRequest, response: RequestResponse): Promise<boolean> => answerIn(request.chatId, request.item.requestId, response);

/** Answers a request on its own chat, wherever it shows. False when it still waits: a toast says why it could not be. */
export async function answerIn(chat: string, request_id: string, response: RequestResponse): Promise<boolean> {
  try {
    await client.call("chat.respond", { chat, request_id, response });
    return true;
  } catch (error) {
    // The first answer wins, wherever it was given.
    if (error instanceof RpcCallError && error.code === ErrorCode.NOT_FOUND) {
      toast("It no longer waits: it was answered elsewhere, or withdrawn.");
      return true;
    }
    toast(`Could not answer: ${errorMessage(error)}`, "error");
    return false;
  }
}
