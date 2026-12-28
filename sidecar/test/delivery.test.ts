import { describe, expect, test } from "bun:test";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { ClaudeSession } from "../src/agents/claude/session.ts";
import { CodexSession } from "../src/agents/codex/session.ts";
import type { SessionStartParams } from "../src/protocol.ts";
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

const delivered = (host: FakeHost) =>
  host.events.filter((e) => e.type === "user_message_delivered").map((e) => (e as { message_id: string }).message_id);

async function claude(announces = true) {
  const host = new FakeHost();
  let query: FakeQuery | undefined;
  const session = new ClaudeSession(BASE, host, {
    query: ({ prompt, options }) => (query = new FakeQuery(prompt, options, true, announces)),
    resolveExecutable: () => undefined,
    baseEnv: {},
  });
  await session.start();
  return { session, host, query: query as FakeQuery };
}

describe("Claude: when a message sent mid-turn is read", () => {
  test("a message sent while idle, or that the session starts with, is read once its turn starts", async () => {
    const { session, host, query } = await claude();
    session.send("go", [], "m1");
    expect(delivered(host)).toEqual([]);
    await query.waitForSent(1);
    await flush();
    expect(delivered(host)).toEqual(["m1"]);
    await session.stop();
  });

  test("mid-turn: read with the results of the calls that run, as Claude Code says", async () => {
    const { session, host, query } = await claude();
    session.send("go");
    await query.waitForSent(1);
    query.push(sdk.init(), sdk.toolUse("a1", "t1", "Bash", { command: "sleep 5" }));
    await flush();
    session.send("also this", [], "m2");
    query.push(sdk.text("a1", "still thinking"));
    await flush();
    expect(delivered(host)).toEqual([]);
    query.push(sdk.toolResult("t1", "ok"));
    await flush();
    expect(delivered(host)).toEqual(["m2"]);
    await session.stop();
  });

  test("a message sent once the agent has its results is not read by the reply it then begins", async () => {
    const { session, host, query } = await claude();
    session.send("go");
    await query.waitForSent(1);
    query.push(sdk.init(), sdk.toolUse("a1", "t1", "Bash", { command: "sleep 5" }));
    await flush();
    session.send("first", [], "m1");
    await flush();
    query.push(sdk.toolResult("t1", "ok"));
    await flush();
    // The agent prepares the reply that read the first one.
    session.send("second", [], "m2");
    session.send("third", [], "m3");
    query.push(sdk.toolUse("a2", "t2", "Bash", { command: "sleep 5" }));
    await flush();
    expect(delivered(host)).toEqual(["m1"]);
    expect(await session.withdraw("m2")).toBe(true);
    query.push(sdk.toolResult("t2", "ok"), sdk.text("a3", "And the third"));
    await flush();
    expect(delivered(host)).toEqual(["m1", "m3"]);
    await session.stop();
  });

  test("a result that comes while the same reply goes on, with another call, reads nothing yet", async () => {
    const { session, host, query } = await claude();
    const stream = (event: unknown) => ({ type: "stream_event", parent_tool_use_id: null, event }) as unknown as SDKMessage;
    const start = (id: string) => stream({ type: "message_start", message: { id, usage: {} } });
    session.send("go");
    await query.waitForSent(1);
    query.push(sdk.init(), start("a1"));
    await flush();
    session.send("also this", [], "m2");
    // Claude Code runs a call as soon as it is written: its result comes before the reply's end.
    query.push(sdk.toolUse("a1", "t1", "Read", {}), sdk.toolResult("t1", "ok"));
    query.push(stream({ type: "content_block_start", index: 1, content_block: { type: "tool_use" } }), sdk.toolUse("a1", "t2", "Bash", { command: "sleep 60" }));
    query.push(stream({ type: "message_delta", usage: {} }), stream({ type: "message_stop" }));
    await flush();
    expect(delivered(host)).toEqual([]);
    query.push(sdk.toolResult("t2", "ok"));
    await flush();
    expect(delivered(host)).toEqual(["m2"]);
    await session.stop();
  });

  test("a background subagent's result is not the agent's: the reply it writes meanwhile read nothing", async () => {
    const { session, host, query } = await claude();
    session.send("go");
    await query.waitForSent(1);
    query.push(sdk.init(), sdk.text("a1", "working"));
    await flush();
    session.send("also this", [], "m2");
    query.push({ ...sdk.toolResult("t9", "ok"), parent_tool_use_id: "t0" } as SDKMessage, sdk.text("a2", "still working"));
    await flush();
    expect(delivered(host)).toEqual([]);
    await session.stop();
  });

  test("a message left for the next turn is read as that turn starts, whatever the result counts", async () => {
    for (const queued_turn_count of [0, 1]) {
      const { session, host, query } = await claude();
      session.send("go");
      await query.waitForSent(1);
      query.push(sdk.init(), sdk.text("a1", "working"));
      await flush();
      session.send("next", [], "m3");
      await flush();
      query.push(sdk.result({ queued_turn_count }));
      await flush();
      expect(host.types().slice(-3)).toEqual(["turn_ended", "turn_started", "user_message_delivered"]);
      await session.stop();
    }
  });

  test("interrupted mid-tool, a message steering the turn runs as the next one", async () => {
    const { session, host, query } = await claude();
    session.send("go");
    await query.waitForSent(1);
    query.push(sdk.init(), sdk.toolUse("a1", "t1", "Bash", { command: "sleep 600" }));
    await flush();
    session.send("where are we?", [], "m5");
    await session.interrupt();
    expect(query.calls).toContain("interrupt");
    query.push(sdk.result({ queued_turn_count: 1 }));
    await flush();
    const turns = host.events.filter((e) => e.type === "turn_started" || e.type === "turn_ended").map((e) => e.type);
    expect(turns.slice(-2)).toEqual(["turn_ended", "turn_started"]);
    query.push(sdk.text("a2", "We are at 30 of 65"));
    await flush();
    expect(delivered(host)).toEqual(["m5"]);
    await session.stop();
  });
});

