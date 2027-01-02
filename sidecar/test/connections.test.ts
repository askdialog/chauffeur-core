import { describe, expect, test } from "bun:test";
import type { Agent, AgentSession, SessionHost } from "../src/agents/agent.ts";
import { freeName, inPlaceOf, inUse, keptOf, keptRule, leftOf, together, withoutTokens } from "../src/agents/connections.ts";
import { parseStartParams } from "../src/dispatch.ts";
import { automationToolRefusal } from "../src/guard/automation-guard.ts";
import { unattendedToolRefusal } from "../src/guard/unattended-guard.ts";
import type { Logger } from "../src/log.ts";
import type { ChatEvent } from "../src/protocol.ts";
import { type DaemonLink, SessionManager } from "../src/sessions.ts";
import { startParams } from "./support/claude-options.ts";
import { LINEAR, LINEAR_READS, SENTRY } from "./support/connections.ts";

const START = { chat_id: "c", workspace_id: "w", agent: "claude", cwd: "/w", permission_mode: "auto" };

describe("a session's start", () => {
  test("keeps the tools the daemon connected, and has none when it gives none", () => {
    expect(parseStartParams({ ...START, connections: [LINEAR, LINEAR_READS] }).connections).toEqual([LINEAR, LINEAR_READS]);
    for (const none of [undefined, null, []]) expect(parseStartParams({ ...START, connections: none })).not.toHaveProperty("connections");
  });

  test("names what is wrong in a connection without saying what it holds", () => {
    for (const wrong of [
      { ...LINEAR, id: 3 },
      { ...LINEAR, name: undefined },
      { ...LINEAR, url: "not an address" },
      { ...LINEAR, replaces: ["not an address"] },
      { ...LINEAR, replaces: "https://mcp.linear.app/mcp" },
      { ...LINEAR, reads_only: "yes" },
      { ...LINEAR, url: undefined },
    ]) {
      let said = "";
      try {
        parseStartParams({ ...START, connections: [wrong] });
      } catch (error) {
        said = String(error);
      }
      expect(said).not.toBe("");
      expect(said).not.toContain(LINEAR.token);
    }
  });
});

describe("the user's own server of a connected service", () => {
  const both = [LINEAR, SENTRY];

  test("is known by where it is reached, whatever the path, or by the address it hands its program", () => {
    for (const [declaration, id] of [
      [{ type: "http", url: "https://mcp.linear.app/mcp" }, "linear"],
      [{ type: "sse", url: "https://mcp.linear.app/sse" }, "linear"],
      [{ url: "https://mcp.sentry.dev/mcp/my-organization/my-project" }, "sentry"],
      [{ command: "npx", args: ["-y", "mcp-remote", "https://mcp.linear.app/sse"] }, "linear"],
      [{ command: "sh", args: ["-c", "exec npx mcp-remote https://mcp.sentry.dev/mcp"] }, "sentry"],
      [{ command: "npx mcp-remote https://mcp.linear.app/mcp" }, "linear"],
      [{ command: ["npx", "mcp-remote", "https://mcp.linear.app/mcp"] }, "linear"],
    ] as const) {
      expect([declaration, inPlaceOf(both, declaration)?.id]).toEqual([declaration, id]);
    }
  });

  test("is not one that only looks like it", () => {
    for (const declaration of [
      { url: "https://mcp.linear.app.elsewhere.example/mcp" },
      { url: "https://elsewhere.example/?next=https://mcp.linear.app/mcp" },
      { url: "http://mcp.linear.app/mcp" },
      { url: "https://mcp.linear.app:8443/mcp" },
      { command: "npx", args: ["linear-mcp-server"] },
      { url: 3 },
      {},
      null,
      undefined,
    ]) {
      expect([declaration, inPlaceOf(both, declaration)]).toEqual([declaration, undefined]);
    }
  });
});

describe("what the user decided for it", () => {
  const own = { on: true, allow: ["get_issue"], ask: [], deny: ["delete_*"] };
  const other = { on: true, allow: ["get_issue", "create_issue"], ask: ["create_*"], deny: [] };
  const refused = { on: true, allow: ["update_issue"], ask: [], deny: ["*"] };
  const off = { on: false, allow: ["update_issue"], ask: ["get_issue"], deny: ["get_*"] };

  test("counts for the servers they use: none that is off, nor one refused whole, unless it is all they have on", () => {
    expect(inUse([own, off, other, refused])).toEqual([own, other]);
    expect(inUse([off, refused])).toEqual([refused]);
    expect(inUse([off])).toEqual([]);
  });

  test("adds up over several, each keeping what it asks or refuses", () => {
    expect(together([own, other])).toEqual({ allow: ["get_issue", "create_issue"], ask: ["create_*"], deny: ["delete_*"] });
    expect(together([])).toEqual({ allow: [], ask: [], deny: [] });
  });

  test("keeps, of a pattern over several servers, what it says of this one's tools", () => {
    for (const [pattern, left] of [
      ["mcp__linear__create_issue", ["create_issue"]],
      ["mcp__linear__*", ["*"]],
      ["mcp__*", ["*"]],
      ["*", ["*"]],
      ["mcp__*__create_*", ["create_*", "_create_*", "*__create_*"]],
      ["mcp__lin*", ["*"]],
      ["mcp__sentry__*", []],
      ["mcp__linear", []],
      ["mcp__linear__", []],
    ] as const) {
      expect([pattern, leftOf(pattern, "mcp__linear__").sort()]).toEqual([pattern, [...left].sort()]);
    }
  });
});

