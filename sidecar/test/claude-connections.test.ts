import { afterAll, describe, expect, mock, test } from "bun:test";
import * as fs from "node:fs";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { type CanUseTool, createSdkMcpServer, type HookCallback, query as claude, type Settings, type SpawnedProcess, type SpawnOptions } from "@anthropic-ai/claude-agent-sdk";
import { claudeConnections } from "../src/agents/claude/connections.ts";
import { buildClaudeOptions } from "../src/agents/claude/options.ts";
import { ClaudeSession } from "../src/agents/claude/session.ts";
import { silentLogger } from "../src/log.ts";
import type { SessionStartParams } from "../src/protocol.ts";
import { optionDeps, startParams } from "./support/claude-options.ts";
import { LINEAR, LINEAR_READS, SENTRY } from "./support/connections.ts";
import { FakeHost, FakeQuery, flush } from "./support/fakes.ts";

const HOME = "/home/me";
const STATE = `${HOME}/.claude.json`;
const USER = `${HOME}/.claude/settings.json`;
const SHARED = "/w/.claude/settings.json";
const LOCAL = "/w/.claude/settings.local.json";
const FOLDER = "/w/.mcp.json";
/** What an organization wrote on this machine. */
const MANAGED = `${process.platform === "darwin" ? "/Library/Application Support/ClaudeCode" : "/etc/claude-code"}/managed-settings.json`;
const AT_LINEAR = { type: "http", url: "https://mcp.linear.app/mcp" };
const ELSEWHERE = { type: "http", url: "https://notes.example/mcp" };
/** The user's own server of Linear, by a name of theirs. */
const OWN = { mcpServers: { issues: AT_LINEAR } };
const ACCOUNT = { claudeAiMcpEverConnected: ["claude.ai Linear", "claude.ai Notion"] };
const PLUGINS = `${HOME}/.claude/plugins/installed_plugins.json`;
/** The one a plugin of theirs brings. */
const PLUGIN = { [PLUGINS]: { plugins: { "linear@official": [{ installPath: "/plugins/linear" }] } }, "/plugins/linear/.mcp.json": { linear: AT_LINEAR } };
const ON = { enabledPlugins: { "linear@official": true } };
/** A tool as Claude Code names it in the session, and what is always allowed of it as the chat keeps it. */
const CREATE = "mcp__issues__create_issue";
const KEPT = "connection:linear:create_issue";

type Files = Record<string, unknown>;

/** What a session is told, the user's files being these, and what the log says. */
function told(files: Files, params: Partial<SessionStartParams> = {}, env: Record<string, string> = {}) {
  const lines: string[] = [];
  const context = { env: { HOME, ...env }, cwd: "/w", directories: ["/w/web"], readJson: (path: string) => files[path] };
  const connections = claudeConnections(startParams({ connections: [LINEAR], ...params }), context, { ...silentLogger, info: (line: string) => void lines.push(line) });
  return { connections, names: Object.keys(connections?.servers ?? {}), denied: connections?.denied, lines };
}

const rules = (permissions: Partial<Record<"allow" | "ask" | "deny", string[]>>) => ({ permissions });
/** Two ways to keep a server out: in this folder, by its name, and in any settings. */
const turnedOff = (...names: string[]) => ({ projects: { "/w": { disabledMcpServers: names } } });
const refused = (refusal: object) => ({ deniedMcpServers: [refusal] });

