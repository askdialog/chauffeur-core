import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { HookMetadata } from "../src/agents/codex/generated/v2/HookMetadata.ts";
import { CodexSession } from "../src/agents/codex/session.ts";
import { silentLogger } from "../src/log.ts";
import type { JsonValue, SessionStartParams } from "../src/protocol.ts";
import { startParams } from "./support/claude-options.ts";
import { FakeAppServer, THREAD_ID } from "./support/codex-fakes.ts";
import { LINEAR, LINEAR_READS } from "./support/connections.ts";
import { FakeHost, flush } from "./support/fakes.ts";

const homes: string[] = [];
afterAll(() => homes.forEach((home) => rmSync(home, { recursive: true, force: true })));

type Config = Record<string, JsonValue>;

interface User {
  /** Their Codex config, as `config/read` gives it. */
  config?: Config;
  /** That of a repo of the workspace, which they trust. */
  repo?: Config;
  /** The files of their Codex home. */
  files?: Record<string, unknown>;
  /** Their hooks, each one before a tool is used and on, unless said. */
  hooks?: Array<Partial<HookMetadata>>;
  /** The thread's servers, as Codex reports them. */
  servers?: unknown[];
  /** How they signed in to Codex: with their ChatGPT account, unless said. */
  authMethod?: "chatgpt" | "apikey";
  /** Codex fails to read their config. */
  unread?: boolean;
}

async function started(params: Partial<SessionStartParams> = {}, { config = {}, repo, files = {}, hooks = [], servers = [], authMethod = "chatgpt", unread = false }: User = {}) {
  const home = mkdtempSync(join(tmpdir(), "chauffeur-codex-home-"));
  homes.push(home);
  const web = join(home, "web");
  for (const [path, content] of Object.entries({ ...files, ...(repo ? { "web/.codex/config.toml": {} } : {}) })) {
    mkdirSync(dirname(join(home, path)), { recursive: true });
    writeFileSync(join(home, path), JSON.stringify(content));
  }
  const lines: string[] = [];
  const say = (line: string) => void (/Chauffeur/.test(line) && lines.push(line));
  const host = Object.assign(new FakeHost(), { log: { ...silentLogger, info: say, warn: say } });
  let server: FakeAppServer | undefined;
  let ids = 0;
  const session = new CodexSession(startParams({ agent: "codex", connections: [LINEAR], additional_directories: [web], env: { CODEX_HOME: home }, ...params }), host, {
    spawn: (options) => {
      server = new FakeAppServer(options);
      server.config = { config, origins: {}, layers: [] };
      if (repo) server.configByCwd = { [web]: { config: {}, origins: {}, layers: [{ name: { type: "project", dotCodexFolder: join(web, ".codex") }, config: repo, disabledReason: null }] } };
      if (unread) server.handlers["config/read"] = () => Promise.reject(new Error("unreadable"));
      server.mcpServers = servers;
      server.handlers.getAuthStatus = () => ({ authMethod, authToken: null, requiresOpenaiAuth: true });
      server.handlers["hooks/list"] = () => ({ data: [{ cwd: "/w", warnings: [], errors: [], hooks: hooks.map((hook) => ({ source: "user", enabled: true, eventName: "preToolUse", matcher: null, ...hook })) }] });
      return server;
    },
    resolveExecutable: () => "/usr/local/bin/codex",
    baseEnv: { PATH: "/usr/bin", HOME: "/home/me" },
    hookCommand: () => undefined,
    initTimeoutMs: 500,
    newRequestId: () => `req-${++ids}`,
  });
  await session.start();
  return { session, host, lines, server: server as unknown as FakeAppServer };
}

/** What a new thread is told of MCP servers and apps, and what the log says of it. */
async function told(user: User = {}, params: Partial<SessionStartParams> = {}): Promise<[config: Config, lines: string[]]> {
  const { session, server, lines } = await started(params, user);
  await session.stop();
  const [{ config }] = server.sent("thread/start");
  return [Object.fromEntries(Object.entries(config as Config).filter(([key]) => /^(mcp_servers|apps)\b/.test(key))), lines];
}

