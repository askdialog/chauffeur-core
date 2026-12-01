import { describe, expect, test } from "bun:test";
import type { ReviewCodeFix, ReviewDecision, ReviewFix, ReviewSubject } from "@chauffeur/protocol";
import {
  codeFixLine,
  decidedAction,
  decidedLine,
  duration,
  leftAfterUndo,
  fixSummary,
  instructionDiff,
  kindCounts,
  measureNow,
  movedRows,
  primaryAction,
  standingDecision,
  stepFocus,
  stepsText,
  weekLabel,
  weekMeasure,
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
    expect(weekMeasure(s).text).toBe("≥ 3");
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

  test("a code row names its draft pull request, or how long its agent has been preparing", () => {
    expect(fixSummary(subject({ fix: code, code_fix: codeFix() }), "2026-11-30T00:00:00Z").text).toBe("PR #418 · draft");
    expect(fixSummary(subject({ fix: code, code_fix: codeFix({ state: "preparing", finished_at: undefined }) }), "2026-11-29T17:56:00Z").text).toBe("Preparing · 52 min");
  });

  test("a code fix's line says its agent, model, time and cost", () => {
    expect(codeFixLine(codeFix({ cost_usd: 1.234 }), "2026-11-30T00:00:00Z")).toBe("Claude · opus · 38 min · $1.23");
    expect(codeFixLine(codeFix({ state: "preparing", finished_at: undefined }), "2026-11-29T18:30:00Z")).toBe("Claude · opus · 1 h 26 min so far");
  });

  test("durations read in minutes, then hours", () => {
    expect(duration("2026-11-29T17:00:00Z", "2026-11-29T17:38:00Z")).toBe("38 min");
    expect(duration("2026-11-29T17:00:00Z", "2026-11-29T19:00:00Z")).toBe("2 h");
  });
});

describe("instructions together", () => {
  test("one diff gathers the lines of every selected instruction by file", () => {
    const other = subject({ id: "s2", fix: { kind: "instruction", line: "Run the tests first.", agents: ["claude"] } });
    expect(instructionDiff([subject(), other])).toEqual([
      { agent: "claude", path: "~/.claude/CLAUDE.md", lines: ["Answer in French.", "Run the tests first."] },
      { agent: "codex", path: "~/.codex/AGENTS.md", lines: ["Answer in French."] },
    ]);
  });

  test("the kinds are counted among open subjects", () => {
    expect(kindCounts([subject(), subject({ fix: code })])).toEqual({ instruction: 1, permission: 0, code: 1, external: 0 });
  });
});

describe("decided subjects", () => {
  test("the standing decision is the latest not undone", () => {
    const s = subject({ state: "applied", decisions: [decision({ id: "a", undone_at: "2026-11-30T09:00:00Z" }), decision({ id: "b" })] });
    expect(standingDecision(s)?.id).toBe("b");
  });

  test("a decline shows its reason and can be reopened, unless its code fix was closed", () => {
    const declined = subject({ state: "declined", decisions: [decision({ action: "decline", note: "won't come back" })] });
    expect(decidedLine(declined).detail).toBe("“won't come back”");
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

test("J and K stay on the ends of the list", () => {
  expect(stepFocus(["a", "b"], null, 1)).toBe("a");
  expect(stepFocus(["a", "b"], "b", 1)).toBe("b");
  expect(stepFocus(["a", "b"], "b", -1)).toBe("a");
  expect(stepFocus([], "a", 1)).toBeNull();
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
