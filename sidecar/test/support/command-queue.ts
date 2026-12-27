import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";

/** What Claude Code says of a message it was given, outside the SDK's types. */
const said = (uuid: string, state: "queued" | "started" | "completed" | "cancelled"): SDKMessage =>
  ({ type: "command_lifecycle", command_uuid: uuid, state, uuid: `${uuid}-${state}`, session_id: "sess-1" }) as unknown as SDKMessage;

/**
 * The messages Claude Code was given, and what it says of each, as seen from 2.1.303 to 2.1.354: a
 * turn takes in all that wait when it starts, and again between two of its replies. A slash command
 * runs alone.
 */
export class CommandQueue {
  private readonly queued: { uuid: string; command: boolean }[] = [];
  /** The messages of the turn under way, by uuid; undefined when none runs. */
  turn: string[] | undefined;

  constructor(private readonly say: (message: SDKMessage) => void) {}

  get size(): number {
    return this.queued.length;
  }

  waits(uuid: string): boolean {
    return this.queued.some((message) => message.uuid === uuid);
  }

  add(uuid: string, content: unknown): void {
    this.queued.push({ uuid, command: typeof content === "string" && content.startsWith("/") });
    this.say(said(uuid, "queued"));
  }

  /** Takes in what waits, starting a turn when none runs. */
  takeIn(): string[] {
    const command = this.queued.findIndex((message) => message.command);
    const count = command < 0 ? this.queued.length : command === 0 && !this.turn ? 1 : command;
    const taken = this.queued.splice(0, count).map((message) => message.uuid);
    this.turn = [...(this.turn ?? []), ...taken];
    for (const uuid of taken) this.say(said(uuid, "started"));
    return taken;
  }

  cancel(uuid: string): boolean {
    const index = this.queued.findIndex((message) => message.uuid === uuid);
    if (index < 0) return false;
    this.queued.splice(index, 1);
    this.say(said(uuid, "cancelled"));
    return true;
  }

  endTurn(state: "completed" | "cancelled" = "completed"): void {
    const ended = this.turn ?? [];
    this.turn = undefined;
    for (const uuid of ended) this.say(said(uuid, state));
  }
}
