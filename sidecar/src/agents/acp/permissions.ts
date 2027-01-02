// What Chauffeur allows, refuses or puts to the user when an ACP agent requests permission.
// Vibe has no OS sandbox. In native Smart Approve, Vibe may run a tool without requesting
// permission (docs/adr/vibe-smart-approve.md).
// An approved shell command runs without a sandbox. The common policy asks before running shell
// commands. The Vibe adapter can approve routine GitHub PR reads after these guards run.
//
// - Chauffeur's own tools always run: those that ask the user put their question themselves.
// - Always refused: `git worktree add` and `chauffeur add-repo` (worktree-guard.ts), an edit
//   or a shell command writing into one of the workspace's source clones (clone-guard.ts), naming
//   the worktree to use instead, and an edit of the workspace's board, which `update_board` changes
//   (board-guard.ts; a shell command writing it is not checked).
// - An exploration: no edit; shell commands that write git history or refs, or GitHub, refused, the
//   others asked.
// - A design chat: edits inside its design folder only; shell commands as in an exploration.
// - Otherwise, by permission mode: reads, searches and fetches run; edits inside the workspace's
//   folders run in `auto`, `accept_edits` and `bypass_permissions`, are asked elsewhere and in
//   `default` and `plan`; shell commands run in `bypass_permissions` only; other tools (MCP
//   servers') run but in `default` and `plan`.

import { givesFiles } from "../../browser/tools.ts";
import { resolve, sep } from "node:path";
import type { AutomationGuard, PermissionMode } from "../../protocol.ts";
import { boardPathsRefusal } from "../../guard/board-guard.ts";
import { clonePathRefusal, cloneCommandRefusal, type GuardedClone } from "../../guard/clone-guard.ts";
import { designGuardDenial, planPathRefusal } from "../../guard/plan-guard.ts";
import { DESIGN_READ_ONLY_DENIAL, READ_ONLY_DENIAL, writesOutsideTheCheckout } from "../../guard/read-only-guard.ts";
import { ADD_REPO_DENIAL, runsChauffeurAddRepo, runsGitWorktreeAdd, WORKTREE_ADD_DENIAL } from "../../guard/worktree-guard.ts";
import { automationRefusal, automationToolRefusal } from "../../guard/automation-guard.ts";
import { unattendedRefusal, unattendedToolRefusal } from "../../guard/unattended-guard.ts";
import type { AcpToolCall } from "./events.ts";

export type Decision = { type: "allow" } | { type: "deny"; reason: string } | { type: "ask" };

export interface PermissionContext {
  mode: PermissionMode;
  readOnly: boolean;
  designDir: string | undefined;
  /** The session's folder, against which a relative path resolves. */
  cwd: string;
  /** The folders edits may go to without asking: the workspace folder and its repos. */
  roots: string[];
  /** The workspace's source clones, the user's: never written. */
  clones: GuardedClone[];
  /** The workspace's board, which the agent's edits never write (none in a design chat). */
  board?: string;
  /** A review fix's chat: the branches its pushes never reach (see `unattended-guard.ts`). */
  unattended?: string[];
  /** A routine's run (see `automation-guard.ts`). */
  automation?: AutomationGuard;
}

const EXPLORATION_EDIT_DENIAL =
  "This Chauffeur workspace is an exploration, read-only: files are not edited. Read and explain; to change code, " +
  "the user creates a Chauffeur workspace.";

/** A variable's name as the shell writes it. */
const SHELL_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

const ALLOW: Decision = { type: "allow" };
const ASK: Decision = { type: "ask" };

/** Chauffeur's own tools: allowed by the chat itself (those that ask the user do so on their own). */
const CHAUFFEUR_TOOL_PREFIX = "mcp__chauffeur__";

