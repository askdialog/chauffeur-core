// Settings › Global instructions (docs/adr/memory-in-the-agents-own-files.md): how the page sorts
// the instructions the daemon read from Claude Code's and Codex's own files, and the change it
// sends back with the versions shown, so that a file changed meanwhile is never overwritten.

import type { GlobalInstructions, Instruction, InstructionAgent, InstructionAt, InstructionChange, InstructionChangeParams, InstructionPlace } from "@chauffeur/protocol";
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

/** Its places in the files holding it, as a change names them. */
export function placesOf(instruction: Instruction): InstructionAt[] {
  return holders(instruction).map((agent) => ({ agent, nth: instruction[agent]?.nth ?? 0 }));
}

/** An instruction's words, as the daemon pairs the two files' instructions: spacing aside. */
export function wordsOf(text: string): string {
  return text.split(/\s+/).filter(Boolean).join(" ");
}

/** The words more than one instruction of the page holds, counted once per reading. */
export function repeatedWords(all: GlobalInstructions): Set<string> {
  const seen = new Set<string>();
  const repeated = new Set<string>();
  for (const instruction of all.instructions) {
    const words = wordsOf(instruction.text);
    if (seen.has(words)) repeated.add(words);
    seen.add(words);
  }
  return repeated;
}

/** A key that stays the same for an instruction when others are added or removed around it, so
 *  that a draft stays with its row. An instruction whose words repeat cannot be told from its
 *  copies once a file changed: its key changes with the files, and its draft goes. */
export function rowKey(instruction: Instruction, all: GlobalInstructions, repeated: Set<string>): string {
  const at = (where: InstructionPlace | undefined) => (where ? `${where.headings.join(" › ")}#${where.nth}` : "-");
  const versions = repeated.has(wordsOf(instruction.text)) ? [all.claude.version ?? "", all.codex.version ?? ""] : [];
  return [instruction.text, at(instruction.claude), at(instruction.codex), ...versions].join("\n");
}

/** The agents a change may touch: those whose file can be read and written. */
export function writable(all: GlobalInstructions): InstructionAgent[] {
  return (["claude", "codex"] as const).filter((agent) => !all[agent].problem);
}

/** Where an instruction sits in a file: its headings, outermost first. */
export function place(at: InstructionPlace | undefined): string {
  return at?.headings.filter(Boolean).join(" › ") ?? "";
}

export function changeParams(all: GlobalInstructions, change: InstructionChange): InstructionChangeParams {
  return { change, claude_version: all.claude.version, codex_version: all.codex.version };
}

/** Whether the daemon refused because a file is not as the page showed it: the page reads the
 *  files again. */
export function changedMeanwhile(error: unknown): boolean {
  return error instanceof RpcCallError && error.code === ErrorCode.CONFLICT && typeof error.data === "object" && error.data !== null && "changed" in error.data;
}
