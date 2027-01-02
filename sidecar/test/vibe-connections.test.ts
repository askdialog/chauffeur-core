import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { VibeSession } from "../src/agents/vibe/session.ts";
import type { PermissionMode, SessionStartParams } from "../src/protocol.ts";
import { FakeAcp } from "./support/acp-fakes.ts";
import { startParams } from "./support/claude-options.ts";
import { LINEAR, LINEAR_READS } from "./support/connections.ts";
import { FakeHost, flush } from "./support/fakes.ts";

const folders: string[] = [];
afterAll(() => folders.forEach((folder) => rmSync(folder, { recursive: true, force: true })));

/** The user's configuration, the folder's and a repo's, in TOML; what their environment already sets. */
interface User {
  config?: string;
  folder?: string;
  repo?: string;
  env?: Record<string, string>;
}

async function started(params: Partial<SessionStartParams> = {}, { config = "", folder = "", repo = "", env = {} }: User = {}) {
  const root = mkdtempSync(join(tmpdir(), "chauffeur-vibe-"));
  folders.push(root);
  for (const [path, content] of [
    ["home/config.toml", config],
    ["w/.vibe/config.toml", folder],
    ["w/web/.vibe/config.toml", repo],
  ] as const) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  const host = new FakeHost();
  let acp: FakeAcp | undefined;
  let ids = 0;
  const session = new VibeSession(startParams({ agent: "vibe", cwd: join(root, "w"), additional_directories: [join(root, "w/web")], connections: [LINEAR], env: { VIBE_HOME: join(root, "home"), ...env }, ...params }), host, {
    spawn: (options) => (acp = new FakeAcp(options)),
    resolveExecutable: () => "/home/me/.local/bin/vibe-acp",
    baseEnv: { PATH: "/usr/bin" },
    initTimeoutMs: 500,
    newRequestId: () => `req-${++ids}`,
    answerWithinMs: 50,
  });
  await session.start();
  return { session, host, acp: acp as unknown as FakeAcp };
}

/** What Vibe is told by its environment, read back. */
async function told(user: User = {}, params: Partial<SessionStartParams> = {}): Promise<Record<string, unknown>> {
  const { session, acp } = await started(params, user);
  await session.stop();
  const settings = Object.entries(acp.options.env).filter(([key]) => /^VIBE_(?!HOME)/.test(key));
  return Object.fromEntries(settings.map(([key, value]) => [key, JSON.parse(value as string)]));
}

const at = (name: string, url = "https://mcp.linear.app/mcp") => `
[[mcp_servers]]
name = "${name}"
transport = "streamable-http"
url = "${url}"
headers = { Authorization = "Bearer their-own-key" }
`;
const OWN = at("my-issues");
/** The user's server as the session has it: off, and without the credentials it holds. */
const OFF = [{ name: "my-issues", transport: "streamable-http", url: "https://mcp.linear.app/mcp", disabled: true }];

