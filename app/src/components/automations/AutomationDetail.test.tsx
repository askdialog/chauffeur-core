import { expect } from "bun:test";
import type { AgentModels, Board, BoardStep, BoardUpdateParams, ChatEvent, RoutineHistory, RoutineInfo, RoutineModel, RoutineRun, RoutineUpdateSettingsParams } from "@chauffeur/protocol";
import { act } from "react";
import { automationDaemon, chatOf, routineOf, workspaceOf } from "@/test/automationDaemon";
import { cornersOf, deferred, domTest } from "@/test/dom";
import { SETTLE_MS } from "../useSteadyPresses";

const routine = routineOf("Review");
const history: RoutineHistory = {
  runs: [],
  versions: [{ version: 2, file: "earlier TOML", created_at: routine.created_at }],
};
const body = () => document.body.textContent ?? "";
const file = () => document.querySelector("textarea")?.value;
/** The page of `routine`, shown as the app shows it. */
const detail = async () => {
  (await import("@/state/app")).useApp.setState({ automation: routine.id });
  return (await import("./AutomationDetail")).AutomationDetail;
};

domTest("notification edits preview a version and keep the draft after a failed save", import.meta.path, async ({ render, click, until }) => {
  const save = deferred<RoutineInfo>();
  const candidate = { ...routine, file: "preview TOML", spec: { ...routine.spec, notifications: "chat_open" as const } };
  let saves = 0;
  await automationDaemon({
    routines: [routine],
    history,
    answer: (method, params: { expected_version: number; preview?: boolean }) => {
      if (method !== "routine.update_settings") return;
      expect(params.expected_version).toBe(3);
      if (params.preview) return candidate;
      if (++saves === 1) throw new Error("disk full");
      return save.promise;
    },
  });
  const Detail = await detail();
  await render(<Detail routine={routine} />);
  expect(body()).toContain("Every 10 minutes");
  await click('[aria-label="Edit notifications"]');
  expect(body()).toContain("Notification examples");
  await click('input[value="chat_open"]');
  await until(() => file() === "preview TOML");
  expect(body()).toContain("No notification");
  await click('[data-testid="routine-save"]');
  await until(() => body().includes("disk full"));
  expect(file()).toBe(candidate.file);
  await click('[data-testid="routine-save"]');
  expect(body()).toContain("Saving…");
  const saved = { ...candidate, version: 4 };
  save.resolve(saved);
  await render(<Detail routine={saved} />);
  await until(() => body().includes("Saved as version 4."));
  expect(file()).toBe("preview TOML");
});

domTest("loading and partial history keep successful versions available for restoring", import.meta.path, async ({ render, click, until }) => {
  const response = deferred<RoutineHistory>();
  let attempts = 0;
  await automationDaemon({ routines: [routine], answer: (method) => (method === "routine.history" ? (++attempts === 1 ? response.promise : history) : undefined) });
  const Detail = await detail();
  await render(<Detail routine={routine} />);
  expect(body()).toContain("Loading the versions…");
  response.resolve({ ...history, runs_error: "unavailable" });
  await until(() => body().includes("Could not load the runs"));
  await click('[aria-label="Load version 2"]');
  expect(file()).toBe("earlier TOML");
  await click('[role="alert"] button');
  await until(() => body().includes("No run yet"));
  expect(file()).toBe("earlier TOML");
});

domTest("an external version invalidates the settings preview without replacing the edit", import.meta.path, async ({ render, fill, click, until }) => {
  await automationDaemon({ routines: [routine], history, answer: (method) => (method === "routine.update_settings" ? { ...routine, file: "every_minutes = 15" } : undefined) });
  const Detail = await detail();
  await render(<Detail routine={routine} />);
  await click('[aria-label="Edit schedule"]');
  await fill('[aria-label="Minutes between runs"]', "15");
  await until(() => file() === "every_minutes = 15");
  await render(<Detail routine={{ ...routine, version: 4 }} />);
  expect(body()).toContain("Version 4 was saved while you were editing");
  expect(document.querySelector<HTMLButtonElement>('[data-testid="routine-save"]')?.disabled).toBe(true);
  expect(document.querySelector<HTMLInputElement>('[aria-label="Minutes between runs"]')?.value).toBe("15");
});

domTest("changing the clock time previews the original weekday schedule and cancel restores the file", import.meta.path, async ({ render, fill, click, until }) => {
  const daily = routineOf("Review", { spec: { schedule: { days: ["mon", "fri"], times: ["08:00", "17:00"] } } });
  await automationDaemon({
    routines: [daily],
    history,
    answer: (method, params: { preview?: boolean; schedule?: RoutineInfo["spec"]["schedule"] }) => {
      if (method !== "routine.update_settings") return;
      expect(params.preview).toBe(true);
      expect(params.schedule).toEqual({ days: ["mon", "fri"], times: ["09:00", "17:00"] });
      return { ...daily, file: "edited local time", next_run_at: "2026-12-11T09:00:00Z" };
    },
  });
  const Detail = await detail();
  await render(<Detail routine={daily} />);
  await click('[aria-label="Edit schedule"]');
  await fill('[aria-label="Time 1"]', "09:00");
  await until(() => file() === "edited local time");
  await click('[aria-label="Cancel settings changes"]');
  expect(file()).toBe(routine.file);
  expect(document.querySelector<HTMLTextAreaElement>("textarea")?.readOnly).toBe(false);
});