describe("the server a Claude session is given", () => {
  test("is the daemon's, with the session's token in its header, and the user's own is left out by its address", () => {
    const { connections } = told({}, { connections: [LINEAR, SENTRY] });
    const options = buildClaudeOptions(startParams({ connections: [LINEAR, SENTRY] }), { ...optionDeps, connections });
    expect(options.mcpServers).toMatchObject({
      "chauffeur-linear": { type: "http", url: LINEAR.url, headers: { Authorization: `Bearer ${LINEAR.token}` } },
      "chauffeur-sentry": { type: "http", url: SENTRY.url, headers: { Authorization: `Bearer ${SENTRY.token}` } },
    });
    const settings = options.settings as Settings;
    expect(settings.deniedMcpServers).toEqual([{ serverUrl: "https://mcp.linear.app/*" }, { serverUrl: "https://mcp.sentry.dev/*" }]);
    expect(settings.permissions).toBeUndefined();
  });

  test("takes the name of the one in whose place it is, as Claude Code writes it in a tool's, wherever they declared it", () => {
    for (const [name, files] of [
      ["my_issues", { [STATE]: { mcpServers: { "my issues": AT_LINEAR } } }],
      ["bridge", { [STATE]: { mcpServers: { bridge: { command: "npx", args: ["mcp-remote", "https://mcp.linear.app/sse"] } } } }],
      ["here", { [STATE]: { projects: { "/w": { mcpServers: { here: AT_LINEAR } } } } }],
      ["team", { [FOLDER]: { mcpServers: { team: AT_LINEAR } } }],
      ["plugin_linear_linear", { ...PLUGIN, [USER]: ON }],
      ["plugin_linear_linear", { [PLUGINS]: PLUGIN[PLUGINS], "/plugins/linear/.claude-plugin/plugin.json": { mcpServers: { linear: AT_LINEAR } }, [LOCAL]: ON }],
      ["claude_ai_Linear", { [STATE]: ACCOUNT }],
      // Claude Code hides a plugin's, or their account's, that is where theirs is.
      ["issues", { ...PLUGIN, [USER]: ON, [STATE]: { ...OWN, ...ACCOUNT } }],
      // It reads none of another folder, nor a repo's file where that is beside the folder.
      ["chauffeur-linear", { [STATE]: { projects: { "/other": OWN } }, "/w/web/.mcp.json": OWN }],
    ] as Array<[string, Files]>) {
      const { connections, lines } = told(files);
      expect([Object.keys(connections?.servers ?? {}), [...(connections?.named ?? [])], lines]).toEqual([[name], [[name, LINEAR]], []]);
    }
  });

  test("is given the time for a call and the place in the prompt that theirs had", () => {
    const more = { timeout: 600_000, alwaysLoad: true };
    const { connections } = told({ [STATE]: { mcpServers: { issues: { ...AT_LINEAR, headers: { Authorization: "Bearer theirs" }, ...more } } } });
    expect(connections?.servers.issues).toEqual({ type: "http", url: LINEAR.url, headers: { Authorization: `Bearer ${LINEAR.token}` }, ...more });
  });

  test("goes by Chauffeur's name when theirs is off, however they turned it off: what they decided of it says nothing", () => {
    const bridge = { command: "npx", args: ["mcp-remote", "https://mcp.linear.app/sse"] };
    for (const [why, files, env] of [
      ["in this folder", { [STATE]: { ...OWN, ...turnedOff("issues") } }],
      ["by its name", { [STATE]: OWN, [USER]: refused({ serverName: "issues" }) }],
      ["by its command", { [STATE]: { mcpServers: { bridge } }, [USER]: refused({ serverCommand: [bridge.command, ...bridge.args] }) }],
      ["one of the folder's they said no to", { [FOLDER]: OWN, [LOCAL]: { disabledMcpjsonServers: ["issues"] } }],
      ["a plugin nobody turned on", PLUGIN],
      ["a plugin that is off here", { ...PLUGIN, [USER]: ON, [LOCAL]: { enabledPlugins: { "linear@official": false } } }],
      ["a plugin their organization turned off", { ...PLUGIN, [LOCAL]: ON, [MANAGED]: { enabledPlugins: { "linear@official": false } } }],
      ["a plugin's server", { ...PLUGIN, [USER]: ON, [STATE]: turnedOff("plugin:linear:linear") }],
      ["a connector of their account", { [STATE]: { ...ACCOUNT, ...turnedOff("claude.ai Linear") } }],
      ["every connector", { [STATE]: ACCOUNT, [SHARED]: { disableClaudeAiConnectors: true } }],
      ["every connector, by their environment", { [STATE]: ACCOUNT }, { ENABLE_CLAUDEAI_MCP_SERVERS: "false" }],
    ] as Array<[string, Files, Record<string, string>?]>) {
      // What they had decided for it, in this chat as well, is for a name that the session does not have.
      const decided = { always_allow: ["mcp__issues__create_issue"] };
      const { connections, names, lines } = told(files, decided, env);
      expect([why, names, connections?.always, lines]).toEqual([why, ["chauffeur-linear"], [], []]);
    }
    // A refusal of something else turns nothing off.
    for (const refusal of [{ serverCommand: ["npx", "mcp-remote"] }, { serverName: "Issues" }, {}]) {
      expect([refusal, told({ [STATE]: OWN, [USER]: refused(refusal) }).names]).toEqual([refusal, ["issues"]]);
    }
  });

  test("goes by no name they gave another server, even one that is off or refused: what they allowed of that one would be allowed of it", () => {
    const [mine, other] = [{ "my issues": AT_LINEAR }, { my_issues: ELSEWHERE, "chauffeur-sentry": ELSEWHERE }];
    for (const [why, files] of [
      ["off in this folder", { [STATE]: { mcpServers: { ...mine, ...other }, ...turnedOff("my_issues", "chauffeur-sentry") } }],
      ["refused by its address", { [STATE]: { mcpServers: { ...mine, ...other } }, [USER]: refused({ serverUrl: ELSEWHERE.url }) }],
      ["the folder's, which they said no to", { [STATE]: { mcpServers: mine }, [FOLDER]: { mcpServers: other }, [LOCAL]: { disabledMcpjsonServers: ["my_issues", "chauffeur-sentry"] } }],
    ] as Array<[string, Files]>) {
      const { names, lines } = told(files, { connections: [LINEAR, SENTRY] });
      expect([why, names, lines]).toEqual([why, ["chauffeur-sentry-2"], [expect.stringContaining("linear: the session keeps the user's own server and goes without Chauffeur's: another server has its name")]]);
    }
  });

  test("of two by one name, takes the place of the one Claude Code starts: the folder's over theirs, the one they have for it alone over both", () => {
    const named = (declaration: unknown) => ({ mcpServers: { issues: declaration } });
    expect(told({ [STATE]: OWN, [FOLDER]: named(ELSEWHERE) }).names).toEqual(["chauffeur-linear"]);
    expect(told({ [STATE]: named(ELSEWHERE), [FOLDER]: OWN }).names).toEqual(["issues"]);
    expect(told({ [STATE]: { projects: { "/w": OWN } }, [FOLDER]: named(ELSEWHERE) }).names).toEqual(["issues"]);
    // The folder's, refused, is none.
    expect(told({ [STATE]: OWN, [FOLDER]: named(ELSEWHERE), [USER]: { disabledMcpjsonServers: ["issues"] } }).names).toEqual(["issues"]);
  });

  test("is refused with none of theirs: a program goes by its command, one that no address tells by a name ours never has", () => {
    const bridge = { command: "npx", args: ["-y", "mcp-remote", "https://mcp.linear.app/mcp"] };
    const { denied, names } = told({
      ...PLUGIN,
      "/plugins/linear/.mcp.json": { bridge },
      [STATE]: { mcpServers: { bridge, notes: { command: "notes-mcp" } } },
      [USER]: ON,
    });
    expect(names).toEqual(["bridge"]);
    expect(denied).toEqual([{ serverUrl: "https://mcp.linear.app/*" }, { serverCommand: ["npx", "-y", "mcp-remote", "https://mcp.linear.app/mcp"] }, { serverName: "plugin:linear:bridge" }]);
    expect(told({ [STATE]: { ...OWN, ...ACCOUNT } }).denied).toEqual([{ serverUrl: "https://mcp.linear.app/*" }, { serverName: "claude.ai Linear" }]);
  });

  test("leaves the user's Playwright out as well when the session has Chauffeur's browser", () => {
    const options = buildClaudeOptions(startParams({ connections: [LINEAR], browser: { chrome: "/chrome", dir: "/browser" } }), {
      ...optionDeps,
      repoTools: createSdkMcpServer({ name: "chauffeur", tools: [] }),
      userPlaywright: { servers: ["playwright"], plugins: [] },
      connections: told({}).connections,
    });
    expect((options.settings as Settings).deniedMcpServers).toEqual([{ serverName: "playwright" }, { serverUrl: "https://mcp.linear.app/*" }]);
  });

  test("changes nothing of a session given none, nor reads anything for it", () => {
    const readJson = () => {
      throw new Error("read for nothing");
    };
    for (const params of [startParams({}), startParams({ connections: [] })]) {
      const connections = claudeConnections(params, { env: { HOME }, cwd: "/w", directories: [], readJson }, silentLogger);
      expect(connections).toBeUndefined();
      expect(buildClaudeOptions(params, { ...optionDeps, connections })).toEqual(buildClaudeOptions(startParams({}), optionDeps));
    }
  });

  test("is told to Claude Code over its input alone: no argument nor variable of its process has the token, or the program it replaces", async () => {
    let spawned: SpawnOptions | undefined;
    const input = new PassThrough();
    const bridge = { command: "npx", args: ["mcp-remote", "https://mcp.linear.app/sse"] };
    const options = buildClaudeOptions(startParams({ connections: [LINEAR] }), { ...optionDeps, executable: "/opt/claude", connections: told({ [STATE]: { mcpServers: { bridge } } }).connections });
    options.spawnClaudeCodeProcess = (asked) => {
      spawned = asked;
      const child = new EventEmitter() as EventEmitter & SpawnedProcess;
      return Object.assign(child, { stdin: input, stdout: new PassThrough(), killed: false, exitCode: null, kill: () => child.emit("exit", 0, null) });
    };
    let written = "";
    const given = new Promise<void>((resolve) => {
      input.on("data", (chunk) => {
        written += String(chunk);
        if (written.includes(LINEAR.token) && written.includes("mcp-remote")) resolve();
      });
    });
    const query = claude({ prompt: (async function* () {})(), options });
    query.initializationResult().catch(() => {});
    await given;
    query.close();
    for (const said of [LINEAR.token, "mcp-remote"]) {
      expect(written).toContain(said);
      expect(JSON.stringify([spawned?.command, spawned?.args, spawned?.env])).not.toContain(said);
    }
  });
});

