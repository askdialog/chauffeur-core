import type { ChatInfo, Mentioned, WorkspaceInfo } from "@chauffeur/protocol";
import { create } from "zustand";
import { persist } from "zustand/middleware";
import type { Attention } from "./attention";
import type { BannerPermission } from "./native";

export type BannerCategory = Attention | "comments";
export type BannerTarget = { workspace: string; chat?: string } | { mention: string };

const defaults = {
  banners: true,
  finished: true,
  needs_input: true,
  failed: true,
  comments: true,
  badge: true,
  count: true,
  /** The state of macOS's permission whose card the user closed: another state shows again. */
  closedPermission: null as BannerPermission | null,
};

export const useDesktopNotifications = create(
  persist(() => defaults, { name: "chauffeur.desktopNotifications" }),
);

export function bannerEnabled(category?: BannerCategory) {
  const prefs = useDesktopNotifications.getState();
  return prefs.banners && (!category || prefs[category]);
}

/** A question stays counted after reading. Failures clear with the workspace's unread marker. */
export function dockLabel(
  workspaces: Record<string, Pick<WorkspaceInfo, "state" | "unread" | "activity">>,
  chats: Record<string, Pick<ChatInfo, "id" | "workspace_id" | "closed" | "status">>,
  mentions: Pick<Mentioned, "seen" | "chat" | "share_id" | "thread">[],
  prefs: Pick<typeof defaults, "badge" | "count">,
): string | undefined {
  if (!prefs.badge) return;
  const waiting = new Set<string>();
  for (const chat of Object.values(chats)) {
    const workspace = workspaces[chat.workspace_id];
    if (chat.closed || workspace?.state !== "ready") continue;
    // Workspace activity is authoritative on reconnect, before individual chats refresh.
    if (chat.status === "needs_input" && workspace.activity === "needs_input") waiting.add(chat.id);
    if (chat.status === "error" && workspace.unread && workspace.activity !== "idle") waiting.add(chat.id);
  }
  for (const mention of mentions) {
    if (!mention.seen) waiting.add(mention.chat ?? `${mention.share_id}:${mention.thread}`);
  }
  if (waiting.size && prefs.count) return String(waiting.size);
  if (waiting.size || Object.values(workspaces).some((w) => w.state === "ready" && w.unread)) return "•";
}
