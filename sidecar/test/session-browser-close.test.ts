import { expect, test } from "bun:test";
import type { BrowserHost } from "../src/browser/client.ts";
import { silentLogger } from "../src/log.ts";
import { type DaemonLink, SessionManager } from "../src/sessions.ts";
import type { Agent, AgentSession } from "../src/agents/agent.ts";
import type { SessionStartParams } from "../src/protocol.ts";

test("a session's stop answers once its chat's browser context is closed, its logins saved", async () => {
  let closed = false;
  let release!: () => void;
  const closing = new Promise<void>((resolve) => { release = resolve; });
  const browser = { closeChat: async () => { await closing; closed = true; } } as unknown as BrowserHost;
  const session = { start: async () => ({ session_id: "s" }), stop: async () => {}, keptBy: () => [] } as unknown as AgentSession;
  const agent = { kind: "claude", createSession: () => session } as unknown as Agent;
  const daemon = { emit: () => {} } as unknown as DaemonLink;
  const sessions = new SessionManager([agent], daemon, silentLogger, browser);
  await sessions.start({ chat_id: "c", agent: "claude" } as SessionStartParams);

  let stopped = false;
  const stop = sessions.stop("c").then(() => { stopped = true; });
  await Bun.sleep(20);
  // The daemon removes the chat's browser folder once the stop answers: not before the last save.
  expect(stopped).toBe(false);
  release();
  await stop;
  expect(closed).toBe(true);
});
