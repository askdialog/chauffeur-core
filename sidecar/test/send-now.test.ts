import { afterEach, describe, expect, test } from "bun:test";
import type { CanUseTool, McpSdkServerConfigWithInstance, SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ClaudeSession } from "../src/agents/claude/session.ts";
import { DELEGATE_TOOL } from "../src/agents/delegate-tool.ts";
import type { SessionStartParams } from "../src/protocol.ts";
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

/** How long "Send now" waits here before it interrupts after all: more than a busy machine's pauses. */
const GRACE_MS = 150;
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const graceOver = (graceMs = GRACE_MS) => wait(graceMs + 20);

const open: ClaudeSession[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((session) => session.stop()));
});

/** A turn whose agent made `calls` (id → tool), then a message sent while it works. */
async function steered(
  calls: Record<string, string>,
  message: string | null = "where are we?",
  graceMs = GRACE_MS,
  init: SDKMessage = sdk.init(),
) {
  const host = new FakeHost();
  let fake: FakeQuery | undefined;
  const session = new ClaudeSession({ ...BASE, delegate: true }, host, {
    query: ({ prompt, options }) => (fake = new FakeQuery(prompt, options)),
    resolveExecutable: () => undefined,
    baseEnv: {},
    stopTimeoutMs: 200,
    sendNowGraceMs: graceMs,
  });
  open.push(session);
  await session.start();
  const query = fake as FakeQuery;
  session.send("go");
  await query.waitForSent(1);
  query.push(init, ...Object.entries(calls).map(([id, tool]) => sdk.toolUse("a1", id, tool, {})));
  await flush();
  if (message !== null) session.send(message, [], "m1");
  await flush();
  return { session, host, query };
}

/** The stream says a reply begins, which Claude Code still writes until told otherwise: it takes no message in. */
const begins = (reply: string): SDKMessage =>
  ({ type: "stream_event", parent_tool_use_id: null, event: { type: "message_start", message: { id: reply, usage: {} } } }) as unknown as SDKMessage;

const ends = { type: "stream_event", parent_tool_use_id: null, event: { type: "message_stop" } } as unknown as SDKMessage;

/** Claude Code registers the task of a call: from now on it can be moved. */
function registered(query: FakeQuery, toolUseId: string, fields: Record<string, unknown> = {}): SDKMessage {
  query.foreground.add(toolUseId);
  return {
    type: "system",
    subtype: "task_started",
    task_id: `task-${toolUseId}`,
    description: "Run the test suite",
    task_type: "local_bash",
    is_backgrounded: false,
    tool_use_id: toolUseId,
    uuid: "u",
    session_id: "s",
    ...fields,
  } as unknown as SDKMessage;
}

const moved = (toolUseId: string): SDKMessage =>
  ({ type: "system", subtype: "task_updated", task_id: `task-${toolUseId}`, patch: { is_backgrounded: true }, uuid: "u", session_id: "s" }) as unknown as SDKMessage;

/** Claude Code answers each move only when told to: `refuse(0)` refuses the first one asked. */
function slowMoves(query: FakeQuery) {
  const refusals: ((error: Error) => void)[] = [];
  query.backgroundTasks = (toolUseId) => {
    query.calls.push(`background:${toolUseId}`);
    return new Promise((_, reject) => refusals.push(reject));
  };
  return {
    refuse: async (asked: number) => {
      refusals[asked]?.(new Error("Background tasks are disabled in this session."));
      await flush();
    },
  };
}

/** Claude Code answers an interruption asked for a message only when told to. */
function slowAnswers(query: FakeQuery) {
  const answers: ((answer: string) => void)[] = [];
  query.sendQueuedNow = (uuid) => {
    query.interruptedFor.push(uuid);
    return new Promise((resolve) => answers.push(resolve));
  };
  return {
    answer: async (asked: number, answer: string) => {
      answers[asked]?.(answer);
      await flush();
    },
  };
}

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

const delivered = (host: FakeHost) => host.events.flatMap((event) => (event.type === "user_message_delivered" ? [event.message_id] : []));
const moves = (query: FakeQuery) => query.calls.filter((call) => call.startsWith("background:"));
const interrupts = (query: FakeQuery) => query.calls.filter((call) => call === "interrupt").length;
const outcomes = (host: FakeHost) => host.events.flatMap((event) => (event.type === "turn_ended" ? [event.outcome] : []));

