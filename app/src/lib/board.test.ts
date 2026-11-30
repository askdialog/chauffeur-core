import { describe, expect, test } from "bun:test";
import { plannedText } from "./board";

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
