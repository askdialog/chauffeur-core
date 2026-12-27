// What a Claude turn waits on, the tool calls of its main conversation, and how "Send now" has the
// turn read the messages sent meanwhile without cutting it, as Claude Code's terminal does: the
// calls move to the background, so that their results come at once and the turn goes on
// (docs/adr/send-now-moves-the-work-to-the-background.md).
//
// What Claude Code moves when asked by the call's id, seen with 2.1.354: a subagent at once; a
// command once its task is registered, 3 to 7 s after its call, and not before; never an MCP call,
// a web fetch or a question to the user. Asked without an id, it says yes even when it moved
// nothing, and moves the commands of background subagents too. Chauffeur's own `delegate` is an
// MCP call that can return before its answer (delegate-tool.ts).

import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { errorMessage } from "../../log.ts";
import { DELEGATE_TOOL } from "../delegate-tool.ts";

/** The calls whose work can go on in the background. */
const MOVABLE_TOOLS = new Set(["Bash", "Agent", DELEGATE_TOOL]);

export interface TurnCallsActions {
  /** Moves the task of a call to the background; rejects with a Claude Code that cannot. */
  move(toolUseId: string): Promise<unknown>;
  /** A call that holds the turn will not move. `why` is for the log. */
  refused(why: string): void;
}

interface Call {
  tool: string;
  /** Has a `delegate` call that has begun return, its delegated chat working on. */
  detach?: AbortController;
}

export class TurnCalls {
  /** The calls without a result yet, by tool use id. */
  private readonly calls = new Map<string, Call>();
  /** When "Send now" was asked, for messages the agent has not read yet: it names the request too. */
  private askedAt: number | undefined;

  constructor(private readonly actions: TurnCallsActions) {}

  /** Whether the turn waits on a call. False: the agent writes, or has just got its results. */
  get waiting(): boolean {
    return this.calls.size > 0;
  }

  /** Whether one of the calls the turn waits on can move, now or once it has begun. */
  get movable(): boolean {
    return [...this.calls.values()].some((call) => MOVABLE_TOOLS.has(call.tool));
  }

  /** Until `settle`, the calls that hold the turn move to the background as soon as they can. */
  release(askedAt: number): void {
    if (this.askedAt === askedAt) return;
    this.askedAt = askedAt;
    for (const id of this.calls.keys()) this.move(id, askedAt);
  }

  /** The messages were read or taken back, or the turn is interrupted. */
  settle(): void {
    this.askedAt = undefined;
  }

  turnEnded(): void {
    this.calls.clear();
  }

  observe(message: SDKMessage): void {
    if (message.type === "assistant" && message.parent_tool_use_id === null) {
      for (const block of message.message.content) {
        if (block.type !== "tool_use") continue;
        this.calls.set(block.id, { tool: block.name });
        if (this.askedAt !== undefined) this.move(block.id, this.askedAt);
      }
    } else if (message.type === "user" && message.parent_tool_use_id === null && Array.isArray(message.message.content)) {
      for (const block of message.message.content) {
        if (block.type === "tool_result") this.calls.delete(block.tool_use_id);
      }
    } else if (message.type === "system" && message.subtype === "task_started" && message.is_backgrounded === false) {
      if (this.askedAt !== undefined && message.tool_use_id !== undefined) this.move(message.tool_use_id, this.askedAt);
    }
  }

  /**
   * For a `delegate` call that begins: the signal to return while its delegated chat works on. None
   * for a subagent's call: the answer, a message to the chat, would never reach the subagent.
   */
  detachSignal(toolUseId: string | undefined): AbortSignal | undefined {
    const call = toolUseId === undefined ? undefined : this.calls.get(toolUseId);
    if (!call) return undefined;
    call.detach = new AbortController();
    if (this.askedAt !== undefined) call.detach.abort();
    return call.detach.signal;
  }

  private move(id: string, askedAt: number): void {
    const call = this.calls.get(id);
    if (!call || !MOVABLE_TOOLS.has(call.tool)) return;
    if (call.tool === DELEGATE_TOOL) {
      call.detach?.abort();
      return;
    }
    this.actions.move(id).catch((error: unknown) => {
      // It may come late: the call has returned, or the messages it was asked for were read.
      if (this.askedAt === askedAt && this.calls.get(id) === call) this.actions.refused(errorMessage(error));
    });
  }
}
