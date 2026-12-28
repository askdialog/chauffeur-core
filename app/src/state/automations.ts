// The Automations page (docs/adr/automations-page.md) as the app runs it: which automations are
// listed, what their last run said, and what the user does with one. What the page says of them is
// worked out in `lib/automations.ts`.

import type { ChatInfo, RoutineInfo } from "@chauffeur/protocol";
import { useMemo } from "react";
import { useShallow } from "zustand/react/shallow";
import { isHeldUp, lastResult, listed, type Result } from "@/lib/automations";
import { answerable } from "@/lib/inbox";
import { errorMessage } from "@/lib/rpc";
import { shownWorkspace } from "@/lib/workspaceInFront";
import { inAutomations } from "@/lib/workspaceOrder";
import { client, reopenChat, selectChat, selectWorkspace, sendNow, setTab, toast, upsertRoutine, useApp } from "./app";
import { type Listed, useReadListed, useSaid } from "./said";

export const useAutomations = (): RoutineInfo[] => useApp(useShallow((s) => listed(s.routines, s.workspaces)));

/**
 * What the sidebar's Automations entry shows, open or folded: selected too while the main area shows
 * what is reached from there and is no row, the reviews or an automation's workspace; and whether an
 * automation is stopped until the user does something about it.
 */
export function useAutomationsEntry(): { selected: boolean; failing: boolean } {
  const selected = useApp((s) => {
    if (s.page) return s.page === "automations" || s.page === "reviews";
    const workspace = s.workspaces[shownWorkspace(s) ?? ""];
    return !!workspace && inAutomations(workspace, s.routines, s.sections);
  });
  const failing = useApp((s) => listed(s.routines, s.workspaces).some(isHeldUp));
  return { selected, failing };
}

// --- what the last runs say ---

const chatOf = (routine: RoutineInfo, chats: Record<string, ChatInfo>) => (routine.last_run ? chats[routine.last_run.chat_id] : undefined);

/** The last run's conversation, to read what it says; the routine itself does not carry it. */
function listedOf(routine: RoutineInfo, chat: ChatInfo | undefined): Listed | null {
  const run = routine.last_run;
  if (!run || run.status === null) return null;
  return { chat: run.chat_id, at: chat?.last_activity_at ?? null, requests: chat?.open_requests ?? [], held: chat };
}

/** Keeps at hand what the last runs of the listed automations say. */
export function useReadLastRuns(routines: RoutineInfo[]) {
  const chats = useApp(useShallow((s) => routines.map((routine) => chatOf(routine, s.chats))));
  useReadListed(useMemo(() => routines.flatMap((routine, index) => listedOf(routine, chats[index]) ?? []), [routines, chats]));
}

/** An automation as its workspace leaves it: what it proposes waits while that one is put away. */
export function useAnswerable(routine: RoutineInfo): RoutineInfo {
  const workspace = useApp((s) => s.workspaces[routine.workspace_id]);
  return useMemo(() => answerable(routine, workspace), [routine, workspace]);
}

export function useLastResult(routine: RoutineInfo): Result {
  const chat = useApp((s) => chatOf(routine, s.chats));
  const said = useSaid(listedOf(routine, chat));
  return lastResult(routine, chat ?? said?.chats[0], said?.last_text ?? null, new Date());
}

// --- what the user does with one ---

/** Switches an automation on, to run on its schedule, or off. */
export async function setActive(routine: RoutineInfo, active: boolean) {
  try {
    upsertRoutine(await client.call("routine.set_active", { routine: routine.id, active }));
  } catch (error) {
    toast(`Could not ${active ? "activate" : "pause"} ${routine.spec.name}: ${errorMessage(error)}`, "error");
  }
}

/** Starts a run; the daemon tells of it as of any other. */
export async function runNow(routine: RoutineInfo) {
  try {
    await client.call("routine.run", { routine: routine.id });
  } catch (error) {
    toast(`Could not run ${routine.spec.name}: ${errorMessage(error)}`, "error");
  }
}

/** Sends on a run that stopped for lack of its model, with the one it waits for; the daemon tells the rest. */
export async function runAgain(routine: RoutineInfo, chat: string) {
  try {
    await client.call("routine.run_again", { routine: routine.id, chat });
  } catch (error) {
    toast(`Could not run ${routine.spec.name} again: ${errorMessage(error)}`, "error");
  }
}

/** From an automation's page, opens one of its conversations in its workspace; `closed` is what was last known of its tab. */
export async function openConversation(routine: RoutineInfo, chat: string, closed = false) {
  const { chats, workspaces } = useApp.getState();
  // An archived workspace shows every conversation as it was left.
  if ((chats[chat]?.closed ?? closed) && workspaces[routine.workspace_id]?.state === "ready") await reopenChat(chat);
  // Gone elsewhere while the daemon answered, the user stays there.
  const { page, automation } = useApp.getState();
  if (page !== "automations" || automation !== routine.id) return;
  selectWorkspace(routine.workspace_id);
  selectChat(routine.workspace_id, chat);
  setTab(routine.workspace_id, "chat");
}

/** Tells the agent that writes an automation's instructions what was wrong, then shows its chat; false when it was not told. */
export async function correctInstructions(routine: RoutineInfo, message: string): Promise<boolean> {
  if (!routine.refine_chat || !(await sendNow({ id: routine.refine_chat }, message))) return false;
  await openConversation(routine, routine.refine_chat);
  return true;
}

/** Switches the daily and weekly reviews on or off, as their own settings do (`ReviewSettings`). */
export async function setReviewsOn(enabled: boolean) {
  try {
    // The setting is written whole: another window may have changed the rest of it since.
    const now = await client.call("settings.get", {});
    const { daily_review } = await client.call("settings.set", { daily_review: { ...now.daily_review, enabled } });
    useApp.setState({ dailyReview: daily_review });
  } catch (error) {
    toast(`Could not turn the reviews ${enabled ? "on" : "off"}: ${errorMessage(error)}`, "error");
  }
}
