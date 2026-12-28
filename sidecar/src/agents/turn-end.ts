// How a turn's end is told, the same for every agent.

import type { ChatEvent } from "../protocol.ts";

export type TurnEnded = Extract<ChatEvent, { type: "turn_ended" }>;

/** The turn's end, saying which messages wait for the next one: the agent has not read them. */
export function endLeaving(ended: TurnEnded, messages: readonly { readonly id?: string | undefined }[]): TurnEnded {
  const waiting = messages.flatMap(({ id }) => id ?? []);
  return waiting.length > 0 ? { ...ended, waiting } : ended;
}
