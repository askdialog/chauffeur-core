import { describe, expect, test } from "bun:test";
import type { AgentModels, ChatInfo, ReviewSubject, RoutineInfo, RoutineRun, WorkspaceInfo } from "@chauffeur/protocol";
import { couldNotRun, firstWords, isHeldUp, lastResult, listed, modelsText, nextRun, reviewResult, runState, runText, sameModels, stateLabel, waitingToGoOn, writerState } from "./automations";

/** Sunday 27 December 2026, 09:00, the user's time. */
const NOW = new Date(2026, 11, 27, 9);
const at = (day: number, hour: number, minute = 0) => new Date(2026, 11, day, hour, minute).toISOString();
const run = (more: Partial<RoutineRun> = {}): RoutineRun => ({ chat_id: "c", version: 2, trigger: "schedule", started_at: at(27, 8), status: "idle", closed: false, ...more });
const chat = (more: Partial<ChatInfo> = {}) => ({ id: "c", status: "idle", running_tasks: 0, ...more }) as ChatInfo;
const routine = (more: Partial<RoutineInfo> = {}) =>
  ({ id: "r", workspace_id: "w", state: "active", pending: false, error: null, last_run: null, next_run_at: null, spec: { name: "Triage", prompt: "" }, ...more }) as RoutineInfo;
const subject = (state: ReviewSubject["state"]) => ({ state }) as ReviewSubject;

describe("the models of an automation", () => {
  const model = (id: string, name: string, more = {}) => ({ id, name, resolved: null, description: "", efforts: [], default_effort: null, supports_fast: false, is_default: false, ...more });
  const CATALOG: AgentModels[] = [
    { agent: "claude", error: null, models: [model("claude-sonnet-5-6", "Sonnet 5.6", { is_default: true })] },
    { agent: "codex", error: null, models: [model("gpt-6.3-astra", "GPT-6.3 Astra")] },
  ];
  const sonnet = { agent: "claude" as const, model: "claude-sonnet-5-6" };
  const astra = { agent: "codex" as const, model: "gpt-6.3-astra", effort: "high" };

  test("they are named as in the menu, in the order they are tried", () => {
    expect(modelsText(CATALOG, { ...sonnet, fallbacks: [] })).toBe("Sonnet 5.6");
    expect(modelsText(CATALOG, { ...sonnet, effort: "xhigh", fallbacks: [astra] })).toBe("Sonnet 5.6 · Extra high, then GPT-6.3 Astra");
    expect(modelsText(CATALOG, { agent: "claude", fallbacks: [astra, { agent: "vibe" }] })).toBe("Sonnet 5.6, then GPT-6.3 Astra, then Mistral Vibe default");
    // One its agent does not offer any more has no other name.
    expect(modelsText(CATALOG, { agent: "claude", model: "claude-opus-4", fallbacks: [] })).toBe("claude-opus-4");
  });

  test("until the menu is read, their agents name them, never an identifier", () => {
    expect(modelsText(null, { ...sonnet, effort: "low", fallbacks: [astra] })).toBe("Claude · Low, then Codex");
  });

  test("two lists are the same in the same order only", () => {
    expect(sameModels([sonnet, astra], [{ ...sonnet }, { ...astra }])).toBe(true);
    for (const other of [[astra, sonnet], [sonnet], [sonnet, { ...astra, effort: "low" }], [sonnet, { ...astra, effort: undefined }]]) {
      expect(sameModels([sonnet, astra], other)).toBe(false);
    }
  });

  test("a run waits to go on with the next only while it is stopped", () => {
    const stopped = { why: "It had already made changes.", next: astra };
    expect(waitingToGoOn(run({ stopped }), chat({ last_turn_error: "Its limit is reached" }))).toEqual(stopped);
    // The user wrote there since, or its agent works again.
    expect(waitingToGoOn(run({ stopped }), chat({ status: "working" }))).toBeNull();
    expect(waitingToGoOn(run({ stopped }), chat())).toBeNull();
    expect(waitingToGoOn(run(), chat({ last_turn_error: "Its limit is reached" }))).toBeNull();
    expect(waitingToGoOn(null, undefined)).toBeNull();
  });
});

