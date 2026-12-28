// Claude's side of Chauffeur's tools: an in-process MCP server, `chauffeur`, whose tools are always
// loaded (never behind tool search) and run in the sidecar: the repo tools (story 48), `update_plan`
// (the agent's plan, counted into the chat's progress) and, but in a delegated chat, `delegate`
// (story 49), in an exploration `session_ensure` (session-tool.ts), elsewhere `propose_run_command`
// (run-command-tool.ts), and the board's tools (board-tools.ts), and Chauffeur's browser tools when
// the chat was given the browser (browser/tools.ts). The chat allows them itself (options.ts,
// requests.ts): `add_repo` and `propose_run_command` ask the user on their own, whatever the
// permission mode.

import { createSdkMcpServer, type McpSdkServerConfigWithInstance, tool } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import { SIDECAR_VERSION } from "../../version.ts";
import { BROWSER_TOOL_NAMES, BROWSER_TOOLS, type BrowserCall } from "../../browser/tools.ts";
import { DELEGATE, DELEGATE_AGENTS, DELEGATE_DESCRIPTION, DELEGATE_INPUT, DELEGATE_TIERS, delegate, type DelegateHost } from "../delegate-tool.ts";
import type { PendingRequests } from "../pending.ts";
import {
  type BoardToolsHost,
  READ_BOARD,
  READ_BOARD_DESCRIPTION,
  readBoard,
  UPDATE_BOARD,
  UPDATE_BOARD_DESCRIPTION,
  UPDATE_BOARD_INPUT,
  updateBoard,
} from "../board-tools.ts";
import { SESSION_ENSURE, SESSION_ENSURE_DESCRIPTION, SESSION_ENSURE_NAME, sessionEnsure, type SessionToolHost } from "../session-tool.ts";
import {
  PROPOSE_CHANGE,
  PROPOSE_CHANGE_DESCRIPTION,
  PROPOSE_CHANGE_INPUT,
  proposeChange,
  type ProposeToolsHost,
  RECORD_ANSWER,
  RECORD_ANSWER_DESCRIPTION,
  RECORD_ANSWER_INPUT,
  recordAnswer,
} from "../propose-tool.ts";
import { FINISH_RUN, FINISH_RUN_DESCRIPTION, FINISH_RUN_INPUT, finishRun, type FinishToolHost } from "../finish-tool.ts";
import {
  PROPOSE_RUN_COMMAND,
  PROPOSE_RUN_COMMAND_DESCRIPTION,
  PROPOSE_RUN_COMMAND_INPUT,
  proposeRunCommand,
  type RunCommandHost,
} from "../run-command-tool.ts";
import { PLAN_STATUSES, recordPlan, UPDATE_PLAN, UPDATE_PLAN_DESCRIPTION, UPDATE_PLAN_STEPS } from "../plan-tool.ts";
import {
  ADD_REPO,
  ADD_REPO_DESCRIPTION,
  addRepo,
  CHAUFFEUR_TOOLS,
  LIST_REPOS,
  LIST_REPOS_DESCRIPTION,
  listRepos,
  type RepoToolsHost,
  type ToolText,
  TOOLS_DESCRIPTION,
} from "../repo-tools.ts";

/**
 * How long a call may wait: `add_repo` waits for the user, who may answer much later, and
 * `delegate` for the delegated chat (Claude Code otherwise fails a tool call after its own MCP timeout).
 */
export const REPO_TOOLS_TIMEOUT_MS = 7 * 24 * 60 * 60 * 1000;