domTest("a failed version lookup leaves the completed run visible until retry succeeds", import.meta.path, async ({ render, click, until }) => {
  const runs: RoutineHistory["runs"] = [
    { chat_id: "run", closed: false, status: "idle", trigger: "manual", version: 3, started_at: routine.created_at, last_text: "Review completed." },
  ];
  let attempts = 0;
  await automationDaemon({
    routines: [routine],
    answer: (method) => (method === "routine.history" ? (++attempts === 1 ? { runs, versions: [], versions_error: "disk offline" } : { ...history, runs }) : undefined),
  });
  const Detail = await detail();
  await render(<Detail routine={routine} />);
  await until(() => body().includes("Could not load the versions"));
  expect(body()).toContain("Review completed.");
  await click('[role="alert"] button');
  await until(() => !!document.querySelector('[aria-label="Load version 2"]'));
  expect(body()).not.toContain("disk offline");
});

domTest("each run says what came of it, the last one as the daemon tells of it", import.meta.path, async ({ render, until }) => {
  const ran = (chat_id: string, more: Partial<RoutineRun>): RoutineRun => ({ chat_id, closed: false, status: "idle", trigger: "schedule", version: 3, started_at: routine.created_at, ...more });
  const runs = [
    ran("last", { state: "retries", summary: "no route to host", again_at: "2026-12-10T09:02:00Z", last_text: "" }),
    ran("partial", { state: "partial", summary: "Two services of three." }),
    ran("silent", { state: "undeclared", last_text: "I could not read the **tickets**." }),
    ran("earlier", { state: "blocked", summary: "No access." }),
  ];
  const lines = () => [...document.querySelectorAll('[data-testid="run"]')].map((one) => one.textContent);
  await automationDaemon({ routines: [routine], history: { ...history, runs } });
  const Detail = await detail();
  await render(<Detail routine={{ ...routine, last_run: runs[0]! }} />);
  await until(() => lines().length === 4);
  expect(lines()[0]).toContain("Did not start: no route to hostNext try");
  expect(lines()[1]).toContain("Partly done: Two services of three.");
  expect(lines()[2]).toContain("Result not declared: I could not read the tickets.");
  // Its conversation did not change since: the history is not read again.
  const blocked = ran("last", { state: "blocked", summary: "Claude did not start, after 4 tries." });
  await render(<Detail routine={{ ...routine, last_run: blocked }} />);
  expect(lines()[0]).toContain("Blocked: Claude did not start, after 4 tries.");
  expect(lines()[0]).not.toContain("Next try");
  expect(body()).toContain("Blocked");
  // What stops the automation now is read in full, not what stopped an earlier run.
  const cut = [...document.querySelectorAll('[data-testid="run"]')].map((one) => !!one.querySelector(".truncate"));
  expect(cut).toEqual([false, true, true, true]);
});

domTest("a slower preview cannot replace the file for a newer schedule", import.meta.path, async ({ render, fill, click, until }) => {
  const first = deferred<RoutineInfo>();
  let requests = 0;
  await automationDaemon({
    routines: [routine],
    history,
    answer: (method) => (method === "routine.update_settings" ? (++requests === 1 ? first.promise : { ...routine, file: "every_minutes = 30" }) : undefined),
  });
  const Detail = await detail();
  await render(<Detail routine={routine} />);
  await click('[aria-label="Edit schedule"]');
  await fill('[aria-label="Minutes between runs"]', "15");
  await until(() => requests === 1);
  await fill('[aria-label="Minutes between runs"]', "30");
  await until(() => file() === "every_minutes = 30");
  first.resolve({ ...routine, file: "every_minutes = 15" });
  await render(<Detail routine={routine} />);
  expect(file()).toBe("every_minutes = 30");
});

domTest("changing the model previews the next runs' agent and effort and saves only on confirmation", import.meta.path, async ({ render, click, until }) => {
  const choice = { agent: "codex" as const, model: "gpt", effort: "high" };
  const candidate = { ...routine, file: "new model", spec: { ...routine.spec, ...choice } };
  const requests: boolean[] = [];
  await automationDaemon({
    routines: [routine],
    history,
    state: { models: [], loadout: [{ ...choice, fast: true }] },
    answer: (method, params: { expected_version: number; run_model: unknown; preview?: boolean }) => {
      if (method === "models.list") return { agents: [] };
      if (method !== "routine.update_settings") return;
      expect(params.expected_version).toBe(3);
      expect(params.run_model).toEqual(choice);
      requests.push(!!params.preview);
      return params.preview ? candidate : { ...candidate, version: 4 };
    },
  });
  const Detail = await detail();
  await render(<Detail routine={routine} />);
  await click('[aria-label="Edit model"]');
  await click('[data-testid="model-picker"]');
  expect(document.querySelector("[data-popover]")?.textContent).not.toContain("Fast");
  await click('[data-popover] [role="option"]');
  await until(() => file() === candidate.file);
  expect(requests).toEqual([true]);
  await click('[data-testid="routine-save"]');
  await until(() => requests.length === 2);
  expect(requests).toEqual([true, false]);
});

const named = (id: string, name: string, more = {}) => ({ id, name, resolved: null, description: "", efforts: [], default_effort: null, supports_fast: false, is_default: false, ...more });
const MODELS: AgentModels[] = [
  { agent: "claude", error: null, models: [named("claude-sonnet-5-6", "Sonnet 5.6", { is_default: true }), named("claude-opus-5-6", "Opus 5.6")] },
  { agent: "codex", error: null, models: [named("gpt-6.3-astra", "GPT-6.3 Astra", { is_default: true })] },
  { agent: "vibe", error: null, models: [named("mistral-large", "Mistral Large", { is_default: true })] },
];
const ASTRA = { agent: "codex" as const, model: "gpt-6.3-astra", effort: "high" };
const LARGE = { agent: "vibe" as const, model: "mistral-large" };
const pill = () => document.querySelector('[aria-label="Edit model"]')?.textContent?.trim();

