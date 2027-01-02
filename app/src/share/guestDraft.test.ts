import { expect, test } from "bun:test";
import { receipt } from "./guestDraft";

const empty = { comments: [], suggestions: [] };
const base = { author: { name: "Reader", email: "reader@example.org" }, at: 1, chat: "c", text: "hello", id: "1" };

test("a refusal keeps each kind of draft", () => {
  for (const draft of [
    { type: "comment", message: "m", quote: "word", ...base },
    { type: "comment", message: "", quote: "", reply_to: "thread", ...base },
    { type: "suggest", ...base },
  ] as const) {
    const read = receipt(draft, empty, base.author.email);
    expect(read({ type: "error", reason: "Try again" })).toBe(false);
    expect(read({ type: "people", people: [] })).toBeUndefined();
    expect(read(draft.type === "suggest" ? { type: "suggestions", suggestions: [{ ...base, state: "pending" }] } :
      { type: "comments", comments: [draft] })).toBe(true);
  }
});

test("only a new entry by the sender on this thread confirms a reply", () => {
  const reply = { ...base, message: "m", quote: "", reply_to: "thread" };
  const read = receipt({ ...reply, type: "comment" }, { ...empty, comments: [reply] }, base.author.email);
  expect(read({ type: "comments", comments: [reply, { ...reply, id: "2", reply_to: "other" }] })).toBeUndefined();
  expect(read({ type: "comments", comments: [{ ...reply, id: "2" }] })).toBe(true);
});
