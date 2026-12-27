// What an agent finished is read once its conversation is before the user, and only then: whatever way it
// came there, or something went away from over it (`conversationInFront`). Nothing else reads a workspace,
// but the user who marks it as read.

import type { WorkspaceInfo } from "@chauffeur/protocol";
import { useEffect } from "react";
import { windowFocused } from "@/lib/native";
import { type AppState, client, conversationInFront, useApp } from "./app";

/** The workspace whose conversation is before the user, when it has news that they did not choose to keep unread. */
function newsInFront(s: AppState): WorkspaceInfo | null {
  const id = conversationInFront(s);
  const workspace = id === null || id === s.keptUnread ? undefined : s.workspaces[id];
  return workspace?.unread ? workspace : null;
}

/** The daemon clears its unread marker. */
function read() {
  const workspace = newsInFront(useApp.getState());
  if (workspace && windowFocused()) client.call("workspace.seen", { workspace: workspace.id }).catch(() => {});
}

/** Reads as the app is drawn: what an action shows on its way never reaches the user, nor is it read. */
export function useReadInFront() {
  const news = useApp(newsInFront);
  useEffect(read, [news]);
  useEffect(() => {
    window.addEventListener("focus", read);
    return () => window.removeEventListener("focus", read);
  }, []);
}
