import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { type CanUseTool, createSdkMcpServer, type HookCallback, query as claude, type Settings, type SpawnedProcess, type SpawnOptions } from "@anthropic-ai/claude-agent-sdk";
import { claudeConnections } from "../src/agents/claude/connections.ts";
import { buildClaudeOptions } from "../src/agents/claude/options.ts";
import { ClaudeSession } from "../src/agents/claude/session.ts";
import type { SessionStartParams } from "../src/protocol.ts";
import { optionDeps, startParams } from "./support/claude-options.ts";
import { LINEAR, LINEAR_READS, SENTRY } from "./support/connections.ts";
import { FakeHost, FakeQuery, flush } from "./support/fakes.ts";

const HOME = "/home/me";
const STATE = `${HOME}/.claude.json`;
const USER = `${HOME}/.claude/settings.json`;
const SHARED = "/w/.claude/settings.json";
const LOCAL = "/w/.claude/settings.local.json";
const TRUSTED = { projects: { "/w": { hasTrustDialogAccepted: true } } };
/** The user's own server of Linear, by a name of theirs. */
const OWN = { mcpServers: { issues: { type: "http", url: "https://mcp.linear.app/mcp" } } };
const CREATE = "mcp__chauffeur-linear__create_issue";

/** What a session is told, the user's files being these. */
function told(files: Record<string, unknown>, params: Partial<SessionStartParams> = {}) {
  const context = { env: { HOME }, cwd: "/w", directories: ["/w/web"], readJson: (path: string) => files[path] };
  const connections = claudeConnections(startParams({ connections: [LINEAR], ...params }), context);
  if (!connections) throw new Error("the session was given a connection");
  return connections;
}

const rules = (permissions: Partial<Record<"allow" | "ask" | "deny", string[]>>) => ({ permissions });

describe("the server a Claude session is given", () => {
  test("is the daemon's, with the session's token in its header, and the user's own is left out by its address", () => {
    const connections = told({}, { connections: [LINEAR, SENTRY] });
    const options = buildClaudeOptions(startParams({ connections: [LINEAR, SENTRY] }), { ...optionDeps, connections });
    expect(options.mcpServers).toMatchObject({
      "chauffeur-linear": { type: "http", url: LINEAR.url, headers: { Authorization: `Bearer ${LINEAR.token}` } },
      "chauffeur-sentry": { type: "http", url: SENTRY.url, headers: { Authorization: `Bearer ${SENTRY.token}` } },
    });
    const settings = options.settings as Settings;
    expect(settings.deniedMcpServers).toEqual([{ serverUrl: "https://mcp.linear.app/*" }, { serverUrl: "https://mcp.sentry.dev/*" }]);
    expect(settings.permissions).toBeUndefined();
  });

  test("leaves out by name those no address tells: one a program of theirs reaches, the one of their claude.ai account", () => {
    const { denied } = told({
      [STATE]: {
        mcpServers: { bridge: { command: "npx", args: ["mcp-remote", "https://mcp.linear.app/sse"] }, notes: { command: "notes-mcp" } },
        claudeAiMcpEverConnected: ["claude.ai Linear", "claude.ai Notion"],
      },
    });
    expect(denied).toEqual([{ serverUrl: "https://mcp.linear.app/*" }, { serverName: "claude.ai Linear" }, { serverName: "bridge" }]);
  });

  test("leaves the user's Playwright out as well when the session has Chauffeur's browser", () => {
    const options = buildClaudeOptions(startParams({ connections: [LINEAR], browser: { chrome: "/chrome", dir: "/browser" } }), {
      ...optionDeps,
      repoTools: createSdkMcpServer({ name: "chauffeur", tools: [] }),
      userPlaywright: { servers: ["playwright"], plugins: [] },
      connections: told({}),
    });
    expect((options.settings as Settings).deniedMcpServers).toEqual([{ serverName: "playwright" }, { serverUrl: "https://mcp.linear.app/*" }]);
  });

  test("changes nothing of a session given none, nor reads anything for it", () => {
    const readJson = () => {
      throw new Error("read for nothing");
    };
    for (const params of [startParams({}), startParams({ connections: [] })]) {
      const connections = claudeConnections(params, { env: { HOME }, cwd: "/w", directories: [], readJson });
      expect(connections).toBeUndefined();
      const { mcpServersDelivery, mcpServers, settings } = buildClaudeOptions(params, { ...optionDeps, connections });
      expect({ mcpServersDelivery, mcpServers, settings }).toEqual({
        mcpServersDelivery: undefined,
        mcpServers: undefined,
        settings: buildClaudeOptions(startParams({}), optionDeps).settings,
      });
    }
  });

  test("is told to Claude Code over its input alone: no argument nor variable of its process has the token", async () => {
    let spawned: SpawnOptions | undefined;
    const input = new PassThrough();
    const options = buildClaudeOptions(startParams({ connections: [LINEAR] }), { ...optionDeps, executable: "/opt/claude", connections: told({}) });
    options.spawnClaudeCodeProcess = (asked) => {
      spawned = asked;
      const child = new EventEmitter() as EventEmitter & SpawnedProcess;
      return Object.assign(child, { stdin: input, stdout: new PassThrough(), killed: false, exitCode: null, kill: () => child.emit("exit", 0, null) });
    };
    let written = "";
    const given = new Promise<void>((resolve) => {
      input.on("data", (chunk) => {
        written += String(chunk);
        if (written.includes(LINEAR.token)) resolve();
      });
    });
    const query = claude({ prompt: (async function* () {})(), options });
    query.initializationResult().catch(() => {});
    await given;
    query.close();
    expect(written).toContain(`Bearer ${LINEAR.token}`);
    expect(JSON.stringify([spawned?.command, spawned?.args, spawned?.env])).not.toContain(LINEAR.token);
  });
});

