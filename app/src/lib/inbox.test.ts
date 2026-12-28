import { describe, expect, test } from "bun:test";
import type { ChatInfo, FailedSetup, InboxLater, Mentioned, ReviewSubject, RoutineInfo, RoutineProposal, RoutineRun, RoutineRunState, WorkspaceInfo } from "@chauffeur/protocol";
import { canPutOff, dockLabel, eventOf, filtersOf, groupOf, inboxCount, type InboxItem, inboxItems, type InboxSource, laterChoices, laterItems, laterUntil, minutesText, remindedOf, reminderKey, runOf, shownItem } from "./inbox";

const NOW = new Date("2026-12-27T15:00:00Z");
const ws = (id: string, more: Partial<WorkspaceInfo> = {}) =>
  ({ id, slug: id, state: "ready", activity: "idle", unread: false, running_tasks: 0, ...more }) as WorkspaceInfo;
const chat = (id: string, workspace_id: string, more: Partial<ChatInfo> = {}) =>
  ({ id, workspace_id, status: "idle", closed: false, last_activity_at: "2026-12-27T14:00:00Z", ...more }) as ChatInfo;
const routine = (id: string, workspace_id: string, more: Partial<RoutineInfo> = {}) => ({ id, workspace_id, error: null, ...more }) as RoutineInfo;
const mention = (id: string, more: Partial<Mentioned> = {}) => ({ id, seen: false, at: Date.parse("2026-12-27T13:00:00Z"), ...more }) as Mentioned;
const subject = (id: string, more: Partial<ReviewSubject> = {}) => ({ id, first_proposed: "2026-12-19T13:00:00Z", state: "open", weight: { value: 30 }, ...more }) as ReviewSubject;

const byId = <T extends { id: string }>(all: T[]) => Object.fromEntries(all.map((one) => [one.id, one]));
type Given = Partial<Omit<InboxSource, "workspaces" | "chats" | "routines">> & { workspaces?: WorkspaceInfo[]; chats?: ChatInfo[]; routines?: RoutineInfo[] };
const source = ({ workspaces = [], chats = [], routines = [], ...rest }: Given): InboxSource =>
  ({ reviews: null, mentions: [], inboxLater: [], ...rest, workspaces: byId(workspaces), chats: byId(chats), routines: byId(routines) });
const items = (given: Given, now = NOW) => inboxItems(source(given), now);
const keys = (list: InboxItem[]) => list.map((item) => item.key);

