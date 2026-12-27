import { afterEach, expect, mock, spyOn } from "bun:test";
import type { ChatInfo, EventEnvelope, RoutineInfo, RoutineSuggestion, WorkspaceInfo } from "@chauffeur/protocol";
import { domTest } from "@/test/dom";

const routine = { id: "r", workspace_id: "w", state: "draft", spec: { name: "Triage" } } as RoutineInfo;
const params = { name: "Triage", repos: ["shop"], description: "Sort the tickets", agent: "claude" as const };
afterEach(() => mock.restore());

domTest("however an automation is made, its page shows", import.meta.path, async () => {
  const { client, createRoutineByHand, createSuggestedRoutine, makeRoutine, showPage, useApp } = await import("./app");
  const asked: string[] = [];
  spyOn(client, "call").mockImplementation((async (method: string) => {
    asked.push(method);
    return routine;
  }) as never);
  const shown = () => {
    const { page, automation, routines, selectedId } = useApp.getState();
    showPage("inbox");
    return { page, automation, known: "r" in routines, selectedId };
  };
  const itsPage = { page: "automations", automation: "r", known: true, selectedId: "other" } as const;
  useApp.setState({ selectedId: "other", newRoutineShown: true, findRoutinesShown: true });
  expect(await createRoutineByHand(params)).toBe(true);
  expect(shown()).toEqual(itsPage);
  await makeRoutine({ id: "c" } as ChatInfo);
  expect(shown()).toEqual(itsPage);
  await createSuggestedRoutine({ id: "s", spec: { name: "Triage" } } as RoutineSuggestion);
  expect(shown()).toEqual(itsPage);
  expect(asked).toEqual(["routine.create_by_hand", "routine.create", "routine.suggestion_create"]);
  // The dialogs they came from are closed; from the sidebar, the page starts on the list.
  expect(useApp.getState()).toMatchObject({ newRoutineShown: false, findRoutinesShown: false });
  showPage("automations");
  expect(useApp.getState().automation).toBeNull();
});

domTest("a refused creation says why and leaves the page as it is", import.meta.path, async () => {
  const { client, createRoutineByHand, useApp } = await import("./app");
  const { useToasts } = await import("./toasts");
  spyOn(client, "call").mockImplementation((async () => {
    throw new Error("a routine is already named Triage");
  }) as never);
  useApp.setState({ page: "automations", newRoutineShown: true });
  expect(await createRoutineByHand(params)).toBe(false);
  expect(useApp.getState()).toMatchObject({ page: "automations", automation: null, newRoutineShown: true });
  expect(useToasts.getState().toasts.map((toast) => toast.message)).toEqual(["Could not make the automation Triage: a routine is already named Triage"]);
});

/** Tells the app that a workspace changed, as the daemon does. */
const telling = (subscribe: { mock: { calls: unknown[][] } }) => (workspace: Partial<WorkspaceInfo>) =>
  (subscribe.mock.calls[0]![1] as (envelope: EventEnvelope) => void)({ seq: null, ts: "", event: { scope: "registry", event: { type: "workspace_upserted", workspace } } } as EventEnvelope);

domTest("archiving the workspace shown leads to another row of the sidebar, never to an automation's", import.meta.path, async () => {
  const { client, startApp, useApp } = await import("./app");
  spyOn(client, "start").mockImplementation(() => {});
  spyOn(client, "call").mockImplementation((async () => ({})) as never);
  const subscribe = spyOn(client, "subscribe");
  startApp();
  const ws = (id: string, more: Partial<WorkspaceInfo> = {}) => ({ id, slug: id, state: "ready", created_at: "2026-12-10T09:00:00Z", worktrees: [], tickets: [], ...more }) as WorkspaceInfo;
  const archive = (workspaces: WorkspaceInfo[]) => {
    useApp.setState({ selectedId: "shop", page: null, routines: { r: routine }, workspaces: Object.fromEntries(workspaces.map((one) => [one.id, one])) });
    telling(subscribe)({ ...ws("shop"), state: "archiving" });
    return useApp.getState().selectedId;
  };
  expect(archive([ws("shop"), ws("w"), ws("other", { created_at: "2026-12-09T09:00:00Z" })])).toBe("other");
  expect(archive([ws("shop"), ws("w")])).toBeNull();
});

