import { describe, expect, test } from "bun:test";
import type { ChatEvent, EventEnvelope } from "@chauffeur/protocol";
import { buildChatView, type ChatItem, reduceChat } from "./chat";
import {
  liveItems,
  mergeConversation,
  panelStack,
  parseAgentResult,
  subagentSummary,
  targetToolUse,
  transcriptItems,
  waitingSubagents,
  withoutReport,
} from "./subagent";

let seq = 0;
function p(event: ChatEvent, ts = "2026-10-18T10:00:00Z"): EventEnvelope {
  seq += 1;
  return { seq, ts, event: { scope: "chat", workspace_id: "w", chat_id: "c", event } };
}
function e(event: ChatEvent): EventEnvelope {
  return { seq: null, ts: "2026-10-18T10:00:01Z", event: { scope: "chat", workspace_id: "w", chat_id: "c", event } };
}

const REPORT = "Lighthouses guide ships.";
const FOREGROUND_RESULT = `${REPORT}\nagentId: a1 (use SendMessage with to: 'a1', summary: '<5-10 word recap>' to continue this agent)\n<usage>subagent_tokens: 1200\ntool_uses: 2\nduration_ms: 4200</usage>`;

/** A chat where the agent ran a foreground subagent, as its events come. */
function chat(): EventEnvelope[] {
  return [
    p({ type: "turn_started" }),
    p({
      type: "tool_call",
      tool_use_id: "toolu_a",
      name: "Agent",
      input: { description: "Lighthouses", prompt: "Write one sentence", subagent_type: "general-purpose" },
      parent_tool_use_id: null,
    }),
    p({
      type: "task_started",
      task_id: "a1",
      kind: "subagent",
      description: "Lighthouses",
      subagent_type: "general-purpose",
      tool_use_id: "toolu_a",
      background: false,
      parent_task_id: null,
    }, "2026-10-18T10:00:00Z"),
    e({ type: "assistant_text", message_id: "m:0", text: "Thinking about lighthouses.", parent_tool_use_id: "toolu_a" }),
    p({ type: "tool_call", tool_use_id: "toolu_b", name: "Bash", input: { command: "echo hi" }, parent_tool_use_id: "toolu_a" }),
    p({ type: "tool_result", tool_use_id: "toolu_b", output: "hi", is_error: false }),
    // A nested subagent: its own steps are its own.
    p({ type: "tool_call", tool_use_id: "toolu_n", name: "Agent", input: { description: "Nested", prompt: "Look" }, parent_tool_use_id: "toolu_a" }),
    p({ type: "tool_call", tool_use_id: "toolu_nb", name: "Read", input: { file_path: "/w/x" }, parent_tool_use_id: "toolu_n" }),
    e({ type: "assistant_text", message_id: "m:1", text: REPORT, parent_tool_use_id: "toolu_a" }),
  ];
}