describe("what the user decided for their own server", () => {
  test("holds for the one in its place, tool by tool or whole, and for no other tool", () => {
    const { rules: given } = told({
      [STATE]: OWN,
      [USER]: rules({
        allow: ["mcp__issues__get_issue", "mcp__issues__list_*", "mcp__notes__read", "Bash(ls:*)"],
        ask: ["mcp__issues__create_issue"],
        deny: ["mcp__issues__delete_issue", "mcp__issues__update_issue(team:secret)", "mcp__notes"],
      }),
    });
    expect(given).toEqual({
      allow: ["mcp__chauffeur-linear__get_issue", "mcp__chauffeur-linear__list_*"],
      ask: ["mcp__chauffeur-linear__create_issue"],
      deny: ["mcp__chauffeur-linear__delete_issue", "mcp__chauffeur-linear__update_issue(team:secret)"],
    });
    for (const whole of ["mcp__issues", "mcp__issues__*"]) {
      expect(told({ [STATE]: OWN, [USER]: rules({ allow: [whole] }) }).rules.allow).toEqual(["mcp__chauffeur-linear__*"]);
    }
  });

  test("reaches Claude Code as rules of the session", () => {
    const connections = told({ [STATE]: OWN, [USER]: rules({ allow: ["mcp__issues__create_issue"], ask: ["mcp__issues__update_issue"], deny: ["mcp__issues__delete_issue"] }) });
    const options = buildClaudeOptions(startParams({ connections: [LINEAR] }), { ...optionDeps, connections });
    expect((options.settings as Settings).permissions).toEqual({
      allow: [CREATE],
      ask: ["mcp__chauffeur-linear__update_issue"],
      deny: ["mcp__chauffeur-linear__delete_issue"],
    });
  });

  test("is read wherever they declared it: for them, for this folder, in a repo, by a plugin, in their claude.ai account", () => {
    const linear = { url: "https://mcp.linear.app/mcp" };
    const plugins = `${HOME}/.claude/plugins/installed_plugins.json`;
    const installed = { plugins: { "linear@official": [{ installPath: "/plugins/linear" }] } };
    for (const [files, server] of [
      [{ [STATE]: { mcpServers: { "my issues": linear } } }, "my_issues"],
      [{ [STATE]: { projects: { "/w": { mcpServers: { here: linear } } } } }, "here"],
      [{ "/w/web/.mcp.json": { mcpServers: { team: linear } } }, "team"],
      [{ [plugins]: installed, "/plugins/linear/.mcp.json": { linear } }, "plugin_linear_linear"],
      [{ [plugins]: installed, "/plugins/linear/.claude-plugin/plugin.json": { mcpServers: { linear } } }, "plugin_linear_linear"],
      [{ [STATE]: { claudeAiMcpEverConnected: ["claude.ai Linear"] } }, "claude_ai_Linear"],
    ] as const) {
      const own = told({ ...files, [USER]: rules({ allow: [`mcp__${server}__create_issue`] }) });
      expect([server, own.rules.allow]).toEqual([server, [CREATE]]);
    }
    // One of another folder is none of this session's.
    const elsewhere = { [STATE]: { projects: { "/other": { mcpServers: { there: linear } } } }, [USER]: rules({ allow: ["mcp__there__create_issue"] }) };
    expect(told(elsewhere).rules.allow).toEqual([]);
  });

  test("is read at each of Claude Code's places, a repo's shared settings allowing only once its folder is trusted", () => {
    const deny = ["mcp__issues__delete_issue"];
    const shared = rules({ allow: ["mcp__issues__create_issue"], deny });
    expect(told({ [STATE]: { ...OWN, ...TRUSTED }, [SHARED]: shared }).rules).toMatchObject({ allow: [CREATE], deny: ["mcp__chauffeur-linear__delete_issue"] });
    expect(told({ [STATE]: OWN, [SHARED]: shared }).rules).toMatchObject({ allow: [], deny: ["mcp__chauffeur-linear__delete_issue"] });
    // Where Always allow writes, and what the daemon read there in the repo's clone.
    expect(told({ [STATE]: OWN, [LOCAL]: rules({ allow: ["mcp__issues__create_issue"], deny }) }).rules).toEqual({
      allow: [CREATE],
      ask: [],
      deny: ["mcp__chauffeur-linear__delete_issue"],
    });
    expect(told({ [STATE]: OWN }, { local_allow: ["mcp__issues__create_issue"] }).rules.allow).toEqual([CREATE]);
  });

  test("to refuse or ask, counts a rule over several servers; to allow, only one that names theirs", () => {
    const { rules: given } = told({
      [STATE]: { claudeAiMcpEverConnected: ["claude.ai Linear"] },
      [USER]: rules({ allow: ["mcp__*"], ask: ["mcp__claude_ai_*__create_*"], deny: ["mcp__*__delete_issue"] }),
    });
    expect(given.allow).toEqual([]);
    expect(given.ask).toContain("mcp__chauffeur-linear__create_*");
    expect(given.deny).toContain("mcp__chauffeur-linear__delete_issue");
  });

  test("keeps a rule about what a call holds only where Claude Code reads one: to ask or refuse, for one tool", () => {
    const detailed = ["mcp__issues__create_issue(team:secret)", "mcp__issues__update_*(team:secret)"];
    expect(told({ [STATE]: OWN, [USER]: rules({ allow: detailed, ask: detailed, deny: detailed }) }).rules).toEqual({
      allow: [],
      ask: [`${CREATE}(team:secret)`],
      deny: [`${CREATE}(team:secret)`],
    });
  });

  test("does not refuse the tool because one of their two ways to it was turned off, but does when it was the only one", () => {
    const off = rules({ allow: ["mcp__issues__create_issue"], deny: ["mcp__claude_ai_Linear"] });
    expect(told({ [STATE]: { ...OWN, claudeAiMcpEverConnected: ["claude.ai Linear"] }, [USER]: off }).rules).toEqual({ allow: [CREATE], ask: [], deny: [] });
    expect(told({ [STATE]: OWN, [USER]: rules({ deny: ["mcp__issues"] }) }).rules.deny).toEqual(["mcp__chauffeur-linear__*"]);
  });

  test("holds when it was given in this chat, or for Chauffeur's own in an earlier one", () => {
    const own = told({ [STATE]: OWN }, { always_allow: ["mcp__issues__create_issue", "Bash(ls:*)"] });
    expect(own.always).toEqual([CREATE]);
    expect(own.rules.allow).toEqual([CREATE]);
    expect(told({}, { always_allow: [CREATE] }).rules.allow).toEqual([CREATE]);
  });

  test("only keeps refusing where nothing but reads gets through", () => {
    const files = { [STATE]: OWN, [USER]: rules({ allow: ["mcp__issues__get_issue"], ask: ["mcp__issues__list_issues"], deny: ["mcp__issues__search"] }) };
    expect(told(files, { connections: [LINEAR_READS] }).rules).toEqual({ allow: [], ask: [], deny: ["mcp__chauffeur-linear__search"] });
  });
});