domTest("the model's line names its models as the menu does, read as the page opens", import.meta.path, async ({ render, until }) => {
  const own = routineOf("Review", { spec: { model: "claude-sonnet-5-6", fallbacks: [ASTRA] } });
  const read = deferred<{ agents: AgentModels[] }>();
  await automationDaemon({ routines: [own], history, answer: (method) => (method === "models.list" ? read.promise : undefined) });
  const Detail = await detail();
  await render(<Detail routine={own} />);
  expect(pill()).toBe("Claude, then Codex");
  read.resolve({ agents: MODELS });
  await until(() => pill() === "Sonnet 5.6, then GPT-6.3 Astra");
});

/** The model's settings of `routine`, open, and what they ask the daemon to save. */
async function models(render: (children: React.ReactNode) => Promise<void>, click: (selector: string) => Promise<void>, fallbacks: RoutineModel[]) {
  const own = routineOf("Review", { spec: { model: "claude-sonnet-5-6", fallbacks } });
  const saved: RoutineModel[][] = [];
  await automationDaemon({
    routines: [own],
    history,
    state: { models: MODELS, loadout: [{ ...ASTRA, fast: true }] },
    answer: (method, params: RoutineUpdateSettingsParams) => {
      if (method === "models.list") return { agents: MODELS };
      if (method !== "routine.update_settings") return;
      if (!params.preview) saved.push(params.fallbacks!);
      return { ...own, file: params.preview ? "preview TOML" : "saved TOML", spec: { ...own.spec, fallbacks: params.fallbacks } };
    },
  });
  const Detail = await detail();
  await render(<Detail routine={own} />);
  await click('[aria-label="Edit model"]');
  const group = document.querySelector('[role="group"][aria-label="If it is not available, use"]')!;
  return { group, saved, shown: () => [...group.querySelectorAll('[data-testid="model-picker"]')].map((one) => one.textContent), focused: () => document.activeElement };
}
const save = () => document.querySelector<HTMLButtonElement>('[data-testid="routine-save"]')!;

domTest("the models to fall back on are added one after the other, three at most, then saved", import.meta.path, async ({ render, click, until }) => {
  const { group, saved, shown, focused } = await models(render, click, []);
  expect(shown()).toEqual([]);
  // The favorite of another agent first, with its effort; an automation has no Fast.
  await click('[data-testid="add-fallback"]');
  expect(shown()).toEqual(["GPT-6.3 AstraHigh"]);
  expect(focused()?.textContent).toBe("GPT-6.3 AstraHigh");
  await click('[data-testid="add-fallback"]');
  expect(focused()?.textContent).toBe("Mistral Large");
  await click('[data-testid="add-fallback"]');
  expect(shown()).toEqual(["GPT-6.3 AstraHigh", "Mistral Large", "Opus 5.6"]);
  expect(focused()?.textContent).toBe("Opus 5.6");
  expect(group.querySelector('[data-testid="add-fallback"]')).toBeNull();
  expect(document.querySelector('[data-testid="model-picker"] .lucide-zap')).toBeNull();
  await until(() => file() === "preview TOML" && !save().disabled);
  await tap(save());
  expect(saved).toEqual([[ASTRA, LARGE, { agent: "claude", model: "claude-opus-5-6" }]]);
});