describe("a subagent's view", () => {
  test("live: its tool calls from the chat and its text, in the order they came", () => {
    const view = buildChatView(chat());
    const items = liveItems(view, "toolu_a");
    expect(items.map((i) => (i.kind === "tool" ? `tool:${i.name}` : `${i.kind}:${(i as { text: string }).text}`))).toEqual([
      "assistant:Thinking about lighthouses.",
      "tool:Bash",
      "tool:Agent",
      `assistant:${REPORT}`,
    ]);
    expect(items.every((i) => i.depth === 0)).toBe(true);
    // The nested subagent's view has its own steps.
    expect(liveItems(view, "toolu_n").map((i) => i.kind === "tool" && i.name)).toEqual(["Read"]);
  });

  test("while it runs: status, prompt, header, and the time it has run", () => {
    const view = buildChatView(chat());
    const now = Date.parse("2026-10-18T10:00:30Z");
    const summary = subagentSummary(view, { toolUseId: "toolu_a", agentId: null }, liveItems(view, "toolu_a"), now);
    expect(summary).toMatchObject({
      type: "general-purpose",
      description: "Lighthouses",
      prompt: "Write one sentence",
      status: "running",
      taskId: "a1",
      durationMs: 30_000,
      report: null,
      background: false,
    });
  });

  test("asked for in a message still being written: not started, nor timed, until its task or its first step", () => {
    const asked = [
      p({ type: "turn_started" }),
      p({ type: "tool_call", tool_use_id: "toolu_w", name: "Agent", input: { description: "Later", prompt: "Go" }, parent_tool_use_id: null }),
    ];
    const target = { toolUseId: "toolu_w", agentId: null };
    const at = (events: EventEnvelope[], before = asked) => {
      const view = buildChatView([...before, ...events]);
      const summary = subagentSummary(view, target, liveItems(view, "toolu_w"), Date.parse("2026-10-18T10:02:00Z"));
      expect(waitingSubagents(view)).toEqual(summary.status === "not started" ? ["toolu_w"] : []);
      return summary;
    };
    expect(at([])).toMatchObject({ status: "not started", durationMs: null, report: null, description: "Later", prompt: "Go" });
    const started: ChatEvent = { type: "task_started", task_id: "w1", kind: "subagent", description: "Later", subagent_type: "general-purpose", tool_use_id: "toolu_w", background: true, parent_task_id: null };
    expect(at([p(started, "2026-10-18T10:01:40Z")])).toMatchObject({ status: "running", durationMs: 20_000 });
    // An older Claude Code, or a subagent's own, may say nothing of the task.
    expect(at([p({ type: "tool_call", tool_use_id: "toolu_s", name: "Read", input: { file_path: "/w/x" }, parent_tool_use_id: "toolu_w" })]).status).toBe("running");
    expect(at([e({ type: "assistant_text", message_id: "m:0", text: "I look.", parent_tool_use_id: "toolu_w" })]).status).toBe("running");
    // Refused before it started.
    expect(at([p({ type: "tool_result", tool_use_id: "toolu_w", output: "Denied", is_error: true })]).status).toBe("failed");
    // A task of a kind this app does not know.
    expect(at([p({ ...started, kind: "other" })]).status).toBe("running");
    // Interrupted before it started: it never will, whatever the next turn does.
    const interrupted = p({ type: "turn_ended", outcome: "interrupted" } as unknown as ChatEvent);
    expect(at([interrupted]).status).toBe("stopped");
    const next = [interrupted, p({ type: "user_message", text: "Go on", queued: false }, "2026-10-18T10:01:00Z"), p({ type: "turn_started" }, "2026-10-18T10:01:01Z")];
    expect(at(next).status).toBe("stopped");
    // A background subagent's own, of which no task is told, may still be at work then.
    expect(at([...next, p({ type: "tool_call", tool_use_id: "toolu_s", name: "Read", input: { file_path: "/w/x" }, parent_tool_use_id: "toolu_w" }, "2026-10-18T10:01:02Z")]).status).toBe("running");
    // A chat read back from its last page may not say when its turn began: nothing is claimed.
    expect(at([p({ type: "status_changed", status: "working" } as unknown as ChatEvent)], asked.slice(1)).status).toBe("running");
  });

  test("once done: its report from the Agent call's result, how long and how many tools", () => {
    let view = buildChatView(chat());
    view = reduceChat(view, p({ type: "tool_result", tool_use_id: "toolu_a", output: FOREGROUND_RESULT, is_error: false }));
    view = reduceChat(view, p({ type: "task_ended", task_id: "a1", status: "completed", summary: null }));
    const conversation = liveItems(view, "toolu_a");
    const summary = subagentSummary(view, { toolUseId: "toolu_a", agentId: null }, conversation, Date.now());
    expect(summary).toMatchObject({ status: "completed", report: REPORT, durationMs: 4200, toolUses: 2 });
    // The report is shown once, not again as its last message.
    expect(withoutReport(conversation, summary.report).map((i) => i.kind)).toEqual(["assistant", "tool", "tool"]);
  });

  test("opened from the tasks bar by its agent id, it finds its Agent call", () => {
    const view = buildChatView(chat());
    expect(targetToolUse(view, { toolUseId: null, agentId: "a1" })).toBe("toolu_a");
    expect(targetToolUse(view, { toolUseId: null, agentId: "unknown" })).toBeNull();
  });

  test("a background subagent: its launch message is no report, its last message is", () => {
    let view = buildChatView([
      p({ type: "tool_call", tool_use_id: "toolu_bg", name: "Agent", input: { description: "Bg", prompt: "Go", run_in_background: true }, parent_tool_use_id: null }),
      p({ type: "tool_result", tool_use_id: "toolu_bg", output: "Async agent launched successfully.\nagentId: abg (internal ID - do not mention to user.)", is_error: false }),
    ]);
    const transcript = transcriptItems([{ type: "assistant_text", message_id: "x:0", text: "All done.", parent_tool_use_id: null }]);
    const summary = subagentSummary(view, { toolUseId: "toolu_bg", agentId: null }, transcript, Date.now());
    expect(summary).toMatchObject({ status: "completed", report: "All done.", background: true });
    view = reduceChat(view, p({ type: "turn_started" }));
    expect(parseAgentResult("Async agent launched successfully.\nagentId: abg (x)")).toEqual({ report: null, agentId: "abg", toolUses: null, durationMs: null });
  });

  test("resumed by a message: what answers the message is no report, its last message is", () => {
    let view = buildChatView([
      p({ type: "tool_call", tool_use_id: "toolu_send", name: "SendMessage", input: { to: "a1", message: "Go on" }, parent_tool_use_id: null }),
      p({ type: "task_started", task_id: "a1", kind: "subagent", description: "Follow-up questions", subagent_type: "fork", tool_use_id: "toolu_send", background: true, parent_task_id: null }),
      p({ type: "tool_result", tool_use_id: "toolu_send", output: '{"success":true,"message":"Resuming agent a1","resumedAgentId":"a1"}', is_error: false }),
    ]);
    const target = { toolUseId: "toolu_send", agentId: "a1" };
    expect(subagentSummary(view, target, [], Date.now())).toMatchObject({ status: "running", description: "Follow-up questions", report: null });
    view = reduceChat(view, p({ type: "task_ended", task_id: "a1", status: "completed", summary: null }));
    const transcript = transcriptItems([{ type: "assistant_text", message_id: "x:0", text: "18 of 18.", parent_tool_use_id: null }]);
    expect(subagentSummary(view, target, transcript, Date.now())).toMatchObject({ status: "completed", report: "18 of 18." });
  });

  test("an older chat without task events: done or failed by its result", () => {
    const view = buildChatView([
      p({ type: "tool_call", tool_use_id: "toolu_old", name: "Task", input: { description: "Old", prompt: "Go" }, parent_tool_use_id: null }),
      p({ type: "tool_result", tool_use_id: "toolu_old", output: "boom", is_error: true }),
    ]);
    expect(subagentSummary(view, { toolUseId: "toolu_old", agentId: null }, [], Date.now())).toMatchObject({ status: "failed", failed: true, report: "boom" });
    const unfinished = buildChatView([
      p({ type: "tool_call", tool_use_id: "toolu_u", name: "Agent", input: { prompt: "Go" }, parent_tool_use_id: null }),
    ]);
    expect(subagentSummary(unfinished, { toolUseId: "toolu_u", agentId: null }, [], Date.now()).status).toBe("stopped");
  });
});

