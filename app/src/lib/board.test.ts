import { describe, expect, test } from "bun:test";
import type { Board, BoardStep } from "@chauffeur/protocol";
import { boardCount, boardLock, boardProgress, dropSide, editOp, moveOp, type NoteDraft, noteUnchanged, openSteps, plannedText, refusalText, refusedNote, tickOp } from "./board";
import { RpcCallError } from "./rpc";

const step = (id: string, status: BoardStep["status"]): BoardStep => ({ id, text: id, status, created_at: "2026-11-30T09:00:00Z" });
const board = (steps: BoardStep[]): Board => ({ steps, note: { text: "A note", version: 1 } });

describe("a step's planned day", () => {
  const now = new Date(2026, 10, 30, 23, 30);

  test("is the calendar day it names, whatever the time zone", () => {
    expect(plannedText("2026-12-02", now)).toBe("2 Dec");
    expect(plannedText("2026-11-01", now)).toBe("1 Nov");
  });

  test("names its year when not this year's", () => {
    expect(plannedText("2027-01-04", now)).toBe("4 Jan 2027");
  });

  test("anything but a day is shown as it is", () => {
    expect(plannedText("next week", now)).toBe("next week");
  });
});

describe("a board's progress", () => {
  test("counts only its done steps, out of all of them", () => {
    const steps = [step("s1", "done"), step("s2", "in_progress"), step("s3", "blocked"), step("s4", "done"), step("s5", "pending")];
    expect(boardProgress(board(steps))).toEqual({ done: 2, total: 5 });
  });

  test("of a board without steps, even with a note, has no steps to count", () => {
    expect(boardProgress(board([]))).toEqual({ done: 0, total: 0 });
  });
});

test("the steps still open are those not done, whatever they wait for", () => {
  const steps = [step("s1", "done"), step("s2", "in_progress"), step("s3", "blocked"), step("s4", "pending")];
  expect(openSteps(board(steps)).map((one) => one.id)).toEqual(["s2", "s3", "s4"]);
});

describe("the Board tab's and a workspace row's count", () => {
  test("shows the done steps of all, and says so in its tooltip", () => {
    expect(boardCount({ done: 3, total: 7 })).toEqual({ text: "3/7", tip: "Board: 3 of 7 steps done" });
    expect(boardCount({ done: 0, total: 1 })).toEqual({ text: "0/1", tip: "Board: 0 of 1 step done" });
  });

  test("shows nothing while the board has no steps", () => {
    expect(boardCount(undefined)).toBeNull();
    expect(boardCount({ done: 0, total: 0 })).toBeNull();
  });
});

describe("a refused Save of the note", () => {
  const draft: NoteDraft = { text: "Mine", version: 3, saving: true, changed: null, error: null };
  const stale = (data: unknown) =>
    new RpcCallError("board.update", { code: 409, message: "operation 1 (set_note): the note is no longer at version 3", data });

  test("because the note changed meanwhile keeps the text and takes the current note's version, so that Save again replaces it", () => {
    const current = { text: "The agent's", version: 5 };
    expect(refusedNote(draft, stale({ note: current }))).toEqual({ text: "Mine", version: 5, saving: false, changed: current, error: null });
  });

  test("for any other reason keeps the text and its version, with the daemon's message", () => {
    const tooLong = new RpcCallError("board.update", { code: 400, message: "a note holds at most 100 KB" });
    expect(refusedNote(draft, tooLong)).toEqual({ ...draft, saving: false, error: "a note holds at most 100 KB" });
    // An archived workspace's refusal is a conflict too, without a note.
    expect(refusedNote(draft, stale(null))).toEqual({ ...draft, saving: false, error: "operation 1 (set_note): the note is no longer at version 3" });
  });
});

describe("a note being edited", () => {
  const draft: NoteDraft = { text: "Mine", version: 3, saving: false, changed: null, error: null };

  test("is unchanged while it reads as the note shown", () => {
    expect(noteUnchanged(draft, { text: "Mine", version: 3 })).toBe(true);
    expect(noteUnchanged(draft, { text: "The note", version: 3 })).toBe(false);
  });

  test("once refused for a stale version, is compared with the newest note known, the refusal's or the board's", () => {
    const refused = { ...draft, text: "The agent's", version: 5, changed: { text: "The agent's", version: 5 } };
    // The board shown is still the older note: the text put back to it differs from the newest.
    expect(noteUnchanged({ ...refused, text: "The note" }, { text: "The note", version: 3 })).toBe(false);
    expect(noteUnchanged(refused, { text: "The note", version: 3 })).toBe(true);
    // The board then shows a newer note still.
    expect(noteUnchanged(refused, { text: "Newer", version: 6 })).toBe(false);
  });
});