domTest("they are put in order and taken out from the keyboard, which stays with them", import.meta.path, async ({ render, click, until }) => {
  const opus = { agent: "claude" as const, model: "claude-opus-5-6" };
  const { group, saved, shown, focused } = await models(render, click, [ASTRA, LARGE, opus]);
  const button = (label: string) => group.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`);
  const press = async (label: string) => {
    act(() => button(label)!.focus());
    await tap(button(label));
  };
  await press("Move fallback 3 up");
  expect(shown()).toEqual(["GPT-6.3 AstraHigh", "Opus 5.6", "Mistral Large"]);
  expect(focused()).toBe(button("Move fallback 2 up"));
  // First, it only goes down.
  await press("Move fallback 2 up");
  expect(shown()).toEqual(["Opus 5.6", "GPT-6.3 AstraHigh", "Mistral Large"]);
  expect(focused()).toBe(button("Move fallback 1 down"));
  await press("Remove fallback 3");
  expect(focused()).toBe(button("Remove fallback 2"));
  await press("Remove fallback 1");
  expect(shown()).toEqual(["GPT-6.3 AstraHigh"]);
  await until(() => !save().disabled);
  await press("Remove fallback 1");
  expect(shown()).toEqual([]);
  expect(focused()).toBe(group.querySelector('[data-testid="add-fallback"]'));
  await until(() => !save().disabled);
  await tap(save());
  expect(saved).toEqual([[]]);
});

domTest("a model there twice is said, and can not be saved, whatever the daemon would take", import.meta.path, async ({ render, click }) => {
  await models(render, click, [ASTRA, LARGE]);
  // The first model, changed for one it falls back on.
  await click('[data-testid="model-picker"]');
  await tap([...document.querySelectorAll<HTMLElement>('[data-popover] [role="option"]')].find((one) => one.textContent!.includes("Astra")));
  expect(document.querySelector('[role="alert"]')?.textContent).toBe("GPT-6.3 Astra is there twice: choose another model for one of them.");
  // Longer than what a preview waits for.
  await act(() => Bun.sleep(250));
  expect(body()).not.toContain("Previewing changes");
  expect(save().disabled).toBe(true);
});

const runOf = (chat_id: string, more: Partial<RoutineRun> = {}): RoutineRun => ({ chat_id, version: 3, trigger: "schedule", started_at: "2026-12-10T09:00:00Z", status: "idle", closed: false, ...more });
const inRuns = (more: Parameters<typeof chatOf>[2] = {}) => chatOf("run", routine.workspace_id, more);
const question: ChatEvent = {
  type: "question",
  request_id: "ask",
  questions: [{ question: "Which team takes CHK-212?", header: "Team", multi_select: false, options: [{ label: "Checkout", description: "" }, { label: "Platform", description: "" }] }],
};
const permission: ChatEvent = { type: "permission_request", request_id: "may", tool_name: "Bash", input: { command: "make reindex" }, title: null };
const press = (selector: string, key: string) =>
  act(async () => void document.querySelector(selector)!.dispatchEvent(new window.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })));
const button = (label: string, within: ParentNode = document) => [...within.querySelectorAll("button")].find((one) => one.textContent?.trim() === label);
const tap = (element: HTMLElement | null | undefined) => act(async () => element!.click());
const lines = () => [...document.querySelectorAll('[data-testid="run"]')].map((line) => line.textContent);

/** The page on a run that waits, its conversation read by the session. */
async function waiting(render: (children: React.ReactNode) => Promise<void>, event: ChatEvent) {
  const chat = inRuns({ status: "needs_input", last_activity_at: "2026-12-10T09:01:05Z" });
  const fallback = "Used GPT-6.3 Astra: Claude's weekly limit is reached";
  const runs = [runOf("run", { status: "needs_input", last_text: "Ten tickets sorted, **one** to place.", fallback }), runOf("before", { last_text: "Nothing to report." })];
  const daemon = await automationDaemon({ routines: [routine], chats: [chat], history: { runs, versions: [] }, answer: (method) => (method === "chat.respond" ? {} : undefined) });
  const Detail = await detail();
  await render(<Detail routine={routine} />);
  await act(async () => {
    daemon.say(chat, event);
    daemon.replayed(routine.workspace_id);
    await Bun.sleep(30);
  });
  return daemon;
}

domTest("a run that waits comes first and is answered on the spot", import.meta.path, async ({ render, click }) => {
  const { useApp, asked } = await waiting(render, question);
  const card = document.querySelector('[data-testid="waiting-run"]')!;
  expect(card.textContent).toContain("Used GPT-6.3 Astra: Claude's weekly limit is reachedTen tickets sorted, one to place.");
  expect(card.textContent).toContain("Which team takes CHK-212?");
  expect(card.textContent).toContain("1m 5s");
  expect(lines()).toEqual([expect.stringContaining("Nothing to report.")]);
  // Seen beside other things to do, it leaves the keyboard where it is.
  expect(card.contains(document.activeElement)).toBe(false);
  await click('[data-testid="waiting-run"] [data-option="Checkout"]');
  expect(asked("chat.respond")).toEqual([{ chat: "run", request_id: "ask", response: { type: "answer", answers: { "Which team takes CHK-212?": "Checkout" } } }]);
  expect(useApp.getState().page).toBe("automations");
});

domTest("a request answered since does not show while the conversation is still being read", import.meta.path, async ({ render }) => {
  const chat = inRuns({ status: "needs_input", last_activity_at: "2026-12-10T09:01:05Z" });
  const daemon = await automationDaemon({ routines: [routine], chats: [chat], history: { runs: [runOf("run", { status: "needs_input" })], versions: [] } });
  const Detail = await detail();
  await render(<Detail routine={routine} />);
  const card = () => document.querySelector('[data-testid="waiting-run"]')!.textContent;
  await act(async () => {
    daemon.say(chat, permission);
    await Bun.sleep(30);
  });
  expect(card()).toContain("Loading what it asks…");
  expect(card()).not.toContain("make reindex");
  await act(async () => {
    daemon.say(chat, { type: "request_resolved", request_id: "may", outcome: "allowed" } as ChatEvent);
    daemon.say(chat, question);
    daemon.replayed(routine.workspace_id);
    await Bun.sleep(30);
  });
  expect(card()).toContain("Which team takes CHK-212?");
  expect(card()).not.toContain("Loading");
});

domTest("a permission a run asks for is allowed there too", import.meta.path, async ({ render }) => {
  const { asked } = await waiting(render, permission);
  const card = document.querySelector('[data-testid="waiting-run"]')!;
  expect(card.textContent).toContain("make reindex");
  await tap(button("Allow", card));
  expect(asked("chat.respond")).toEqual([{ chat: "run", request_id: "may", response: { type: "allow", always: false } }]);
});

domTest("a question set aside to be answered in the chat opens it", import.meta.path, async ({ render }) => {
  const { useApp, asked } = await waiting(render, question);
  // A key pressed before it could be read answers nothing.
  await act(async () => Bun.sleep(SETTLE_MS + 20));
  await press('[data-testid="question-prompt"]', "Escape");
  expect(asked("chat.respond")).toMatchObject([{ response: { type: "deny" } }]);
  expect(useApp.getState()).toMatchObject({ page: null, selectedId: routine.workspace_id, selectedChat: { [routine.workspace_id]: "run" }, tab: { [routine.workspace_id]: "chat" } });
});

domTest("a request that outlives its turn, a background subagent's, is answered there as well", import.meta.path, async ({ render }) => {
  const { useApp, say, asked } = await waiting(render, permission);
  const chat = useApp.getState().chats.run!;
  await act(async () => {
    say(chat, { type: "turn_ended", outcome: "success", duration_ms: null, cost_usd: null, context_tokens: null, error: null } as ChatEvent);
    await Bun.sleep(30);
  });
  expect(document.querySelector('[data-testid="waiting-run"]')!.textContent).not.toContain("make reindex");
  await act(async () => useApp.setState({ chats: { run: { ...chat, open_requests: ["may"] } } }));
  await tap(button("Allow", document.querySelector('[data-testid="waiting-run"]')!));
  expect(asked("chat.respond")).toMatchObject([{ chat: "run", request_id: "may" }]);
});

domTest("what happened while the app was disconnected is read again on the page shown", import.meta.path, async ({ render, until }) => {
  const working = inRuns({ status: "working" });
  let now = { chats: [working], runs: [runOf("run", { status: "working" })] };
  const { cut, asked } = await automationDaemon({
    routines: [routine],
    chats: [working],
    answer: (method) => (method === "chat.list" ? { chats: now.chats } : method === "routine.history" ? { runs: now.runs, versions: [] } : undefined),
  });
  const Detail = await detail();
  await render(<Detail routine={routine} />);
  expect([document.querySelector("header")!.textContent, ...lines()]).toEqual([expect.stringContaining("Running"), expect.stringContaining("Running")]);
  const before = asked("routine.history").length;
  await cut(() => {
    now = { chats: [{ ...working, status: "idle" }], runs: [runOf("run", { last_text: "Two new errors." })] };
  });
  await until(() => lines()[0]!.includes("Two new errors."));
  expect(document.querySelector("header")!.textContent).toContain("Active");
  // What only the history tells is read again too, though no conversation changed.
  await cut(() => {
    now = { ...now, runs: [runOf("run", { last_text: "Three, with the last one." })] };
  });
  await until(() => lines()[0]!.includes("Three, with the last one."));
  expect(asked("routine.history").length).toBeGreaterThan(before + 1);
});

domTest("the other runs say what came of them, and open their conversation, reopened when it was closed", import.meta.path, async ({ render }) => {
  const history: RoutineHistory = {
    runs: [
      runOf("works", { status: "working", last_text: "Reading…" }),
      runOf("failed", { trigger: "manual" }),
      runOf("closed", { closed: true, version: 2, last_text: "Seven tickets sorted." }),
      runOf("deleted", { status: null }),
    ],
    versions: [],
  };
  const chats = [
    chatOf("works", routine.workspace_id, { status: "working" }),
    chatOf("failed", routine.workspace_id, { last_turn_error: "529 the service is overloaded" }),
    chatOf("closed", routine.workspace_id, { closed: true }),
  ];
  const { useApp, asked } = await automationDaemon({ routines: [routine], chats, history, answer: (method) => (method === "chat.reopen" ? { ...chats[2], closed: false } : undefined) });
  const Detail = await detail();
  await render(<Detail routine={routine} />);
  expect(document.querySelector("header")!.textContent).toContain("Running");
  expect(lines()).toEqual([
    expect.stringMatching(/Runningv3$/),
    expect.stringMatching(/Failed: 529 the service is overloadedby hand · v3$/),
    expect.stringMatching(/Seven tickets sorted\.v2$/),
    expect.stringMatching(/Conversation deletedv3$/),
  ]);
  const [failed, closed, deleted] = [...document.querySelectorAll<HTMLButtonElement>('[data-testid="run"]')].slice(1);
  expect(deleted!.disabled).toBe(true);
  await tap(failed);
  expect(asked("chat.reopen")).toEqual([]);
  expect(useApp.getState()).toMatchObject({ page: null, selectedChat: { [routine.workspace_id]: "failed" } });
  await tap(closed);
  expect(asked("chat.reopen")).toEqual([{ chat: "closed" }]);
  expect(useApp.getState()).toMatchObject({ selectedChat: { [routine.workspace_id]: "closed" } });
});

domTest("a run says which model it used instead of its first, and one that stopped is run again with the next", import.meta.path, async ({ render, until }) => {
  const limit = "You've hit your weekly limit";
  const stopped = { why: "This run had already made changes, so it did not go on by itself.", next: ASTRA };
  const runs = [runOf("stopped", { stopped }), runOf("astra", { last_text: "Two new errors.", fallback: "Used GPT-6.3 Astra: Claude's weekly limit is reached" })];
  const chats = [chatOf("stopped", routine.workspace_id, { last_turn_error: limit }), chatOf("astra", routine.workspace_id)];
  const answered = deferred<RoutineRun>();
  const { useApp, asked } = await automationDaemon({
    routines: [routine],
    chats,
    history: { runs, versions: [] },
    state: { models: MODELS },
    answer: (method) => (method === "routine.run_again" ? answered.promise : undefined),
  });
  const Detail = await detail();
  await render(<Detail routine={routine} />);
  await until(() => lines().length === 2);
  expect(lines()[1]).toContain("Two new errors.Used GPT-6.3 Astra: Claude's weekly limit is reached");
  const row = document.querySelector('[data-testid="stopped-run"]')!;
  expect(row.textContent).toContain(stopped.why);
  const again = button("Run again with GPT-6.3 Astra")!;
  await tap(again);
  expect(asked("routine.run_again")).toEqual([{ routine: routine.id, chat: "stopped" }]);
  expect(again.disabled).toBe(true);
  // It is there no more once the run goes on, whatever was last read of it.
  await act(async () => {
    answered.resolve(runs[0]!);
    useApp.setState({ chats: { ...useApp.getState().chats, stopped: { ...chats[0]!, status: "working", last_turn_error: undefined } } });
  });
  expect(document.querySelector('[data-testid="stopped-run"]')).toBeNull();
  expect(lines()[0]).toContain("Running");
});

domTest("its conversation offers it too, and says when it could not", import.meta.path, async ({ render }) => {
  const last_run = runOf("stopped", { stopped: { why: "It had already made changes.", next: ASTRA } });
  const own = { ...routine, last_run };
  const chat = chatOf("stopped", routine.workspace_id, { last_turn_error: "You've hit your weekly limit" });
  const { useToasts } = await import("@/state/toasts");
  await automationDaemon({
    routines: [own],
    chats: [chat],
    state: { models: MODELS },
    answer: (method) => {
      if (method === "routine.run_again") throw new Error("another run started since");
    },
  });
  const { StoppedRun } = await import("./RunAgain");
  await render(<StoppedRun chat={chatOf("other", routine.workspace_id, { last_turn_error: "stopped too" })} />);
  expect(body()).toBe("");
  await render(<StoppedRun chat={chat} />);
  await tap(button("Run again with GPT-6.3 Astra"));
  expect(useToasts.getState().toasts.map((toast) => toast.message)).toEqual(["Could not run Review again: another run started since"]);
  expect(button("Run again with GPT-6.3 Astra")!.disabled).toBe(false);
});

domTest("older runs are shown on demand", import.meta.path, async ({ render, click }) => {
  await automationDaemon({ routines: [routine], history: { runs: Array.from({ length: 12 }, (_, i) => runOf(`run-${i}`)), versions: [] } });
  const Detail = await detail();
  await render(<Detail routine={routine} />);
  expect(lines()).toHaveLength(8);
  await click('[data-testid="older-runs"]');
  expect(lines()).toHaveLength(12);
  expect(document.querySelector('[data-testid="older-runs"]')).toBeNull();
});

domTest("the outline of a run follows the corners of the list", import.meta.path, async ({ render }) => {
  await automationDaemon({ routines: [routine], history: { runs: ["a", "b", "c"].map((id) => runOf(id)), versions: [] } });
  const Detail = await detail();
  await render(<Detail routine={routine} />);
  const runs = [...document.querySelectorAll('[data-testid="run"]')];
  expect(runs.map((run) => cornersOf(run.parentElement!))).toEqual([["top"], [], ["bottom"]]);
  expect(runs.every((run) => run.classList.contains("rounded-[inherit]"))).toBe(true);
});

const step = (id: string, status: BoardStep["status"], more: Partial<BoardStep> = {}): BoardStep => ({ id, text: `Follow ${id}`, status, created_at: "2026-12-08T09:00:00Z", ...more });
const followed = () => [...document.querySelectorAll('[data-testid="to-follow"] [data-step]')].map((one) => one.getAttribute("data-step"));

domTest("what it follows from one run to the next is let go one by one, and nothing shows when there is none", import.meta.path, async ({ render, click, until }) => {
  let board: Board = { steps: [step("s1", "pending"), step("s2", "done"), step("s3", "blocked", { planned_on: "2026-12-12" })], note: { text: "", version: 0 } };
  let refuse = true;
  const { useToasts } = await import("@/state/toasts");
  const { asked, replayed } = await automationDaemon({
    routines: [routine],
    answer: (method, params: BoardUpdateParams) => {
      if (method === "board.get") return board;
      if (method !== "board.update") return;
      if (refuse) throw new Error("operation 1 (set_status): the disk is full");
      const [op] = params.ops;
      board = { ...board, steps: board.steps.map((one) => (op?.op === "set_status" && one.id === op.id ? { ...one, status: op.status } : one)) };
      return board;
    },
  });
  const Detail = await detail();
  await render(<Detail routine={routine} />);
  await act(async () => replayed(routine.workspace_id));
  await until(() => followed().length > 0);
  expect(followed()).toEqual(["s1", "s3"]);
  expect(document.querySelector('[data-step="s3"]')!.textContent).toContain("Blocked · Planned 12 Dec");
  await click('[title="Done, stop following: Follow s1"]');
  expect(useToasts.getState().toasts.map((toast) => toast.message)).toEqual(["Could not mark it done: the disk is full"]);
  expect(followed()).toEqual(["s1", "s3"]);
  refuse = false;
  await click('[title="Done, stop following: Follow s1"]');
  await until(() => followed().length === 1);
  await click('[title="Done, stop following: Follow s3"]');
  await until(() => !document.querySelector('[data-testid="to-follow"]'));
  expect(asked("board.update").at(-1)).toEqual({ workspace: routine.workspace_id, ops: [{ op: "set_status", id: "s3", status: "done" }] });
});

domTest("a change its run proposes is answered from its page", import.meta.path, async ({ render }) => {
  const what = { title: "An order opens without being logged in", evidence: "A test.", impact: "The address.", change: "10 lines.", question: "Is it a real flaw?" };
  const proposing: RoutineInfo = { ...routine, proposal: { id: "p1", chat_id: "run", created_at: "2026-12-10T09:04:00Z", what } };
  const { asked, useApp } = await automationDaemon({ routines: [proposing], answer: (method) => (method === "routine.decide" ? routine : undefined) });
  const { AutomationsPage } = await import("./AutomationsPage");
  useApp.setState({ automation: routine.id });
  await render(<AutomationsPage />);
  expect(document.querySelector("header")!.textContent).toContain("Proposes a change");
  expect(body()).toContain("Next: After your answer");
  await tap(button("Yes, do it"));
  expect(asked("routine.decide")).toEqual([{ routine: routine.id, proposal: "p1", accept: true, note: undefined }]);
  expect(document.querySelector('[data-testid="proposal"]')).toBeNull();
  expect(useApp.getState()).toMatchObject({ page: "automations", automation: routine.id });
});

domTest("a change proposed waits while its workspace is archived, its answer could not be taken", import.meta.path, async ({ render }) => {
  const what = { title: "An order opens", evidence: "", impact: "", change: "", question: "Is it a real flaw?" };
  const proposing: RoutineInfo = { ...routine, proposal: { id: "p1", chat_id: "run", created_at: "2026-12-10T09:04:00Z", what } };
  const archived = workspaceOf(routine.workspace_id, { state: "archived" });
  const { useApp } = await automationDaemon({ routines: [proposing], workspaces: [archived] });
  const { AutomationsPage } = await import("./AutomationsPage");
  await render(<AutomationsPage />);
  expect(body()).not.toContain(what.title);
  await act(async () => useApp.setState({ automation: routine.id }));
  expect(document.querySelector('[data-testid="proposal"]')).toBeNull();
  expect(document.querySelector("header")!.textContent).not.toContain("Proposes a change");
  await act(async () => useApp.setState({ workspaces: { [archived.id]: { ...archived, state: "ready" } } }));
  expect(document.querySelector('[data-testid="proposal"]')).not.toBeNull();
});

domTest("what was wrong goes to the agent that writes the instructions, whose chat then shows", import.meta.path, async ({ render, click, fill }) => {
  let refuse = true;
  const { useApp, asked } = await automationDaemon({
    routines: [routine],
    chats: [chatOf("Review-refine", routine.workspace_id)],
    answer: (method) => {
      if (method !== "chat.send") return;
      if (refuse) throw new Error("the daemon is away");
      return {};
    },
  });
  const Detail = await detail();
  await render(<Detail routine={routine} />);
  const field = () => document.querySelector<HTMLInputElement>('[data-testid="correct-instructions"]')!;
  expect(document.querySelector<HTMLButtonElement>('[data-testid="send-correction"]')!.disabled).toBe(true);
  await fill('[data-testid="correct-instructions"]', "  CHK tickets always go to Checkout ");
  await click('[data-testid="send-correction"]');
  // Not told: what was written stays, to be sent again.
  expect([field().value, field().readOnly]).toEqual(["  CHK tickets always go to Checkout ", false]);
  expect(useApp.getState().page).toBe("automations");
  refuse = false;
  await click('[data-testid="send-correction"]');
  expect(asked("chat.send").at(-1)).toMatchObject({ chat: "Review-refine", text: "CHK tickets always go to Checkout" });
  expect(useApp.getState()).toMatchObject({ page: null, selectedId: routine.workspace_id, selectedChat: { [routine.workspace_id]: "Review-refine" }, tab: { [routine.workspace_id]: "chat" } });
});

domTest("an answer that comes late takes no word of the user's, nor the user away from where they went", import.meta.path, async ({ render, click, fill }) => {
  const other = routineOf("Other");
  const sent = deferred<object>();
  const reopened = deferred<object>();
  const closed = chatOf("closed", routine.workspace_id, { closed: true });
  const { useApp } = await automationDaemon({
    routines: [routine, other],
    chats: [chatOf("Review-refine", routine.workspace_id), closed],
    history: { runs: [runOf("closed", { closed: true })], versions: [] },
    state: { automation: routine.id, selectedId: "elsewhere" },
    answer: (method) => (method === "chat.send" ? sent.promise : method === "chat.reopen" ? reopened.promise : undefined),
  });
  const { AutomationsPage } = await import("./AutomationsPage");
  await render(<AutomationsPage />);
  await fill('[data-testid="correct-instructions"]', "CHK tickets go to Checkout");
  await click('[data-testid="send-correction"]');
  // Locked, it keeps the keyboard.
  const field = document.querySelector<HTMLInputElement>('[data-testid="correct-instructions"]')!;
  expect([field.readOnly, field.disabled]).toEqual([true, false]);
  await click('[data-testid="run"]');
  const { openAutomation } = await import("@/state/app");
  await act(async () => openAutomation(other.id));
  await act(async () => {
    sent.resolve({});
    reopened.resolve({ ...closed, closed: false });
  });
  expect(useApp.getState()).toMatchObject({ page: "automations", automation: other.id, selectedId: "elsewhere" });
  expect(document.querySelector('[data-testid="automation-detail"] h1')!.textContent).toBe("Other");
});

domTest("the agent that writes the instructions says what it is at, and its chat is one click away", import.meta.path, async ({ render, click }) => {
  const writer = chatOf("Review-refine", routine.workspace_id, { status: "working" });
  const { useApp } = await automationDaemon({ routines: [routine], chats: [writer] });
  const Detail = await detail();
  await render(<Detail routine={routine} />);
  const link = () => document.querySelector('[data-testid="open-refining-chat"]')!.textContent;
  expect(link()).toContain("Its agent is at work");
  await act(async () => useApp.setState({ chats: { "Review-refine": { ...writer, status: "needs_input" } } }));
  expect(link()).toContain("Its agent asks you something");
  // It ends by asking when to run: said here, where a new automation shows.
  const unseen = workspaceOf(routine.workspace_id, { unread: true });
  await act(async () => useApp.setState({ chats: { "Review-refine": { ...writer, status: "idle" } }, workspaces: { [unseen.id]: unseen } }));
  expect(link()).toContain("Its agent answered");
  await act(async () => useApp.setState({ chats: { "Review-refine": { ...writer, status: "idle", last_turn_error: "Not logged in" } } }));
  expect(link()).toContain("Its agent stopped");
  await click('[data-testid="open-refining-chat"]');
  expect(useApp.getState()).toMatchObject({ page: null, selectedChat: { [routine.workspace_id]: "Review-refine" } });
});

domTest("it is run, paused and switched on from its page, which stays", import.meta.path, async ({ render }) => {
  const { useApp, asked } = await automationDaemon({
    routines: [routine],
    answer: (method, params: { active: boolean }) => (method === "routine.set_active" ? { ...routine, state: params.active ? "active" : "paused" } : method === "routine.run" ? runOf("run") : undefined),
  });
  const { AutomationsPage } = await import("./AutomationsPage");
  useApp.setState({ automation: routine.id });
  await render(<AutomationsPage />);
  const state = () => document.querySelector("header")!.textContent;
  expect(state()).toContain("Active");
  await tap(button("Run now"));
  await tap(button("Pause"));
  expect(state()).toContain("Paused");
  expect(document.body.textContent).toContain("Only when you run it");
  await tap(button("Activate"));
  expect(state()).toContain("Active");
  expect(asked("routine.run")).toEqual([{ routine: routine.id }]);
  expect(asked("routine.set_active")).toEqual([{ routine: routine.id, active: false }, { routine: routine.id, active: true }]);
  expect(useApp.getState()).toMatchObject({ page: "automations", automation: routine.id });
  // Deleted meanwhile, the list takes its place.
  await act(async () => useApp.setState({ routines: {} }));
  expect(document.querySelector('[data-testid="automations-page"]')).not.toBeNull();
});

domTest("it is pinned in the sidebar, and unpinned, from its page", import.meta.path, async ({ render, click }) => {
  const workspace = workspaceOf(routine.workspace_id);
  const { asked } = await automationDaemon({
    routines: [routine],
    workspaces: [workspace],
    answer: (method, params: { pinned: boolean }) => (method === "workspace.pin" ? { ...workspace, pinned: params.pinned } : undefined),
  });
  const Detail = await detail();
  await render(<Detail routine={routine} />);
  const offered = () => document.querySelector('[data-testid="pin-automation"]')!.getAttribute("title");
  expect(offered()).toBe("Pin its workspace in the sidebar");
  await click('[data-testid="pin-automation"]');
  expect(offered()).toBe("Unpin its workspace from the sidebar");
  await click('[data-testid="pin-automation"]');
  expect(offered()).toBe("Pin its workspace in the sidebar");
  expect(asked("workspace.pin")).toEqual([{ workspace: workspace.id, pinned: true }, { workspace: workspace.id, pinned: false }]);
});

domTest("one column puts the runs before the instructions, two after", import.meta.path, async ({ render }) => {
  const order = () => [...document.querySelectorAll("h2")].map((title) => title.textContent);
  const daemon = { routines: [routine], workspaces: [workspaceOf(routine.workspace_id)] };
  await automationDaemon({ ...daemon, width: 700 });
  const Detail = await detail();
  await render(<Detail routine={routine} />);
  expect(order()).toEqual(["Runs", "Instructions"]);
  // The name keeps the room that a button's words would take.
  const workspaceButton = () => document.querySelector('[aria-label="Open workspace"]')!.textContent!.trim();
  expect(workspaceButton()).toBe("");
  await render(null);
  await automationDaemon({ ...daemon, width: 1192 });
  await render(<Detail routine={routine} />);
  expect(order()).toEqual(["Instructions", "Runs"]);
  expect(workspaceButton()).toBe("Open workspace");
});

domTest("one that could not start says why, and an archived one is run again once restored", import.meta.path, async ({ render }) => {
  const failing = routineOf("Review", { error: "the workspace is archived", pending: true });
  await automationDaemon({ routines: [failing], workspaces: [workspaceOf(failing.workspace_id, { state: "archived" })] });
  const Detail = await detail();
  await render(<Detail routine={failing} />);
  expect(document.querySelector('[data-testid="trouble"]')!.textContent).toContain("Review could not run. The workspace is archived");
  expect(document.querySelector("header")!.textContent).toContain("Could not startArchived");
  expect(body()).toContain("Next: As soon as it can");
  expect(button("Run now")!.disabled).toBe(true);
  const field = document.querySelector<HTMLInputElement>('[data-testid="correct-instructions"]')!;
  expect([field.disabled, field.placeholder]).toEqual([true, "Its workspace is archived: restore it to correct the instructions"]);
  // The sidebar lists nothing archived.
  expect(document.querySelector('[data-testid="pin-automation"]')).toBeNull();
  // Still on, it can be switched off so as to stop failing.
  expect(button("Pause")!.disabled).toBe(false);
});

domTest("the header of its workspace leads back to it, and no tab does", import.meta.path, async ({ render, click }) => {
  const own = workspaceOf(routine.workspace_id);
  const other = workspaceOf("shop");
  const { useApp } = await automationDaemon({ routines: [routine], workspaces: [own, other], state: { page: null, selectedId: own.id, tab: { [own.id]: "tasks", shop: "tasks" } } });
  const { WorkspaceView } = await import("../WorkspaceView");
  await render(<WorkspaceView workspace={own} />);
  expect([...document.querySelectorAll('[role="tab"]')].map((tab) => tab.textContent).join()).not.toMatch(/routine|automation/i);
  await click('[data-testid="open-automation"]');
  expect(useApp.getState()).toMatchObject({ page: "automations", automation: routine.id });
  await render(<WorkspaceView key="other" workspace={other} />);
  expect(document.querySelector('[data-testid="open-automation"]')).toBeNull();
});
