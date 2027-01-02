import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { CodexSession } from "../src/agents/codex/session.ts";
import type { JsonValue, SessionStartParams } from "../src/protocol.ts";
import { startParams } from "./support/claude-options.ts";
import { FakeAppServer, THREAD_ID } from "./support/codex-fakes.ts";
import { LINEAR, LINEAR_READS } from "./support/connections.ts";
import { FakeHost, flush } from "./support/fakes.ts";

const homes: string[] = [];
afterAll(() => homes.forEach((home) => rmSync(home, { recursive: true, force: true })));

interface User {
  /** Their Codex config, as `config/read` gives it. */
  config?: Record<string, JsonValue>;
  /** The files of their Codex home. */
  files?: Record<string, unknown>;
  /** The thread's servers, as Codex reports them. */
  servers?: unknown[];
  /** How they signed in to Codex: with their ChatGPT account, unless said. */
  authMethod?: "chatgpt" | "apikey";
}

async function started(params: Partial<SessionStartParams> = {}, { config = {}, files = {}, servers = [], authMethod = "chatgpt" }: User = {}) {
  const home = mkdtempSync(join(tmpdir(), "chauffeur-codex-home-"));
  homes.push(home);
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(home, path)), { recursive: true });
    writeFileSync(join(home, path), JSON.stringify(content));
  }
  const host = new FakeHost();
  let server: FakeAppServer | undefined;
  let ids = 0;
  const session = new CodexSession(startParams({ agent: "codex", connections: [LINEAR], env: { CODEX_HOME: home }, ...params }), host, {
    spawn: (options) => {
      server = new FakeAppServer(options);
      server.config = { config, origins: {}, layers: [] };
      server.mcpServers = servers;
      server.authMethod = authMethod;
      return server;
    },
    resolveExecutable: () => "/usr/local/bin/codex",
    baseEnv: { PATH: "/usr/bin", HOME: "/home/me" },
    hookCommand: () => undefined,
    initTimeoutMs: 500,
    newRequestId: () => `req-${++ids}`,
  });
  await session.start();
  return { session, host, server: server as unknown as FakeAppServer };
}

/** What a new thread is told of the connected tool and of the user's servers. */
async function threadConfig(params: Partial<SessionStartParams> = {}, user: User = {}): Promise<Record<string, JsonValue>> {
  const { session, server } = await started(params, user);
  await session.stop();
  const [{ config }] = server.sent("thread/start");
  return Object.fromEntries(Object.entries(config as Record<string, JsonValue>).filter(([key]) => /^(mcp_servers|apps)\b/.test(key)));
}

const OURS = "mcp_servers.chauffeur-linear";
const SERVER = { url: LINEAR.url, http_headers: { Authorization: `Bearer ${LINEAR.token}` } };
const own = (entry: Record<string, JsonValue> = {}) => ({ mcp_servers: { issues: { url: "https://mcp.linear.app/mcp", ...entry } } });
/** A plugin of theirs that brings the service both ways: its server, and an app of their ChatGPT account. */
const PLUGIN = {
  "plugins/cache/openai-curated/linear/1.0.0/.mcp.json": { mcpServers: { linear: { type: "http", url: "https://mcp.linear.app/mcp" } } },
  "plugins/cache/openai-curated/linear/1.0.0/.app.json": { apps: { linear: { id: "app_linear" } } },
};