describe("the transcript", () => {
  const events: ChatEvent[] = [
    { type: "thinking", message_id: "m:9", text: "Hmm." },
    { type: "assistant_text", message_id: "m:0", text: "Thinking about lighthouses.", parent_tool_use_id: null },
    { type: "tool_call", tool_use_id: "toolu_b", name: "Bash", input: { command: "echo hi" }, parent_tool_use_id: null },
  ];

  test("becomes items keyed apart from the chat's", () => {
    const items = transcriptItems(events);
    expect(items.map((i) => i.kind)).toEqual(["thinking", "assistant", "tool"]);
    expect(items.every((i) => i.key.startsWith("t-") && i.depth === 0)).toBe(true);
  });

  test("merges with what came live: no duplicates, live results and later steps added", () => {
    const view = buildChatView(chat());
    const merged = mergeConversation(transcriptItems(events), liveItems(view, "toolu_a"), 0);
    const labels = merged.map((i: ChatItem) => (i.kind === "tool" ? `tool:${i.toolUseId}:${i.result ? "done" : "pending"}` : `${i.kind}:${(i as { messageId: string }).messageId}`));
    expect(labels).toEqual(["thinking:m:9", "assistant:m:0", "tool:toolu_b:done", "tool:toolu_n:pending", "assistant:m:1"]);
    // Without a transcript (not found), the live view alone.
    expect(mergeConversation(null, liveItems(view, "toolu_a"), 0)).toHaveLength(4);
  });

  test("a compacted subagent's older steps stay above: its transcript starts at the compaction", () => {
    const step = (id: string): ChatEvent => ({ type: "tool_call", tool_use_id: id, name: "Bash", input: { command: id }, parent_tool_use_id: "toolu_long" });
    const says = (id: string, parent: string | null): ChatEvent => ({ type: "assistant_text", message_id: id, text: id, parent_tool_use_id: parent });
    const view = buildChatView([
      p({ type: "tool_call", tool_use_id: "toolu_long", name: "Agent", input: { description: "Long", prompt: "Go", run_in_background: true }, parent_tool_use_id: null }),
      p({ type: "task_started", task_id: "long", kind: "subagent", description: "Long", subagent_type: null, tool_use_id: "toolu_long", background: true, parent_task_id: null }),
      p(step("old-1")),
      e(says("old text", "toolu_long")),
      p(step("old-2")),
      p(step("kept")),
      e(says("kept text", "toolu_long")),
      p(step("since read")),
      p({ type: "task_ended", task_id: "long", status: "completed", summary: null }),
    ]);
    const { parent_tool_use_id: _, ...kept } = step("kept") as Extract<ChatEvent, { type: "tool_call" }>;
    const read = transcriptItems([{ ...kept, parent_tool_use_id: null }, says("kept text", null)]);
    const name = (item: ChatItem) => (item.kind === "tool" ? item.toolUseId : (item as { messageId: string }).messageId);
    const merged = mergeConversation(read, liveItems(view, "toolu_long"), 0);
    expect(merged.map(name)).toEqual(["old-1", "old text", "old-2", "kept", "kept text", "since read"]);
    // What it said last is its report, not something it said an hour earlier.
    const done = mergeConversation(read, liveItems(view, "toolu_long").slice(0, -1), 0);
    expect(subagentSummary(view, { toolUseId: "toolu_long", agentId: null }, done, Date.now()).report).toBe("kept text");
  });

  test("with no step in common, as after a reload, dates tell what came before the transcript was read", () => {
    const step = (id: string, ts: string) => p({ type: "tool_call", tool_use_id: id, name: "Bash", input: { command: id }, parent_tool_use_id: "toolu_long" }, ts);
    const view = buildChatView([
      p({ type: "tool_call", tool_use_id: "toolu_long", name: "Agent", input: { description: "Long", prompt: "Go" }, parent_tool_use_id: null }),
      step("old-1", "2026-10-18T10:00:00Z"),
      step("old-2", "2026-10-18T10:05:00Z"),
      step("since read", "2026-10-18T11:00:00Z"),
    ]);
    const read = transcriptItems([{ type: "assistant_text", message_id: "answer", text: "Done.", parent_tool_use_id: null }]);
    const merged = mergeConversation(read, liveItems(view, "toolu_long"), Date.parse("2026-10-18T10:30:00Z"));
    expect(merged.map((item) => (item.kind === "tool" ? item.toolUseId : (item as { messageId: string }).messageId))).toEqual(["old-1", "old-2", "answer", "since read"]);
  });
});

