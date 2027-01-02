import { expect, test } from "bun:test";
import { DirectiveStream, plainText } from "../src/agents/codex/directives.ts";
import { CodexEventMapper } from "../src/agents/codex/events.ts";

const marker = String.raw`::browser-complete{title="Read \"a}b{\""}`;
const title = 'Read "a}b{"';
const action = '::git-commit{cwd="/tmp"}';
const ids = { threadId: "t", turnId: "turn" };

test("only standalone directives outside Markdown code change at every split point", () => {
  const examples = [
    "::something-else{}", "    " + action, "Try " + action, action + " is an example",
    "`" + action + "`", "Before ``", action, "`` after", "````ts", action, "```", marker, "````",
    "~~~", action, "~~~",
  ].join("\n");
  const input = [examples, action, marker, '::browser-complete{title="unfinished}'].join("\n");
  const expected = [examples, title, '::browser-complete{title="unfinished}'].join("\n");
  expect(plainText(input)).toBe(expected);
  for (let i = 0; i <= input.length; i++) {
    const stream = new DirectiveStream();
    expect(stream.push(input.slice(0, i)) + stream.push(input.slice(i)) + stream.finish()).toBe(expected);
  }
});

test("several directives on one line change together, and stay when words follow them", () => {
  expect(plainText(`Done.\n${action} ::git-push{cwd="/tmp" branch="main"}\n${marker} ${action}`)).toBe(`Done.\n${title}`);
  for (const line of [`${action} ${marker} then`, `${action} ::something-else{}`, `${action} ::git-pu`]) expect(plainText(line)).toBe(line);
});

test("a lone backtick no longer hides the directives of the next paragraphs", () => {
  expect(plainText(`Quote it with \`.\n\n${marker}`)).toBe(`Quote it with \`.\n\n${title}`);
});

test("a fence after a lone backtick still opens a code block, and its end closes it", () => {
  const text = ["Quote ` here.", "```", "", action, "```", action, marker].join("\n");
  expect(plainText(text)).toBe(["Quote ` here.", "```", "", action, "```", title].join("\n"));
  expect(plainText(["```not a fence```", marker].join("\n"))).toBe(["```not a fence```", title].join("\n"));
  for (const bullet of ["- ~~~", "1. ~~~", "- * ~~~"]) {
    expect(plainText([bullet, "  " + action, "  ~~~", marker].join("\n"))).toBe([bullet, "  " + action, "  ~~~", title].join("\n"));
  }
});

test("a line of very many directives costs each delta its own share only", () => {
  const stream = new DirectiveStream();
  const text = `${action} `.repeat(600);
  let output = "";
  const started = performance.now();
  for (let i = 0; i < text.length; i += 4) output += stream.push(text.slice(i, i + 4));
  expect(output + stream.finish()).toBe("");
  expect(performance.now() - started).toBeLessThan(500);
  const endless = `::code-comment{title="${"word ".repeat(5000)}`;
  expect(plainText(endless)).toBe(endless);
});

test("a message of silent directives alone sends no blank text while it arrives", () => {
  const mapper = new CodexEventMapper();
  const text = `${action}\n\n::git-push{cwd="/tmp"}\n`;
  const push = (delta: string) => mapper.map({ method: "item/agentMessage/delta", params: { ...ids, itemId: "a", delta } });
  for (const char of text) expect(push(char)).toEqual([]);
  expect(push("Pushed")).toMatchObject([{ type: "text_delta", text: "\nPushed" }]);
});

test("deltas hold only possible directives and never show their syntax", () => {
  const mapper = new CodexEventMapper();
  const push = (delta: string) => mapper.map({ method: "item/agentMessage/delta", params: { ...ids, itemId: "a", delta } });
  expect(push("Hello")).toMatchObject([{ text: "Hello" }]);
  expect(push("\n:")).toMatchObject([{ text: "\n" }]);
  expect(push(":git-x")).toMatchObject([{ text: "::git-x" }]);
  expect(push("\n")).toMatchObject([{ text: "\n" }]);
  expect(push(action)).toEqual([]);
  expect(push(" means")).toMatchObject([{ text: action + " means" }]);
  expect(push("\n")).toMatchObject([{ text: "\n" }]);
  for (const char of action + "\n" + marker) expect(push(char)).toEqual([]);
  expect(push("\nMore")).toMatchObject([{ text: title + "\nMore" }]);
});

test("completed items without deltas retain review details and omit action-only messages", () => {
  const mapper = new CodexEventMapper();
  const complete = (text: string) => mapper.map({ method: "item/completed", params: {
    ...ids, completedAtMs: 1, item: { type: "agentMessage", id: "a", text, phase: null, delivery: null, memoryCitation: null, questions: null },
  } });
  expect(complete(action + "\n::archive-thread{}")).toEqual([]);
  expect(complete(marker)).toMatchObject([{ type: "assistant_text", text: title }]);
  expect(complete('::code-comment{title="Check" body="Fix {it}" file="src/a.ts" start=2 end="5"}'))
    .toMatchObject([{ text: "Check\nsrc/a.ts:2-5\nFix {it}" }]);
});

test("a subagent's message is translated before its status is serialized", () => {
  const events = new CodexEventMapper().map({ method: "item/completed", params: {
    ...ids, completedAtMs: 1, item: {
      type: "collabAgentToolCall", id: "c", tool: "wait", status: "completed", senderThreadId: "t",
      receiverThreadIds: ["s"], prompt: null, model: null, reasoningEffort: null,
      agentsStates: { s: { status: "completed", message: marker } },
    },
  } });
  expect(events.at(-1)).toMatchObject({ type: "tool_result", output: JSON.stringify({ s: { status: "completed", message: title } }) });
});
