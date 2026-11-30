import { describe, expect, test } from "bun:test";
import type { Board, BoardStep } from "@chauffeur/protocol";
import { boardCount, boardProgress, plannedText } from "./board";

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
