// The Inbox (docs/adr/inbox.md) as the app shows it: what each conversation says in a line, and
// what the user does with an item. What waits is worked out in `lib/inbox.ts`.

import type { InboxLater, RequestResponse, WorkspaceInfo } from "@chauffeur/protocol";
import { useEffect, useMemo } from "react";
import { create } from "zustand";
import { runText } from "@/lib/automations";
import { goWithout } from "@/lib/awaitedLogins";
import { bannerText, plainText } from "@/lib/bannerText";
import { PROPOSE_RUN_COMMAND_TOOL } from "@/lib/chat";
import { workspaceName } from "@/lib/format";
import { canPutOff, type ChatInboxItem, conversationOf, eventOf, inboxCount, type InboxItem, inboxListsOf, isBack, minutesText, type ProposalItem, remindedOf, reminderKey, runOf } from "@/lib/inbox";
import { momentText } from "@/lib/later";
import { excerpt } from "@/lib/mentions";
import { errorMessage } from "@/lib/rpc";
import {
  client,
  dropReminders,
  loadChats,
  markMentionSeen,
  openAutomation,
  openMention,
  openReviewConversation,
  selectChat,
  selectWorkspace,
  setInboxLater,
  setTab,
  setUnread,
  showPage,
  toast,
  upsertRoutine,
  useApp,
} from "./app";
import { setupSeen } from "./run";
import { useRunCommandDraft } from "./runCommandDraft";
import { type Listed, useReadListed, useSaid } from "./said";

export function useInbox() {
  const entries = useApp((s) => s.inboxLater);
  const loaded = useApp((s) => s.workspacesLoaded);
  // A quiet workspace's chats need not have been read for the Inbox count.
  useEffect(() => {
    if (!loaded || !entries.length) return;
    const { workspaces, chats } = useApp.getState();
    const known = new Set(Object.values(chats).map((chat) => chat.workspace_id));
    const missing = new Set<string>();
    const now = new Date();
    for (const entry of entries) {
      const about = remindedOf(entry.key);
      if (!about || isBack(entry, now) || workspaces[about.workspace]?.state !== "ready") continue;
      if (about.chat ? !chats[about.chat] : !known.has(about.workspace)) missing.add(about.workspace);
    }
    for (const id of missing) void loadChats(id);
  }, [entries, loaded]);
  return useApp(inboxListsOf);
}

export const useInboxCount = () => useApp(inboxCount);

// --- what an item says ---

/** The item's conversation, when what it says is to be read: why an agent stopped, or is blocked, is on the item itself. */
const listedOf = (item: InboxItem): Listed | null =>
  "workspace" in item && item.kind !== "failed" && item.kind !== "blocked" && item.chat !== null ? { chat: item.chat, at: item.at, requests: item.requests } : null;

/** Keeps at hand what the listed conversations say. */
export function useReadItems(items: InboxItem[]) {
  useReadListed(useMemo(() => items.flatMap((item) => listedOf(item) ?? []), [items]));
}

const useItemSaid = (item: InboxItem) => useSaid(listedOf(item));

/** The conversation's last words, or what it asks, in a line; null while unknown. */
export function useItemText(item: InboxItem): string | null {
  const said = useItemSaid(item);
  if (!said || !("workspace" in item) || item.kind === "failed") return null;
  return bannerText(item.kind === "request" ? "needs_input" : "finished", item.chat ?? "", said);
}

/** What the item says in a line; `said` is what its conversation says, once known. */
export function lineOf(item: InboxItem, said: string | null): string {
  switch (item.kind) {
    case "request":
      return said ?? "Waits for your answer";
    case "failed":
      return item.error ? `Stopped: ${item.error}` : "Stopped by an error";
    case "blocked":
      return item.error ? `Blocked: ${item.error}` : "Blocked";
    case "login":
      return `Expired: ${goWithout(item.routines)}`;
    case "setup": {
      if (item.setup.retrying) return `Runs again in ${workspaceName(item.last)}`;
      const where = item.workspaces > 1 ? `${item.workspaces} workspaces, ${workspaceName(item.last)} last` : workspaceName(item.last);
      return `${where} · its dependencies may be missing`;
    }
    case "routine":
      return item.routine.error ?? "It could not start";
    case "review_start":
      return item.error;
    case "proposal":
      return plainText(item.proposal.what.title);
    case "review":
      return `${item.open} ${item.open === 1 ? "proposal" : "proposals"}, about ${minutesText(item.minutes)} a week to gain`;
    case "finished": {
      const run = runOf(item);
      return run?.state ? runText(run, run.state, said) : (said ?? "Finished");
    }
    case "reminder":
      return said ? `${ASKED} · ${said}` : ASKED;
    case "mention":
      return `${excerpt(item.mention.text)} · ${item.mention.share_title}`;
  }
}