describe("what waits for the user", () => {
  test("a conversation asking, each one once, whatever the number of its requests", () => {
    const list = items({
      workspaces: [ws("a", { activity: "needs_input", unread: true })],
      chats: [
        chat("one", "a", { status: "needs_input", last_activity_at: "2026-12-27T14:10:00Z" }),
        chat("two", "a", { status: "needs_input", last_activity_at: "2026-12-27T14:20:00Z" }),
        chat("done", "a"),
        chat("closed", "a", { status: "needs_input", closed: true }),
      ],
    });
    expect(keys(list)).toEqual(["request:two", "request:one"]);
    expect(list.map(groupOf)).toEqual(["waiting", "waiting"]);
  });

  test("a workspace asking before its conversations are known", () => {
    const [item, ...rest] = items({ workspaces: [ws("a", { activity: "needs_input" })] });
    expect(item).toMatchObject({ kind: "request", key: "request:a", chat: null, at: null });
    expect(rest).toEqual([]);
  });

  test("an agent stopped by an error, until the workspace is seen", () => {
    const chats = [chat("one", "a", { status: "error" })];
    expect(keys(items({ workspaces: [ws("a", { activity: "error", unread: true })], chats }))).toEqual(["failed:one"]);
    expect(items({ workspaces: [ws("a", { activity: "error" })], chats })).toEqual([]);
    // One conversation asks while another stopped: both wait.
    expect(
      keys(items({ workspaces: [ws("a", { activity: "needs_input", unread: true })], chats: [...chats, chat("two", "a", { status: "needs_input" })] })),
    ).toEqual(["failed:one", "request:two"]);
  });

  test("an agent whose last turn failed, though its conversation is idle", () => {
    const chats = [chat("one", "a", { last_turn_error: "529 the service is overloaded" }), chat("two", "a", { last_activity_at: "2026-12-27T14:30:00Z" })];
    expect(keys(items({ workspaces: [ws("a", { unread: true })], chats }))).toEqual(["failed:one"]);
    // Seen since, it does not hide what another conversation of the workspace finished.
    const seen = ws("a", { unread: true, seen_at: "2026-12-27T14:20:00.000Z" });
    expect(items({ workspaces: [seen], chats })).toMatchObject([{ key: "finished:a", chat: "two" }]);
    // As when it is the conversation's status that still says so, and the workspace's with it.
    const stopped = [chat("one", "a", { status: "error" }), chats[1]!];
    const both = ws("a", { unread: true, activity: "error", seen_at: "2026-12-27T14:20:00.000Z" });
    expect(items({ workspaces: [both], chats: stopped })).toMatchObject([{ key: "finished:a", chat: "two" }]);
    expect(items({ workspaces: [both], chats: [stopped[0]!, chat("two", "a", { status: "working" })] })).toEqual([]);
    // Failed again after that look, it waits again.
    const again = [chat("one", "a", { last_turn_error: "529", last_activity_at: "2026-12-27T14:25:00Z" })];
    expect(keys(items({ workspaces: [seen], chats: again }))).toEqual(["failed:one"]);
    // Seen, it no longer waits; at work again, neither.
    expect(items({ workspaces: [ws("a")], chats })).toEqual([]);
    expect(items({ workspaces: [ws("a", { unread: true, activity: "working" })], chats: [chat("one", "a", { status: "working" })] })).toEqual([]);
  });

  test("an automation that could not start", () => {
    const list = items({ workspaces: [ws("a")], routines: [routine("r", "a", { error: "Log in to Search Console" }), routine("fine", "b")] });
    expect(list).toMatchObject([{ kind: "routine", routine: { error: "Log in to Search Console" } }]);
    // Put off, it comes back when it fails for another reason.
    const inboxLater = [{ key: list[0]!.key, at: null, until: "2026-12-28T08:00:00Z" }];
    const failing = (error: string) => items({ workspaces: [ws("a")], routines: [routine("r", "a", { error })], inboxLater });
    expect(failing("Log in to Search Console")).toEqual([]);
    expect(failing("No model")).toMatchObject([{ routine: { error: "No model" } }]);
    // However alike they start.
    const long = "a".repeat(400);
    expect(keys(failing(`${long}1`))).not.toEqual(keys(failing(`${long}2`)));
  });

  describe("what a run says of itself", () => {
    const ran = (state: RoutineRunState, more: Partial<RoutineRun> = {}) => ({ chat_id: "run", trigger: "schedule", started_at: "2026-12-27T14:00:00Z", state, ...more }) as RoutineRun;
    const after = (state: RoutineRunState, more: Partial<RoutineRun> = {}, given: Given = {}, about: Partial<RoutineInfo> = {}) =>
      items({ workspaces: [ws("a", { unread: true })], chats: [chat("run", "a")], ...given, routines: [routine("r", "a", { last_run: ran(state, more), ...about })] });

    test("blocked, it waits for the user with its reason, until it runs again", () => {
      const blocked = { summary: "The tickets cannot be read.", said_at: "2026-12-27T14:05:00Z" };
      const [item, ...rest] = after("blocked", blocked);
      expect(item).toMatchObject({ kind: "blocked", key: "blocked:run", chat: "run", error: blocked.summary, at: blocked.said_at, routine: { id: "r" } });
      expect(groupOf(item!)).toBe("waiting");
      expect(rest).toEqual([]);
      // Seen, it is still blocked. What another conversation asks waits beside it; what one did before is no news.
      expect(keys(after("blocked", blocked, { workspaces: [ws("a")] }))).toEqual(["blocked:run"]);
      const seen_at = "2026-12-27T14:30:00Z";
      const others = [chat("old", "a", { last_activity_at: "2026-12-26T10:00:00Z" }), chat("asks", "a", { status: "needs_input", last_activity_at: "2026-12-27T14:40:00Z" })];
      const asked = { workspaces: [ws("a", { unread: true, activity: "needs_input", seen_at })], chats: [chat("run", "a"), ...others] };
      expect(keys(after("blocked", blocked, asked))).toEqual(["request:asks", "blocked:run"]);
      expect(keys(after("done"))).toEqual(["finished:a"]);
      // Paused because of it, it is dealt with, but not one the user started since.
      expect(after("blocked", blocked, {}, { state: "paused" })).toEqual([]);
      expect(keys(after("blocked", { ...blocked, trigger: "manual" }, {}, { state: "paused" }))).toEqual(["blocked:run"]);
    });

    test("started again soon, it is not told as stopped, but what another conversation did since is", () => {
      const stopped = chat("run", "a", { status: "error" });
      expect(after("retries", {}, { chats: [stopped] })).toEqual([]);
      expect(after("retries", {}, { workspaces: [ws("a", { unread: true, activity: "error" })], chats: [] })).toEqual([]);
      expect(keys(after("retries", {}, { chats: [stopped, chat("writer", "a")] }))).toEqual(["finished:a"]);
      const seen = { workspaces: [ws("a", { unread: true, seen_at: "2026-12-27T14:30:00Z" })], chats: [stopped, chat("writer", "a")] };
      expect(after("retries", {}, seen)).toEqual([]);
      expect(keys(after("failed", {}, { chats: [stopped] }))).toEqual(["failed:run"]);
    });

    test("done in part, or without a word, it is to look at as one that is done", () => {
      for (const state of ["done", "partial", "undeclared"] as const) {
        const [item, ...rest] = after(state);
        expect([item!.key, groupOf(item!), runOf(item!)?.state, rest.length]).toEqual(["finished:a", "look", state, 0]);
      }
      // Its last words are its own when the item is about it.
      expect(runOf(after("done", { chat_id: "another" })[0]!)).toBeNull();
    });

    test("a login is asked once for all the automations that go without it", () => {
      const aws = { name: "aws", label: "AWS (staging)" };
      const waits = (id: string, state: RoutineRunState, started_at: string) => routine(id, id, { last_run: ran(state, { chat_id: `run-${id}`, logins: [aws], started_at }) });
      const given = {
        workspaces: [ws("a", { unread: true }), ws("b", { unread: true }), ws("gone", { state: "archived" })],
        chats: [chat("run-a", "a"), chat("run-b", "b")],
        routines: [waits("a", "blocked", "2026-12-27T14:00:00Z"), waits("b", "partial", "2026-12-27T13:00:00Z"), waits("gone", "blocked", "2026-12-20T13:00:00Z")],
      };
      const [login, ...rest] = items(given);
      expect(login).toMatchObject({ kind: "login", login: aws, at: "2026-12-27T13:00:00Z", routines: [{ id: "a" }, { id: "b" }] });
      expect(groupOf(login!)).toBe("waiting");
      // The one blocked waits for nothing else; what the other one did is still to look at.
      expect(keys(rest)).toEqual(["finished:b"]);
      expect(filtersOf([login!, ...items({ workspaces: [ws("c", { activity: "needs_input" })] })])).toEqual(["agents", "automations"]);
      const inboxLater = [{ key: login!.key, at: login!.at, until: "2026-12-28T08:00:00Z" }];
      expect(keys(items({ ...given, inboxLater }))).toEqual(["finished:b"]);
    });
  });

  test("a review that could not start, once it is tried no more", () => {
    const reviews = { counted_week: null, subjects: [], not_started: { error: "The daily review for 2026-12-26 could not start: agent unavailable", at: "2026-12-27T10:00:00Z" } };
    expect(items({ reviews })).toMatchObject([{ kind: "review_start", at: "2026-12-27T10:00:00Z", error: "The daily review for 2026-12-26 could not start: agent unavailable" }]);
  });

  test("the automation a conversation belongs to is named", () => {
    const [item] = items({ workspaces: [ws("a", { activity: "needs_input" })], routines: [routine("r", "a")] });
    expect(item).toMatchObject({ kind: "request", routine: { id: "r" } });
  });
});

