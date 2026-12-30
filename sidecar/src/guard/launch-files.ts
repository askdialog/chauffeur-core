// The files that name programs to run outside an exploration's sandbox, which its own commands never
// write: `.chauffeur/settings.toml` for Chauffeur, each agent's folder and `.mcp.json` for the agents,
// `.git` for git (docs/adr/an-exploration-prepares-no-command.md).

import { join, sep } from "node:path";

const LAUNCH_FILES = [".chauffeur", ".codex", ".claude", ".vibe", ".mcp.json", ".git"];

/**
 * Those files in `folders`, as write rules of Claude Code's sandbox: by their path right in each
 * folder and, on macOS, by pattern at any depth. Linux's sandbox takes paths only.
 */
export function launchFileRules(folders: string[], platform: NodeJS.Platform = process.platform): string[] {
  const rules = folders.flatMap((folder) => LAUNCH_FILES.map((file) => join(folder, file)));
  if (platform !== "darwin") return rules;
  const outermost = folders.filter((folder) => !folders.some((other) => folder.startsWith(other + sep)));
  const patterns = outermost.flatMap((folder) => LAUNCH_FILES.map((file) => join(folder, "**", asOpened(file))));
  return [...rules, ...patterns.flatMap((pattern) => [pattern, `${pattern}/**`])];
}

/**
 * The names a Mac opens as `file`: its letters in either case, and `ff` and `s`, which one other
 * character also stands for (`ﬀ`, `ſ`), as anything.
 */
function asOpened(file: string): string {
  return file.replace(/ff|s/g, "*").replace(/[a-z]/g, (letter) => `[${letter}${letter.toUpperCase()}]`);
}