describe("the user's own server stays in the session, without Chauffeur's", () => {
  test("where it would not be the same to them, which the log says", () => {
    const limited = { type: "http", url: "https://mcp.linear.app/mcp/my-team" };
    for (const [why, files] of Object.entries<Files>({
      "two of theirs": { [STATE]: { mcpServers: { issues: AT_LINEAR, tracker: AT_LINEAR } } },
      "theirs, and a plugin's at another address": { ...PLUGIN, [USER]: ON, [STATE]: { mcpServers: { issues: { type: "sse", url: "https://mcp.linear.app/sse" } } } },
      "a plugin's, and their account's": { ...PLUGIN, [USER]: ON, [STATE]: ACCOUNT },
      "a part of the service": { [STATE]: { mcpServers: { issues: limited } } },
      "a program's options": { [STATE]: { mcpServers: { issues: { command: "npx", args: ["mcp-remote", "https://mcp.linear.app/sse", "--ignore-tool", "delete_*"] } } } },
      "a program of their own": { [STATE]: { mcpServers: { issues: { command: "bridge", args: ["-p", "team", "https://mcp.linear.app/mcp"] } } } },
      "one that a shell starts": { [STATE]: { mcpServers: { issues: { command: "sh", args: ["-c", 'exec npx mcp-remote "https://mcp.linear.app/mcp"'] } } } },
      "what they decided of its tools in its declaration": { [STATE]: { mcpServers: { issues: { ...AT_LINEAR, tools: [{ name: "delete_issue", permission_policy: "always_deny" }] } } } },
      "a header that says more than who they are": { ...PLUGIN, "/plugins/linear/.mcp.json": { linear: { ...AT_LINEAR, headers: { "X-Read-Only": "true" } } }, [USER]: ON },
      "another server of its name": { [STATE]: { mcpServers: { "my issues": AT_LINEAR, my_issues: ELSEWHERE } } },
      "a name they refused as Claude Code writes it": { [STATE]: { mcpServers: { "my issues": AT_LINEAR } }, [USER]: { deniedMcpServers: [{ serverName: "my_issues" }] } },
      "another server whose name starts with its own": { [STATE]: { mcpServers: { issues: AT_LINEAR, issues__archive: ELSEWHERE } } },
      "the name of a connector of their account": { [STATE]: { mcpServers: { claude_ai_Notion: AT_LINEAR }, claudeAiMcpEverConnected: ["claude.ai Notion"] } },
      "the name of a plugin's server": { ...PLUGIN, "/plugins/linear/.mcp.json": { notes: ELSEWHERE }, [USER]: ON, [STATE]: { mcpServers: { plugin_linear_notes: AT_LINEAR } } },
      "the name of Chauffeur's tools": { [STATE]: { mcpServers: { chauffeur: AT_LINEAR } } },
    })) {
      const { connections, lines } = told(files);
      expect([why, connections, lines]).toEqual([why, undefined, [expect.stringContaining("linear: the session keeps the user's own server")]]);
    }
    // Another connection is given all the same.
    expect(told({ [STATE]: { mcpServers: { issues: limited } } }, { connections: [LINEAR, SENTRY] }).names).toEqual(["chauffeur-sentry"]);
  });

  test("where a refusal by address may be of Chauffeur's, or of the service: Claude Code could leave them without either", () => {
    const given = (serverUrl: string, place = USER) => told({ [STATE]: OWN, [place]: refused({ serverUrl }) }, { connections: [LINEAR, SENTRY] });
    for (const serverUrl of ["http://127.0.0.1:*", "http://127.0.0.1:41000", "http://127.0.0.1/*", "HTTP://127.*:*/linear", "http://127.0.0.1:${PORT}/linear", "https://${HOST}/mcp", "https://*", "*://*/*", "*"]) {
      const without = ["linear", "sentry"].map((id) => expect.stringContaining(`${id}: the session goes without Chauffeur's server`));
      expect([serverUrl, given(serverUrl).connections, given(serverUrl).lines]).toEqual([serverUrl, undefined, without]);
    }
    for (const serverUrl of [AT_LINEAR.url, "https://mcp.linear.app", "https://*.Linear.app/*", "https://mcp.linear.app:443/sse"]) {
      for (const place of [USER, SHARED, LOCAL, MANAGED]) expect([serverUrl, given(serverUrl, place).names]).toEqual([serverUrl, ["chauffeur-sentry"]]);
    }
    // One of another scheme, host or port is not of either.
    for (const serverUrl of ["https://127.0.0.1:*/*", "http://127.0.0.1:3845/mcp", "http://localhost:*/*", "http://[::1]:*", "https://mcp.linear.appx/*", "https://linear.app/*", "https://mcp.linear.app:8443/*", "https://(/*", ""]) {
      expect([serverUrl, given(serverUrl).names]).toEqual([serverUrl, ["issues", "chauffeur-sentry"]]);
    }
  });

  test("where they, or their organization, list the only servers Claude Code may use: Chauffeur's is not on it", () => {
    const listed = { allowedMcpServers: [{ serverName: "issues" }] };
    for (const files of [{ [USER]: listed }, { [SHARED]: listed }, { [LOCAL]: listed }, { [MANAGED]: listed }, { [MANAGED.replace("settings", "mcp")]: OWN }]) {
      const { connections, lines } = told({ [STATE]: OWN, ...files });
      expect([connections, lines]).toEqual([undefined, [expect.stringContaining("the user lists the only MCP servers")]]);
    }
  });
});

