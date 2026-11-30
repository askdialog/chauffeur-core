import { expect, test } from "bun:test";
import type { GlobalInstructions } from "@chauffeur/protocol";
import { changedMeanwhile, changeParams, holders, instructionParts, place, placesOf, repeatedWords, rowKey, writable } from "./globalInstructions";
import { RpcCallError } from "./rpc";

const all: GlobalInstructions = {
  claude: { agent: "claude", path: "~/.claude/CLAUDE.md", version: "c1" },
  codex: { agent: "codex", path: "~/.codex/AGENTS.md", problem: "~/.codex/AGENTS.md is a symbolic link" },
  instructions: [
    { text: "Answer in French.", claude: { headings: ["Memory"], nth: 0 }, codex: { headings: [], nth: 1 } },
    { text: "Render with concurrency 1.", claude: { headings: ["Memory", "Videos"], nth: 0 } },
    { text: "Refuse PRs against main.", codex: { headings: [], nth: 0 } },
  ],
};

test("the page shows what both files hold, then what only Claude's holds, then what only Codex's holds", () => {
  const parts = instructionParts(all);
  expect(parts.both.map((i) => i.text)).toEqual(["Answer in French."]);
  expect(parts.claude.map((i) => i.text)).toEqual(["Render with concurrency 1."]);
  expect(parts.codex.map((i) => i.text)).toEqual(["Refuse PRs against main."]);
  expect(holders(parts.both[0]!)).toEqual(["claude", "codex"]);
  expect(place(parts.claude[0]!.claude)).toBe("Memory › Videos");
  expect(place(parts.codex[0]!.codex)).toBe("");
});

test("a change names each place of the instruction, and a row keeps its key when others move", () => {
  expect(placesOf(all.instructions[0]!)).toEqual([{ agent: "claude", nth: 0 }, { agent: "codex", nth: 1 }]);
  const moved = { ...all, instructions: [{ text: "New", claude: { headings: [], nth: 0 } }, ...all.instructions] };
  expect(rowKey(moved.instructions[1]!, moved, repeatedWords(moved))).toBe(rowKey(all.instructions[0]!, all, repeatedWords(all)));
  // Words written twice, whatever the spacing: once a file changed, no row keeps the other's key,
  // nor its draft.
  const twice = { ...all, instructions: [...all.instructions, { text: "Answer  in French.", codex: { headings: [], nth: 1 } }] };
  expect([...repeatedWords(twice)]).toEqual(["Answer in French."]);
  const changed = { ...twice, codex: { ...twice.codex, version: "x2" }, instructions: twice.instructions.slice(1) };
  expect(changed.instructions.map((i) => rowKey(i, changed, repeatedWords(changed)))).not.toContain(rowKey(twice.instructions[0]!, twice, repeatedWords(twice)));
});

test("a file that cannot be read is not offered for a change", () => {
  expect(writable(all)).toEqual(["claude"]);
});

test("a change carries the versions shown, and a refusal for a file changed meanwhile is told apart", () => {
  expect(changeParams(all, { kind: "remove", text: "x", at: [{ agent: "claude", nth: 0 }] })).toEqual({
    change: { kind: "remove", text: "x", at: [{ agent: "claude", nth: 0 }] },
    claude_version: "c1",
    codex_version: undefined,
  });
  expect(changedMeanwhile(new RpcCallError("instructions.change", { code: 409, message: "changed", data: { changed: "codex" } }))).toBe(true);
  expect(changedMeanwhile(new RpcCallError("instructions.change", { code: 409, message: "already there" }))).toBe(false);
  expect(changedMeanwhile(new Error("x"))).toBe(false);
});