/** What a reminder says of itself. */
export const ASKED = "You asked to be reminded";

/** Whether what the conversation asks is a permission, rather than a question. */
export const useAsksPermission = (item: InboxItem): boolean => useItemSaid(item)?.open_requests[0]?.request.type === "permission_request";

/** Whether it is to keep and run a command: a yes is for good, not for one call. */
export function useProposesRun(item: InboxItem): boolean {
  const asked = useItemSaid(item)?.open_requests[0]?.request;
  return asked?.type === "permission_request" && asked.tool_name === PROPOSE_RUN_COMMAND_TOOL;
}

// --- what the user does with one ---

/** Opens the item where it lives. */
export function openItem(item: InboxItem) {
  if (item.kind === "mention") return openMention(item.mention);
  if (item.kind === "review" || item.kind === "review_start") return showPage("reviews");
  // Several wait for it: the page lists them.
  if (item.kind === "login") return item.routines.length > 1 ? showPage("automations") : openAutomation(item.routines[0]!.id);
  if (item.kind === "routine" || item.kind === "proposal") return openAutomation(item.routine.id);
  if (item.kind === "setup") return selectWorkspace(item.last.id);
  // A review's conversation is no row of the sidebar.
  if (item.workspace.daily_review_date && item.chat) {
    openReviewConversation(item.workspace.id, item.chat).catch((error) => toast(`Could not open it: ${errorMessage(error)}`, "error"));
    return;
  }
  selectWorkspace(item.workspace.id);
  if (item.chat) selectChat(item.workspace.id, item.chat);
  setTab(item.workspace.id, "chat");
}

/** Has the review that could not start tried again now. */
export async function startReview() {
  try {
    useApp.setState({ reviews: await client.call("reviews.start", {}) });
  } catch (error) {
    toast(`Could not start the review: ${errorMessage(error)}`, "error");
  }
}

/** Answers as the card would with what it shows; false when the answer did not reach the agent. */
export async function answerPermission(item: ChatInboxItem, request: string, allow: boolean): Promise<boolean> {
  const run_command = useRunCommandDraft.getState()[request];
  const response: RequestResponse = allow ? { type: "allow", always: false, ...(run_command ? { run_command } : {}) } : { type: "deny", message: null };
  try {
    await client.call("chat.respond", { chat: item.chat!, request_id: request, response });
    return true;
  } catch (error) {
    toast(`Could not answer: ${errorMessage(error)}`, "error");
    return false;
  }
}

/** What the user adds to their answer, by proposal: it goes with the buttons as with the keys. */
export const useProposalNote = create<Record<string, string>>(() => ({}));

/** The answers on their way, by proposal: a yes or a no, wherever the proposal shows. */
export const useProposalAnswer = create<Record<string, boolean>>(() => ({}));

/** The user's answer to a change an automation proposes; false when it was not taken. */
export async function decideProposal({ routine, proposal }: Pick<ProposalItem, "routine" | "proposal">, accept: boolean): Promise<boolean> {
  if (proposal.id in useProposalAnswer.getState()) return false;
  const note = useProposalNote.getState()[proposal.id]?.trim() || undefined;
  useProposalAnswer.setState({ [proposal.id]: accept });
  try {
    upsertRoutine(await client.call("routine.decide", { routine: routine.id, proposal: proposal.id, accept, note }));
    useProposalNote.setState(({ [proposal.id]: _, ...others }) => others, true);
    void remindersDone(routine.workspace_id, proposal.chat_id);
    toast(accept ? `${routine.spec.name} makes the change: its pull request will come here` : `${routine.spec.name} will not propose it again`);
    return true;
  } catch (error) {
    toast(`Could not answer ${routine.spec.name}: ${errorMessage(error)}`, "error");
    return false;
  } finally {
    useProposalAnswer.setState(({ [proposal.id]: _, ...others }) => others, true);
  }
}

