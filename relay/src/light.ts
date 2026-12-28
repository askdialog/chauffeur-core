import type { EventEnvelope, JsonValue } from "@chauffeur/protocol";
import { ASK_USER_QUESTION, parseAnswers, PROPOSE_RUN_COMMAND_TOOL } from "../../app/src/lib/chat";

/** The conversation matches these calls with their card by what they say. */
const WHOLE_CALLS = new Set([ASK_USER_QUESTION, PROPOSE_RUN_COMMAND_TOOL]);

function shorten(value: string, limit: number) {
  if (value.length <= limit) return value;
  const end = /[\uD800-\uDBFF]/.test(value[limit - 1]) ? limit - 1 : limit;
  return value.slice(0, end) + "…";
}

/** A tool's row says one line of what it was given: a path or a command keeps its own, the text of a file does not follow. */
function preview(value: JsonValue): JsonValue {
  if (typeof value === "string") return shorten(value.split("\n", 1)[0], 200);
  if (Array.isArray(value)) return value.map(preview);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).map(([key, part]) => [key, preview(part)]));
}

/** The original stays on the Mac and can be requested by sequence number. */
export function lightEvent(envelope: EventEnvelope): EventEnvelope & { shortened?: true } {
  const scoped = envelope.event;
  if (envelope.seq == null || scoped.scope !== "chat") return envelope;
  const event = scoped.event;
  if (event.type === "tool_result") {
    const limit = event.is_error ? 1200 : 128;
    // The user's answers are read from there, and shown nowhere else.
    if (event.output.length <= limit || Object.keys(parseAnswers(event.output)).length) return envelope;
    const output = shorten(event.output, limit);
    return { ...envelope, shortened: true, event: { ...scoped, event: { ...event, output } } };
  }
  if (event.type === "tool_call" && !WHOLE_CALLS.has(event.name)) {
    const input = preview(event.input);
    if (JSON.stringify(input) !== JSON.stringify(event.input)) {
      return { ...envelope, shortened: true, event: { ...scoped, event: { ...event, input } } };
    }
  }
  return envelope;
}
