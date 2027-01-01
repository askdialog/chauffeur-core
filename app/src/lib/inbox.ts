// What waits for the user across every workspace (docs/adr/inbox.md): agents asking or stopped,
// what is theirs to decide, and what is done and not looked at yet. Pure, from what the clients
// already hold: the Mac's Inbox, its count, the Dock and the phone all read the same list.
//
// Nothing enters without something to do about it, and an item leaves once it is dealt with. The
// user puts one off until a moment, or asks to be reminded of a conversation where nothing waits.

import type { ChatInfo, FailedSetup, InboxLater, Mentioned, ReviewSubject, ReviewsInfo, RoutineInfo, RoutineProposal, RoutineRun, WorkspaceInfo } from "@chauffeur/protocol";
import { type AwaitedLogin, awaitedLogins } from "./awaitedLogins";
import { isOpen } from "./reviewSubjects";
import { shownActivity } from "./workspaceActivity";

export type InboxGroup = "waiting" | "decide" | "look";
export const INBOX_GROUPS: InboxGroup[] = ["waiting", "decide", "look"];

/**
 * `at` is when its last event happened (RFC 3339), null when unknown. `reminder` is what brought it
 * back: it was put off until then, or the user asked to be reminded of its conversation.
 */
type Common = { key: string; at: string | null; reminder?: InboxLater };
/** An item about a workspace's chat; `chat` is null until the workspace's chats are known. A `reminder` is about one where nothing else waits. */
export type ChatInboxItem = Common & {
  kind: "request" | "failed" | "blocked" | "finished" | "reminder";
  workspace: WorkspaceInfo;
  chat: string | null;
  /** The automation the workspace runs, when it is one's. */
  routine: RoutineInfo | null;
  /** Why its agent stopped, or cannot do its work, when it said. */
  error: string | null;
  /** The ids of the requests the conversation waits on. */
  requests: string[];
};
/** A change an automation's run proposes, before any pull request (docs/adr/automations-propose.md). */
export type ProposalItem = Common & { kind: "proposal"; routine: RoutineInfo; proposal: RoutineProposal };
/** A login automations go without: asked once for them all (docs/adr/a-run-says-what-it-did.md). */
export type LoginItem = Common & { kind: "login" } & Pick<AwaitedLogin, "login" | "routines">;
/**
 * A repo's setup that fails (docs/adr/run-button-replaces-processes.md): one line for the repo, as one cause
 * fails it in workspace after workspace. `last` is where it did last, among `workspaces` of them.
 */
export type SetupItem = Common & { kind: "setup"; setup: FailedSetup; last: WorkspaceInfo; workspaces: number };
export type InboxItem =
  | ChatInboxItem
  | LoginItem
  | SetupItem
  | (Common & { kind: "routine"; routine: RoutineInfo })
  | ProposalItem
  | (Common & { kind: "subject"; subject: ReviewSubject })
  | (Common & { kind: "review_start"; error: string })
  | (Common & { kind: "mention"; mention: Mentioned });

const GROUP: Record<InboxItem["kind"], InboxGroup> = {
  request: "waiting",
  failed: "waiting",
  blocked: "waiting",
  login: "waiting",
  setup: "waiting",
  routine: "waiting",
  review_start: "waiting",
  proposal: "decide",
  subject: "decide",
  finished: "look",
  reminder: "look",
  mention: "look",
};

export const groupOf = (item: InboxItem): InboxGroup => GROUP[item.kind];

export type InboxSource = {
  workspaces: Record<string, WorkspaceInfo>;
  chats: Record<string, ChatInfo>;
  routines: Record<string, RoutineInfo>;
  /** Null until read. */
  answeringReviews?: ReadonlySet<string>;
  reviews: Pick<ReviewsInfo, "subjects" | "counted_week" | "not_started"> | null;
  mentions: Mentioned[];
  /** What the user put off or asked to be reminded of, in the order they did, and until when. */
  inboxLater: InboxLater[];
};

type Lists = { items: InboxItem[]; later: { item: InboxItem; entry: InboxLater }[] };

let known: { source: InboxSource; lists: Lists } | null = null;

/** What waits for the user in this state of the app: worked out once for all who show or count it. */
export function inboxListsOf(source: InboxSource): Lists {
  const { workspaces, chats, routines, reviews, answeringReviews, mentions, inboxLater } = source;
  const now = { workspaces, chats, routines, reviews, answeringReviews, mentions, inboxLater };
  if (!known || (Object.keys(now) as (keyof InboxSource)[]).some((key) => known!.source[key] !== now[key])) {
    known = { source: now, lists: inboxLists(now, new Date()) };
  }
  return known.lists;
}

