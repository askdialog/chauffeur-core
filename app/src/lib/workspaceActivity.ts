import type { Activity, WorkspaceInfo } from "@chauffeur/protocol";

/**
 * What a workspace shows of its agents. One whose turn ended but that left a task running (a
 * subagent, a command) still works, as its chat's tab says (`chatTabStatus`). The daemon's
 * `activity` tells of the turns alone: a resting chat takes a message, and `wait` returns.
 */
export function shownActivity({ activity, running_tasks }: Pick<WorkspaceInfo, "activity" | "running_tasks">): Activity {
  return activity !== "needs_input" && running_tasks > 0 ? "working" : activity;
}
