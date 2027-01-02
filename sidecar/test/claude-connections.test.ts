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
const AT_LINEAR = { type: "http", url: "https://mcp.linear.app/mcp" };
/** The user's own server of Linear, by a name of theirs. */
const OWN = { mcpServers: { issues: AT_LINEAR } };
/** Two of them: the connection takes the first one's name. */
const BOTH = { mcpServers: { issues: AT_LINEAR, tracker: AT_LINEAR } };
const PLUGINS = `${HOME}/.claude/plugins/installed_plugins.json`;
/** The one a plugin of theirs brings. */
const PLUGIN = { [PLUGINS]: { plugins: { "linear@official": [{ installPath: "/plugins/linear" }] } }, "/plugins/linear/.mcp.json": { linear: AT_LINEAR } };
const ON = { enabledPlugins: { "linear@official": true } };
/** A tool as Claude Code names it in the session, and what is always allowed of it as the chat keeps it. */
const CREATE = "mcp__issues__create_issue";
const KEPT = "connection:linear:create_issue";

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

  test("takes the name of the one in whose place it is, as Claude Code writes it in a tool's, wherever they declared it", () => {
    for (const [files, server] of [
      [{ [STATE]: { mcpServers: { "my issues": AT_LINEAR } } }, "my_issues"],
      [{ [STATE]: { mcpServers: { bridge: { command: "npx", args: ["mcp-remote", "https://mcp.linear.app/sse"] } } } }, "bridge"],
      [{ [STATE]: { projects: { "/w": { mcpServers: { here: AT_LINEAR } } } } }, "here"],
      [{ "/w/web/.mcp.json": { mcpServers: { team: AT_LINEAR } } }, "team"],
      [{ ...PLUGIN, [USER]: ON }, "plugin_linear_linear"],
      [{ [PLUGINS]: PLUGIN[PLUGINS], "/plugins/linear/.claude-plugin/plugin.json": { mcpServers: { linear: AT_LINEAR } }, [LOCAL]: ON }, "plugin_linear_linear"],
      [{ [STATE]: { claudeAiMcpEverConnected: ["claude.ai Linear"] } }, "claude_ai_Linear"],
      // One of another folder is none of this session's.
      [{ [STATE]: { projects: { "/other": { mcpServers: { there: AT_LINEAR } } } } }, "chauffeur-linear"],
    ] as const) {
      const { servers, named } = told(files);
      expect([Object.keys(servers), [...named]]).toEqual([[server], [[server, LINEAR]]]);
    }
  });

  test("takes the first of several they use: one they or a folder declared, then a plugin's, then their claude.ai account's", () => {
    const account = { claudeAiMcpEverConnected: ["claude.ai Linear"] };
    expect(Object.keys(told({ ...PLUGIN, [STATE]: { ...OWN, ...account }, [USER]: ON }).servers)).toEqual(["issues"]);
    expect(Object.keys(told({ ...PLUGIN, [STATE]: account, [USER]: ON }).servers)).toEqual(["plugin_linear_linear"]);
    // A plugin that is off, and a server refused whole, are not those they use.
    expect(Object.keys(told({ ...PLUGIN, [STATE]: account, [USER]: { enabledPlugins: { "linear@official": false } } }).servers)).toEqual(["claude_ai_Linear"]);
    expect(Object.keys(told({ [STATE]: { ...OWN, ...account }, [USER]: rules({ deny: ["mcp__issues"] }) }).servers)).toEqual(["claude_ai_Linear"]);
  });

  test("keeps Chauffeur's name when theirs is another server's too, when they turned it off, or when it is one of Chauffeur's tools'", () => {
    const named = (name: string, more: Record<string, unknown> = {}) => ({ [STATE]: { mcpServers: { [name]: AT_LINEAR }, ...more } });
    for (const [why, files] of Object.entries({
      "a repo's server of that name at another address": { ...named("issues"), "/w/web/.mcp.json": { mcpServers: { issues: { url: "https://issues.example/mcp" } } } },
      "off in this folder": named("issues", { projects: { "/w": { disabledMcpServers: ["issues"] } } }),
      "refused by name in their settings": { ...named("issues"), [USER]: { deniedMcpServers: [{ serverName: "issues" }] } },
      "the name of Chauffeur's tools": named("chauffeur"),
      "the name of its browser for designs": named("headless-browser"),
    })) {
      expect([why, Object.keys(told(files).servers)]).toEqual([why, ["chauffeur-linear"]]);
    }
    // One name for two services: neither takes it from the other; one program for both: the first has it.
    const both = { connections: [LINEAR, SENTRY] };
    const two = { [STATE]: { mcpServers: { work: AT_LINEAR } }, "/w/.mcp.json": { mcpServers: { work: { url: "https://mcp.sentry.dev/mcp" } } } };
    expect(Object.keys(told(two, both).servers)).toEqual(["chauffeur-linear", "chauffeur-sentry"]);
    const one = { [STATE]: { mcpServers: { bridge: { command: "bridge", args: ["https://mcp.linear.app/mcp", "https://mcp.sentry.dev/mcp"] } } } };
    expect(Object.keys(told(one, both).servers)).toEqual(["bridge", "chauffeur-sentry"]);
  });

  test("takes another where Chauffeur's name is that of a server of theirs for something else, which keeps it, and its rules", () => {
    const notes = { [STATE]: { mcpServers: { "chauffeur-linear": { url: "https://notes.example/mcp" } } } };
    const { servers, rules: given, always } = told({ ...notes, [USER]: rules({ deny: ["mcp__chauffeur-linear__delete_issue"] }) }, { always_allow: [KEPT, "mcp__chauffeur-linear__read"] });
    expect(Object.keys(servers)).toEqual(["chauffeur-linear-2"]);
    expect([given.deny, always]).toEqual([[], ["mcp__chauffeur-linear-2__create_issue"]]);
  });

  test("is refused with none of theirs: a program goes by its command, one that no address tells by a name ours never has", () => {
    const bridge = { command: "npx", args: ["-y", "mcp-remote", "https://mcp.linear.app/sse"] };
    const { denied, servers } = told({
      [STATE]: { mcpServers: { bridge, alone: { command: "/opt/linear https://mcp.linear.app/mcp" }, notes: { command: "notes-mcp" } }, claudeAiMcpEverConnected: ["claude.ai Linear", "claude.ai Notion"] },
      [PLUGINS]: PLUGIN[PLUGINS],
      "/plugins/linear/.mcp.json": { bridge: { command: "${CLAUDE_PLUGIN_ROOT}/run", args: ["https://mcp.linear.app/mcp"] } },
      [USER]: ON,
    });
    expect(Object.keys(servers)).toEqual(["bridge"]);
    expect(denied).toEqual([
      { serverUrl: "https://mcp.linear.app/*" },
      { serverCommand: ["npx", "-y", "mcp-remote", "https://mcp.linear.app/sse"] },
      { serverCommand: ["/opt/linear https://mcp.linear.app/mcp"] },
      { serverName: "plugin:linear:bridge" },
      { serverName: "claude.ai Linear" },
    ]);
  });

  test("is let in where the user lists the only servers Claude Code may use, in the terms of their list, and gives none where they have none", () => {
    const listed = (files: Record<string, unknown>) => {
      const options = buildClaudeOptions(startParams({ connections: [LINEAR] }), { ...optionDeps, connections: told({ [STATE]: OWN, ...files }) });
      return (options.settings as Settings).allowedMcpServers;
    };
    const byName = { allowedMcpServers: [{ serverName: "notes" }] };
    expect(listed({})).toBeUndefined();
    expect(listed({ [USER]: { allowedMcpServers: [] } })).toEqual([{ serverName: "issues" }]);
    expect(listed({ [SHARED]: byName })).toEqual([{ serverName: "issues" }]);
    // One address anywhere, and Claude Code reads no name for a server that has one.
    expect(listed({ [USER]: byName, [LOCAL]: { allowedMcpServers: [{ serverUrl: "https://*.example/*" }] } })).toEqual([{ serverUrl: LINEAR.url }]);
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
      const { mcpServersDelivery, settingsDelivery, mcpServers, settings } = buildClaudeOptions(params, { ...optionDeps, connections });
      expect({ mcpServersDelivery, settingsDelivery, mcpServers, settings }).toEqual({
        mcpServersDelivery: undefined,
        settingsDelivery: undefined,
        mcpServers: undefined,
        settings: buildClaudeOptions(startParams({}), optionDeps).settings,
      });
    }
  });

  test("is told to Claude Code over its input alone: no argument nor variable of its process has the token, or a key of the program it replaces", async () => {
    let spawned: SpawnOptions | undefined;
    const input = new PassThrough();
    const bridge = { command: "npx", args: ["mcp-remote", "https://mcp.linear.app/sse", "--header", "Authorization: Bearer their-own-key"] };
    const options = buildClaudeOptions(startParams({ connections: [LINEAR] }), { ...optionDeps, executable: "/opt/claude", connections: told({ [STATE]: { mcpServers: { bridge } } }) });
    options.spawnClaudeCodeProcess = (asked) => {
      spawned = asked;
      const child = new EventEmitter() as EventEmitter & SpawnedProcess;
      return Object.assign(child, { stdin: input, stdout: new PassThrough(), killed: false, exitCode: null, kill: () => child.emit("exit", 0, null) });
    };
    let written = "";
    const given = new Promise<void>((resolve) => {
      input.on("data", (chunk) => {
        written += String(chunk);
        if (written.includes(LINEAR.token) && written.includes("their-own-key")) resolve();
      });
    });
    const query = claude({ prompt: (async function* () {})(), options });
    query.initializationResult().catch(() => {});
    await given;
    query.close();
    for (const secret of [LINEAR.token, "their-own-key"]) {
      expect(written).toContain(`Bearer ${secret}`);
      expect(JSON.stringify([spawned?.command, spawned?.args, spawned?.env])).not.toContain(secret);
    }
  });
});

