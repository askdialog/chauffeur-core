// A workspace's board as the Board tab shows it (docs/adr/workspace-board.md): read with
// `board.get`, then replaced by each `board_updated`; and its note as the user edits it. And its
// progress, `done/total`, on the tab's label and on the workspace's sidebar row (there
// from `WorkspaceInfo.board_progress`).

import { type Board, type BoardNote, type ChatProgress, ErrorCode } from "@chauffeur/protocol";
import { errorMessage, RpcCallError } from "./rpc";

/** The board as last read: on its way, read, or why it could not be. */
export type BoardLoad = { status: "loading" } | { status: "ready"; board: Board } | { status: "error"; message: string };

/**
 * The note as the user edits it: their text, the note's version it replaces, whether its Save is
 * on its way, and why the last one was refused: `changed` holds the note an agent or another
 * window saved meanwhile.
 */
export type NoteDraft = { text: string; version: number; saving: boolean; changed: BoardNote | null; error: string | null };

/** The draft once a Save was refused: the user's text kept, at the current note's version when the note changed meanwhile, so that Save again replaces it. */
export function refusedNote(draft: NoteDraft, error: unknown): NoteDraft {
  const current = error instanceof RpcCallError && error.code === ErrorCode.CONFLICT ? noteOf(error.data) : null;
  if (current) return { ...draft, saving: false, version: current.version, changed: current, error: null };
  return { ...draft, saving: false, error: errorMessage(error) };
}

/** The note `set_note`'s stale-version refusal carries (`{note}`), or null. */
function noteOf(data: unknown): BoardNote | null {
  const note = typeof data === "object" && data !== null && "note" in data ? data.note : null;
  if (typeof note !== "object" || note === null || !("text" in note) || !("version" in note)) return null;
  return typeof note.text === "string" && typeof note.version === "number" ? { text: note.text, version: note.version } : null;
}

/** A planned day (`YYYY-MM-DD`, a day of the calendar, not a moment) as "2 Dec", the year added when not this year's. */
export function plannedText(day: string, now: Date): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  if (!match) return day;
  const date = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  const sameYear = date.getFullYear() === now.getFullYear();
  return date.toLocaleDateString("en-GB", { day: "numeric", month: "short", ...(sameYear ? {} : { year: "numeric" }) });
}

/** A board's done steps of all, `total` 0 without steps, which `boardCount` shows as nothing. */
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
