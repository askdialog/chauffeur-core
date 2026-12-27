// What waits for the user across every workspace (docs/adr/inbox.md): agents asking or stopped,
// what is theirs to decide, and what is done and not looked at yet. Pure, from what the clients
// already hold: the Mac's Inbox, its count, the Dock and the phone all read the same list.
//
// Nothing enters without something to do about it, and an item leaves once it is dealt with.

import type { ChatInfo, InboxLater, Mentioned, ReviewsInfo, RoutineInfo, RoutineProposal, WorkspaceInfo } from "@chauffeur/protocol";
import { isOpen } from "./reviewSubjects";
import { shownActivity } from "./workspaceActivity";

export type InboxGroup = "waiting" | "decide" | "look";
export const INBOX_GROUPS: InboxGroup[] = ["waiting", "decide", "look"];

/** `at` is when its last event happened (RFC 3339), null when unknown. */
type Common = { key: string; at: string | null };
/** An item about a workspace's chat; `chat` is null until the workspace's chats are known. */
export type ChatInboxItem = Common & {
  kind: "request" | "failed" | "finished";
  workspace: WorkspaceInfo;
  chat: string | null;
  /** The automation the workspace runs, when it is one's. */
  routine: RoutineInfo | null;
  /** Why its agent stopped, when it said. */
  error: string | null;
  /** The ids of the requests the conversation waits on. */
  requests: string[];
};
/** A change an automation's run proposes, before any pull request (docs/adr/automations-propose.md). */
export type ProposalItem = Common & { kind: "proposal"; routine: RoutineInfo; proposal: RoutineProposal };
export type InboxItem =
  | ChatInboxItem
  | (Common & { kind: "routine"; routine: RoutineInfo })
  | ProposalItem
  | (Common & { kind: "review"; open: number; minutes: number })
  | (Common & { kind: "mention"; mention: Mentioned });

const GROUP: Record<InboxItem["kind"], InboxGroup> = {
  request: "waiting",
  failed: "waiting",
  routine: "waiting",
  proposal: "decide",
  review: "decide",
  finished: "look",
  mention: "look",
};

export const groupOf = (item: InboxItem): InboxGroup => GROUP[item.kind];

export type InboxSource = {
  workspaces: Record<string, WorkspaceInfo>;
  chats: Record<string, ChatInfo>;
  routines: Record<string, RoutineInfo>;
  /** Null until read. */
  reviews: Pick<ReviewsInfo, "subjects" | "counted_week"> | null;
  mentions: Mentioned[];
  /** What the user put off, until when. */
  inboxLater: InboxLater[];
};

let known: { source: InboxSource; items: InboxItem[] } | null = null;

/** What waits for the user in this state of the app: worked out once for all who show or count it. */
export function inboxOf(source: InboxSource): InboxItem[] {
  const { workspaces, chats, routines, reviews, mentions, inboxLater } = source;
  const now = { workspaces, chats, routines, reviews, mentions, inboxLater };
  if (!known || (Object.keys(now) as (keyof InboxSource)[]).some((key) => known!.source[key] !== now[key])) {
    known = { source: now, items: inboxItems(now, new Date()) };
  }
  return known.items;
}

/** Everything that waits, by group then newest first; what the user put off left out. */
export function inboxItems(source: InboxSource, now: Date): InboxItem[] {
  const routines = new Map(Object.values(source.routines).map((routine) => [routine.workspace_id, routine]));
  const chats = new Map<string, ChatInfo[]>();
  for (const chat of Object.values(source.chats)) {
    if (chat.closed) continue;
    const own = chats.get(chat.workspace_id);
    if (own) own.push(chat);
    else chats.set(chat.workspace_id, [chat]);
  }
  const prepared = undecidedFixes(source.reviews);
  const items: InboxItem[] = Object.values(source.workspaces).flatMap((workspace) =>
    workspace.state === "ready"
      ? ofWorkspace(workspace, chats.get(workspace.id) ?? [], routines.get(workspace.id) ?? null, prepared.has(workspace.id))
      : [],
  );
  for (const routine of Object.values(source.routines)) {
    const { proposal } = answerable(routine, source.workspaces[routine.workspace_id]);
    if (proposal) items.push({ kind: "proposal", key: `proposal:${proposal.id}`, at: proposal.created_at, routine, proposal });
    // The reason is part of the item: another one is news, however long the first was put off.
    if (routine.error) items.push({ kind: "routine", key: `routine:${routine.id}:${digestOf(routine.error)}`, at: null, routine });
  }
  const review = reviewItem(source.reviews);
  if (review) items.push(review);
  for (const mention of source.mentions) {
    if (!mention.seen) items.push({ kind: "mention", key: `mention:${mention.id}`, at: new Date(mention.at).toISOString(), mention });
  }
  const later = new Map(source.inboxLater.map((entry) => [entry.key, entry]));
  return items.filter((item) => !putOff(item, later.get(item.key), now)).sort(byGroupThenNewest);
}

