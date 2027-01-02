// Programmatic SDK hooks: the `git worktree add` guard (and the read-only and write-folder guards
// of explorations and design chats), the clone guard (no write into the workspace's source
// clones), the board guard (the board changes through its tool), and Claude's native worktree
// features (WorktreeCreate / WorktreeRemove) routed to the daemon, which creates and tracks the
// worktrees.

import type { HookCallback, HookCallbackMatcher, HookEvent, HookJSONOutput } from "@anthropic-ai/claude-agent-sdk";
import {
  designGuardDenial,
  NO_PLANS_DENIAL,
  planGuardDenial,
  planWriteRefusal,
  type WriteFolderKind,
  writesFiles,
} from "../../guard/plan-guard.ts";
import { DESIGN_READ_ONLY_DENIAL, READ_ONLY_DENIAL, writesOutsideTheCheckout } from "../../guard/read-only-guard.ts";
import { boardWriteRefusal } from "../../guard/board-guard.ts";
import { cloneCommandRefusal, cloneWriteRefusal, withRealPaths } from "../../guard/clone-guard.ts";
import { ADD_REPO_DENIAL, runsChauffeurAddRepo, runsGitWorktreeAdd, WORKTREE_ADD_DENIAL } from "../../guard/worktree-guard.ts";
import { automationRefusal, automationToolRefusal } from "../../guard/automation-guard.ts";
import { unattendedRefusal, unattendedToolRefusal } from "../../guard/unattended-guard.ts";
import { errorMessage } from "../../log.ts";
import type { AutomationGuard, SourceClone } from "../../protocol.ts";
import type { SessionHost } from "../agent.ts";
import type { Connected } from "./connections.ts";

/** Seconds the CLI waits for the daemon to create or remove a worktree (fetch + setup can be slow). */
export const WORKTREE_HOOK_TIMEOUT_S = 600;

export type Hooks = Partial<Record<HookEvent, HookCallbackMatcher[]>>;

/**
 * The one folder a confined session writes into (an exploration's plans, a design chat's screens),
 * and the session's folder that relative paths resolve from.
 */
export interface WriteFolder {
  kind: WriteFolderKind;
  dir: string;
  cwd: string;
}

/**
 * How a session is kept from changing code: an exploration (plan mode, its plans folder) or a
 * design chat (its design folder). Undefined for a workspace's chats, which write where they like.
 */
export type Confinement = "exploration" | "design";

export function buildHooks(
  host: Pick<SessionHost, "createWorktree" | "removeWorktree" | "owesResult" | "log">,
  confinement?: Confinement,
  folder?: WriteFolder,
  sources?: { clones: SourceClone[]; cwd: string },
  board?: string,
  unattended?: string[],
  readOnlyTool: ReadOnlyTool = async () => false,
  automation?: AutomationGuard,
  connected?: Connected,
): Hooks {
  const worktreeCreate: HookCallback = async (input) => {
    if (input.hook_event_name !== "WorktreeCreate") return {};
    try {
      const path = await host.createWorktree(input.name);
      return { hookSpecificOutput: { hookEventName: "WorktreeCreate", worktreePath: path } };
    } catch (error) {
      host.log.warn(`worktree ${input.name} could not be created`, errorMessage(error));
      // Throwing fails the hook, and the CLI fails the worktree creation.
      throw new Error(`Chauffeur could not create the worktree: ${errorMessage(error)}`);
    }
  };
  const worktreeRemove: HookCallback = async (input) => {
    if (input.hook_event_name !== "WorktreeRemove") return {};
    try {
      await host.removeWorktree(input.worktree_path);
      return {};
    } catch (error) {
      host.log.warn(`worktree ${input.worktree_path} could not be removed`, errorMessage(error));
      throw new Error(`Chauffeur could not remove the worktree: ${errorMessage(error)}`);
    }
  };
  const bash =
    confinement === "design"
      ? [guardWorktreeAdd, guardAddRepo, guardDesignReadOnly]
      : confinement === "exploration"
        ? [guardWorktreeAdd, guardAddRepo, guardReadOnly]
        : [guardWorktreeAdd, guardAddRepo];
  if (unattended) bash.push(guardUnattended(unattended));
  if (automation) bash.push(bashGuardOf((command) => automationRefusal(command, automation)));
  const preToolUse: HookCallbackMatcher[] = [{ matcher: "Bash", hooks: bash }];
  // A review fix's chat: no MCP tool but Chauffeur's and read-only ones, whatever the permission
  // mode allows.
  if (unattended) preToolUse.push({ hooks: [guardUnattendedTools(readOnlyTool)] });
  if (automation) preToolUse.push({ hooks: [guardAutomationTools(automation, readOnlyTool)] });
  if (connected) preToolUse.push({ matcher: "mcp__.*", hooks: [allowReads(connected)] });
  // Every tool, no matcher: the guards pick the file-writing ones (and Bash) by name themselves.
  // A confined session's guard says why the board is refused, rather than why its own folder
  // is the only one it writes.
  if (confinement) preToolUse.push({ hooks: [guardWrites(folder, board)] });
  else if (board) preToolUse.push({ hooks: [guardBoard(board)] });
  if (sources && sources.clones.length > 0) preToolUse.push({ hooks: [guardClones(sources.clones, sources.cwd)] });
  // Publishing a screen to claude.ai is asked each time, whatever the mode decides (auto mode's
  // classifier could run it): the hook's ask comes on top of the settings' ask rule.
  if (confinement === "design") preToolUse.push({ matcher: "Artifact", hooks: [askEachTime] });
  return {
    PreToolUse: preToolUse,
    WorktreeCreate: [{ hooks: [worktreeCreate], timeout: WORKTREE_HOOK_TIMEOUT_S }],
    WorktreeRemove: [{ hooks: [worktreeRemove], timeout: WORKTREE_HOOK_TIMEOUT_S }],
    ...(automation ? { Stop: [{ hooks: [remindOfResult(host)] }] } : {}),
  };
}