describe("the server a Vibe session is given", () => {
  test("is the daemon's, its token told over the agent's input and in no variable of its process", async () => {
    const { session, acp } = await started();
    const [{ mcpServers }] = acp.sent("session/new") as [{ mcpServers: Array<{ name: string }> }];
    expect(mcpServers.find(({ name }) => name === LINEAR.name)).toEqual({
      type: "http",
      name: LINEAR.name,
      url: LINEAR.url,
      headers: [{ name: "Authorization", value: `Bearer ${LINEAR.token}` }],
    } as never);
    expect(JSON.stringify({ ...acp.options, handlers: undefined })).not.toContain(LINEAR.token);
    await session.stop();
    const resumed = await started({ resume_session_id: "vibe-session-1" });
    expect(JSON.stringify(resumed.acp.sent("session/load"))).toContain(LINEAR.url);
    await resumed.session.stop();
  });

  test("takes the place of the user's own, wherever they declared it, without repeating their credentials", async () => {
    expect(await told({ config: OWN })).toEqual({ VIBE_MCP_SERVERS: OFF });
    expect(await told({ folder: OWN })).toEqual({ VIBE_MCP_SERVERS: OFF });
    const bridge = { name: "bridge", transport: "stdio", command: "npx", args: ["mcp-remote", "https://mcp.linear.app/sse"] };
    const notes = { name: "notes", transport: "http", url: "https://notes.example/mcp" };
    expect(await told({ env: { VIBE_MCP_SERVERS: JSON.stringify([bridge, notes]) } })).toEqual({ VIBE_MCP_SERVERS: [notes, { ...bridge, disabled: true }] });
  });

  test("takes the place of none that Vibe does not start: a repo's, or one that a closer place replaced, whose name is another's", async () => {
    const notes = at("my-issues", "https://notes.example/mcp");
    expect(await told({ config: notes, repo: OWN })).toEqual({});
    expect(await told({ config: OWN, folder: notes })).toEqual({});
  });

  test("takes another name where Chauffeur's is that of a server of theirs, its tools known by it", async () => {
    const { session, host, acp } = await started({}, { config: at("chauffeur-linear", "https://notes.example/mcp") });
    const [{ mcpServers }] = acp.sent("session/new") as [{ mcpServers: Array<{ name: string; url?: string }> }];
    expect(mcpServers.filter(({ url }) => url === LINEAR.url).map(({ name }) => name)).toEqual(["chauffeur-linear-2"]);
    void ask(acp, "create_issue", "chauffeur_linear_2");
    await flush();
    expect(host.events.at(-1)).toMatchObject({ type: "permission_request", always: [{ rule: KEPT, kept_in: "everywhere" }] });
    void ask(acp);
    await flush();
    expect(host.events.at(-1)).toMatchObject({ type: "permission_request", always: [{ rule: "mcp__chauffeur_linear__create_issue" }] });
    await session.stop();
  });

  test("takes the place of the connector of their Mistral account", async () => {
    const config = `
[[connectors]]
name = "Linear"
disabled_tools = ["delete_issue"]

[[connectors]]
name = "Notion"
`;
    expect(await told({ config })).toEqual({
      VIBE_CONNECTORS: [{ name: "Linear", disabled: true }],
      VIBE_TOOLS: { "chauffeur-linear_delete_issue": { permission: "never" } },
      VIBE_DISABLED_TOOLS: ["chauffeur_linear_delete_issue"],
    });
  });

  test("changes nothing of a session given none", async () => {
    const config = `${OWN}\n[tools.my-issues_create_issue]\npermission = "always"\n`;
    for (const connections of [undefined, []]) expect(await told({ config }, { connections })).toEqual({});
  });
});

describe("what the user decided for their own server", () => {
  test("holds for the one in its place, tool by tool, over what their environment already sets", async () => {
    const config = `
${OWN.trimEnd()}
disabled_tools = ["archive-issue"]

[tools.my-issues_create_issue]
permission = "always"

[tools.my-issues_update_issue]
permission = "ask"

[tools.my-issues_delete_issue]
permission = "never"

[tools.bash]
permission = "always"
`;
    const env = { VIBE_TOOLS: JSON.stringify({ bash: { permission: "ask" } }), VIBE_DISABLED_TOOLS: JSON.stringify(["web_fetch"]) };
    expect(await told({ config, env })).toEqual({
      VIBE_MCP_SERVERS: OFF,
      VIBE_TOOLS: {
        bash: { permission: "ask" },
        "chauffeur-linear_create_issue": { permission: "always" },
        "chauffeur-linear_update_issue": { permission: "ask" },
        "chauffeur-linear_delete_issue": { permission: "never" },
        "chauffeur-linear_archive-issue": { permission: "never" },
      },
      VIBE_DISABLED_TOOLS: ["web_fetch", "chauffeur_linear_delete_issue", "chauffeur_linear_archive_issue"],
    });
  });

  test("counts for nothing of a server or a connector that is off", async () => {
    const decided = `
[tools.my-issues_create_issue]
permission = "always"

[tools.other_create_issue]
permission = "ask"

[tools.connector_Linear_update_issue]
permission = "ask"
`;
    const off = `${at("other").trimEnd()}\ndisabled = true\ndisabled_tools = ["get_issue"]\n`;
    const connector = `[[connectors]]\nname = "Linear"\ndisabled = true\ndisabled_tools = ["delete_issue"]\n`;
    expect(await told({ config: OWN + off + connector + decided })).toMatchObject({ VIBE_TOOLS: { "chauffeur-linear_create_issue": { permission: "always" } } });
    const { VIBE_TOOLS, VIBE_DISABLED_TOOLS } = await told({ config: OWN + off + connector + decided });
    expect([Object.keys(VIBE_TOOLS as object), VIBE_DISABLED_TOOLS]).toEqual([["chauffeur-linear_create_issue"], undefined]);
  });

  test("of several they use: refused by one, a tool is refused; else asked by one, it is asked", async () => {
    const decided = `
[tools.my-issues_create_issue]
permission = "always"

[tools.my-issues_update_issue]
permission = "always"

[tools.other_create_issue]
permission = "ask"

[tools.other_update_issue]
permission = "never"
`;
    expect(await told({ config: OWN + at("other") + decided })).toMatchObject({
      VIBE_TOOLS: { "chauffeur-linear_create_issue": { permission: "ask" }, "chauffeur-linear_update_issue": { permission: "never" } },
      VIBE_DISABLED_TOOLS: ["chauffeur_linear_update_issue"],
    });
  });

  test("is the last place's word on a tool: the folder's over theirs", async () => {
    const config = `${OWN}\n[tools.my-issues_create_issue]\npermission = "ask"\n`;
    const folder = `[tools.my-issues_create_issue]\npermission = "always"\n`;
    expect(await told({ config, folder })).toMatchObject({ VIBE_TOOLS: { "chauffeur-linear_create_issue": { permission: "always" } } });
  });

  test("keeps the tools they hide or show by pattern or expression, where Vibe reads names as identifiers", async () => {
    const config = `
disabled_tools = [" My_Issues_delete_*", "web_*", " re:^(MY_ISSUES_archive|web)_.*$"]
enabled_tools = ["my_issues_get_*", "bash", "re:^my_issues_list_.*", "re:^bash.*"]
${OWN}`;
    expect(await told({ config })).toEqual({
      VIBE_MCP_SERVERS: OFF,
      VIBE_DISABLED_TOOLS: ["chauffeur_linear_delete_*", "re:^(chauffeur_linear_archive|web)_.*$"],
      VIBE_ENABLED_TOOLS: [
        ...["my_issues_get_*", "bash", "re:^my_issues_list_.*", "re:^bash.*"],
        ...["chauffeur_linear_get_*", "re:^chauffeur_linear_list_.*"],
      ],
    });
  });
});

