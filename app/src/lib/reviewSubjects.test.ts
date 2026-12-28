import { describe, expect, test } from "bun:test";
import type { ReviewCodeFix, ReviewDecision, ReviewFix, ReviewSubject } from "@chauffeur/protocol";
import {
  canUndo,
  isOpen,
  pastAnswers,
  decidedAction,
  leftAfterUndo,
  frequency,
  measureNow,
  movedRows,
  primaryAction,
  standingDecision,
  stepsText,
  weekLabel,
} from "./reviewSubjects";

const instruction: ReviewFix = { kind: "instruction", line: "Answer in French.", agents: ["claude", "codex"] };

const subject = (more: Partial<ReviewSubject> = {}): ReviewSubject => ({
  id: "s1",
  title: "You ask for translations",
  summary: "",
  fix: instruction,
  evidence: [],
  weight: { value: 70, occurrences: 7, counted: true, minutes_each: 10, cost_reason: "" },
  measure: {
    label: "“traduis” you typed",
    counting: { kind: "user_messages", phrases: ["traduis"], whole_message: false },
    weeks: [
      { week_end: "2026-11-22", count: 9 },
      { week_end: "2026-11-29", count: 7 },
    ],
    counted_at: "2026-11-29T17:00:00Z",
  },
  state: "open",
  worse_since_declined: false,
  decisions: [],
  withdrawal: null,
  first_proposed: "2026-11-29T17:00:00Z",
  last_proposed: "2026-11-29T17:00:00Z",
  ...more,
});

const decision = (more: Partial<ReviewDecision> = {}): ReviewDecision => ({
  id: "d1",
  subject_ids: ["s1"],
  action: "apply",
  note: null,
  recorded_at: "2026-11-30T08:12:00Z",
  undone_at: null,
  ...more,
});

const codeFix = (more: Partial<ReviewCodeFix> = {}): ReviewCodeFix => ({
  state: "draft_ready",
  agent: "claude",
  model: "opus",
  started_at: "2026-11-29T17:04:00Z",
  finished_at: "2026-11-29T17:42:00Z",
  pull_requests: [{ repo: "core", number: 418, url: "https://example.com/418", draft: true }],
  ...more,
});

const code: ReviewFix = { kind: "code", repos: ["core"], brief: "Fix it" };

describe("measures", () => {
  test("a counted measure gives its last week and the trend from the week before", () => {
    expect(measureNow(subject().measure)).toEqual({ count: 7, previous: 9, trend: "down" });
  });

  test("a measure the daemon cannot count is unknown, never zero", () => {
    const s = subject({
      measure: { label: "red pushes", counting: { kind: "unknown", description: "CI runs" }, weeks: [], counted_at: null },
      weight: { value: 30, occurrences: 3, counted: false, minutes_each: 10, cost_reason: "" },
    });
    expect(measureNow(s.measure).count).toBeNull();
    expect(frequency(s)).toBe("3 moments seen");
  });

  test("what did not come back last week says so, over the month, or how many moments were seen", () => {
    const counted = (...counts: number[]) => {
      const { measure } = subject();
      return frequency(subject({ measure: { ...measure, weeks: counts.map((count, i) => ({ week_end: `2026-11-0${i + 1}`, count })) } }));
    };
    expect(counted(9, 1, 9)).toBe("9 times last week, 1 the week before");
    expect(counted(8, 1, 4, 0, 0)).toBe("5 times in the last 4 weeks, none in the last one");
    expect(counted(0, 0)).toMatch(/^\d+ moments? seen$/);
  });

  test("a week is named by the Monday to Sunday it closes", () => {
    expect(weekLabel("2026-11-29")).toBe("Nov 23–29");
  });
});

