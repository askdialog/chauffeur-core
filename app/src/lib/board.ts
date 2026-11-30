// A workspace's board as the Board tab shows it (docs/adr/workspace-board.md): read with
// `board.get`, then replaced by each `board_updated`. Read-only here: the tab does not edit it.
// And its progress, `done/total`, on the tab's label and on the workspace's sidebar row (there
// from `WorkspaceInfo.board_progress`).

import type { Board, ChatProgress } from "@chauffeur/protocol";

/** The board as last read: on its way, read, or why it could not be. */
export type BoardLoad = { status: "loading" } | { status: "ready"; board: Board } | { status: "error"; message: string };

/** A planned day (`YYYY-MM-DD`, a day of the calendar, not a moment) as "2 Dec", the year added when not this year's. */
export function plannedText(day: string, now: Date): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  if (!match) return day;
  const date = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  const sameYear = date.getFullYear() === now.getFullYear();
  return date.toLocaleDateString("en-GB", { day: "numeric", month: "short", ...(sameYear ? {} : { year: "numeric" }) });
}

/** A board's done steps of all, as the daemon counts them into `WorkspaceInfo.board_progress`. */
export function boardProgress(board: Board): ChatProgress {
  return { done: board.steps.filter((step) => step.status === "done").length, total: board.steps.length };
}

export type BoardCount = { text: string; tip: string };

/** The Board tab's and the sidebar row's count: done steps of all; nothing while the board has no steps. */
export function boardCount(progress: ChatProgress | undefined): BoardCount | null {
  if (!progress || progress.total <= 0) return null;
  const { done, total } = progress;
  return { text: `${done}/${total}`, tip: `Board: ${done} of ${total} ${total === 1 ? "step" : "steps"} done` };
}
