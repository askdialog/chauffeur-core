// Codex has no SDK hook callbacks, but it runs command hooks: the sidecar registers itself
// (`chauffeur-sidecar codex-hook pre-tool-use`) as a PreToolUse hook on Bash and `apply_patch`, so
// Codex gets the same `git worktree add` and `chauffeur add-repo` guards as Claude, the same clone
// guard (the workspace's source clones given as `--clones <base64 JSON>`), the same board guard
// (the board given as `--board <path>`: a patch naming it is refused, through `apply_patch` or a
// shell command carrying it), and in an exploration
// (`… pre-tool-use read-only`) or a design chat (`… pre-tool-use design`) the same read-only guard.
// Codex sends the Claude-compatible hook payload on stdin (`tool_input.command`: the shell command,
// or the patch's text for `apply_patch`) and honours a `permissionDecision: "deny"` answer in every
// approval mode. A review fix's chat (`--unattended <base64 JSON of its protected branches>`) gets
// the unattended guard on its shell commands, its MCP tool calls not being seen here; a routine's
// run (`--automation <base64 JSON>`) the automations' one, on its MCP tools as well.

import { DESIGN_READ_ONLY_DENIAL, READ_ONLY_DENIAL, writesOutsideTheCheckout } from "../../guard/read-only-guard.ts";
import { ADD_REPO_DENIAL, runsChauffeurAddRepo, runsGitWorktreeAdd, WORKTREE_ADD_DENIAL } from "../../guard/worktree-guard.ts";
import { boardPatchRefusal } from "../../guard/board-guard.ts";
import { cloneCommandRefusal, withRealPaths } from "../../guard/clone-guard.ts";
import { automationGuard, automationRefusal, automationToolRefusal } from "../../guard/automation-guard.ts";
import { unattendedRefusal } from "../../guard/unattended-guard.ts";
import { dirname, isAbsolute, resolve } from "node:path";
import type { AutomationGuard, SourceClone } from "../../protocol.ts";
import { shellScript } from "./events.ts";

export const HOOK_COMMAND = "codex-hook";
export const PRE_TOOL_USE = "pre-tool-use";

/** The read-only guard a session's hook adds, named by its flag: an exploration's, or a design chat's. */
export type HookGuard = "read-only" | "design";

/** What a session's hook guards, written on its command line: a read-only guard, the clones, and the board. */
export interface HookSetup {
  guard?: HookGuard;
  clones: SourceClone[];
  /** The workspace's `.chauffeur/board.json`, absolute: all chats but design chats keep it. */
  board?: string;
  /** A review fix's chat: the branches its pushes never reach. */
  unattended?: string[];
  /** A routine's run: what keeps its change in the workspace until the user's yes. */
  automation?: AutomationGuard;
}

/**
 * The tools the hook is registered on (Codex's `matcher`, a regex on the tool's name): the MCP ones
 * in a routine's run only, since each call starts a process.
 */
export const hookMatcher = (routineRun: boolean): string => `^(Bash|apply_patch${routineRun ? "|mcp__.*" : ""})$`;

/** The tool name Codex reports for a file edit made with `apply_patch`, whatever the matcher said. */
const APPLY_PATCH = "apply_patch";

const READ_ONLY_DENIALS: Record<HookGuard, string> = { "read-only": READ_ONLY_DENIAL, design: DESIGN_READ_ONLY_DENIAL };

/** The hook's answer to a PreToolUse payload: a deny decision, or nothing to let the call run. */
export function preToolUseAnswer(payload: string, { guard, clones, board, unattended, automation }: HookSetup = { clones: [] }): string | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(payload);
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null) return undefined;
  const input: { tool_name?: unknown; tool_input?: { command?: unknown }; cwd?: unknown } = parsed;
  // Paths are relative to the session's folder (the payload's `cwd`), else the workspace's.
  const cwd = typeof input.cwd === "string" && input.cwd ? input.cwd : board ? dirname(dirname(board)) : "/";
  // A patch is no shell command: only the board guard reads it (the sandbox bounds where it writes).
  if (input.tool_name === APPLY_PATCH) {
    const patch = input.tool_input?.command;
    if (typeof patch !== "string" || !board) return undefined;
    return denial(boardPatchRefusal(board, patch, cwd));
  }
  // Nor is an MCP tool, whatever arguments it takes.
  if (typeof input.tool_name === "string" && input.tool_name.startsWith("mcp__")) {
    return denial(automation && automationToolRefusal(input.tool_name, automation));
  }
  const command = commandText(input.tool_input?.command);
  if (command === undefined) return undefined;
  const reason = runsGitWorktreeAdd(command)
    ? WORKTREE_ADD_DENIAL
    : runsChauffeurAddRepo(command)
      ? ADD_REPO_DENIAL
      : guard && writesOutsideTheCheckout(command)
        ? READ_ONLY_DENIALS[guard]
        : (intoClone(command, input.cwd, clones) ??
          (unattended && unattendedRefusal(command, unattended)) ??
          (automation && automationRefusal(command, automation)) ??
          shellPatchRefusal(command, cwd, board));
  return denial(reason);
}

/** Where a patch begins: Codex applies a shell command carrying one (`apply_patch <<'EOF'`) itself. */
const BEGIN_PATCH = /^\s*\*\*\* Begin Patch\s*$/m;
/** A change of folder (`cd <dir>`, `pushd <dir>`), wherever it stands in the command. */
const CD = /(?:^|[\s;&|(])(?:cd|pushd)\s+(?:'([^']*)'|"([^"]*)"|([^\s;&|()]+))/g;

