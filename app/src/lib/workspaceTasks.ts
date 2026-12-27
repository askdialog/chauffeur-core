// A workspace's tasks as its Tasks view groups them (docs/adr/tasks-replace-the-board-tab.md): what waits
// for the user, the pull requests to review, what works now, the board's steps to come, what is done. It
// sorts what the app already knows of the workspace, its child workspaces, its chats and their pull
// requests, and reads nothing itself. Pure, with relative imports only: the phone app takes it as it is.

import type { AgentKind, Board, BoardStep, ChatInfo, ChatStatus, PrInfo, TaskKind, WorkspaceInfo } from "@chauffeur/protocol";
import { opening } from "./bannerText";
import { type ChatItem, type ChatView, openRequests, shortToolName, type TaskView, taskStep } from "./chat";
import { chatLabel, chatTabStatus } from "./chatTabs";
import type { ChildRequest } from "./childRequests";
import { relativeTo } from "./files";
import { workspaceName } from "./format";
import { type PrStatusKind, prStatusKind } from "./prSummary";
import { nestTasks, taskLines } from "./tasks";
import { shownActivity } from "./workspaceActivity";

/** What a task is: a child workspace, a delegated chat, another chat, or a task a chat's agent runs. */
export type WorkKind = "child" | "delegated" | "chat" | TaskKind;

export const WORK_LABEL: Record<WorkKind, string> = {
  child: "Child workspace",
  delegated: "Delegated chat",
  chat: "Chat",
  subagent: "Subagent",
  command: "Command",
  other: "Task",
};

/** Where a chat stands. */
export type ChatStep = {
  /** What its agent did last in the turn under way; null before its first step. */
  text: string | null;
  /** When that turn began; null when nothing read of the chat says it. */
  since: string | null;
  /** Its last turn ended on an error: its status does not say so, only its conversation. */
  failed?: boolean;
};

/** A step as its editor opened on it, and its place on the board. */
export type EditedStep = { step: BoardStep; place: number };

export type TasksInput = {
  workspace: WorkspaceInfo;
  /** Every workspace known, archived ones too: its children are found among them. */
  workspaces: readonly WorkspaceInfo[];
  /** The chats known of the workspace and of its children, closed ones too. */
  chats: readonly ChatInfo[];
  /** The chat on screen, which shows its own requests; null while another view hides it. */
  shownChat: string | null;
  /** Open requests by workspace, its own and each child's: absent until read, empty when they cannot be. */
  requests: Readonly<Record<string, readonly ChildRequest[]>>;
  /** The tasks the agent of each of its chats runs now. */
  running: Readonly<Record<string, readonly TaskView[]>>;
  /** Where the chats stand, its own and its children's, when known. */
  steps: Readonly<Record<string, ChatStep>>;
  /** Pull requests by workspace, as last read. */
  prs: Readonly<Record<string, readonly PrInfo[]>>;
  /** Null until read, or when it cannot be. */
  board: Board | null;
  /** The steps being edited: each keeps the place its editor opened at, whatever becomes of it until it closes. */
  edited: readonly EditedStep[];
};

/** Where a task's name leads: a workspace, on one of its chats. */
type Place = { workspaceId: string; chatId: string | null };

export type WaitingTask = Place & {
  key: string;
  kind: "child" | "delegated" | "chat";
  name: string;
  agent: AgentKind | null;
  /** When it was asked; null when not known. */
  since: string | null;
  /** Null for a child whose requests could not be read: it is answered there. */
  request: ChildRequest | null;
};

export type ReviewTask = {
  key: string;
  pr: PrInfo;
  status: PrStatusKind;
  /** The child it comes from; null for the workspace's own. */
  child: WorkspaceInfo | null;
};

export type WorkingTask = Place & {
  key: string;
  kind: Exclude<WorkKind, "chat">;
  name: string;
  agent: AgentKind | null;
  since: string | null;
  step: string | null;
  /** How deep it sits under the agent that started it. */
  depth: number;
  /** What Stop ends: the turns of these chats, or this task of a chat; null when it is only stopped where it runs. */
  stop: { chats: string[] } | { chat: string; task: string } | null;
};

export type DoneTask = { key: string; at: string | null; /** Its agent stopped on an error. */ failed: boolean } & (
  | (Place & { kind: "child" | "delegated"; name: string })
  | { kind: "pr"; pr: PrInfo; child: WorkspaceInfo | null }
  | { kind: "step"; step: BoardStep }
);

export type WorkspaceTasks = {
  waiting: WaitingTask[];
  review: ReviewTask[];
  working: WorkingTask[];
  /** The board's steps not done, in its order. */
  next: BoardStep[];
  done: DoneTask[];
};