describe("what a subject offers", () => {
  test("a permission is allowed on its own button, an external subject is marked done", () => {
    expect(primaryAction(subject({ fix: { kind: "permission", rule: "Bash(ls:*)", agent: "claude" } }))).toEqual({ action: "apply", label: "Allow", disabled: null });
    expect(primaryAction(subject({ fix: { kind: "external", system: "Linear", steps: ["a"] } })).action).toBe("done");
  });

  test("a code subject applies only once its draft is open, and offers Prepare now when never started", () => {
    expect(primaryAction(subject({ fix: code })).action).toBe("prepare");
    expect(primaryAction(subject({ fix: code, code_fix: codeFix({ state: "not_started", reason: "Signed out" }) })).action).toBe("prepare");
    expect(primaryAction(subject({ fix: code, code_fix: codeFix({ state: "preparing" }) })).disabled).not.toBeNull();
    expect(primaryAction(subject({ fix: code, code_fix: codeFix({ state: "failed" }) })).disabled).not.toBeNull();
    expect(primaryAction(subject({ fix: code, code_fix: codeFix() })).disabled).toBeNull();
  });

  test("a postponed code subject is prepared only once its Later is undone", () => {
    const later = subject({ fix: code, state: "later", decisions: [decision({ action: "later" })] });
    expect(primaryAction(later)).toMatchObject({ action: "prepare", disabled: expect.stringContaining("undo Later") });
  });

  test("the standing decision is the latest not undone", () => {
    const s = subject({ state: "applied", decisions: [decision({ id: "a", undone_at: "2026-11-30T09:00:00Z" }), decision({ id: "b" })] });
    expect(standingDecision(s)?.id).toBe("b");
  });

  test("a decline can be reopened, unless its code fix was closed", () => {
    const declined = subject({ state: "declined", decisions: [decision({ action: "decline", note: "won't come back" })] });
    expect(decidedAction(declined)).toEqual({ label: "Reopen", kind: "undo" });
    expect(decidedAction({ ...declined, fix: code, code_fix: codeFix({ closed_by: "d1" }) })).toBeNull();
  });

  test("Later is decided again, not undone; a withdrawn fix offers nothing", () => {
    expect(decidedAction(subject({ state: "later", decisions: [decision({ action: "later" })] }))?.kind).toBe("open");
    expect(decidedAction(subject({ state: "withdrawn" }))).toBeNull();
  });
});

test("an undo that left a write in a file says where and why", () => {
  const write = { subject_id: "s1", kind: "permission" as const, agent: "claude" as const, path: "~/.claude/settings.json", place: "p", text: "Bash(ls)", inserted: "x", confirmed: true, taken_back_at: null };
  const undone = (left: string | null) => ({ subjects: [subject({ decisions: [decision({ undone_at: "2026-12-01T10:00:00Z", writes: [{ ...write, left }] })] })] });
  expect(leftAfterUndo(undone("you changed the rule"), "d1")).toContain("~/.claude/settings.json: you changed the rule");
  expect(leftAfterUndo(undone(null), "d1")).toBeNull();
});

test("what moved names the subject of each move", () => {
  const rows = movedRows({ subjects: [subject()], moved: [{ subject_id: "s1", kind: "down", from: 9, to: 7 }, { subject_id: "gone", kind: "new", from: null, to: 3 }] });
  expect(rows.map((r) => [r.title, r.value, r.badge.label])).toEqual([
    ["You ask for translations", "9 → 7", "Improving"],
    ["A subject no longer listed", "3", "New"],
  ]);
});

test("an external subject's steps are copied numbered, under their system", () => {
  expect(stepsText("Linear", ["Add a status", "Use it"])).toBe("In Linear:\n1. Add a status\n2. Use it");
});

test("the history keeps earlier answers but offers Undo only for the latest one", () => {
  const first = decision({ action: "decline", id: "first" });
  const next = decision({ id: "next", recorded_at: "2026-12-19T10:00:00Z" });
  const s = subject({ state: "applied", decisions: [first, next] });
  expect(pastAnswers([s]).map(({ decision, undoable }) => [decision?.id, undoable])).toEqual([["next", true], ["first", false]]);
});

test("a pull request closed or merged outside the app offers no Undo", () => {
  for (const end of [{ closed_at: "2026-12-21" }, { merged_at: "2026-12-21" }]) {
    const code_fix = codeFix({ pull_requests: [{ ...codeFix().pull_requests[0], ...end }] });
    expect(canUndo(subject({ fix: code, code_fix, state: "applied", decisions: [decision()] }))).toBe(false);
  }
});

test("only the last closed or merged PR moves an unanswered proposal to history", () => {
  const first = { ...codeFix().pull_requests[0], merged_at: "2026-12-20" };
  const last = { ...codeFix().pull_requests[0], number: 419, closed_at: "2026-12-21" };
  const s = subject({ fix: code, code_fix: codeFix({ pull_requests: [last, first] }) });
  expect(isOpen(s)).toBe(false);
  expect(pastAnswers([s])).toMatchObject([{ label: "Merged on GitHub", at: last.closed_at, undoable: false }]);
  expect(pastAnswers([subject({ code_fix: codeFix({ pull_requests: [last] }) })])[0]?.label).toBe("Closed on GitHub");
  const reopened = subject({ code_fix: codeFix({ pull_requests: [first, ...codeFix().pull_requests] }) });
  expect(isOpen(reopened)).toBe(true);
  expect(pastAnswers([reopened])).toEqual([]);
});