describe("an Agent call's result", () => {
  test("its report without the trailer for the main agent", () => {
    expect(parseAgentResult(FOREGROUND_RESULT)).toEqual({ report: REPORT, agentId: "a1", toolUses: 2, durationMs: 4200 });
    expect(parseAgentResult("[Subagent hand-back] PONG").report).toBe("PONG");
    expect(parseAgentResult("Fork started — processing in background").report).toBeNull();
  });

  test("handed back through SubagentHandback: the report is the call's message, the result only points to it", () => {
    const pointer = 'This agent\'s report was delivered to you as a message from "a84b4b71b9b5b3e0a" (its SubagentHandback call). Read it there; it is not repeated here.';
    expect(parseAgentResult(pointer)).toMatchObject({ report: null, agentId: "a84b4b71b9b5b3e0a" });
    const view = buildChatView([
      p({ type: "tool_call", tool_use_id: "toolu_h", name: "Agent", input: { description: "H", prompt: "Go" }, parent_tool_use_id: null }),
      p({ type: "tool_call", tool_use_id: "toolu_hb", name: "SubagentHandback", input: { message: "All three paragraphs written." }, parent_tool_use_id: "toolu_h" }),
      p({ type: "tool_result", tool_use_id: "toolu_h", output: pointer, is_error: false }),
    ]);
    const summary = subagentSummary(view, { toolUseId: "toolu_h", agentId: null }, liveItems(view, "toolu_h"), Date.now());
    expect(summary).toMatchObject({ status: "completed", report: "All three paragraphs written." });
  });

  test("resumed, it shows no report until it hands back anew", () => {
    // As the transcript's reader gives it: without the messages the subagent received.
    const handsBack = (message: string): ChatEvent => ({ type: "tool_call", tool_use_id: message, name: "SubagentHandback", input: { message }, parent_tool_use_id: null });
    const says = (text: string): ChatEvent => ({ type: "assistant_text", message_id: text, text, parent_tool_use_id: null });
    let view = buildChatView([
      p({ type: "tool_call", tool_use_id: "toolu_send", name: "SendMessage", input: { to: "a1", message: "Check the last file too" }, parent_tool_use_id: null }),
      p({ type: "task_started", task_id: "a1", kind: "subagent", description: "Review", subagent_type: "fork", tool_use_id: "toolu_send", background: true, parent_task_id: null }),
    ]);
    const report = (...events: ChatEvent[]) => subagentSummary(view, { toolUseId: "toolu_send", agentId: "a1" }, transcriptItems(events), Date.now()).report;
    const halfway = [handsBack("First report."), says("Reading the last file.")];
    expect(report(...halfway)).toBeNull();
    const working = view;
    view = reduceChat(working, p({ type: "task_ended", task_id: "a1", status: "stopped", summary: null }));
    expect(report(...halfway)).toBe("Reading the last file.");
    view = reduceChat(working, p({ type: "task_ended", task_id: "a1", status: "completed", summary: null }));
    // A closing word after the report does not replace it.
    expect(report(handsBack("First report."), says("Reading the last file."), handsBack("Second report."), says("Delivered."))).toBe("Second report.");
  });
});

describe("the panel", () => {
  const a = { toolUseId: "toolu_a", agentId: null };
  const n = { toolUseId: "toolu_n", agentId: null };
  const bar = { toolUseId: "toolu_x", agentId: "ax" };

  test("opens one, goes into a nested one and back, closes", () => {
    let stack = panelStack([], { type: "open", target: a });
    expect(stack).toEqual([a]);
    stack = panelStack(stack, { type: "push", target: n });
    expect(stack).toEqual([a, n]);
    expect(panelStack(stack, { type: "push", target: n })).toBe(stack);
    expect(panelStack(stack, { type: "back", index: 0 })).toEqual([a]);
    // Opening another from the chat or the tasks bar starts over.
    expect(panelStack(stack, { type: "open", target: bar })).toEqual([bar]);
    expect(panelStack(stack, { type: "close" })).toEqual([]);
  });
});