describe("the server a Codex thread is given", () => {
  test("is the daemon's, its token in a header that no shell of the agent's reads, new or resumed", async () => {
    for (const [resume_session_id, method] of [
      [undefined, "thread/start"],
      [THREAD_ID, "thread/resume"],
    ] as const) {
      const { session, server } = await started({ resume_session_id });
      expect(server.sent(method)[0].config[OURS]).toEqual(SERVER);
      expect(JSON.stringify({ ...server.options, handlers: undefined })).not.toContain(LINEAR.token);
      await session.stop();
    }
  });

  test("takes the place of the user's own, whatever its name and its path, and leaves their others", async () => {
    const servers = {
      issues: { url: "https://mcp.linear.app/mcp" },
      events: { url: "https://mcp.linear.app/sse" },
      bridge: { command: "npx", args: ["mcp-remote", "https://mcp.linear.app/mcp"] },
      notes: { url: "https://notes.example/mcp" },
    };
    expect(await threadConfig({}, { config: { mcp_servers: servers } })).toEqual({
      [OURS]: SERVER,
      "mcp_servers.issues.enabled": false,
      "mcp_servers.events.enabled": false,
      "mcp_servers.bridge.enabled": false,
    });
  });

  test("takes the place of a plugin's, and of the app of their ChatGPT account that the plugin names", async () => {
    const notes = { "plugins/cache/openai-curated/notes/1.0.0/.mcp.json": { mcpServers: { notes: { url: "https://notes.example/mcp" } } } };
    expect(await threadConfig({}, { files: { ...PLUGIN, ...notes } })).toEqual({
      [OURS]: SERVER,
      "mcp_servers.linear": { url: "https://mcp.linear.app/mcp", enabled: false },
      "apps.app_linear.enabled": false,
    });
  });

  test("takes another name where Chauffeur's is that of a server of theirs, or of a plugin's: one entry would mix with the other", async () => {
    const notes = { url: "https://notes.example/mcp" };
    const config = { mcp_servers: { "chauffeur-linear": notes, "chauffeur-linear-2": notes } };
    expect(await threadConfig({}, { config })).toEqual({ "mcp_servers.chauffeur-linear-3": SERVER });
    const files = { "plugins/cache/market/notes/1.0.0/.mcp.json": { "chauffeur-linear": notes } };
    expect(await threadConfig({}, { files })).toEqual({ "mcp_servers.chauffeur-linear-2": SERVER });
  });

  test("changes nothing of a thread given none", async () => {
    const user = { config: own({ tools: { create_issue: { approval_mode: "approve" } } }) };
    expect(await threadConfig({ connections: [] }, user)).toEqual({});
    const { session, server } = await started({ connections: undefined }, user);
    expect(server.sent("config/read").length).toBe((await asBefore(user)).length);
    await session.stop();
  });

  /** The config reads of a thread that is told nothing of connections. */
  async function asBefore(user: User) {
    const { session, server } = await started({ connections: [] }, user);
    await session.stop();
    return server.sent("config/read");
  }
});

/** What the connected server's entry says besides where it is. */
async function decided(user: User): Promise<Record<string, unknown>> {
  const { url, http_headers, ...said } = (await threadConfig({}, user))[OURS] as Record<string, unknown>;
  return said;
}

const mode = (approval_mode: string) => ({ approval_mode });

