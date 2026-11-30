// The Claude Code auto memory of the workspace's repos, read from their clones and given to a
// session of any agent (docs/adr/memory-in-the-agents-own-files.md): a session started in the
// workspace folder, not a repo, would never see what was learned in a clone. Every repo's index
// is loaded, within one size shared between them. Read only: nothing here writes to them (the
// daemon writes the notes it copies there, in the folders `memoryFolder` names).

import { open, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join } from "node:path";
import type { AgentKind, MemoryFoldersResult, MemoryGiven } from "../protocol.ts";
import { claudeProjectKey, claudeProjectKeyOf } from "./claude/context-bundle.ts";
import { nativeHome } from "./context-capture.ts";

/**
 * What Claude Code loads of a `MEMORY.md`: its first lines, then its first characters, counted as
 * Claude Code counts them (a string's `length`; its docs round it to 25 KB).
 */
const INDEX_LINES = 200;
const INDEX_CHARS = 25_000;
/** Enough of a `MEMORY.md` for its head, whatever its size: a character is 4 bytes at most. */
const HEAD_BYTES = INDEX_CHARS * 4 + 4;
/** What a session is given of all its repos' indexes together: Claude Code's limit for one. */
export const MEMORY_BUDGET = INDEX_CHARS;

export interface CloneMemory {
  /** The clone as the daemon named it. */
  clone: string;
  /** The memory folder Claude Code keeps for the clone. */
  dir: string;
  /** What the session is given of its `MEMORY.md`. */
  index: string;
  /** Whether `index` is only the head of the file. */
  cut: boolean;
}

/** The head of a `MEMORY.md`, cut as Claude Code cuts it when it loads one at session start. */
export function indexHead(text: string): { head: string; cut: boolean } {
  const trimmed = text.trim();
  const lines = trimmed.split("\n");
  if (lines.length <= INDEX_LINES && trimmed.length <= INDEX_CHARS) return { head: trimmed, cut: false };
  return { head: wholeLines(lines.slice(0, INDEX_LINES).join("\n"), INDEX_CHARS), cut: true };
}

/** The first whole lines of `text` within `chars`; the first `chars` characters of a longer line. */
function wholeLines(text: string, chars: number): string {
  if (text.length <= chars) return text;
  const end = text.lastIndexOf("\n", chars);
  return text.slice(0, end > 0 ? end : chars);
}

/**
 * The memory Claude Code keeps for `clone` (its folder keyed as Claude Code keys the clone's real
 * path, under `CLAUDE_CONFIG_DIR` when `env` sets it); none without the clone or a non-empty
 * `MEMORY.md`.
 */
export async function readCloneMemory(clone: string, env: Record<string, string | undefined>): Promise<CloneMemory | undefined> {
  try {
    const dir = await memoryFolder(clone, env);
    const { head, cut } = indexHead(await readHead(join(dir, "MEMORY.md")));
    return head ? { clone, dir, index: head, cut } : undefined;
  } catch {
    return undefined;
  }
}

/** The memory folder Claude Code keeps for `folder`, whether it exists or not; throws without `folder`. */
export async function memoryFolder(folder: string, env: Record<string, string | undefined>): Promise<string> {
  const key = await claudeProjectKey(await realpath(folder));
  return join(nativeHome("claude", env), "projects", key, "memory");
}

/**
 * The memory folder Claude Code kept for `folder` when it was there, now that it is gone (an
 * archived workspace's), keyed from its path as Claude Code keyed the folder's real path. Only
 * when its nearest folder still there is its own real path: through a symbolic link that may have
 * moved since, the key could be another folder's. Throws for a relative path, one with `..`, or
 * one under a link.
 */