describe("Send now, with a call that can go on in the background", () => {
  test("a running command moves there, its turn goes on and reads the message", async () => {
    const { session, host, query } = await steered({ t1: "Bash" });
    query.push(registered(query, "t1"));
    await flush();
    await session.sendNow();
    await flush();
    expect(moves(query)).toEqual(["background:t1"]);
    query.push(moved("t1"), sdk.toolResult("t1", "Command was manually backgrounded by user with ID: task-t1"), sdk.text("a2", "30 of 65"));
    await flush();
    expect(delivered(host)).toEqual(["m1"]);
    await graceOver();
    expect(interrupts(query)).toBe(0);
    expect(host.types()).not.toContain("turn_ended");
    // It shows among the running tasks, which can be stopped.
    expect(host.events).toContainEqual(expect.objectContaining({ type: "task_started", task_id: "task-t1", kind: "command", background: true }));
    await session.stopTask("task-t1");
    expect(query.calls).toContain("stopTask:task-t1");
  });

  test("a command just started moves once Claude Code has registered it", async () => {
    const { session, query } = await steered({ t1: "Bash" });
    await session.sendNow();
    await flush();
    expect(interrupts(query)).toBe(0);
    query.push(registered(query, "t1"));
    await flush();
    expect(moves(query)).toEqual(["background:t1", "background:t1"]);
    query.push(moved("t1"), sdk.toolResult("t1", "backgrounded"));
    await graceOver();
    expect(interrupts(query)).toBe(0);
  });

  test("a command that ends by itself meanwhile leaves the turn alone, however long the reply takes to come", async () => {
    const { session, host, query } = await steered({ t1: "Bash" });
    await session.sendNow();
    query.push(sdk.toolResult("t1", "ok"));
    await graceOver();
    expect(interrupts(query)).toBe(0);
    query.push(sdk.text("a2", "30 of 65"));
    await flush();
    expect(delivered(host)).toEqual(["m1"]);
  });

  test("a call the same reply makes after it moves too, until the message is read", async () => {
    const { session, host, query } = await steered({ t1: "Bash" });
    await session.sendNow();
    // The first call's result comes while the agent still writes the next one.
    query.push(begins("a1"), sdk.toolResult("t1", "ok"), sdk.toolUse("a1", "t2", "Bash", {}), ends, registered(query, "t2"));
    await flush();
    expect(delivered(host)).toEqual([]);
    expect(moves(query)).toContain("background:t2");
    query.push(moved("t2"), sdk.toolResult("t2", "backgrounded"), sdk.toolUse("a2", "t3", "Bash", {}), registered(query, "t3"));
    await graceOver();
    expect(delivered(host)).toEqual(["m1"]);
    expect(moves(query)).not.toContain("background:t3");
    expect(interrupts(query)).toBe(0);
  });

  test("a subagent the turn waits for moves; the command of a background one is left alone", async () => {
    const { session, query } = await steered({ t1: "Agent" });
    query.push(
      registered(query, "t1", { task_type: "local_agent", subagent_type: "general-purpose" }),
      { ...sdk.toolUse("s1", "t9", "Bash", { command: "make" }), parent_tool_use_id: "t0" } as SDKMessage,
      registered(query, "t9", { parent_task_id: "task-t0" }),
    );
    await flush();
    await session.sendNow();
    query.push(registered(query, "t8", { parent_task_id: "task-t0" }));
    await flush();
    expect(moves(query)).toEqual(["background:t1"]);
    expect(interrupts(query)).toBe(0);
  });

  test("a second click changes nothing", async () => {
    const { session, query } = await steered({ t1: "Bash" });
    query.push(registered(query, "t1"));
    await flush();
    await Promise.all([session.sendNow(), session.sendNow()]);
    await flush();
    expect(moves(query)).toEqual(["background:t1"]);
    expect(interrupts(query)).toBe(0);
  });

  test("beside a call that cannot move, the turn is interrupted once the wait is over, the command left running", async () => {
    const { session, host, query } = await steered({ t1: "Bash", t2: "mcp__linear__list_issues" });
    query.push(registered(query, "t1"));
    await flush();
    await session.sendNow();
    query.push(moved("t1"), sdk.toolResult("t1", "backgrounded"));
    await flush();
    expect(interrupts(query)).toBe(0);
    await graceOver();
    expect(interrupts(query)).toBe(1);
    query.push(sdk.result({ subtype: "error_during_execution", is_error: true, queued_turn_count: 1 }), sdk.text("a2", "30 of 65"));
    await flush();
    expect(host.events).toContainEqual(expect.objectContaining({ type: "turn_ended", outcome: "interrupted" }));
    expect(delivered(host)).toEqual(["m1"]);
    expect(host.types()).not.toContain("task_ended");
  });

  test("the wait counts from the first click: a call made since has what is left of it, whatever ended meanwhile", async () => {
    const { session, query } = await steered({ t1: "Bash" }, undefined, 300);
    await session.sendNow();
    await wait(150);
    // Another command of the same reply, not registered yet: a second click must not give it longer.
    query.push(begins("a1"), sdk.toolResult("t1", "ok"), sdk.toolUse("a1", "t2", "Bash", {}));
    await flush();
    await session.sendNow();
    expect(interrupts(query)).toBe(0);
    await wait(200);
    expect(interrupts(query)).toBe(1);
  });

  test("Claude Code refusing to move a command that has ended since leaves the answer alone", async () => {
    const { session, host, query } = await steered({ t1: "Bash" });
    const { refuse } = slowMoves(query);
    await session.sendNow();
    query.push(sdk.toolResult("t1", "ok"));
    await flush();
    await refuse(0);
    query.push(sdk.text("a2", "30 of 65"));
    await flush();
    expect(interrupts(query)).toBe(0);
    expect(delivered(host)).toEqual(["m1"]);
  });

  test("a refusal counts for the messages it was asked for, not for those sent since", async () => {
    const { session, query } = await steered({ t1: "Bash" });
    const { refuse } = slowMoves(query);
    await session.sendNow();
    await session.withdraw("m1");
    session.send("and this", [], "m2");
    await wait(5);
    await session.sendNow();
    expect(moves(query)).toEqual(["background:t1", "background:t1"]);
    await refuse(0);
    expect(interrupts(query)).toBe(0);
    await refuse(1);
    expect(interrupts(query)).toBe(1);
  });

  test("a message taken back meanwhile calls the interruption off", async () => {
    const { session, query } = await steered({ t1: "Bash" });
    await session.sendNow();
    expect(await session.withdraw("m1")).toBe(true);
    await graceOver();
    expect(interrupts(query)).toBe(0);
  });

  test("Esc meanwhile interrupts, once", async () => {
    const { session, query } = await steered({ t1: "Bash" });
    await session.sendNow();
    await session.interrupt();
    expect(interrupts(query)).toBe(1);
    query.push(sdk.result({ queued_turn_count: 1 }), sdk.toolUse("a2", "t2", "Bash", {}));
    await graceOver();
    expect(interrupts(query)).toBe(1);
  });

  test("a session that ends meanwhile interrupts nothing", async () => {
    const { session, query } = await steered({ t1: "Bash" });
    await session.sendNow();
    await session.stop();
    await graceOver();
    expect(interrupts(query)).toBe(0);
  });
});