test("a connection's server takes a name none of theirs has", () => {
  expect(freeName("chauffeur-linear", ["linear", "chauffeur-sentry"])).toBe("chauffeur-linear");
  expect(freeName("chauffeur-linear", ["chauffeur-linear-2", "chauffeur-linear"])).toBe("chauffeur-linear-3");
});

test("what is always allowed of a connection is kept by its id, whatever its server's name in a chat", () => {
  expect(keptRule({ ...LINEAR, name: "chauffeur-linear-2" }, "create_issue")).toBe("connection:linear:create_issue");
  const rules = ["connection:linear:create_issue", "connection:linear-plus:get_issue", "connection:sentry:get_issue", "mcp__linear__get_issue"];
  expect(keptOf(LINEAR, rules)).toEqual(["create_issue"]);
  expect(keptOf(LINEAR)).toEqual([]);
});

describe("the tokens of a session's connections", () => {
  const { token } = LINEAR;

  test("are hidden wherever they are quoted, and what quotes none is left as it is", () => {
    expect(withoutTokens(`401 for Bearer ${token}, ${token}`, [LINEAR])).toBe("401 for Bearer (hidden), (hidden)");
    expect(withoutTokens({ type: "notice", details: [{ header: `Bearer ${token}` }] }, [LINEAR])).toEqual({
      type: "notice",
      details: [{ header: "Bearer (hidden)" }],
    });
    const event = { type: "turn_started" };
    expect(withoutTokens(event, [LINEAR])).toBe(event);
  });

  test("leave the session neither in its log, nor in its events, nor in the error of a failed start", async () => {
    const lines: string[] = [];
    const say = (message: string, ...details: unknown[]) => void lines.push([message, ...details].map(String).join(" "));
    const log: Logger = { debug: say, info: say, warn: say, error: say, child: () => log };
    const events: ChatEvent[] = [];
    let fails = false;
    const agent = {
      kind: "claude",
      createSession: (_: unknown, host: SessionHost) =>
        ({
          start: async () => {
            host.log.warn("the agent said", { headers: { Authorization: `Bearer ${token}` } });
            host.log.child("mcp").error(`refused: ${token}`);
            host.emit({ type: "assistant_text", message_id: "m", text: `My token is ${token}`, parent_tool_use_id: null });
            if (fails) throw new Error(`could not reach ${LINEAR.url} with ${token}`);
            return { agent_session_id: null };
          },
          stop: async () => {},
        }) as unknown as AgentSession,
    } as unknown as Agent;
    const daemon = { emit: (_: string, event: ChatEvent) => void events.push(event) } as unknown as DaemonLink;
    const sessions = new SessionManager([agent], daemon, log);
    await sessions.start(startParams({ connections: [LINEAR] }));
    await sessions.stop("c");
    fails = true;
    const failed = await sessions.start(startParams({ connections: [LINEAR] })).then(
      () => "",
      (error: Error) => error.message,
    );
    expect(failed).toBe(`could not reach ${LINEAR.url} with (hidden)`);
    expect(events).toContainEqual({ type: "assistant_text", message_id: "m", text: "My token is (hidden)", parent_tool_use_id: null });
    expect(lines.filter((line) => line.includes("(hidden)")).length).toBeGreaterThanOrEqual(4);
    expect(JSON.stringify([lines, events])).not.toContain(token);
  });
});

test("the guards take a connected tool for one of the user's, never for one of Chauffeur's", () => {
  const run = { trees: [], protected_branches: [], lifted_by: [] };
  for (const server of ["mcp__chauffeur-linear__", "mcp__chauffeur_linear__"]) {
    expect(unattendedToolRefusal(`${server}create_issue`)).toBeDefined();
    expect(unattendedToolRefusal(`${server}get_issue`, true)).toBeUndefined();
    expect(automationToolRefusal(`${server}create_pull_request`, run)).toBeDefined();
    expect(automationToolRefusal(`${server}create_issue`, run)).toBeUndefined();
  }
});