describe("a repo's setup that fails", () => {
  const setup = (repo: string, more: Partial<FailedSetup> = {}): FailedSetup => ({
    process_id: `${repo}-setup`,
    repo,
    command: "uv sync --frozen",
    exit_code: 2,
    started_at: "2026-12-27T13:59:46Z",
    ended_at: "2026-12-27T14:00:00Z",
    tail: ["error: too old"],
    retrying: false,
    ...more,
  });
  const at = (ended_at: string) => ({ ended_at });

  test("is one line for the repo, about the last workspace of all it failed in", () => {
    const list = items({
      workspaces: [
        ws("first", { failed_setups: [setup("api", at("2026-12-27T10:00:00Z"))] }),
        ws("last", { failed_setups: [setup("api"), setup("web", at("2026-12-27T09:00:00Z"))] }),
        ws("middle", { failed_setups: [setup("api", at("2026-12-27T12:00:00Z"))] }),
        ws("fine"),
      ],
    });
    expect(list).toMatchObject([
      { kind: "setup", setup: { repo: "api" }, last: { id: "last" }, workspaces: 3, at: "2026-12-27T14:00:00Z" },
      { kind: "setup", setup: { repo: "web" }, last: { id: "last" }, workspaces: 1 },
    ]);
    expect(list.map(groupOf)).toEqual(["waiting", "waiting"]);
  });

  test("is about no workspace put away, nor one where an agent works: it may be at it", () => {
    const failed_setups = [setup("api")];
    expect(items({ workspaces: [ws("a", { state: "archiving", failed_setups }), ws("b", { activity: "working", failed_setups }), ws("c", { running_tasks: 1, failed_setups })] })).toEqual([]);
    const older = ws("older", { failed_setups: [setup("api", at("2026-12-27T10:00:00Z"))] });
    expect(items({ workspaces: [ws("b", { activity: "working", failed_setups }), older] })).toMatchObject([{ last: { id: "older" }, workspaces: 2 }]);
  });

  test("put off, stays away while it fails the same way, however many workspaces more; another failure is news", () => {
    const [item] = items({ workspaces: [ws("a", { failed_setups: [setup("api")] })] });
    const inboxLater = [{ key: item!.key, at: eventOf(item!), until: "2026-12-28T08:00:00Z" }];
    const next = (more: Partial<FailedSetup>) => items({ workspaces: [ws("a", { failed_setups: [setup("api")] }), ws("b", { failed_setups: [setup("api", { ended_at: "2026-12-27T14:50:00Z", ...more })] })], inboxLater });
    expect(next({})).toEqual([]);
    expect(next({ exit_code: 1 })).toMatchObject([{ setup: { exit_code: 1 } }]);
    expect(next({ command: "uv sync" })).toHaveLength(1);
    // Back at its moment.
    expect(items({ workspaces: [ws("a", { failed_setups: [setup("api")] })], inboxLater }, new Date("2026-12-28T08:00:00Z"))).toHaveLength(1);
  });

  test("goes with the agents' items, and is no conversation to answer", () => {
    const [item] = items({ workspaces: [ws("a", { failed_setups: [setup("api")] })] });
    expect("workspace" in item!).toBe(false);
    expect(filtersOf([item!, ...items({ mentions: [mention("m")] })])).toEqual(["agents", "team"]);
    expect(canPutOff(item!)).toBe(true);
  });
});

