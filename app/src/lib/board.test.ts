import { describe, expect, test } from "bun:test";
import type { Board, BoardStep } from "@chauffeur/protocol";
import { boardCount, boardProgress, type NoteDraft, plannedText, refusedNote } from "./board";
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
