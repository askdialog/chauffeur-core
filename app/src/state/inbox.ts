// The Inbox (docs/adr/inbox.md) as the app shows it: what each conversation says in a line, and
// what the user does with an item. What waits is worked out in `lib/inbox.ts`.

import type { RequestResponse, WaitResult } from "@chauffeur/protocol";
import { useEffect } from "react";
import { create } from "zustand";
import { bannerText } from "@/lib/bannerText";
import { workspaceName } from "@/lib/format";
import { canPutOff, type ChatInboxItem, type InboxItem, inboxOf, laterUntil, type ProposalItem } from "@/lib/inbox";
import { errorMessage } from "@/lib/rpc";
import { client, loadInboxLater, openMention, openReviewConversation, selectChat, selectWorkspace, setTab, showPage, toast, upsertRoutine, useApp } from "./app";

export const useInbox = () => useApp(inboxOf);

// --- what an item says ---

type Said = Pick<WaitResult, "last_text" | "open_requests">;
/** What the listed conversations say or ask, by item, moment and requests: anything new is read again. */
const useSaid = create<Record<string, Said>>(() => ({}));
const saidKey = (item: ChatInboxItem) => `${item.key}@${item.at}#${item.requests.join()}`;

/** Conversations read at a time, whatever the length of the list. */
const READS = 3;
let wanted: ChatInboxItem[] = [];
const reading = new Set<string>();

/** Reads the conversations not known yet, from the top of the list. */
function readNext() {
  while (reading.size < READS) {
    const item = wanted.find((one) => !reading.has(saidKey(one)) && !(saidKey(one) in useSaid.getState()));
    if (!item) return;
    void read(item, saidKey(item)).then(readNext);
  }
}

async function read(item: ChatInboxItem, key: string): Promise<void> {
  reading.add(key);
  try {
    const { last_text, open_requests } = await client.call("workspace.wait", { workspace: item.chat!, timeout_secs: 0 });
    // Out of the list meanwhile, or asking something else: not kept.
    if (wanted.some((one) => saidKey(one) === key)) useSaid.setState({ [key]: { last_text, open_requests } });
  } catch (error) {
    // Read again when the list next changes, as after a reconnection.
    wanted = wanted.filter((one) => saidKey(one) !== key);
    console.warn("what an item of the Inbox says", errorMessage(error));
  } finally {
    reading.delete(key);
  }
}

/** Keeps at hand what the listed conversations say, and nothing of those that left. */
export function useReadItems(items: InboxItem[]) {
  useEffect(() => {
    // Why an agent stopped is on the item itself.
    wanted = items.filter((item): item is ChatInboxItem => "workspace" in item && item.kind !== "failed" && item.chat !== null);
    const keep = new Set(wanted.map(saidKey));
    const said = useSaid.getState();
    if (Object.keys(said).some((key) => !keep.has(key))) {
      useSaid.setState(Object.fromEntries(Object.entries(said).filter(([key]) => keep.has(key))), true);
    }
    readNext();
  }, [items]);
  useEffect(
    () => () => {
      wanted = [];
    },
    [],
  );
}

const useItemSaid = (item: InboxItem) => useSaid((s) => ("workspace" in item ? (s[saidKey(item)] ?? null) : null));

/** The conversation's last words, or what it asks, in a line; null while unknown. */
export function useItemText(item: InboxItem): string | null {
  const said = useItemSaid(item);
  if (!said || !("workspace" in item) || item.kind === "failed") return null;
  return bannerText(item.kind === "request" ? "needs_input" : "finished", item.chat ?? "", said);
}

/** Whether what the conversation asks is a permission, rather than a question. */
export const useAsksPermission = (item: InboxItem): boolean => useItemSaid(item)?.open_requests[0]?.request.type === "permission_request";

// --- what the user does with one ---

/** Opens the item where it lives. */
export function openItem(item: InboxItem) {
  if (item.kind === "mention") return openMention(item.mention);
  if (item.kind === "review") return showPage("reviews");
  if (item.kind === "routine" || item.kind === "proposal") {
    selectWorkspace(item.routine.workspace_id);
    return setTab(item.routine.workspace_id, "routine");
  }
  // A review's conversation is no row of the sidebar.
  if (item.workspace.daily_review_date && item.chat) {
    openReviewConversation(item.workspace.id, item.chat).catch((error) => toast(`Could not open it: ${errorMessage(error)}`, "error"));
    return;
  }
  selectWorkspace(item.workspace.id);
  if (!item.chat) return;
  selectChat(item.workspace.id, item.chat);
  setTab(item.workspace.id, "chat");
}

/** False when the answer did not reach the agent. */
export async function answerPermission(item: ChatInboxItem, request: string, allow: boolean): Promise<boolean> {
  const response: RequestResponse = allow ? { type: "allow", always: false } : { type: "deny", message: null };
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
    toast(accept ? `${routine.spec.name} makes the change: its pull request will come here` : `${routine.spec.name} will not propose it again`);
    return true;
  } catch (error) {
    toast(`Could not answer ${routine.spec.name}: ${errorMessage(error)}`, "error");
    return false;
  } finally {
    useProposalAnswer.setState(({ [proposal.id]: _, ...others }) => others, true);
  }
}

/** Takes an item out of the list until the next morning, or until something new happens to it. */
export async function putOff(item: InboxItem) {
  if (!canPutOff(item)) return;
  const until = laterUntil(new Date());
  if (!(await setLater(item.key, item.at, until.toISOString()))) return;
  const when = until.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  toast(`${itemName(item)} comes back tomorrow at ${when}`, "info", { label: "Undo", run: () => setLater(item.key, null, null) });
}

/** False when the daemon refused; the list is then as the daemon has it. */
async function setLater(key: string, at: string | null, until: string | null): Promise<boolean> {
  // Shown at once; the daemon's answer confirms it.
  useApp.setState((s) => ({ inboxLater: [...s.inboxLater.filter((entry) => entry.key !== key), ...(until ? [{ key, at, until }] : [])] }));
  try {
    const { later } = await client.call("inbox.set_later", { key, at: at ?? undefined, until: until ?? undefined });
    useApp.setState({ inboxLater: later });
    return true;
  } catch (error) {
    toast(`Could not ${until ? "put it off" : "bring it back"}: ${errorMessage(error)}`, "error");
    useApp.setState((s) => ({ inboxLater: s.inboxLater.filter((entry) => entry.key !== key) }));
    await loadInboxLater();
    return false;
  }
}

/** What an item is called. */
export function itemName(item: InboxItem): string {
  switch (item.kind) {
    case "mention":
      return item.mention.author.name || item.mention.author.email;
    case "review":
      return "Weekly review";
    case "routine":
    case "proposal":
      return item.routine.spec.name;
    default:
      return item.routine?.spec.name || workspaceName(item.workspace);
  }
}