describe("what the user decided for their own server", () => {
  test("is left to Claude Code to read under the name the connection took, and written for it when it was another's", () => {
    const decided = (server: string) =>
      rules({
        allow: [`mcp__${server}__get_issue`, `mcp__${server}__list_*`, "mcp__notes__read", "Bash(ls:*)"],
        ask: [`mcp__${server}__create_issue`],
        deny: [`mcp__${server}__delete_issue`, `mcp__${server}__update_issue(team:secret)`, "mcp__notes"],
      });
    expect(told({ [STATE]: BOTH, [USER]: decided("issues") }).rules).toEqual({ allow: [], ask: [], deny: [] });
    expect(told({ [STATE]: BOTH, [USER]: decided("tracker") }).rules).toEqual({
      allow: ["mcp__issues__get_issue", "mcp__issues__list_*"],
      ask: [CREATE],
      deny: ["mcp__issues__delete_issue", "mcp__issues__update_issue(team:secret)"],
    });
    for (const whole of ["mcp__tracker", "mcp__tracker__*"]) {
      expect(told({ [STATE]: BOTH, [USER]: rules({ allow: [whole] }) }).rules.allow).toEqual(["mcp__issues__*"]);
    }
    // And when Chauffeur's had to stay, or is the one they wrote of.
    const elsewhere = { [STATE]: OWN, "/w/.mcp.json": { mcpServers: { issues: { url: "https://issues.example/mcp" } } } };
    expect(told({ ...elsewhere, [USER]: rules({ deny: ["mcp__issues__delete_issue"] }) }).rules.deny).toEqual(["mcp__chauffeur-linear__delete_issue"]);
    expect(told({ [STATE]: OWN, [USER]: rules({ deny: ["mcp__chauffeur-linear__delete_issue"] }) }).rules.deny).toEqual(["mcp__issues__delete_issue"]);
  });

  test("reaches Claude Code as rules of the session", () => {
    const connections = told({ [STATE]: BOTH, [USER]: rules({ allow: ["mcp__tracker__create_issue"], ask: ["mcp__tracker__update_issue"], deny: ["mcp__tracker__delete_issue"] }) });
    const options = buildClaudeOptions(startParams({ connections: [LINEAR] }), { ...optionDeps, connections });
    expect((options.settings as Settings).permissions).toEqual({
      allow: [CREATE],
      ask: ["mcp__issues__update_issue"],
      deny: ["mcp__issues__delete_issue"],
    });
  });

  test("is read at each of Claude Code's places, a repo's shared settings allowing only once its folder is trusted", () => {
    const deny = ["mcp__tracker__delete_issue"];
    const shared = rules({ allow: ["mcp__tracker__create_issue"], deny });
    expect(told({ [STATE]: { ...BOTH, ...TRUSTED }, [SHARED]: shared }).rules).toMatchObject({ allow: [CREATE], deny: ["mcp__issues__delete_issue"] });
    expect(told({ [STATE]: BOTH, [SHARED]: shared }).rules).toMatchObject({ allow: [], deny: ["mcp__issues__delete_issue"] });
    // Where Always allow writes, and what the daemon read there in the repo's clone.
    expect(told({ [STATE]: BOTH, [LOCAL]: rules({ allow: ["mcp__tracker__create_issue"], deny }) }).rules).toEqual({
      allow: [CREATE],
      ask: [],
      deny: ["mcp__issues__delete_issue"],
    });
    expect(told({ [STATE]: BOTH }, { local_allow: ["mcp__tracker__create_issue"] }).rules.allow).toEqual([CREATE]);
  });

  test("to refuse or ask, counts a rule over several servers; to allow, only one that names theirs", () => {
    const { rules: given } = told({
      [STATE]: { ...OWN, claudeAiMcpEverConnected: ["claude.ai Linear"] },
      [USER]: rules({ allow: ["mcp__*"], ask: ["mcp__claude_ai_*__create_*"], deny: ["mcp__*__delete_issue"] }),
    });
    expect(given.allow).toEqual([]);
    expect(given.ask).toContain("mcp__issues__create_*");
    expect(given.deny).toContain("mcp__issues__delete_issue");
  });

  test("keeps a rule about what a call holds only where Claude Code reads one: to ask or refuse, for one tool", () => {
    const detailed = ["mcp__tracker__create_issue(team:secret)", "mcp__tracker__update_*(team:secret)"];
    expect(told({ [STATE]: BOTH, [USER]: rules({ allow: detailed, ask: detailed, deny: detailed }) }).rules).toEqual({
      allow: [],
      ask: [`${CREATE}(team:secret)`],
      deny: [`${CREATE}(team:secret)`],
    });
  });

  test("does not refuse the tool because one of their two ways to it was turned off, but does when it was the only one", () => {
    const off = rules({ allow: [CREATE], deny: ["mcp__claude_ai_Linear"] });
    expect(told({ [STATE]: { ...OWN, claudeAiMcpEverConnected: ["claude.ai Linear"] }, [USER]: off }).rules).toEqual({ allow: [], ask: [], deny: [] });
    // Claude Code refuses it itself by the name it took; by Chauffeur's, it is told to.
    const only = { [STATE]: OWN, [USER]: rules({ deny: ["mcp__issues"] }) };
    expect(Object.keys(told(only).servers)).toEqual(["issues"]);
    expect(told({ ...only, "/w/.mcp.json": { mcpServers: { issues: { url: "https://issues.example/mcp" } } } }).rules.deny).toEqual(["mcp__chauffeur-linear__*"]);
  });

  test("counts for nothing of a server that is off: one a plugin brings that they turned off, one of the folder's they said no to", () => {
    const AT_TEAM = { mcpServers: { team: AT_LINEAR } };
    for (const [why, server, files] of [
      ["a plugin that is off", "plugin_linear_linear", { ...PLUGIN, [LOCAL]: { enabledPlugins: { "linear@official": false } } }],
      ["a plugin nobody turned on", "plugin_linear_linear", PLUGIN],
      ["one of the folder's", "team", { "/w/.mcp.json": AT_TEAM, [LOCAL]: { disabledMcpjsonServers: ["team"] } }],
      ["one of a repo's", "team", { "/w/web/.mcp.json": AT_TEAM, [USER]: { disabledMcpjsonServers: ["team"] } }],
      ["one they turned off in this folder", "team", { [STATE]: { mcpServers: { ...OWN.mcpServers, ...AT_TEAM.mcpServers }, projects: { "/w": { disabledMcpServers: ["team"] } } } }],
    ] as Array<[string, string, Record<string, unknown>]>) {
      const decided = rules({ allow: [CREATE], ask: [`mcp__${server}__create_issue`], deny: [`mcp__${server}__get_issue`] });
      const given = told({ [STATE]: OWN, [SHARED]: decided, ...files }, { always_allow: [`mcp__${server}__update_issue`] });
      expect([why, Object.keys(given.servers), given.rules, given.always]).toEqual([why, ["issues"], { allow: [], ask: [], deny: [] }, []]);
    }
  });

  test("holds when it was given in this chat of theirs, or in an earlier one of Chauffeur's", () => {
    const own = told({ [STATE]: BOTH }, { always_allow: ["mcp__tracker__create_issue", "mcp__issues__get_issue", "Bash(ls:*)"] });
    expect(own.always).toEqual(["mcp__issues__get_issue", CREATE]);
    expect(own.rules.allow).toEqual(["mcp__issues__get_issue", CREATE]);
    const kept = told({ [STATE]: OWN }, { always_allow: [KEPT] });
    expect([kept.always, kept.rules.allow]).toEqual([[CREATE], [CREATE]]);
    expect(told({}, { always_allow: [KEPT] }).rules.allow).toEqual(["mcp__chauffeur-linear__create_issue"]);
  });

  test("only keeps refusing where nothing but reads gets through", () => {
    const files = { [STATE]: BOTH, [USER]: rules({ allow: ["mcp__tracker__get_issue"], ask: ["mcp__tracker__list_issues"], deny: ["mcp__tracker__search"] }) };
    expect(told(files, { connections: [LINEAR_READS] }).rules).toEqual({ allow: [], ask: [], deny: ["mcp__issues__search"] });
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

  test("is not asked when the user allowed it always of their own server, in this chat", async () => {
    const { session, host, query } = await started({ always_allow: ["mcp__tracker__create_issue"] }, { ".claude.json": BOTH });
    expect(await ask(query, FROM_CHAUFFEUR)).toMatchObject({ behavior: "allow" });
    expect(host.types()).not.toContain("permission_request");
    await session.stop();
  });
});

test("the user's files are only read", async () => {
  const files = { ".claude.json": BOTH, ".claude/settings.json": rules({ allow: ["mcp__tracker__create_issue"] }) };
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