domTest("the automations are known before the workspaces, and one made elsewhere as soon as the daemon has it", import.meta.path, async () => {
  const { client, startApp, useApp } = await import("./app");
  spyOn(client, "start").mockImplementation(() => {});
  const subscribe = spyOn(client, "subscribe");
  const states = spyOn(client, "onStateChange");
  const asked: string[] = [];
  let routines: RoutineInfo[] = [];
  spyOn(client, "call").mockImplementation((async (method: string) => {
    asked.push(method);
    if (method === "routine.list") return { routines };
    if (method === "workspace.list") return { workspaces: [], sections: [{ id: "auto", name: "Routines", folded: false }] };
    throw new Error("not in this test");
  }) as never);
  startApp();
  states.mock.calls[0]![0]({ status: "open" } as never);
  await Bun.sleep(5);
  expect(asked.indexOf("routine.list")).toBeLessThan(asked.indexOf("workspace.list"));

  const announce = (state: WorkspaceInfo["state"], slug: string, section_id: string | null = null) =>
    telling(subscribe)({ id: slug === "routine-triage" ? "w" : slug, slug, state, section_id });
  const reads = () => asked.filter((method) => method === "routine.list").length;
  announce("creating", "routine-triage", "auto");
  announce("ready", "routine-triage", "auto");
  await Bun.sleep(5);
  expect(reads()).toBe(2);
  // Its workspace is ready before it is recorded, and is told of again once it is.
  routines = [routine];
  announce("ready", "routine-triage", "auto");
  await Bun.sleep(5);
  expect(reads()).toBe(3);
  expect(useApp.getState().routines).toEqual({ r: routine });
  // Not again at each of its news, nor for the user's own workspaces.
  announce("ready", "routine-triage", "auto");
  for (const slug of ["quiet-otter", "routine-cleanup"]) {
    announce("creating", slug);
    announce("ready", slug);
  }
  await Bun.sleep(5);
  expect(reads()).toBe(3);
  // One of the user's, named and filed as an automation's, is looked for a few times, then left alone.
  for (let news = 0; news < 12; news++) announce("ready", "routine-notes", "auto");
  await Bun.sleep(5);
  expect(reads()).toBe(8);
});

domTest("what is told of an automation while the list is read stays, the list being older", import.meta.path, async () => {
  const { client, loadRoutines, startApp, useApp } = await import("./app");
  spyOn(client, "start").mockImplementation(() => {});
  const subscribe = spyOn(client, "subscribe");
  const proposing = { ...routine, proposal: { id: "p1" } } as unknown as RoutineInfo;
  const lists: Array<(routines: RoutineInfo[]) => void> = [];
  spyOn(client, "call").mockImplementation(((method: string) =>
    method === "routine.list" ? new Promise((resolve) => lists.push((routines) => resolve({ routines }))) : Promise.reject(new Error("not in this test"))) as never);
  startApp();
  const told = (event: object) => (subscribe.mock.calls[0]![1] as (envelope: EventEnvelope) => void)({ seq: null, ts: "", event: { scope: "registry", event } } as EventEnvelope);
  const gone = { ...routine, id: "gone" } as RoutineInfo;
  const reading = loadRoutines();
  // Answered in another window, and another one deleted, before the older list arrives.
  told({ type: "routine_upserted", routine });
  told({ type: "routine_removed", routine_id: "gone" });
  lists[0]!([proposing, gone]);
  await reading;
  expect(useApp.getState().routines).toEqual({ r: routine });
  // Of two readings, the one asked for last counts, whichever arrives last.
  const [first, second] = [loadRoutines(), loadRoutines()];
  lists[2]!([proposing]);
  lists[1]!([]);
  await Promise.all([first, second]);
  expect(useApp.getState().routines).toEqual({ r: proposing });
});

domTest("the last run's conversation deleted, its automation is read again; any other tells nothing of it", import.meta.path, async () => {
  const { client, startApp, useApp } = await import("./app");
  spyOn(client, "start").mockImplementation(() => {});
  const subscribe = spyOn(client, "subscribe");
  const asked: unknown[] = [];
  const run = { chat_id: "last", version: 1, trigger: "schedule", started_at: "2026-12-20T06:00:00Z", status: "working", closed: false } as const;
  const ran = { ...routine, state: "active", last_run: run } as RoutineInfo;
  spyOn(client, "call").mockImplementation((async (method: string, params: unknown) => {
    if (method !== "routine.get") throw new Error("not in this test");
    asked.push(params);
    return { ...ran, last_run: { ...run, status: null } };
  }) as never);
  startApp();
  const chat = (id: string) => ({ id, workspace_id: "w", status: "working" }) as ChatInfo;
  useApp.setState({ routines: { r: ran }, chats: { last: chat("last"), before: chat("before") } });
  const remove = async (chat_id: string) => {
    (subscribe.mock.calls[0]![1] as (envelope: EventEnvelope) => void)({ seq: null, ts: "", event: { scope: "registry", event: { type: "chat_removed", workspace_id: "w", chat_id } } } as EventEnvelope);
    await Bun.sleep(5);
  };
  await remove("before");
  expect(asked).toEqual([]);
  await remove("last");
  expect(asked).toEqual([{ routine: "r" }]);
  expect(useApp.getState()).toMatchObject({ routines: { r: { last_run: { status: null } } }, chats: {} });
});
