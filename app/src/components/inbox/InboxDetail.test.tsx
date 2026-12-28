import { expect, mock, spyOn } from "bun:test";
import type { ChatEvent, ChatInfo, EventEnvelope, RoutineInfo, RoutineRunState, WorkspaceInfo } from "@chauffeur/protocol";
import { act } from "react";
import { create } from "zustand";
import { buildChatView, type ChatView } from "@/lib/chat";
import type { InboxItem } from "@/lib/inbox";
import { domTest } from "@/test/dom";

// The conversation needs a browser's editor, and its session a daemon: what the detail reads of them.
const useSession = create<{ chats: Record<string, ChatView>; live: boolean; partial: boolean; relay: null }>(() => ({ chats: {}, live: false, partial: false, relay: null }));
void mock.module("../chat/ChatPanel", () => ({ ChatConversation: ({ loading }: { loading: boolean }) => <p>{loading ? "Loading the conversation…" : "The conversation"}</p> }));
void mock.module("@/state/session", () => ({ getSession: () => undefined, useWorkspaceSession: () => useSession, useWorkspaceSelector: (_: unknown, select: (s: ReturnType<typeof useSession.getState>) => unknown) => useSession(select as never) }));
void mock.module("@/state/catalog", () => ({ CatalogContext: { Provider: ({ children }: { children: React.ReactNode }) => children }, useWorkspaceCatalog: () => null }));

const envelope = (event: ChatEvent, i: number) => ({ seq: i + 1, ts: "2026-12-27T14:00:00Z", event: { scope: "chat", workspace_id: "a", chat_id: "p", event } }) as unknown as EventEnvelope;
const asks = (request_id: string): ChatEvent => ({ type: "permission_request", request_id, tool_name: "Bash", input: { command: "make reindex" }, title: null });
const ended: ChatEvent = { type: "turn_ended", outcome: "success", duration_ms: null, cost_usd: null, context_tokens: null, error: null } as ChatEvent;

domTest("a permission can be answered from the list once its conversation shows it, alone", import.meta.path, async ({ render }) => {
  const { useApp } = await import("@/state/app");
  const { InboxDetail } = await import("./InboxDetail");
  const workspace = { id: "a", slug: "a", worktrees: [], explore: false } as unknown as WorkspaceInfo;
  const chat = (open_requests: string[]) => ({ id: "p", workspace_id: "a", agent: "claude", status: "needs_input", open_requests }) as unknown as ChatInfo;
  const item = { kind: "request", key: "request:p", at: null, workspace, chat: "p", routine: null, error: null, requests: ["ask-1"] } as InboxItem;
  const heard = { asked: null as string | null };
  const show = (events: ChatEvent[], live: boolean, open: string[]) =>
    act(async () => {
      useApp.setState({ workspaces: { a: workspace }, chats: { p: chat(open) } });
      useSession.setState({ chats: { p: buildChatView(events.map(envelope)) }, live });
    });
  const detail = (ready: boolean) => <InboxDetail item={item} ready={ready} autoFocus={false} onAsked={(request) => (heard.asked = request)} onLater={() => {}} />;

  // The selection only passes by: nothing of the conversation is read.
  await show([asks("ask-1")], true, ["ask-1"]);
  await render(detail(false));
  expect([heard.asked, document.body.textContent!.includes("The conversation")]).toEqual([null, false]);
  // Known to the session before the conversation shows: not read yet.
  await show([asks("ask-1")], false, ["ask-1"]);
  await render(detail(true));
  expect([heard.asked, document.body.textContent!.includes("Loading the conversation…")]).toEqual([null, true]);
  await show([asks("ask-1")], true, ["ask-1"]);
  expect(heard.asked).toBe("ask-1");
  await show([asks("ask-1"), asks("ask-2")], true, ["ask-1", "ask-2"]);
  expect(heard.asked).toBeNull();
  // The turn ended, its background subagent still asks.
  await show([asks("ask-1"), ended], true, ["ask-1"]);
  expect(heard.asked).toBe("ask-1");
  await show([asks("ask-1"), ended], true, []);
  expect(heard.asked).toBeNull();
});