export const inboxOf = (source: InboxSource): InboxItem[] => inboxListsOf(source).items;

/** How many items the Inbox has: the one number its entry, open or folded, and the Dock say. */
export const inboxCount = (source: InboxSource): number => inboxOf(source).length;

/** Everything that waits, by group then newest first; what the user put off left out. */
export const inboxItems = (source: InboxSource, now: Date): InboxItem[] => inboxLists(source, now).items;

/** What will return, soonest first, including reminders of conversations that already wait. */
export const laterItems = (source: InboxSource, now: Date) => inboxLists(source, now).later;

function inboxLists(source: InboxSource, now: Date): Lists {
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
    if (routine.error) items.push({ kind: "routine", key: routineErrorKey(routine.id, routine.error), at: null, routine });
  }
  const asking = Object.values(source.routines).filter((routine) => source.workspaces[routine.workspace_id]?.state === "ready");
  for (const { key, login, routines } of awaitedLogins(asking)) {
    const since = routines.map((routine) => routine.last_run!.started_at).sort();
    items.push({ kind: "login", key: loginItemKey(key), at: since[0]!, login, routines });
  }
  items.push(...failedSetups(Object.values(source.workspaces)));
  for (const subject of source.reviews?.subjects ?? []) {
    if (isOpen(subject) && !source.answeringReviews?.has(subject.id)) items.push({ kind: "subject", key: `subject:${subject.id}`, at: subject.first_proposed, subject });
  }
  const unstarted = source.reviews?.not_started;
  if (unstarted) items.push({ kind: "review_start", key: "review_start", at: unstarted.at, error: unstarted.error });
  for (const mention of source.mentions) {
    if (!mention.seen) items.push({ kind: "mention", key: `mention:${mention.id}`, at: new Date(mention.at).toISOString(), mention });
  }
  // A conversation has one line: a reminder marks the one it has, and adds one when nothing waits there. Of
  // several, the line is for the one that came last.
  const reminders = new Map<InboxItem, InboxLater>();
  const later: Lists["later"] = [];
  const byKey = new Map<string, InboxLater>();
  for (const entry of [...source.inboxLater].sort((a, b) => Date.parse(a.until) - Date.parse(b.until))) {
    byKey.set(entry.key, entry);
    const about = remindedOf(entry.key);
    const item = about && remindedItem(entry.key, about, source, chats, routines);
    if (!item) continue;
    if (!isBack(entry, now)) {
      if (item.chat && source.chats[item.chat]) later.push({ item, entry });
      continue;
    }
    const line = items.find((one) => {
      const own = conversationOf(one);
      return own?.workspace === about.workspace && (!about.chat || !own.chat || own.chat === about.chat);
    });
    if (!line) items.push(item);
    reminders.set(line ?? item, entry);
  }
  const waiting: InboxItem[] = [];
  for (const item of items) {
    const entry = item.kind === "reminder" ? undefined : byKey.get(item.key);
    // Something new since then: it is no longer what was put off.
    const putOff = entry && !(entry.at && isAfter(item.at, entry.at)) ? entry : undefined;
    const reminder = reminders.get(item);
    // Of Later and a reminder, the last one asked for holds: it keeps the item away, or brings it back.
    const last = putOff && reminder ? source.inboxLater.findLast((one) => one === putOff || one === reminder) : putOff ?? reminder;
    if (!last) waiting.push(item);
    else if (isBack(last, now)) waiting.push({ ...item, reminder: last });
    else if (canPutOff(item)) {
      const about = conversationOf(item);
      if (!about?.chat || !source.chats[about.chat]?.closed) later.push({ item, entry: last });
    }
  }
  later.sort((a, b) => Date.parse(a.entry.until) - Date.parse(b.entry.until));
  waiting.sort(byGroupThenNewest);
  // Keep the other items in date order and fill the review slots by weight.
  const proposals = waiting.filter((item) => item.kind === "subject").sort((a, b) => b.subject.weight.value - a.subject.weight.value);
  let next = 0;
  return { items: waiting.map((item) => item.kind === "subject" ? proposals[next++]! : item), later };
}

/** Whether its moment came. The daemon's word holds over a clock that is late, as a phone's may be. */
export const isBack = (entry: InboxLater, now: Date): boolean => !!entry.came_at || Date.parse(entry.until) <= now.getTime();

/** A conversation: its workspace, and its chat once known. */
type About = { workspace: string; chat: string | null };