/** Holds the reading of the context, and with it the end of a turn for the chat, until the returned function runs. */
function slowContext(query: FakeQuery): () => Promise<void> {
  const read = query.getContextUsage.bind(query);
  let go!: () => void;
  const held = new Promise<void>((resolve) => (go = resolve));
  query.getContextUsage = async (options) => (await held, read(options));
  return async () => {
    go();
    await flush();
  };
}

const turns = (host: FakeHost) => host.types().filter((type) => type.startsWith("turn_"));

describe("Claude: a turn that ends while messages wait", () => {
  /** A turn that writes, a message sent meanwhile, and Claude Code slow to start the next turn. */
  async function ending() {
    const fixture = await claude();
    const { session, query } = fixture;
    session.send("go");
    await query.waitForSent(1);
    query.push(sdk.init(), sdk.text("a1", "working"));
    await flush();
    session.send("next", [], "m1");
    await flush();
    query.startsNext = false;
    return fixture;
  }

  test("the last one taken back while the context is read, no turn opens for it", async () => {
    const { session, host, query } = await ending();
    const go = slowContext(query);
    query.push(sdk.result({ queued_turn_count: 1 }));
    await flush();
    expect(await session.withdraw("m1")).toBe(true);
    await go();
    expect(turns(host)).toEqual(["turn_started", "turn_ended"]);
    expect(session.keptBy()).toEqual([]);
    await session.stop();
  });

  test("the last one taken back before its turn starts, no turn opens for it either", async () => {
    const { session, host, query } = await ending();
    query.push(sdk.result({ queued_turn_count: 1 }));
    await flush();
    expect(session.keptBy()).toEqual(["messages queued"]);
    expect(await session.withdraw("m1")).toBe(true);
    expect(turns(host)).toEqual(["turn_started", "turn_ended"]);
    expect(session.keptBy()).toEqual([]);
    await session.stop();
  });

  test("its end says which still wait: the turn after reads some, the others keep waiting", async () => {
    const { session, host, query } = await claude();
    session.send("go");
    await query.waitForSent(1);
    query.push(sdk.init(), sdk.text("a1", "working"));
    await flush();
    session.send("next", [], "m1");
    await flush();
    const go = slowContext(query);
    query.push(sdk.result());
    await flush();
    session.send("and this", [], "m2");
    await go();
    expect(host.events.slice(-3)).toEqual([
      expect.objectContaining({ type: "turn_ended", waiting: ["m1", "m2"] }),
      { type: "turn_started" },
      { type: "user_message_delivered", message_id: "m1" },
    ]);
    query.push(sdk.text("a2", "on it"), sdk.result());
    await flush();
    expect(delivered(host)).toEqual(["m1", "m2"]);
    query.push(sdk.text("a3", "and that"), sdk.result());
    await flush();
    expect(host.events.at(-1)).toMatchObject({ type: "turn_ended" });
    expect(host.events.at(-1)).not.toHaveProperty("waiting");
    await session.stop();
  });

  test("behind a /compact, a message waits for the turn after it, as behind any turn", async () => {
    const { session, host, query } = await claude();
    session.send("/compact");
    await query.waitForSent(1);
    await flush();
    session.send("meanwhile", [], "m1");
    await flush();
    expect(delivered(host)).toEqual([]);
    // A compaction says neither how it ended nor what waits.
    query.push(sdk.result({ num_turns: 0 }));
    await flush();
    expect(host.events.slice(-3)).toEqual([
      expect.objectContaining({ type: "turn_ended", outcome: "success", waiting: ["m1"] }),
      { type: "turn_started" },
      { type: "user_message_delivered", message_id: "m1" },
    ]);
    await session.stop();
  });

  test("a /compact the user interrupts ends interrupted, though Claude Code calls it a success", async () => {
    const { session, host, query } = await claude();
    session.send("/compact");
    await query.waitForSent(1);
    await flush();
    await session.interrupt();
    expect(query.calls).toEqual(["interrupt"]);
    query.push(sdk.text("a1", "Compaction canceled."), sdk.result({ num_turns: 0 }));
    await flush();
    expect(host.events.at(-1)).toMatchObject({ type: "turn_ended", outcome: "interrupted" });
    await session.stop();
  });

  test("the session stopping while the context is read, it ends once", async () => {
    const { session, host, query } = await ending();
    const go = slowContext(query);
    query.push(sdk.result());
    await flush();
    const stopping = session.stop();
    await go();
    await stopping;
    expect(turns(host)).toEqual(["turn_started", "turn_ended"]);
  });
});

