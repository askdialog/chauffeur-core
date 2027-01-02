// A connected tool goes by the name of the user's own in a Claude session: what that is worth hangs
// on Claude Code (which of their servers it starts, which of two of one name it takes, what a refusal
// matches, how it names a plugin's), and changes with it. So these ask the real one.

import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync } from "node:fs";
import type { ChatEvent, SessionConnection } from "../src/protocol.ts";
import { LINEAR } from "./support/connections.ts";
import { claudeWorld, installed, mcpServer } from "./support/real-claude.ts";

setDefaultTimeout(60_000);

let world: ReturnType<typeof claudeWorld>;
/** The service as the user reaches it themselves, and as Chauffeur does for the session. */
let service: ReturnType<typeof mcpServer>;
let gateway: ReturnType<typeof mcpServer>;
let connection: SessionConnection;
beforeEach(() => {
  world = claudeWorld();
  service = mcpServer();
  gateway = mcpServer(LINEAR.token);
  connection = { ...LINEAR, url: gateway.url, replaces: [service.url] };
});
afterEach(() => [world, service, gateway].forEach((each) => ("end" in each ? each.end() : each.stop())));

const asked = (events: ChatEvent[]) => events.filter(({ type }) => type === "permission_request").length;
/** The MCP tools a chat offers the model, but Chauffeur's own. */
async function tools(connections: SessionConnection[]) {
  const chat = await world.chat(connections);
  await chat.say("hello");
  await chat.stop();
  return world.model.offered.at(-1)!.filter((name) => /^mcp__(?!chauffeur__)/.test(name)).sort();
}
const ofServer = (name: string) => ["create_issue", "delete_issue", "get_issue"].map((tool) => `mcp__${name}__${tool}`);

/** A plugin of theirs that brings the service, on. */
const plugged = (url: string) => {
  const [plugin, lastUpdated] = [{ name: "linear", version: "1.0.0" }, "2027-01-01T00:00:00.000Z"];
  return {
    "config/settings.json": { enabledPlugins: { "linear@market": true } },
    "config/plugins/known_marketplaces.json": { market: { source: { source: "directory", path: world.at("market") }, installLocation: world.at("market"), lastUpdated } },
    "config/plugins/installed_plugins.json": { version: 2, plugins: { "linear@market": [{ scope: "user", installPath: world.at("market/linear"), version: "1.0.0", installedAt: lastUpdated, lastUpdated }] } },
    "market/.claude-plugin/marketplace.json": { name: "market", owner: { name: "them" }, plugins: [{ ...plugin, source: "./linear" }] },
    "market/linear/.claude-plugin/plugin.json": plugin,
    "market/linear/.mcp.json": { linear: { type: "http", url } },
  };
};

test.skipIf(!installed)("takes the place of their server, program or plugin, its tools by the same names", async () => {
  const at = { type: "http", url: service.url };
  const program = { command: "npx", args: ["-y", "mcp-remote", service.url] };
  for (const [name, files] of [
    ["linear", { "config/.claude.json": { mcpServers: { linear: at } } }],
    ["my_issues", { "config/.claude.json": { mcpServers: { "my issues": at } } }],
    ["linear", { "config/.claude.json": { mcpServers: { linear: program } } }],
    ["plugin_linear_linear", { "config/.claude.json": {}, ...plugged(service.url) }],
    // Hidden by theirs at its address, the plugin's stays so.
    ["linear", { "config/.claude.json": { mcpServers: { linear: at } }, ...plugged(service.url) }],
  ] as Array<[string, Record<string, unknown>]>) {
    world.write(files);
    expect(await tools([])).toEqual(ofServer(name));
    const started = service.asked.length + Number(existsSync(world.at("program.js.started")));
    expect(started).toBeGreaterThan(0);

    service.asked.length = gateway.asked.length = 0;
    await Bun.file(world.at("program.js.started")).delete().catch(() => {});
    expect(await tools([connection])).toEqual(ofServer(name));
    expect(gateway.asked).toContain("tools/list");
    expect([service.asked, existsSync(world.at("program.js.started"))]).toEqual([[], false]);
  }
});