const homes: string[] = [];
afterAll(() => homes.forEach((home) => rmSync(home, { recursive: true, force: true })));

/** A whole session, the user's home holding these files. */
async function started(params: Partial<SessionStartParams>, files: Record<string, unknown> = {}, servers: FakeQuery["mcpServers"] = []) {
  const home = mkdtempSync(join(tmpdir(), "chauffeur-connections-"));
  homes.push(home);
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(home, path)), { recursive: true });
    writeFileSync(join(home, path), JSON.stringify(content));
  }
  const host = new FakeHost();
  let query: FakeQuery | undefined;
  let ids = 0;
  const session = new ClaudeSession(startParams({ connections: [LINEAR], ...params }), host, {
    query: ({ prompt, options }) => Object.assign((query = new FakeQuery(prompt, options)), { mcpServers: servers }),
    resolveExecutable: () => "/opt/claude",
    baseEnv: { PATH: "/usr/bin", HOME: home },
    initTimeoutMs: 200,
    stopTimeoutMs: 200,
    newRequestId: () => `req-${++ids}`,
  });
  await session.start();
  return { session, host, query: query as unknown as FakeQuery };
}

/** The session's own rules that allow something of Linear's. */
const allowed = (query: FakeQuery) => ((query.options.settings as Settings).permissions?.allow ?? []).filter((rule) => rule.includes("linear"));

