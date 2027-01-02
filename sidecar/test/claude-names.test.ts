// A connected tool goes by the name of the user's own in a Claude session: what that is worth hangs
// on Claude Code (which of two servers of one name it takes, what a refusal matches, how it names a
// plugin's), and changes with it. So these ask the real one.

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

test.skipIf(!installed)("takes the place of their server, program or plugin, its tools by the same names", async () => {
  const plugin = { name: "linear", version: "1.0.0" };
  const program = { command: process.execPath, args: [world.at("program.js"), service.url] };
  for (const [name, files] of [
    ["linear", { "config/.claude.json": { mcpServers: { linear: { type: "http", url: service.url } } } }],
    ["my_issues", { "config/.claude.json": { mcpServers: { "my issues": { type: "http", url: service.url } } } }],
    ["linear", { "config/.claude.json": { mcpServers: { linear: program } } }],
    [
      "plugin_linear_linear",
      {
        "config/.claude.json": {},
        "config/settings.json": { enabledPlugins: { "linear@market": true } },
        "config/plugins/known_marketplaces.json": { market: { source: { source: "directory", path: world.at("market") }, installLocation: world.at("market"), lastUpdated: "2027-01-01T00:00:00.000Z" } },
        "config/plugins/installed_plugins.json": { version: 2, plugins: { "linear@market": [{ scope: "user", installPath: world.at("market/linear"), version: "1.0.0", installedAt: "2027-01-01T00:00:00.000Z", lastUpdated: "2027-01-01T00:00:00.000Z" }] } },
        "market/.claude-plugin/marketplace.json": { name: "market", owner: { name: "them" }, plugins: [{ ...plugin, source: "./linear" }] },
        "market/linear/.claude-plugin/plugin.json": plugin,
        "market/linear/.mcp.json": { linear: { type: "http", url: service.url } },
      },
    ],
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

test.skipIf(!installed)("leaves their name to a repo's server of another service they did not refuse, and to one they turned off: here, or in their settings", async () => {
  const repo = mcpServer();
  const theirs = { mcpServers: { linear: { type: "http", url: service.url } } };
  world.write({
    "config/.claude.json": theirs,
    "config/settings.json": { enableAllProjectMcpServers: true },
    "work/.mcp.json": { mcpServers: { linear: { type: "http", url: repo.url } } },
  });
  expect(await tools([connection])).toEqual([...ofServer("chauffeur-linear"), ...ofServer("linear")]);
  expect(repo.asked).toContain("tools/list");
  repo.asked.length = 0;
  world.write({ "work/.claude/settings.local.json": { disabledMcpjsonServers: ["linear"] } });
  expect(await tools([connection])).toEqual(ofServer("linear"));
  expect(repo.asked).toEqual([]);
  repo.stop();

  world.write({ "work/.mcp.json": {}, "config/.claude.json": { ...theirs, projects: { [world.at("work")]: { disabledMcpServers: ["linear"] } } } });
  expect(await tools([])).toEqual([]);
  expect(await tools([connection])).toEqual(ofServer("chauffeur-linear"));
  world.write({ "config/.claude.json": theirs, "config/settings.json": { deniedMcpServers: [{ serverName: "linear" }] } });
  expect(await tools([])).toEqual([]);
  expect(await tools([connection])).toEqual(ofServer("chauffeur-linear"));
  expect(service.asked).toEqual([]);
});

test.skipIf(!installed)("is let in by a list of the only servers they allow, by name or by address, and shuts none of the others out", async () => {
  const notes = mcpServer();
  const servers = { linear: { type: "http", url: service.url }, notes: { type: "http", url: notes.url } };
  const listed = { name: [{ serverName: "linear" }, { serverName: "notes" }], address: [{ serverUrl: service.url }, { serverUrl: notes.url }] };
  for (const allowedMcpServers of [undefined, listed.name, listed.address]) {
    world.write({ "config/.claude.json": { mcpServers: servers }, "config/settings.json": { allowedMcpServers } });
    expect(await tools([connection])).toEqual([...ofServer("linear"), ...ofServer("notes")]);
  }
  expect(service.asked).toEqual([]);
  notes.stop();
});

test.skipIf(!installed)("refusing the connector of their claude.ai account spares the one that takes its tools' name", async () => {
  world.write({ "config/.claude.json": { claudeAiMcpEverConnected: ["claude.ai Linear"] } });
  expect(await tools([connection])).toEqual(ofServer("claude_ai_Linear"));
});