describe("each gesture on a step is one operation of board.update", () => {
  const steps = [step("s1", "done"), step("s2", "in_progress"), step("s3", "blocked"), step("s4", "pending")];

  test("ticking marks a step done, unticking marks it pending, whatever it was", () => {
    expect(tickOp(step("s4", "pending"))).toEqual({ op: "set_status", id: "s4", status: "done" });
    expect(tickOp(step("s2", "in_progress"))).toEqual({ op: "set_status", id: "s2", status: "done" });
    expect(tickOp(step("s3", "blocked"))).toEqual({ op: "set_status", id: "s3", status: "done" });
    expect(tickOp(step("s1", "done"))).toEqual({ op: "set_status", id: "s1", status: "pending" });
  });

  test("an edit sends only what changed, an emptied planned day clearing it, and nothing when nothing changed", () => {
    const planned: BoardStep = { ...step("s2", "pending"), text: "Test on staging", planned_on: "2026-12-02" };
    expect(editOp(planned, "Test on prod", "2026-12-02")).toEqual({ op: "edit", id: "s2", text: "Test on prod" });
    expect(editOp(planned, "Test on staging", "2026-12-04")).toEqual({ op: "edit", id: "s2", planned_on: "2026-12-04" });
    expect(editOp(planned, "Test on staging", "")).toEqual({ op: "edit", id: "s2", planned_on: "" });
    expect(editOp(planned, "Ship", "")).toEqual({ op: "edit", id: "s2", text: "Ship", planned_on: "" });
    expect(editOp(planned, "  Test on staging ", "2026-12-02")).toBeNull();
    expect(editOp({ ...planned, planned_on: undefined }, "Test on staging", "")).toBeNull();
  });

  test("an emptied text is sent, for the daemon to refuse with its reason", () => {
    expect(editOp(step("s2", "pending"), "  ", "")).toEqual({ op: "edit", id: "s2", text: "  " });
  });

  test("moving a step up or down, or dropping it on another, puts it at that step's place", () => {
    expect(moveOp(steps, "s3", 1)).toEqual({ op: "move", id: "s3", position: 1 });
    expect(moveOp(steps, "s1", 3)).toEqual({ op: "move", id: "s1", position: 3 });
    expect(moveOp(steps, "s4", 0)).toEqual({ op: "move", id: "s4", position: 0 });
  });

  test("a step dragged over another shows where it would land: above it coming from below, below it coming from above", () => {
    expect(dropSide(steps, "s4", "s2")).toBe("above");
    expect(dropSide(steps, "s1", "s3")).toBe("below");
    expect(dropSide(steps, "s2", "s2")).toBeNull();
    expect(dropSide(steps, null, "s2")).toBeNull();
  });

  test("a step moved to its own place, past either end, or no longer on the board is not moved", () => {
    expect(moveOp(steps, "s2", 1)).toBeNull();
    expect(moveOp(steps, "s1", -1)).toBeNull();
    expect(moveOp(steps, "s4", 4)).toBeNull();
    expect(moveOp(steps, "s9", 0)).toBeNull();
  });
});

describe("who can change a board in the Board tab", () => {
  test("anyone, in a ready workspace", () => {
    expect(boardLock("ready", false)).toBeNull();
  });

  test("nobody in an archived workspace, nor one being archived or whose archive failed: it is restored first", () => {
    for (const state of ["archived", "archiving", "cleanup_failed"] as const) {
      expect(boardLock(state, false)).toBe("This workspace is archived: restore it to change its board.");
    }
  });

  test("nobody while the machine a moved workspace runs on does not answer", () => {
    expect(boardLock("ready", true)).toBe("The machine this workspace runs on does not answer: its board can be changed once it does.");
  });

  test("nobody in a workspace being created or restored, until it is ready", () => {
    expect(boardLock("creating", false)).toBe("This workspace is not ready yet: its board can be changed once it is.");
  });
});

describe("a refused change, as the tab says it", () => {
  test("names what failed, then the daemon's reason without the number of the operation in its batch", () => {
    expect(refusalText("Could not save the step", "operation 1 (edit): a step's text is empty; nothing was changed")).toBe(
      "Could not save the step: a step's text is empty; nothing was changed",
    );
    expect(refusalText("Could not add the step", "operation 12 (set_status): the board has no step s3; nothing was changed")).toBe(
      "Could not add the step: the board has no step s3; nothing was changed",
    );
  });

  test("keeps any other message whole", () => {
    expect(refusalText("Could not move the step", "board-demo is archived, its board kept as it was: `chauffeur restore board-demo` to change it")).toBe(
      "Could not move the step: board-demo is archived, its board kept as it was: `chauffeur restore board-demo` to change it",
    );
  });
});
