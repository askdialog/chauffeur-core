// A workspace's board as the Board tab shows it (docs/adr/workspace-board.md): read with
// `board.get`, then replaced by each `board_updated`. Read-only here: the tab does not edit it.
// And its progress on the workspace's sidebar row, from `WorkspaceInfo.board_progress`.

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

export type BoardCount = { text: string; tip: string };

/** The sidebar row's count: its done steps of all; nothing while the board has no steps. */
export function boardCount(progress: ChatProgress | undefined): BoardCount | null {
  if (!progress || progress.total <= 0) return null;
  const { done, total } = progress;
  return { text: `${done}/${total}`, tip: `Board: ${done} of ${total} ${total === 1 ? "step" : "steps"} done` };
}