describe("Send now, behind a delegated chat", () => {
  /** Claude Code runs a `delegate` call of the session; resolves with what the call returns. */
  async function delegate(query: FakeQuery, toolUseId: string): Promise<string> {
    const server = query.options.mcpServers?.chauffeur as McpSdkServerConfigWithInstance;
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await server.instance.connect(serverSide);
    const client = new Client({ name: "test", version: "1" });
    await client.connect(clientSide);
    const result = await client.callTool({ name: "delegate", arguments: { prompt: "Review the diff" }, _meta: { "claudecode/toolUseId": toolUseId } });
    return (result.content as Array<{ text: string }>)[0]?.text ?? "";
  }
  const works = "The delegated chat sub-1 works on: its answer will come to you as a new message.";

  test("its call returns, the chat working on, and the turn goes on", async () => {
    const { session, host, query } = await steered({ t1: DELEGATE_TOOL });
    const call = delegate(query, "t1");
    while (host.delegated.length === 0) await flush();
    await session.sendNow();
    expect(await call).toBe(works);
    expect(host.detached).toEqual(["sub-1"]);
    expect(host.stopped).toEqual([]);
    query.push(sdk.toolResult("t1", works), sdk.text("a2", "30 of 65"));
    await graceOver();
    expect(delivered(host)).toEqual(["m1"]);
    expect(moves(query)).toEqual([]);
    expect(interrupts(query)).toBe(0);
  });

  test("a call that begins only once the command before it has moved returns too", async () => {
    const { session, query } = await steered({ t1: "Bash", t2: DELEGATE_TOOL }, undefined, 300);
    query.push(registered(query, "t1"));
    await flush();
    await session.sendNow();
    query.push(moved("t1"), sdk.toolResult("t1", "backgrounded"));
    await flush();
    expect(await delegate(query, "t2")).toBe(works);
    query.push(sdk.toolResult("t2", works));
    await graceOver(300);
    expect(interrupts(query)).toBe(0);
  });

  test("a background subagent keeps waiting for its own", async () => {
    const { session, host, query } = await steered({ t1: "Bash" });
    const call = delegate(query, "t9");
    while (host.delegated.length === 0) await flush();
    await session.sendNow();
    await flush();
    expect(host.detached).toEqual([]);
    host.answerFor("sub-1");
    expect(await call).toContain("LGTM");
  });
});