/** Vibe asks for a permission on a call of the connected tool. */
async function ask(acp: FakeAcp, tool = "create_issue", server = "chauffeur_linear") {
  const toolCallId = `${server}-${tool}`;
  acp.update({ sessionUpdate: "tool_call", toolCallId, kind: "other", title: `mcp_${server}.${tool}`, rawInput: { title: "x" } } as never);
  const answer = acp.askPermission(toolCallId);
  await flush();
  return answer;
}

const ALLOWED = { outcome: { outcome: "selected", optionId: "allow_once" } } as never;
const KEPT = "connection:linear:create_issue";

describe("a call of a connected tool", () => {
  test("is asked as any other tool's is; allowed always, it is so in each of Vibe's chats, which the card says", async () => {
    const { session, host, acp } = await started();
    const answer = ask(acp);
    await flush();
    const always = [{ rule: KEPT, reach: "tool", of: "create_issue (chauffeur_linear)", kept_in: "everywhere" }];
    expect(host.events.at(-1)).toMatchObject({ type: "permission_request", tool_name: "mcp__chauffeur_linear__create_issue", always });
    session.respond("req-1", { type: "allow", always: true });
    expect(await answer).toEqual(ALLOWED);
    expect(host.events.at(-1)).toMatchObject({ type: "request_resolved", rules: [KEPT] });
    void ask(acp, "create_note", "notes");
    await flush();
    expect(host.events.at(-1)).toMatchObject({ type: "permission_request", tool_name: "mcp__notes__create_note" });
    expect(JSON.stringify(host.events.at(-1))).not.toContain("kept_in");
    await session.stop();

    const next = await started({ always_allow: [KEPT] });
    expect(await ask(next.acp)).toEqual(ALLOWED);
    expect(next.host.types()).not.toContain("permission_request");
    await next.session.stop();
  });

  test("is not asked when the user allowed it always of their own server, in this chat", async () => {
    const { session, host, acp } = await started({ always_allow: ["mcp__my_issues__create_issue"] }, { config: OWN });
    expect(await ask(acp)).toEqual(ALLOWED);
    expect(host.types()).not.toContain("permission_request");
    await session.stop();
  });

  test("is asked in no session that only reads, whatever its mode", async () => {
    for (const [permission_mode, more] of [
      ["default", { read_only: true }],
      ["plan", { read_only: true }],
      ["auto", { read_only: true }],
      ["auto", { unattended: { protected_branches: ["main"] } }],
      ["default", { design_dir: "/design" }],
      ["default", {}],
    ] as Array<[PermissionMode, Partial<SessionStartParams>]>) {
      const { session, host, acp } = await started({ connections: [LINEAR_READS], permission_mode, ...more });
      expect(await ask(acp, "get_issue")).toEqual(ALLOWED);
      expect(host.types()).not.toContain("permission_request");
      await session.stop();
    }
  });
});