describe("what is done and not looked at", () => {
  test("one per workspace, about its latest conversation", () => {
    const list = items({
      workspaces: [ws("a", { unread: true })],
      chats: [chat("old", "a", { last_activity_at: "2026-12-26T10:00:00Z" }), chat("new", "a"), chat("closed", "a", { closed: true, last_activity_at: "2026-12-27T14:59:00Z" })],
    });
    expect(list).toMatchObject([{ kind: "finished", key: "finished:a", chat: "new", at: "2026-12-27T14:00:00Z" }]);
  });

  test("not while it works again, nor while a subagent goes on", () => {
    expect(items({ workspaces: [ws("a", { unread: true, activity: "working" }), ws("b", { unread: true, running_tasks: 1 })] })).toEqual([]);
  });

  test("not a review's report, nor a fix prepared for a subject still to decide", () => {
    const reviews = { counted_week: "2026-12-20", subjects: [subject("s", { code_fix: { workspace_id: "fix" } as never })] };
    const list = items({
      workspaces: [ws("daily", { unread: true, daily_review_date: "2026-12-26" }), ws("failed", { unread: true, activity: "error", daily_review_date: "2026-12-25" }), ws("fix", { unread: true })],
      reviews,
    });
    expect(keys(list)).toEqual(["subject:s"]);
    // Decided, its workspace is an ordinary one again.
    const decided = { ...reviews, subjects: [{ ...reviews.subjects[0]!, state: "applied" as const }] };
    expect(keys(items({ workspaces: [ws("fix", { unread: true })], reviews: decided }))).toEqual(["finished:fix"]);
  });

  test("a question of a review still waits for its answer", () => {
    expect(keys(items({ workspaces: [ws("daily", { activity: "needs_input", unread: true, daily_review_date: "2026-12-26" })] }))).toEqual(["request:daily"]);
  });

  test("a mention not read, and nothing of an archived or unready workspace", () => {
    const list = items({
      workspaces: [ws("a", { state: "archived", unread: true, activity: "needs_input" }), ws("b", { state: "creating", unread: true })],
      mentions: [mention("m"), mention("read", { seen: true })],
    });
    expect(list).toMatchObject([{ key: "mention:m", at: "2026-12-27T13:00:00.000Z" }]);
    expect(groupOf(list[0]!)).toBe("look");
  });
});

test("each open proposal gets its own line at its first proposal time", () => {
  const subjects = [
    subject("a", { first_proposed: "2026-12-20T13:00:00Z" }), subject("b", { weight: { value: 80 } as never }), subject("c", { state: "declined" }),
    subject("d"), subject("e"), subject("f", { state: "later" }),
  ];
  const [item, ...rest] = items({ reviews: { counted_week: "2026-12-20", subjects } });
  expect(item).toMatchObject({ kind: "subject", key: "subject:b" });
  expect(item!.at).toBe("2026-12-19T13:00:00Z");
  expect(items({ reviews: { counted_week: "2026-12-27", subjects: [subject("b")] },
    inboxLater: [{ key: "subject:b", at: item!.at, until: "2027-01-03T13:00:00Z" }] })).toEqual([]);
  expect(keys(rest)).toEqual(["subject:a", "subject:d", "subject:e"]);
  expect(items({ reviews: { counted_week: "2026-12-20", subjects: [subject("c", { state: "applied" })] } })).toEqual([]);
});