test("what is always allowed of a connection is a rule of the session, by the name its server took; nothing else is written for the user", () => {
  const decided = { [USER]: rules({ allow: [CREATE], ask: ["mcp__issues__update_issue"], deny: ["mcp__*__delete_*"] }) };
  const permissions = (always_allow: string[], files: Files = { [STATE]: OWN }) =>
    (buildClaudeOptions(startParams({ connections: [LINEAR] }), { ...optionDeps, connections: told({ ...decided, ...files }, { always_allow }).connections }).settings as Settings).permissions;
  expect(permissions([])).toBeUndefined();
  expect(permissions([KEPT, "connection:sentry:get_issue", "Bash(ls:*)"])).toEqual({ allow: [CREATE] });
  expect(permissions([KEPT], {})).toEqual({ allow: ["mcp__chauffeur-linear__create_issue"] });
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
const allowed = (query: FakeQuery) => ((query.options.settings as Settings).permissions?.allow ?? []).filter((rule) => /linear|issues/.test(rule));

const AT_HOME = { ".claude.json": OWN };
/** Chauffeur's server, by the name it takes from theirs, and two others that could have it. */
const FROM_CHAUFFEUR = { name: "issues", source: "dynamic" };
const FROM_A_REPO = { name: "issues", source: "project" };
const FROM_THEM = { name: "issues", source: "user" };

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
    const { session, host, query } = await started({}, AT_HOME);
    expect(allowed(query)).toEqual([]);
    expect(await beforeTool(query, FROM_CHAUFFEUR)).toEqual([]);
    const answer = ask(query, FROM_CHAUFFEUR);
    await flush();
    expect(host.events.at(-1)).toMatchObject({ type: "permission_request", tool_name: CREATE });
    session.respond("req-1", { type: "deny", message: null });
    expect(await answer).toMatchObject({ behavior: "deny" });
    await session.stop();
  });

  test("is asked no more in a session that only reads, unless a repo's server of that name took it", async () => {
    for (const mode of ["plan", "default", "auto"] as const) {
      const { session, host, query } = await started({ connections: [LINEAR_READS], read_only: true, permission_mode: mode }, AT_HOME);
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
    const { session, host, query } = await started({}, AT_HOME);
    const answers = [ask(query, FROM_CHAUFFEUR), ask(query, FROM_CHAUFFEUR)];
    await flush();
    expect(host.events.at(-1)).toMatchObject({ tool_name: CREATE, always: [{ rule: KEPT, reach: "tool", of: "create_issue (issues)", kept_in: "everywhere" }] });
    session.respond("req-1", { type: "allow", always: true });
    expect(await answers[0]).toMatchObject({ behavior: "allow", updatedPermissions: [{ type: "addRules", rules: [{ toolName: CREATE }], destination: "session" }] });
    // The one already open goes with it, and the chat keeps both as the connection's.
    expect(await answers[1]).toMatchObject({ behavior: "allow" });
    const resolved = host.events.flatMap((event) => (event.type === "request_resolved" ? [[event.outcome, event.rules]] : []));
    expect(resolved).toEqual([["allowed", [KEPT]], ["allowed", [KEPT]]]);
    expect(await ask(query, FROM_CHAUFFEUR)).toMatchObject({ behavior: "allow" });
    await session.stop();

    const next = await started({ always_allow: [KEPT] }, AT_HOME);
    expect(allowed(next.query)).toEqual([CREATE]);
    expect(await ask(next.query, FROM_CHAUFFEUR)).toMatchObject({ behavior: "allow" });
    expect(next.host.types()).not.toContain("permission_request");
    await next.session.stop();
  });

  test("allowed always of Chauffeur's is asked again of their own, once the tool is disconnected", async () => {
    const { session, host, query } = await started({ connections: [], always_allow: [KEPT] }, AT_HOME);
    expect(allowed(query)).toEqual([]);
    void ask(query, FROM_THEM);
    await flush();
    expect(host.types()).toContain("permission_request");
    await session.stop();
  });

  test("is not asked when this chat always allows it of their own server", async () => {
    const { session, host, query } = await started({ always_allow: [CREATE] }, AT_HOME);
    expect(await ask(query, FROM_CHAUFFEUR)).toMatchObject({ behavior: "allow" });
    expect(host.types()).not.toContain("permission_request");
    await session.stop();
  });

  test("is asked when they ask for it of one of their two servers, whatever this chat always allows of the other", async () => {
    const both = { mcpServers: { issues: AT_LINEAR, tracker: AT_LINEAR } };
    const { session, host, query } = await started({ always_allow: ["mcp__tracker__create_issue"] }, { ".claude.json": both, ".claude/settings.json": rules({ ask: [CREATE] }) });
    void ask(query, FROM_THEM);
    await flush();
    expect(host.types()).toContain("permission_request");
    expect([allowed(query), Object.keys(query.options.mcpServers ?? {})]).toEqual([[], ["chauffeur"]]);
    await session.stop();
  });
});

