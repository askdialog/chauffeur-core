// One question in one turn (`agent.ask`): Find routines' analysis. No tools, no settings, no
// transcript, as titles and design briefs are asked; the model and effort the user chose.

import { homedir } from "node:os";
import type { Options, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { errorMessage } from "../../log.ts";
import { ErrorCode, type AgentAskParams } from "../../protocol.ts";
import { RpcError } from "../../rpc/peer.ts";
import { AsyncQueue } from "../../util/async-queue.ts";
import { SIDECAR_VERSION } from "../../version.ts";
import { effortLevel } from "./options.ts";
import type { ClaudeSessionDeps } from "./session.ts";

export async function claudeAsk(deps: ClaudeSessionDeps, params: AgentAskParams): Promise<string> {
  // Checked before any process starts: a bad effort is the caller's error.
  const effort = params.effort ? effortLevel(params.effort) : undefined;
  const abortController = new AbortController();
  const executable = deps.resolveExecutable();
  const input = new AsyncQueue<SDKUserMessage>();
  input.push({ type: "user", message: { role: "user", content: params.request }, parent_tool_use_id: null });
  input.end();
  const options: Options = {
    systemPrompt: params.instructions,
    tools: [],
    settingSources: [],
    persistSession: false,
    maxTurns: 1,
    cwd: homedir(),
    env: { CLAUDE_AGENT_SDK_CLIENT_APP: `chauffeur-sidecar/${SIDECAR_VERSION}`, ...deps.baseEnv },
    abortController,
    ...(params.model ? { model: params.model } : {}),
    ...(effort ? { effort } : {}),
    ...(executable ? { pathToClaudeCodeExecutable: executable } : {}),
  };
  const query = deps.query({ prompt: input, options });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const answer = (async () => {
    for await (const message of query) {
      if (message.type !== "result") continue;
      if (message.stop_reason === "refusal") throw new RpcError(ErrorCode.REFUSED, message.subtype === "success" && message.result || "the model refused");
      if (message.subtype !== "success") throw new Error(message.subtype);
      // An API error (no network, rate limited, overloaded) ends the turn as a success whose
      // result is the error's text: no answer from the model.
      if (message.is_error) throw new Error(message.result || "an API error");
      return message.result.trim();
    }
    throw new Error("no answer");
  })();
  try {
    const text = await Promise.race([
      answer,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`no answer after ${Math.round(params.timeout_ms / 1000)}s`)), params.timeout_ms);
      }),
    ]);
    if (!text) throw new Error("an empty answer");
    return text;
  } catch (error) {
    const why = `Claude Code could not answer: ${errorMessage(error)}`;
    throw error instanceof RpcError ? new RpcError(error.code, why) : new Error(why);
  } finally {
    clearTimeout(timer);
    abortController.abort();
  }
}
