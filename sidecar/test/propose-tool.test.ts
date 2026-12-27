import { describe, expect, test } from "bun:test";
import { claudeRepoTools } from "../src/agents/claude/repo-tools.ts";
import { codexChauffeurTools, codexToolCall } from "../src/agents/codex/repo-tools.ts";
import { PendingRequests } from "../src/agents/pending.ts";
import { PROPOSE_CHANGE, PROPOSE_CHANGE_SCHEMA, proposeChange, RECORD_ANSWER, recordAnswer } from "../src/agents/propose-tool.ts";
import { vibeChauffeurTools } from "../src/agents/vibe/tools.ts";
import { FakeHost } from "./support/fakes.ts";

const CHANGE = {
  title: "An order opens without being logged in, if you know its number.",
  evidence: "A test reads another customer's order.",
  impact: "The address and what was ordered. Not the payment.",
  change: "Ask for the login before showing an order. 1 file, about 10 lines.",
  question: "Is it a real flaw?",
  yes: "Yes, fix it",
};

describe("a routine's run proposing a change", () => {
  test("puts every part of it to the user, and is told to end its turn", async () => {
    const host = new FakeHost();
    const answer = await proposeChange(host, CHANGE);
    expect(answer.error).toBe(false);
    expect(answer.text).toContain("End your turn now");
    expect(host.proposed).toEqual([CHANGE]);
    const missing = await proposeChange(host, { title: "x" });
    expect(missing).toMatchObject({ error: true });
    expect(missing.text).toContain("evidence");
    expect(host.proposed).toHaveLength(1);
    host.refusal = new Error("another run of this routine proposes a change");
    expect(await proposeChange(host, CHANGE)).toEqual({ text: "Chauffeur could not put the change to the user: another run of this routine proposes a change", error: true });
  });

  test("records an answer given in the chat", async () => {
    const host = new FakeHost();
    expect((await recordAnswer(host, { accepted: true, note: "with a test" })).text).toContain("open its pull request");
    expect((await recordAnswer(host, { accepted: false })).text).toContain("Undo");
    expect(host.recorded).toEqual([{ accepted: true, note: "with a test" }, { accepted: false, note: undefined }]);
    expect((await recordAnswer(host, {})).error).toBe(true);
    host.refusal = new Error("the user wrote nothing in this chat");
    expect((await recordAnswer(host, { accepted: true })).text).toContain("the user wrote nothing in this chat");
  });

  test("has its tools with the three agents, and no other chat does", async () => {
    const host = new FakeHost();
    const requests = new PendingRequests(() => {});
    const codex = (options: Parameters<typeof codexChauffeurTools>[0]) => {
      const [namespace] = codexChauffeurTools(options) as Array<{ tools: Array<{ name: string; inputSchema: unknown }> }>;
      return namespace!.tools;
    };
    expect(codex({}).map((tool) => tool.name)).not.toContain(PROPOSE_CHANGE);
    expect(codex({ propose: true }).find((tool) => tool.name === PROPOSE_CHANGE)?.inputSchema).toEqual(PROPOSE_CHANGE_SCHEMA);
    const call = (tool: string, args: unknown) => codexToolCall({ namespace: "chauffeur", tool, arguments: args, callId: "1" } as never, host, requests);
    expect((await call(PROPOSE_CHANGE, CHANGE)).success).toBe(true);
    expect((await call(RECORD_ANSWER, { accepted: true })).success).toBe(true);

    const vibe = (propose: boolean) => vibeChauffeurTools(host, requests, { delegate: false, propose, interrupted: () => new AbortController().signal, followUp: () => {} });
    expect(vibe(false).map((tool) => tool.name)).not.toContain(PROPOSE_CHANGE);
    await vibe(true).find((tool) => tool.name === PROPOSE_CHANGE)!.run(CHANGE, new AbortController().signal);
    expect(host.proposed).toEqual([CHANGE, CHANGE]);

    const claude = (propose: boolean) => {
      const { instance } = claudeRepoTools(host, requests, { propose }) as unknown as { instance: { _registeredTools: Record<string, unknown> } };
      return Object.keys(instance._registeredTools);
    };
    expect(claude(true)).toEqual(expect.arrayContaining([PROPOSE_CHANGE, RECORD_ANSWER]));
    expect(claude(false)).not.toContain(PROPOSE_CHANGE);
  });
});