describe("what the user decided for their own server", () => {
  test("holds for the one in its place: what it hides, how it asks, and what they allowed always", async () => {
    const said = { default_tools_approval_mode: "prompt", disabled_tools: ["delete_issue"], tools: { create_issue: mode("approve"), get_issue: mode("auto") } };
    expect(await decided({ config: own({ ...said, startup_timeout_sec: 20, bearer_token_env_var: "LINEAR_KEY" }) })).toEqual(said);
    // One that shows only some tools says how each of these is asked.
    expect(await decided({ config: own({ ...said, enabled_tools: ["create_issue", "update_issue"] }) })).toEqual({
      disabled_tools: ["delete_issue"],
      enabled_tools: ["create_issue", "update_issue"],
      tools: { create_issue: mode("approve"), update_issue: mode("prompt") },
    });
  });

  test("of several they use: a tool is hidden when one hides it, else shown when one shows it, and asked as by the stricter that has it", async () => {
    const at = (entry: Record<string, JsonValue>) => ({ url: "https://mcp.linear.app/mcp", ...entry });
    const both = (a: Record<string, JsonValue>, b: Record<string, JsonValue>) => decided({ config: { mcp_servers: { a: at(a), b: at(b) } } });
    // Allowed by one, a tool is asked still when the other's own way is to ask.
    expect(await both({ default_tools_approval_mode: "approve", tools: { create_issue: mode("approve") } }, { default_tools_approval_mode: "prompt", tools: { get_issue: mode("auto") } })).toEqual({
      default_tools_approval_mode: "prompt",
      tools: { create_issue: mode("prompt"), get_issue: mode("auto") },
    });
    expect(await both({ tools: { create_issue: mode("approve") } }, { default_tools_approval_mode: "prompt" })).toEqual({
      default_tools_approval_mode: "prompt",
      tools: { create_issue: mode("prompt") },
    });
    // What one shows is there, but what the other hides.
    expect(await both({ enabled_tools: ["get_issue", "create_issue"] }, { enabled_tools: ["update_issue"], disabled_tools: ["create_issue"] })).toEqual({
      enabled_tools: ["get_issue", "create_issue", "update_issue"],
      disabled_tools: ["create_issue"],
    });
    // One that shows a single tool, and asks for it, asks for none of those only the other has.
    expect(await both({ enabled_tools: ["get_issue"], default_tools_approval_mode: "prompt" }, { default_tools_approval_mode: "approve" })).toEqual({
      default_tools_approval_mode: "approve",
      tools: { get_issue: mode("prompt") },
    });
  });

  test("counts for nothing of a server that is off: one they turned off, or one of a plugin that is not on", async () => {
    const strict = { default_tools_approval_mode: "prompt", disabled_tools: ["get_issue"], tools: { create_issue: mode("prompt") } };
    const approved = own({ default_tools_approval_mode: "approve" }).mcp_servers;
    const plugins = (settings: Record<string, JsonValue>) => ({ "linear@openai-curated": { mcp_servers: { linear: strict }, ...settings } });
    for (const [why, user] of [
      ["a server that is off", { config: { mcp_servers: { ...approved, other: { url: "https://mcp.linear.app/sse", enabled: false, ...strict } } } }],
      ["a plugin that is off", { config: { mcp_servers: approved, plugins: plugins({ enabled: false }) }, files: PLUGIN, authMethod: "apikey" }],
      ["a plugin's server that is off", { config: { mcp_servers: approved, plugins: plugins({ mcp_servers: { linear: { enabled: false, ...strict } } }) }, files: PLUGIN, authMethod: "apikey" }],
      ["a plugin's server where its app is used", { config: { mcp_servers: approved, plugins: plugins({}) }, files: PLUGIN }],
    ] as Array<[string, User]>) {
      expect([why, await decided(user)]).toEqual([why, { default_tools_approval_mode: "approve" }]);
    }
    expect(await decided({ config: own({ enabled: false, ...strict }) })).toEqual({});
    // On, it counts as any of theirs.
    expect(await decided({ config: { plugins: plugins({}) }, files: PLUGIN, authMethod: "apikey" })).toEqual(strict);
  });

  test("is carried over from the app of their ChatGPT account, which names its tools after itself", async () => {
    // As Codex gives them: what the user did not set is null.
    const every = (set: Record<string, JsonValue>) => ({ enabled: true, approvals_reviewer: null, destructive_enabled: true, open_world_enabled: true, default_tools_approval_mode: null, ...set });
    const app = (set: Record<string, JsonValue>) => ({ ...every({}), destructive_enabled: null, open_world_enabled: null, default_tools_enabled: null, tools: null, links: null, ...set });
    const tool = (set: Record<string, JsonValue>) => ({ enabled: null, approval_mode: null, ...set });
    const said = (apps: Record<string, JsonValue>) => decided({ config: { apps }, files: PLUGIN });

    const tools = { "linear.archive_issue": tool({ enabled: false }), "linear.create_issue": tool(mode("approve")), "linear.get_issue": tool({ enabled: true }) };
    expect(await said({ _default: null, app_linear: app({ default_tools_approval_mode: "prompt", tools }) })).toEqual({
      default_tools_approval_mode: "prompt",
      disabled_tools: ["archive_issue"],
      tools: { archive_issue: mode("prompt"), create_issue: mode("approve"), get_issue: mode("prompt") },
    });
    expect(await said({ _default: null, app_linear: app({ default_tools_enabled: false, tools }) })).toEqual({ disabled_tools: ["archive_issue"], enabled_tools: ["get_issue"] });
    // What they set for every app is this one's too, unless it says otherwise; one that is off says nothing.
    const asks = every({ default_tools_approval_mode: "prompt" });
    expect(await said({ _default: asks, app_linear: app({}) })).toEqual({ default_tools_approval_mode: "prompt" });
    expect(await said({ _default: asks, app_linear: app({ default_tools_approval_mode: "approve" }) })).toEqual({ default_tools_approval_mode: "approve" });
    expect(await said({ _default: { ...asks, enabled: false } })).toEqual({});
    // An account of theirs in the app has a mode of its own, before the app's.
    const links = { link_1: { approvals_reviewer: null, default_tools_approval_mode: "approve" } };
    expect(await said({ _default: null, app_linear: app({ default_tools_approval_mode: "prompt", links }) })).toEqual({ default_tools_approval_mode: "approve" });
    // Hidden by kind, which an entry cannot say: asked at least.
    expect(await said({ _default: null, app_linear: app({ destructive_enabled: false, default_tools_approval_mode: "approve" }) })).toEqual({ default_tools_approval_mode: "auto" });
  });

  test("only keeps hiding where nothing but reads gets through: nothing is asked there", async () => {
    const config = own({ disabled_tools: ["get_secret"], default_tools_approval_mode: "prompt", tools: { get_issue: { approval_mode: "prompt" } } });
    for (const read_only of [true, false]) {
      expect((await threadConfig({ connections: [LINEAR_READS], read_only }, { config }))[OURS]).toEqual({
        ...SERVER,
        disabled_tools: ["get_secret"],
        default_tools_approval_mode: "approve",
      });
    }
  });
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

  test("is not asked when the user allowed it always of their own server, or of their app, in this chat", async () => {
    for (const [allowed, user] of [
      [rule("issues"), { config: own() }],
      ['codex_apps: Allow Linear to run tool "linear.create_issue"?', { files: PLUGIN }],
    ] as Array<[string, User]>) {
      const { session, host, server } = await started({ always_allow: [allowed] }, user);
      expect(await server.ask(asks(LINEAR.name))).toEqual(ACCEPTED);
      expect(host.types()).not.toContain("mcp_elicitation");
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