describe("where a run stands", () => {
  test("as the daemon says, whatever its conversation is at", () => {
    for (const state of ["waits", "works", "retries", "done", "partial", "blocked", "undeclared", "failed", "deleted"] as const) {
      expect(runState(run({ state }), chat({ status: "working" }))).toBe(state);
    }
  });

  test("from a daemon that does not say it, it waits, works, failed or is done, as its conversation says", () => {
    expect(runState(run(), chat({ status: "needs_input" }))).toBe("waits");
    expect(runState(run(), chat({ status: "starting" }))).toBe("works");
    expect(runState(run(), chat({ status: "working" }))).toBe("works");
    expect(runState(run(), chat({ status: "error" }))).toBe("failed");
    expect(runState(run(), chat())).toBe("done");
  });

  test("a turn that failed leaves the conversation idle: the run failed all the same", () => {
    expect(runState(run(), chat({ last_turn_error: "529 the service is overloaded" }))).toBe("failed");
    // The agent gave no reason.
    expect(runState(run(), chat({ last_turn_error: "" }))).toBe("failed");
  });

  test("a subagent left running after the turn is still at work", () => {
    expect(runState(run(), chat({ running_tasks: 1 }))).toBe("works");
  });

  test("before its conversation is known, as the run was when read", () => {
    expect(runState(run({ status: "needs_input" }))).toBe("waits");
    expect(runState(run({ status: "working" }))).toBe("works");
    expect(runState(run({ status: "error" }))).toBe("failed");
    expect(runState(run())).toBe("done");
    expect(runState(run({ status: null }))).toBe("deleted");
    // The daemon says it is gone: what the app still holds of it is from before.
    expect(runState(run({ status: null }), chat({ status: "working" }))).toBe("deleted");
  });

  test("in a line: what it waits for, why it failed, or the opening of its last words", () => {
    expect(runText(run(), "waits", "Ten tickets sorted.")).toBe("Waits for your answer");
    expect(runText(run(), "works", "Reading the tickets…")).toBe("Running");
    expect(runText(run(), "failed", "Before it failed", "529 the service is overloaded")).toBe("Failed: 529 the service is overloaded");
    expect(runText(run(), "failed", null, "")).toBe("Failed");
    expect(runText(run(), "done", "## Result\n\n**Two** new errors, both in `checkout`.")).toBe("Two new errors, both in checkout.");
    expect(runText(run(), "done")).toBe("Done");
    expect(runText(run(), "deleted")).toBe("Conversation deleted");
  });

  test("in the words its agent gave the user, and never done when it gave none", () => {
    const said = run({ summary: "Three tickets sorted, not the costs." });
    expect(runText(said, "done", "## Tickets\n\n- CHK-212")).toBe("Three tickets sorted, not the costs.");
    expect(runText(said, "partial")).toBe("Partly done: Three tickets sorted, not the costs.");
    expect(runText(said, "blocked")).toBe("Blocked: Three tickets sorted, not the costs.");
    expect(runText(run({ summary: "no route to host" }), "retries")).toBe("Did not start: no route to host");
    expect(runText(run(), "undeclared", "I could not read the **tickets**.")).toBe("Result not declared: I could not read the tickets.");
    expect(runText(run(), "undeclared")).toBe("Result not declared");
  });
});

test("one that is started again says when", () => {
  const retried = run({ state: "retries", summary: "no route to host", again_at: at(27, 9, 10) });
  expect(lastResult(routine({ last_run: retried }), undefined, null, NOW)).toEqual({ state: "retries", text: "Did not start: no route to host", when: "Next try: today, 09:10" });
});

describe("the list's last result", () => {
  test("the last run's state, what came of it, and when", () => {
    expect(lastResult(routine({ last_run: run() }), chat(), "Nothing to report.", NOW)).toEqual({ state: "done", text: "Nothing to report.", when: "Today, 08:00" });
    expect(lastResult(routine({ last_run: run({ started_at: at(26, 7, 2) }) }), chat({ status: "needs_input" }), null, NOW)).toEqual({
      state: "waits",
      text: "Waits for your answer",
      when: "Yesterday, 07:02",
    });
  });

  test("never run: a draft is to be tried by hand first", () => {
    expect(lastResult(routine({ state: "draft" }), undefined, null, NOW)).toEqual({ state: "draft", text: "Never run", when: "Try it by hand first" });
    expect(lastResult(routine(), undefined, null, NOW)).toEqual({ state: "never", text: "Never run", when: null });
  });

  test("one that could not start says so, not what its last run did", () => {
    const error = "no session search-console in this workspace";
    expect(lastResult(routine({ error, last_run: run({ started_at: at(23, 6) }) }), chat(), "Positions are stable.", NOW)).toEqual({
      state: "failed",
      text: "Could not start",
      when: "Last ran Wed 23 Dec, 06:00",
    });
    expect(lastResult(routine({ error }), undefined, null, NOW)).toEqual({ state: "failed", text: "Could not start", when: null });
  });
});