/**
 * The board guard's refusal of a shell command carrying a patch, its paths read from the session's
 * folder and from every folder the command may go to (each `cd`, from there and from the session's
 * folder): stricter than the shell, never looser. Any other shell write of the board is not checked.
 */
function shellPatchRefusal(command: string, cwd: string, board: string | undefined): string | undefined {
  if (!board || !BEGIN_PATCH.test(command)) return undefined;
  const folders = [cwd];
  let current = cwd;
  for (const cd of command.matchAll(CD)) {
    const into = cd[1] ?? cd[2] ?? cd[3] ?? "";
    current = resolve(current, into);
    folders.push(current, resolve(cwd, into));
  }
  return folders.map((folder) => boardPatchRefusal(board, command, folder)).find((refusal) => refusal !== undefined);
}

function denial(reason: string | undefined): string | undefined {
  if (reason === undefined) return undefined;
  return JSON.stringify({
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: reason,
    },
  });
}

/** The clone guard's refusal of `command`, run from `cwd` (the payload's, else the first worktree's). */
function intoClone(command: string, cwd: unknown, clones: SourceClone[]): string | undefined {
  if (clones.length === 0) return undefined;
  const from = typeof cwd === "string" && cwd ? cwd : (clones[0]?.worktree ?? "/");
  return cloneCommandRefusal(command, from, withRealPaths(clones));
}

function commandText(command: unknown): string | undefined {
  if (typeof command === "string") return command;
  // Some Codex shell tools pass argv: ["bash", "-lc", "<script>"].
  if (Array.isArray(command) && command.every((word) => typeof word === "string")) {
    return shellScript(command.map(quote).join(" "));
  }
  return undefined;
}

/** `chauffeur-sidecar codex-hook pre-tool-use …`: reads the payload on stdin, answers on stdout. */
export async function runCodexHook(subcommand: string | undefined, args: string[] = []): Promise<number> {
  if (subcommand !== PRE_TOOL_USE) {
    process.stderr.write(`unknown hook: ${subcommand ?? "(none)"}\n`);
    return 2;
  }
  const setup = hookSetup(args);
  if (typeof setup === "string") {
    process.stderr.write(`${setup}\n`);
    return 2;
  }
  // Codex runs the call when a hook fails: exit 2, which it reads as a refusal, whatever went wrong.
  try {
    const answer = preToolUseAnswer(await Bun.stdin.text(), setup);
    if (answer) process.stdout.write(`${answer}\n`);
    return 0;
  } catch (error) {
    process.stderr.write(`Chauffeur's hook failed, the command is refused: ${error instanceof Error ? error.message : String(error)}\n`);
    return 2;
  }
}

/** The hook's arguments, as `hookCommandLine` writes them: `[read-only|design] [--clones <base64 JSON>] [--board <path>] [--unattended <base64 JSON>] [--automation <base64 JSON>]`; else why not. */
export function hookSetup(args: string[]): HookSetup | string {
  const rest = [...args];
  const setup: HookSetup = { clones: [] };
  const first = rest[0];
  if (first === "read-only" || first === "design") {
    setup.guard = first;
    rest.shift();
  }
  if (rest[0] === "--clones") {
    const clones = decodeClones(rest[1]);
    if (clones === undefined) return "unreadable --clones";
    setup.clones = clones;
    rest.splice(0, 2);
  }
  if (rest[0] === "--board") {
    const board = rest[1];
    if (!board || !isAbsolute(board)) return "unreadable --board";
    setup.board = board;
    rest.splice(0, 2);
  }
  if (rest[0] === "--unattended") {
    const branches = decodeJson(rest[1]);
    if (!Array.isArray(branches) || !branches.every((b) => typeof b === "string")) return "unreadable --unattended";
    setup.unattended = branches;
    rest.splice(0, 2);
  }
  if (rest[0] === "--automation") {
    setup.automation = automationGuard(decodeJson(rest[1]));
    if (!setup.automation) return "unreadable --automation";
    rest.splice(0, 2);
  }
  return rest.length === 0 ? setup : `unknown hook argument: ${rest[0]}`;
}

function decodeJson(text: string | undefined): unknown {
  if (text === undefined) return undefined;
  try {
    return JSON.parse(Buffer.from(text, "base64").toString("utf8"));
  } catch {
    return undefined;
  }
}

function decodeClones(text: string | undefined): SourceClone[] | undefined {
  const value = decodeJson(text);
  const isClone = (item: unknown): item is SourceClone =>
    typeof item === "object" &&
    item !== null &&
    typeof Reflect.get(item, "clone") === "string" &&
    typeof Reflect.get(item, "worktree") === "string";
  return Array.isArray(value) && value.every(isClone) ? value : undefined;
}

/** The shell command that runs this sidecar's hook, compiled or under `bun run`. */
export function hookCommandLine({ guard, clones, board, unattended, automation }: HookSetup = { clones: [] }): string {
  const program = Bun.isStandaloneExecutable ? [process.execPath] : [process.execPath, Bun.main];
  const given = clones.length > 0 ? ["--clones", Buffer.from(JSON.stringify(clones)).toString("base64")] : [];
  const guarded = unattended ? ["--unattended", Buffer.from(JSON.stringify(unattended)).toString("base64")] : [];
  if (automation) guarded.push("--automation", Buffer.from(JSON.stringify(automation)).toString("base64"));
  return [...program, HOOK_COMMAND, PRE_TOOL_USE, ...(guard ? [guard] : []), ...given, ...(board ? ["--board", board] : []), ...guarded]
    .map(quote)
    .join(" ");
}

function quote(word: string): string {
  return /^[\w@%+=:,./-]+$/.test(word) ? word : `'${word.replaceAll("'", `'\\''`)}'`;
}
