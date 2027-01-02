// Claude's canUseTool callback, turned into `permission_request` / `question` events answered by
// `session.respond`.

import type { CanUseTool, PermissionResult } from "@anthropic-ai/claude-agent-sdk";
import type { JsonValue, Question, RequestAgent } from "../../protocol.ts";
import type { Outcome, PendingRequests } from "../pending.ts";
import type { Connected } from "./connections.ts";
import { CHAUFFEUR_TOOL_RULES } from "./options.ts";
import { type AlwaysAllow, AlwaysAllowed, alwaysAllow, alwaysConnected, ruleCovers } from "./always.ts";

export const ASK_USER_QUESTION = "AskUserQuestion";

/**
 * The SDK's permission callback, answered through `requests`. `refuse` denies a call without
 * asking (an exploration's plan guard, again here should the hook not have run). `agent` names
 * the subagent behind a request, from the agent id Claude Code gives when one asks. `asking` is
 * told of the tool call about to be put to the user: its automatic check, if any, is over.
 * `always` holds the rules the user allowed always in this chat: a call they cover is allowed
 * without asking, and the open requests a new one covers are allowed with it. `connected` tells the
 * tools Chauffeur connected: nothing is asked of one that only lets this session read.
 */
export function claudeCanUseTool(
  requests: PendingRequests,
  refuse?: (toolName: string, input: Record<string, unknown>) => string | undefined,
  agent?: (agentId: string) => RequestAgent,
  asking?: (toolUseId: string) => void,
  always: AlwaysAllowed = new AlwaysAllowed(),
  connected?: Connected,
): CanUseTool {
  return async (toolName, input, options) => {
    const refusal = refuse?.(toolName, input);
    if (refusal !== undefined) return { behavior: "deny", message: refusal };
    asking?.(options.toolUseID);
    // Chauffeur's tools: `add_repo` and `propose_run_command` ask the user themselves, and a
    // delegated chat asks for what its own agent does (delegate-tool.ts), and `session_ensure`
    // asks the user to log in through the daemon (session-tool.ts); the board is the agent's to
    // keep (board-tools.ts).
    const { mcpServer: server } = options;
    const connection = connected?.(server);
    if (CHAUFFEUR_TOOL_RULES.includes(toolName) || connection?.reads_only) {
      return { behavior: "allow", updatedInput: input };
    }
    // A background subagent's request outlives an interrupt, which ends the turn only (Claude
    // Code withdraws the turn's own requests). Asked then: a subagent may have been moved to the
    // background since it asked.
    const agentId = options.agentID;
    const outlivesTurn = agentId && agent ? () => agent(agentId).background : undefined;
    if (toolName === ASK_USER_QUESTION) {
      const outcome = await requests.ask(
        "question",
        (requestId) => ({ type: "question", request_id: requestId, questions: questionsOf(input) }),
        { signal: options.signal, outlivesTurn },
      );
      return permissionResult(outcome, input, undefined);
    }
    // Claude Code asks again in plan mode whatever the session's rules say: the chat's own answer.
    if (always.covering(toolName, input)) return { behavior: "allow", updatedInput: input };
    // Claude Code says when a lasting rule would grant more than this call: allowed once then.
    const remember = options.suppressAlwaysAllowRule
      ? undefined
      : server && connection
        ? alwaysConnected(toolName, server.name, connection)
        : alwaysAllow(toolName, input, options.suggestions);
    const outcome = await requests.ask(
      "permission",
      (requestId) => ({
        type: "permission_request",
        request_id: requestId,
        tool_name: toolName,
        input: input as JsonValue,
        title: options.title ?? null,
        ...(agentId && agent ? { agent: agent(agentId) } : {}),
        always: remember?.offered ?? [],
      }),
      {
        signal: options.signal,
        outlivesTurn,
        subject: { toolName, input },
        resolution: (o) => (remember && o.type === "allow" && o.always ? { rules: remember.offered.map(({ rule }) => rule) } : {}),
      },
    );
    if (remember && outcome.type === "allow" && outcome.always) {
      always.add(remember.rules);
      requests.allowCovered((call) => {
        const { rule } = remember.offered[remember.rules.findIndex((r) => ruleCovers(r, call.toolName, call.input))] ?? {};
        return rule === undefined ? undefined : [rule];
      });
    }
    return permissionResult(outcome, input, remember);
  };
}

/** The SDK's answer to a request. Always allow hands Claude Code the rules it remembers. */
export function permissionResult(outcome: Outcome, input: Record<string, unknown>, remember: AlwaysAllow | undefined): PermissionResult {
  switch (outcome.type) {
    case "allow":
      return outcome.always && remember
        ? { behavior: "allow", updatedInput: input, updatedPermissions: remember.updatedPermissions }
        : { behavior: "allow", updatedInput: input };
    case "answer":
      return { behavior: "allow", updatedInput: { ...input, answers: outcome.answers } };
    case "deny":
      return { behavior: "deny", message: outcome.message ?? "Denied by the user" };
    case "elicitation":
      return { behavior: "deny", message: "MCP confirmations must use their own request" };
    case "cancelled":
      // Read only when Chauffeur cancels it on an interrupt: Claude Code ignores the answer to a
      // request it withdrew itself, and is gone after a stop.
      return { behavior: "deny", message: "The user interrupted this request" };
  }
}

/** AskUserQuestion's input, defensively mapped onto the protocol's Question. */
export function questionsOf(input: Record<string, unknown>): Question[] {
  const questions = Array.isArray(input.questions) ? input.questions : [];
  return questions.map((raw: unknown) => {
    const q = (typeof raw === "object" && raw !== null ? raw : {}) as Record<string, unknown>;
    const options = Array.isArray(q.options) ? q.options : [];
    return {
      question: typeof q.question === "string" ? q.question : "",
      header: typeof q.header === "string" ? q.header : "",
      options: options.map((rawOption: unknown) => {
        const o = (typeof rawOption === "object" && rawOption !== null ? rawOption : {}) as Record<string, unknown>;
        return {
          label: typeof o.label === "string" ? o.label : "",
          description: typeof o.description === "string" ? o.description : "",
          // Markdown (the session asks for it): shown beside the options while this one is focused.
          ...(typeof o.preview === "string" && o.preview.trim() ? { preview: o.preview } : {}),
        };
      }),
      multi_select: q.multiSelect === true,
    };
  });
}
