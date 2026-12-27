import { describe, expect, test } from "bun:test";
import type { RoutineFindInfo, RoutineInfo, RoutineSuggestion } from "@chauffeur/protocol";
import { dayText, routineOfWorkspace, sameSchedule, scheduleText, stateText, suggestionsText, whenText } from "./routines";

const routine = (more: Partial<RoutineInfo> = {}) =>
  ({ id: "r", workspace_id: "w", state: "draft", pending: false, next_run_at: null, ...more }) as RoutineInfo;

describe("routines", () => {
  test("a schedule reads as a person would say it", () => {
    expect(scheduleText({ days: ["fri", "mon", "tue", "wed", "thu"], times: ["08:00"] })).toBe("Weekdays at 08:00");
    expect(scheduleText({ days: ["mon", "tue", "wed", "thu", "fri", "sat", "sun"], times: ["17:30", "08:00"] })).toBe(
      "Every day at 08:00 and 17:30",
    );
    expect(scheduleText({ days: ["sun", "sat"], times: ["10:00"] })).toBe("Weekends at 10:00");
    expect(scheduleText({ days: ["thu", "mon"], times: ["09:00"] })).toBe("Mon, Thu at 09:00");
    expect(scheduleText({ days: [], times: ["09:00"] })).toBe("No schedule");
    expect(scheduleText({ days: [], times: ["09:00"], every_days: 3, from: "2026-11-10" })).toBe("Every 3 days at 09:00");
    expect(scheduleText({ days: [], times: ["09:00"], every_days: 1, from: "2026-11-10" })).toBe("Every day at 09:00");
  });

  test("restoring the same times and days in a different order does not create an edit", () => {
    expect(sameSchedule({ days: ["fri", "sun"], times: ["08:00", "09:00"] }, { days: ["sun", "fri"], times: ["09:00", "08:00"] })).toBe(true);
    expect(sameSchedule({ every_minutes: 10, days: [], times: [] }, { every_minutes: 15, days: [], times: [] })).toBe(false);
  });

  test("an interval schedule reads in minutes without clock times", () => {
    expect(scheduleText({ every_minutes: 10, days: [], times: [] })).toBe("Every 10 minutes");
    expect(scheduleText({ every_minutes: 1, days: [], times: [] })).toBe("Every minute");
  });

  test("the next run says the day only when it is not today", () => {
    const now = new Date(2026, 10, 9, 7, 0); // Monday 07:00
    expect(whenText(new Date(2026, 10, 9, 8, 0).toISOString(), now)).toBe("08:00");
    expect(whenText(new Date(2026, 10, 10, 8, 0).toISOString(), now)).toBe("Tue 08:00");
    expect(whenText(new Date(2026, 10, 20, 8, 0).toISOString(), now)).toBe("20 Nov 08:00");
  });

  test("where there is room, a moment names its day in full", () => {
    const now = new Date(2026, 11, 27, 9); // Sunday
    const said = (day: number, hour: number, minute = 0) => dayText(new Date(2026, 11, day, hour, minute).toISOString(), now);
    expect([said(27, 8, 1), said(26, 23, 59), said(28, 0)]).toEqual(["Today, 08:01", "Yesterday, 23:59", "Tomorrow, 00:00"]);
    expect([said(20, 18), said(30, 6), said(32, 6)]).toEqual(["Sun 20 Dec, 18:00", "Wed 30 Dec, 06:00", "Fri 1 Jan, 06:00"]);
  });

  test("only an active routine shows its next run, and a due one says so", () => {
    const now = new Date(2026, 10, 9, 7, 0);
    const next = new Date(2026, 10, 9, 8, 0).toISOString();
    expect(stateText(routine(), now)).toBe("draft");
    expect(stateText(routine({ state: "paused", next_run_at: null }), now)).toBe("paused");
    expect(stateText(routine({ state: "active", next_run_at: next }), now)).toBe("active · 08:00");
    expect(stateText(routine({ state: "active", next_run_at: next, pending: true }), now)).toBe("active · run due");
  });

  test("a workspace is a routine's when the routine names it", () => {
    expect(routineOfWorkspace({ r: routine() }, "w")?.id).toBe("r");
    expect(routineOfWorkspace({ r: routine() }, "other")).toBeUndefined();
  });

  test("the suggestions kept are counted, and an analysis under way says so", () => {
    const find = (more: Partial<RoutineFindInfo>) =>
      ({ running: null, last_ended_at: null, last_error: null, last_found: null, suggestions: [], ...more }) as RoutineFindInfo;
    expect(suggestionsText(null)).toBeNull();
    expect(suggestionsText(find({}))).toBeNull();
    expect(suggestionsText(find({ suggestions: [{} as RoutineSuggestion] }))).toBe("1 suggestion");
    expect(suggestionsText(find({ suggestions: [{} as RoutineSuggestion, {} as RoutineSuggestion] }))).toBe("2 suggestions");
    expect(
      suggestionsText(find({ running: { started_at: "", days: 14, agent: "claude", messages: 10 } })),
    ).toBe("Looking through your messages…");
  });
});