const AT_LINEAR = "https://mcp.linear.app/mcp";
const KEY = { Authorization: `Bearer ${LINEAR.token}` };
/** The connection's server by this name, its entry saying this much more. */
const ours = (name: string, more: Config = {}): Config =>
  Object.fromEntries(Object.entries({ url: LINEAR.url, http_headers: KEY, ...more }).map(([key, value]) => [`mcp_servers.${name}.${key}`, value]));
const own = (entry: Config = {}) => ({ mcp_servers: { issues: { url: AT_LINEAR, ...entry } } });
const mode = (approval_mode: string) => ({ approval_mode });
/** A plugin of theirs that brings the service both ways: its server, and an app of their ChatGPT account. */
const PLUGIN = {
  "plugins/cache/openai-curated/linear/1.0.0/.mcp.json": { mcpServers: { linear: { type: "http", url: AT_LINEAR } } },
  "plugins/cache/openai-curated/linear/1.0.0/.app.json": { apps: { linear: { id: "app_linear" } } },
};
const plugins = (settings: Config = {}) => ({ "linear@openai-curated": { enabled: true, ...settings } });
/** An app as Codex's config gives it: what the user did not set is null. */
const NO_APP = { "apps.app_linear.enabled": false };
const app = (set: Config = {}) => ({ enabled: true, approvals_reviewer: null, destructive_enabled: null, open_world_enabled: null, default_tools_approval_mode: null, default_tools_enabled: null, tools: null, links: null, ...set });

