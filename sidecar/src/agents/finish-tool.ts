// How a routine's run says how it went (docs/adr/a-run-says-what-it-did.md): `finish_run`, its last
// step. The daemon keeps it, and refuses it in any other chat.

import { z } from "zod";
import { errorMessage } from "../log.ts";
import type { RunOutcome } from "../protocol.ts";
import { schemaOf } from "./propose-tool.ts";
import { CHAUFFEUR_TOOLS, type ToolText } from "./repo-tools.ts";

export const FINISH_RUN = "finish_run";
export const FINISH_RUN_TOOL = `mcp__${CHAUFFEUR_TOOLS}__${FINISH_RUN}`;

export const FINISH_RUN_DESCRIPTION =
  "Say how this run went, as its last step: the user did not watch it, and Chauffeur shows them what you say here. " +
  "`done` when you did all the run asks, even with nothing to report; `partial` when you left a part out; `blocked` " +
  "when you could not do the work and need the user. Called again, it replaces what you said. Not needed after " +
  "`propose_change`, which says it for you.";

const OUTCOMES = ["done", "partial", "blocked"] as const satisfies readonly RunOutcome[];

export const FINISH_RUN_INPUT = z.object({
  outcome: z.enum(OUTCOMES).describe("How the run went."),
  summary: z
    .string()
    .describe("One sentence for the user, in their language: what came of the run, or what is missing and what they can do about it."),
});

export const FINISH_RUN_SCHEMA = schemaOf(FINISH_RUN_INPUT);

/** What the tool needs from the daemon, scoped to the chat. */
export interface FinishToolHost {
  finishRun(outcome: RunOutcome, summary: string): Promise<void>;
}

export async function finishRun(host: FinishToolHost, input: unknown): Promise<ToolText> {
  const parsed = FINISH_RUN_INPUT.safeParse(input);
  if (!parsed.success) return { text: `Say how the run went: ${z.prettifyError(parsed.error)}`, error: true };
  try {
    await host.finishRun(parsed.data.outcome, parsed.data.summary);
    return { text: "Recorded: the user sees it. End your turn now.", error: false };
  } catch (error) {
    return { text: `Chauffeur could not record how the run went: ${errorMessage(error)}`, error: true };
  }
}
