// Settings › Global instructions (docs/adr/memory-in-the-agents-own-files.md): how the page sorts
// the instructions the daemon read from Claude Code's and Codex's own files, and the change it
// sends back with the versions shown, so that a file changed meanwhile is never overwritten.

import type { GlobalInstructions, Instruction, InstructionAgent, InstructionChange, InstructionChangeParams } from "@chauffeur/protocol";
import { ErrorCode } from "@chauffeur/protocol";
import { RpcCallError } from "./rpc";

export const AGENT_NAMES: Record<InstructionAgent, string> = { claude: "Claude Code", codex: "Codex" };

/** The three parts of the page: what both files hold, then what only one holds. */
export function instructionParts(all: GlobalInstructions): Record<"both" | InstructionAgent, Instruction[]> {
  return {
    both: all.instructions.filter((i) => i.claude && i.codex),
    claude: all.instructions.filter((i) => i.claude && !i.codex),
    codex: all.instructions.filter((i) => !i.claude && i.codex),
  };
}

/** The files holding an instruction. */
export function holders(instruction: Instruction): InstructionAgent[] {
  return (["claude", "codex"] as const).filter((agent) => instruction[agent]);
}

/** The agents a change may touch: those whose file can be read and written. */
export function writable(all: GlobalInstructions): InstructionAgent[] {
  return (["claude", "codex"] as const).filter((agent) => !all[agent].problem);
}

/** Where an instruction sits in a file: its headings, outermost first. */
export function place(headings: string[] | undefined): string {
  return headings?.filter(Boolean).join(" › ") ?? "";
}

export function changeParams(all: GlobalInstructions, change: InstructionChange): InstructionChangeParams {
  return { change, claude_version: all.claude.version, codex_version: all.codex.version };
}

/** Whether the daemon refused because a file changed since the page showed it. */
export function changedMeanwhile(error: unknown): boolean {
  return error instanceof RpcCallError && error.code === ErrorCode.CONFLICT && typeof error.data === "object" && error.data !== null && "changed" in error.data;
}