/** Takes an item out of the list without opening it: the user read what it says. */
export function markItemSeen(item: InboxItem) {
  if (item.kind === "mention") void markMentionSeen(item.mention.id);
  else if (item.kind === "setup") void setupSeen(item.setup);
  else if (item.kind === "finished" || item.kind === "failed") void setUnread(item.workspace.id, false);
  const about = conversationOf(item);
  if (about) void remindersDone(about.workspace, about.chat);
}

/** What the user dealt with takes its reminders along: they would stay in its place. */
const remindersDone = (workspace: string, chat: string | null) =>
  dropReminders(workspace, chat).catch((error) => toast(`Could not drop the reminder: ${errorMessage(error)}`, "error"));

/** Takes an item out of the list until a moment, or until something new happens to it. */
export async function putOff(item: InboxItem, until: Date) {
  const about = reminderTarget(item);
  if (about) return remindOf(about, until);
  if (canPutOff(item)) await keep(item.key, { at: eventOf(item), until: until.toISOString() }, `${itemName(item)} comes back ${momentText(until, new Date())}`);
}

/** What the user is to be reminded of: a workspace, or one of its conversations. */
export type Reminded = { workspace: WorkspaceInfo; chat?: string };

const keyOf = ({ workspace, chat }: Reminded) => reminderKey(workspace.id, chat);

/** Brings a workspace or a conversation to the Inbox at a moment, whether something waits there or not. */
export const remindOf = (about: Reminded, until: Date) =>
  keep(keyOf(about), { at: null, until: until.toISOString() }, `You will be reminded of ${workspaceName(about.workspace)} ${momentText(until, new Date())}`);

/** When the user is to be reminded of it, while that is to come. */
export function reminderToCome(about: Reminded): Date | null {
  const entry = useApp.getState().inboxLater.find(({ key }) => key === keyOf(about));
  return entry && !isBack(entry, new Date()) ? new Date(entry.until) : null;
}

export const cancelReminder = (about: Reminded) => keep(keyOf(about), null, `No reminder of ${workspaceName(about.workspace)} any more`);

// A workspace reminder shows its latest chat, but still belongs to the workspace.
function reminderTarget(item: InboxItem): Reminded | null {
  if (item.kind !== "reminder") return null;
  return { workspace: item.workspace, chat: remindedOf(item.key)?.chat ?? undefined };
}

export function bringBack(item: InboxItem) {
  const about = reminderTarget(item);
  return about ? cancelReminder(about) : keep(item.key, null, `${itemName(item)} is back in the Inbox`);
}

type Kept = Omit<InboxLater, "key"> | null;

const keptFor = (key: string): InboxLater | null => useApp.getState().inboxLater.find((entry) => entry.key === key) ?? null;

/** Keeps something until a moment, null taking it out, and says so (`told`) with the way back to what there was. */
async function keep(key: string, kept: Kept, told: string) {
  const before = keptFor(key);
  const made = await setLater(key, kept);
  if (made === undefined) return;
  const undo = () => {
    const now = keptFor(key);
    // Asked for again since, or dropped: that is not what this undoes.
    if ((now && now.id) !== (made && made.id)) return toast("Nothing undone: that was changed since");
    void setLater(key, before);
  };
  toast(told, "info", { label: "Undo", run: undo });
}

/** Gives it as the daemon keeps it, null once taken out; undefined when the daemon refused. */
async function setLater(key: string, kept: Kept): Promise<InboxLater | null | undefined> {
  try {
    return await setInboxLater(key, kept);
  } catch (error) {
    const what = remindedOf(key) ? `${kept ? "set" : "drop"} the reminder` : kept ? "put it off" : "bring it back";
    toast(`Could not ${what}: ${errorMessage(error)}`, "error");
  }
}

/** What an item is called. */
export function itemName(item: InboxItem): string {
  switch (item.kind) {
    case "mention":
      return item.mention.author.name || item.mention.author.email;
    case "review":
      return "Weekly review";
    case "review_start":
      return "Reviews";
    case "login":
      return item.login.label;
    case "routine":
    case "proposal":
      return item.routine.spec.name;
    case "setup":
      return `Setup of ${item.setup.repo} failed`;
    default:
      return item.routine?.spec.name || workspaceName(item.workspace);
  }
}
