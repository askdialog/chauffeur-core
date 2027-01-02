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
}

async function started(params: Partial<SessionStartParams> = {}, { config = {}, files = {}, servers = [] }: User = {}) {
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
    const plugin = "plugins/cache/openai-curated/linear/1.0.0";
    const files = {
      [`${plugin}/.mcp.json`]: { mcpServers: { linear: { type: "http", url: "https://mcp.linear.app/mcp" } } },
      [`${plugin}/.app.json`]: { apps: { linear: { id: "app_linear" } } },
      "plugins/cache/openai-curated/notes/1.0.0/.mcp.json": { mcpServers: { notes: { url: "https://notes.example/mcp" } } },
    };
    const decided = { "linear@openai-curated": { mcp_servers: { linear: { disabled_tools: ["delete_issue"] } } } };
    expect(await threadConfig({}, { config: { plugins: decided }, files })).toEqual({
      [OURS]: { ...SERVER, disabled_tools: ["delete_issue"] },
      "mcp_servers.linear": { url: "https://mcp.linear.app/mcp", enabled: false },
      "apps.app_linear.enabled": false,
    });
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

describe("what the user decided for their own server", () => {
  test("holds for the one in its place: what it hides, how it asks, and what they allowed always", async () => {
    const decided = {
      default_tools_approval_mode: "prompt",
      disabled_tools: ["delete_issue"],
      enabled_tools: ["create_issue", "get_issue", "delete_issue"],
      tools: { create_issue: { approval_mode: "approve" }, get_issue: { approval_mode: "auto" } },
    };
    expect((await threadConfig({}, { config: own({ ...decided, startup_timeout_sec: 20, bearer_token_env_var: "LINEAR_KEY" }) }))[OURS]).toEqual({ ...SERVER, ...decided });
  });

  test("is the stricter of two, one turned off counting only when it is the only one", async () => {
    const mcp_servers = {
      a: { url: "https://mcp.linear.app/mcp", default_tools_approval_mode: "approve", tools: { create_issue: { approval_mode: "approve" } } },
      b: { url: "https://mcp.linear.app/sse", default_tools_approval_mode: "prompt", tools: { create_issue: { approval_mode: "auto" } } },
      c: { url: "https://mcp.linear.app/mcp", enabled: false, disabled_tools: ["get_issue"] },
    };
    expect((await threadConfig({}, { config: { mcp_servers } }))[OURS]).toEqual({
      ...SERVER,
      default_tools_approval_mode: "prompt",
      tools: { create_issue: { approval_mode: "auto" } },
    });
    expect((await threadConfig({}, { config: { mcp_servers: { c: mcp_servers.c } } }))[OURS]).toEqual({ ...SERVER, disabled_tools: ["get_issue"] });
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
  const ACCEPTED = { action: "accept", content: {}, _meta: null };

  test("is asked as any other tool's is; allowed always, it is so in each of Codex's chats, which the card says", async () => {
    const { session, host, server } = await started();
    const answer = server.ask(asks(LINEAR.name));
    await flush();
    expect(host.events.at(-1)).toMatchObject({ type: "mcp_elicitation", rule: rule(LINEAR.name), kept_in: "everywhere" });
    session.respond("req-1", { type: "elicitation", action: "accept", content: {}, always: true });
    expect(await answer).toEqual(ACCEPTED);
    expect(host.events.at(-1)).toMatchObject({ type: "request_resolved", rules: [rule(LINEAR.name)] });
    // The user's own servers keep theirs in the chat.
    void server.ask(asks("notes", 2));
    await flush();
    expect(host.events.at(-1)).toMatchObject({ type: "mcp_elicitation", rule: rule("notes") });
    expect(host.events.at(-1)).not.toHaveProperty("kept_in");
    await session.stop();

    const next = await started({ always_allow: [rule(LINEAR.name)] });
    expect(await next.server.ask(asks(LINEAR.name))).toEqual(ACCEPTED);
    expect(next.host.types()).not.toContain("mcp_elicitation");
    await next.session.stop();
  });

  test("is not asked when the user allowed it always of their own server, in this chat", async () => {
    const { session, host, server } = await started({ always_allow: [rule("issues")] }, { config: own() });
    expect(await server.ask(asks(LINEAR.name))).toEqual(ACCEPTED);
    expect(host.types()).not.toContain("mcp_elicitation");
    await session.stop();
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