export function decide(tool: AcpToolCall, context: PermissionContext): Decision {
  const external = context.unattended && unattendedToolRefusal(tool.name);
  if (external) return deny(external);
  const sends = context.automation && automationToolRefusal(tool.name, context.automation);
  if (sends) return deny(sends);
  // A browser tool that gives the page local files: the mode decides, as for other MCP tools.
  const own = tool.name.startsWith(CHAUFFEUR_TOOL_PREFIX);
  if (own && !context.designDir && !givesFiles(tool.name.slice(CHAUFFEUR_TOOL_PREFIX.length))) return ALLOW;
  // An outside tool may write where it leads, which nothing here tells: where the agent only reads, the user decides.
  const reads: Decision = tool.name.startsWith("mcp__") && !own ? ASK : ALLOW;
  // A call the agent said nothing of (Vibe names one by its tool alone when it has not announced
  // it): no guard can read it, so the user decides.
  if (tool.kind === null && tool.title === null) return ASK;
  const command = tool.kind === "execute" ? (tool.command ?? "") : undefined;
  if (command !== undefined) {
    if (runsGitWorktreeAdd(command)) return deny(WORKTREE_ADD_DENIAL);
    if (runsChauffeurAddRepo(command)) return deny(ADD_REPO_DENIAL);
    // Where the process runs and the variables it is given (`GIT_WORK_TREE`…) hold for its whole line,
    // as exported ones do.
    const from = tool.cwd ? resolve(context.cwd, tool.cwd) : context.cwd;
    // Only the names a shell can hold: any other would be read as shell source (`#` hiding the command).
    const assigned = Object.entries(tool.env ?? {})
      .filter(([name]) => SHELL_NAME.test(name))
      .map(([name, value]) => ` ${name}='${value.replaceAll("'", `'\\''`)}'`);
    const line = assigned.length > 0 ? `export${assigned.join("")}; ${command}` : command;
    const intoClone = cloneCommandRefusal(line, from, context.clones);
    if (intoClone) return deny(intoClone);
    const unattended = context.unattended && unattendedRefusal(command, context.unattended);
    if (unattended) return deny(unattended);
    const automation = context.automation && automationRefusal(command, context.automation);
    if (automation) return deny(automation);
  }
  const edits = tool.kind === "edit" || tool.kind === "delete" || tool.kind === "move";
  if (edits) {
    const board = context.board && boardPathsRefusal(context.board, tool.paths, context.cwd);
    if (board) return deny(board);
    for (const path of tool.paths) {
      const intoClone = clonePathRefusal(path, context.cwd, context.clones);
      if (intoClone) return deny(intoClone);
    }
  }
  if (context.designDir) {
    if (edits) {
      if (tool.paths.length === 0) return deny(designGuardDenial(context.designDir, "an edit that names no file"));
      for (const path of tool.paths) {
        const refused = planPathRefusal(path, context.designDir, context.cwd, "design");
        if (refused) return deny(designGuardDenial(context.designDir, refused));
      }
      return ALLOW;
    }
    if (command !== undefined) return writesOutsideTheCheckout(command) ? deny(DESIGN_READ_ONLY_DENIAL) : ASK;
    return reads;
  }
  if (context.readOnly) {
    if (edits) return deny(EXPLORATION_EDIT_DENIAL);
    if (command !== undefined) return writesOutsideTheCheckout(command) ? deny(READ_ONLY_DENIAL) : ASK;
    return reads;
  }
  const mode = context.mode;
  if (mode === "bypass_permissions") return ALLOW;
  if (command !== undefined) return ASK;
  if (edits) {
    if (mode === "default" || mode === "plan") return ASK;
    return tool.paths.length > 0 && tool.paths.every((path) => inside(path, context)) ? ALLOW : ASK;
  }
  switch (tool.kind) {
    case "read":
    case "search":
    case "fetch":
    case "think":
    case "switch_mode":
      return ALLOW;
    default:
      return mode === "default" || mode === "plan" ? ASK : ALLOW;
  }
}

function deny(reason: string): Decision {
  return { type: "deny", reason };
}

function inside(path: string, context: PermissionContext): boolean {
  if (path.split(/[\\/]/).includes("..")) return false;
  const absolute = resolve(context.cwd, path);
  return context.roots.some((root) => absolute === root || absolute.startsWith(root.endsWith(sep) ? root : root + sep));
}
