import { expect, setSystemTime } from "bun:test";
import type { ChatInfo, DailyReviewSettings, ReviewsInfo, RoutineFindInfo, RoutineInfo, WaitResult } from "@chauffeur/protocol";
import { act } from "react";
import { automationDaemon, chatOf, routineOf, workspaceOf } from "@/test/automationDaemon";
import { cornersOf, deferred, domTest } from "@/test/dom";

const page = async () => (await import("./AutomationsPage")).AutomationsPage;
const row = (name: string) => document.querySelector<HTMLElement>(`[data-automation="${name}"]`)!;
const names = () => [...document.querySelectorAll("[data-automation]")].map((one) => one.getAttribute("data-automation"));
const result = (name: string) => row(name).querySelector('[data-testid="last-result"]')!.textContent;
const toggle = (name: string) => row(name).querySelector<HTMLButtonElement>('[role="switch"]')!;
const tap = (element: HTMLElement | null | undefined) => act(async () => element!.click());
const last_run = (chat_id: string): RoutineInfo["last_run"] => ({ chat_id, version: 1, trigger: "schedule", started_at: new Date(2026, 11, 20, 6).toISOString(), status: "idle", closed: false });
const review: DailyReviewSettings = { enabled: true, agent: "codex", model: "gpt", wake: true };
const reviews = (open: number) => ({ counted_week: "2026-12-20", next_weekly: new Date(2027, 0, 3, 18).toISOString(), subjects: Array.from({ length: open }, () => ({ state: "open" })) }) as unknown as ReviewsInfo;

/** What the daemon answers of a conversation. */
const said = (last_text: string, chat: ChatInfo) => ({ last_text, open_requests: [], chats: [chat] }) as unknown as WaitResult;

domTest("the list says when each one runs, what its last run gave, and when the next one is", import.meta.path, async ({ render, until }) => {
  // The day before one, its row says "Tomorrow" instead of its date.
  setSystemTime(new Date(2026, 11, 28, 9));
  const daemon: Record<string, ChatInfo> = {
    d: chatOf("d", "Digest-ws"),
    t: chatOf("t", "Triage-ws", { status: "needs_input" }),
    a: chatOf("a", "Audit-ws", { last_turn_error: "529 the service is overloaded" }),
  };
  const { asked, useApp } = await automationDaemon({
    routines: [
      routineOf("Digest", { last_run: last_run("d"), next_run_at: new Date(2027, 0, 4, 6).toISOString(), spec: { prompt: "# Goal\n\nSum up the **new errors**.", schedule: { days: ["mon"], times: ["06:00"] } } }),
      routineOf("Triage", { last_run: last_run("t"), state: "paused" }),
      routineOf("Audit", { last_run: last_run("a") }),
      routineOf("Changelog", { state: "draft", spec: { schedule: { days: [], times: [] } } }),
    ],
    chats: [daemon.t!],
    answer: (method, { workspace }: { workspace: string }) => (method === "workspace.wait" ? said("## Night\n\n**Two** new errors, both in checkout.", daemon[workspace]!) : undefined),
  });
  const Page = await page();
  await render(<Page />);
  await until(() => result("Digest")!.includes("Two new errors"));
  expect(names()).toEqual(["Weekly review", "Digest", "Triage", "Audit", "Changelog"]);
  expect(result("Digest")).toBe("Two new errors, both in checkout.Sun 20 Dec, 06:00");
  expect(row("Digest").textContent).toContain("Sum up the new errors.");
  expect(row("Digest").textContent).toContain("Mon at 06:00");
  expect(row("Digest").textContent).toContain("Mon 4 Jan, 06:00");
  expect(result("Triage")).toStartWith("Waits for your answer");
  // Its conversation was not known: read with what it said.
  expect(result("Audit")).toStartWith("Failed: 529 the service is overloaded");
  expect(result("Changelog")).toBe("Never runTry it by hand first");
  expect(row("Changelog").textContent).toContain("Draft");
  expect(["Digest", "Triage", "Changelog"].map((name) => toggle(name).getAttribute("aria-checked"))).toEqual(["true", "false", "false"]);
  // Each one is read once, until it says something new.
  await act(async () => useApp.setState((s) => ({ routines: { ...s.routines } })));
  expect(asked("workspace.wait")).toHaveLength(3);
  daemon.d = { ...daemon.d!, last_activity_at: "2026-12-21T05:00:00Z" };
  await act(async () => useApp.setState((s) => ({ chats: { ...s.chats, d: daemon.d! } })));
  expect(asked("workspace.wait")).toHaveLength(4);
});

