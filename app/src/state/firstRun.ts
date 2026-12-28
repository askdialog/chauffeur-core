// Where the user is in the first launch (docs/adr/first-launch-in-three-steps.md): kept by the
// daemon, read here when it answers and whenever a first workspace comes, or goes because its
// creation failed.

import { ErrorCode } from "@chauffeur/protocol";
import type { AgentKind, ChosenRepo, CodeFolder, FirstRunFound, FirstRunSetParams, FirstRunState, LoadoutEntry } from "@chauffeur/protocol";
import { useEffect } from "react";
import { create } from "zustand";
import { creationModelFields } from "@/lib/childWorkspaceModel";
import { drafts } from "@/lib/drafts";
import type { Start } from "@/lib/firstRun";
import { AGENT_NAMES, defaultLoadout, effectiveLoadout, initialChoice, type ModelChoice } from "@/lib/models";
import { DEFAULT_PERMISSION_MODE } from "@/lib/permissions";
import { errorMessage, hasCode } from "@/lib/rpc";
import { type AppState, client, closeSidebarOver, loadModels, loadRepos, refreshWorkspaces, rememberCreation, selectChat, selectWorkspace, setTab, toast, upsertChats, upsertWorkspace, useApp } from "./app";

/** Each null until the daemon said. */
export const useFirstRun = create<{ state: FirstRunState | null; found: FirstRunFound | null }>(() => ({ state: null, found: null }));

async function follow(state: FirstRunState): Promise<void> {
  // Another window may have chosen the repos: the last step starts from them.
  const before = useFirstRun.getState().state;
  if (before && before.step !== state.step) await loadRepos(true);
  // The steps take the window: a sidebar opened over it would keep them out of reach.
  if (state.phase === "steps") closeSidebarOver();
  // A workspace is there: were its creation to fail, "New workspace" gives back what it was asked.
  if (state.phase === "tips" || state.phase === "over") useDraft.setState(NO_DRAFT, true);
  useFirstRun.setState({ state });
}

/** Past work is coming in: its first workspace is not the end of the steps, the last one is. */
let bringingIn = false;

export async function loadFirstRun(): Promise<void> {
  if (bringingIn) return;
  try {
    await follow(await client.call("first_run.get", {}));
  } catch (error) {
    // The app shows without it; the next connection asks again.
    console.warn("could not read where the first launch is", error);
  }
}

export function useFollowFirstRun() {
  const connected = useApp((s) => s.connection.status === "open");
  const started = useApp((s) => Object.keys(s.workspaces).length > 0);
  useEffect(() => {
    if (connected) void loadFirstRun();
  }, [connected, started]);
  useEffect(() => {
    // Another window of the app may have gone on meanwhile.
    const look = () => { if (useFirstRun.getState().state?.phase !== "over") void loadFirstRun(); };
    window.addEventListener("focus", look);
    return () => window.removeEventListener("focus", look);
  }, []);
}

/** Whether the steps take the window. */
export const useFirstSteps = (): boolean => useFirstRun((s) => s.state?.phase === "steps");

export async function setFirstRun(change: FirstRunSetParams): Promise<void> {
  try {
    await follow(await client.call("first_run.set", change));
  } catch (error) {
    toast(`Could not go on: ${errorMessage(error)}`, "error");
  }
}

/**
 * The agent every chat starts on from now on, on `model` when given (one that runs on this machine),
 * else on its default one. Nothing is written for Claude, which they start on already.
 */
export async function chooseAgent(agent: AgentKind, model?: string): Promise<void> {
  let entry: LoadoutEntry | undefined = model ? { agent, model, fast: false } : undefined;
  if (agent === "claude") {
    if (!useApp.getState().chatDefault) return;
    // Without a model, the default is the first agent's again.
    entry = { agent, model: "", fast: false };
  }
  const own = () => defaultLoadout(useApp.getState().models).find((one) => one.agent === agent);
  if (!entry && !own()) await loadModels(true);
  entry ??= own();
  if (!entry) throw new Error(`the models of ${AGENT_NAMES[agent]} could not be read`);
  await client.call("settings.set", { chat_default: entry });
  useApp.setState({ chatDefault: entry.model ? entry : undefined });
}