describe("Send now, with nothing that can go on in the background", () => {
  test("a reply being written, or a call Claude Code cannot move, is interrupted at once", async () => {
    const turns: Record<string, string>[] = [{}, { t1: "Read" }, { t1: "WebFetch" }, { t1: "mcp__linear__list_issues" }];
    for (const calls of turns) {
      const { session, query } = await steered(calls);
      await session.sendNow();
      expect(moves(query)).toEqual([]);
      expect(interrupts(query)).toBe(1);
    }
  });

  test("several clicks, or Esc, interrupt a turn once: the next interruption would hit the turn that runs the messages", async () => {
    for (const calls of [{}, { t1: "WebFetch" }] as Record<string, string>[]) {
      const { session, query } = await steered(calls);
      await Promise.all([session.sendNow(), session.sendNow()]);
      await session.sendNow();
      await session.interrupt();
      expect(interrupts(query)).toBe(1);
      query.push(sdk.result({ subtype: "error_during_execution", is_error: true }), sdk.text("a2", "30 of 65"));
      await flush();
      await session.interrupt();
      expect(interrupts(query)).toBe(2);
    }
  });

  test("a Claude Code that cannot interrupt for a message alone is left to its call: only Esc stops it", async () => {
    const { session, host, query } = await steered({ t1: "WebFetch" }, undefined, GRACE_MS, sdk.init("sess-1", "claude-haiku-4-5-20251001", ["msg_lifecycle_v1"]));
    await session.sendNow();
    await graceOver();
    expect(query.calls).toEqual([]);
    expect(query.interruptedFor).toEqual([]);
    query.push(sdk.toolResult("t1", "ok"));
    await flush();
    expect(delivered(host)).toEqual(["m1"]);
    await session.interrupt();
    expect(interrupts(query)).toBe(1);
  });

  test("a Claude Code whose answer is not clear is not asked again, nor interrupted otherwise", async () => {
    const { session, host, query } = await steered({ t1: "WebFetch" });
    query.sendQueuedNow = async (uuid) => void query.interruptedFor.push(uuid);
    await session.sendNow();
    await session.sendNow();
    await graceOver();
    expect(query.interruptedFor).toHaveLength(1);
    expect(interrupts(query)).toBe(0);
    query.push(sdk.toolResult("t1", "ok"));
    await flush();
    expect(delivered(host)).toEqual(["m1"]);
  });

  test("an interruption that failed can be asked again", async () => {
    const { session, host, query } = await steered({ t1: "WebFetch" });
    query.interruptError = new Error("the stream is closed");
    await expect(session.sendNow()).rejects.toThrow("interrupt failed: the stream is closed");
    query.interruptError = undefined;
    await session.sendNow();
    expect(interrupts(query)).toBe(2);

    query.push(sdk.result({ queued_turn_count: 1 }), sdk.text("a2", "30 of 65"));
    await flush();
    query.interruptError = new Error("the stream is closed");
    await expect(session.interrupt()).rejects.toThrow("interrupt failed");
    query.push(sdk.result());
    await flush();
    expect(outcomes(host)).toEqual(["interrupted", "success"]);
  });

  test("a turn stays interrupted while its context is read, and the next one can be interrupted", async () => {
    const { session, host, query } = await steered({ t1: "WebFetch" });
    await session.interrupt();
    const go = slowContext(query);
    query.push(sdk.result({ subtype: "error_during_execution", is_error: true, queued_turn_count: 1 }));
    await flush();
    await session.interrupt();
    expect(interrupts(query)).toBe(1);
    await go();
    expect(outcomes(host)).toEqual(["interrupted"]);
    expect(host.types().slice(-2)).toEqual(["turn_started", "user_message_delivered"]);
    await session.interrupt();
    expect(interrupts(query)).toBe(2);
  });

  test("a command waiting for the user's permission is interrupted at once, its request withdrawn", async () => {
    const { session, host, query } = await steered({ t1: "Bash" });
    const decision = (query.options.canUseTool as CanUseTool)("Bash", { command: "make" }, { signal: new AbortController().signal, toolUseID: "t1", requestId: "r" });
    await flush();
    await session.sendNow();
    expect(await decision).toMatchObject({ behavior: "deny" });
    expect(host.events).toContainEqual(expect.objectContaining({ type: "request_resolved", outcome: "cancelled" }));
    expect(interrupts(query)).toBe(1);
  });

  test("a subagent waiting for the user moves with its request, which stays open", async () => {
    const { session, host, query } = await steered({ t1: "Agent" });
    query.push(registered(query, "t1", { task_type: "local_agent" }));
    await flush();
    void (query.options.canUseTool as CanUseTool)("Bash", { command: "make" }, { signal: new AbortController().signal, toolUseID: "t9", requestId: "r", agentID: "task-t1" });
    await flush();
    await session.sendNow();
    await flush();
    expect(moves(query)).toEqual(["background:t1"]);
    expect(interrupts(query)).toBe(0);
    expect(host.types()).not.toContain("request_resolved");
  });

  test("an older Claude Code, or one without background tasks, is interrupted at once", async () => {
    const without = await steered({ t1: "Bash" });
    (without.query as { backgroundTasks?: unknown }).backgroundTasks = undefined;
    await without.session.sendNow();
    await flush();
    expect(interrupts(without.query)).toBe(1);

    const refusing = await steered({ t1: "Bash", t2: "Bash" });
    refusing.query.backgroundTasksError = new Error("Unsupported control request subtype: background_tasks");
    await refusing.session.sendNow();
    await flush();
    expect(interrupts(refusing.query)).toBe(1);
  });
});

