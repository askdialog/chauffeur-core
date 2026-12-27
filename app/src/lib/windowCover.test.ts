import { expect, test } from "bun:test";
import { coverWindow, followWindowCover } from "./windowCover";

test("the window is covered as long as one thing is over it, whichever goes first", () => {
  const told: boolean[] = [];
  const dialog = coverWindow();
  followWindowCover((covered) => told.push(covered));
  expect(told).toEqual([true]);
  const picture = coverWindow();
  dialog();
  expect(told.at(-1)).toBe(true);
  picture();
  expect(told.at(-1)).toBe(false);
});