export async function goneMemoryFolder(folder: string, env: Record<string, string | undefined>): Promise<string> {
  if (!isAbsolute(folder) || folder.split("/").includes("..")) throw new Error("not an absolute path");
  const rest: string[] = [];
  let at = folder;
  for (;;) {
    try {
      const real = await realpath(at);
      if (real !== at) throw new Error("under a symbolic link");
      const key = await claudeProjectKeyOf(join(real, ...rest));
      return join(nativeHome("claude", env), "projects", key, "memory");
    } catch (error) {
      if (dirname(at) === at || !(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
      rest.unshift(basename(at));
      at = dirname(at);
    }
  }
}

/**
 * `memory.folders`: each folder's memory folder; for a folder that does not exist, none, or with
 * `gone` the one Claude Code kept for it when it was there.
 */
export async function memoryFolders(dirs: string[], env: Record<string, string | undefined>, gone = false): Promise<MemoryFoldersResult> {
  const named = async (dir: string) => {
    try {
      return await memoryFolder(dir, env);
    } catch {
      return gone ? await goneMemoryFolder(dir, env).catch(() => null) : null;
    }
  };
  return { folders: await Promise.all(dirs.map(named)) };
}

async function readHead(path: string): Promise<string> {
  const file = await open(path);
  try {
    const buffer = Buffer.alloc(HEAD_BYTES);
    const { bytesRead } = await file.read(buffer, 0, HEAD_BYTES, 0);
    return buffer.toString("utf8", 0, bytesRead);
  } finally {
    await file.close();
  }
}

/** The memories of `clones` in their order, within the shared budget; a clone without one left out. */
export async function readCloneMemories(clones: string[], env: Record<string, string | undefined>): Promise<CloneMemory[]> {
  const memories = await Promise.all(clones.map((clone) => readCloneMemory(clone, env)));
  return withinBudget(memories.filter((memory) => memory !== undefined), MEMORY_BUDGET);
}

/**
 * The memories cut to share `budget` characters: each gets an equal part, and what a short index
 * leaves of its part goes to the longer ones. An index is cut at a line's end.
 */
export function withinBudget(memories: CloneMemory[], budget: number): CloneMemory[] {
  const parts = new Map<CloneMemory, number>();
  let left = budget;
  const shortestFirst = [...memories].sort((a, b) => a.index.length - b.index.length);
  for (const [done, memory] of shortestFirst.entries()) {
    const part = Math.min(memory.index.length, Math.floor(left / (memories.length - done)));
    parts.set(memory, part);
    left -= part;
  }
  return memories.map((memory) => {
    const part = parts.get(memory) ?? 0;
    return part >= memory.index.length ? memory : { ...memory, index: wholeLines(memory.index, part), cut: true };
  });
}

/** The memory folders of a session's memories, in their order. */
export function memoryDirs(memories: CloneMemory[]): string[] {
  return memories.map((memory) => memory.dir);
}

/** What the daemon records of the memory a session was given: its size, per clone. */
export function memoriesGiven(memories: CloneMemory[]): MemoryGiven[] {
  return memories.map((memory) => ({ clone: memory.clone, chars: memory.index.length, cut: memory.cut }));
}

/**
 * What a session is told of its memories: whose they are, that they are read-only, and each
 * repo's index; none without any. Only Claude keeps a memory of its own to save to.
 */
export function memoriesPrompt(memories: CloneMemory[], agent: AgentKind): string | undefined {
  if (memories.length === 0) return undefined;
  const own = agent === "claude" ? "; what is worth remembering from this session goes to your own memory, where Claude Code keeps it" : "";
  return [
    `The Claude Code memory of this workspace's repos: what was learned while working in each repo's clone, kept in a folder per clone. Read-only: never write to these folders${own}. Each repo's index, MEMORY.md, follows; read the other files of its folder when the work touches them.`,
    ...memories.map(memoryPrompt),
  ].join("\n\n");
}

function memoryPrompt(memory: CloneMemory): string {
  const cut = memory.cut ? " (cut here: read the file for the rest)" : "";
  return [
    `The repo cloned at \`${memory.clone}\`, its memory in \`${memory.dir}\`${cut}:`,
    // As Claude Code wraps a memory: its text cannot close the element.
    `<user-memory path="${memory.dir}/MEMORY.md">\n${memory.index.replaceAll("<", "&lt;")}\n</user-memory>`,
  ].join("\n");
}
