import { describe, expect, test } from "bun:test";
import { boardCount } from "./boardProgress";

describe("a workspace row's board count", () => {
  test("shows the done steps of all, and says so in its tooltip", () => {
    expect(boardCount({ done: 3, total: 7 })).toEqual({ text: "3/7", tip: "Board: 3 of 7 steps done" });
    expect(boardCount({ done: 0, total: 1 })).toEqual({ text: "0/1", tip: "Board: 0 of 1 step done" });
  });

  test("shows nothing while the board has no steps", () => {
    expect(boardCount(undefined)).toBeNull();
    expect(boardCount({ done: 0, total: 0 })).toBeNull();
  });
});
