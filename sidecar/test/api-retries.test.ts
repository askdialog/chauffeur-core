import { describe, expect, test } from "bun:test";
import type { SDKAPIRetryMessage, SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { ApiRetries } from "../src/agents/claude/api-retries.ts";
import { ClaudeEventMapper } from "../src/agents/claude/events.ts";

const DELAYS = [566, 1218, 2422, 4406, 8730, 16625, 38383, 36145, 36513, 36166];

function retry(attempt: number, fields: Partial<SDKAPIRetryMessage> = {}): SDKAPIRetryMessage {
  return {
    type: "system",
    subtype: "api_retry",
    attempt,
    max_retries: 10,
    retry_delay_ms: DELAYS[attempt - 1]!,
    error_status: null,
    error: "unknown",
    uuid: "00000000-0000-4000-8000-000000000000",
    session_id: "s",
    ...fields,
  };
}

/** What is told of `messages`, each sent once the wait the one before announced is over, from `at` on. */
function told(retries: ApiRetries, clock: { now: number }, messages: SDKAPIRetryMessage[]): string[] {
  return messages.flatMap((message) => {
    const text = retries.notice(message);
    clock.now += message.retry_delay_ms;
    return text ? [text] : [];
  });
}

function started() {
  const clock = { now: 1_000_000 };
  return { clock, retries: new ApiRetries(() => clock.now) };
}

const OUTAGE = DELAYS.map((_, index) => retry(index + 1));
const UNREACHABLE = "Can't reach Claude, trying again (up to 10 times). Check your internet connection.";

describe("what a chat says while Claude Code tries again", () => {
  test("an outage is one line, not one a try", () => {
    const { clock, retries } = started();
    expect(told(retries, clock, OUTAGE)).toEqual([UNREACHABLE]);
  });

  test("a blip that the second try settles says nothing", () => {
    const { clock, retries } = started();
    expect(told(retries, clock, OUTAGE.slice(0, 2))).toEqual([]);
  });

  test("the main agent and its subagents, cut together, say it once", () => {
    const { clock, retries } = started();
    expect(told(retries, clock, OUTAGE.slice(0, 5).flatMap((message) => [message, message, message]))).toEqual([UNREACHABLE]);
  });

  test("another outage, later, is told again", () => {
    const { clock, retries } = started();
    told(retries, clock, OUTAGE);
    clock.now += 10 * 60_000;
    expect(told(retries, clock, OUTAGE)).toEqual([UNREACHABLE]);
  });

  test("another outage, moments after an answer came, is told again", () => {
    const { clock, retries } = started();
    told(retries, clock, OUTAGE.slice(0, 4));
    retries.answered();
    clock.now += 30_000;
    expect(told(retries, clock, OUTAGE)).toEqual([UNREACHABLE]);
  });

  test("the main agent's answer is what tells one outage from the next", () => {
    const mapper = new ClaudeEventMapper();
    const start = (parent: string | null) => ({ type: "stream_event", parent_tool_use_id: parent, event: { type: "message_start", message: { id: "m", usage: {} } } });
    const lines = [retry(3), start("subagent"), retry(4), start(null), retry(3)].map((message) => mapper.map(message as unknown as SDKMessage).length);
    expect(lines).toEqual([1, 0, 0, 0, 1]);
  });

  test("the reason is said in words", () => {
    for (const [fields, text] of [
      [{ error_status: 529, error: "overloaded" }, "Claude is overloaded, trying again (up to 10 times)."],
      [{ error_status: 429, error: "rate_limit" }, "Claude's rate limit is reached, trying again (up to 10 times)."],
      [{ error_status: 502, error: "server_error" }, "Claude's servers answered with an error (502), trying again (up to 10 times)."],
      [{ error_status: 408, error: "unknown", max_retries: 3 }, "Claude's servers answered with an error (408), trying again (up to 3 times)."],
    ] as const) {
      expect(started().retries.notice(retry(3, fields))).toBe(text);
    }
  });

  test("a wait that was long already is told at once", () => {
    const waited = { no_response: { waited_ms: 90_400, retry_wait_ms: 90_000 }, max_retries: 1 };
    expect(started().retries.notice(retry(1, waited))).toBe("Claude has not started to answer in 90 s, asking again.");
  });
});

describe("the retries a compacted conversation kept", () => {
  test("are old news: none is told, however many Claude Code sends again", () => {
    const { retries } = started();
    retries.compacted();
    expect([...OUTAGE, ...OUTAGE].map((message) => retries.notice(message))).toEqual(Array(20).fill(undefined));
  });

  test("do not hide an outage that starts as the compaction ends", () => {
    const { clock, retries } = started();
    told(retries, clock, OUTAGE);
    retries.compacted();
    for (const message of OUTAGE) retries.notice(message);
    clock.now += 60;
    expect(told(retries, clock, OUTAGE)).toEqual([UNREACHABLE]);
  });

  test("leave nothing in the chat but the compaction", () => {
    const mapper = new ClaudeEventMapper();
    const boundary = { type: "system", subtype: "compact_boundary", compact_metadata: { trigger: "auto", pre_tokens: 785_407, post_tokens: 92_746 } };
    expect([boundary, ...OUTAGE].flatMap((message) => mapper.map(message as unknown as SDKMessage))).toEqual([
      { type: "notice", level: "info", message: "Conversation compacted: 785k tokens down to 93k" },
    ]);
  });
});
