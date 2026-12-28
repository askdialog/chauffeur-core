import { describe, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { CHAUFFEUR_TOOL_RULES } from "../src/agents/claude/options.ts";
import { claudeRepoTools } from "../src/agents/claude/repo-tools.ts";
import { codexChauffeurTools, codexToolCall } from "../src/agents/codex/repo-tools.ts";
import { PendingRequests } from "../src/agents/pending.ts";
import { PROPOSE_RUN_COMMAND_TOOL, proposeRunCommand, proposesRunCommands } from "../src/agents/run-command-tool.ts";
import { vibeChauffeurTools } from "../src/agents/vibe/tools.ts";
import type { ChatEvent, RequestResponse } from "../src/protocol.ts";
import { FakeHost, flush } from "./support/fakes.ts";

const VITE = "npm run dev -- --port $CHAUFFEUR_PORT";

function setup() {
  const host = new FakeHost();
  const events: ChatEvent[] = [];
  const requests = new PendingRequests((event) => events.push(event), () => "req-1");
  /** Proposes a command and gives the user's answer to it. */
  const answered = async (input: unknown, response: RequestResponse) => {
    const call = proposeRunCommand(host, requests, input);
    await flush();
    requests.respond("req-1", response);
    return call;
  };
  return { host, events, requests, answered };
}

describe("propose_run_command", () => {
  test("puts the exact command to the user, and nothing is kept nor run before they say yes", async () => {
    const { host, events, requests } = setup();
    const call = proposeRunCommand(host, requests, { repo: "web", command: ` ${VITE}\n` });
    await flush();
    expect(events).toEqual([
      {
        type: "permission_request",
        request_id: "req-1",
        tool_name: "mcp__chauffeur__propose_run_command",
        input: { repo: "web", command: VITE },
        title: "Run web with this command?",
      },
    ]);
    expect(host.runCommands).toEqual([]);
    // From the phone or the CLI, yes is the command as proposed, for the user.
    requests.respond("req-1", { type: "allow", always: false });
    expect(await call).toEqual({
      text:
        "The user said yes: it is kept as dev, for them, on this machine. It starts now: the user sees its address and " +
        "its output in Chauffeur, so do not start it yourself.",
      error: false,
    });
    expect(host.runCommands).toEqual([{ repo: "web", command: VITE, keep: "me" }]);
    expect(events.at(-1)).toEqual({
      type: "request_resolved",
      request_id: "req-1",
      outcome: "allowed",
      run_command: { command: VITE, keep: "me" },
    });
  });

  test("keeps the command as the user changed it, for the team, and tells the agent where", async () => {
    const { host, events, answered } = setup();
    const run_command = { command: "npm run admin", keep: "team" as const };
    const answer = await answered({ repo: "acme/Web", command: VITE, name: "admin" }, { type: "allow", always: false, run_command });
    expect(host.runCommands).toEqual([{ repo: "web", name: "admin", ...run_command }]);
    expect(answer.text).toStartWith(
      "The user said yes to `npm run admin`: it is kept as admin, in web/.chauffeur/settings.toml, for the team: it goes with the branch's next commit.",
    );
    expect(events.at(-1)).toMatchObject({ outcome: "allowed", run_command });
  });

  test("Not now keeps nothing, and passes the user's words on", async () => {
    const { host, events, answered } = setup();
    const answer = await answered({ repo: "web", command: VITE }, { type: "deny", message: "it needs the API first" });
    expect(answer).toMatchObject({ error: false });
    expect(answer.text).toStartWith("The user chose not to keep this command now: it needs the API first");
    expect(host.runCommands).toEqual([]);
    expect(events.at(-1)).toEqual({ type: "request_resolved", request_id: "req-1", outcome: "denied" });
  });

  test("an empty command is not taken: the question stays open", async () => {
    const { host, requests, answered } = setup();
    const call = answered({ repo: "web", command: VITE }, { type: "allow", always: false, run_command: { command: "  ", keep: "me" } });
    await expect(call).rejects.toThrow("the run command is empty");
    expect(requests.size).toBe(1);
    expect(host.runCommands).toEqual([]);
  });

  test("an interrupted call withdraws its card", async () => {
    const { host, events, requests } = setup();
    const abort = new AbortController();
    const call = proposeRunCommand(host, requests, { repo: "web", command: VITE }, { signal: abort.signal });
    await flush();
    abort.abort();
    expect(await call).toMatchObject({ error: true });
    expect(events.at(-1)).toEqual({ type: "request_resolved", request_id: "req-1", outcome: "cancelled" });
    expect(host.runCommands).toEqual([]);
  });

  test("what cannot run is refused without asking", async () => {
    const { host, events, requests } = setup();
    const refused = async (input: unknown) => {
      const answer = await proposeRunCommand(host, requests, input);
      expect(answer.error).toBe(true);
      return answer.text;
    };
    expect(await refused({ repo: "web" })).toBe("Name the repo in `repo` and give what runs it in `command`.");
    expect(await refused({ repo: "analytics", command: VITE })).toBe("analytics is not a repo of this workspace. It has: web.");
    host.repos = { ...host.repos, state: "archiving" };
    expect(await refused({ repo: "web", command: VITE })).toBe("This workspace is archiving: nothing runs in it now.");
    host.repos = { ...host.repos, explore: true };
    expect(await refused({ repo: "web", command: VITE })).toBe("This is an exploration: nothing runs in it.");
    host.listRepos = () => Promise.reject(new Error("gh is logged out"));
    expect(await refused({ repo: "web", command: VITE })).toBe("Chauffeur could not list the repos: gh is logged out");
    expect(events).toEqual([]);
  });

  test("a command that could not be kept is an error the agent reads", async () => {
    const { host, answered } = setup();
    host.runCommandError = new Error("web/.chauffeur/settings.toml is not valid TOML: fix it first");
    expect(await answered({ repo: "web", command: VITE }, { type: "allow", always: false })).toEqual({
      text: "The user said yes, but Chauffeur could not run it: web/.chauffeur/settings.toml is not valid TOML: fix it first",
      error: true,
    });
  });

  test("an exploration and an automation's run have no such tool", () => {
    const automation = { keeps: [] } as never;
    expect(proposesRunCommands({ read_only: false })).toBe(true);
    expect(proposesRunCommands({ read_only: true })).toBe(false);
    expect(proposesRunCommands({ read_only: false, automation })).toBe(false);
  });
});

describe("each agent's propose_run_command", () => {
  const input = { repo: "web", command: VITE };
  const YES: RequestResponse = { type: "allow", always: false };

  test("Claude: a tool the chat allows itself, for it asks the user on its own", async () => {
    const { host, requests } = setup();
    const connected = async (options: { runCommand?: boolean }) => {
      const client = new Client({ name: "test", version: "0" });
      const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
      await claudeRepoTools(host, requests, options).instance.connect(serverSide);
      await client.connect(clientSide);
      return client;
    };
    const named = async (client: Client) => (await client.listTools()).tools.map((tool) => tool.name);
    expect(await named(await connected({}))).not.toContain("propose_run_command");
    const client = await connected({ runCommand: true });
    expect(await named(client)).toContain("propose_run_command");
    const call = client.callTool({ name: "propose_run_command", arguments: input });
    await flush();
    await flush();
    requests.respond("req-1", YES);
    expect(JSON.stringify(await call)).toContain("it is kept as dev");
    expect(CHAUFFEUR_TOOL_RULES).toContain(PROPOSE_RUN_COMMAND_TOOL);
  });

  test("Codex: a dynamic tool of the thread", async () => {
    const { host, requests } = setup();
    expect(JSON.stringify(codexChauffeurTools({ runCommand: true }))).toContain('"propose_run_command"');
    const call = { threadId: "t", turnId: "turn", callId: "call-1", namespace: "chauffeur", tool: "propose_run_command", arguments: input };
    const answer = codexToolCall(call as never, host, requests);
    await flush();
    requests.respond("req-1", YES);
    expect(await answer).toMatchObject({ success: true });
    expect(host.runCommands).toHaveLength(1);
  });

  test("Vibe: answers within its limit, and the user's later answer comes as a message", async () => {
    const { host, requests } = setup();
    const said: string[] = [];
    const tools = vibeChauffeurTools(host, requests, {
      delegate: false,
      runCommand: true,
      interrupted: () => new AbortController().signal,
      followUp: (text) => said.push(text),
      answerWithinMs: 5,
    });
    const tool = tools.find((one) => one.name === "propose_run_command");
    expect(JSON.stringify(await tool?.run(input, new AbortController().signal))).toContain("do not call propose_run_command again");
    requests.respond("req-1", YES);
    await flush();
    expect(said).toHaveLength(1);
    expect(said[0]).toStartWith("Chauffeur: the user answered your propose_run_command call. The user said yes");
  });
});
