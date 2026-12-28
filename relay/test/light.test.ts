import { expect, test } from "bun:test";
import type { ChatEvent, EventEnvelope } from "@chauffeur/protocol";
import { emptyChatView, reduceChat } from "../../app/src/lib/chat";
import { lightEvent } from "../src/light";

function entry(event: ChatEvent, seq = 500): EventEnvelope {
  return { seq, ts: "2026-12-28T15:00:00Z", event: {
    scope: "chat", workspace_id: "w".repeat(36), chat_id: "c".repeat(36), event,
  } };
}

test("a page keeps the command and result images, leaving the full output on the Mac", () => {
  const tool_use_id = "t".repeat(36);
  const call = entry({ type: "tool_call", tool_use_id, name: "Bash", parent_tool_use_id: null,
    input: { command: "bun test\n" + "x".repeat(3000) } });
  const result = entry({ type: "tool_result", tool_use_id, output: "x".repeat(9000), is_error: false });
  const page = Array.from({ length: 100 }, () => [lightEvent(call), lightEvent(result)]).flat();
  expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThan(80000);
  expect(page[0]).toMatchObject({ seq: 500, shortened: true, event: { event: { input: { command: "bun test" } } } });
  expect(page[1]).toMatchObject({ seq: 500, shortened: true });
  const attachments = [{ file: "photo.png", media_type: "image/png", name: "photo.png", size: 12, path: "/photo.png" }];
  const error = entry({ type: "tool_result", tool_use_id, output: "x".repeat(9000), is_error: true, attachments });
  expect(lightEvent(error)).toMatchObject({ event: { event: { attachments, output: "x".repeat(1200) + "…" } } });
  expect(lightEvent({ ...error, seq: null })).not.toHaveProperty("shortened");
});

test("a path keeps its end and a command its first line, up to what a row can say", () => {
  const input = (value: Record<string, string>) => {
    const event = lightEvent(entry({ type: "tool_call", tool_use_id: "t", name: "Edit", parent_tool_use_id: null, input: value })).event;
    return event.scope === "chat" && event.event.type === "tool_call" ? event.event.input : null;
  };
  const file_path = `/home/me/${"folder/".repeat(20)}invoice.ts`;
  expect(input({ file_path, new_string: "const a = 1;\nconst b = 2;" })).toEqual({ file_path, new_string: "const a = 1;" });
  expect(input({ command: "y".repeat(500) })).toEqual({ command: "y".repeat(200) + "…" });
});

test("a light conversation still shows a long answer in its question, and a long command in its card alone", () => {
  const question = "Which delivery address?";
  const answer = "The second one, ".repeat(20);
  const questions = [{ question, header: "Address", multi_select: false, options: [] }];
  const proposal = { repo: "shop", command: "cp .env.example .env\nnpm run dev" };
  const view = ([
    { type: "tool_call", tool_use_id: "asks", name: "AskUserQuestion", input: { questions }, parent_tool_use_id: null },
    { type: "question", request_id: "1", questions },
    { type: "request_resolved", request_id: "1", outcome: "answered" },
    { type: "tool_result", tool_use_id: "asks", output: `Your questions have been answered: "${question}"="${answer}".`, is_error: false },
    { type: "permission_request", request_id: "2", tool_name: "mcp__chauffeur__propose_run_command", input: proposal, title: null },
    { type: "tool_call", tool_use_id: "runs", name: "mcp__chauffeur__propose_run_command", input: proposal, parent_tool_use_id: null },
  ] satisfies ChatEvent[]).map((event, index) => lightEvent(entry(event, index + 1))).reduce(reduceChat, emptyChatView);
  expect(view.items).toMatchObject([
    { kind: "tool", asked: true },
    { kind: "question", answers: { [question]: answer } },
    { kind: "permission", call: "runs" },
    { kind: "tool", asked: true },
  ]);
});
