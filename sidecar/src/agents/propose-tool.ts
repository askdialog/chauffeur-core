// How a routine's run puts a change to the user before any pull request
// (docs/adr/automations-propose.md): `propose_change` records it, and `record_answer` the answer
// when they gave it in the chat rather than in their Inbox. The guard (automation-guard.ts) keeps
// the change in the workspace until then.

import { z } from "zod";
import { errorMessage } from "../log.ts";
import type { JsonValue, ProposedChange } from "../protocol.ts";
import { CHAUFFEUR_TOOLS, type ToolText } from "./repo-tools.ts";

export const PROPOSE_CHANGE = "propose_change";
export const RECORD_ANSWER = "record_answer";
export const PROPOSE_CHANGE_TOOL = `mcp__${CHAUFFEUR_TOOLS}__${PROPOSE_CHANGE}`;
export const RECORD_ANSWER_TOOL = `mcp__${CHAUFFEUR_TOOLS}__${RECORD_ANSWER}`;

export const PROPOSE_CHANGE_DESCRIPTION =
  "Put a change to the code to the user, who decides in their Inbox: this run opens no pull request before their yes. " +
  "Call it once, with the change most worth making, then end your turn: their answer comes to you as a message in " +
  "this chat, maybe days later. Write each part short, in the user's language, for someone who has not read the code: " +
  "no file dump, no jargon you did not explain. Called again before they answered, it replaces what you proposed. Not " +
  "for a change that only touches documentation or translated texts, or only adds tests: open its pull request yourself.";

export const RECORD_ANSWER_DESCRIPTION =
  "Record the user's answer to the change you proposed, when they gave it in this chat instead of in their Inbox. Only " +
  "for a clear yes or no they wrote themselves: a question of theirs is not one, answer it and wait. With a yes, go on " +
  "and make the change; with a no, undo what you wrote for it.";

export const PROPOSE_CHANGE_INPUT = z.object({
  title: z.string().describe("What you found, in one sentence: an order opens without being logged in, if you know its number."),
  evidence: z.string().describe("How you know: the test, the figure, the lines that show it."),
  impact: z.string().describe("Why it matters: what it costs or exposes, and what it does not."),
  change: z.string().describe("What you would change, and how much (1 file, about 10 lines)."),
  unverified: z.string().optional().describe("What you did not check; left out when there is nothing."),
  question: z.string().describe("The question they answer by yes or no: Is it a real flaw?"),
  yes: z.string().optional().describe("The button that says yes, a few words: Yes, fix it."),
  no: z.string().optional().describe("The button that says no: No, false alarm."),
});

export const RECORD_ANSWER_INPUT = z.object({
  accepted: z.boolean().describe("Whether they said yes."),
  note: z.string().optional().describe("What they added, in their words."),
});

/** A tool's input as the JSON schema Codex and Vibe are given. */
export function schemaOf(input: z.ZodType): JsonValue {
  const { $schema: _, ...schema } = z.toJSONSchema(input);
  return schema as JsonValue;
}
export const PROPOSE_CHANGE_SCHEMA = schemaOf(PROPOSE_CHANGE_INPUT);
export const RECORD_ANSWER_SCHEMA = schemaOf(RECORD_ANSWER_INPUT);

/** What the tools need from the daemon, scoped to the chat. */
export interface ProposeToolsHost {
  propose(what: ProposedChange): Promise<void>;
  recordAnswer(accepted: boolean, note?: string): Promise<void>;
}

export async function proposeChange(host: ProposeToolsHost, input: unknown): Promise<ToolText> {
  const parsed = PROPOSE_CHANGE_INPUT.safeParse(input);
  if (!parsed.success) return { text: `Say every part of the change: ${z.prettifyError(parsed.error)}`, error: true };
  try {
    await host.propose(parsed.data);
    return { text: "Proposed. End your turn now, with one or two sentences saying what you propose: the user's answer comes to you in this chat.", error: false };
  } catch (error) {
    return { text: `Chauffeur could not put the change to the user: ${errorMessage(error)}`, error: true };
  }
}

export async function recordAnswer(host: ProposeToolsHost, input: unknown): Promise<ToolText> {
  const parsed = RECORD_ANSWER_INPUT.safeParse(input);
  if (!parsed.success) return { text: `Say whether they accepted: ${z.prettifyError(parsed.error)}`, error: true };
  const { accepted, note } = parsed.data;
  try {
    await host.recordAnswer(accepted, note);
    return { text: accepted ? "Recorded: make the change, then push it and open its pull request. The user merges it." : "Recorded: it will not be proposed again. Undo what you wrote for it.", error: false };
  } catch (error) {
    return { text: `Chauffeur could not record the answer: ${errorMessage(error)}`, error: true };
  }
}