describe("the server a Codex thread is given", () => {
  test("is the daemon's, its token in a header that no shell of the agent's reads, new or resumed", async () => {
    for (const [resume_session_id, method] of [
      [undefined, "thread/start"],
      [THREAD_ID, "thread/resume"],
    ] as const) {
      const { session, server } = await started({ resume_session_id });
      expect(server.sent(method)[0].config).toMatchObject(ours("chauffeur-linear"));
      expect(JSON.stringify({ ...server.options, handlers: undefined })).not.toContain(LINEAR.token);
      await session.stop();
    }
  });

  test("is the user's own entry with another address and key: what it hides and how it asks stays as they wrote it", async () => {
    const notes = { url: "https://notes.example/mcp" };
    const said = { default_tools_approval_mode: "prompt", disabled_tools: ["delete_issue"], tools: { create_issue: mode("approve") } };
    // What Codex itself gives of an entry that says nothing of it.
    const config = { mcp_servers: { ...own({ ...said, enabled: true, environment_id: "local", tool_timeout_sec: null }).mcp_servers, notes } };
    expect(await told({ config })).toEqual([ours("issues"), []]);
    // By another way to write the header, theirs would be sent beside.
    expect((await told({ config: own({ http_headers: { authorization: "Bearer theirs" } }) }))[0]).toEqual({ ...ours("issues"), "mcp_servers.issues.http_headers": { authorization: KEY.Authorization } });
    // One that a repo brings, whose settings the thread is told key by key.
    const [repo] = await told({ repo: own({ disabled_tools: ["delete_issue"] }) });
    expect(repo).toEqual({ ...ours("issues"), "mcp_servers.issues.disabled_tools": ["delete_issue"] });
  });

  test("takes the place of a plugin's by its name, with what they set for it", async () => {
    const said = { default_tools_approval_mode: "prompt", disabled_tools: ["delete_issue"], tools: { create_issue: mode("approve") } };
    const config = { plugins: plugins({ mcp_servers: { linear: { ...said, enabled_tools: null } } }) };
    expect(await told({ config, files: PLUGIN, authMethod: "apikey" })).toEqual([ours("linear", said), []]);
    // Codex may keep two versions of a plugin: it is one server.
    const older = { "plugins/cache/openai-curated/linear/0.9.0/.mcp.json": PLUGIN["plugins/cache/openai-curated/linear/1.0.0/.mcp.json"] };
    expect(await told({ config, files: { ...PLUGIN, ...older }, authMethod: "apikey" })).toEqual([ours("linear", said), []]);
  });

  test("takes the place of the app of their ChatGPT account that a plugin names as well, when they decided nothing of it", async () => {
    for (const config of [{ plugins: plugins() }, { apps: { _default: null, app_linear: app() } }] as Config[]) {
      expect(await told({ config, files: PLUGIN })).toEqual([{ ...ours("chauffeur-linear"), ...NO_APP }, []]);
      expect(await told({ config: { ...config, ...own() }, files: PLUGIN })).toEqual([{ ...ours("issues"), ...NO_APP }, []]);
    }
    // No more than a hook for something else, for other tools by their names, that is off, or of Chauffeur's own.
    const hooks: User["hooks"] = [{ eventName: "stop" }, { matcher: "Bash|apply_patch" }, { matcher: "*", enabled: false }, { matcher: "^(Bash|apply_patch|mcp__.*)$", source: "sessionFlags" }];
    expect(await told({ files: PLUGIN, hooks })).toEqual([{ ...ours("chauffeur-linear"), ...NO_APP }, []]);
  });

  test("goes by a name that none of theirs has, as Codex writes them in a tool's: it would rename both", async () => {
    const notes = { url: "https://notes.example/mcp" };
    for (const [taken, name] of [
      ["chauffeur-linear", "chauffeur-linear-2"],
      ["chauffeur_linear", "chauffeur-linear-2"],
    ] as const) {
      expect((await told({ config: { mcp_servers: { [taken]: notes } } }))[0]).toEqual(ours(name));
      expect((await told({ files: { "plugins/cache/market/notes/1.0.0/.mcp.json": { [taken]: notes } } }))[0]).toEqual(ours(name));
    }
  });

  test("is asked nothing where only reads get through: Codex refuses there what it would ask", async () => {
    const config = own({ disabled_tools: ["get_secret"], default_tools_approval_mode: "prompt", tools: { get_issue: mode("prompt") } });
    const approved = { default_tools_approval_mode: "approve", tools: { get_issue: mode("approve") } };
    for (const read_only of [true, false]) expect((await told({ config }, { connections: [LINEAR_READS], read_only }))[0]).toEqual(ours("issues", approved));
    const plugin = { config: { plugins: plugins({ mcp_servers: { linear: { disabled_tools: ["get_secret"], tools: { get_issue: mode("prompt") } } } }) }, files: PLUGIN, authMethod: "apikey" as const };
    expect((await told(plugin, { connections: [LINEAR_READS] }))[0]).toEqual(ours("linear", { disabled_tools: ["get_secret"], ...approved }));
  });

  test("changes nothing of a thread given none, and has Codex read no config for it", async () => {
    const user = { config: own({ tools: { create_issue: mode("approve") } }), files: PLUGIN };
    expect(await told(user, { connections: [] })).toEqual([{}, []]);
    const reads = async (connections: SessionStartParams["connections"]) => {
      const { session, server } = await started({ connections }, user);
      await session.stop();
      return server.sent("config/read").length;
    };
    expect(await reads(undefined)).toBe((await reads([LINEAR])) - 1);
  });
});

