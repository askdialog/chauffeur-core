// Codex's side of Chauffeur's tools: the repo tools (story 48), but in a delegated chat
// `delegate` (story 49), in an exploration `session_ensure` (session-tool.ts), and the board's
// tools (board-tools.ts), dynamic tools in the `chauffeur` namespace given at `thread/start`
// (Codex's experimental API) and kept by the thread when resumed. Codex calls them with
// `item/tool/call`, answered once the tool is done (for `add_repo`, once the user answered; for
// `delegate`, once the delegated chat did), never put to the user by Codex.

import { DELEGATE, DELEGATE_DESCRIPTION, DELEGATE_SCHEMA, delegate, type DelegateHost } from "../delegate-tool.ts";
import type { PendingRequests } from "../pending.ts";
import {
  type BoardToolsHost,
  READ_BOARD,
  READ_BOARD_DESCRIPTION,
  READ_BOARD_SCHEMA,
  readBoard,
  UPDATE_BOARD,
  UPDATE_BOARD_DESCRIPTION,
  UPDATE_BOARD_SCHEMA,
  updateBoard,
} from "../board-tools.ts";
import { SESSION_ENSURE, SESSION_ENSURE_DESCRIPTION, SESSION_ENSURE_SCHEMA, sessionEnsure, type SessionToolHost } from "../session-tool.ts";
import {
  type AddRepoOptions,
  ADD_REPO,
  ADD_REPO_DESCRIPTION,
  ADD_REPO_SCHEMA,
  addRepo,
  CHAUFFEUR_TOOLS,
  LIST_REPOS,
  LIST_REPOS_DESCRIPTION,
  LIST_REPOS_SCHEMA,
  listRepos,
  type RepoToolsHost,
  type ToolText,
  TOOLS_DESCRIPTION,
} from "../repo-tools.ts";
import type { DynamicToolCallParams, DynamicToolCallResponse, DynamicToolSpec } from "./protocol.ts";

/** The tools a thread starts with: `delegate` but in a delegated chat, `session_ensure` in an exploration, and the board's. */
export function codexChauffeurTools(options: { delegate?: boolean; sessionEnsure?: boolean } = {}): DynamicToolSpec[] {
  return [
    {
      type: "namespace",
      name: CHAUFFEUR_TOOLS,
      description: TOOLS_DESCRIPTION,
      tools: [
        { type: "function", name: LIST_REPOS, description: LIST_REPOS_DESCRIPTION, inputSchema: LIST_REPOS_SCHEMA },
        { type: "function", name: ADD_REPO, description: ADD_REPO_DESCRIPTION, inputSchema: ADD_REPO_SCHEMA },
        ...(options.delegate
          ? [{ type: "function" as const, name: DELEGATE, description: DELEGATE_DESCRIPTION, inputSchema: DELEGATE_SCHEMA }]
          : []),
        ...(options.sessionEnsure
          ? [{ type: "function" as const, name: SESSION_ENSURE, description: SESSION_ENSURE_DESCRIPTION, inputSchema: SESSION_ENSURE_SCHEMA }]
          : []),
        { type: "function", name: READ_BOARD, description: READ_BOARD_DESCRIPTION, inputSchema: READ_BOARD_SCHEMA },
        { type: "function", name: UPDATE_BOARD, description: UPDATE_BOARD_DESCRIPTION, inputSchema: UPDATE_BOARD_SCHEMA },
      ],
    },
  ];
}

/**
 * Whether a thread's dynamic tools, as its rollout's `session_meta` keeps them (`dynamic_tools`),
 * include the board's: a thread keeps the tools it started with, so one started before Chauffeur
 * had them has none, and its instructions must not mention them. Read in Codex's form (a
 * `chauffeur` namespace of functions) and in its older flat one (`{namespace, name}`).
 */
export function keepsBoard(dynamicTools: unknown): boolean {
  if (!Array.isArray(dynamicTools)) return false;
  const named = (tool: unknown, name: string) => typeof tool === "object" && tool !== null && Reflect.get(tool, "name") === name;
  return dynamicTools.some((spec: unknown) => {
    if (typeof spec !== "object" || spec === null) return false;
    if (Reflect.get(spec, "type") === "namespace") {
      const tools: unknown = Reflect.get(spec, "tools");
      return named(spec, CHAUFFEUR_TOOLS) && Array.isArray(tools) && tools.some((tool) => named(tool, UPDATE_BOARD));
    }
    return Reflect.get(spec, "namespace") === CHAUFFEUR_TOOLS && named(spec, UPDATE_BOARD);
  });
}

/**
 * Runs a dynamic tool call; `options` as `addRepo`'s (Codex withdrew the call, the request it
 * asked), the signal also interrupting a delegated chat, and `detach` leaving it to work on.
 */
export async function codexToolCall(
  params: DynamicToolCallParams,
  host: RepoToolsHost & DelegateHost & SessionToolHost & BoardToolsHost,
  requests: PendingRequests,
  options: AddRepoOptions & { detach?: AbortSignal } = {},
): Promise<DynamicToolCallResponse> {
  let answer: ToolText;
  if (params.namespace !== CHAUFFEUR_TOOLS) answer = { text: `Chauffeur has no tool ${params.tool}.`, error: true };
  else if (params.tool === LIST_REPOS) answer = await listRepos(host);
  else if (params.tool === ADD_REPO) answer = await addRepo(host, requests, params.arguments, options);
  else if (params.tool === SESSION_ENSURE) answer = await sessionEnsure(host, params.arguments, { signal: options.signal });
  else if (params.tool === READ_BOARD) answer = await readBoard(host);
  else if (params.tool === UPDATE_BOARD) answer = await updateBoard(host, params.arguments);
  else if (params.tool === DELEGATE) {
    answer = await delegate(host, params.arguments, { signal: options.signal, detach: options.detach, toolUseId: params.callId });
  } else answer = { text: `Chauffeur has no tool ${params.tool}.`, error: true };
  return { contentItems: [{ type: "inputText", text: answer.text }], success: !answer.error };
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