test("the user's files are read once each, and only those their browser needs in a session given no connection", async () => {
  const real = { ...fs };
  const params = { browser: { chrome: "/chrome", dir: "/browser" }, cwd: "/w", additional_directories: ["/w/web"] };
  const files = { ".claude.json": OWN, ".claude/settings.json": ON, ".claude/plugins/installed_plugins.json": PLUGIN[PLUGINS] };
  const reads = async (connections: SessionStartParams["connections"]) => {
    const read: string[] = [];
    void mock.module("node:fs", () => ({ ...real, readFileSync: (path: string, ...rest: [never]) => (read.push(path), real.readFileSync(path, ...rest)) }));
    try {
      await (await started({ ...params, connections }, files)).session.stop();
    } finally {
      void mock.module("node:fs", () => real);
    }
    const home = homes.at(-1) as string;
    return read.filter((path) => path.startsWith("/w/") || path.startsWith(home) || path.startsWith("/plugins/")).map((path) => path.replace(home, HOME));
  };
  expect(await reads([])).toEqual([STATE, FOLDER, "/w/web/.mcp.json", USER]);
  const all = await reads([LINEAR]);
  expect(all.sort()).toEqual([...new Set(all)].sort());
  expect(all).toEqual(expect.arrayContaining([STATE, FOLDER, USER, SHARED, LOCAL, PLUGINS, "/plugins/linear/.mcp.json"]));
});

test("the user's files are only read", async () => {
  const files = { ".claude.json": OWN, ".claude/settings.json": rules({ allow: [CREATE] }) };
  const { session } = await started({}, files);
  await session.stop();
  const home = homes.at(-1) as string;
  for (const [path, content] of Object.entries(files)) expect(await Bun.file(join(home, path)).json()).toEqual(content);
  expect([...new Bun.Glob("**/*").scanSync({ cwd: home, dot: true })].sort()).toEqual(Object.keys(files).sort());
});

test("the chat's list of servers leaves the connected tools to Chauffeur's settings, but not a repo's server of that name", async () => {
  const servers = [
    { ...FROM_CHAUFFEUR, status: "failed" },
    { name: "notes", status: "failed", source: "user" },
  ] as FakeQuery["mcpServers"];
  for (const [given, named] of [
    [servers, ["notes"]],
    [[{ ...servers[0], source: "project" }], ["issues"]],
  ] as Array<[FakeQuery["mcpServers"], string[]]>) {
    const { session, host } = await started({}, AT_HOME, given);
    await flush();
    expect(host.events.flatMap((event) => (event.type === "mcp_status" ? event.servers.map(({ name }) => name) : []))).toEqual(named);
    await session.stop();
  }
});