export function claudeRepoTools(
  host: RepoToolsHost & RunCommandHost & DelegateHost & SessionToolHost & BoardToolsHost & ProposeToolsHost & FinishToolHost & { browser?: BrowserCall },
  requests: PendingRequests,
  options: {
    delegate?: boolean;
    sessionEnsure?: boolean;
    runCommand?: boolean;
    /** A routine's run: it proposes changes, and says how it went. */
    run?: boolean;
    /** The signal that has a `delegate` call return before its answer (`DelegateOptions.detach`), by the call's id. */
    detach?: (toolUseId: string | undefined) => AbortSignal | undefined;
  } = {},
): McpSdkServerConfigWithInstance {
  const delegateTool = tool(
    DELEGATE,
    DELEGATE_DESCRIPTION,
    {
      prompt: z.string().describe(DELEGATE_INPUT.prompt),
      review: z.boolean().optional().describe(DELEGATE_INPUT.review),
      tier: z.enum(DELEGATE_TIERS).optional().describe(DELEGATE_INPUT.tier),
      effort: z.string().optional().describe(DELEGATE_INPUT.effort),
      agent: z.enum(DELEGATE_AGENTS).optional().describe(DELEGATE_INPUT.agent),
      model: z.string().optional().describe(DELEGATE_INPUT.model),
      chat: z.string().optional().describe(DELEGATE_INPUT.chat),
      background: z.boolean().optional().describe(DELEGATE_INPUT.background),
    },
    async (args, extra) => {
      const toolUseId = toolUseIdOf(extra);
      return callResult(await delegate(host, args, { signal: signalOf(extra), detach: options.detach?.(toolUseId), toolUseId }));
    },
    { annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false } },
  );
  const sessionTool = tool(
    SESSION_ENSURE,
    SESSION_ENSURE_DESCRIPTION,
    { name: z.string().describe(SESSION_ENSURE_NAME) },
    async (args, extra) => callResult(await sessionEnsure(host, args, { signal: signalOf(extra) })),
    { annotations: { readOnlyHint: true, openWorldHint: false } },
  );
  const writes = { annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false } };
  const runCommandTool = tool(
    PROPOSE_RUN_COMMAND,
    PROPOSE_RUN_COMMAND_DESCRIPTION,
    {
      repo: z.string().describe(PROPOSE_RUN_COMMAND_INPUT.repo),
      command: z.string().describe(PROPOSE_RUN_COMMAND_INPUT.command),
      name: z.string().optional().describe(PROPOSE_RUN_COMMAND_INPUT.name),
    },
    async (args, extra) => callResult(await proposeRunCommand(host, requests, args, { signal: signalOf(extra) })),
    writes,
  );
  const runTools = [
    tool(PROPOSE_CHANGE, PROPOSE_CHANGE_DESCRIPTION, PROPOSE_CHANGE_INPUT.shape, async (args) => callResult(await proposeChange(host, args)), writes),
    tool(RECORD_ANSWER, RECORD_ANSWER_DESCRIPTION, RECORD_ANSWER_INPUT.shape, async (args) => callResult(await recordAnswer(host, args)), writes),
    tool(FINISH_RUN, FINISH_RUN_DESCRIPTION, FINISH_RUN_INPUT.shape, async (args) => callResult(await finishRun(host, args)), writes),
  ];
  return createSdkMcpServer({
    name: CHAUFFEUR_TOOLS,
    version: SIDECAR_VERSION,
    instructions: TOOLS_DESCRIPTION,
    alwaysLoad: true,
    timeout: REPO_TOOLS_TIMEOUT_MS,
    tools: [
      tool(LIST_REPOS, LIST_REPOS_DESCRIPTION, {}, async () => callResult(await listRepos(host)), {
        annotations: { readOnlyHint: true, openWorldHint: false },
      }),
      tool(
        ADD_REPO,
        ADD_REPO_DESCRIPTION,
        {
          repo: z.string().describe("The repo's name, as list_repos gives it (e.g. analytics)."),
          reason: z.string().describe("Why the work needs this repo, in one sentence, in the user's language."),
        },
        async (args, extra) => callResult(await addRepo(host, requests, args, { signal: signalOf(extra) })),
        { annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false } },
      ),
      ...(options.delegate ? [delegateTool] : []),
      ...(options.sessionEnsure ? [sessionTool] : []),
      ...(options.runCommand ? [runCommandTool] : []),
      ...(options.run ? runTools : []),
      ...(host.browser ? browserTools(host.browser) : []),
      tool(READ_BOARD, READ_BOARD_DESCRIPTION, {}, async () => callResult(await readBoard(host)), {
        annotations: { readOnlyHint: true, openWorldHint: false },
      }),
      tool(UPDATE_BOARD, UPDATE_BOARD_DESCRIPTION, UPDATE_BOARD_INPUT.shape, async (args) => callResult(await updateBoard(host, args)), {
        annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
      }),
      tool(
        UPDATE_PLAN,
        UPDATE_PLAN_DESCRIPTION,
        {
          steps: z
            .array(z.object({ text: z.string(), status: z.enum(PLAN_STATUSES) }))
            .describe(UPDATE_PLAN_STEPS),
        },
        async (args) => callResult(recordPlan(args)),
        { annotations: { readOnlyHint: true, openWorldHint: false } },
      ),
    ],
  });
}

/**
 * A design chat's browser on the shared host: an in-process server under the name its
 * instructions give (`headless-browser`), its tools Chauffeur's browser tools.
 */
export function claudeDesignBrowser(name: string, call: BrowserCall): McpSdkServerConfigWithInstance {
  return createSdkMcpServer({ name, version: SIDECAR_VERSION, tools: browserTools(call) });
}

/** The browser tools: loaded with the server's others, as the server's `alwaysLoad` makes them. */
function browserTools(call: BrowserCall) {
  return BROWSER_TOOL_NAMES.map((name) => {
    const { description, input, readOnly } = BROWSER_TOOLS[name];
    return tool(name, description, input, async (args, extra) => ({ ...(await call(name, args, signalOf(extra))) }), {
      annotations: { readOnlyHint: readOnly, destructiveHint: false, openWorldHint: true },
    });
  });
}

function callResult(answer: ToolText) {
  return { content: [{ type: "text" as const, text: answer.text }], ...(answer.error ? { isError: true } : {}) };
}

/** Claude Code's id for the call (`tool_use_id`), which it passes in the MCP request's `_meta`. */
function toolUseIdOf(extra: unknown): string | undefined {
  const meta = (extra as { _meta?: unknown } | null)?._meta;
  const id = (meta as Record<string, unknown> | null | undefined)?.["claudecode/toolUseId"];
  return typeof id === "string" && id ? id : undefined;
}

/** The MCP request's abort signal: Claude Code gave up on the call (an interrupt). */
function signalOf(extra: unknown): AbortSignal | undefined {
  const signal = (extra as { signal?: unknown } | null)?.signal;
  return signal instanceof AbortSignal ? signal : undefined;
}
