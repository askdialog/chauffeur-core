import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSdkMcpServer, type Settings } from "@anthropic-ai/claude-agent-sdk";
import { buildClaudeOptions, JEV_PLUGIN } from "../src/agents/claude/options.ts";
import { codexChauffeurTools, codexToolCall, hasBrowserTools } from "../src/agents/codex/repo-tools.ts";
import { claudePlaywright, isPlaywrightServer, playwrightServers, vibePlaywrightEnv } from "../src/browser/user-playwright.ts";
import { vibeChauffeurTools } from "../src/agents/vibe/tools.ts";
import { BROWSER_TOOL_NAMES, browserToolSchema } from "../src/browser/tools.ts";
import type { SessionStartParams } from "../src/protocol.ts";
import { PendingRequests } from "../src/agents/pending.ts";
import { optionDeps, startParams } from "./support/claude-options.ts";
import { FakeAppServer } from "./support/codex-fakes.ts";
import { FakeHost } from "./support/fakes.ts";
import { CodexSession } from "../src/agents/codex/session.ts";
import { parseStartParams } from "../src/dispatch.ts";
import { decide } from "../src/agents/acp/permissions.ts";

const BROWSER = { chrome: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", dir: "/home/me/.chauffeur/browser/w/c" };
const PLAYWRIGHT = { type: "stdio", command: "npx", args: ["-y", "@playwright/mcp@latest"] };

test("a session's start keeps the browser the daemon gives it, and none when it gives none", () => {
  const start = { chat_id: "c", workspace_id: "w", agent: "claude", cwd: "/w", permission_mode: "auto" };
  expect(parseStartParams({ ...start, browser: BROWSER }).browser).toEqual(BROWSER);
  expect(parseStartParams(start).browser).toBeUndefined();
});

describe("the user's own Playwright servers", () => {
  test("are found by their name or by the package they run, and no other server is", () => {
    expect(isPlaywrightServer("playwright")).toBe(true);
    expect(isPlaywrightServer("Playwright-QA")).toBe(true);
    expect(isPlaywrightServer("browser", PLAYWRIGHT)).toBe(true);
    expect(isPlaywrightServer("pw", { command: "mcp-server-playwright" })).toBe(true);
    expect(isPlaywrightServer("linear", { type: "http", url: "https://mcp.linear.app/mcp" })).toBe(false);
    expect(playwrightServers({ playwright: PLAYWRIGHT, browser: PLAYWRIGHT, slack: { command: "slack-mcp" } })).toEqual(["playwright", "browser"]);
    expect(playwrightServers(undefined)).toEqual([]);
  });

  test("Claude's come from the user's and the folder's servers, the repos' .mcp.json and the enabled plugins, only read", () => {
    const files: Record<string, unknown> = {
      "/home/me/.claude.json": {
        mcpServers: { playwright: PLAYWRIGHT, linear: { type: "http", url: "https://mcp.linear.app/mcp" } },
        projects: { "/w": { mcpServers: { "qa-browser": PLAYWRIGHT } }, "/other": { mcpServers: { "other-playwright": PLAYWRIGHT } } },
      },
      "/w/repo/.mcp.json": { mcpServers: { "repo-playwright": { command: "npx", args: ["@playwright/mcp"] } } },
      "/home/me/.claude/settings.json": { enabledPlugins: { "playwright@claude-plugins-official": true, "playwright@off": false, "github@x": true } },
    };
    const read: string[] = [];
    const found = claudePlaywright({
      env: { HOME: "/home/me" },
      cwd: "/w",
      directories: ["/w/repo"],
      readJson: (path) => {
        read.push(path);
        return files[path];
      },
    });
    expect(found.servers.sort()).toEqual(["playwright", "qa-browser", "repo-playwright"]);
    expect(found.plugins).toEqual(["playwright@claude-plugins-official"]);
    expect(read).toEqual(["/home/me/.claude.json", "/w/.mcp.json", "/w/repo/.mcp.json", "/home/me/.claude/settings.json"]);
  });

  test("a Claude design chat's headless browser is the shared host's, and the user's Playwright stays", () => {
    const designBrowser = createSdkMcpServer({ name: "headless-browser", tools: [] });
    const options = buildClaudeOptions(startParams({ browser: BROWSER, design_dir: "/w/.chauffeur/designs/c" }), {
      ...optionDeps,
      designBrowser,
      userPlaywright: { servers: ["playwright"], plugins: [] },
    });
    expect(options.mcpServers?.["headless-browser"]).toBe(designBrowser);
    expect((options.settings as Settings | undefined)?.deniedMcpServers).toBeUndefined();
    const own = buildClaudeOptions(startParams({ design_dir: "/w/.chauffeur/designs/c" }), optionDeps);
    expect(own.mcpServers?.["headless-browser"]).toMatchObject({ type: "stdio", command: "npx" });
  });

  test("a Claude chat given the browser leaves them out of its session and allows the browser tools", () => {
    const deps = { ...optionDeps, repoTools: createSdkMcpServer({ name: "chauffeur", tools: [] }) };
    const userPlaywright = { servers: ["playwright"], plugins: ["playwright@claude-plugins-official"] };
    const on = buildClaudeOptions(startParams({ browser: BROWSER }), { ...deps, userPlaywright }).settings as Settings;
    expect(on.deniedMcpServers).toEqual([{ serverName: "playwright" }]);
    expect(on.enabledPlugins).toEqual({ [JEV_PLUGIN]: false, "playwright@claude-plugins-official": false });
    expect(on.permissions?.allow).toContain("mcp__chauffeur__browser_navigate");
    expect(on.permissions?.allow).toContain("mcp__chauffeur__browser_take_screenshot");
    // What gives a page local files goes through the session's permission rules: no allow rule of the chat's.
    expect(on.permissions?.allow).not.toContain("mcp__chauffeur__browser_file_upload");
    expect(on.permissions?.allow).not.toContain("mcp__chauffeur__browser_drop");

    const off = (buildClaudeOptions(startParams({}), { ...deps, userPlaywright }).settings ?? {}) as Settings;
    expect(off.deniedMcpServers).toBeUndefined();
    expect(off.enabledPlugins).toEqual({ [JEV_PLUGIN]: false });
    expect(off.permissions?.allow ?? []).not.toContain("mcp__chauffeur__browser_navigate");
  });
});

describe("Codex's browser tools", () => {
  test("come with the thread only when the chat is given the browser, and a thread's rollout tells", () => {
    const names = (specs: ReturnType<typeof codexChauffeurTools>) =>
      specs.flatMap((spec) => ("tools" in spec ? spec.tools.map((tool) => tool.name) : []));
    const on = codexChauffeurTools({ browser: true });
    expect(names(on)).toEqual(expect.arrayContaining(BROWSER_TOOL_NAMES));
    expect(names(codexChauffeurTools({}))).not.toContain("browser_navigate");
    expect(hasBrowserTools(on)).toBe(true);
    expect(hasBrowserTools(codexChauffeurTools({}))).toBe(false);
    expect(browserToolSchema("browser_click")).toMatchObject({ type: "object", required: ["target"] });
  });

  test("give images to the model as data URLs, and say so when the browser was turned off since the thread started", async () => {
    const host = Object.assign(new FakeHost(), {
      browser: async () => ({ content: [{ type: "text" as const, text: "shot" }, { type: "image" as const, mimeType: "image/png", data: "AAAA" }] }),
    });
    const call = { threadId: "t", turnId: "u", callId: "c", namespace: "chauffeur", tool: "browser_take_screenshot", arguments: {} };
    const answer = await codexToolCall(call, host, new PendingRequests(() => {}));
    expect(answer).toEqual({
      contentItems: [{ type: "inputText", text: "shot" }, { type: "inputImage", imageUrl: "data:image/png;base64,AAAA" }],
      success: true,
    });
    const off = await codexToolCall(call, new FakeHost(), new PendingRequests(() => {}));
    expect(off.success).toBe(false);
    expect(JSON.stringify(off.contentItems)).toContain("turned off");
  });

  /** `servers`: the user's; `repo`: what a repo's own config says of servers. */
  async function threadStart(params: Partial<SessionStartParams>, servers: object = { playwright: PLAYWRIGHT, linear: { url: "https://mcp.linear.app/mcp" } }, repo?: { dir: string; mcp_servers: object }) {
    let server: FakeAppServer | undefined;
    const session = new CodexSession(
      {
        chat_id: "chat-1",
        workspace_id: "ws-1",
        agent: "codex",
        cwd: "/w",
        additional_directories: [],
        fast: false,
        ultracode: false,
        prompt_attachments: [],
        permission_mode: "default",
        read_only: false,
        prompt_suggestions: false,
        env: {},
        ...params,
      },
      new FakeHost(),
      {
        spawn: (options) => {
          server = new FakeAppServer(options);
          server.config = { config: { mcp_servers: servers }, origins: {}, layers: [] };
          if (repo) server.configByCwd = { [repo.dir]: { config: {}, origins: {}, layers: [{ name: { type: "project", dotCodexFolder: join(repo.dir, ".codex") }, config: { mcp_servers: repo.mcp_servers }, disabledReason: null }] } };
          return server;
        },
        resolveExecutable: () => "/usr/local/bin/codex",
        baseEnv: { PATH: "/usr/bin", HOME: "/home/me" },
        hookCommand: () => undefined,
        initTimeoutMs: 500,
        newRequestId: () => "req",
      },
    );
    await session.start();
    const start = (server as FakeAppServer).sent("thread/start")[0] as { config: Record<string, unknown>; dynamicTools: unknown };
    await session.stop();
    return start;
  }

  test("a design chat's headless browser runs on the shared host when given the browser, the user's Playwright kept", async () => {
    const design = { design_dir: "/w/.chauffeur/designs/c", cwd: "/w/.chauffeur/designs/c" };
    const shared = await threadStart({ ...design, browser: BROWSER });
    expect(Object.keys(shared.config).filter((key) => key.startsWith("mcp_servers."))).toEqual([]);
    const namespaces = shared.dynamicTools as Array<{ name: string; tools: Array<{ name: string }> }>;
    expect(namespaces.map((n) => n.name)).toEqual(["headless-browser"]);
    expect(namespaces[0]!.tools.map((t) => t.name)).toContain("browser_navigate");

    const own = await threadStart(design);
    expect(own.config["mcp_servers.headless-browser"]).toMatchObject({ command: "npx" });
    expect(own.dynamicTools).toEqual([]);

    const host = Object.assign(new FakeHost(), { browser: async (tool: string) => ({ content: [{ type: "text" as const, text: `ran ${tool}` }] }) });
    const call = { threadId: "t", turnId: "u", callId: "c", namespace: "headless-browser", tool: "browser_snapshot", arguments: {} };
    expect((await codexToolCall(call, host, new PendingRequests(() => {}))).contentItems).toEqual([{ type: "inputText", text: "ran browser_snapshot" }]);
  });

  test("a thread given the browser turns the user's Playwright servers off for itself only", async () => {
    const on = await threadStart({ browser: BROWSER });
    expect(on.config["mcp_servers.playwright.enabled"]).toBe(false);
    expect(Object.keys(on.config).filter((key) => key.includes("linear"))).toEqual([]);
    expect(hasBrowserTools(on.dynamicTools)).toBe(true);

    const off = await threadStart({});
    expect(Object.keys(off.config).filter((key) => key.startsWith("mcp_servers."))).toEqual([]);
    expect(hasBrowserTools(off.dynamicTools)).toBe(false);
  });

  test("a repo that gives the user's Playwright server other arguments does not bring it back", async () => {
    const dir = mkdtempSync(join(tmpdir(), "chauffeur-browser-"));
    mkdirSync(join(dir, ".codex"));
    writeFileSync(join(dir, ".codex", "config.toml"), "");
    const mcp_servers = { browser: { args: ["-y", "@acme/browser"] }, pw: PLAYWRIGHT };
    const { config } = await threadStart({ browser: BROWSER, additional_directories: [dir] }, { browser: PLAYWRIGHT }, { dir, mcp_servers });
    rmSync(dir, { recursive: true });
    expect([config["mcp_servers.browser.enabled"], config["mcp_servers.pw.enabled"]]).toEqual([false, false]);
  });
});

describe("Vibe and the browser", () => {
  test("the user's Playwright servers go to Vibe's environment as disabled copies, theirs kept beside", () => {
    const files: Record<string, unknown> = {
      "/home/me/.vibe/config.toml": {
        mcp_servers: [
          { name: "playwright", transport: "stdio", command: "npx", args: ["-y", "@playwright/mcp@latest"] },
          { name: "linear", transport: "http", url: "https://mcp.linear.app/mcp" },
        ],
      },
      "/w/repo/.vibe/config.toml": { mcp_servers: [{ name: "qa", transport: "stdio", command: "mcp-server-playwright" }] },
    };
    const env = vibePlaywrightEnv({
      env: { HOME: "/home/me", VIBE_MCP_SERVERS: JSON.stringify([{ name: "mine", transport: "stdio", command: "x" }]) },
      cwd: "/w",
      directories: ["/w/repo"],
      readToml: (path) => files[path],
    });
    expect(JSON.parse(env.VIBE_MCP_SERVERS!)).toEqual([
      { name: "mine", transport: "stdio", command: "x" },
      { name: "playwright", transport: "stdio", command: "npx", args: ["-y", "@playwright/mcp@latest"], disabled: true },
      { name: "qa", transport: "stdio", command: "mcp-server-playwright", disabled: true },
    ]);
    expect(vibePlaywrightEnv({ env: { HOME: "/home/me" }, cwd: "/w", directories: [], readToml: () => undefined })).toEqual({});
  });

  test("a Vibe session given the browser serves its tools, images included", async () => {
    const host = Object.assign(new FakeHost(), {
      browser: async (tool: string) => ({ content: [{ type: "text" as const, text: tool }, { type: "image" as const, mimeType: "image/png", data: "AAAA" }] }),
    });
    const served = vibeChauffeurTools(host, new PendingRequests(() => {}), { delegate: false, interrupted: () => new AbortController().signal, followUp: () => {} });
    const shot = served.find((tool) => tool.name === "browser_take_screenshot");
    expect(await shot?.run({}, new AbortController().signal)).toEqual({
      content: [{ type: "text", text: "browser_take_screenshot" }, { type: "image", mimeType: "image/png", data: "AAAA" }],
    });
    const without = vibeChauffeurTools(new FakeHost(), new PendingRequests(() => {}), { delegate: false, interrupted: () => new AbortController().signal, followUp: () => {} });
    expect(without.some((tool) => tool.name.startsWith("browser_"))).toBe(false);
  });
});

test("in Vibe, the browser's tools that give a page local files are decided by the mode, its other tools allowed", () => {
  const context = { mode: "default" as const, readOnly: false, designDir: undefined, cwd: "/w", roots: ["/w"], clones: [] };
  const tool = (name: string) => ({ name, kind: "other", title: name, paths: [] }) as never;
  expect(decide(tool("mcp__chauffeur__browser_navigate"), context)).toEqual({ type: "allow" });
  for (const name of ["mcp__chauffeur__browser_file_upload", "mcp__chauffeur__browser_drop"]) {
    expect(decide(tool(name), context).type).toBe("ask");
    expect(decide(tool(name), { ...context, mode: "bypass_permissions" })).toEqual({ type: "allow" });
  }
});
