// What Codex's rollout files say of a thread that the app-server does not: one JSON object per line,
// `session_meta` first.

import { createReadStream } from "node:fs";
import type { JsonValue } from "../../protocol.ts";
import { LineSplitter } from "../../util/lines.ts";

/**
 * The `session_meta` payload a rollout begins with (the thread's id, instructions, dynamic tools…),
 * or undefined when its first line is another. Only that line is read.
 */
export async function readSessionMeta(path: string): Promise<{ [key: string]: JsonValue } | undefined> {
  const splitter = new LineSplitter();
  let first: string | undefined;
  for await (const chunk of createReadStream(path) as AsyncIterable<Buffer>) {
    splitter.push(chunk, (line) => {
      first ??= line;
    });
    if (first !== undefined) break;
  }
  const entry: unknown = JSON.parse(first ?? splitter.end());
  return isObject(entry) && entry.type === "session_meta" && isObject(entry.payload) ? entry.payload : undefined;
}

function isObject(value: unknown): value is { [key: string]: JsonValue } {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