export function workspaceTasks(input: TasksInput): WorkspaceTasks {
  const { workspace } = input;
  // One level, as the daemon allows: a child has no children.
  const children = input.workspaces.filter((w) => w.parent_id === workspace.id).sort(byCreation);
  const chats = new Map<string, ChatInfo[]>([workspace, ...children].map((of) => [of.id, []]));
  for (const chat of [...input.chats].sort(byCreation)) chats.get(chat.workspace_id)?.push(chat);
  const chatsOf = (of: WorkspaceInfo) => chats.get(of.id) ?? [];
  const own = chatsOf(workspace);
  const steps = placedSteps(input);
  return {
    waiting: waitingTasks(input, children, own),
    review: pullRequests(input, children)
      .filter(({ pr }) => pr.state === "OPEN" && !pr.is_draft && pr.checks === "SUCCESS")
      .map(({ key, pr, child, all }) => ({ key, pr, child, status: prStatusKind(pr, [...all]) })),
    working: [...children.flatMap((child) => childAtWork(input, child, chatsOf(child))), ...chatsAtWork(input, own)],
    next: steps.filter(({ as }) => as.status !== "done").map(({ step }) => step),
    done: doneTasks(input, children, own, chatsOf, steps),
  };
}

/** What the view's tab counts: the tasks that wait for the user, and every one that is not done. */
export function taskCounts(tasks: WorkspaceTasks): { waiting: number; open: number } {
  const waiting = tasks.waiting.length;
  return { waiting, open: waiting + tasks.review.length + tasks.working.length + tasks.next.length };
}

/** Whether a child workspace or a delegated chat has a task in the first three groups: what opens the view by itself. */
export function fromOthers({ waiting, review, working }: WorkspaceTasks): boolean {
  return [...waiting, ...working].some((task) => task.kind === "child" || task.kind === "delegated") || review.some((task) => task.child);
}

const byCreation = (a: { created_at: string }, b: { created_at: string }) => a.created_at.localeCompare(b.created_at);

const inTurn = (chat: ChatInfo) => chat.status === "working" || chat.status === "starting";

/**
 * When a chat's turn under way began, as its changes of status tell: noted as it goes to work, `known`
 * until it rests. Undefined at rest, or when the turn began before the chat was heard of.
 */
export function turnStart(before: ChatStatus | undefined, after: ChatStatus, known: string | undefined, at: string): string | undefined {
  const active = (status: ChatStatus) => status === "working" || status === "starting" || status === "needs_input";
  if (!active(after)) return undefined;
  return (before ? !active(before) : after === "starting") ? at : known;
}

/** Whether the agent of a chat has done anything. */
const worked = (chat: ChatInfo) => chat.last_activity_at !== null && chat.last_activity_at !== chat.created_at;

function waitingTasks(input: TasksInput, children: WorkspaceInfo[], own: ChatInfo[]): WaitingTask[] {
  const asked = (request: ChildRequest, kind: WaitingTask["kind"], name: string): WaitingTask => ({
    key: `${request.chatId}:${request.item.requestId}`,
    kind,
    name,
    agent: input.chats.find((chat) => chat.id === request.chatId)?.agent ?? null,
    since: request.item.ts || null,
    request,
    workspaceId: request.workspace.id,
    chatId: request.chatId,
  });
  const tasks = children
    .filter((child) => child.state === "ready" && child.activity === "needs_input")
    .flatMap((child): WaitingTask[] => {
      const requests = input.requests[child.id];
      if (requests?.length === 0) {
        return [{ key: child.id, kind: "child", name: workspaceName(child), agent: null, since: null, request: null, workspaceId: child.id, chatId: null }];
      }
      return (requests ?? []).map((request) => asked(request, "child", workspaceName(child)));
    });
  for (const chat of own) {
    if (chat.closed || chat.status !== "needs_input" || chat.id === input.shownChat) continue;
    const requests = input.requests[input.workspace.id]?.filter((request) => request.chatId === chat.id) ?? [];
    tasks.push(...requests.map((request) => asked(request, chat.parent_chat ? "delegated" : "chat", chatLabel(chat, own))));
  }
  // A new request goes last: the card about to be answered keeps its place.
  return tasks.sort((a, b) => (a.since ?? "").localeCompare(b.since ?? ""));
}

/** The pull requests of the workspace, then of its children, each once: a branch both have is the workspace's. */
function pullRequests(input: TasksInput, children: WorkspaceInfo[]) {
  const found = new Map<string, { key: string; pr: PrInfo; child: WorkspaceInfo | null; all: readonly PrInfo[] }>();
  for (const owner of [input.workspace, ...children]) {
    const all = input.prs[owner.id] ?? [];
    for (const pr of all) {
      const key = pr.url ?? `${pr.repo}#${pr.number}`;
      if (!found.has(key)) found.set(key, { key, pr, child: owner === input.workspace ? null : owner, all });
    }
  }
  return [...found.values()];
}

