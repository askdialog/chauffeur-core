import { describe, expect, test } from "bun:test";
import { homedir } from "node:os";
import type { Options, SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { claudeAsk } from "../src/agents/claude/ask.ts";
import type { ClaudeSessionDeps } from "../src/agents/claude/session.ts";
import { codexAsk } from "../src/agents/codex/ask.ts";
import { silentLogger } from "../src/log.ts";
import { ErrorCode } from "../src/protocol.ts";
import { codex, FakeAppServer, HOOK, turn } from "./support/codex-fakes.ts";

/** Deps whose query records its options and prompt and answers with `result`. */
function fakeDeps(result: SDKMessage) {
  const seen: { options?: Options; prompt: string } = { prompt: "" };
  const deps = {
    query: ({ prompt: input, options }: { prompt: AsyncIterable<{ message: { content: string } }>; options: Options }) => {
      seen.options = options;
      return (async function* () {
        for await (const message of input) seen.prompt = message.message.content;
        yield result;
      })();
    },
    resolveExecutable: () => "/opt/claude",
    baseEnv: { HOME: "/home/me" },
  } as unknown as ClaudeSessionDeps;
  return { deps, seen };
}

/** Asks a Codex whose turn fails for `codexErrorInfo`; null, an older one that says no reason. */
function askFailingCodex(codexErrorInfo: string | null) {
  const spawn = (options: ConstructorParameters<typeof FakeAppServer>[0]) => {
    const server = new FakeAppServer(options);
    server.handlers["turn/start"] = () => {
      const error = { message: "This content was flagged.", codexErrorInfo, additionalDetails: null, misalignment: null };
      setTimeout(() => server.push(codex.turnCompleted("turn-1", "failed", { error })));
      return { turn: turn("turn-1", "inProgress") };
    };
    return server;
  };
  const deps = { spawn, resolveExecutable: () => "/opt/codex", baseEnv: {}, hookCommand: () => HOOK };
  return codexAsk(deps, silentLogger, { ...params, agent: "codex" });
}

const success = (text: string) => ({ type: "result", subtype: "success", result: text }) as unknown as SDKMessage;
const params = { agent: "claude" as const, instructions: "Reply with JSON only.", request: "<messages>…</messages>", timeout_ms: 5_000 };

describe("asking one question", () => {
  test("asks Claude Code in one turn, with the instructions as its system prompt, no tools and the model given", async () => {
    const { deps, seen } = fakeDeps(success(' {"suggestions": []}\n'));
    const text = await claudeAsk(deps, { ...params, model: "opus", effort: "high" });
    expect(text).toBe('{"suggestions": []}');
    expect(seen.prompt).toBe("<messages>…</messages>");
    expect(seen.options).toMatchObject({
      systemPrompt: "Reply with JSON only.",
      model: "opus",
      effort: "high",
      tools: [],
      settingSources: [],
      persistSession: false,
      maxTurns: 1,
      cwd: homedir(),
    });
  });

  test("says why it could not answer", async () => {
    const failed = fakeDeps({ type: "result", subtype: "error_during_execution" } as unknown as SDKMessage);
    await expect(claudeAsk(failed.deps, params)).rejects.toThrow("Claude Code could not answer: error_during_execution");
    const apiError = fakeDeps({ type: "result", subtype: "success", is_error: true, result: "API Error: Connection error." } as unknown as SDKMessage);
    await expect(claudeAsk(apiError.deps, params)).rejects.toThrow("Claude Code could not answer: API Error: Connection error.");
    const empty = fakeDeps(success(" "));
    await expect(claudeAsk(empty.deps, params)).rejects.toThrow("Claude Code could not answer: an empty answer");
  });

  test("tells a model that refuses to read the request from one that did not answer", async () => {
    const refusal = fakeDeps({ type: "result", subtype: "success", is_error: true, stop_reason: "refusal", result: "API Error: flagged." } as unknown as SDKMessage);
    await expect(claudeAsk(refusal.deps, params)).rejects.toMatchObject({ code: ErrorCode.REFUSED, message: "Claude Code could not answer: API Error: flagged." });
    for (const policy of ["cyberPolicy", "bioPolicy", "misalignmentPolicyViolation"]) {
      await expect(askFailingCodex(policy)).rejects.toMatchObject({ code: ErrorCode.REFUSED, message: "Codex could not answer: This content was flagged." });
    }
    for (const reason of ["serverOverloaded", null]) {
      const failed = await askFailingCodex(reason).catch((error: unknown) => error);
      expect(failed).toBeInstanceOf(Error);
      expect(failed).not.toHaveProperty("code");
    }
  });
});
