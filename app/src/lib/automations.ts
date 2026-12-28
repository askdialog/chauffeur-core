// What the Automations page (docs/adr/automations-page.md) says of each automation: where its runs
// stand, what the last one gave, when the next one is; and of the weekly review, listed with them.
// Pure, from what the clients already hold. The app says "automation" for what the code, the
// protocol and the CLI call a routine.

import type { AgentModels, ChatInfo, ReviewsInfo, RoutineInfo, RoutineModel, RoutineRun, RoutineSpec, RoutineStop, WorkspaceInfo } from "@chauffeur/protocol";
import { opening } from "./bannerText";
import { chatTabStatus } from "./chatTabs";
import { isAfter } from "./inbox";
import { AGENT_SHORT_NAMES, effortLabel, modelName } from "./models";
import { plural } from "./reviews";
import { isOpen } from "./reviewSubjects";
import { dayText } from "./routines";

/**
 * The models of an automation in the order they are tried, named as in the menu that chooses them:
 * "Sonnet 5.6 · High, then GPT-6.3 Astra". By their agents until that menu is read.
 */
export function modelsText(catalog: AgentModels[] | null, spec: RoutineModel & Pick<RoutineSpec, "fallbacks">): string {
  const name = ({ agent, model }: RoutineModel) => (catalog ? modelName(catalog, { agent, model: model ?? null }) : AGENT_SHORT_NAMES[agent]);
  const own = spec.effort ? `${name(spec)} · ${effortLabel(spec.effort)}` : name(spec);
  return [own, ...spec.fallbacks.map(name)].join(", then ");
}

export const sameModel = (a: RoutineModel, b: RoutineModel): boolean => a.agent === b.agent && a.model === b.model && a.effort === b.effort;

/** The same models, tried in the same order. */
export const sameModels = (a: RoutineModel[], b: RoutineModel[]): boolean => a.length === b.length && a.every((model, index) => sameModel(model, b[index]!));

/** What a run that stopped for lack of its model waits to go on with; nothing once it works again. */
export function waitingToGoOn(run: RoutineRun | null | undefined, chat: ChatInfo | undefined): RoutineStop | null {
  return run?.stopped && runState(run, chat) === "failed" ? run.stopped : null;
}

/** Waiting for the user, at work, stopped by an error, done, or its conversation deleted. */
export type RunState = "waits" | "works" | "failed" | "done" | "deleted";

const STATES = { needs_input: "waits", starting: "works", working: "works", error: "failed", idle: "done", closed: "done" } as const satisfies Record<ChatInfo["status"], RunState>;

/** Where a run stands: as its conversation says, or as the run was when read while that is not known. */
export function runState(run: RoutineRun, chat?: ChatInfo): RunState {
  if (run.status === null) return "deleted";
  return chat ? conversationState(chat) : STATES[run.status];
}

function conversationState(chat: ChatInfo): Exclude<RunState, "deleted"> {
  const state = STATES[chatTabStatus(chat)];
  // A turn that failed leaves its conversation idle.
  return state === "done" && chat.last_turn_error != null ? "failed" : state;
}

/**
 * What the agent that writes an automation's instructions is at, or how it ended since the user last
 * looked at the workspace; null when there is nothing to say.
 */
export function writerState(chat: ChatInfo | undefined, workspace: WorkspaceInfo | undefined): Exclude<RunState, "deleted"> | null {
  if (!chat || !workspace) return null;
  const state = conversationState(chat);
  if (state === "waits" || state === "works") return state;
  return workspace.unread && isAfter(chat.last_activity_at, workspace.seen_at) ? state : null;
}

/** What came of a run, in a line; `said` is its agent's last message. */
export function runText(state: RunState, said: string | null | undefined, error?: string | null): string {
  switch (state) {
    case "waits":
      return "Waits for your answer";
    case "works":
      return "Running";
    case "failed":
      return error ? `Failed: ${error}` : "Failed";
    case "done":
      return opening(said ?? "") || "Done";
    case "deleted":
      return "Conversation deleted";
  }
}

