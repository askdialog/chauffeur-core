// Codex's side of Chauffeur's tools: the repo tools (story 48), but in a delegated chat
// `delegate` (story 49), in an exploration `session_ensure` (session-tool.ts), elsewhere
// `propose_run_command` (run-command-tool.ts), and the board's tools (board-tools.ts), and
// Chauffeur's browser tools in a chat given the browser (browser/tools.ts): dynamic tools in the `chauffeur` namespace given at `thread/start`
// (Codex's experimental API) and kept by the thread when resumed. Codex calls them with
// `item/tool/call`, answered once the tool is done (for the tools that ask, once the user answered; for
// `delegate`, once the delegated chat did), never put to the user by Codex.

import { DELEGATE, DELEGATE_DESCRIPTION, DELEGATE_SCHEMA, delegate, type DelegateHost } from "../delegate-tool.ts";
import type { PendingRequests } from "../pending.ts";
import {
  type BoardToolsHost,
  READ_BOARD,
  READ_BOARD_DESCRIPTION,
  readBoard,
  UPDATE_BOARD,
  UPDATE_BOARD_DESCRIPTION,
  UPDATE_BOARD_SCHEMA,
  updateBoard,
} from "../board-tools.ts";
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
import {
  PROPOSE_RUN_COMMAND,
  PROPOSE_RUN_COMMAND_DESCRIPTION,
  PROPOSE_RUN_COMMAND_SCHEMA,
  proposeRunCommand,
  type RunCommandHost,
} from "../run-command-tool.ts";
import { SESSION_ENSURE, SESSION_ENSURE_DESCRIPTION, SESSION_ENSURE_SCHEMA, sessionEnsure, type SessionToolHost } from "../session-tool.ts";
import {
  type AskToolOptions,
  ADD_REPO,
  ADD_REPO_DESCRIPTION,
  ADD_REPO_SCHEMA,
  addRepo,
  CHAUFFEUR_TOOLS,
  LIST_REPOS,
  LIST_REPOS_DESCRIPTION,
  listRepos,
  NO_INPUT_SCHEMA,
  type RepoToolsHost,
  type ToolText,
  TOOLS_DESCRIPTION,
} from "../repo-tools.ts";
import type { DynamicToolCallParams, DynamicToolCallResponse, DynamicToolSpec } from "./protocol.ts";
import { DESIGN_BROWSER } from "../design-browser.ts";
import { BROWSER_TOOL_NAMES, BROWSER_TOOLS, type BrowserCall, browserToolSchema, isBrowserTool } from "../../browser/tools.ts";

/**
 * The tools a thread starts with: `delegate` but in a delegated chat, `session_ensure` in an
 * exploration, `propose_run_command` elsewhere, the board's, and the browser's in a chat given it.
 */
export function codexChauffeurTools(
  options: { delegate?: boolean; sessionEnsure?: boolean; runCommand?: boolean; run?: boolean; browser?: boolean } = {},
): DynamicToolSpec[] {
  return [
    {
      type: "namespace",
      name: CHAUFFEUR_TOOLS,
      description: TOOLS_DESCRIPTION,
      tools: [
        { type: "function", name: LIST_REPOS, description: LIST_REPOS_DESCRIPTION, inputSchema: NO_INPUT_SCHEMA },
        { type: "function", name: ADD_REPO, description: ADD_REPO_DESCRIPTION, inputSchema: ADD_REPO_SCHEMA },
        ...(options.delegate
          ? [{ type: "function" as const, name: DELEGATE, description: DELEGATE_DESCRIPTION, inputSchema: DELEGATE_SCHEMA }]
          : []),
        ...(options.sessionEnsure
          ? [{ type: "function" as const, name: SESSION_ENSURE, description: SESSION_ENSURE_DESCRIPTION, inputSchema: SESSION_ENSURE_SCHEMA }]
          : []),
        ...(options.runCommand
          ? [{ type: "function" as const, name: PROPOSE_RUN_COMMAND, description: PROPOSE_RUN_COMMAND_DESCRIPTION, inputSchema: PROPOSE_RUN_COMMAND_SCHEMA }]
          : []),
        ...(options.run
          ? [
              { type: "function" as const, name: PROPOSE_CHANGE, description: PROPOSE_CHANGE_DESCRIPTION, inputSchema: PROPOSE_CHANGE_SCHEMA },
              { type: "function" as const, name: RECORD_ANSWER, description: RECORD_ANSWER_DESCRIPTION, inputSchema: RECORD_ANSWER_SCHEMA },
              { type: "function" as const, name: FINISH_RUN, description: FINISH_RUN_DESCRIPTION, inputSchema: FINISH_RUN_SCHEMA },
            ]
          : []),
        { type: "function", name: READ_BOARD, description: READ_BOARD_DESCRIPTION, inputSchema: NO_INPUT_SCHEMA },
        { type: "function", name: UPDATE_BOARD, description: UPDATE_BOARD_DESCRIPTION, inputSchema: UPDATE_BOARD_SCHEMA },
        ...(options.browser ? browserSpecs() : []),
      ],
    },
  ];
}

/** A design chat's browser on the shared host: the browser tools, in the namespace its instructions name. */
export function codexDesignBrowserTools(): DynamicToolSpec[] {
  return [{ type: "namespace", name: DESIGN_BROWSER, description: "A browser without a window, to check the design's screens.", tools: browserSpecs() }];
}

function browserSpecs() {
  return BROWSER_TOOL_NAMES.map((name) => ({
    type: "function" as const,
    name,
    description: BROWSER_TOOLS[name].description,
    inputSchema: browserToolSchema(name),
  }));
}

