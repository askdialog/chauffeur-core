// What the user does with the scripts of a workspace (docs/adr/run-button-replaces-processes.md): run
// and stop its commands, keep one, and what a setup that failed asks for.

import type { FailedSetup, RunCommand, SaveRunCommandParams, WorkspaceInfo } from "@chauffeur/protocol";
import { openExternal } from "@/lib/native";
import { errorMessage } from "@/lib/rpc";
import { fixSetupMessage } from "@/lib/runCommands";
import type { ProcessView } from "@/lib/workspaceLive";
import { askInNewChat, client, requestOutput, toast } from "./app";
import { getSession } from "./session";

/** Starts a run command as the user read it; false when it could not, the user having been told. */
export async function run(workspace: string, { repo, name, command }: Pick<RunCommand, "repo" | "name" | "command">): Promise<boolean> {
  try {
    const started = await client.call("process.run", { workspace, repo, name, command });
    getSession(workspace)?.mergeProcesses([started]);
    // The tab is there for whoever goes to Terminal: the view they are in stays.
    requestOutput(workspace, started.id, false);
    return true;
  } catch (error) {
    toast(`Could not run ${name}: ${errorMessage(error)}`, "error");
    return false;
  }
}

export async function stopRun(process: ProcessView, workspace: string): Promise<void> {
  try {
    const stopped = await client.call("process.stop", { process: process.id });
    getSession(workspace)?.mergeProcesses([stopped]);
  } catch (error) {
    toast(`Could not stop ${process.name}: ${errorMessage(error)}`, "error");
  }
}

export function openRun(port: number) {
  openExternal(`http://localhost:${port}`).catch((error) => toast(`Could not open the browser: ${errorMessage(error)}`, "error"));
}

/** Keeps a run command and runs it; false when it was not kept, the user having been told. */
export async function saveAndRun(params: SaveRunCommandParams): Promise<boolean> {
  let saved: RunCommand;
  try {
    saved = await client.call("process.save_command", params);
  } catch (error) {
    toast(`Could not keep the command: ${errorMessage(error)}`, "error");
    return false;
  }
  await Promise.all([getSession(params.workspace)?.readProcesses(), run(params.workspace, saved)]);
  return true;
}

/** Runs a setup again. */
export async function retrySetup(workspace: string, setup: Pick<FailedSetup, "process_id" | "repo">): Promise<void> {
  try {
    const started = await client.call("process.setup", { workspace, process: setup.process_id });
    getSession(workspace)?.mergeProcesses([started]);
  } catch (error) {
    toast(`Could not run the setup of ${setup.repo} again: ${errorMessage(error)}`, "error");
  }
}

export const askToFixSetup = (workspace: WorkspaceInfo, setup: FailedSetup): Promise<boolean> => askInNewChat(workspace.id, fixSetupMessage(setup));

/** The user has seen how a repo's setup fails: it is said no more, in any workspace, while it fails that way. */
export async function setupSeen({ repo, command, exit_code }: FailedSetup): Promise<void> {
  try {
    await client.call("setup.seen", { repo, command, exit_code });
  } catch (error) {
    toast(`Could not mark it as seen: ${errorMessage(error)}`, "error");
  }
}