const FROM_CHAUFFEUR = { name: LINEAR.name, source: "dynamic" };
const FROM_A_REPO = { name: LINEAR.name, source: "project" };

/** Claude Code puts a call to the chat. */
function ask(query: FakeQuery, mcpServer: { name: string; source: string }, extra: Partial<Parameters<CanUseTool>[2]> = {}) {
  const suggestions = [{ type: "addRules" as const, rules: [{ toolName: CREATE }], behavior: "allow" as const, destination: "localSettings" as const }];
  return query.options.canUseTool!(CREATE, { title: "x" }, { signal: new AbortController().signal, toolUseID: "t", requestId: "r", suggestions, mcpServer, ...extra });
}

/** What the session's hooks say of a tool about to run. */
async function beforeTool(query: FakeQuery, mcp_server: { name: string; source: string }) {
  const input = { hook_event_name: "PreToolUse", tool_name: CREATE, tool_input: {}, tool_use_id: "t", mcp_server } as never;
  const matchers = (query.options.hooks?.PreToolUse ?? []).filter(({ matcher }) => !matcher || new RegExp(`^(${matcher})$`).test(CREATE));
  const said = await Promise.all(matchers.flatMap(({ hooks }) => hooks).map((hook: HookCallback) => hook(input, "t", { signal: new AbortController().signal })));
  return said.flatMap((answer) => ("hookSpecificOutput" in answer && answer.hookSpecificOutput?.hookEventName === "PreToolUse" ? [answer.hookSpecificOutput.permissionDecision] : []));
}

