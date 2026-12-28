// The agent's `propose_run_command` tool (docs/adr/run-button-replaces-processes.md), the same for
// every agent: puts the command that runs a repo to the user, who may change it, then has the daemon
// keep it and run it. The user is asked here, by the tool itself, so that no permission mode, rule or
// Always allow can skip the question.

import {
  ErrorCode,
  type JsonValue,
  type RunCommandAnswer,
  type SessionStartParams,
  type ToolListReposResult,
  type ToolSaveRunCommandParams,
  type ToolSaveRunCommandResult,
} from "../protocol.ts";
import { errorMessage } from "../log.ts";
import { RpcError } from "../rpc/peer.ts";
import type { Outcome, PendingRequests } from "./pending.ts";
import { type AskToolOptions, CHAUFFEUR_TOOLS, type RepoToolsHost, type ToolText } from "./repo-tools.ts";

export const PROPOSE_RUN_COMMAND = "propose_run_command";
/** The tool's name as the chat shows it, whatever the agent. */
export const PROPOSE_RUN_COMMAND_TOOL = `mcp__${CHAUFFEUR_TOOLS}__${PROPOSE_RUN_COMMAND}`;

export const PROPOSE_RUN_COMMAND_DESCRIPTION =
  "Propose the command that runs one of this workspace's repos (its dev server, its app), when the user asks how to " +
  "run it. Read the repo to find it (its README, its package scripts, its compose file) and start nothing yourself. " +
  "The user is asked, may change it, and the call returns once they answered: kept, Chauffeur runs it, now and from " +
  "its Run button. It runs from the repo's folder, in zsh. Have what it serves listen on $CHAUFFEUR_PORT, the first of " +
  "the ports kept for this workspace, so that several workspaces run at once. One command per call, the main one first.";

export const PROPOSE_RUN_COMMAND_INPUT = {
  repo: "The repo's name, as list_repos gives it (e.g. web).",
  command: "The command, as typed in the repo's folder (e.g. npm run dev -- --port $CHAUFFEUR_PORT).",
  name: "A short name for it (e.g. admin), for a repo that has another. One that a command has already replaces it.",
};

/** Its input as a JSON schema (Codex, Vibe). */
export const PROPOSE_RUN_COMMAND_SCHEMA: JsonValue = {
  type: "object",
  properties: {
    repo: { type: "string", description: PROPOSE_RUN_COMMAND_INPUT.repo },
    command: { type: "string", description: PROPOSE_RUN_COMMAND_INPUT.command },
    name: { type: "string", description: PROPOSE_RUN_COMMAND_INPUT.name },
  },
  required: ["repo", "command"],
  additionalProperties: false,
};

/** Whether a session has the tool: an exploration runs no script, and an automation's run is about something else. */
export const proposesRunCommands = (params: Pick<SessionStartParams, "read_only" | "automation">): boolean =>
  !params.read_only && !params.automation;

/** What the tool needs from the daemon, scoped to the chat. */
export interface RunCommandHost extends Pick<RepoToolsHost, "listRepos"> {
  saveRunCommand(command: Omit<ToolSaveRunCommandParams, "chat_id">): Promise<ToolSaveRunCommandResult>;
}

/**
 * Checks the repo, puts the command to the user (a `permission_request` for PROPOSE_RUN_COMMAND_TOOL,
 * which the app draws as its own card), then has the daemon keep it as they left it, and run it.
 */
export async function proposeRunCommand(
  host: RunCommandHost,
  requests: PendingRequests,
  input: unknown,
  options: AskToolOptions = {},
): Promise<ToolText> {
  const fields = (typeof input === "object" && input !== null ? input : {}) as Record<string, unknown>;
  const text = (field: string) => (typeof fields[field] === "string" ? fields[field].trim() : "");
  const [asked, command, name] = [text("repo"), text("command"), text("name")];
  if (!asked || !command) return { text: "Name the repo in `repo` and give what runs it in `command`.", error: true };
  let listed: ToolListReposResult;
  try {
    listed = await host.listRepos();
  } catch (error) {
    return { text: `Chauffeur could not list the repos: ${errorMessage(error)}`, error: true };
  }
  if (listed.explore) return { text: "This is an exploration: nothing runs in it.", error: true };
  if (listed.state !== "ready") return { text: `This workspace is ${listed.state}: nothing runs in it now.`, error: true };
  // A workspace has one repo of a name: `acme/web` is its `web`.
  const short = (name: string) => name.slice(name.lastIndexOf("/") + 1);
  const inside = listed.repos.filter((one) => one.path).map((one) => short(one.name));
  const repo = inside.find((one) => one.toLowerCase() === short(asked).toLowerCase());
  if (!repo) return { text: `${asked} is not a repo of this workspace. It has: ${inside.join(", ")}.`, error: true };
  if (options.signal?.aborted) return WITHDRAWN;
  const proposal: Record<string, JsonValue> = { repo, command, ...(name ? { name } : {}) };
  /** What is kept: as the user left it, or as it was proposed, for them. */
  const kept = (outcome: Outcome): RunCommandAnswer | undefined =>
    outcome.type === "allow" ? (outcome.run_command ?? { command, keep: "me" }) : undefined;
  const outcome = await requests.ask(
    "permission",
    (requestId) => {
      options.asked?.(requestId);
      return {
        type: "permission_request",
        request_id: requestId,
        tool_name: PROPOSE_RUN_COMMAND_TOOL,
        input: proposal,
        title: `Run ${repo} with this command?`,
      };
    },
    {
      signal: options.signal,
      resolution: (outcome) => ({ run_command: kept(outcome) }),
      validate: (response) => {
        if (kept(response)?.command.trim() === "") throw new RpcError(ErrorCode.BAD_REQUEST, "the run command is empty");
      },
    },
  );
  if (outcome.type === "cancelled") return WITHDRAWN;
  const answer = kept(outcome);
  if (!answer) {
    const why = outcome.type === "deny" && outcome.message ? `: ${outcome.message}` : ".";
    return { text: `The user chose not to keep this command now${why} Do not propose it again unless they bring it up.`, error: false };
  }
  let saved: ToolSaveRunCommandResult;
  try {
    saved = await host.saveRunCommand({ repo, ...(name ? { name } : {}), ...answer });
  } catch (error) {
    return { text: `The user said yes, but Chauffeur could not run it: ${errorMessage(error)}`, error: true };
  }
  const said = answer.command.trim() === command ? "The user said yes" : `The user said yes to \`${answer.command.trim()}\``;
  const where = saved.file ? `in ${saved.file}, for the team: it goes with the branch's next commit` : "for them, on this machine";
  return {
    text:
      `${said}: it is kept as ${saved.name}, ${where}. It starts now: the user sees its address and its output in ` +
      `Chauffeur, so do not start it yourself.`,
    error: false,
  };
}

const WITHDRAWN: ToolText = { text: "The proposal was withdrawn before the user answered: nothing was kept.", error: true };