describe("the list's next run", () => {
  test("only of an automation that is on", () => {
    const next_run_at = at(28, 8);
    expect(nextRun(routine({ next_run_at }), NOW)).toBe("Tomorrow, 08:00");
    expect(nextRun(routine({ next_run_at: at(30, 6) }), NOW)).toBe("Wed 30 Dec, 06:00");
    expect(nextRun(routine({ state: "paused", next_run_at }), NOW)).toBe("None");
    expect(nextRun(routine({ state: "draft" }), NOW)).toBe("None");
    expect(nextRun(routine(), NOW)).toBe("None");
  });

  test("one already due waits for the run under way, else for this machine to be awake and online", () => {
    const due = { pending: true, next_run_at: at(28, 8) };
    expect(nextRun(routine({ ...due, last_run: run({ state: "works" }) }), NOW)).toBe("After this run");
    expect(nextRun(routine({ ...due, last_run: run({ status: "needs_input" }) }), NOW)).toBe("After this run");
    expect(nextRun(routine({ ...due, last_run: run({ state: "done" }) }), NOW)).toBe("As soon as it can");
    expect(nextRun(routine(due), NOW)).toBe("As soon as it can");
  });

  test("one that could not start is tried again, whatever its schedule: no run is under way", () => {
    expect(nextRun(routine({ pending: true, error: "the workspace is archived", next_run_at: at(28, 8) }), NOW)).toBe("As soon as it can");
    // Its occurrence is past: the next one is a new try.
    expect(nextRun(routine({ error: "the workspace is archived", next_run_at: at(28, 8) }), NOW)).toBe("Tomorrow, 08:00");
  });
});

test("an automation is described by the first words of its prompt", () => {
  expect(firstWords("# Goal\n\nSort the **new tickets** by team.\n\n- urgent ones first")).toBe("Sort the new tickets by team. urgent ones first");
  expect(firstWords("\n# Sort the tickets\n")).toBe("# Sort the tickets");
});

test("its header says what matters most: a run that waits or works, a start that failed, then its state", () => {
  expect(stateLabel(routine(), ["waits", "done"])).toEqual({ label: "Waits for your answer", tone: "attention" });
  // An earlier one taken up again counts as the last one does.
  expect(stateLabel(routine(), ["works", "failed", "waits"])).toMatchObject({ label: "Waits for your answer" });
  expect(stateLabel(routine({ state: "draft" }), ["works"])).toEqual({ label: "Running", tone: "working" });
  expect(stateLabel(routine({ error: "No model" }), ["done"])).toEqual({ label: "Could not start", tone: "danger" });
  expect(stateLabel(routine(), ["failed"])).toEqual({ label: "Active", tone: "success" });
  // Until the user does something about it; an earlier one no longer matters.
  expect(stateLabel(routine(), ["blocked", "done"])).toEqual({ label: "Blocked", tone: "danger" });
  expect(stateLabel(routine(), ["done", "blocked"])).toMatchObject({ label: "Active" });
  const without = routine({ last_run: run({ state: "partial", logins: [{ name: "aws", label: "AWS" }] }) });
  expect(stateLabel(without, ["partial"])).toEqual({ label: "Waits for a login", tone: "danger" });
  expect([without, routine({ error: "No model" }), routine({ last_run: run({ state: "blocked" }) })].every(isHeldUp)).toBe(true);
  expect([routine(), routine({ last_run: run({ state: "partial" }) })].some(isHeldUp)).toBe(false);
  expect(stateLabel(routine({ state: "paused" }), [])).toEqual({ label: "Paused", tone: "neutral" });
  expect(stateLabel(routine({ state: "draft" }), [])).toEqual({ label: "Draft", tone: "neutral" });
});

test("a change proposed is what the automation says first, and what its next run waits for", () => {
  const what = { title: "An order opens without being logged in", evidence: "", impact: "", change: "", question: "" };
  const proposing = routine({ last_run: run(), pending: true, next_run_at: at(28, 8), proposal: { id: "p", chat_id: "c", created_at: at(27, 8, 40), what } });
  expect(lastResult(proposing, chat(), "I wait for your answer.", NOW)).toEqual({ state: "decide", text: what.title, when: "Proposed today, 08:40" });
  expect(nextRun(proposing, NOW)).toBe("After your answer");
  expect(nextRun({ ...proposing, state: "paused" }, NOW)).toBe("None");
  expect(stateLabel(proposing, ["done"])).toEqual({ label: "Proposes a change", tone: "attention" });
});

