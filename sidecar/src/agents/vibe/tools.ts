// Chauffeur's tools for a Vibe session: `list_repos`, `add_repo`, but in an exploration
// `propose_run_command`, the board's `read_board` and `update_board` (quick local writes, well
// within Vibe's cap) and, but in a delegated chat, `delegate`, served by the sidecar's MCP server (acp/tools-server.ts). Vibe cancels a tool a
// program of its code mode calls after 60 s, whatever the server's timeout, so the tools that wait
// (for the user's answer, for a delegated chat) answer within ANSWER_WITHIN_MS: `delegate` leaves
// the delegated chat to work on, its answer coming as a new message (as when a turn ends before it
// answered), and those that ask the user say they have not answered yet, the answer coming as a
// message the session sends (`followUp`).

import {
  type BoardToolsHost,
  READ_BOARD,
  READ_BOARD_DESCRIPTION,
  readBoard,
  UPDATE_BOARD,
  UPDATE_BOARD_ANY_OF_SCHEMA,
  UPDATE_BOARD_DESCRIPTION,
  updateBoard,
} from "../board-tools.ts";
import { DELEGATE, DELEGATE_DESCRIPTION, DELEGATE_SCHEMA, delegate, type DelegateHost } from "../delegate-tool.ts";
import type { PendingRequests } from "../pending.ts";
import {
  ADD_REPO,
  ADD_REPO_DESCRIPTION,
  ADD_REPO_SCHEMA,
  addRepo,
  LIST_REPOS,
  LIST_REPOS_DESCRIPTION,
  listRepos,
  NO_INPUT_SCHEMA,
  type RepoToolsHost,
  type ToolText,
} from "../repo-tools.ts";
import {
  PROPOSE_RUN_COMMAND,
  PROPOSE_RUN_COMMAND_DESCRIPTION,
  PROPOSE_RUN_COMMAND_SCHEMA,
  proposeRunCommand,
  type RunCommandHost,
} from "../run-command-tool.ts";
import type { ServedTool } from "../acp/tools-server.ts";
import {
  PROPOSE_CHANGE,
  PROPOSE_CHANGE_DESCRIPTION,
  PROPOSE_CHANGE_SCHEMA,
  proposeChange,
  type ProposeToolsHost,
  RECORD_ANSWER,
  RECORD_ANSWER_DESCRIPTION,
  RECORD_ANSWER_SCHEMA,
  recordAnswer,
} from "../propose-tool.ts";
import { FINISH_RUN, FINISH_RUN_DESCRIPTION, FINISH_RUN_SCHEMA, finishRun, type FinishToolHost } from "../finish-tool.ts";
import { BROWSER_TOOL_NAMES, BROWSER_TOOLS, type BrowserCall, browserToolSchema } from "../../browser/tools.ts";

/** Chauffeur's browser tools, for a session given the browser. */
export function vibeBrowserTools(call: BrowserCall): ServedTool[] {
  return BROWSER_TOOL_NAMES.map((name) => ({
    name,
    description: BROWSER_TOOLS[name].description,
    inputSchema: browserToolSchema(name),
    run: (input, signal) => call(name, input, signal),
  }));
}

export const ANSWER_WITHIN_MS = 45_000;

export interface VibeToolsOptions {
  delegate: boolean;
  runCommand?: boolean;
  /** A routine's run: it puts its change to the user, and says how it went. */
  run?: boolean;
  /** Aborted by the user's interrupt or the session's stop: a delegated chat is interrupted too. */
  interrupted: () => AbortSignal;
  /** Sends the agent a message of Chauffeur's, for an answer that came after its tool call. */
  followUp: (text: string) => void;
  answerWithinMs?: number;
}

export function vibeChauffeurTools(
  host: RepoToolsHost & RunCommandHost & DelegateHost & BoardToolsHost & ProposeToolsHost & FinishToolHost & { browser?: BrowserCall },
  requests: PendingRequests,
  options: VibeToolsOptions,
): ServedTool[] {
  const within = options.answerWithinMs ?? ANSWER_WITHIN_MS;
  /** The user's answer to what `tool` asks, or word that it is to come; meanwhile the agent does what needs no `what`. */
  const answered = async (tool: string, what: string, asking: Promise<ToolText>): Promise<ToolText> => {
    const answer = await answerWithin(asking, within);
    if (answer) return answer;
    void asking.then((said) => options.followUp(`Chauffeur: the user answered your ${tool} call. ${said.text}`));
    return {
      text:
        `The user has not answered yet. Their answer will come to you as a new message: go on with what does not ` +
        `need ${what}, and do not call ${tool} again for it meanwhile.`,
      error: false,
    };
  };
  const tools: ServedTool[] = [
    { name: LIST_REPOS, description: LIST_REPOS_DESCRIPTION, inputSchema: NO_INPUT_SCHEMA, run: () => listRepos(host) },
    {
      name: ADD_REPO,
      description: ADD_REPO_DESCRIPTION,
      inputSchema: ADD_REPO_SCHEMA,
      run: (input) => answered(ADD_REPO, "the repo", addRepo(host, requests, input, { signal: options.interrupted() })),
    },
    { name: READ_BOARD, description: READ_BOARD_DESCRIPTION, inputSchema: NO_INPUT_SCHEMA, run: () => readBoard(host) },
    { name: UPDATE_BOARD, description: UPDATE_BOARD_DESCRIPTION, inputSchema: UPDATE_BOARD_ANY_OF_SCHEMA, run: (input) => updateBoard(host, input) },
  ];
  if (options.runCommand) {
    tools.push({
      name: PROPOSE_RUN_COMMAND,
      description: PROPOSE_RUN_COMMAND_DESCRIPTION,
      inputSchema: PROPOSE_RUN_COMMAND_SCHEMA,
      run: (input) => answered(PROPOSE_RUN_COMMAND, "it", proposeRunCommand(host, requests, input, { signal: options.interrupted() })),
    });
  }
  if (options.run) {
    tools.push(
      { name: PROPOSE_CHANGE, description: PROPOSE_CHANGE_DESCRIPTION, inputSchema: PROPOSE_CHANGE_SCHEMA, run: (input) => proposeChange(host, input) },
      { name: RECORD_ANSWER, description: RECORD_ANSWER_DESCRIPTION, inputSchema: RECORD_ANSWER_SCHEMA, run: (input) => recordAnswer(host, input) },
      { name: FINISH_RUN, description: FINISH_RUN_DESCRIPTION, inputSchema: FINISH_RUN_SCHEMA, run: (input) => finishRun(host, input) },
    );
  }
  if (options.delegate) {
    tools.push({
      name: DELEGATE,
      description: DELEGATE_DESCRIPTION,
      inputSchema: DELEGATE_SCHEMA,
      run: async (input) => {
        const detach = new AbortController();
        const timer = setTimeout(() => detach.abort(), within);
        try {
          return await delegate(host, input, { signal: options.interrupted(), detach: detach.signal });
        } finally {
          clearTimeout(timer);
        }
      },
    });
  }
  return host.browser ? [...tools, ...vibeBrowserTools(host.browser)] : tools;
}

async function answerWithin(promise: Promise<ToolText>, ms: number): Promise<ToolText | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([promise, new Promise<undefined>((resolve) => (timer = setTimeout(() => resolve(undefined), ms)))]);
  } finally {
    clearTimeout(timer);
  }
}