domTest("what came of a run, what a login stops and why a review did not start are said in full", import.meta.path, async ({ render }) => {
  const { InboxDetail } = await import("./InboxDetail");
  const { client, useApp } = await import("@/state/app");
  const call = spyOn(client, "call").mockImplementation((async () => ({ subjects: [], counted_week: null })) as never);
  const workspace = { id: "a", slug: "a", worktrees: [], explore: false } as unknown as WorkspaceInfo;
  useApp.setState({ workspaces: { a: workspace }, chats: { run: { id: "run", workspace_id: "a", agent: "claude", status: "idle" } as unknown as ChatInfo } });
  const routine = (name: string, state?: RoutineRunState, summary?: string) => ({ id: name, workspace_id: "a", spec: { name }, last_run: { chat_id: "run", state, summary } }) as unknown as RoutineInfo;
  const text = async (item: object) => {
    await render(<InboxDetail item={{ at: null, ...item } as InboxItem} ready autoFocus={false} onAsked={() => {}} onLater={() => {}} />);
    return document.body.textContent!;
  };
  const of = (kind: string, one: RoutineInfo, chat = "run") => ({ kind, key: `${kind}:${chat}`, workspace, chat, routine: one, error: null, requests: [] });
  const refused = "The CI logs are refused: the token cannot read them. Give it read access, then run this again.";
  expect(await text(of("blocked", routine("Flaky tests", "blocked", refused)))).toContain(`Blocked: ${refused}`);
  expect(await text(of("finished", routine("Costs", "partial", "Two services of three.")))).toContain("Partly done: Two services of three.");
  // From an older daemon, or about another conversation of its workspace: its own words are enough.
  await text(of("finished", routine("Costs")));
  expect(document.querySelector('[data-testid="run-said"]')).toBeNull();
  await text(of("finished", routine("Costs", "done", "All read."), "writer"));
  expect(document.querySelector('[data-testid="run-said"]')).toBeNull();

  const login = await text({ kind: "login", key: "login:1", login: { name: "aws", label: "AWS (staging)" }, routines: [routine("Costs", "partial", "Two services of three."), routine("Audit", "blocked", "No access.")] });
  expect(login).toContain("AWS (staging) has expired. Costs and Audit go without it and will finish once you have logged in.");
  expect(login).toContain("AuditBlocked: No access.");
  expect(login).toContain("Open automations");
  const why = "The daily review for 2026-12-26 could not start: agent unavailable";
  expect(await text({ kind: "review_start", key: "review_start", error: why })).toContain(`${why}Chauffeur tries it again with the next one.Try again`);
  await act(async () => [...document.querySelectorAll("button")].find((one) => one.textContent === "Try again")!.click());
  expect(call.mock.calls.map(([method]) => method)).toContain("reviews.start");
  mock.restore();
});

domTest("a weekly proposal explains the time, the moments and the exact change for each answer", import.meta.path, async ({ render, click }) => {
  const { InboxDetail } = await import("./InboxDetail");
  const show = async (fix: object, code_fix?: object) => {
    const subject = {
      id: "one", title: "Quick checks", summary: "You ask for a check", fix, code_fix,
      measure: { counting: { kind: "user_messages" }, weeks: [{ count: 1 }, { count: 9 }] },
      weight: { value: 45, cost_reason: "Five minutes each" },
      evidence: [{ id: "e", at: "2026-12-20", workspace: "Shop", quote: "Please check", human: true }],
    };
    const item = { key: "subject:one", kind: "subject", subject, at: null } as InboxItem;
    await render(<InboxDetail item={item} ready autoFocus={false} onAsked={() => {}} onLater={() => {}} />);
    return document.body.textContent!;
  };
  const instruction = await show({ kind: "instruction", agents: ["codex"], line: "Check each time." });
  for (const word of ["What keeps coming back", "9 times last week, 1 the week before", "What it costs you", "45 min", "Five minutes each", "What would change", "Check each time.", "Codex", "Yes, add it"]) expect(instruction).toContain(word);
  expect(instruction).not.toContain("Please check");
  await click("article button[aria-expanded]");
  expect(document.body.textContent).toContain("Dec 20 · ShopYou · Please check");
  const permission = await show({ kind: "permission", rule: "Read", agent: "claude" });
  expect(permission).toContain("Claude may use Read without asking");
  expect(permission).toContain("Yes, allow it");
  const external = await show({ kind: "external", system: "Tracker", steps: ["Add a status"] });
  for (const word of ["Tracker", "Add a status", "Copy", "I did it"]) expect(external).toContain(word);
  const code = { kind: "code", brief: "Add a check" };
  const yes = () => document.querySelector<HTMLButtonElement>('[aria-label="Your answer"] button')!;
  expect(await show(code)).toContain("Prepare it");
  expect(yes().disabled).toBe(true);
  expect(await show(code, { state: "preparing", agent: "claude", pull_requests: [] })).toContain("Claude is preparing");
  expect(yes().disabled).toBe(true);
  const failed = await show(code, { state: "failed", reason: "Tests failed", workspace_id: "work", pull_requests: [] });
  expect(failed).toContain("Tests failed");
  expect(failed).toContain("Open workspace");
  const draft = await show(code, { state: "draft_ready", pull_requests: [{ number: 42, repo: "shop", draft: true, url: "https://example.com/42" }] });
  for (const word of ["shop #42 · Draft", "Yes, mark it ready", "You merge it yourself"]) expect(draft).toContain(word);
  expect(yes().disabled).toBe(false);
});