describe("a Claude Code that does not say what becomes of its messages", () => {
  const mute = () => sdk.init("sess-1", "claude-haiku-4-5-20251001", []);

  async function silent() {
    const fixture = await claude(false);
    const { session, query } = fixture;
    session.send("go", [], "m1");
    await query.waitForSent(1);
    query.push(mute(), sdk.toolUse("a1", "t1", "Bash", { command: "sleep 5" }));
    await flush();
    session.send("also this", [], "m2");
    await flush();
    return fixture;
  }

  test("a message is read at the first reply after the next result", async () => {
    const { session, host, query } = await silent();
    query.push(sdk.toolResult("t1", "ok"));
    await flush();
    session.send("and that", [], "m3");
    expect(delivered(host)).toEqual(["m1"]);
    query.push(sdk.text("a2", "Done, and here is the other thing"));
    await flush();
    expect(delivered(host)).toEqual(["m1", "m2"]);
    expect(await session.withdraw("m3")).toBe(true);
    await session.stop();
  });

  test("one that may not have been read when the turn ends keeps waiting, until the next reply", async () => {
    const { session, host, query } = await silent();
    query.push(sdk.text("a1", "all done"), sdk.result({ queued_turn_count: 0 }));
    await flush();
    expect(host.events.at(-1)).toMatchObject({ type: "turn_ended", waiting: ["m2"] });
    expect(delivered(host)).toEqual(["m1"]);
    query.push(sdk.text("a2", "and here is the other thing"));
    await flush();
    expect(host.types().slice(-3)).toEqual(["turn_started", "user_message_delivered", "assistant_text"]);
    expect(delivered(host)).toEqual(["m1", "m2"]);
    await session.stop();
  });

  test("one sent while the context is read is read by the reply of the next turn, and waits no longer", async () => {
    const { session, host, query } = await claude(false);
    session.send("go", [], "m1");
    await query.waitForSent(1);
    query.push(mute(), sdk.text("a1", "all done"));
    await flush();
    const go = slowContext(query);
    query.push(sdk.result());
    await flush();
    session.send("also this", [], "m2");
    await go();
    query.push(sdk.text("a2", "and here is the other thing"), sdk.result());
    await flush();
    expect(delivered(host)).toEqual(["m1", "m2"]);
    expect(host.events.at(-1)).not.toHaveProperty("waiting");
    expect(session.keptBy()).toEqual([]);
    await session.stop();
  });

  test("Esc stops a /compact, which shows nothing until it is over", async () => {
    const { session, query } = await claude(false);
    session.send("go", [], "m1");
    await query.waitForSent(1);
    query.push(mute(), sdk.text("a1", "all done"), sdk.result());
    await flush();
    session.send("/compact", [], "m2");
    await query.waitForSent(2);
    await session.interrupt();
    expect(query.calls).toEqual(["interrupt"]);
    await session.stop();
  });

  test("Esc stops the /compact a session starts with, once it is seen to run", async () => {
    const { session, query } = await claude(false);
    session.send("/compact", [], "m1");
    await query.waitForSent(1);
    // Whether this Claude Code announces its messages is not known yet: it may still be on its way.
    await session.interrupt();
    expect(query.calls).toEqual([]);
    query.push({ type: "system", subtype: "status", status: "compacting", session_id: "sess-1" } as SDKMessage);
    await flush();
    expect(query.calls).toEqual(["interrupt"]);
    await session.stop();
  });
});

