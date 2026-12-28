import { describe, expect, test } from "bun:test";
import { SnapshotGate } from "./reviews";

test("a read asked while a write is under way runs once it settles, once", () => {
  const gate = new SnapshotGate();
  let reads = 0;
  const read = () => void reads++;
  gate.beginMutation();
  gate.whenFree(read);
  gate.whenFree(read);
  expect(reads).toBe(0);
  gate.endMutation();
  expect(reads).toBe(1);
  gate.whenFree(read);
  expect(reads).toBe(2);
});

describe("reviews", () => {
  test("a poll cannot cross an in-flight user save or overwrite its result", () => {
    const gate = new SnapshotGate();
    const poll = gate.issue();
    const save = gate.beginMutation();
    expect(gate.mutating).toBe(true);
    expect(gate.accept(poll)).toBe(false);
    expect(gate.accept(save)).toBe(true);
    gate.endMutation();
    expect(gate.mutating).toBe(false);
    expect(gate.accept(gate.issue())).toBe(true);
  });

  test("an answer asked before one already applied never replaces it", () => {
    const gate = new SnapshotGate();
    const poll = gate.issue();
    const save = gate.issue();
    expect(gate.accept(save)).toBe(true);
    expect(gate.accept(poll)).toBe(false);
    expect(gate.isLatest(poll)).toBe(false);
    const next = gate.issue();
    expect(gate.isLatest(next)).toBe(true);
    expect(gate.accept(next)).toBe(true);
  });
});