/**
 * Whether a thread's dynamic tools, as its rollout's `session_meta` keeps them (`dynamic_tools`, in
 * Codex's spec format), include the board's: a thread keeps the tools it started with, so one
 * started before Chauffeur gave them has none, and its instructions must not mention them.
 */
export function hasBoardTools(dynamicTools: unknown): boolean {
  return hasChauffeurTool(dynamicTools, UPDATE_BOARD);
}

/** Whether a thread's dynamic tools include the browser's: a thread keeps the tools it started with. */
export function hasBrowserTools(dynamicTools: unknown): boolean {
  return hasChauffeurTool(dynamicTools, "browser_navigate");
}

function hasChauffeurTool(dynamicTools: unknown, toolName: string): boolean {
  if (!Array.isArray(dynamicTools)) return false;
  const named = (spec: unknown, name: string): spec is object => typeof spec === "object" && spec !== null && Reflect.get(spec, "name") === name;
  return dynamicTools.some((spec: unknown) => {
    const tools: unknown = named(spec, CHAUFFEUR_TOOLS) ? Reflect.get(spec, "tools") : undefined;
    return Array.isArray(tools) && tools.some((tool) => named(tool, toolName));
  });
}

/**
 * Runs a dynamic tool call; `options` as `addRepo`'s (Codex withdrew the call, the request it
 * asked), the signal also interrupting a delegated chat, and `detach` leaving it to work on.
 */
export async function codexToolCall(
  params: DynamicToolCallParams,
  host: RepoToolsHost & RunCommandHost & DelegateHost & SessionToolHost & BoardToolsHost & ProposeToolsHost & FinishToolHost & { browser?: BrowserCall },
  requests: PendingRequests,
  options: AskToolOptions & { detach?: AbortSignal } = {},
): Promise<DynamicToolCallResponse> {
  if ((params.namespace === CHAUFFEUR_TOOLS || params.namespace === DESIGN_BROWSER) && isBrowserTool(params.tool)) {
    return browserCall(host.browser, params, options.signal);
  }
  let answer: ToolText;
  if (params.namespace !== CHAUFFEUR_TOOLS) answer = { text: `Chauffeur has no tool ${params.tool}.`, error: true };
  else if (params.tool === LIST_REPOS) answer = await listRepos(host);
  else if (params.tool === ADD_REPO) answer = await addRepo(host, requests, params.arguments, options);
  else if (params.tool === PROPOSE_RUN_COMMAND) answer = await proposeRunCommand(host, requests, params.arguments, options);
  else if (params.tool === SESSION_ENSURE) answer = await sessionEnsure(host, params.arguments, { signal: options.signal });
  else if (params.tool === PROPOSE_CHANGE) answer = await proposeChange(host, params.arguments);
  else if (params.tool === RECORD_ANSWER) answer = await recordAnswer(host, params.arguments);
  else if (params.tool === FINISH_RUN) answer = await finishRun(host, params.arguments);
  else if (params.tool === READ_BOARD) answer = await readBoard(host);
  else if (params.tool === UPDATE_BOARD) answer = await updateBoard(host, params.arguments);
  else if (params.tool === DELEGATE) {
    answer = await delegate(host, params.arguments, { signal: options.signal, detach: options.detach, toolUseId: params.callId });
  } else answer = { text: `Chauffeur has no tool ${params.tool}.`, error: true };
  return { contentItems: [{ type: "inputText", text: answer.text }], success: !answer.error };
}

/**
 * A browser tool, its images given to the model as data URLs. A thread keeps the tools it started
 * with: one given the browser before the user turned it off is told so.
 */
async function browserCall(browser: BrowserCall | undefined, params: DynamicToolCallParams, signal?: AbortSignal): Promise<DynamicToolCallResponse> {
  if (!browser || !isBrowserTool(params.tool)) {
    const off = "Chauffeur's browser is turned off in Chauffeur's settings: use another way to browse, or ask the user to turn it on.";
    return { contentItems: [{ type: "inputText", text: off }], success: false };
  }
  const result = await browser(params.tool, params.arguments, signal);
  return {
    contentItems: result.content.map((item) =>
      item.type === "text" ? { type: "inputText", text: item.text } : { type: "inputImage", imageUrl: `data:${item.mimeType};base64,${item.data}` },
    ),
    success: !result.isError,
  };
}

/** One of Chauffeur's tool calls once Codex has its result. */
export interface FinishedToolCall {
  turnId: string;
  startedAt: number;
  endedAt: number;
}

/** A tool call that ran this long holds back the calls Codex made beside it. */
const HELD_BACK_AFTER_MS = 30_000;
/** Codex's model takes longer than this to answer a result with a new call. */
const NEXT_CALL_MS = 1_000;

/**
 * Codex runs the calls of one response to Chauffeur's tools one after another: a second `delegate`
 * beside the first only starts when the first has answered, maybe long after its model has moved
 * on and given that work to another chat. A `delegate` call
 * that reaches Chauffeur the instant a long call of its turn ended is such a call: it is refused,
 * with what happened, and the model calls again if the work is still to give.
 */
export function heldBackDelegate(params: DynamicToolCallParams, previous: FinishedToolCall | undefined, now: number): ToolText | null {
  if (params.namespace !== CHAUFFEUR_TOOLS || params.tool !== DELEGATE || !previous) return null;
  if (previous.turnId !== params.turnId || now - previous.endedAt > NEXT_CALL_MS) return null;
  const held = previous.endedAt - previous.startedAt;
  if (held < HELD_BACK_AFTER_MS) return null;
  return {
    text:
      `Chauffeur started no delegated chat for this call: Codex held it back until the call made beside it had ` +
      `answered, about ${Math.round(held / 60_000)} min after you made it. If its task was not given to another chat ` +
      `since, call delegate again; to run several delegated chats at once, make each call in its own response.`,
    error: true,
  };
}

