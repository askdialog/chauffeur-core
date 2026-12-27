// A workspace's board as the Board tab shows it (docs/adr/workspace-board.md): read with
// `board.get`, then replaced by each `board_updated`; the operation of `board.update` each of the
// tab's gestures on a step sends, and its note as the user edits it. And its progress, `done/total`,
// on the tab's label and on the workspace's sidebar row (there from `WorkspaceInfo.board_progress`).

import { type Board, type BoardNote, type BoardOp, type BoardStep, type ChatProgress, ErrorCode, type WorkspaceState } from "@chauffeur/protocol";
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

/**
 * Whether the draft reads as the note, leaving Save nothing to replace: the newest note known, by
 * version, the board's or the one a stale-version refusal brought back before its `board_updated`.
 */
export function noteUnchanged(draft: NoteDraft, note: BoardNote): boolean {
  return draft.text === (draft.changed && draft.changed.version > note.version ? draft.changed : note).text;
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

/** What is left to do or to follow. */
export const openSteps = (board: Board): BoardStep[] => board.steps.filter((step) => step.status !== "done");

export type BoardCount = { text: string; tip: string };

/** The Board tab's and the sidebar row's count: done steps of all; nothing while the board has no steps. */
export function boardCount(progress: ChatProgress | undefined): BoardCount | null {
  if (!progress || progress.total <= 0) return null;
  const { done, total } = progress;
  return { text: `${done}/${total}`, tip: `Board: ${done} of ${total} ${total === 1 ? "step" : "steps"} done` };
}

/**
 * Why the board cannot be changed in the tab: the daemon refuses it unless the workspace is ready,
 * and a moved workspace's board is changed on its machine, which must answer (`unreachable`).
 */
export function boardLock(state: WorkspaceState, unreachable: boolean): string | null {
  if (state === "creating") return "This workspace is not ready yet: its board can be changed once it is.";
  if (state !== "ready") return "This workspace is archived: restore it to change its board.";
  if (unreachable) return "The machine this workspace runs on does not answer: its board can be changed once it does.";
  return null;
}

/** A step's checkbox: ticked, the step is done; unticked, pending, whatever it was before. */
export function tickOp(step: BoardStep): BoardOp {
  return { op: "set_status", id: step.id, status: step.status === "done" ? "pending" : "done" };
}

/**
 * A step's editor saved: what changed (the daemon trims the text and refuses it empty, saying
 * why), an emptied planned day clearing it; nothing when nothing changed.
 */
export function editOp(step: BoardStep, text: string, plannedOn: string): BoardOp | null {
  const op: BoardOp = { op: "edit", id: step.id };
  if (text.trim() !== step.text) op.text = text;
  if (plannedOn !== (step.planned_on ?? "")) op.planned_on = plannedOn;
  return op.text === undefined && op.planned_on === undefined ? null : op;
}

/** Where a step dragged over another would land, as `moveOp` puts it: above it coming from below, else below. */
export function dropSide(steps: BoardStep[], dragged: string | null, over: string): "above" | "below" | null {
  if (!dragged || dragged === over) return null;
  const index = (id: string) => steps.findIndex((step) => step.id === id);
  return index(dragged) > index(over) ? "above" : "below";
}

/** A step moved up, down or dropped on another: to that place; nothing when it would not move. */
export function moveOp(steps: BoardStep[], id: string, to: number): BoardOp | null {
  const from = steps.findIndex((step) => step.id === id);
  if (from < 0 || to < 0 || to >= steps.length || to === from) return null;
  return { op: "move", id, position: to };
}

/**
 * A refused change as the tab says it: what failed, then the daemon's reason, without the number
 * of the operation in its batch (`operation 1 (edit): `), since the tab sends one at a time.
 */
export function refusalText(what: string, message: string): string {
  return `${what}: ${message.replace(/^operation \d+ \([a-z_]+\): /, "")}`;
}
