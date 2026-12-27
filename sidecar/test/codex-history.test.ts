import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readThreadHistory, type ResponseItem } from "./support/codex-history.ts";

const root = mkdtempSync(join(tmpdir(), "codex-history-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const user = (text: string): ResponseItem => ({ type: "message", role: "user", content: [{ type: "input_text", text }] });
const assistant = (text: string): ResponseItem => ({ type: "message", role: "assistant", content: [{ type: "output_text", text }] });

/** A rollout file in a session folder of a fake CODEX_HOME. */
let rollouts = 0;
function rollout(lines: object[], name = `rollout-2026-10-21T10-00-00-${String(++rollouts).padStart(8, "0")}-aaaa.jsonl`): string {
  const dir = join(root, "codex-home", "sessions", "2026", "10", "21");
  mkdirSync(dir, { recursive: true });
  const path = join(dir, name);
  writeFileSync(path, lines.map((line) => `${JSON.stringify(line)}\n`).join(""));
  return path;
}
const meta = (extra: object = {}) => ({ type: "session_meta", payload: { id: "t", ...extra } });
const item = (payload: ResponseItem) => ({ type: "response_item", payload });

describe("reading a thread's history", () => {
  test("a rollout's history is its response items, the last compaction replacing what came before", async () => {
    const path = rollout([
      meta(),
      item(user("first")),
      { type: "event_msg", payload: { type: "task_started" } },
      item(assistant("one")),
      { type: "compacted", payload: { message: "", replacement_history: [user("first"), { type: "compaction", encrypted_content: "x" }] } },
      { type: "turn_context", payload: {} },
      item(user("second")),
      item(assistant("two")),
    ]);
    expect(await readThreadHistory(path)).toEqual([user("first"), { type: "compaction", encrypted_content: "x" }, user("second"), assistant("two")]);
  });

  test("a rollout resting on another one starts from that one's history, up to where it says", async () => {
    const baseLines = [meta(), item(user("kept")), item(assistant("kept too"))];
    const kept = baseLines.map((line) => `${JSON.stringify(line)}\n`).join("");
    const base = rollout([...baseLines, item(user("reverted"))], "rollout-2026-10-21T09-00-00-01a15db8-545f-76e1-bf0c-0ec566835539.jsonl");
    const path = rollout([
      meta({ history_base: { thread_id: "01a15db8-545f-76e1-bf0c-0ec566835539", end_ordinal_exclusive: 3, end_byte_offset: Buffer.byteLength(kept) } }),
      item(user("after")),
    ]);
    expect(base).toContain("sessions");
    expect(await readThreadHistory(path)).toEqual([user("kept"), assistant("kept too"), user("after")]);
  });

  test("a base rollout is looked for first in the day folder its thread id was created on", async () => {
    const created = new Date(2026, 9, 22, 12).getTime();
    const id = `${created.toString(16).padStart(12, "0").replace(/^(.{8})(.{4})$/, "$1-$2")}-7000-8000-000000000001`;
    const write = (day: string, text: string) => {
      const dir = join(root, "codex-home", "sessions", ...day.split("/"));
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, `rollout-${id}.jsonl`), [meta(), item(user(text))].map((line) => `${JSON.stringify(line)}\n`).join(""));
    };
    // Walked first in a full walk, the older folder would win.
    write("2000/01/01", "a stale copy");
    write("2026/10/22", "the base");
    const path = rollout([meta({ history_base: { thread_id: id, end_byte_offset: 10_000 } }), item(user("after"))]);
    expect(await readThreadHistory(path)).toEqual([user("the base"), user("after")]);
  });

  test("what Chauffeur cannot replay is refused rather than guessed", async () => {
    await expect(readThreadHistory(rollout([meta(), item(user("a")), { type: "event_msg", payload: { type: "thread_rolled_back", num_turns: 1 } }]))).rejects.toThrow(/rollback/);
    await expect(readThreadHistory(rollout([meta(), { type: "compacted", payload: { message: "a summary" } }]))).rejects.toThrow(/compaction/);
    await expect(readThreadHistory(rollout([meta({ history_base: { thread_id: "01a15dff-0000-7000-8000-000000000000", end_byte_offset: 10 } })]))).rejects.toThrow(/missing/);
  });
});