describe("a call of a connected tool", () => {
  test("is asked as any other tool's is, nothing being allowed ahead", async () => {
    const { session, host, query } = await started({});
    expect(allowed(query)).toEqual([]);
    expect(await beforeTool(query, FROM_CHAUFFEUR)).toEqual([]);
    const answer = ask(query, FROM_CHAUFFEUR);
    await flush();
    expect(host.events.at(-1)).toMatchObject({ type: "permission_request", tool_name: CREATE });
    session.respond("req-1", { type: "deny", message: null });
    expect(await answer).toMatchObject({ behavior: "deny" });
    await session.stop();
  });

  test("is asked no more in a session that only reads, unless a repo's server took its name", async () => {
    for (const mode of ["plan", "default", "auto"] as const) {
      const { session, host, query } = await started({ connections: [LINEAR_READS], read_only: true, permission_mode: mode });
      expect(await beforeTool(query, FROM_CHAUFFEUR)).toEqual(["allow"]);
      expect(await ask(query, FROM_CHAUFFEUR)).toMatchObject({ behavior: "allow" });
      expect(host.types()).not.toContain("permission_request");
      expect(await beforeTool(query, FROM_A_REPO)).toEqual([]);
      void ask(query, FROM_A_REPO);
      await flush();
      expect(host.types()).toContain("permission_request");
      await session.stop();
    }
  });

  test("allowed always is so in each of Claude's chats, which the card says, and Claude Code writes it nowhere", async () => {
    const { session, host, query } = await started({});
    const answer = ask(query, FROM_CHAUFFEUR);
    await flush();
    expect(host.events.at(-1)).toMatchObject({ always: [{ rule: CREATE, reach: "tool", kept_in: "everywhere" }] });
    session.respond("req-1", { type: "allow", always: true });
    expect(await answer).toMatchObject({ behavior: "allow", updatedPermissions: [{ type: "addRules", rules: [{ toolName: CREATE }], destination: "session" }] });
    expect(host.events.at(-1)).toMatchObject({ type: "request_resolved", outcome: "allowed", rules: [CREATE] });
    expect(await ask(query, FROM_CHAUFFEUR)).toMatchObject({ behavior: "allow" });
    await session.stop();

    const next = await started({ always_allow: [CREATE] });
    expect(allowed(next.query)).toEqual([CREATE]);
    expect(await ask(next.query, FROM_CHAUFFEUR)).toMatchObject({ behavior: "allow" });
    expect(next.host.types()).not.toContain("permission_request");
    await next.session.stop();
  });

  test("is not asked when the user allowed it always of their own server, in this chat", async () => {
    const { session, host, query } = await started({ always_allow: ["mcp__issues__create_issue"] }, { ".claude.json": OWN });
    expect(await ask(query, FROM_CHAUFFEUR)).toMatchObject({ behavior: "allow" });
    expect(host.types()).not.toContain("permission_request");
    await session.stop();
  });
});

test("the user's files are only read", async () => {
  const files = { ".claude.json": OWN, ".claude/settings.json": rules({ allow: ["mcp__issues__create_issue"] }) };
  const { session } = await started({}, files);
  await session.stop();
  const home = homes.at(-1) as string;
  for (const [path, content] of Object.entries(files)) expect(await Bun.file(join(home, path)).json()).toEqual(content);
  expect([...new Bun.Glob("**/*").scanSync({ cwd: home, dot: true })].sort()).toEqual(Object.keys(files).sort());
});

test("the chat's list of servers leaves the connected tools to Chauffeur's settings, but not a repo's server of that name", async () => {
  const servers = [
    { name: LINEAR.name, status: "failed", source: "dynamic" },
    { name: "notes", status: "failed", source: "user" },
  ] as FakeQuery["mcpServers"];
  for (const [given, named] of [
    [servers, ["notes"]],
    [[{ ...servers[0], source: "project" }], [LINEAR.name]],
  ] as Array<[FakeQuery["mcpServers"], string[]]>) {
    const { session, host } = await started({}, {}, given);
    await flush();
    expect(host.events.flatMap((event) => (event.type === "mcp_status" ? event.servers.map(({ name }) => name) : []))).toEqual(named);
    await session.stop();
  }
});
