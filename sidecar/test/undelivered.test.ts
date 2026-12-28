// What is said of a message whose session ends, or fails its turn, before the agent has it: the
// daemon keeps it for the user, and gives it again by itself only when no agent can have read it.
import { describe, expect, test } from "bun:test";
import { ClaudeSession } from "../src/agents/claude/session.ts";
import { CodexSession } from "../src/agents/codex/session.ts";
import { VibeSession } from "../src/agents/vibe/session.ts";
import { parseStartParams } from "../src/dispatch.ts";
import { ErrorCode, type SessionStartParams } from "../src/protocol.ts";
import { RpcError } from "../src/rpc/peer.ts";
import { FakeAcp } from "./support/acp-fakes.ts";
import { codex, FakeAppServer, HOOK } from "./support/codex-fakes.ts";
import { FakeHost, FakeQuery, flush, sdk } from "./support/fakes.ts";

const BASE: SessionStartParams = {
  chat_id: "c",
  workspace_id: "w",
  agent: "claude",
  cwd: "/w",
  additional_directories: [],
  fast: false,
  ultracode: false,
  prompt_attachments: [],
  permission_mode: "default",
  read_only: false,
  prompt_suggestions: false,
  env: {},
};
const FIRST = { prompt: "go", prompt_message_id: "m1" };
/** As the daemon's request gives them to a session. */
const asked = (params: Partial<SessionStartParams>) => parseStartParams({ ...BASE, ...params });

/** What the daemon is told of the messages, and of how the turns end. */
const told = (host: FakeHost): string[] =>
  host.events.flatMap((event) => {
    if (event.type === "user_message_delivered") return [`${event.message_id} read`];
    if (event.type === "user_message_undelivered") return [`${event.message_id} ${event.in_doubt ? "in doubt" : "not read"}`];
    return event.type === "turn_ended" ? [`turn ${event.outcome}`] : [];
  });

describe("Claude", () => {
  async function started(params: Partial<SessionStartParams> = {}, announces = true) {
    const host = new FakeHost();
    let query: FakeQuery | undefined;
    const session = new ClaudeSession(asked(params), host, {
      query: ({ prompt, options }) => (query = new FakeQuery(prompt, options, true, announces)),
      resolveExecutable: () => undefined,
      baseEnv: {},
    });
    await session.start();
    return { session, host, query: query as FakeQuery };
  }

  /** At work behind a command on the message it started with, another sent meanwhile. */
  async function working(announces = true) {
    const fixture = await started(FIRST, announces);
    const { session, query } = fixture;
    await query.waitForSent(1);
    query.push(sdk.init("sess-1", "claude-haiku-4-5", announces ? undefined : []), sdk.toolUse("a1", "t1", "Bash", { command: "sleep 600" }));
    await flush();
    session.send("and this", [], "m2");
    await query.waitForSent(2);
    return fixture;
  }

  test("stopped, its queue gives back what waits: not read", async () => {
    const { session, host, query } = await working();
    await session.stop();
    expect(told(host)).toEqual(["m1 read", "turn interrupted", "m2 not read"]);
    expect(query.calls).toContain(`cancel:${query.sent[1]?.uuid}`);
  });

  test("stopped with a message on its way to it, which it may read before it ends: in doubt", async () => {
    const { session, host, query } = await started();
    query.stopsReading();
    session.send("go", [], "m1");
    await query.waitForSent(1);
    await session.stop();
    expect(told(host)).toEqual(["turn interrupted", "m1 in doubt"]);
  });

  test("gone by itself, all it had to say was heard: what it did not say it took in is not read", async () => {
    const { host, query } = await working();
    query.crash(new Error("killed by SIGKILL"));
    await flush();
    expect(told(host)).toEqual(["m1 read", "turn error", "m2 not read"]);
  });

  test("gone before its first turn, it read nothing", async () => {
    const { host, query } = await started(FIRST, false);
    await query.waitForSent(1);
    query.exit();
    await flush();
    expect(told(host)).toEqual(["turn error", "m1 not read"]);
  });

  test("one that says nothing of its messages may have read them: in doubt", async () => {
    const { host, query } = await working(false);
    query.crash(new Error("killed by SIGKILL"));
    await flush();
    expect(told(host)).toEqual(["m1 read", "turn error", "m2 in doubt"]);
  });
});

