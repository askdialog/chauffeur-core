import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Settings } from "@anthropic-ai/claude-agent-sdk";
import { indexHead, memoriesGiven, memoriesPrompt, memoryFolders, readCloneMemories, readCloneMemory, withinBudget } from "../src/agents/clone-memory.ts";
import { buildClaudeOptions } from "../src/agents/claude/options.ts";
import { appended, memoryDir, optionDeps as deps, startParams as start } from "./support/claude-options.ts";

const made: string[] = [];
function folder(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "clone-memory-")));
  made.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("the head of a clone's MEMORY.md", () => {
  test("is cut as Claude Code loads it: 200 lines, then 25,000 characters at a line's end", () => {
    expect(indexHead("\n  - one\n- two\n\n")).toEqual({ head: "- one\n- two", cut: false });

    const lines = Array.from({ length: 250 }, (_, i) => `- line ${i + 1}`);
    const byLines = indexHead(lines.join("\n"));
    expect(byLines.cut).toBe(true);
    expect(byLines.head.split("\n")).toEqual(lines.slice(0, 200));

    const long = Array.from({ length: 150 }, (_, i) => `${i} ${"x".repeat(250)}`);
    const byChars = indexHead(long.join("\n"));
    expect(byChars.cut).toBe(true);
    expect(byChars.head.length).toBeLessThanOrEqual(25_000);
    expect(long.join("\n").startsWith(`${byChars.head}\n`)).toBe(true);

    const oneLine = indexHead("y".repeat(30_000));
    expect(oneLine).toEqual({ head: "y".repeat(25_000), cut: true });
  });
});

describe("a clone's memory", () => {
  test("is read where Claude Code keeps it, the clone named by any path", async () => {
    const clone = folder();
    const config = folder();
    const dir = memoryDir(config, clone);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "MEMORY.md"), "- [Deploys](deploys.md) — staging first\n");
    const link = join(folder(), "web");
    symlinkSync(clone, link);

    for (const named of [clone, link]) {
      expect(await readCloneMemory(named, { CLAUDE_CONFIG_DIR: config })).toEqual({
        clone: named,
        dir,
        index: "- [Deploys](deploys.md) — staging first",
        cut: false,
      });
    }
    expect(await readCloneMemory(clone, { HOME: config })).toBeUndefined();
  });

  test("of any size is cut as a short one is, from its head", async () => {
    const clone = folder();
    const config = folder();
    mkdirSync(memoryDir(config, clone), { recursive: true });
    writeFileSync(join(memoryDir(config, clone), "MEMORY.md"), "é".repeat(4_000_000));
    expect(await readCloneMemory(clone, { CLAUDE_CONFIG_DIR: config })).toMatchObject({ index: "é".repeat(25_000), cut: true });
  });

  test("is none without the file, with an empty one, or without the clone", async () => {
    const clone = folder();
    const config = folder();
    expect(await readCloneMemory(clone, { CLAUDE_CONFIG_DIR: config })).toBeUndefined();
    mkdirSync(memoryDir(config, clone), { recursive: true });
    writeFileSync(join(memoryDir(config, clone), "MEMORY.md"), "\n \n");
    expect(await readCloneMemory(clone, { CLAUDE_CONFIG_DIR: config })).toBeUndefined();
    expect(await readCloneMemory(join(clone, "gone"), { CLAUDE_CONFIG_DIR: config })).toBeUndefined();
  });
});

describe("the memory folders the daemon writes notes to", () => {
  test("are where Claude Code keeps each folder's memory, whether it exists yet or not; none without the folder", async () => {
    const workspace = folder();
    const clone = folder();
    const config = folder();
    expect(await memoryFolders([workspace, join(clone, "gone"), clone], { CLAUDE_CONFIG_DIR: config })).toEqual({
      folders: [memoryDir(config, workspace), null, memoryDir(config, clone)],
    });
  });

  test("of a folder that is gone are named only when asked, keyed from its path under its nearest real folder", async () => {
    const root = folder();
    const config = folder();
    const gone = join(root, "workspaces", "fix-login");
    // What Claude Code named while the folder was there.
    mkdirSync(gone, { recursive: true });
    const before = memoryDir(config, gone);
    rmSync(join(root, "workspaces"), { recursive: true });
    expect(await memoryFolders([gone], { CLAUDE_CONFIG_DIR: config })).toEqual({ folders: [null] });
    expect(await memoryFolders([gone, root, "relative/path", `${root}/a/../b`], { CLAUDE_CONFIG_DIR: config }, true)).toEqual({
      folders: [before, memoryDir(config, root), null, null],
    });
    // Under a link, the key could be another folder's: none.
    const link = join(folder(), "link");
    symlinkSync(root, link);
    expect(await memoryFolders([join(link, "workspaces", "fix-login")], { CLAUDE_CONFIG_DIR: config }, true)).toEqual({ folders: [null] });
  });
});

