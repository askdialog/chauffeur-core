// A workspace's board as the Board tab shows it (docs/adr/workspace-board.md): read with
// `board.get`, then replaced by each `board_updated`. Read-only here: the tab does not edit it.

import type { Board } from "@chauffeur/protocol";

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
