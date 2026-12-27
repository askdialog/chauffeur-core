import type { SDKControlGetContextUsageResponse, SDKControlInitializeResponse, SDKMessage, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import type { QueryLike } from "../../src/agents/claude/session.ts";
import { AsyncQueue } from "../../src/util/async-queue.ts";
import { CommandQueue } from "./command-queue.ts";
import { contextReading, sdk } from "./fakes.ts";

/** A turn it interrupted: the texts that started it, and of the message it was asked for, if any. */
export interface Cut {
  turn: string[];
  asked: string | undefined;
}

const stream = (event: unknown) => ({ type: "stream_event", parent_tool_use_id: null, event }) as unknown as SDKMessage;

/**
 * Claude Code one step at a time, for all that can cross between it and a session. What it is sent
 * and what it says each go through a pipe, and it works in between: nothing moves but when the test
 * says so (`reads`, `says`, `works`). What becomes of a message, of one taken back and of a turn
 * interrupted is what 2.1.303 to 2.1.354 were seen to do.
 */
export class SteppedClaudeCode implements QueryLike {
  /** The texts a turn took in, in order. */
  readonly taken: string[] = [];
  readonly cuts: Cut[] = [];
  /** Its replies call no tool: every turn is on its way to its end. */
  hurries = false;
  /** It takes its time to start the turn of what waits. */
  dawdles = false;

  /** Messages on their way to `stdin`: a request asked after one can reach it first. */
  private readonly written: (() => void)[] = [];
  private readonly stdin: (() => void)[] = [];
  private readonly stdout: (() => void)[] = [];
  private readonly output = new AsyncQueue<SDKMessage>();
  private readonly texts = new Map<string, string>();
  private readonly queue = new CommandQueue((message) => this.tell(message));
  /** In its turn: about to reply, writing, waiting for calls, done but for the result; or it runs a command. */
  private doing: "nothing" | "thinking" | "writing" | "waiting" | "ending" | "command" = "nothing";
  private startedBy: string[] = [];
  private reply = "";
  /** The reply under way called a tool: another follows, once its calls have returned. */
  private called = false;
  /** The calls without a result yet, and those whose task can move to the background. */
  private readonly calls = new Set<string>();
  private readonly movable = new Set<string>();
  /** Taken back before it had them. */
  private readonly unwanted = new Set<string>();
  private readonly unanswered = new Set<(error: Error) => void>();
  private count = 0;

  constructor(
    prompt: AsyncIterable<SDKUserMessage>,
    private readonly chance: (outOf: number) => boolean,
    private readonly onAnswer: (request: string) => void,
  ) {
    void this.receive(prompt);
  }

  /** The texts that started the turn under way; undefined when it rests. */
  get running(): string[] | undefined {
    return this.doing === "nothing" ? undefined : this.startedBy;
  }

  /** Takes the next thing it was sent; false when there is none. */
  reads(): boolean {
    const message = this.stdin.length === 0 || this.chance(2) ? this.written.shift() : undefined;
    if (message) this.stdin.push(message);
    return next(this.stdin);
  }

  /** Lets the next thing it said reach the session; false when there is none. */
  says(): boolean {
    return next(this.stdout);
  }

  /** Starts the turn of what waits; false when a turn runs or nothing waits. */
  starts(): boolean {
    if (this.doing !== "nothing" || this.queue.size === 0) return false;
    this.takeIn();
    this.startedBy = this.namesOf(this.queue.turn);
    this.tell(sdk.init());
    this.doing = this.startedBy[0]?.startsWith("/") ? "command" : "thinking";
    return true;
  }

  /** Ends the turn whose last reply is over; false when there is none. */
  finishes(): boolean {
    if (this.doing !== "ending") return false;
    this.ends({ terminal_reason: "completed" });
    return true;
  }

  /** Starts a turn of its own, as when a background task ends; false when it is not at rest. */
  wakes(): boolean {
    if (this.doing !== "nothing" || this.queue.size > 0) return false;
    this.queue.turn = [];
    this.startedBy = [];
    this.tell(sdk.init());
    this.doing = "thinking";
    return true;
  }

  /** Goes on with its turn, or starts one; false when it rests. */
  works(): boolean {
    switch (this.doing) {
      case "nothing":
        return (!this.dawdles || this.chance(8)) && this.starts();
      case "thinking":
        this.reply = `reply-${++this.count}`;
        this.tell(stream({ type: "message_start", message: { id: this.reply, usage: {} } }));
        this.called = false;
        this.doing = "writing";
        return true;
      case "writing":
        this.writes();
        return true;
      case "waiting":
        this.waits();
        return true;
      case "command":
        this.ends({});
        return true;
      case "ending":
        return this.finishes();
    }
  }

  private writes(): void {
    if (this.hurries || this.chance(2)) {
      this.tell(sdk.text(this.reply, "done"));
      this.doing = this.called ? "waiting" : "ending";
    } else {
      const call = `call-${++this.count}`;
      this.called = true;
      this.calls.add(call);
      this.tell(sdk.toolUse(this.reply, call, this.chance(2) ? "Bash" : "WebFetch", {}));
      // Its result may come while the same reply goes on.
      if (this.chance(4)) {
        this.returns(call);
        return;
      }
      this.doing = "waiting";
    }
    this.tell(stream({ type: "message_stop" }));
  }

  /** The calls run: one returns, or can now move to the background. */
  private waits(): void {
    const call = [...this.calls][0];
    if (call === undefined) this.goesOn();
    else if (!this.movable.has(call) && this.chance(2)) {
      this.movable.add(call);
      this.tell({ type: "system", subtype: "task_started", task_id: call, tool_use_id: call, task_type: "local_bash", is_backgrounded: false, description: "" } as unknown as SDKMessage);
    } else this.returns(call);
  }

  private returns(call: string): void {
    this.calls.delete(call);
    this.tell(sdk.toolResult(call, "ok"));
    if (this.doing === "waiting" && this.calls.size === 0) this.goesOn();
  }

  /** Between two replies: it takes in what waits. */
  private goesOn(): void {
    this.takeIn();
    this.doing = "thinking";
  }

  private ends(fields: Record<string, unknown>, state?: "cancelled"): void {
    this.tell(sdk.result(fields));
    this.queue.endTurn(state);
    this.calls.clear();
    this.doing = "nothing";
  }

  private takeIn(): void {
    this.taken.push(...this.namesOf(this.queue.takeIn()));
  }

  interrupt(): Promise<undefined> {
    return this.request("interrupt", (answer) => {
      answer(undefined);
      if (this.interruptible) this.stops(undefined);
    });
  }

  sendQueuedNow(uuid: string): Promise<unknown> {
    return this.request(`interrupt for ${this.texts.get(uuid)}`, (answer) => {
      if (!this.queue.waits(uuid)) return answer("nothing_waiting");
      if (!this.interruptible) return answer("delivering");
      answer("stopped");
      this.stops(this.texts.get(uuid));
    });
  }

  /** Not once its last reply is over: the turn ends by itself. */
  private get interruptible(): boolean {
    return this.doing !== "nothing" && this.doing !== "ending";
  }

  private stops(asked: string | undefined): void {
    this.cuts.push({ turn: this.startedBy, asked });
    for (const call of this.calls) this.tell(sdk.toolResult(call, "rejected", true));
    this.ends({ subtype: "error_during_execution", is_error: true, terminal_reason: "aborted_streaming" }, "cancelled");
  }

  cancelAsyncMessage(uuid: string): Promise<boolean> {
    return this.request(`cancel ${this.texts.get(uuid)}`, (answer) => {
      if (!this.texts.has(uuid)) this.unwanted.add(uuid);
      answer(this.queue.cancel(uuid));
    });
  }

  backgroundTasks(call = ""): Promise<boolean> {
    return this.request(`move ${call}`, (answer) => {
      const moves = this.calls.has(call) && this.movable.has(call);
      if (moves) this.returns(call);
      answer(moves);
    });
  }

  getContextUsage(): Promise<SDKControlGetContextUsageResponse> {
    return this.request("context", (answer) => answer(contextReading(10)));
  }

  async initializationResult(): Promise<SDKControlInitializeResponse> {
    return { models: [] } as unknown as SDKControlInitializeResponse;
  }

  close(): void {
    this.output.end();
    for (const reject of this.unanswered) reject(new Error("Claude Code is gone"));
  }

  async setModel(): Promise<void> {}
  async setPermissionMode(): Promise<undefined> {}
  async applyFlagSettings(): Promise<void> {}
  async supportedModels(): Promise<[]> {
    return [];
  }
  async supportedCommands(): Promise<[]> {
    return [];
  }
  async stopTask(): Promise<void> {}

  [Symbol.asyncIterator](): AsyncIterator<SDKMessage> {
    return this.output[Symbol.asyncIterator]();
  }

  private async receive(prompt: AsyncIterable<SDKUserMessage>): Promise<void> {
    for await (const { uuid = "", message } of prompt) {
      const text = message.content as string;
      this.written.push(() => {
        this.texts.set(uuid, text);
        this.queue.add(uuid, text);
        if (this.unwanted.has(uuid)) this.queue.cancel(uuid);
      });
    }
  }

  private request<T>(what: string, serve: (answer: (value: T) => void) => void): Promise<T> {
    return new Promise((resolve, reject) => {
      this.unanswered.add(reject);
      this.stdin.push(() =>
        serve((value) => {
          this.onAnswer(what === "context" ? what : `${what}: ${value}`);
          this.stdout.push(() => resolve(value));
        }),
      );
    });
  }

  private tell(message: SDKMessage): void {
    this.stdout.push(() => this.output.push(message));
  }

  private namesOf(uuids: string[] = []): string[] {
    return uuids.map((uuid) => this.texts.get(uuid) ?? "");
  }
}

function next(pipe: (() => void)[]): boolean {
  const first = pipe.shift();
  first?.();
  return first !== undefined;
}
