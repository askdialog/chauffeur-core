import type { Activity, ChatStatus, RoutineNotification, OpenRequest } from "@chauffeur/protocol";

export type Attention = "finished" | "failed" | "needs_input";

const ACTIVE: ChatStatus[] = ["working", "starting", "needs_input"];

/**
 * Whether a chat's status change deserves the user's attention (an unread marker, a notification
 * when the window is not focused): its turn ended, it failed, or it waits for an answer.
 * `before` is unknown for a chat never seen; the workspace's activity stands in for it.
 */
export function chatAttention(
  before: ChatStatus | undefined,
  after: ChatStatus,
  workspaceActivity?: Activity,
): Attention | null {
  const previous =
    before ??
    (workspaceActivity === "working" ? "working" : workspaceActivity === "needs_input" ? "needs_input" : undefined);
  if (previous === undefined || previous === after) return null;
  if (after === "needs_input") return "needs_input";
  if (!ACTIVE.includes(previous)) return null;
  if (after === "idle") return "finished";
  if (after === "error") return "failed";
  return null;
}

/** How the user is told of what became of a run: what it needs from them, as an agent's request. */
export const RUN_ATTENTION: Record<RoutineNotification, Attention | null> = {
  silent: null,
  finished: "finished",
  partial: "finished",
  undeclared: "finished",
  failed: "failed",
  blocked: "needs_input",
  login: "needs_input",
};

/** What a banner says became of a run, on a line of its own. */
export const RUN_ENDS: Partial<Record<RoutineNotification, string>> = {
  finished: "Done",
  partial: "Partly done",
  undeclared: "Result not declared",
  failed: "Failed",
  blocked: "Blocked",
};

/** The run's actual outcome can differ from its final idle status. Input requests keep their own alert. */
export function notificationAttention(attention: Attention | null, routine?: RoutineNotification): Attention | null {
  if (attention === "needs_input" || !routine) return attention;
  return RUN_ATTENTION[routine];
}

/** `runningTasks`: the subagents and commands the agent left running when its turn ended. */
export function attentionText(attention: Attention, agent: string, runningTasks = 0): string {
  switch (attention) {
    case "needs_input":
      return `${agent} needs your input`;
    case "failed":
      return `${agent} stopped with an error`;
    case "finished":
      return runningTasks > 0 ? `${agent} is still working in the background` : `${agent} finished`;
  }
}

/** Whether a chat waits on declared sessions' logins only (docs/adr/declared-sessions.md). */
export function onlySessionRequests(open: OpenRequest[], chatId: string): boolean {
  const own = open.filter((request) => request.chat_id === chatId);
  return own.length > 0 && own.every((request) => request.request.type === "session_request");
}