function childAtWork(input: TasksInput, child: WorkspaceInfo, chats: ChatInfo[]): WorkingTask[] {
  const creating = child.state === "creating";
  if (!creating && !(child.state === "ready" && shownActivity(child) === "working")) return [];
  const open = chats.filter((chat) => !chat.closed);
  const turns = creating ? [] : open.filter(inTurn);
  const main = turns[0] ?? open.find((chat) => chat.running_tasks > 0) ?? open[0];
  const at = turns[0] && input.steps[turns[0].id];
  // Its turn is over: its subagents and commands go on, stopped from its own chat.
  const left = child.running_tasks > 0 && child.activity !== "working";
  return [
    {
      key: child.id,
      kind: "child",
      name: workspaceName(child),
      agent: main?.agent ?? null,
      since: creating ? child.created_at : (at?.since ?? null),
      step: creating ? "Being created" : left ? `${child.running_tasks} ${child.running_tasks === 1 ? "task" : "tasks"} in the background` : (at?.text ?? null),
      depth: 0,
      workspaceId: child.id,
      chatId: main?.id ?? null,
      stop: turns.length > 0 ? { chats: turns.map((chat) => chat.id) } : null,
    },
  ];
}

/** The delegated chats at work, each with the tasks its agent runs under it, then the tasks of the other chats. */
function chatsAtWork(input: TasksInput, own: ChatInfo[]): WorkingTask[] {
  const isTask = (chat: ChatInfo) => !!chat.parent_chat && !chat.closed && chatTabStatus(chat) === "working";
  const running = (chat: ChatInfo, under: number): WorkingTask[] =>
    taskLines(nestTasks([...(input.running[chat.id] ?? [])])).map(({ task, depth }) => ({
      key: `${chat.id}:${task.taskId}`,
      kind: task.kind,
      name: task.description,
      agent: chat.agent,
      since: task.startedAt,
      step: taskStep(task),
      depth: under + depth,
      workspaceId: chat.workspace_id,
      chatId: chat.id,
      stop: { chat: chat.id, task: task.taskId },
    }));
  return [
    ...own.filter(isTask).flatMap((chat): WorkingTask[] => [
      {
        key: chat.id,
        kind: "delegated",
        name: chatLabel(chat, own),
        agent: chat.agent,
        since: input.steps[chat.id]?.since ?? null,
        step: input.steps[chat.id]?.text ?? null,
        depth: 0,
        workspaceId: chat.workspace_id,
        chatId: chat.id,
        stop: inTurn(chat) ? { chats: [chat.id] } : null,
      },
      ...running(chat, 1),
    ]),
    ...own.filter((chat) => !isTask(chat)).flatMap((chat) => running(chat, 0)),
  ];
}

/** A step of the board, and what gives it its place: itself, or itself as its editor opened on it. */
type PlacedStep = { step: BoardStep; as: BoardStep };

function placedSteps({ board, edited }: TasksInput): PlacedStep[] {
  if (!board) return [];
  const steps = [...board.steps];
  for (const { step, place } of edited) if (!steps.some(({ id }) => id === step.id)) steps.splice(place, 0, step);
  return steps.map((step) => ({ step, as: edited.find((e) => e.step.id === step.id)?.step ?? step }));
}

function doneTasks(
  input: TasksInput,
  children: WorkspaceInfo[],
  own: ChatInfo[],
  chatsOf: (child: WorkspaceInfo) => ChatInfo[],
  steps: PlacedStep[],
): DoneTask[] {
  const tasks: DoneTask[] = pullRequests(input, children)
    .filter(({ pr }) => pr.state === "MERGED")
    .map(({ key, pr, child }) => ({ kind: "pr", key, at: null, failed: false, pr, child }));
  for (const child of children) {
    const chats = chatsOf(child);
    const ready = child.state === "ready";
    // At rest, it finished only if its agent is known to have worked: its chats not read yet do not tell.
    const finished = ready && child.activity !== "needs_input" && shownActivity(child) !== "working" && chats.some(worked);
    if (!finished && child.state !== "archived") continue;
    const last = chats.reduce<string | null>((latest, chat) => (latest && latest > (chat.last_activity_at ?? "") ? latest : chat.last_activity_at), null);
    const failed = ready && child.activity === "error";
    tasks.push({ kind: "child", key: child.id, at: child.archived_at ?? last, failed, name: workspaceName(child), workspaceId: child.id, chatId: null });
  }
  for (const chat of own) {
    if (!chat.parent_chat || !worked(chat)) continue;
    const status = chatTabStatus(chat);
    if (!chat.closed && (status === "working" || status === "needs_input")) continue;
    const failed = !chat.closed && (status === "error" || !!input.steps[chat.id]?.failed);
    tasks.push({ kind: "delegated", key: chat.id, at: chat.last_activity_at, failed, name: chatLabel(chat, own), workspaceId: chat.workspace_id, chatId: chat.id });
  }
  for (const { step, as } of steps) {
    if (as.status === "done") tasks.push({ kind: "step", key: step.id, at: as.done_at ?? null, failed: false, step });
  }
  // What failed first, then the pull requests (when one was merged is not known), then the latest.
  const rank = (task: DoneTask) => (task.failed ? 0 : task.kind === "pr" ? 1 : 2);
  return tasks.sort((a, b) => rank(a) - rank(b) || (b.at ?? "").localeCompare(a.at ?? ""));
}