/** The conversation an item is about, when it is about one. */
export function conversationOf(item: InboxItem): About | null {
  if ("workspace" in item) return { workspace: item.workspace.id, chat: item.chat };
  return item.kind === "proposal" ? { workspace: item.routine.workspace_id, chat: item.proposal.chat_id } : null;
}

/** The run an item is about, when its conversation is its automation's last one. */
export function runOf(item: InboxItem): RoutineRun | null {
  const run = "workspace" in item ? item.routine?.last_run : null;
  return run && "chat" in item && run.chat_id === item.chat ? run : null;
}

/** The key of a reminder: of a conversation, or of whatever its workspace's latest one is. */
export const reminderKey = (workspace: string, chat?: string): string => `reminder:${workspace}${chat ? `:${chat}` : ""}`;

/** What a reminder is about, by its key; null for the key of an item. */
export function remindedOf(key: string): About | null {
  const [kind, workspace, chat] = key.split(":");
  return kind === "reminder" && workspace ? { workspace, chat: chat ?? null } : null;
}

/** The line of a reminder; null once what it is about was put away: its workspace archived, its tab closed. */
function remindedItem(key: string, about: About, source: InboxSource, chats: Map<string, ChatInfo[]>, routines: Map<string, RoutineInfo>): ChatInboxItem | null {
  const workspace = source.workspaces[about.workspace];
  if (workspace?.state !== "ready") return null;
  const open = chats.get(workspace.id) ?? [];
  const chat = about.chat ? open.find((one) => one.id === about.chat) : latestOf(open);
  // Its conversations may not be read yet.
  if (about.chat && !chat && Object.values(source.chats).some((one) => one.workspace_id === workspace.id)) return null;
  return {
    kind: "reminder",
    key,
    at: chat?.last_activity_at ?? null,
    workspace,
    chat: chat?.id ?? about.chat,
    routine: routines.get(workspace.id) ?? null,
    error: null,
    requests: [],
  };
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
  const run = routine?.last_run;
  // Blocked for lack of a login, the login is what waits. Paused since, it is dealt with.
  const dealtWith = routine?.state === "paused" && run?.trigger === "schedule";
  if (run?.state === "blocked" && !run.logins?.length && !dealtWith) {
    waiting.push({ ...item("blocked", null), key: `blocked:${run.chat_id}`, at: run.said_at ?? run.started_at, chat: run.chat_id, error: run.summary ?? null });
  }
  // A review's report is read from Reviews, and its prepared fixes are decided with it, as a run
  // is with the change it proposes: only a question of theirs is the user's to answer here.
  if (workspace.daily_review_date || prepared || routine?.proposal || !workspace.unread) return waiting;
  // That run waits as said above, or its agent is started again soon: only what another conversation did since is news.
  if (run?.state === "blocked" || run?.state === "retries") {
    chats = chats.filter((chat) => chat.id !== run.chat_id && isAfter(chat.last_activity_at, workspace.seen_at));
    if (chats.length === 0) return waiting;
  }
  // A failure seen already does not come back with what another conversation just finished.
  const stopped = chats.filter(
    (chat) => (chat.status === "error" || (chat.status === "idle" && chat.last_turn_error != null)) && isAfter(chat.last_activity_at, workspace.seen_at),
  );
  const failed = stopped.length > 0 ? stopped.map((chat) => item("failed", chat)) : workspace.activity === "error" && chats.length === 0 ? [item("failed", null)] : [];
  if (waiting.length > 0 || failed.length > 0) return [...waiting, ...failed];
  // Its conversations say whether it works, once known: the workspace may still tell of a failure seen.
  const works = chats.some((chat) => chat.status === "working" || chat.status === "starting");
  if (works || workspace.running_tasks > 0 || (chats.length === 0 && shownActivity(workspace) !== "idle")) return [];
  return [item("finished", latestOf(chats))];
}

const latestOf = (chats: ChatInfo[]) =>
  chats.reduce<ChatInfo | null>((a, b) => ((a?.last_activity_at ?? "") >= (b.last_activity_at ?? "") && a ? a : b), null);

/** The workspaces where an agent prepared the fix of a subject the user has not decided. */
function undecidedFixes(reviews: InboxSource["reviews"]): Set<string> {
  return new Set((reviews?.subjects ?? []).filter(isOpen).flatMap((subject) => subject.code_fix?.workspace_id ?? []));
}

