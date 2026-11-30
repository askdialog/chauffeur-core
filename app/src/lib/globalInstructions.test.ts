import { expect, test } from "bun:test";
import type { GlobalInstructions } from "@chauffeur/protocol";
import { changedMeanwhile, changeParams, holders, instructionParts, place, writable } from "./globalInstructions";
import { RpcCallError } from "./rpc";

const all: GlobalInstructions = {
  claude: { agent: "claude", path: "~/.claude/CLAUDE.md", version: "c1" },
  codex: { agent: "codex", path: "~/.codex/AGENTS.md", problem: "~/.codex/AGENTS.md is a symbolic link" },
  instructions: [
    { text: "Answer in French.", claude: ["Memory"], codex: [] },
    { text: "Render with concurrency 1.", claude: ["Memory", "Videos"] },
    { text: "Refuse PRs against main.", codex: [] },
  ],
};

test("the page shows what both files hold, then what only Claude's holds, then what only Codex's holds", () => {
  const parts = instructionParts(all);
  expect(parts.both.map((i) => i.text)).toEqual(["Answer in French."]);
  expect(parts.claude.map((i) => i.text)).toEqual(["Render with concurrency 1."]);
  expect(parts.codex.map((i) => i.text)).toEqual(["Refuse PRs against main."]);
  expect(holders(parts.both[0]!)).toEqual(["claude", "codex"]);
  expect(place(parts.claude[0]!.claude)).toBe("Memory › Videos");
  expect(place([])).toBe("");
});

test("a file that cannot be read is not offered for a change", () => {
  expect(writable(all)).toEqual(["claude"]);
});

test("a change carries the versions shown, and a refusal for a file changed meanwhile is told apart", () => {
  expect(changeParams(all, { kind: "remove", text: "x", agents: ["claude"] })).toEqual({
    change: { kind: "remove", text: "x", agents: ["claude"] },
    claude_version: "c1",
    codex_version: undefined,
  });
  expect(changedMeanwhile(new RpcCallError("instructions.change", { code: 409, message: "changed", data: { changed: "codex" } }))).toBe(true);
  expect(changedMeanwhile(new RpcCallError("instructions.change", { code: 409, message: "already there" }))).toBe(false);
  expect(changedMeanwhile(new Error("x"))).toBe(false);
});