domTest("what the runs did while the app was disconnected is read once it is back, over what was known before", import.meta.path, async ({ render, until }) => {
  const working = chatOf("d", "Digest-ws", { status: "working" });
  // Its turn is over, a background subagent still works.
  const background = chatOf("a", "Audit-ws", { running_tasks: 1 });
  let answers: Record<string, WaitResult | Promise<WaitResult>> = { d: said("Reading the errors.", working), a: said("Looking.", background) };
  const { cut } = await automationDaemon({
    routines: [routineOf("Digest", { last_run: last_run("d") }), routineOf("Audit", { last_run: last_run("a") })],
    chats: [working, background],
    answer: (method, { workspace }: { workspace: string }) => (method === "workspace.wait" ? answers[workspace] : undefined),
  });
  const Page = await page();
  await render(<Page />);
  const results = () => ["Digest", "Audit"].map((name) => result(name)!.replace(/Sun 20 Dec, 06:00$/, ""));
  expect(results()).toEqual(["Running", "Running"]);
  const digest = said("Two new errors.", { ...working, status: "idle", last_activity_at: "2026-12-10T09:30:00Z" });
  await cut(() => {
    answers = {
      d: digest,
      // Lost with the daemon's own restart: nothing new was written in it.
      a: said("Looking.", { ...background, running_tasks: 0 }),
    };
  });
  await until(() => results().join() === "Two new errors.,Looking.");
  // Not displayed meanwhile, the list does not come back on what it knew.
  await render(null);
  await cut(() => {
    answers.a = said("Nothing found.", { ...background, running_tasks: 0, last_activity_at: "2026-12-10T10:00:00Z" });
  });
  await render(<Page />);
  await until(() => results().join() === "Two new errors.,Nothing found.");
  // Left before the answer came, it asks again.
  const late = deferred<WaitResult>();
  await cut(() => {
    answers.d = late.promise;
  });
  await render(null);
  await act(async () => late.resolve(digest));
  answers.d = said("Three new errors.", digest.chats[0]!);
  await render(<Page />);
  await until(() => results().join() === "Three new errors.,Nothing found.");
});

domTest("news of a run heard while it is read again are newer than the answer", import.meta.path, async ({ render }) => {
  const working = chatOf("d", "Digest-ws", { status: "working" });
  let answer: WaitResult | Promise<WaitResult> = said("Reading the errors.", working);
  const { cut, useApp } = await automationDaemon({ routines: [routineOf("Digest", { last_run: last_run("d") })], chats: [working], answer: (method) => (method === "workspace.wait" ? answer : undefined) });
  const Page = await page();
  await render(<Page />);
  const late = deferred<WaitResult>();
  await cut(() => {
    answer = late.promise;
  });
  await act(async () => useApp.setState({ chats: { d: { ...working, status: "needs_input" } } }));
  await act(async () => late.resolve(said("Reading the errors.", working)));
  expect(result("Digest")).toStartWith("Waits for your answer");
});

domTest("a row opens its automation, and the weekly review's opens Reviews", import.meta.path, async ({ render }) => {
  const { useApp } = await automationDaemon({ routines: [routineOf("Digest")] });
  const Page = await page();
  await render(<Page />);
  await tap(row("Digest").querySelector("button"));
  expect(useApp.getState()).toMatchObject({ page: "automations", automation: "Digest" });
  expect(document.querySelector('[data-testid="automation-detail"] h1')!.textContent).toBe("Digest");
  await tap(document.querySelector<HTMLElement>('[data-testid="back-to-automations"]'));
  await tap(row("Weekly review").querySelector("button"));
  expect(useApp.getState().page).toBe("reviews");
});

domTest("the outline of the last automation follows the bottom corners of the list", import.meta.path, async ({ render }) => {
  await automationDaemon({ routines: [routineOf("Digest")] });
  const Page = await page();
  await render(<Page />);
  // Above them, the columns' names take the top ones.
  expect(names().map((name) => cornersOf(row(name!)))).toEqual([[], ["bottom"]]);
  expect(names().every((name) => row(name!).querySelector("button")!.className.includes("group-last/row:after:rounded-b-[7px]"))).toBe(true);
});