test("the groups in order, the newest first in each", () => {
  const list = items({
    workspaces: [ws("done", { unread: true }), ws("asks", { activity: "needs_input" }), ws("asked", { activity: "needs_input" })],
    chats: [chat("d", "done"), chat("1", "asks", { status: "needs_input" }), chat("0", "asked", { status: "needs_input", last_activity_at: "2026-12-27T09:00:00Z" })],
    reviews: { counted_week: "2026-12-20", subjects: [subject("s")] },
    mentions: [mention("m")],
  });
  expect(keys(list)).toEqual(["request:1", "request:0", "subject:s", "finished:done", "mention:m"]);
});

describe("Later", () => {
  const given: Given = { workspaces: [ws("a", { unread: true })], chats: [chat("one", "a")] };
  const later = (more: Partial<InboxLater> = {}): InboxLater => ({ key: "finished:a", at: "2026-12-27T14:00:00Z", until: "2026-12-28T08:00:00Z", ...more });

  test("Later keeps an item out of the count until it returns or changes", () => {
    const entry = later({ until: new Date(Date.now() + 60_000).toISOString() });
    const data = source({ ...given, inboxLater: [entry] });
    const before = new Date(Date.parse(entry.until) - 1);
    expect(laterItems(data, before)).toMatchObject([{ item: { key: entry.key }, entry }]);
    expect(inboxItems(data, before)).toEqual([]);
    expect(inboxCount(data)).toBe(0);
    const due = new Date(entry.until);
    expect(laterItems(data, due)).toEqual([]);
    expect(keys(inboxItems(data, due))).toEqual([entry.key]);
    const changed = source({ ...given, inboxLater: [later({ at: "2026-12-27T13:00:00Z" })] });
    expect(laterItems(changed, NOW)).toEqual([]);
    expect(keys(inboxItems(changed, NOW))).toEqual([entry.key]);
  });

  test("Later waits for the chats and leaves out what was settled, closed or archived", () => {
    const inboxLater = [later(), later({ key: "reminder:a:one", at: null })];
    expect(laterItems(source({ workspaces: given.workspaces, inboxLater }), NOW)).toEqual([]);
    expect(laterItems(source({ ...given, inboxLater }), NOW)).toHaveLength(2);
    for (const data of [
      source({ ...given, workspaces: [ws("a")], inboxLater: [later()] }),
      source({ ...given, chats: [chat("one", "a", { closed: true })], inboxLater }),
      source({ ...given, workspaces: [ws("a", { state: "archived" })], inboxLater }),
    ]) {
      expect(laterItems(data, NOW)).toEqual([]);
      expect(inboxItems(data, NOW)).toEqual([]);
    }
  });

  test("Later orders reminders and postponed items together even when the conversation already waits", () => {
    const data = source({
      workspaces: [ws("a", { unread: true }), ws("b"), ws("c", { unread: true })],
      chats: [chat("one", "a"), chat("two", "b"), chat("three", "c")],
      inboxLater: [later(), later({ key: "reminder:b", at: null, until: "2026-12-27T18:00:00Z" }), later({ key: "reminder:c:three", at: null, until: "2026-12-27T16:00:00Z" })],
    });
    expect(laterItems(data, NOW).map(({ item }) => item.key)).toEqual(["reminder:c:three", "reminder:b", "finished:a"]);
    expect(keys(inboxItems(data, NOW))).toEqual(["finished:c"]);
  });

  test("leaves the list until its moment", () => {
    expect(items({ ...given, inboxLater: [later()] })).toEqual([]);
    expect(keys(items({ ...given, inboxLater: [later()] }, new Date("2026-12-28T08:00:00Z")))).toEqual(["finished:a"]);
    expect(keys(items({ ...given, inboxLater: [later({ key: "finished:b" })] }))).toEqual(["finished:a"]);
  });

  test("something new brings it back at once", () => {
    expect(keys(items({ ...given, inboxLater: [later({ at: "2026-12-27T13:59:59.000Z" })] }))).toEqual(["finished:a"]);
    // The same moment written another way is not news.
    expect(items({ ...given, inboxLater: [later({ at: "2026-12-27T14:00:00.000Z" })] })).toEqual([]);
    expect(items({ ...given, inboxLater: [later({ at: null })] })).toEqual([]);
  });

  test("back at its moment, it says so and goes on top, until something new happens to it", () => {
    const back = later();
    const list = (inboxLater: InboxLater[], now = new Date("2026-12-28T08:00:00Z")) =>
      items({ workspaces: [...given.workspaces!, ws("b", { unread: true })], chats: [...given.chats!, chat("two", "b", { last_activity_at: "2026-12-28T07:00:00Z" })], inboxLater }, now);
    expect(list([back]).map(({ key, reminder }) => [key, reminder])).toEqual([["finished:a", back], ["finished:b", undefined]]);
    // Told late, by a daemon that was stopped or a Mac that slept; or to a phone whose clock is late.
    for (const now of ["2026-12-28T12:00:00Z", "2026-12-28T07:59:50Z"]) {
      expect(keys(list([{ ...back, came_at: "2026-12-28T10:00:00Z" }], new Date(now)))).toEqual(["finished:a", "finished:b"]);
    }
    expect(list([{ ...back, at: "2026-12-27T13:00:00Z" }]).map(({ key, reminder }) => [key, reminder])).toEqual([["finished:b", undefined], ["finished:a", undefined]]);
  });

  test("the choices, each at its moment", () => {
    // A Sunday: Monday is tomorrow, once is enough.
    expect(laterChoices(new Date(2026, 11, 27, 20, 10))).toEqual([
      { choice: "30m", at: new Date(2026, 11, 27, 20, 40) },
      { choice: "1h", at: new Date(2026, 11, 27, 21, 10) },
      { choice: "3h", at: new Date(2026, 11, 27, 23, 10) },
      { choice: "tomorrow", at: new Date(2026, 11, 28, 9) },
    ]);
    const monday = (now: Date) => laterChoices(now).find(({ choice }) => choice === "monday")?.at;
    expect(monday(new Date(2026, 11, 28, 8))).toEqual(new Date(2027, 0, 4, 9));
    expect(monday(new Date(2026, 11, 29, 8))).toEqual(new Date(2027, 0, 4, 9));
    expect(monday(new Date(2027, 0, 2, 23))).toEqual(new Date(2027, 0, 4, 9));
    expect(laterUntil(new Date(2026, 11, 31, 23, 30))).toEqual(new Date(2027, 0, 1, 9));
  });

  test("in the night, the morning to come is the day's own", () => {
    expect(laterUntil(new Date(2026, 11, 29, 0, 5))).toEqual(new Date(2026, 11, 29, 9));
    expect(laterUntil(new Date(2026, 11, 29, 4, 59))).toEqual(new Date(2026, 11, 29, 9));
    expect(laterUntil(new Date(2026, 11, 29, 5))).toEqual(new Date(2026, 11, 30, 9));
    // Sunday, at two: this morning, then Monday, which is not it.
    const days = (now: Date) => laterChoices(now).slice(3).map(({ choice, at }) => [choice, at.getDate()]);
    expect(days(new Date(2026, 11, 27, 2))).toEqual([["tomorrow", 27], ["monday", 28]]);
    expect(days(new Date(2026, 11, 28, 2))).toEqual([["tomorrow", 28], ["monday", 4]]);
  });

  test("tomorrow at nine stays nine as the clocks change", () => {
    const zone = process.env.TZ;
    process.env.TZ = "Europe/Paris";
    try {
      const tomorrow = (now: Date) => laterUntil(now).toISOString();
      expect(tomorrow(new Date("2027-03-27T20:00:00Z"))).toBe("2027-03-28T07:00:00.000Z");
      expect(tomorrow(new Date("2027-10-30T20:00:00Z"))).toBe("2027-10-31T08:00:00.000Z");
      // Three hours are three hours, whatever the clock says.
      expect(laterChoices(new Date("2027-03-28T00:30:00Z"))[2]!.at.toISOString()).toBe("2027-03-28T03:30:00.000Z");
    } finally {
      process.env.TZ = zone ?? "UTC";
    }
  });
});

