import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { VibeSession } from "../src/agents/vibe/session.ts";
import { silentLogger } from "../src/log.ts";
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
  const lines: string[] = [];
  const host = Object.assign(new FakeHost(), { log: { ...silentLogger, info: (line: string) => void lines.push(line) } });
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
  return { session, host, lines, acp: acp as unknown as FakeAcp };
}

/** The connection's name in the session, what Vibe is told by its environment, read back, and what the log says. */
async function told(user: User = {}, params: Partial<SessionStartParams> = {}): Promise<[name: string | undefined, env: Record<string, unknown>, lines: string[]]> {
  const { session, acp, lines } = await started(params, user);
  await session.stop();
  const [{ mcpServers }] = acp.sent("session/new") as [{ mcpServers: Array<{ name: string; url?: string }> }];
  const settings = Object.entries(acp.options.env).filter(([key]) => /^VIBE_(?!HOME)/.test(key));
  return [mcpServers.find(({ url }) => url === LINEAR.url)?.name, Object.fromEntries(settings.map(([key, value]) => [key, JSON.parse(value as string)])), lines];
}

const at = (name: string, url = "https://mcp.linear.app/mcp", more = "") => `
[[mcp_servers]]
name = "${name}"
transport = "streamable-http"
url = "${url}"
headers = { Authorization = "Bearer their-own-key" }
${more}
`;
const OWN = at("my-issues");
/** An entry as Vibe writes it when they add a server and sign in to it. */
const SIGNED = (scopes = "") => `
[[mcp_servers]]
name = "my-issues"
transport = "streamable-http"
url = "https://mcp.linear.app/mcp"
auth = { type = "oauth", scopes = [${scopes}], client_id = "vibe", redirect_port = 47823 }
`;
const BRIDGE = { name: "bridge", transport: "stdio", command: "npx", args: ["mcp-remote", "https://mcp.linear.app/sse"] };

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

  test("takes the name of the user's own, which Vibe then does not start, wherever they declared it", async () => {
    expect(await told({ config: OWN })).toEqual(["my-issues", {}, []]);
    expect(await told({ folder: OWN })).toEqual(["my-issues", {}, []]);
    expect(await told({ config: SIGNED() })).toEqual(["my-issues", {}, []]);
    const env = { VIBE_MCP_SERVERS: JSON.stringify([BRIDGE]) };
    expect(await told({ env })).toEqual(["bridge", { VIBE_MCP_SERVERS: [BRIDGE] }, []]);
  });

  test("keeps the tools hidden that its entry hides, which goes with it, as the lists of Vibe read a name", async () => {
    const config = at("my-issues", undefined, 'disabled_tools = ["delete_issue", "archive-issue"]');
    const env = { VIBE_DISABLED_TOOLS: JSON.stringify(["web_fetch"]) };
    expect(await told({ config })).toEqual(["my-issues", { VIBE_DISABLED_TOOLS: ["my_issues_delete_issue", "my_issues_archive_issue"] }, []]);
    expect(await told({ config, env })).toEqual(["my-issues", { VIBE_DISABLED_TOOLS: ["web_fetch", "my_issues_delete_issue", "my_issues_archive_issue"] }, []]);
  });

  test("goes by Chauffeur's name when they have none on: a repo's is not started, nor one that a closer place replaced or turned off", async () => {
    const notes = at("my-issues", "https://notes.example/mcp");
    const off = at("my-issues", undefined, 'disabled = true\ndisabled_tools = ["get_issue"]');
    for (const user of [{}, { config: notes, repo: OWN }, { config: OWN, folder: notes }, { config: off }, { config: OWN, folder: off }, { config: '[[connectors]]\nname = "Linear"\ndisabled = true\n' }]) {
      expect(await told(user)).toEqual(["chauffeur-linear", {}, []]);
    }
  });

  test("goes by a name that none of theirs has, as Vibe writes them in a call: it would take one for the other", async () => {
    for (const taken of ["chauffeur-linear", "chauffeur_linear"]) {
      const { session, host, acp } = await started({}, { config: at(taken, "https://notes.example/mcp") });
      const [{ mcpServers }] = acp.sent("session/new") as [{ mcpServers: Array<{ name: string; url?: string }> }];
      expect(mcpServers.filter(({ url }) => url === LINEAR.url).map(({ name }) => name)).toEqual(["chauffeur-linear-2"]);
      void ask(acp, "create_issue", "chauffeur_linear_2");
      await flush();
      expect(host.events.at(-1)).toMatchObject({ type: "permission_request", always: [{ rule: KEPT, kept_in: "everywhere" }] });
      void ask(acp);
      await flush();
      expect(host.events.at(-1)).toMatchObject({ type: "permission_request", always: [{ rule: "mcp__chauffeur_linear__create_issue" }] });
      await session.stop();
    }
  });

  test("changes nothing of a session given none", async () => {
    for (const connections of [undefined, []]) expect(await told({ config: at("my-issues", undefined, 'disabled_tools = ["delete_issue"]') }, { connections })).toEqual([undefined, {}, []]);
  });
});

test("the user's own server stays in the session, without Chauffeur's, where it would not be the same to them, which the log says", async () => {
  for (const [why, config] of Object.entries({
    "they have several on": OWN + at("tracker"),
    "a name Vibe writes in another way": at("my issues"),
    "a name Vibe cuts": at("_issues"),
    "a prompt of its own": at("my-issues", undefined, 'prompt = "Never delete an issue."'),
    "its own time for a call": at("my-issues", undefined, "tool_timeout_sec = 300"),
    "a sign-in they limited": SIGNED('"read"'),
    "a setting Chauffeur does not know": at("my-issues", undefined, "read_only = true"),
    "a part of the service": at("my-issues", "https://mcp.linear.app/mcp/my-team"),
    "another server of its name": at("my-issues") + at("my_issues", "https://notes.example/mcp"),
    "another server whose name starts with its own": at("issues") + at("issues__archive", "https://notes.example/mcp"),
    "a connector of their Mistral account": '[[connectors]]\nname = "Linear"\ndisabled_tools = ["delete_issue"]\n',
  })) {
    expect([why, ...(await told({ config }))]).toEqual([why, undefined, {}, [expect.stringContaining("linear: the session keeps the user's own server")]]);
  }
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

  test("is not asked when this chat always allows it of their own server; what it allowed of one that is off is not for it", async () => {
    const config = OWN + at("tracker", undefined, "disabled = true");
    for (const [allowed, asked] of [["my_issues", false], ["tracker", true]] as const) {
      const { session, host, acp } = await started({ always_allow: [`mcp__${allowed}__create_issue`] }, { config });
      const answer = ask(acp, "create_issue", "my_issues");
      await flush();
      expect([allowed, host.types().includes("permission_request")]).toEqual([allowed, asked]);
      if (!asked) expect(await answer).toEqual(ALLOWED);
      await session.stop();
    }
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

  test("is not one of a server Chauffeur does not know of, a plugin's, whose name starts with the connection's", async () => {
    const { session, host, acp } = await started({ connections: [LINEAR_READS], permission_mode: "default" });
    void ask(acp, "create_issue", "chauffeur_linear__archive");
    await flush();
    expect(host.events.at(-1)).toMatchObject({ type: "permission_request", always: [{ rule: "mcp__chauffeur_linear__archive__create_issue" }] });
    await session.stop();
  });
});
