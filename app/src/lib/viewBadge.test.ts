import { describe, expect, test } from "bun:test";
import type { Board, BoardStep } from "@chauffeur/protocol";
import { boardBadge, viewBadge } from "./viewBadge";

const step = (id: string, status: BoardStep["status"]): BoardStep => ({ id, text: id, status, created_at: "2026-11-30T09:00:00Z" });
const board = (steps: BoardStep[]): Board => ({ steps, note: { text: "A note", version: 1 } });

describe("view badge", () => {
  test("nothing open shows nothing", () => {
    expect(viewBadge(0)).toEqual({ text: null, dot: null });
  });

  test("one thing open shows a faint dot, not a count", () => {
    expect(viewBadge(1)).toEqual({ text: null, dot: "faint" });
  });

  test("several open show their count and no dot", () => {
    expect(viewBadge(3)).toEqual({ text: "3", dot: null });
  });

  test("an activity mark takes the faint dot's place and sits beside the count", () => {
    expect(viewBadge(1, "running")).toEqual({ text: null, dot: "running" });
    expect(viewBadge(2, "unseen")).toEqual({ text: "2", dot: "unseen" });
    expect(viewBadge(1, "attention")).toEqual({ text: null, dot: "attention" });
    expect(viewBadge(3, "working")).toEqual({ text: "3", dot: "working" });
  });
});

describe("board badge", () => {
  test("a board with steps shows the steps done out of all of them", () => {
    const steps = [step("s1", "done"), step("s2", "in_progress"), step("s3", "blocked"), step("s4", "done"), step("s5", "pending")];
    expect(boardBadge(board(steps))).toEqual({ text: "2/5", dot: null });
  });

  test("a board whose steps are all done or none done still shows its progress", () => {
    expect(boardBadge(board([step("s1", "done")])).text).toBe("1/1");
    expect(boardBadge(board([step("s1", "pending")])).text).toBe("0/1");
  });

  test("a board without steps shows nothing, even with a note, and so does a board not read", () => {
    expect(boardBadge(board([]))).toEqual({ text: null, dot: null });
    expect(boardBadge(null)).toEqual({ text: null, dot: null });
  });
});