/** What the user prepared and has not started yet. */
type Draft = {
  /** The code checked by hand; null while what is checked for them stands. */
  checked: string[] | null;
  /** The folders they named, and the repos they pasted the link of. */
  folders: CodeFolder[];
  links: string[];
  start: Start;
  /** The repo it is about; the last one worked in while null. */
  repo: string | null;
  written: Partial<Record<Start, string>>;
};
const NO_DRAFT: Draft = { checked: null, folders: [], links: [], start: "ask", repo: null, written: {} };
const DRAFT = "first-launch";

/** Kept while they look elsewhere, and once the app closes. */
export const useDraft = create<Draft>(() => ({ ...NO_DRAFT, ...(JSON.parse(drafts.text(DRAFT) || "{}") as Partial<Draft>) }));
useDraft.subscribe((draft) => drafts.setText(DRAFT, draft === NO_DRAFT ? "" : JSON.stringify(draft)));

/** What every new chat runs on. */
export function firstChoice(state: Pick<AppState, "models" | "loadout" | "chatDefault">): ModelChoice {
  return initialChoice(effectiveLoadout(state.loadout, state.models), state.chatDefault);
}

/**
 * The first workspace, from the last step: a question reads the repo at its base branch (an
 * exploration), a change gets a branch of its own. Its conversation shows at once, and the steps are
 * over with it. A creation that fails later reopens "New workspace", filled in.
 */
export async function startFirst(start: Exclude<Start, "pick_up">, repo: string, prompt: string): Promise<void> {
  const choice = firstChoice(useApp.getState());
  const explore = start === "ask";
  const mode = DEFAULT_PERMISSION_MODE;
  const { workspace, chat } = await client.call("workspace.create", {
    repos: [repo],
    no_repos: false,
    tickets: [],
    prompt,
    ...creationModelFields(choice, false),
    permission_mode: explore ? undefined : mode,
    background: true,
    explore,
  });
  rememberCreation(workspace.id, { explore, repos: [repo], tickets: [], name: "", branch: "", milestone: "", choice, mode, prompt, parent: null, design: null });
  upsertWorkspace(workspace);
  if (chat) {
    upsertChats([chat]);
    selectChat(workspace.id, chat.id);
  }
  selectWorkspace(workspace.id);
  setTab(workspace.id, "chat");
}

/** Brings Claude Code's past work in, and ends the steps on the last conversation held. */
export async function bringPastWorkIn(): Promise<void> {
  bringingIn = true;
  try {
    const done = await client.call("claudecode.import", { all: false, dry_run: false, move_changes: false });
    await refreshWorkspaces();
    const failed = [...done.sessions, ...done.workspaces].find((one) => one.outcome === "failed");
    if (failed) toast(`Not everything could come: ${failed.reason ?? "see the logs"}`, "error");
    const last = done.sessions.find((session) => session.outcome === "imported" && session.lands_in)?.lands_in;
    const workspace = Object.values(useApp.getState().workspaces).find((one) => one.slug === last);
    if (workspace) selectWorkspace(workspace.id);
  } catch (error) {
    // Some of it may have come, and the steps be over with it.
    toast(`Could not bring your past work in: ${errorMessage(error)}`, "error");
  } finally {
    bringingIn = false;
  }
  await loadFirstRun();
}

/** What is already on this computer: its code, and Claude Code's conversations. */
export async function lookAround(): Promise<void> {
  try {
    useFirstRun.setState({ found: await client.call("first_run.look", {}) });
  } catch (error) {
    useFirstRun.setState({ found: { folders: [], conversations: 0 } });
    toast(`Could not look for code on this computer: ${errorMessage(error)}`, "error");
  }
}

/** Makes these repos the default ones, and goes on to the last step. */
export async function chooseRepos(repos: ChosenRepo[]): Promise<void> {
  try {
    await follow(await client.call("first_run.repos", { repos }));
  } catch (error) {
    if (hasCode(error, ErrorCode.CONFLICT)) await loadFirstRun();
    throw error;
  }
}