export const RESULT_REMINDER =
  "Chauffeur: this run has not said how it went. Call `finish_run` with `done`, `partial` or `blocked` and one sentence " +
  "for the user, then end your turn.";

/**
 * Stop, in a routine's run: about to end its turn without a word of how the run went, the agent is
 * reminded of it, once. Not while a subagent or a workflow still works for it: it wakes the agent,
 * which says it then.
 */
export function remindOfResult(host: Pick<SessionHost, "owesResult" | "log">): HookCallback {
  let reminded = false;
  return async (input) => {
    if (input.hook_event_name !== "Stop" || reminded) return {};
    if (input.background_tasks?.some((task) => WAKES.has(task.type))) return {};
    try {
      if (!(await host.owesResult())) return {};
    } catch (error) {
      host.log.warn("could not tell whether the run said how it went", errorMessage(error));
      return {};
    }
    reminded = true;
    // Has it go on, without the notice of a hook that failed that `decision: "block"` leaves in the conversation.
    return { hookSpecificOutput: { hookEventName: "Stop", additionalContext: RESULT_REMINDER } };
  };
}

/** The background tasks that are the run's own work, not a command it left running (a server). */
const WAKES = new Set(["subagent", "workflow"]);

/** PreToolUse on Bash: denies `git worktree add` and names the Chauffeur command to use. */
export const guardWorktreeAdd: HookCallback = bashGuard(runsGitWorktreeAdd, WORKTREE_ADD_DENIAL);

/** PreToolUse on Bash: denies `chauffeur add-repo`, which would skip the user's say; names the tool. */
export const guardAddRepo: HookCallback = bashGuard(runsChauffeurAddRepo, ADD_REPO_DENIAL);

/** PreToolUse on Bash, in a review fix's chat: denies merges, pushes to a base branch and forge writes but a draft. */
export function guardUnattended(protectedBranches: string[]): HookCallback {
  return bashGuardOf((command) => unattendedRefusal(command, protectedBranches));
}

function bashGuardOf(refusalOf: (command: string) => string | undefined): HookCallback {
  return async (input) => {
    if (input.hook_event_name !== "PreToolUse") return {};
    const command = commandOf(input.tool_input);
    const refusal = command === undefined ? undefined : refusalOf(command);
    return refusal === undefined ? {} : denied(refusal);
  };
}

/** PreToolUse on every tool, in a routine's run: denies the MCP tools that send a change out before the user's yes. */
export function guardAutomationTools(guard: AutomationGuard, readOnlyTool: ReadOnlyTool): HookCallback {
  return async (input) => {
    if (input.hook_event_name !== "PreToolUse") return {};
    if (automationToolRefusal(input.tool_name, guard) === undefined) return {};
    const refusal = automationToolRefusal(input.tool_name, guard, await readOnlyTool(input.tool_name));
    return refusal === undefined ? {} : denied(refusal);
  };
}

/** Whether an MCP tool, by its full name (`mcp__<server>__<tool>`), is one its server marks read-only. */
export type ReadOnlyTool = (toolName: string) => Promise<boolean>;

/**
 * PreToolUse on every tool, in a review fix's chat: denies MCP tools that are neither Chauffeur's
 * nor marked read-only by their server.
 */
export function guardUnattendedTools(readOnlyTool: ReadOnlyTool): HookCallback {
  return async (input) => {
    if (input.hook_event_name !== "PreToolUse") return {};
    if (unattendedToolRefusal(input.tool_name) === undefined) return {};
    const refusal = unattendedToolRefusal(input.tool_name, await readOnlyTool(input.tool_name));
    return refusal === undefined ? {} : denied(refusal);
  };
}