describe("a reminder of a conversation", () => {
  const at = "2026-12-27T14:30:00Z";
  const reminder = (key: string, until = at): InboxLater => ({ key, at: null, until });
  const quiet: Given = { workspaces: [ws("a")], chats: [chat("one", "a", { last_activity_at: "2026-12-27T09:00:00Z" }), chat("two", "a")] };

  test("comes at its moment though nothing waits, about its conversation or the workspace's latest", () => {
    const kept = [reminder("reminder:a:one"), reminder("reminder:a", "2026-12-27T15:00:01Z")];
    const list = items({ ...quiet, inboxLater: kept });
    expect(list).toMatchObject([{ kind: "reminder", key: "reminder:a:one", chat: "one", at: "2026-12-27T09:00:00Z", reminder: kept[0] }]);
    expect(list.map(groupOf)).toEqual(["look"]);
    expect(list.every(canPutOff)).toBe(true);
    expect(items({ ...quiet, inboxLater: [reminder("reminder:a")] })).toMatchObject([{ kind: "reminder", chat: "two" }]);
    // The automation it belongs to is named, as for what else its workspace says.
    expect(items({ ...quiet, routines: [routine("r", "a")], inboxLater: [reminder("reminder:a")] })).toMatchObject([{ routine: { id: "r" } }]);
  });

  test("shows before its conversation is read, not once that is put away", () => {
    const inboxLater = [reminder("reminder:a:one")];
    expect(items({ workspaces: [ws("a")], inboxLater })).toMatchObject([{ kind: "reminder", chat: "one", at: null }]);
    expect(items({ workspaces: [ws("a", { state: "archived" })], chats: quiet.chats, inboxLater })).toEqual([]);
    expect(items({ workspaces: [ws("a")], chats: [chat("one", "a", { closed: true })], inboxLater })).toEqual([]);
    expect(items({ workspaces: [ws("a")], chats: [chat("two", "a")], inboxLater })).toEqual([]);
    expect(items({ inboxLater })).toEqual([]);
  });

  test("marks what waits in that conversation rather than add a line to it", () => {
    const asks = chat("one", "a", { status: "needs_input" });
    const inboxLater = [reminder("reminder:a:one")];
    const [item, ...rest] = items({ workspaces: [ws("a", { activity: "needs_input" })], chats: [asks], inboxLater });
    expect(item).toMatchObject({ key: "request:one", reminder: inboxLater[0] });
    expect(rest).toEqual([]);
    expect(items({ workspaces: [ws("a", { unread: true })], chats: quiet.chats, inboxLater: [reminder("reminder:a")] })).toMatchObject([{ key: "finished:a", reminder: { key: "reminder:a" } }]);
    // A change its run proposes is about that conversation too.
    const proposal = { id: "p", chat_id: "two", created_at: "2026-12-27T09:04:00Z" } as RoutineProposal;
    for (const key of ["reminder:a", "reminder:a:two"]) {
      const proposed = items({ ...quiet, routines: [routine("r", "a", { proposal })], inboxLater: [reminder(key)] });
      expect(proposed).toMatchObject([{ key: "proposal:p", reminder: { key } }]);
    }
    // Another conversation of the workspace is another line.
    expect(keys(items({ workspaces: [ws("a", { unread: true })], chats: quiet.chats, inboxLater }))).toEqual(["reminder:a:one", "finished:a"]);
  });

  test("the last thing asked about a conversation holds", () => {
    const given: Given = { workspaces: [ws("a", { unread: true })], chats: [chat("two", "a")] };
    const away: InboxLater = { key: "finished:a", at: "2026-12-27T14:00:00Z", until: "2026-12-28T08:00:00Z" };
    const back = reminder("reminder:a");
    expect(items({ ...given, inboxLater: [away, back] })).toMatchObject([{ key: "finished:a", reminder: back }]);
    expect(items({ ...given, inboxLater: [back, away] })).toEqual([]);
    // Both came: it is back for the last one, which is what the user is told of.
    const came = { ...away, until: "2026-12-27T14:10:00Z" };
    expect(items({ ...given, inboxLater: [came, back] })).toMatchObject([{ key: "finished:a", reminder: back }]);
    expect(items({ ...given, inboxLater: [back, came] })).toMatchObject([{ key: "finished:a", reminder: came }]);
    expect(items({ ...given, inboxLater: [came, reminder("reminder:a", "2026-12-28T08:00:00Z")] })).toMatchObject([{ key: "finished:a", reminder: came }]);
  });

  test("two of one conversation, from its tab and from its workspace, each come at their moment, on one line", () => {
    const tab = reminder("reminder:a:two", "2026-12-27T14:10:00Z");
    const workspace = reminder("reminder:a", "2026-12-27T14:30:00Z");
    for (const inboxLater of [[tab, workspace], [workspace, tab]]) {
      const told = (now: string) => items({ ...quiet, inboxLater }, new Date(now)).map((item) => item.reminder);
      expect([told("2026-12-27T14:20:00Z"), told("2026-12-27T14:40:00Z")]).toEqual([[tab], [workspace]]);
    }
  });

  test("says what it is about in its key", () => {
    expect(["reminder:a", "reminder:a:one", "finished:a"].map(remindedOf)).toEqual([{ workspace: "a", chat: null }, { workspace: "a", chat: "one" }, null]);
    expect([reminderKey("a"), reminderKey("a", "one")]).toEqual(["reminder:a", "reminder:a:one"]);
  });
});