describe("Send now on a message the agent reads already", () => {
  test("is about to answer: its turn is left alone", async () => {
    const { session, query } = await steered({ t1: "Bash" });
    // The agent has its results, with the message; its reply has not begun.
    query.push(sdk.toolResult("t1", "ok"));
    await flush();
    await session.sendNow();
    await graceOver();
    expect(interrupts(query)).toBe(0);
  });

  test("asked for a message that came after it too, lets that answer go on, then moves what it calls", async () => {
    const { session, host, query } = await steered({ t1: "Bash" });
    query.push(sdk.toolResult("t1", "ok"));
    await flush();
    session.send("and this", [], "m2");
    await session.sendNow();
    query.push(sdk.text("a2", "30 of 65"));
    await flush();
    expect(delivered(host)).toEqual(["m1"]);
    query.push(sdk.toolUse("a2", "t2", "Bash", {}), registered(query, "t2"));
    await flush();
    expect(moves(query)).toContain("background:t2");
    query.push(moved("t2"), sdk.toolResult("t2", "backgrounded"), sdk.text("a3", "And this"));
    await graceOver();
    expect(delivered(host)).toEqual(["m1", "m2"]);
    expect(interrupts(query)).toBe(0);
  });

  test("that answer is cut at the later message's own deadline, were it only writing", async () => {
    const { session, host, query } = await steered({ t1: "Bash" });
    query.push(sdk.toolResult("t1", "ok"));
    await flush();
    session.send("and this", [], "m2");
    await session.sendNow();
    query.push(sdk.text("a2", "30 of 65, and here is the whole story"));
    await flush();
    expect(delivered(host)).toEqual(["m1"]);
    expect(interrupts(query)).toBe(0);
    await graceOver();
    expect(interrupts(query)).toBe(1);
    query.push(sdk.result({ subtype: "error_during_execution", is_error: true, queued_turn_count: 1 }), sdk.text("a3", "And this"));
    await flush();
    expect(delivered(host)).toEqual(["m1", "m2"]);
  });

  test("an answer that is late to begin is not cut before it does", async () => {
    const { session, host, query } = await steered({ t1: "Bash" });
    query.push(sdk.toolResult("t1", "ok"));
    await flush();
    session.send("and this", [], "m2");
    await session.sendNow();
    await graceOver();
    expect(interrupts(query)).toBe(0);
    query.push(sdk.text("a2", "30 of 65"));
    await wait(20);
    expect(delivered(host)).toEqual(["m1"]);
    expect(interrupts(query)).toBe(1);
  });

  test("not by a reply that goes on after a quick call's result: it is interrupted at once", async () => {
    const { session, host, query } = await steered({});
    query.push(begins("a1"), sdk.toolUse("a1", "t1", "Read", {}), sdk.toolResult("t1", "ok"));
    await flush();
    expect(delivered(host)).toEqual([]);
    await session.sendNow();
    expect(interrupts(query)).toBe(1);
  });

  test("a message sent since, for which it was not asked, waits its turn", async () => {
    const { session, host, query } = await steered({ t1: "Bash" });
    await session.sendNow();
    query.push(sdk.toolResult("t1", "ok"));
    await flush();
    session.send("no hurry", [], "m2");
    query.push(sdk.text("a2", "30 of 65"), sdk.toolUse("a2", "t2", "WebFetch", {}));
    await graceOver();
    expect(delivered(host)).toEqual(["m1"]);
    expect(interrupts(query)).toBe(0);
  });

  test("was taken in as it was asked for: it keeps its answer", async () => {
    const { session, host, query } = await steered({});
    query.takesInFirst = true;
    await session.sendNow();
    await graceOver();
    expect(query.interruptedFor).toHaveLength(1);
    expect(interrupts(query)).toBe(0);
    expect(delivered(host)).toEqual(["m1"]);
    expect(host.types()).not.toContain("turn_ended");
  });

  test("was taken in by its deadline: it keeps its answer too", async () => {
    const { session, host, query } = await steered({ t1: "Bash" });
    query.push(sdk.toolResult("t1", "ok"));
    await flush();
    session.send("and this", [], "m2");
    await session.sendNow();
    query.push(sdk.text("a2", "30 of 65"));
    await flush();
    query.takesInFirst = true;
    await graceOver();
    expect(interrupts(query)).toBe(0);
    expect(delivered(host)).toEqual(["m1", "m2"]);
  });

  test("was taken in: Esc asked at the same moment still ends the turn", async () => {
    const { session, query } = await steered({});
    query.takesInFirst = true;
    await Promise.all([session.sendNow(), session.interrupt()]);
    expect(interrupts(query)).toBe(1);
  });

  test("has answered, or waits for nothing: its turn is left alone", async () => {
    const { session, query } = await steered({ t1: "Bash" });
    query.push(sdk.toolResult("t1", "ok"), sdk.text("a2", "30 of 65"));
    await flush();
    await session.sendNow();
    expect(interrupts(query)).toBe(0);
    const none = await steered({ t1: "Bash" }, null);
    await none.session.sendNow();
    expect(none.query.calls).toEqual([]);
  });

  test("a background subagent's result is not the agent reading: its reply is interrupted", async () => {
    const { session, host, query } = await steered({});
    query.push({ ...sdk.toolResult("t9", "ok"), parent_tool_use_id: "t0" } as SDKMessage, sdk.text("a1", "still writing"));
    await flush();
    expect(delivered(host)).toEqual([]);
    await session.sendNow();
    expect(interrupts(query)).toBe(1);
  });
});

