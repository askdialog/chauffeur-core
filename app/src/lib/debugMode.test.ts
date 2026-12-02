import { describe, expect, test } from "bun:test";
import { debugModeLabel } from "./debugMode";

describe("debugModeLabel", () => {
  const now = new Date(2026, 11, 2, 9, 0);

  test("debug mode is off without an end or once its end has passed", () => {
    expect(debugModeLabel(null, now)).toBeNull();
    expect(debugModeLabel(new Date(2026, 11, 2, 8, 59).toISOString(), now)).toBeNull();
    expect(debugModeLabel("not a time", now)).toBeNull();
  });

  test("an end later today shows its time alone, another day its date too", () => {
    const today = new Date(2026, 11, 2, 18, 30);
    expect(debugModeLabel(today.toISOString(), now)).toBe(
      `On until ${today.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`,
    );
    const tomorrow = new Date(2026, 11, 3, 9, 0);
    expect(debugModeLabel(tomorrow.toISOString(), now)).toStartWith("On until ");
    expect(debugModeLabel(tomorrow.toISOString(), now)).toContain(tomorrow.toLocaleDateString([], { month: "short", day: "numeric" }));
  });
});