describe("Codex", () => {
  async function started(params: Partial<SessionStartParams> = {}, prepare: (server: FakeAppServer) => void = () => {}) {
    const host = new FakeHost();
    let server: FakeAppServer | undefined;
    const session = new CodexSession(asked({ agent: "codex", ...params }), host, {
      spawn: (options) => {
        server = new FakeAppServer(options);
        prepare(server);
        return server;
      },
      resolveExecutable: () => "/usr/local/bin/codex",
      baseEnv: {},
      hookCommand: () => HOOK,
      initTimeoutMs: 500,
    });
    await session.start();
    await flush();
    return { session, host, server: server as FakeAppServer };
  }
  const never = () => new Promise(() => {});

  test("the message a session starts with is read once Codex starts its turn", async () => {
    const { session, host } = await started(FIRST);
    expect(told(host)).toEqual(["m1 read"]);
    await session.stop();
  });

  test("a model it does not offer, or a turn it refuses: not read", async () => {
    const missing = await started({ ...FIRST, model: "gpt-6.2-sol" });
    expect(told(missing.host)).toEqual(["m1 not read", "turn error"]);
    const refused = await started(FIRST, (server) => (server.handlers["turn/start"] = () => Promise.reject(new RpcError(-32600, "model not supported"))));
    expect(told(refused.host)).toEqual(["m1 not read", "turn error"]);
  });

  test("a turn that does not start gives back what waits behind it too, in order: it would go first", async () => {
    // As its model is looked for, then as Codex is asked for the turn; each with one sent meanwhile.
    const model = Promise.withResolvers<unknown>();
    const missing = await started({ ...FIRST, model: "gpt-6.2-sol" }, (server) => (server.handlers["model/list"] = () => model.promise));
    missing.session.send("and this", [], "m2");
    model.resolve({ data: [], nextCursor: null });
    await flush();
    expect(told(missing.host)).toEqual(["m1 not read", "m2 not read", "turn error"]);
    const turn = Promise.withResolvers<never>();
    const refused = await started(FIRST, (server) => (server.handlers["turn/start"] = () => turn.promise));
    refused.session.send("and this", [], "m2");
    turn.reject(new RpcError(-32600, "model not supported"));
    await flush();
    expect(told(refused.host)).toEqual(["m1 not read", "m2 not read", "turn error"]);
    expect(refused.server.sent("turn/start")).toHaveLength(1);
  });

  test("gone as it was handed a message, it may have read it, never the next one", async () => {
    const { session, host, server } = await started(FIRST, (server) => (server.handlers["turn/start"] = never));
    session.send("and this", [], "m2");
    server.crash();
    await flush();
    expect(told(host)).toEqual(["turn error", "m1 in doubt", "m2 not read"]);
    // As its requests fail first, their connection closed.
    const lost = () => Promise.reject(new RpcError(ErrorCode.UNAVAILABLE, "turn/start: the input stream ended"));
    const other = await started(FIRST, (server) => (server.handlers["turn/start"] = lost));
    expect(told(other.host)).toEqual(["m1 in doubt", "turn error"]);
  });

  test("a message steering its turn as it goes, or is stopped, is in doubt until it says it has it", async () => {
    for (const ends of ["crashes", "stops"]) {
      const { session, host, server } = await started(FIRST, (server) => (server.handlers["turn/steer"] = never));
      server.push(codex.turnStarted("turn-1"));
      session.send("and this", [], "m2");
      if (ends === "stops") await session.stop();
      else server.crash();
      await flush();
      expect(told(host)).toEqual(["m1 read", ends === "stops" ? "turn interrupted" : "turn error", "m2 in doubt"]);
    }
  });

  test("stopped behind a compaction, what waited for its end is not read", async () => {
    const { session, host } = await started();
    session.send("/compact", [], "m1");
    session.send("and this", [], "m2");
    await session.stop();
    expect(told(host)).toEqual(["m1 read", "turn interrupted", "m2 not read"]);
  });
});

describe("Vibe", () => {
  async function started(params: Partial<SessionStartParams> = {}) {
    const host = new FakeHost();
    let acp: FakeAcp | undefined;
    const session = new VibeSession(asked({ agent: "vibe", ...params }), host, {
      spawn: (options) => (acp = new FakeAcp(options)),
      resolveExecutable: () => "/usr/local/bin/vibe-acp",
      baseEnv: {},
      initTimeoutMs: 500,
    });
    await session.start();
    await flush();
    return { session, host, acp: acp as FakeAcp };
  }
  const works = (acp: FakeAcp) => acp.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Hel" } });

  test("a setting it refuses before a turn keeps the message from it: not read", async () => {
    const { session, host, acp } = await started(FIRST);
    await session.configure({ effort: "low" });
    session.send("and this", [], "m2");
    acp.failures.set("session/set_config_option", new RpcError(-32602, "no such effort"));
    acp.endPrompt();
    await flush();
    expect(told(host)).toEqual(["m1 read", "turn success", "m2 not read", "turn error"]);
    await session.stop();
  });

  test("a turn that does not start gives back what waits behind it too, in order: it would go first", async () => {
    const { session, host, acp } = await started(FIRST);
    await session.configure({ effort: "low" });
    session.send("and this", [], "m2");
    const refused = Promise.withResolvers<never>();
    const request = acp.request.bind(acp);
    acp.request = (method, params) => (method === "session/set_config_option" ? refused.promise : request(method, params));
    acp.endPrompt();
    await flush();
    session.send("and that", [], "m3");
    refused.reject(new RpcError(-32602, "no such effort"));
    await flush();
    expect(told(host)).toEqual(["m1 read", "turn success", "m2 not read", "m3 not read", "turn error"]);
    await session.stop();
  });

  test("a message it turns down is not read after all", async () => {
    const { session, host, acp } = await started();
    acp.failures.set("session/prompt", new RpcError(ErrorCode.INVALID_PARAMS, "Invalid image"));
    session.send("look", [], "m1");
    await flush();
    expect(told(host)).toEqual(["m1 read", "m1 not read", "turn error"]);
    await session.stop();
  });

  test("a turn that fails once under way has read its message", async () => {
    const { session, host, acp } = await started();
    acp.failures.set("session/prompt", new RpcError(-31001, "Rate limit exceeded"));
    session.send("go", [], "m1");
    await flush();
    expect(told(host)).toEqual(["m1 read", "turn error"]);
    await session.stop();
  });

  test("gone without a word on a message, it may have read it; once it answers, it has", async () => {
    const silent = await started(FIRST);
    silent.session.send("and this", [], "m2");
    silent.acp.crash();
    await flush();
    expect(told(silent.host)).toEqual(["m1 read", "turn error", "m1 in doubt", "m2 not read"]);
    const heard = await started(FIRST);
    works(heard.acp);
    heard.acp.crash();
    await flush();
    expect(told(heard.host)).toEqual(["m1 read", "turn error"]);
  });
});
