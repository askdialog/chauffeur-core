// A workspace's board as its Tasks view shows it (docs/adr/workspace-board.md): read with
// `board.get`, then replaced by each `board_updated`; the operation of `board.update` each of the
// view's gestures on a step sends, and its note as the user edits it.

import { type Board, type BoardNote, type BoardOp, type BoardStep, ErrorCode, type WorkspaceState } from "@chauffeur/protocol";
import { errorMessage, RpcCallError } from "./rpc";
import type { EditedStep } from "./workspaceTasks";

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

/** What is left to do or to follow. */
export const openSteps = (board: Board): BoardStep[] => board.steps.filter((step) => step.status !== "done");

/**
 * Why the board cannot be changed in the view: the daemon refuses it unless the workspace is ready,
 * and a moved workspace's board is changed on its machine, which must answer (`unreachable`).
 */
export function boardLock(state: WorkspaceState, unreachable: boolean): string | null {
  if (state === "creating") return "This workspace is not ready yet: its steps and note can be changed once it is.";
  if (state !== "ready") return "This workspace is archived: restore it to change its steps and note.";
  if (unreachable) return "The machine this workspace runs on does not answer: its steps and note can be changed once it does.";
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

type StepFields = { text: string; day: string };

/** What the user typed in a field of a step, and what it read when they began to. */
type Typed = { now: string; over: string };

/** A step as the user edits it: the fields they typed in, whether its Save is on its way, and why the last one was refused. */
export type StepDraft = { from: EditedStep; typed: Partial<Record<keyof StepFields, Typed>>; saving: boolean; error: string | null };

const fieldsOf = (step: BoardStep): StepFields => ({ text: step.text, day: step.planned_on ?? "" });

/** The fields as the editor shows them: what the user typed, else what the step now reads. */
export function draftFields({ typed }: StepDraft, step: BoardStep): StepFields {
  const { text, day } = fieldsOf(step);
  return { text: typed.text?.now ?? text, day: typed.day?.now ?? day };
}

export function typeInto(draft: StepDraft, step: BoardStep, field: keyof StepFields, now: string): StepDraft {
  const over = draft.typed[field]?.over ?? fieldsOf(step)[field];
  return { ...draft, typed: { ...draft.typed, [field]: { now, over } } };
}

/** What became of the step meanwhile, by an agent or another window, that Save would undo; null for nothing. */
export function meanwhile(draft: StepDraft, steps: BoardStep[], today: Date): string | null {
  const step = steps.find(({ id }) => id === draft.from.step.id);
  if (!step) return "Removed from the board meanwhile: Save adds it again.";
  const { text, day } = fieldsOf(step);
  const undone = (typed: Typed | undefined, reads: string) => !!typed && reads !== typed.over && reads !== typed.now.trim();
  const changed = [
    undone(draft.typed.text, text) && `reads “${text}”`,
    undone(draft.typed.day, day) && (day ? `is planned ${plannedText(day, today)}` : "has no planned day"),
  ].filter(Boolean);
  return changed.length > 0 ? `Changed meanwhile: it now ${changed.join(" and ")}. Save replaces that with yours.` : null;
}

/** What Save sends: the fields that differ from the board's, nothing when none does; a step removed meanwhile is added again. */
export function saveOp(draft: StepDraft, steps: BoardStep[]): BoardOp | null {
  const { step: was, place } = draft.from;
  const now = steps.find((step) => step.id === was.id);
  const { text, day } = draftFields(draft, now ?? was);
  if (now) return editOp(now, text, day);
  return { op: "add", text, ...(day ? { planned_on: day } : {}), position: Math.min(place, steps.length) };
}

const placeOf = (steps: BoardStep[], id: string) => steps.findIndex((step) => step.id === id);

/** Where a step dragged over another would land, as `moveOp` puts it: above it coming from below, else below. */
export function dropSide(steps: BoardStep[], dragged: string | null, over: string): "above" | "below" | null {
  if (!dragged || dragged === over) return null;
  return placeOf(steps, dragged) > placeOf(steps, over) ? "above" : "below";
}

/** A step moved past another, or dropped on it: to that one's place on the board; nothing when it would not move. */
export function moveOp(steps: BoardStep[], id: string, past: string): BoardOp | null {
  const from = placeOf(steps, id);
  const position = placeOf(steps, past);
  return from < 0 || position < 0 || position === from ? null : { op: "move", id, position };
}

/**
 * A refused change as the view says it: what failed, then the daemon's reason, without the number
 * of the operation in its batch (`operation 1 (edit): `), since the view sends one at a time.
 */
export function refusalText(what: string, message: string): string {
  return `${what}: ${message.replace(/^operation \d+ \([a-z_]+\): /, "")}`;
}