function ofWorkspace(workspace: WorkspaceInfo, chats: ChatInfo[], routine: RoutineInfo | null, prepared: boolean): ChatInboxItem[] {
  const item = (kind: ChatInboxItem["kind"], chat: ChatInfo | null): ChatInboxItem => ({
    kind,
    key: `${kind}:${kind === "finished" ? workspace.id : (chat?.id ?? workspace.id)}`,
    at: chat?.last_activity_at ?? null,
    workspace,
    chat: chat?.id ?? null,
    routine,
    error: (kind === "failed" && chat?.last_turn_error) || null,
    requests: (kind === "request" && chat?.open_requests) || [],
  });
  // The workspace says what it is at before its chats are read, as after a reconnection.
  const asking = workspace.activity === "needs_input" ? chats.filter((chat) => chat.status === "needs_input") : [];
  const waiting = asking.length > 0 ? asking.map((chat) => item("request", chat)) : workspace.activity === "needs_input" ? [item("request", null)] : [];
  // A review's report is read from Reviews, and its prepared fixes are decided with it, as a run
  // is with the change it proposes: only a question of theirs is the user's to answer here.
  if (workspace.daily_review_date || prepared || routine?.proposal || !workspace.unread) return waiting;
  // A failure seen already does not come back with what another conversation just finished.
  const stopped = chats.filter(
    (chat) => (chat.status === "error" || (chat.status === "idle" && chat.last_turn_error != null)) && isAfter(chat.last_activity_at, workspace.seen_at),
  );
  const failed = stopped.length > 0 ? stopped.map((chat) => item("failed", chat)) : workspace.activity === "error" && chats.length === 0 ? [item("failed", null)] : [];
  if (waiting.length > 0 || failed.length > 0) return [...waiting, ...failed];
  // Its conversations say whether it works, once known: the workspace may still tell of a failure seen.
  const works = chats.some((chat) => chat.status === "working" || chat.status === "starting");
  if (works || workspace.running_tasks > 0 || (chats.length === 0 && shownActivity(workspace) !== "idle")) return [];
  const last = chats.reduce<ChatInfo | null>((a, b) => ((a?.last_activity_at ?? "") >= (b.last_activity_at ?? "") && a ? a : b), null);
  return [item("finished", last)];
}

/** The workspaces where an agent prepared the fix of a subject the user has not decided. */
function undecidedFixes(reviews: InboxSource["reviews"]): Set<string> {
  return new Set((reviews?.subjects ?? []).filter(isOpen).flatMap((subject) => subject.code_fix?.workspace_id ?? []));
}

function reviewItem(reviews: InboxSource["reviews"]): InboxItem | null {
  const open = (reviews?.subjects ?? []).filter(isOpen);
  if (open.length === 0) return null;
  const minutes = open.reduce((sum, subject) => sum + subject.weight.value, 0);
  // The weekly count is as of its Sunday at 18:00, local time.
  const at = reviews?.counted_week ? new Date(`${reviews.counted_week}T18:00:00`) : null;
  return { kind: "review", key: "review", at: at && !Number.isNaN(at.getTime()) ? at.toISOString() : null, open: open.length, minutes };
}

/** Put off until later, and nothing new happened since. */
function putOff(item: InboxItem, entry: InboxLater | undefined, now: Date): boolean {
  if (!entry || Date.parse(entry.until) <= now.getTime()) return false;
  return !(entry.at && isAfter(item.at, entry.at));
}

/** A text in a few characters, to tell one from another. */
function digestOf(text: string): string {
  let hash = 5381;
  for (let i = 0; i < text.length; i++) hash = (hash * 33) ^ text.charCodeAt(i);
  return (hash >>> 0).toString(36);
}