const withdrawn = (host: FakeHost) =>
  host.events.filter((e) => e.type === "user_message_withdrawn").map((e) => (e as { message_id: string }).message_id);

describe("Claude: taking back a message sent mid-turn", () => {
  test("not read yet: the CLI drops it from its queue, and it is never reported read", async () => {
    const { session, host, query } = await claude();
    session.send("go");
    await query.waitForSent(1);
    query.push(sdk.init(), sdk.toolUse("a1", "t1", "Bash", { command: "sleep 5" }));
    await flush();
    session.send("oops, not this", [], "m1");
    await query.waitForSent(2);
    expect(await session.withdraw("m1")).toBe(true);
    expect(query.calls).toContain(`cancel:${query.sent[1]?.uuid}`);
    expect(withdrawn(host)).toEqual(["m1"]);
    query.push(sdk.toolResult("t1", "ok"), sdk.text("a2", "Done"));
    await flush();
    expect(delivered(host)).toEqual([]);
    await session.stop();
  });

  test("once read, or once the CLI took it in, it stays", async () => {
    const { session, host, query } = await claude();
    session.send("go");
    await query.waitForSent(1);
    query.push(sdk.init(), sdk.toolUse("a1", "t1", "Bash", { command: "sleep 5" }));
    await flush();
    session.send("read already", [], "m1");
    await flush();
    query.push(sdk.toolResult("t1", "ok"), sdk.text("a2", "Done"));
    await flush();
    expect(await session.withdraw("m1")).toBe(false);
    expect(query.calls.some((call) => call.startsWith("cancel:"))).toBe(false);

    session.send("folded meanwhile", [], "m2");
    await flush();
    query.takesInFirst = true;
    expect(await session.withdraw("m2")).toBe(false);
    expect(withdrawn(host)).toEqual([]);
    expect(delivered(host)).toEqual(["m1", "m2"]);
    await session.stop();
  });

  test("asked before Claude Code has it: refused, then taken back all the same, which is what is told", async () => {
    const { session, host, query } = await claude();
    session.send("go");
    await query.waitForSent(1);
    query.push(sdk.init(), sdk.toolUse("a1", "t1", "Bash", { command: "sleep 5" }));
    await flush();
    session.send("oops, not this", [], "m1");
    await query.waitForSent(2);
    const cancel = query.cancelAsyncMessage.bind(query);
    query.cancelAsyncMessage = async (uuid) => {
      setTimeout(() => void cancel(uuid), 5);
      return false;
    };
    expect(await session.withdraw("m1")).toBe(true);
    expect(withdrawn(host)).toEqual(["m1"]);
    await session.stop();
  });

  test("the session ending meanwhile, the answer still comes", async () => {
    const { session, host, query } = await claude();
    session.send("go");
    await query.waitForSent(1);
    query.push(sdk.init(), sdk.toolUse("a1", "t1", "Bash", { command: "sleep 5" }));
    await flush();
    session.send("oops, not this", [], "m1");
    await query.waitForSent(2);
    query.cancelAsyncMessage = async () => false;
    const answer = session.withdraw("m1");
    await flush();
    await session.stop();
    expect(await answer).toBe(false);
    expect(withdrawn(host)).toEqual([]);
  });
});

describe("Codex: when a message sent mid-turn is read", () => {
  test("once the steer is accepted, or the turn it starts", async () => {
    const host = new FakeHost();
    let server: FakeAppServer | undefined;
    const session = new CodexSession({ ...BASE, agent: "codex" }, host, {
      spawn: (options) => (server = new FakeAppServer(options)),
      resolveExecutable: () => "/usr/local/bin/codex",
      baseEnv: {},
      hookCommand: () => HOOK,
      initTimeoutMs: 500,
    });
    await session.start();
    session.send("go", [], "m1");
    await flush();
    expect(delivered(host)).toEqual(["m1"]);
    server?.push(codex.turnStarted("turn-1"));
    await flush();
    session.send("steer", [], "m2");
    await flush();
    expect(delivered(host)).toEqual(["m1", "m2"]);
    // A steer is read at once: there is nothing to take back.
    expect(await session.withdraw("m2")).toBe(false);
    await session.stop();
  });
});
