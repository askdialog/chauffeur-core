// What a chat says while Claude Code tries a request again: one line an outage, and none for an old one.

import type { SDKAPIRetryMessage } from "@anthropic-ai/claude-agent-sdk";

/** The try from which it is told, two seconds in: before, the next one most often gets through. */
const TOLD_FROM = 3;
/** Longer than the ten tries of a request: subagents cut with their agent have nothing new to say. */
const OUTAGE_MS = 200_000;
/** How long after a compaction Claude Code may still be sending the retries that the conversation kept. */
const KEPT_MS = 1_000;

const NEVER = { text: "", at: -Infinity };

export class ApiRetries {
  private compactedAt = -Infinity;
  private told = NEVER;

  constructor(private readonly now: () => number = Date.now) {}

  /**
   * A compaction ended. One that keeps the messages, as Jev's did up to 0.54.1, keeps the retries among them,
   * and Claude Code sends each again within milliseconds, days later, as if it had just failed.
   */
  compacted(): void {
    this.compactedAt = this.now();
    this.told = NEVER;
  }

  /** Claude answered the agent: what fails from now on is another outage. */
  answered(): void {
    this.told = NEVER;
  }

  /** What to say of a retry; undefined when it is no news. */
  notice(retry: SDKAPIRetryMessage): string | undefined {
    const now = this.now();
    if (now - this.compactedAt < KEPT_MS) return undefined;
    if (retry.attempt < TOLD_FROM && !retry.no_response) return undefined;
    const text = wording(retry);
    if (text === this.told.text && now - this.told.at < OUTAGE_MS) return undefined;
    this.told = { text, at: now };
    return text;
  }
}

function wording({ error, error_status: status, max_retries, no_response }: SDKAPIRetryMessage): string {
  if (no_response) return `Claude has not started to answer in ${Math.round(no_response.waited_ms / 1000)} s, asking again.`;
  const again = `trying again (up to ${max_retries} times).`;
  if (error === "overloaded") return `Claude is overloaded, ${again}`;
  if (error === "rate_limit") return `Claude's rate limit is reached, ${again}`;
  if (status === null) return `Can't reach Claude, ${again} Check your internet connection.`;
  return `Claude's servers answered with an error (${status}), ${again}`;
}
