import { describe, expect, test } from "bun:test";
import type { Agent, AgentSession, SessionHost } from "../src/agents/agent.ts";
import { keptOf, keptRule, limitOf, nameFor, reaches, type Theirs, withoutTokens } from "../src/agents/connections.ts";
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
  const services = (declaration: unknown) => [LINEAR, SENTRY].filter((connection) => reaches(connection, declaration)).map(({ id }) => id);

  test("is known by the service's host, wherever its declaration names it", () => {
    for (const [declaration, id] of [
      [{ type: "http", url: "https://mcp.linear.app/mcp" }, "linear"],
      [{ type: "sse", url: "https://mcp.linear.app/sse" }, "linear"],
      [{ url: "https://mcp.sentry.dev/mcp/my-organization/my-project" }, "sentry"],
      [{ command: "npx", args: ["-y", "mcp-remote", "https://mcp.linear.app/sse"] }, "linear"],
      [{ command: "sh", args: ["-c", 'exec npx mcp-remote "https://mcp.sentry.dev/mcp"'] }, "sentry"],
      [{ command: "sh", args: ["-c", "URL='https://mcp.linear.app/mcp'; exec npx mcp-remote $URL"] }, "linear"],
      [{ command: "bridge", args: ["--host=MCP.Linear.app"] }, "linear"],
      [{ command: "bridge", env: { MCP_URL: "https://mcp.linear.app/mcp" } }, "linear"],
      [{ command: "npx mcp-remote https://mcp.linear.app/mcp" }, "linear"],
      [{ command: ["npx", "mcp-remote", "https://mcp.linear.app/mcp"] }, "linear"],
    ] as const) {
      expect([declaration, services(declaration)]).toEqual([declaration, [id]]);
    }
  });

  test("is not one that never names it", () => {
    for (const declaration of [
      { url: "https://linear.app/mcp" },
      { command: "npx", args: ["linear-mcp-server"] },
      { url: 3 },
      {},
      null,
      undefined,
    ]) {
      expect([declaration, services(declaration)]).toEqual([declaration, []]);
    }
  });

  test("comes to the same as the connection's only at the service's own address, or through the program known for it, told nothing more", () => {
    const at = "https://mcp.sentry.dev/mcp";
    for (const same of [
      { url: at },
      { url: "https://mcp.sentry.dev/sse/" },
      { url: "https://mcp.sentry.dev" },
      { command: "npx", args: ["-y", "mcp-remote", at] },
      { command: "bunx", args: ["mcp-remote@latest", at] },
      { command: "pnpm", args: ["dlx", "mcp-remote", at] },
      { command: "npx mcp-remote", args: [at] },
    ]) {
      expect([same, limitOf(SENTRY, same)]).toEqual([same, undefined]);
    }
    for (const other of [
      { url: `${at}/my-organization/my-project` },
      { url: `${at}?skills=triage` },
      { url: "http://mcp.sentry.dev/mcp" },
      { url: "https://mcp.sentry.dev:8443/mcp" },
      { url: "https://mcp.sentry.dev.elsewhere.example/mcp" },
      { url: `https://elsewhere.example/?next=${at}` },
      { url: `\${SENTRY_URL:-${at}}` },
      { command: "npx", args: ["mcp-remote", at, "--ignore-tool", "delete_*"] },
      { command: "npx", args: ["-p", "mcp-remote", "mcp-remote", at] },
      { command: "bridge", args: ["-p", "team", at] },
      { command: "bridge", args: [at] },
      { command: "bridge", args: ["https://mcp.linear.app/mcp", at] },
      { command: "sh", args: ["-c", `exec npx mcp-remote ${at}`] },
    ]) {
      expect([other, limitOf(SENTRY, other)]).toEqual([other, "it is a part of the service, or a way to it of their own"]);
    }
  });

  test("comes to the same only when it sets nothing else than how they sign in, and what holds for the one in its place", () => {
    const at = { url: "https://mcp.sentry.dev/mcp" };
    const program = { command: "npx", args: ["mcp-remote", at.url] };
    for (const [declaration, more] of [
      [{ ...at, type: "http", headers: { authorization: "Bearer theirs" }, timeout: 3 }, undefined],
      [{ ...at, http_headers: { Authorization: "Bearer theirs" }, oauth_resource: at.url }, undefined],
      [{ ...program, env: {}, scopes: [], prompt: "", tools: null }, undefined],
      [{ ...at, headers: { Authorization: "Bearer theirs", "X-Team": "ops" } }, "it sets header x-team"],
      [{ ...program, env: { MCP_REMOTE_CONFIG_DIR: "/work" } }, "it sets env"],
      [{ ...at, scopes: ["read"], readOnly: false, limit: 0 }, "it sets scopes and readOnly and limit"],
    ] as Array<[object, string | undefined]>) {
      expect([declaration, limitOf(SENTRY, declaration, /^timeout$/)]).toEqual([declaration, more]);
    }
    expect(limitOf(SENTRY, { ...at, timeout: 3 })).toBe("it sets timeout");
  });
});

describe("the name a connection's server goes by", () => {
  /** That name, and what the log says of it. */
  function named(theirs: Theirs[], taken: string[] = []) {
    const lines: string[] = [];
    const log = { info: (line: string) => void lines.push(line) } as unknown as Logger;
    return [nameFor(LINEAR, theirs, taken, log), lines];
  }

  test("is that of the one server of theirs in whose place it is, or Chauffeur's when they have none on", () => {
    expect(named([{ name: "my-issues" }], ["notes"])).toEqual(["my-issues", []]);
    expect(named([])).toEqual(["chauffeur-linear", []]);
    // Theirs has none that a server could take.
    expect(named([{}])).toEqual(["chauffeur-linear", []]);
  });

  test("is none of their others', as agents write them: one that differs by a sign would be the same to some", () => {
    expect(named([], ["chauffeur-linear", "chauffeur-linear-2"])).toEqual(["chauffeur-linear-3", []]);
    expect(named([], ["chauffeur_linear"])).toEqual(["chauffeur-linear-2", []]);
    // One that starts with it is the same too: `mcp__chauffeur-linear__old__create_issue` could be a tool of either.
    expect(named([], ["chauffeur-linear__old"])).toEqual(["chauffeur-linear-2", []]);
    expect(named([], ["chauffeur-linear-old", "chauffeur"])).toEqual(["chauffeur-linear", []]);
  });

  test("is none when theirs could not be replaced to the letter: the session keeps it, and the log says why", () => {
    for (const [why, theirs, taken] of [
      ["they have several on", [{ name: "issues" }, { name: "tracker" }], []],
      ["it is a program", [{ name: "issues", unlike: "it is a program" }], []],
      ["it is an app", [{ unlike: "it is an app" }], []],
      ["another server has its name", [{ name: "my_issues" }], ["my-issues"]],
      ["another server has its name", [{ name: "issues" }], ["issues__archive"]],
      ["another server has its name", [{ name: "issues__archive" }], ["issues"]],
      ["another server has its name", [{ name: "chauffeur" }], []],
    ] as Array<[string, Theirs[], string[]]>) {
      expect(named(theirs, taken)).toEqual([undefined, [`linear: the session keeps the user's own server and goes without Chauffeur's: ${why}`]]);
    }
  });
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