/** A line's last result: the state its icon shows, what came of it, and when. */
export type Result = { state: RunState | "draft" | "never" | "decide"; text: string; when: string | null };

export function lastResult(routine: RoutineInfo, chat: ChatInfo | undefined, said: string | null, now: Date): Result {
  const { proposal, last_run: run } = routine;
  if (proposal) return { state: "decide", text: proposal.what.title, when: `Proposed ${dayText(proposal.created_at, now)}` };
  const when = run && dayText(run.started_at, now);
  if (routine.error) return { state: "failed", text: "Could not start", when: when && `Last ran ${when}` };
  if (!run) return routine.state === "draft" ? { state: "draft", text: "Never run", when: "Try it by hand first" } : { state: "never", text: "Never run", when: null };
  const state = runState(run, chat);
  return { state, text: runText(state, said, chat?.last_turn_error), when };
}

export function nextRun(routine: RoutineInfo, now: Date): string {
  if (routine.state !== "active") return "None";
  if (routine.proposal) return "After your answer";
  // Due and not started: behind the run under way, or tried again every minute since it could not start.
  if (routine.pending) return routine.error ? "As soon as it can" : "After this run";
  return routine.next_run_at ? dayText(routine.next_run_at, now) : "None";
}

/** What an automation is asked, as far as a line shows it. */
export function firstWords(prompt: string): string {
  return opening(prompt) || (prompt.trim().split("\n")[0] ?? "");
}

export type StateLabel = { label: string; tone: "attention" | "working" | "danger" | "success" | "neutral" };

/** An automation's state in its header, from where its runs stand. */
export function stateLabel(routine: RoutineInfo, runs: RunState[]): StateLabel {
  if (routine.proposal) return { label: "Proposes a change", tone: "attention" };
  if (runs.includes("waits")) return { label: "Waits for your answer", tone: "attention" };
  if (runs.includes("works")) return { label: "Running", tone: "working" };
  if (routine.error) return { label: "Could not start", tone: "danger" };
  if (routine.state === "active") return { label: "Active", tone: "success" };
  return { label: routine.state === "draft" ? "Draft" : "Paused", tone: "neutral" };
}

/**
 * The automations of the list, in the order they were made. One whose workspace was archived is put
 * away with it, unless it is still on: it then fails at each occurrence, until switched off.
 */
export function listed(routines: Record<string, RoutineInfo>, workspaces: Record<string, WorkspaceInfo>): RoutineInfo[] {
  const away = (state?: WorkspaceInfo["state"]) => state === "archived" || state === "archiving";
  return Object.values(routines).filter((routine) => routine.state === "active" || !away(workspaces[routine.workspace_id]?.state));
}

/** Those whose last occurrence could not start; `error` says why. */
export const couldNotRun = (routines: RoutineInfo[]): RoutineInfo[] => routines.filter((routine) => routine.error);

/**
 * What the weekly review left to decide; `reviewing` is what the review conversations are at
 * (`reviewIndicator`). Null until the reviews are read.
 */
export function reviewResult(
  reviews: Pick<ReviewsInfo, "subjects" | "counted_week"> | null,
  reviewing: { working: boolean; needsInput: boolean },
  now: Date,
): Result | null {
  if (!reviews) return null;
  if (reviewing.needsInput) return { state: "waits", text: "Waits for your answer", when: null };
  const open = reviews.subjects.filter(isOpen).length;
  // The weekly count is as of its Sunday at 18:00, local time.
  const counted = reviews.counted_week && dayText(new Date(`${reviews.counted_week}T18:00:00`).toISOString(), now);
  if (open > 0) return { state: "decide", text: `${plural(open, "proposal")} to decide`, when: reviewing.working ? "A review is running" : counted };
  if (reviewing.working) return { state: "works", text: "Running", when: null };
  return counted ? { state: "done", text: "Nothing to decide", when: counted } : { state: "never", text: "Never run", when: null };
}