/** PreToolUse on MCP tools: one of a connection that only lets this session read runs unasked, whatever the mode; what the user refuses is still refused. */
export function allowReads(connected: Connected): HookCallback {
  return async (input) => {
    if (input.hook_event_name !== "PreToolUse" || !connected(input.mcp_server)?.reads_only) return {};
    return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow" } };
  };
}

/** PreToolUse on Bash, in an exploration: denies git and GitHub writes, even once approved. */
export const guardReadOnly: HookCallback = bashGuard(writesOutsideTheCheckout, READ_ONLY_DENIAL);

/** PreToolUse on Bash, in a design chat: the same refusals, worded for a designer. */
export const guardDesignReadOnly: HookCallback = bashGuard(writesOutsideTheCheckout, DESIGN_READ_ONLY_DENIAL);

/**
 * PreToolUse on every tool, in a confined session: Write and Edit only into its write folder (an
 * exploration's plans, a design chat's screens), NotebookEdit nowhere, even when a permission rule
 * allows them. Without a folder (an exploration without plans folder), no file is written. The
 * board, when given, is refused as `guardBoard` refuses it.
 */
export function guardWrites(folder: WriteFolder | undefined, board?: string): HookCallback {
  return async (input) => {
    if (input.hook_event_name !== "PreToolUse") return {};
    const refusal =
      (board ? boardWriteRefusal(board, input.tool_name, input.tool_input, input.cwd) : undefined) ??
      writeRefusal(folder, input.tool_name, input.tool_input, input.cwd);
    return refusal === undefined ? {} : denied(refusal);
  };
}

/** PreToolUse on every tool: Write, Edit and MultiEdit never write the board, `update_board` changes it. */
function guardBoard(board: string): HookCallback {
  return async (input) => {
    if (input.hook_event_name !== "PreToolUse") return {};
    const refusal = boardWriteRefusal(board, input.tool_name, input.tool_input, input.cwd);
    return refusal === undefined ? {} : denied(refusal);
  };
}

/** The denial for a tool call that writes outside the write folder, or undefined. */
export function writeRefusal(folder: WriteFolder | undefined, toolName: string, toolInput: unknown, cwd?: string): string | undefined {
  if (!writesFiles(toolName)) return undefined;
  if (!folder) return NO_PLANS_DENIAL;
  const why = planWriteRefusal(toolName, toolInput, folder.dir, typeof cwd === "string" && cwd ? cwd : folder.cwd, folder.kind);
  if (why === undefined) return undefined;
  return folder.kind === "design" ? designGuardDenial(folder.dir, why) : planGuardDenial(folder.dir, why);
}

/**
 * PreToolUse on every tool: no file tool writes into one of the workspace's source clones, and no
 * shell command that writes and names one runs (docs/adr/claude-code-import.md); the refusal names
 * the worktree to use instead. `cwd` is where relative paths resolve when the call does not say.
 */
export function guardClones(clones: SourceClone[], cwd: string): HookCallback {
  const all = withRealPaths(clones);
  return async (input) => {
    if (input.hook_event_name !== "PreToolUse") return {};
    const from = typeof input.cwd === "string" && input.cwd ? input.cwd : cwd;
    let refusal: string | undefined;
    if (input.tool_name !== "Bash") refusal = cloneWriteRefusal(input.tool_name, input.tool_input, from, all);
    else {
      const command = commandOf(input.tool_input);
      refusal = command === undefined ? undefined : cloneCommandRefusal(command, from, all);
    }
    return refusal === undefined ? {} : denied(refusal);
  };
}

/** PreToolUse: the user is asked, whatever the permission mode or the rules say. */
export const askEachTime: HookCallback = async (input) => {
  if (input.hook_event_name !== "PreToolUse") return {};
  return {
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "ask",
      permissionDecisionReason: "A design chat asks before each publication to claude.ai",
    },
  };
};

function bashGuard(refused: (command: string) => boolean, reason: string): HookCallback {
  return async (input) => {
    if (input.hook_event_name !== "PreToolUse") return {};
    const command = commandOf(input.tool_input);
    if (command === undefined || !refused(command)) return {};
    return denied(reason);
  };
}

function denied(reason: string): HookJSONOutput {
  return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason } };
}

/** The shell command a Bash call's input carries. */
function commandOf(toolInput: unknown): string | undefined {
  const command: unknown = typeof toolInput === "object" && toolInput !== null ? Reflect.get(toolInput, "command") : undefined;
  return typeof command === "string" ? command : undefined;
}
