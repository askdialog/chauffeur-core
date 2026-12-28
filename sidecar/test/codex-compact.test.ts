import { describe, expect, test } from "bun:test";
import { CodexSession } from "../src/agents/codex/session.ts";
import { listCodexCommands } from "../src/agents/codex/skills.ts";
import { silentLogger } from "../src/log.ts";
import type { ChatEvent, SessionStartParams } from "../src/protocol.ts";
import { codex, FakeAppServer, THREAD_ID } from "./support/codex-fakes.ts";
import { FakeHost, flush } from "./support/fakes.ts";

const PARAMS: SessionStartParams = {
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
  model: "gpt-6.1-sol",
};

async function started() {
  const host = new FakeHost();
  let server!: FakeAppServer;
  const session = new CodexSession(PARAMS, host, {
    spawn: (options) => {
      server = new FakeAppServer(options);
      server.models = [{ model: "gpt-6.1-sol" }];
      return server;
    },
    resolveExecutable: () => "/usr/local/bin/codex",
    baseEnv: {},
    hookCommand: () => undefined,
    initTimeoutMs: 500,
  });
  await session.start();
  return { session, host, server };
}

const kinds = (events: ChatEvent[]) => events.map((e) => (e.type === "notice" ? `notice:${e.message.split(":")[0]}` : e.type));

describe("/compact in a Codex chat", () => {
  test("has Codex compact the thread, once the running turn ended", async () => {
    const { session, host, server } = await started();
    session.send("work");
    await flush();
    server.push(codex.turnStarted("turn-1"));
    session.send("/compact");
    await flush();
    expect(server.sent("turn/steer")).toHaveLength(0);
    expect(server.sent("thread/compact/start")).toHaveLength(0);
    server.handlers["thread/compact/start"] = () => {
      queueMicrotask(() => server.push(codex.turnStarted("compact-1"), codex.turnCompleted("compact-1")));
      return {};
    };
    server.push(codex.turnCompleted("turn-1"));
    await flush(20);
    expect(server.sent("thread/compact/start")).toEqual([{ threadId: THREAD_ID }]);
    expect(host.events.filter((e) => e.type === "turn_ended")).toHaveLength(2);
    expect(session.keptBy()).toEqual([]);
  });

  test("is listed first among Codex's commands", async () => {
    let server!: FakeAppServer;
    const commands = await listCodexCommands(
      {
        spawn: (options) => {
          server = new FakeAppServer(options);
          server.skills = [{ name: "review-pr", description: "Review", shortDescription: null, path: "/s", scope: "user", enabled: true }];
          return server;
        },
        resolveExecutable: () => "/usr/local/bin/codex",
        baseEnv: {},
        hookCommand: () => undefined,
      },
      silentLogger,
      "/w",
      [],
    );
    expect(commands.map((c) => c.name)).toEqual(["compact", "review-pr"]);
  });
});

test("interrupting Codex's own compaction interrupts its turn, which ends the compaction once", async () => {
  const { session, host, server } = await started();
  server.handlers["thread/compact/start"] = () => {
    queueMicrotask(() => server.push(codex.turnStarted("compact-1")));
    return {};
  };
  session.send("/compact");
  await flush(20);
  await session.interrupt();
  expect(server.sent("turn/interrupt")).toEqual([{ threadId: THREAD_ID, turnId: "compact-1" }]);
  server.push(codex.turnCompleted("compact-1", "interrupted"));
  await flush(20);
  expect(kinds(host.events)).toEqual(["session_started", "turn_started", "notice:The compaction did not finish", "turn_ended"]);
  expect(host.events.at(-1)).toMatchObject({ type: "turn_ended", outcome: "interrupted" });
  expect(session.keptBy()).toEqual([]);
});

test("an interrupt before Codex's own compaction started its turn interrupts that turn once it starts", async () => {
  const { session, host, server } = await started();
  session.send("/compact");
  await flush(20);
  await session.interrupt();
  expect(server.sent("turn/interrupt")).toHaveLength(0);
  server.push(codex.turnStarted("compact-1"));
  await flush(20);
  expect(server.sent("turn/interrupt")).toEqual([{ threadId: THREAD_ID, turnId: "compact-1" }]);
  server.push(codex.turnCompleted("compact-1", "interrupted"));
  await flush(20);
  expect(host.events.at(-1)).toMatchObject({ type: "turn_ended", outcome: "interrupted" });
  expect(session.keptBy()).toEqual([]);
});

test("an interrupt meant for a compaction that failed to start leaves the next turn alone", async () => {
  const { session, server } = await started();
  let refuse!: () => void;
  server.handlers["thread/compact/start"] = () => new Promise((_, reject) => (refuse = () => reject(new Error("thread busy"))));
  session.send("/compact");
  await flush(20);
  await session.interrupt();
  refuse();
  await flush(20);
  session.send("hello");
  await flush();
  server.push(codex.turnStarted("turn-1"));
  await flush(20);
  expect(server.sent("turn/interrupt")).toHaveLength(0);
});

test("a message sent while Codex compacts waits for it, then runs as the next turn", async () => {
  const { session, host, server } = await started();
  server.handlers["thread/compact/start"] = () => {
    queueMicrotask(() => server.push(codex.turnStarted("compact-1")));
    return {};
  };
  session.send("/compact");
  await flush(20);
  session.send("and now?", [], "m2");
  await flush(20);
  expect(server.sent("turn/steer")).toHaveLength(0);
  expect(server.sent("turn/start")).toHaveLength(0);
  server.push(codex.turnCompleted("compact-1"));
  await flush(20);
  expect(host.events.filter((e) => e.type === "turn_ended")).toEqual([expect.objectContaining({ waiting: ["m2"] })]);
  expect(server.sent("turn/start").at(-1)).toMatchObject({ input: [{ type: "text", text: "and now?" }] });
});
