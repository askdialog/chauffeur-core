import { expect, test } from "bun:test";
import { snapshotChange } from "../src/browser/snapshot-diff.ts";

const lines = (n: number, change?: [number, string]) =>
  Array.from({ length: n }, (_, i) => (change && change[0] === i ? change[1] : `- listitem [ref=e${i}]: Item ${i}`)).join("\n");

test("a small change in a long snapshot comes alone, with where it sits", () => {
  const change = snapshotChange(lines(100), lines(100, [40, "- listitem [ref=e40]: Changed"]));
  expect(change).toBe("(changes since the last snapshot: lines 41 to 41 of it are now the 1 line(s) below; the 40 line(s) before and the 59 after are unchanged)\n- listitem [ref=e40]: Changed");
});

test("the same snapshot says nothing changed", () => {
  expect(snapshotChange(lines(10), lines(10))).toBe("(no change since the last snapshot)");
});

test("a change as long as half the snapshot gives way to the whole", () => {
  expect(snapshotChange(lines(4), lines(4, [1, "- something else entirely, and long enough to matter here"]))).toBeUndefined();
  expect(snapshotChange("- a", "- b\n- c\n- d")).toBeUndefined();
});