domTest("the field starts an automation from what it says, and Find says how many suggestions wait", import.meta.path, async ({ render, click, fill }) => {
  const find = { running: null, suggestions: [{ state: "new" }, { state: "later" }] } as unknown as RoutineFindInfo;
  const { useApp } = await automationDaemon({ state: { routineFind: find } });
  const Page = await page();
  await render(<Page />);
  await fill('[data-testid="describe-automation"]', " Sort the new tickets every morning ");
  await click('[data-testid="create-automation"]');
  expect(useApp.getState()).toMatchObject({ newRoutineShown: true, newRoutinePrefill: "Sort the new tickets every morning" });
  const link = document.querySelector('[data-testid="find-automations"]')!;
  expect(link.textContent).toBe("Find some in my recent work2 suggestions");
  await click('[data-testid="find-automations"]');
  expect(useApp.getState().findRoutinesShown).toBe(true);
});

domTest("each one that could not run has a line that says why and opens it", import.meta.path, async ({ render }) => {
  const { useApp } = await automationDaemon({ routines: [routineOf("Digest"), routineOf("SEO report", { error: "log in to Search Console", last_run: null })] });
  const Page = await page();
  await render(<Page />);
  const alerts = [...document.querySelectorAll('[data-testid="trouble"]')];
  expect(alerts.map((one) => one.textContent)).toEqual(["SEO report could not run. Log in to Search ConsoleOpen"]);
  expect(result("SEO report")).toBe("Could not start");
  await tap(alerts[0]!.querySelector("button"));
  expect(useApp.getState().automation).toBe("SEO report");
});

domTest("a login that several go without is asked for once, and they are said to be blocked or done in part", import.meta.path, async ({ render, until }) => {
  const logins = [{ name: "aws", label: "AWS (staging)" }];
  const ran = (chat_id: string, more: object) => ({ ...last_run(chat_id)!, logins, ...more });
  const { asked, useApp } = await automationDaemon({
    routines: [
      routineOf("Digest", { last_run: last_run("d") }),
      routineOf("SEO report", { last_run: ran("s", { state: "blocked", summary: "The positions cannot be read." }) }),
      routineOf("Costs", { last_run: ran("c", { state: "partial", summary: "Two services of three." }) }),
    ],
    answer: (method) => (method === "session.login" ? { session: {}, url: null, output: "Enter the code WDJB-MJHT" } : method === "workspace.wait" ? said("", chatOf("d", "Digest-ws")) : undefined),
  });
  const Page = await page();
  await render(<Page />);
  const [login, ...others] = [...document.querySelectorAll('[data-testid="trouble"]')];
  expect(others).toEqual([]);
  expect(login!.textContent).toBe("AWS (staging) has expired. SEO report and Costs go without it and will finish once you have logged in.Log in");
  expect(result("SEO report")).toStartWith("Blocked: The positions cannot be read.");
  expect(result("Costs")).toStartWith("Partly done: Two services of three.");
  await tap(login!.querySelector("button"));
  expect(asked("session.login")).toEqual([{ workspace: "SEO report-ws", name: "aws", remote: false }]);
  // What its page asks for stays to be read.
  await until(() => !!document.querySelector('[data-testid="login-printed"]'));
  expect(document.querySelector('[data-testid="login-printed"]')!.textContent).toBe("Enter the code WDJB-MJHT");
  expect(login!.querySelector("button")!.textContent).toBe("Log in again");
  // Done, it is forgotten: the next time it expires is another login.
  const { routines } = useApp.getState();
  const without = Object.fromEntries(Object.entries(routines).map(([id, one]) => [id, { ...one, last_run: { ...one.last_run!, logins: undefined } }]));
  await act(async () => useApp.setState({ routines: without }));
  expect(document.querySelector('[data-testid="trouble"]')).toBeNull();
  await act(async () => useApp.setState({ routines }));
  expect(document.querySelector('[data-testid="trouble"]')!.querySelector("button")!.textContent).toBe("Log in");
  expect(document.querySelector('[data-testid="login-printed"]')).toBeNull();
});

