import { expect, test } from "bun:test";
import { sidebarScrollStep } from "./sidebarScroll";

test("dragging a workspace scrolls faster nearer either edge of the list", () => {
  expect(sidebarScrollStep(102, 100, 400)).toBeLessThan(sidebarScrollStep(130, 100, 400));
  expect(sidebarScrollStep(130, 100, 400)).toBeLessThan(0);
  expect(sidebarScrollStep(398, 100, 400)).toBeGreaterThan(sidebarScrollStep(370, 100, 400));
  expect(sidebarScrollStep(370, 100, 400)).toBeGreaterThan(0);
});

test("dragging in the middle or outside the list leaves its scroll position alone", () => {
  expect(sidebarScrollStep(250, 100, 400)).toBe(0);
  expect(sidebarScrollStep(115, 100, 130)).toBe(0);
  expect(sidebarScrollStep(99, 100, 400)).toBe(0);
  expect(sidebarScrollStep(400, 100, 400)).toBe(0);
});