describe("what the agent that writes the instructions is at", () => {
  const seen = (more: Partial<WorkspaceInfo> = {}) => ({ unread: true, seen_at: at(27, 8), ...more }) as WorkspaceInfo;
  const last = (hour: number, more: Partial<ChatInfo> = {}) => chat({ last_activity_at: at(27, hour), ...more });

  test("it asks or works, seen or not", () => {
    expect(writerState(last(7, { status: "needs_input" }), seen())).toBe("waits");
    expect(writerState(last(7, { status: "working" }), seen({ unread: false }))).toBe("works");
  });

  test("it answered or stopped since the user last looked", () => {
    expect(writerState(last(9), seen())).toBe("done");
    expect(writerState(last(9, { last_turn_error: "Not logged in" }), seen())).toBe("failed");
    // A new automation's, never looked at.
    expect(writerState(last(9), seen({ seen_at: undefined }))).toBe("done");
  });

  test("nothing to say once seen, or when only a run is news", () => {
    expect(writerState(last(9), seen({ unread: false }))).toBeNull();
    expect(writerState(last(7), seen())).toBeNull();
    expect(writerState(undefined, seen())).toBeNull();
    expect(writerState(last(9), undefined)).toBeNull();
  });
});

describe("which automations are listed", () => {
  const ws = (id: string, state: WorkspaceInfo["state"] = "ready") => ({ id, state }) as WorkspaceInfo;
  const workspaces = { w: ws("w"), old: ws("old", "archived"), leaving: ws("leaving", "archiving") };
  const byId = (...all: RoutineInfo[]) => Object.fromEntries(all.map((one) => [one.id, one]));
  const ids = (all: RoutineInfo[]) => all.map((one) => one.id);

  test("all of them in the order they were made, but those put away: archived, and off", () => {
    const routines = byId(
      routine({ id: "a" }),
      routine({ id: "off", workspace_id: "old", state: "paused" }),
      routine({ id: "going", workspace_id: "leaving", state: "draft" }),
      // Still on: it fails at each occurrence until it is switched off.
      routine({ id: "on", workspace_id: "old" }),
      routine({ id: "new", state: "draft", workspace_id: "not known yet" }),
    );
    expect(ids(listed(routines, workspaces))).toEqual(["a", "on", "new"]);
  });

  test("those that could not run are told apart, with why", () => {
    const failing = routine({ id: "b", error: "Log in to Search Console" });
    expect(couldNotRun([routine({ id: "a" }), failing])).toEqual([failing]);
  });
});

describe("the weekly review", () => {
  const quiet = { working: false, needsInput: false };
  const reviews = (...states: ReviewSubject["state"][]) => ({ counted_week: "2026-12-20", subjects: states.map(subject) });

  test("says how many proposals wait for a decision, and since when", () => {
    expect(reviewResult(reviews("open", "open", "declined"), quiet, NOW)).toEqual({ state: "decide", text: "2 proposals to decide", when: "Sun 20 Dec, 18:00" });
    expect(reviewResult(reviews("open"), quiet, NOW)).toMatchObject({ text: "1 proposal to decide" });
  });

  test("nothing to decide, not counted yet, or not read yet", () => {
    expect(reviewResult(reviews("applied"), quiet, NOW)).toEqual({ state: "done", text: "Nothing to decide", when: "Sun 20 Dec, 18:00" });
    expect(reviewResult({ counted_week: null, subjects: [] }, quiet, NOW)).toEqual({ state: "never", text: "Never run", when: null });
    expect(reviewResult(null, quiet, NOW)).toBeNull();
  });

  test("one that could not start says so before what an earlier one left to decide", () => {
    const unstarted = { ...reviews("open"), not_started: { error: "The daily review for 2026-12-26 could not start: agent unavailable", at: at(26, 18, 42) } };
    expect(reviewResult(unstarted, quiet, NOW)).toEqual({ state: "failed", text: "Could not start", when: "Last tried yesterday, 18:42" });
  });

  test("a review that asks comes first, then one at work", () => {
    expect(reviewResult(reviews("open"), { working: true, needsInput: true }, NOW)).toMatchObject({ state: "waits", text: "Waits for your answer" });
    expect(reviewResult(reviews("open"), { working: true, needsInput: false }, NOW)).toEqual({ state: "decide", text: "1 proposal to decide", when: "A review is running" });
    expect(reviewResult(reviews(), { working: true, needsInput: false }, NOW)).toEqual({ state: "works", text: "Running", when: null });
  });
});