/** Whether `at` comes after `before`; anything known comes after never. */
export function isAfter(at: string | null | undefined, before: string | null | undefined): boolean {
  if (!at) return !before;
  return !before || Date.parse(at) > Date.parse(before);
}

/** Whether Later can take the item out: what a conversation is at must be known, to tell when it changes. */
export const canPutOff = (item: InboxItem): boolean => !("workspace" in item) || item.at !== null;

function byGroupThenNewest(a: InboxItem, b: InboxItem): number {
  const group = INBOX_GROUPS.indexOf(groupOf(a)) - INBOX_GROUPS.indexOf(groupOf(b));
  return group || (b.at ?? "").localeCompare(a.at ?? "") || a.key.localeCompare(b.key);
}

/** When Later brings an item back: the next morning at nine, local time. */
export function laterUntil(now: Date): Date {
  return new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 9);
}

/** When the next item put off comes back, for the list to be read again then. */
export function nextReturn(later: InboxLater[], now: Date): Date | null {
  const times = later.map((entry) => Date.parse(entry.until)).filter((time) => time > now.getTime());
  return times.length > 0 ? new Date(Math.min(...times)) : null;
}

/** `45 min`, `1 h 50 min`, `3 h`. */
export function minutesText(minutes: number): string {
  const whole = Math.round(minutes);
  if (whole < 60) return `${whole} min`;
  return `${Math.floor(whole / 60)} h${whole % 60 ? ` ${whole % 60} min` : ""}`;
}

/** The filters of the page, in order: whose items they show. */
export const INBOX_FILTERS = ["agents", "automations", "team"] as const;
export type InboxFilter = (typeof INBOX_FILTERS)[number];

export function filterOf(item: InboxItem): InboxFilter {
  if (item.kind === "mention") return "team";
  return item.kind === "routine" || item.kind === "proposal" || item.kind === "review" || item.routine ? "automations" : "agents";
}

/** The filters worth showing: none while every item is of the same kind. */
export function filtersOf(items: InboxItem[]): InboxFilter[] {
  const some = INBOX_FILTERS.filter((filter) => items.some((item) => filterOf(item) === filter));
  return some.length > 1 ? some : [];
}

/** What an item shows beside the list: its conversation, the same whatever it waits for. */
export const shownKey = (item: InboxItem): string => ("workspace" in item && item.chat) || item.key;

/**
 * Which item is shown: the last one while it waits, or what its conversation waits for now. Once
 * dealt with, the one that took its place (`index`, where it was), so that one leads to the next;
 * not while the user is in that conversation (`inside`), where what they type next is meant for it.
 */
export function shownItem(items: InboxItem[], last: InboxItem | null, index: number, inside: boolean): InboxItem | null {
  const own = last && items.filter((item) => shownKey(item) === shownKey(last));
  const still = own && (own.find((item) => item.key === last.key) ?? own[0]);
  if (still) return still;
  // The key may now tell of another conversation of the workspace: not where the user is writing.
  if (inside && last) return last;
  return items.find((item) => item.key === last?.key) ?? items[Math.min(index, items.length - 1)] ?? null;
}

/** An automation with the change it proposes only while an answer can be taken: put away with its workspace, nothing could be made of one. */
export function answerable(routine: RoutineInfo, workspace: WorkspaceInfo | undefined): RoutineInfo {
  return workspace?.state === "ready" ? routine : { ...routine, proposal: undefined };
}

/** Whether an agent or a person waits for the user: what the Dock counts. */
const isWaitedFor = (item: InboxItem): boolean => groupOf(item) === "waiting" || item.kind === "proposal" || item.kind === "mention";

/** What the Dock says: how many agents and people wait for the user, a dot for work done and not looked at. */
export function dockLabel(items: InboxItem[], prefs: { badge: boolean; count: boolean }): string | undefined {
  if (!prefs.badge) return;
  // A conversation counts once, whatever waits in it.
  const waiting = new Set(items.filter(isWaitedFor).map(placeOf));
  if (waiting.size > 0 && prefs.count) return String(waiting.size);
  return waiting.size > 0 || items.some((item) => item.kind === "finished") ? "•" : undefined;
}

function placeOf(item: InboxItem): string {
  if (item.kind === "mention") return item.mention.chat ?? `${item.mention.share_id}:${item.mention.thread}`;
  if (item.kind === "proposal") return item.proposal.chat_id;
  return "workspace" in item ? (item.chat ?? item.workspace.id) : item.key;
}