describe("an interruption is for the turn it was asked in", () => {
  test("answered once that turn has ended by itself, it interrupts nothing more, Esc included", async () => {
    const { session, host, query } = await steered({ t1: "WebFetch" });
    const { answer } = slowAnswers(query);
    const asked = Promise.all([session.sendNow(), session.interrupt()]);
    await flush();
    query.push(sdk.result({ terminal_reason: "completed", queued_turn_count: 1 }), sdk.text("a2", "30 of 65"));
    await flush();
    await answer(0, "nothing_waiting");
    await asked;
    expect(interrupts(query)).toBe(0);
    // It ended by itself, whatever was asked: the chat's queue goes on.
    expect(outcomes(host)).toEqual(["success"]);
    expect(delivered(host)).toEqual(["m1"]);
  });

  test("Esc as the turn ends leaves alone the one that answers the message", async () => {
    const { session, host, query } = await steered({});
    // Claude Code has ended the turn and runs the message: the session is still to hear of it.
    query.push(sdk.result({ terminal_reason: "completed" }));
    await session.interrupt();
    await flush();
    expect(interrupts(query)).toBe(0);
    expect(outcomes(host)).toEqual(["success"]);
    query.push(sdk.text("a2", "30 of 65"));
    await flush();
    await session.interrupt();
    expect(interrupts(query)).toBe(1);
  });

  test("Esc right after the message that starts the turn waits for Claude Code to run it", async () => {
    const { session, query } = await steered({}, null);
    query.push(sdk.result());
    await flush();
    query.stopsReading();
    session.send("go on", [], "m1");
    await flush();
    await session.interrupt();
    query.readsOn();
    await flush();
    expect(query.calls).toEqual(["interrupt"]);
  });

  test("Esc again, the turn going on, is asked again", async () => {
    const { session, query } = await steered({ t1: "WebFetch" }, null);
    await session.interrupt();
    await session.interrupt();
    expect(interrupts(query)).toBe(2);
  });

  test("a message sent a moment ago is waited for before Claude Code is asked about it", async () => {
    const { session, query } = await steered({ t1: "WebFetch" }, null);
    query.stopsReading();
    session.send("where are we?", [], "m1");
    const asked = session.sendNow();
    await flush();
    expect(query.interruptedFor).toEqual([]);
    query.readsOn();
    await asked;
    expect(query.interruptedFor).toHaveLength(1);
    expect(interrupts(query)).toBe(1);
  });
});