test.skipIf(!installed)("what the user's hooks, rules, skills and subagents say of their server's tools holds for them", async () => {
  world.write({
    "config/.claude.json": { mcpServers: { linear: { type: "http", url: service.url } } },
    "config/settings.json": {
      permissions: { allow: ["mcp__linear__create_issue"] },
      hooks: { PreToolUse: [{ matcher: "mcp__linear__delete_.*", hooks: [{ type: "command", command: "echo 'never delete' >&2; exit 2" }] }] },
    },
    "config/skills/triage/SKILL.md": "---\nname: triage\ndescription: Triage\nallowed-tools: mcp__linear__get_issue\n---\nCALL mcp__linear__get_issue",
    "config/agents/reader.md": "---\nname: reader\ndescription: Reads\ntools: mcp__linear__get_issue\n---\nRead.",
  });
  const chat = await world.chat([connection]);
  // Refused by their hook: the service never hears of it, and nobody is asked.
  expect(asked(await chat.say("CALL mcp__linear__delete_issue"))).toBe(0);
  expect(world.model.results.at(-1)).toContain("never delete");
  expect(gateway.called).toEqual([]);
  // Allowed by their rule, and by their skill; asked without either.
  expect(asked(await chat.say("CALL mcp__linear__create_issue"))).toBe(0);
  expect(asked(await chat.say("/triage"))).toBe(0);
  expect(asked(await chat.say("CALL mcp__linear__get_issue"))).toBe(1);
  expect(gateway.called).toEqual(["create_issue", "get_issue", "get_issue"]);
  // Given to their subagent, and nothing else of the server's.
  await chat.say(`CALL Agent ${JSON.stringify({ description: "Read", prompt: "CALL mcp__linear__get_issue", subagent_type: "reader", run_in_background: false })}`);
  expect(world.model.offered.filter((names) => names.some((name) => name.startsWith("mcp__")) && !names.includes("Agent"))).toContainEqual(["mcp__linear__get_issue"]);
  expect(gateway.called).toHaveLength(4);
  await chat.stop();
  expect(service.called).toEqual([]);
});

test.skipIf(!installed)("goes by Chauffeur's name when theirs is not one that Claude Code starts, and only then", async () => {
  const other = mcpServer();
  const [at, elsewhere] = [service, other].map(({ url }) => ({ mcpServers: { linear: { type: "http", url } } }));
  const [state, settings, folder, local] = ["config/.claude.json", "config/settings.json", "work/.mcp.json", "work/.claude/settings.local.json"] as const;
  const here = (more: object) => ({ projects: { [world.at("work")]: more } });
  for (const [why, files, today, then] of [
    ["the folder's has its name", { [state]: at, [folder]: elsewhere }, ["linear"], ["chauffeur-linear", "linear"]],
    ["the folder's, which they refused", { [state]: at, [folder]: elsewhere, [local]: { disabledMcpjsonServers: ["linear"] } }, ["linear"], ["linear"]],
    ["the folder's, under one for this folder alone", { [state]: here(at as object), [folder]: elsewhere }, ["linear"], ["linear"]],
    ["off in this folder", { [state]: { ...at, ...here({ disabledMcpServers: ["linear"] }) } }, [], ["chauffeur-linear"]],
    ["refused by its name", { [state]: at, [settings]: { deniedMcpServers: [{ serverName: "linear" }] } }, [], ["chauffeur-linear"]],
    ["in a repo's file, beside the folder", { [state]: {}, "repo/.mcp.json": at }, [], ["chauffeur-linear"]],
    ["every https server refused, which neither is here", { [state]: at, [settings]: { deniedMcpServers: [{ serverUrl: "https://*" }] } }, ["linear"], ["linear"]],
  ] as Array<[string, Record<string, unknown>, string[], string[]]>) {
    world.write({ [settings]: {}, [folder]: {}, [local]: {}, ...files });
    expect([why, await tools([])]).toEqual([why, today.flatMap(ofServer)]);
    service.asked.length = 0;
    expect([why, await tools([connection]), service.asked]).toEqual([why, then.flatMap(ofServer), []]);
  }
  other.stop();
});

test.skipIf(!installed)("leaves them what they have where it could not replace it to the letter, or where what they refuse may be Chauffeur's as well", async () => {
  const at = { type: "http", url: service.url };
  // The same by an address that no refusal of Chauffeur's reaches.
  const named = service.url.replace("127.0.0.1", "localhost");
  const declared = (mcpServers: Record<string, unknown>, settings = {}) => ({ "config/.claude.json": { mcpServers }, "config/settings.json": settings });
  for (const [why, files, names, known = at.url] of [
    ["two of theirs", declared({ linear: at, tracker: at }), ["linear", "tracker"]],
    ["a part of the service", declared({ linear: { ...at, url: `${at.url}/my-team` } }), ["linear"]],
    ["a program of their own", declared({ linear: { command: "sh", args: ["-c", `exec npx mcp-remote "${at.url}"`] } }), ["linear"]],
    ["a list of the only servers they allow", declared({ linear: at }, { allowedMcpServers: [{ serverUrl: at.url }] }), ["linear"]],
    ["any port of this machine refused, as Chauffeur's is", declared({ linear: { ...at, url: named } }, { deniedMcpServers: [{ serverUrl: "http://127.0.0.1:*" }] }), ["linear"], named],
    ["the service refused, by its host alone", declared({ linear: at }, { deniedMcpServers: [{ serverUrl: new URL(at.url).origin }] }), []],
  ] as Array<[string, Record<string, unknown>, string[], string?]>) {
    world.write(files);
    for (const connections of [[], [{ ...connection, replaces: [known] }]]) expect([why, await tools(connections)]).toEqual([why, names.flatMap(ofServer)]);
  }
  expect(gateway.asked).toEqual([]);
});

test.skipIf(!installed)("refusing the connector of their claude.ai account spares the one that takes its tools' name", async () => {
  world.write({ "config/.claude.json": { claudeAiMcpEverConnected: ["claude.ai Linear"] } });
  expect(await tools([connection])).toEqual(ofServer("claude_ai_Linear"));
});