test("minutes in words", () => {
  expect([0, 45, 60, 110, 180.4].map(minutesText)).toEqual(["0 min", "45 min", "1 h", "1 h 50 min", "3 h"]);
});

test("filters only when the items are of several kinds", () => {
  const asks = ws("a", { activity: "needs_input" });
  expect(filtersOf(items({ workspaces: [asks, ws("b", { unread: true })] }))).toEqual([]);
  expect(filtersOf(items({ workspaces: [asks], mentions: [mention("m")] }))).toEqual(["agents", "team"]);
  // A conversation of an automation is the automation's.
  expect(filtersOf(items({ workspaces: [asks, ws("b", { activity: "needs_input" })], routines: [routine("r", "a")] }))).toEqual(["agents", "automations"]);
});

test("dealing with an item leads to the one that took its place", () => {
  const chats = ["1", "2", "3"].map((id) => chat(id, "a", { status: "needs_input", last_activity_at: `2026-12-27T14:0${9 - Number(id)}:00Z` }));
  const list = items({ workspaces: [ws("a", { activity: "needs_input" })], chats });
  const [a, b, c] = list as [InboxItem, InboxItem, InboxItem];
  expect(list.map((item) => item.key)).toEqual(["request:1", "request:2", "request:3"]);
  expect(shownItem(list, b, 0, false)).toBe(b);
  expect(shownItem([a, c], b, 1, false)).toBe(c);
  expect(shownItem([a], c, 2, false)).toBe(a);
  expect(shownItem(list, null, 0, false)).toBe(a);
  expect(shownItem([], a, 0, false)).toBeNull();
  // While the user writes in it, it stays; what its conversation waits for next takes over.
  expect(shownItem([a, c], b, 1, true)).toBe(b);
  const done = { ...b, key: "finished:a", kind: "finished" } as InboxItem;
  expect(shownItem([a, c, done], b, 1, true)).toBe(done);
  expect(shownItem([a, c, done], b, 1, false)).toBe(done);
  // The same item may tell of another conversation of its workspace: not where the user writes.
  const other = { ...done, chat: "4" } as InboxItem;
  expect(shownItem([a, other], done, 1, true)).toBe(done);
  expect(shownItem([a, other], done, 0, false)).toBe(other);
});