describe("the memories of a workspace's repos", () => {
  test("are read where Claude Code keeps them, in the repos' order, a clone without one left out", async () => {
    const config = folder();
    const [web, api, docs] = [folder(), folder(), folder()];
    for (const clone of [web, api]) {
      mkdirSync(memoryDir(config, clone), { recursive: true });
      writeFileSync(join(memoryDir(config, clone), "MEMORY.md"), "- a note\n");
    }
    const memories = await readCloneMemories([web, api, docs], { CLAUDE_CONFIG_DIR: config });
    expect(memories.map((memory) => memory.dir)).toEqual([memoryDir(config, web), memoryDir(config, api)]);
    expect(memories.map((memory) => memory.index)).toEqual(["- a note", "- a note"]);
    expect(await readCloneMemories([], { CLAUDE_CONFIG_DIR: config })).toEqual([]);
  });

  test("share one size: a short index is whole, and the long ones split what it leaves, cut at a line's end", () => {
    const lines = (count: number) => Array.from({ length: count }, (_, i) => `- note ${String(i).padStart(3, "0")}`).join("\n");
    const memory = (clone: string, index: string) => ({ clone, dir: `/memory${clone}`, index, cut: false });
    const [short, long, longer] = [memory("/short", lines(2)), memory("/long", lines(100)), memory("/longer", lines(200))];

    expect(withinBudget([long, short], 10_000)).toEqual([long, short]);

    const [first, second, third] = withinBudget([longer, short, long], 600);
    expect(second).toEqual(short);
    for (const [cut, whole] of [[first, longer], [third, long]] as const) {
      expect(cut?.cut).toBe(true);
      expect(whole.index.startsWith(`${cut?.index}\n`)).toBe(true);
    }
    const given = [first, second, third].reduce((sum, m) => sum + (m?.index.length ?? 0), 0);
    expect(given).toBeLessThanOrEqual(600);
    // What the short one leaves goes to the two long ones, in equal parts.
    expect(first?.index.length).toBe(third?.index.length);
    expect(first?.index.length ?? 0).toBeGreaterThan(200);
  });

  test("are reported to the daemon by their size", () => {
    const memories = [
      { clone: "/code/web", dir: "/m/web", index: "- staging first", cut: false },
      { clone: "/code/api", dir: "/m/api", index: "- a note", cut: true },
    ];
    expect(memoriesGiven(memories)).toEqual([
      { clone: "/code/web", chars: 15, cut: false },
      { clone: "/code/api", chars: 8, cut: true },
    ]);
  });
});

describe("a session given its repos' memories", () => {
  const web = { clone: "/code/web", dir: "/home/me/.claude/projects/-code-web/memory", index: "- Deploy <b>staging</b> first", cut: true };
  const api = { clone: "/code/api", dir: "/home/me/.claude/projects/-code-api/memory", index: "- a note", cut: false };

  test("is told each one after Chauffeur's own instructions, and may read their folders but not write them", () => {
    const options = buildClaudeOptions(start({ append_system_prompt: "Reply in Chauffeur." }), { ...deps, memories: [web, api] });
    const append = appended(options);
    expect(append.startsWith("Reply in Chauffeur.\n\n")).toBe(true);
    expect(append).toContain(`<user-memory path="${web.dir}/MEMORY.md">\n- Deploy &lt;b>staging&lt;/b> first\n</user-memory>`);
    expect(append).toContain(`<user-memory path="${api.dir}/MEMORY.md">\n- a note\n</user-memory>`);
    expect(append.indexOf("`/code/web`")).toBeLessThan(append.indexOf("`/code/api`"));
    // Only the index that was cut says so.
    expect(append.split("read the file for the rest").length).toBe(2);
    const permissions = (options.settings as Settings).permissions;
    for (const memory of [web, api]) {
      expect(permissions?.allow).toContain(`Read(/${memory.dir}/**)`);
      expect(permissions?.deny).toContain(`Edit(/${memory.dir}/**)`);
    }
  });

  test("is told nothing, and granted nothing, when no clone has a memory", () => {
    for (const none of [buildClaudeOptions(start({ append_system_prompt: "Reply in Chauffeur." }), deps), buildClaudeOptions(start({ append_system_prompt: "Reply in Chauffeur." }), { ...deps, memories: [] })]) {
      expect(appended(none)).toBe("Reply in Chauffeur.");
      expect(JSON.stringify(none.settings ?? {})).not.toContain("memory");
    }
  });

  test("of another agent than Claude is told the same, but for a memory of its own to save to", () => {
    expect(memoriesPrompt([web], "claude")).toContain("goes to your own memory");
    for (const agent of ["codex", "vibe"] as const) {
      const told = memoriesPrompt([web, api], agent) ?? "";
      expect(told).toContain("never write to these folders");
      expect(told).not.toContain("your own memory");
      expect(told).toContain(`<user-memory path="${api.dir}/MEMORY.md">`);
    }
    expect(memoriesPrompt([], "codex")).toBeUndefined();
  });
});
