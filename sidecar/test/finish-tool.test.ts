import { describe, expect, test } from "bun:test";
import { buildHooks, RESULT_REMINDER } from "../src/agents/claude/hooks.ts";
import { CHAUFFEUR_TOOL_RULES } from "../src/agents/claude/options.ts";
import { claudeRepoTools } from "../src/agents/claude/repo-tools.ts";
import { codexChauffeurTools, codexToolCall } from "../src/agents/codex/repo-tools.ts";
import { FINISH_RUN, FINISH_RUN_SCHEMA, FINISH_RUN_TOOL, finishRun } from "../src/agents/finish-tool.ts";
import { PendingRequests } from "../src/agents/pending.ts";
import { vibeChauffeurTools } from "../src/agents/vibe/tools.ts";
import type { AutomationGuard } from "../src/protocol.ts";
import { FakeHost } from "./support/fakes.ts";

const DONE = { outcome: "done" as const, summary: "Three tickets sorted." };
const GUARD: AutomationGuard = { protected_branches: ["main"], trees: [], lifted_by: [] };

describe("a routine's run saying how it went", () => {
  test("gives the outcome and a sentence, and is told to end its turn", async () => {
    const host = new FakeHost();
    expect(await finishRun(host, DONE)).toEqual({ text: "Recorded: the user sees it. End your turn now.", error: false });
    expect(host.finished).toEqual([DONE]);
    for (const wrong of [{ outcome: "ok", summary: "x" }, { outcome: "done" }, {}]) expect((await finishRun(host, wrong)).error).toBe(true);
    host.refusal = new Error("only the routine's run itself says how it went");
    expect((await finishRun(host, DONE)).text).toBe("Chauffeur could not record how the run went: only the routine's run itself says how it went");
    expect(host.finished).toHaveLength(1);
  });

  test("has its tool with the three agents, and no other chat does", async () => {
    const host = new FakeHost();
    const requests = new PendingRequests(() => {});
    const codex = (run: boolean) => {
      const [namespace] = codexChauffeurTools({ run }) as Array<{ tools: Array<{ name: string; inputSchema: unknown }> }>;
      return namespace!.tools.find((tool) => tool.name === FINISH_RUN)?.inputSchema;
    };
    expect(codex(true)).toEqual(FINISH_RUN_SCHEMA);
    expect(codex(false)).toBeUndefined();
    expect((await codexToolCall({ namespace: "chauffeur", tool: FINISH_RUN, arguments: DONE, callId: "1" } as never, host, requests)).success).toBe(true);

    const vibe = (run: boolean) =>
      vibeChauffeurTools(host, requests, { delegate: false, run, interrupted: () => new AbortController().signal, followUp: () => {} }).find((tool) => tool.name === FINISH_RUN);
    expect(vibe(false)).toBeUndefined();
    await vibe(true)!.run(DONE, new AbortController().signal);

    const claude = (run: boolean) => {
      const { instance } = claudeRepoTools(host, requests, { run }) as unknown as { instance: { _registeredTools: Record<string, { handler: (args: unknown, extra: unknown) => Promise<unknown> }> } };
      return instance._registeredTools[FINISH_RUN];
    };
    expect(claude(false)).toBeUndefined();
    await claude(true)!.handler(DONE, {});
    expect(host.finished).toEqual([DONE, DONE, DONE]);
    // Never put to the user, whatever the run's permission mode.
    expect(CHAUFFEUR_TOOL_RULES).toContain(FINISH_RUN_TOOL);
  });
});

describe("Claude ending a run's turn", () => {
  const stop = (host: FakeHost, automation: AutomationGuard | undefined = GUARD) => {
    const hook = buildHooks(host, undefined, undefined, undefined, undefined, undefined, undefined, automation).Stop?.[0]?.hooks[0];
    return hook && ((tasks: string[] = []) =>
      hook({ hook_event_name: "Stop", stop_hook_active: false, background_tasks: tasks.map((type) => ({ id: "t", type, status: "running", description: "" })) } as never, undefined, {
        signal: new AbortController().signal,
      }));
  };

  const reminder = { hookSpecificOutput: { hookEventName: "Stop" as const, additionalContext: RESULT_REMINDER } };

  test("is reminded once that it has not said how the run went", async () => {
    const host = new FakeHost();
    const ends = stop(host)!;
    expect(await ends()).toEqual({});
    host.owes = true;
    // What works for it in the background wakes it; a server it left running does not.
    expect(await ends(["subagent"])).toEqual({});
    expect(await ends(["workflow", "shell"])).toEqual({});
    expect(await ends(["shell"])).toEqual(reminder);
    expect(await ends()).toEqual({});
  });

  test("ends as it wants when Chauffeur cannot tell, and in any other chat", async () => {
    const host = new FakeHost();
    host.owes = true;
    host.refusal = new Error("the daemon stops");
    const ends = stop(host)!;
    expect(await ends()).toEqual({});
    host.refusal = undefined;
    expect(await ends()).toEqual(reminder);
    expect(buildHooks(host).Stop).toBeUndefined();
  });
});