describe("a change an automation proposes", () => {
  const what = { title: "An order opens without being logged in.", evidence: "A test.", impact: "The address.", change: "10 lines.", question: "Is it a real flaw?" };
  const hunt = routine("r", "a", { proposal: { id: "p", chat_id: "run", created_at: "2026-12-27T09:04:00Z", what } });
  const run = [chat("run", "a", { last_activity_at: "2026-12-27T09:05:00Z" })];

  test("is to decide, and its run is not to look at beside it", () => {
    const list = items({ workspaces: [ws("a", { unread: true })], chats: run, routines: [hunt] });
    expect(list).toMatchObject([{ kind: "proposal", key: "proposal:p", at: "2026-12-27T09:04:00Z" }]);
    expect(list.map(groupOf)).toEqual(["decide"]);
    expect(filtersOf([...list, ...items({ workspaces: [ws("b", { unread: true })] })])).toEqual(["agents", "automations"]);
    // A question its run asks waits as any other.
    const asks = [chat("run", "a", { status: "needs_input" })];
    expect(keys(items({ workspaces: [ws("a", { activity: "needs_input" })], chats: asks, routines: [hunt] }))).toEqual(["request:run", "proposal:p"]);
    // Archived, its workspace runs nothing, and nothing could be made of an answer.
    expect(items({ workspaces: [ws("a", { state: "archived" })], chats: run, routines: [hunt] })).toEqual([]);
    // Answered, the run's result is to look at again.
    expect(keys(items({ workspaces: [ws("a", { unread: true })], chats: run, routines: [routine("r", "a")] }))).toEqual(["finished:a"]);
  });
});

describe("the Dock", () => {
  const on = { badge: true, count: true };
  const place = { share_id: "s", thread: "t" };
  const dock = (given: Given) => dockLabel(inboxCount(source(given)), on);

  test("says the number of the Inbox, whatever waits there", () => {
    const given = {
      workspaces: [ws("asks", { activity: "needs_input", unread: true }), ws("done", { unread: true }), ws("quiet")],
      chats: [chat("1", "asks", { status: "needs_input" }), chat("2", "asks", { status: "needs_input" }), chat("3", "done")],
      reviews: { counted_week: "2026-12-20", subjects: [subject("s"), subject("t")] },
      mentions: [mention("m", place), mention("n", { ...place, chat: "1" })],
      inboxLater: [{ key: "reminder:quiet", at: null, until: "2026-12-27T14:30:00Z" }],
    };
    expect(items(given)).toHaveLength(8);
    expect(dock(given)).toBe("8");
  });

  test("nothing for what the Inbox does not show: a review's report, what was put off", () => {
    expect(dock({ workspaces: [ws("daily", { unread: true, daily_review_date: "2026-12-26" })] })).toBeUndefined();
    const later = [{ key: "finished:a", at: null, until: new Date(Date.now() + 60_000).toISOString() }];
    expect(dock({ workspaces: [ws("a", { unread: true })], inboxLater: later })).toBeUndefined();
  });

  test("a dot for who wants no number, nothing for who wants no badge", () => {
    expect(dockLabel(3, { badge: true, count: false })).toBe("•");
    expect(dockLabel(3, { badge: false, count: true })).toBeUndefined();
  });
});