describe("Send now while the context of a turn that has ended is read", () => {
  test("a message sent then starts the next turn once this one ends: nothing interrupts it", async () => {
    const { session, host, query } = await steered({}, null);
    const go = slowContext(query);
    query.push(sdk.result());
    await flush();
    session.send("and this", [], "m1");
    await session.sendNow();
    await session.interrupt();
    await go();
    expect(interrupts(query)).toBe(0);
    expect(host.types().slice(-3)).toEqual(["turn_ended", "turn_started", "user_message_delivered"]);
    expect(query.sent.map((message) => message.message.content)).toEqual(["go", "and this"]);
    query.push(sdk.text("a2", "on it"));
    await graceOver();
    expect(interrupts(query)).toBe(0);
    await session.interrupt();
    expect(interrupts(query)).toBe(1);
  });

  test("a second one steers that turn, whose call moves for it; one taken back is never read", async () => {
    const { session, host, query } = await steered({}, null);
    const go = slowContext(query);
    query.push(sdk.result());
    await flush();
    session.send("and this", [], "m1");
    session.send("no, not that", [], "m2");
    session.send("and that", [], "m3");
    await session.sendNow();
    expect(await session.withdraw("m2")).toBe(true);
    await go();
    expect(delivered(host)).toEqual(["m1"]);
    query.push(sdk.toolUse("a2", "t2", "Bash", {}), registered(query, "t2"));
    await flush();
    expect(moves(query)).toContain("background:t2");
    query.push(moved("t2"), sdk.toolResult("t2", "backgrounded"), sdk.text("a3", "And that"));
    await flush();
    expect(delivered(host)).toEqual(["m1", "m3"]);
    expect(interrupts(query)).toBe(0);
  });

  test("behind a message that runs as the next turn, it steers that turn too", async () => {
    const { session, host, query } = await steered({});
    const go = slowContext(query);
    query.push(sdk.result({ queued_turn_count: 1 }));
    await flush();
    session.send("and this", [], "m2");
    await session.sendNow();
    await go();
    expect(host.types().slice(-3)).toEqual(["turn_ended", "turn_started", "user_message_delivered"]);
    query.push(sdk.toolUse("a2", "t2", "WebFetch", {}));
    await flush();
    expect(delivered(host)).toEqual(["m1"]);
    await graceOver();
    expect(interrupts(query)).toBe(1);
  });

  test("it is for the messages that waited then: one sent after the click waits its turn", async () => {
    const { session, host, query } = await steered({}, null);
    const go = slowContext(query);
    query.push(sdk.result());
    await flush();
    session.send("and this", [], "m1");
    await session.sendNow();
    session.send("no hurry", [], "m2");
    await go();
    query.push(sdk.toolUse("a2", "t2", "WebFetch", {}));
    await flush();
    expect(delivered(host)).toEqual(["m1"]);
    await graceOver();
    expect(query.interruptedFor).toEqual([]);
    expect(interrupts(query)).toBe(0);
  });
});