domTest("the switch turns an automation on and off, and says why it could not", import.meta.path, async ({ render }) => {
  const digest = routineOf("Digest");
  let refuse = false;
  const { useToasts } = await import("@/state/toasts");
  const { asked, useApp } = await automationDaemon({
    routines: [digest, routineOf("Changelog", { state: "draft" })],
    answer: (method, { routine, active }: { routine: string; active: boolean }) => {
      if (method !== "routine.set_active") return;
      if (refuse) throw new Error("it has no schedule");
      return { ...useApp.getState().routines[routine]!, state: active ? "active" : "paused" };
    },
  });
  const Page = await page();
  await render(<Page />);
  await tap(toggle("Digest"));
  expect(toggle("Digest").getAttribute("aria-checked")).toBe("false");
  // The row did not open with it.
  expect(useApp.getState().automation).toBeNull();
  refuse = true;
  await tap(toggle("Changelog"));
  expect(toggle("Changelog").getAttribute("aria-checked")).toBe("false");
  expect(toggle("Changelog").disabled).toBe(false);
  expect(useToasts.getState().toasts.map((toast) => toast.message)).toEqual(["Could not activate Changelog: it has no schedule"]);
  expect(asked("routine.set_active")).toEqual([{ routine: "Digest", active: false }, { routine: "Changelog", active: true }]);
});

domTest("the weekly review says what is left to decide, and its switch is the one of Settings", import.meta.path, async ({ render, until }) => {
  // The day before one, its row says "Tomorrow" instead of its date.
  setSystemTime(new Date(2026, 11, 28, 9));
  let setting = { ...review, enabled: false };
  const { asked, useApp } = await automationDaemon({
    state: { dailyReview: setting },
    answer: (method, params: { daily_review: DailyReviewSettings }) => {
      if (method === "reviews.info") return { ...reviews(5), next_weekly: setting.enabled ? reviews(5).next_weekly : null };
      if (method === "settings.get") return { daily_review: setting };
      if (method !== "settings.set") return;
      setting = params.daily_review;
      return { daily_review: setting };
    },
  });
  const Page = await page();
  await render(<Page />);
  await until(() => result("Weekly review")!.includes("5 proposals to decide"));
  expect(asked("reviews.refresh")).toEqual([]);
  expect(row("Weekly review").textContent).toContain("Built in");
  expect(row("Weekly review").textContent).toContain("next: none");
  // Changed in another window, which this one has not heard of.
  setting = { ...setting, model: "another", wake: false };
  await tap(toggle("Weekly review"));
  // Only whether it is on changes.
  expect(asked("settings.set")).toEqual([{ daily_review: { ...review, model: "another", wake: false } }]);
  expect(toggle("Weekly review").getAttribute("aria-checked")).toBe("true");
  expect(useApp.getState().dailyReview).toEqual({ ...review, model: "another", wake: false });
  // The daemon says when it runs once it is on.
  await until(() => row("Weekly review").textContent!.includes("Sun 3 Jan, 18:00"));
  // Changed in Settings, it follows.
  await act(async () => useApp.setState({ dailyReview: { ...review, enabled: false } }));
  expect(toggle("Weekly review").getAttribute("aria-checked")).toBe("false");
  expect(row("Weekly review").textContent).toContain("next: none");
});

domTest("a review that waits for the user or works says so on the weekly review's line", import.meta.path, async ({ render }) => {
  const daily = workspaceOf("daily", { daily_review_date: "2026-12-26", activity: "working" });
  const { useApp } = await automationDaemon({ workspaces: [daily], answer: (method) => (method === "reviews.info" ? reviews(0) : undefined) });
  const Page = await page();
  await render(<Page />);
  expect(result("Weekly review")).toBe("Running");
  await act(async () => useApp.setState({ workspaces: { daily: { ...daily, activity: "needs_input" } } }));
  expect(result("Weekly review")).toBe("Waits for your answer");
});

domTest("nothing yet: a sentence, how to start, and the weekly review", import.meta.path, async ({ render }) => {
  const { useApp } = await automationDaemon({ state: { workspacesLoaded: false } });
  const Page = await page();
  await render(<Page />);
  // Not said before the automations are known.
  expect(document.body.textContent).not.toContain("No automation of yours yet");
  await act(async () => useApp.setState({ workspacesLoaded: true }));
  expect(document.body.textContent).toContain("No automation of yours yet");
  expect(document.querySelector('[data-testid="describe-automation"]')).not.toBeNull();
  expect(document.querySelector('[data-testid="find-automations"]')!.textContent).toBe("Find some in my recent work");
  expect(names()).toEqual(["Weekly review"]);
});