/** What the tasks take from the workspace's chats as they are followed live, by chat. */
export type ChatWork = {
  asked: Record<string, ChildRequest["item"][]>;
  running: Record<string, TaskView[]>;
  steps: Record<string, ChatStep>;
};

/**
 * The open requests of these chats, the tasks their agents run, and where those of `follow` stand;
 * `previous` itself when nothing of it changed, as at each token of an answer.
 */
export function chatWork(views: Record<string, ChatView>, follow: ReadonlySet<string>, base: string | null, previous?: ChatWork): ChatWork {
  const work: ChatWork = { asked: {}, running: {}, steps: {} };
  for (const [id, view] of Object.entries(views)) {
    // An idle chat has no session to hear an answer, whatever its log left open.
    if (view.status === "needs_input") work.asked[id] = openRequests(view);
    if (view.tasks.length > 0) work.running[id] = view.tasks;
    if (follow.has(id)) work.steps[id] = chatStep(view, base);
  }
  return previous && equal(previous, work) ? previous : work;
}

/** Where a chat stands, as its conversation tells. `base` is its workspace's folder: the paths under it are said from there. */
export function chatStep({ items, turnStartedAt }: Pick<ChatView, "items" | "turnStartedAt">, base: string | null): ChatStep {
  const last = items.findLast((item) => item.kind === "turn" || item.kind === "user");
  return { text: lastStep(items, base), since: turnStartedAt, failed: last?.kind === "turn" && last.outcome === "error" };
}

/**
 * What a chat's own agent did last in its turn: the tool it called, what it said, or what the user
 * answered it. A text still coming is left out, since it would change at each token.
 */
export function lastStep(items: readonly ChatItem[], base: string | null = null): string | null {
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i];
    if (item.kind === "turn") return null;
    const text = item.depth === 0 ? stepText(item) : null;
    if (text) return relativeTo(base, text);
  }
  return null;
}

function stepText(item: ChatItem): string | null {
  switch (item.kind) {
    case "assistant":
      return item.streaming ? null : opening(item.text);
    case "tool": {
      if (item.asked) return null;
      const input = item.input;
      const says = item.name === "Bash" && input !== null && typeof input === "object" && !Array.isArray(input) ? input.description : null;
      return typeof says === "string" && says ? says : `${shortToolName(item.name)} ${item.summary}`.trim();
    }
    case "permission":
      if (item.state !== "resolved") return null;
      return `${item.outcome === "denied" ? "Denied" : "Allowed"}: ${item.summary || shortToolName(item.toolName)}`;
    case "question":
      return item.answers ? `You answered: ${Object.values(item.answers).join(", ")}` : null;
    default:
      return null;
  }
}

/** `next`, each part that reads as in `previous` taken from it: a line that did not change is not drawn again. */
export function keepSame(previous: WorkspaceTasks, next: WorkspaceTasks): WorkspaceTasks {
  const kept: WorkspaceTasks = {
    waiting: keepItems(previous.waiting, next.waiting),
    review: keepItems(previous.review, next.review),
    working: keepItems(previous.working, next.working),
    next: keepItems(previous.next, next.next),
    done: keepItems(previous.done, next.done),
  };
  return equalParts(previous, kept, Object.is) ? previous : kept;
}

function keepItems<T extends { key: string } | { id: string }>(previous: T[], next: T[]): T[] {
  const keyOf = (item: T) => ("key" in item ? item.key : item.id);
  const before = new Map(previous.map((item) => [keyOf(item), item]));
  const kept = next.map((item) => {
    const was = before.get(keyOf(item));
    return was && equal(was, item) ? was : item;
  });
  return equalParts(previous, kept, Object.is) ? previous : kept;
}

function equal(a: unknown, b: unknown): boolean {
  return Object.is(a, b) || equalParts(a, b, equal);
}

function equalParts(a: unknown, b: unknown, same: (a: unknown, b: unknown) => boolean): boolean {
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  const [mine, theirs] = [new Map(Object.entries(a)), new Map(Object.entries(b))];
  return mine.size === theirs.size && [...mine].every(([key, value]) => same(value, theirs.get(key)));
}