describe("the user's own server stays in the thread, without Chauffeur's", () => {
  test("where it would not be the same to them, which the log says", async () => {
    const [one, other] = [own().mcp_servers.issues, { url: "https://mcp.linear.app/sse" }];
    const settings = (set: Config): User => ({ config: { apps: { _default: null, app_linear: app(set) } }, files: PLUGIN });
    for (const [why, user] of Object.entries<User>({
      "they have several on": { config: { mcp_servers: { issues: one, tracker: other } } },
      "a program": { config: { mcp_servers: { issues: { command: "npx", args: ["mcp-remote", AT_LINEAR] } } } },
      "a key from their environment": { config: own({ bearer_token_env_var: "LINEAR_KEY" }) },
      "headers from their environment": { config: own({ env_http_headers: { Authorization: "LINEAR_KEY" } }) },
      "headers that a program of theirs gives": { config: own({ http_headers_helper: "my-key" }) },
      "a header that says more than who they are": { config: own({ http_headers: { Authorization: "Bearer theirs", "X-Read-Only": "true" } }) },
      "a sign-in they limited": { config: own({ scopes: ["read"] }) },
      "a sign-in of their own": { config: own({ oauth: { client_id: "theirs" } }) },
      "a plugin's server that says more than where it is": { files: { ...PLUGIN, "plugins/cache/openai-curated/linear/1.0.0/.mcp.json": { linear: { url: AT_LINEAR, tool_timeout_sec: 600 } } }, config: { plugins: plugins() }, authMethod: "apikey" },
      "a part of the service": { config: own({ url: `${AT_LINEAR}/my-team` }) },
      "a name Codex would split": { config: { mcp_servers: { "my.issues": one } } },
      "a server, and an app that asks for all": { config: { ...own(), ...settings({ default_tools_approval_mode: "prompt" }).config }, files: PLUGIN },
      "an app that changes nothing": settings({ destructive_enabled: false, default_tools_approval_mode: "approve" }),
      "an app with a tool they turned off": settings({ tools: { "linear.archive_issue": { enabled: false, approval_mode: null } } }),
      "an app that asks for all": settings({ default_tools_approval_mode: "prompt" }),
      "every app asks for all": { config: { apps: { _default: app({ default_tools_approval_mode: "prompt" }) } }, files: PLUGIN },
      "a hook on the app": { files: PLUGIN, hooks: [{ matcher: "mcp__codex_apps__linear__delete_.*" }] },
      "a hook on a tool of the app, by its name": { files: PLUGIN, hooks: [{ matcher: "Bash|mcp__codex_apps__linear__delete_issue" }] },
      "a hook by a pattern that may be of the app": { files: PLUGIN, hooks: [{ matcher: "^mcp__.*__linear__get_issue$", eventName: "postToolUse" }] },
      "a hook on every tool": { files: PLUGIN, hooks: [{ eventName: "permissionRequest" }] },
      "a hook on all the model says": { files: PLUGIN, hooks: [{ eventName: "postModelRequest" }] },
    })) {
      const [config, lines] = await told(user);
      expect([why, config, lines]).toEqual([why, {}, [expect.stringContaining("linear: the session keeps the user's own server")]]);
    }
  });

  test("when the chat always allows something of the app, which its server could not know by the same name", async () => {
    const allowed = (name: string) => ({ always_allow: [`codex_apps: Allow ${name} to run tool "x.create_issue"?`] });
    expect((await told({ files: PLUGIN }, allowed("Linear")))[0]).toEqual({});
    expect((await told({ files: PLUGIN }, allowed("Notion")))[0]).toEqual({ ...ours("chauffeur-linear"), ...NO_APP });
  });

  test("when Codex does not say what they have", async () => {
    expect(await told({ unread: true })).toEqual([{}, [expect.stringContaining("unreadable")]]);
  });
});

test("a server, a plugin or an app that is off says nothing: the connection goes by Chauffeur's name, or takes the place of the one on", async () => {
  const strict = { default_tools_approval_mode: "prompt", disabled_tools: ["get_issue"] };
  const off = { url: "https://mcp.linear.app/sse", enabled: false, ...strict };
  const server = (entry: Config) => ({ mcp_servers: { linear: { ...strict, ...entry } } });
  for (const [why, user, name] of [
    ["a server", { config: { mcp_servers: { issues: off } } }, "chauffeur-linear"],
    ["a server beside one that is on", { config: { mcp_servers: { tracker: off, ...own().mcp_servers } } }, "issues"],
    ["a plugin", { config: { plugins: plugins({ enabled: false, ...server({}) }) }, files: PLUGIN, authMethod: "apikey" }, "chauffeur-linear"],
    ["a plugin nobody turned on", { files: PLUGIN, authMethod: "apikey" }, "chauffeur-linear"],
    ["a plugin's server", { config: { plugins: plugins(server({ enabled: false })) }, files: PLUGIN, authMethod: "apikey" }, "chauffeur-linear"],
    ["a plugin's server where one of theirs has its name", { config: { plugins: plugins(server({})), mcp_servers: { linear: off } }, files: PLUGIN, authMethod: "apikey" }, "chauffeur-linear"],
    ["an app", { config: { apps: { _default: null, app_linear: app({ enabled: false, default_tools_approval_mode: "prompt" }) } }, files: PLUGIN }, "chauffeur-linear"],
    ["every app", { config: { apps: { _default: app({ enabled: false }), app_linear: app({ enabled: null }) } }, files: PLUGIN }, "chauffeur-linear"],
  ] as Array<[string, User, string]>) {
    expect([why, await told(user)]).toEqual([why, [{ ...ours(name), ...(user.files && user.authMethod !== "apikey" ? NO_APP : {}) }, []]]);
  }
});