/** One line per repo, about the last workspace where its setup failed and no agent works: one there may be at it. */
function failedSetups(workspaces: WorkspaceInfo[]): SetupItem[] {
  const byRepo = new Map<string, { setup: FailedSetup; workspace: WorkspaceInfo }[]>();
  for (const workspace of workspaces) {
    if (workspace.state !== "ready") continue;
    for (const setup of workspace.failed_setups ?? []) byRepo.set(setup.repo, [...(byRepo.get(setup.repo) ?? []), { setup, workspace }]);
  }
  return [...byRepo].flatMap(([repo, all]) => {
    const [last] = all.filter(({ workspace }) => shownActivity(workspace) !== "working").sort((a, b) => Date.parse(b.setup.ended_at) - Date.parse(a.setup.ended_at));
    if (!last) return [];
    const { setup, workspace } = last;
    // How it fails is part of the item: failing the same way elsewhere is no news, another way is.
    const key = `setup:${repo}:${digestOf(`${setup.exit_code} ${setup.command}`)}`;
    return [{ kind: "setup", key, at: setup.ended_at, setup, last: workspace, workspaces: new Set(all.map((one) => one.workspace.id)).size }];
  });
}

// The mobile host can name these from a single routine update, before reading the whole Inbox.
export const loginItemKey = (key: string) => `login:${digestOf(key)}`;
export const routineErrorKey = (id: string, error: string) => `routine:${id}:${digestOf(error)}`;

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
export const canPutOff = (item: InboxItem): boolean => !("workspace" in item) || item.kind === "reminder" || item.at !== null;

function byGroupThenNewest(a: InboxItem, b: InboxItem): number {
  const group = INBOX_GROUPS.indexOf(groupOf(a)) - INBOX_GROUPS.indexOf(groupOf(b));
  return group || newestOf(b).localeCompare(newestOf(a)) || a.key.localeCompare(b.key);
}

/**
 * What Later keeps of when the item's last event was: anything after it brings the item back. A setup that
 * fails the same way in one more workspace is no event.
 */
export const eventOf = (item: InboxItem): string | null => (item.kind === "setup" ? null : item.at);

/** An item that comes back is news, however old what it is about. */
const newestOf = ({ at, reminder }: InboxItem): string => (reminder && !isAfter(at, reminder.until) ? reminder.until : at) ?? "";

/** Until this hour it is still the night: the morning to come is the day's own. */
const NIGHT_ENDS = 5;

/** The morning to come at nine, local time: the usual Later. */
export function laterUntil(now: Date): Date {
  return morning(now, now.getHours() < NIGHT_ENDS ? 0 : 1);
}

const morning = (now: Date, days: number) => new Date(now.getFullYear(), now.getMonth(), now.getDate() + days, 9);

/** How far a moment may be, in days: the daemon refuses further (`DAYS_MAX` in `inbox.rs`). */
export const LATER_DAYS_MAX = 31;

/** The moments offered to put an item off or to be reminded; the user may also pick their own. */
export type LaterChoice = "30m" | "1h" | "3h" | "tomorrow" | "monday";

/** The choices in the order they show, each with its moment; Monday only when it is not the morning to come. */
export function laterChoices(now: Date): { choice: LaterChoice; at: Date }[] {
  const inMinutes = (minutes: number) => new Date(now.getTime() + minutes * 60_000);
  const tomorrow = laterUntil(now);
  const monday = morning(now, (8 - now.getDay()) % 7 || 7);
  return [
    { choice: "30m", at: inMinutes(30) },
    { choice: "1h", at: inMinutes(60) },
    { choice: "3h", at: inMinutes(180) },
    { choice: "tomorrow", at: tomorrow },
    ...(monday > tomorrow ? [{ choice: "monday" as const, at: monday }] : []),
  ];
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
  if (item.kind === "setup") return "agents";
  return !("workspace" in item) || item.routine ? "automations" : "agents";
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
  if (inside && last && last.kind !== "subject") return last;
  return items.find((item) => item.key === last?.key) ?? items[Math.min(index, items.length - 1)] ?? null;
}

/** An automation with the change it proposes only while an answer can be taken: put away with its workspace, nothing could be made of one. */
export function answerable(routine: RoutineInfo, workspace: WorkspaceInfo | undefined): RoutineInfo {
  return workspace?.state === "ready" ? routine : { ...routine, proposal: undefined };
}

/** What the Dock says of the Inbox's `count`: the number, or a dot for who wants none. */
export function dockLabel(count: number, prefs: { badge: boolean; count: boolean }): string | undefined {
  if (!prefs.badge || count === 0) return;
  return prefs.count ? String(count) : "•";
}