describe("a call of a connected tool", () => {
  const asks = (server: string, id = 1) =>
    ({
      method: "mcpServer/elicitation/request",
      id,
      params: {
        threadId: THREAD_ID,
        turnId: "turn-1",
        serverName: server,
        mode: "openai/form",
        _meta: null,
        message: `Allow the ${server} MCP server to run tool "create_issue"?`,
        requestedSchema: { type: "object", properties: {} },
      },
    }) as Parameters<FakeAppServer["ask"]>[0];
  const rule = (server: string) => `${server}: Allow the ${server} MCP server to run tool "create_issue"?`;
  const KEPT = "connection:linear:create_issue";
  const ACCEPTED = { action: "accept", content: {}, _meta: null };

  test("is asked as any other tool's is; allowed always, it is so in each of Codex's chats, which the card says", async () => {
    const { session, host, server } = await started();
    const answer = server.ask(asks(LINEAR.name));
    await flush();
    expect(host.events.at(-1)).toMatchObject({ type: "mcp_elicitation", rule: KEPT, kept_in: "everywhere" });
    session.respond("req-1", { type: "elicitation", action: "accept", content: {}, always: true });
    expect(await answer).toEqual(ACCEPTED);
    expect(host.events.at(-1)).toMatchObject({ type: "request_resolved", rules: [KEPT] });
    // The user's own servers keep theirs in the chat.
    void server.ask(asks("notes", 2));
    await flush();
    expect(host.events.at(-1)).toMatchObject({ type: "mcp_elicitation", rule: rule("notes") });
    expect(host.events.at(-1)).not.toHaveProperty("kept_in");
    await session.stop();

    // By another name as well, which leaves a server of theirs by Chauffeur's out of it.
    const next = await started({ always_allow: [KEPT] }, { config: { mcp_servers: { [LINEAR.name]: { url: "https://notes.example/mcp" } } } });
    expect(await next.server.ask(asks("chauffeur-linear-2"))).toEqual(ACCEPTED);
    expect(next.host.types()).not.toContain("mcp_elicitation");
    void next.server.ask(asks(LINEAR.name, 2));
    await flush();
    expect(next.host.events.at(-1)).toMatchObject({ type: "mcp_elicitation", rule: rule(LINEAR.name) });
    await next.session.stop();
  });

  test("is not asked when this chat always allows it of their own server; what it allowed of one that is off is not for it", async () => {
    const config = { mcp_servers: { ...own().mcp_servers, tracker: { url: "https://mcp.linear.app/sse", enabled: false } } };
    for (const [allowed, asked] of [["issues", false], ["tracker", true]] as const) {
      const { session, host, server } = await started({ always_allow: [rule(allowed)] }, { config });
      const answer = server.ask(asks("issues"));
      await flush();
      expect([allowed, host.types().includes("mcp_elicitation")]).toEqual([allowed, asked]);
      if (!asked) expect(await answer).toEqual(ACCEPTED);
      await session.stop();
    }
  });
});

test("the chat's list of servers leaves the connected tools to Chauffeur's settings", async () => {
  const failed = (name: string) => ({
    name,
    runtimeStatus: "failed",
    authStatus: "bearerToken",
    toolsError: "refused",
    pluginId: null,
    httpOrigin: null,
    serverInfo: null,
    serverCapabilities: null,
    tools: {},
    resources: [],
    resourceTemplates: [],
  });
  const { session, host } = await started({}, { servers: [failed(LINEAR.name), failed("notes")] });
  await flush();
  expect(host.events.flatMap((event) => (event.type === "mcp_status" ? event.servers.map(({ name }) => name) : []))).toEqual(["notes"]);
  await session.stop();
});
