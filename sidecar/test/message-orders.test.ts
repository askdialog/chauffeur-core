// A message, its taking back, "Send now", Esc and the end of a turn, in any order: hundreds of runs
// whose order is drawn from a seed, each held to the rules of `Chat`. A run that breaks one is told
// step by step; `play(<its seed>)` plays it again.
import { afterAll, beforeAll, jest, test } from "bun:test";
import { ClaudeSession, RECALL_MS } from "../src/agents/claude/session.ts";
import type { ChatEvent, SessionStartParams } from "../src/protocol.ts";
import { FakeHost } from "./support/fakes.ts";
import { type Cut, SteppedClaudeCode } from "./support/stepped-claude-code.ts";

const RUNS = 600;
const STEPS = 90;
const GRACE_MS = 10_000;

const PARAMS: SessionStartParams = {
  chat_id: "c",
  workspace_id: "w",
  agent: "claude",
  cwd: "/w",
  additional_directories: [],
  fast: false,
  ultracode: false,
  prompt_attachments: [],
  permission_mode: "default",
  read_only: false,
  prompt_suggestions: false,
  env: {},
};

/** How a run ends: its turns left to end, one last Esc, or the session stopped on the spot. */
const ENDINGS = ["left to end", "Esc", "stopped"] as const;

/** What the chat shows of a session and what its user asked, which the session is held to. */
class Chat {
  /** What happened, a line each: a moment is a place in it. */
  readonly trace: string[] = [];
  readonly problems: string[] = [];
  /** The number of the turn it shows. */
  turn: number | undefined;
  private turns = 0;
  /**
   * The messages sent, with the moment each was sent when it opened a turn, those it was told read or
   * taken back, and whether it was in doubt each time it was told not read.
   */
  private readonly messages = new Map<string, { opened: number | undefined; read: number[]; withdrawn: number[]; lost: boolean[] }>();
  /** The moments Esc was pressed on a turn it showed. */
  private readonly escs: number[] = [];
  /** The messages "Send now" was pressed for. */
  private readonly wanted = new Set<string>();
  /** The user's requests without an answer yet. */
  private readonly asked = new Set<string>();

  constructor(private readonly ending: (typeof ENDINGS)[number]) {}

  get sent(): string[] {
    return [...this.messages.keys()];
  }

  get unanswered(): boolean {
    return this.asked.size > 0;
  }

  withdrew(id: string): boolean {
    return (this.messages.get(id)?.withdrawn.length ?? 0) > 0;
  }

  sends(id: string): void {
    const opens = !this.turn && this.waiting().length === 0;
    this.messages.set(id, { opened: opens ? this.trace.length : undefined, read: [], withdrawn: [], lost: [] });
  }

  wantsNow(): void {
    for (const id of this.waiting()) this.wanted.add(id);
  }

  pressesEsc(): void {
    if (this.turn) this.escs.push(this.trace.length);
  }

  /** Follows what the user asked until it is answered. */
  awaits(what: string, answer: Promise<unknown>): void {
    this.asked.add(what);
    void answer.catch((error: unknown) => this.trace.push(`    ${what}: ${error}`)).finally(() => this.asked.delete(what));
  }

  private waiting(): string[] {
    return this.sent.filter((id) => this.messages.get(id)?.read.length === 0 && !this.withdrew(id));
  }

  /** A turn opens once the one before has ended, and its end names the messages that wait. */
  shows(event: ChatEvent): void {
    this.trace.push(`    ${[event.type, ...["message_id", "outcome", "waiting"].flatMap((key) => (event as Record<string, unknown>)[key] ?? [])].join(" ")}`);
    const now = this.trace.length;
    if (event.type === "user_message_delivered") this.messages.get(event.message_id)?.read.push(now);
    if (event.type === "user_message_withdrawn") this.messages.get(event.message_id)?.withdrawn.push(now);
    if (event.type === "user_message_undelivered") this.messages.get(event.message_id)?.lost.push(event.in_doubt === true);
    if (event.type === "turn_started") {
      if (this.turn) this.problems.push("a turn opens in another");
      this.turn = ++this.turns;
    }
    if (event.type === "turn_ended") {
      if (!this.turn) this.problems.push("a turn ends twice");
      this.turn = undefined;
      const said = event.waiting ?? [];
      if (this.ending !== "stopped" && String(said) !== String(this.waiting())) this.problems.push(`a turn's end says that "${said}" wait, not "${this.waiting()}"`);
    }
  }

  /** A turn is stopped by an Esc pressed once the chat showed it, or for a message wanted now. */
  isStopped({ turn, asked }: Cut): void {
    this.trace.push(`    Claude Code stops the turn of ${turn}${asked ? ` for ${asked}` : ""}`);
    const meant = this.escs.some((at) => turn.length === 0 || turn.some((id) => (this.messages.get(id)?.opened ?? this.messages.get(id)?.read[0] ?? Infinity) <= at));
    if (!meant && !(asked && this.wanted.has(asked))) this.problems.push(`the turn of ${turn} is stopped, which nobody asked`);
  }

  /**
   * Every turn has ended, every request has its answer, and each message was read once or taken back;
   * or, the session stopped, told not read, which is then in doubt if it was after all.
   */
  ends(read: string[]): void {
    if (this.turn) this.problems.push("a turn never ends");
    if (this.unanswered) this.problems.push(`no answer to ${[...this.asked]}`);
    for (const [id, told] of this.messages) {
      const stopped = this.ending === "stopped";
      const times = `is told read ${told.read.length} times, taken back ${told.withdrawn.length} times and not read ${told.lost.length} times`;
      const wasRead = read.filter((text) => text === id).length;
      if (told.read.length + told.withdrawn.length + told.lost.length !== 1) this.problems.push(`${id} ${times}`);
      if (!stopped && (told.lost.length > 0 || told.read.length !== wasRead)) this.problems.push(`${id} ${times}, and was read ${wasRead} times`);
      if (told.lost[0] === false && wasRead > 0) this.problems.push(`${id} was read, and is told that it was not`);
    }
  }
}

async function play(seed: number): Promise<void> {
  const draw = drawn(seed);
  const chance = (outOf: number) => draw(outOf) === 0;
  const ending = ENDINGS[seed % ENDINGS.length] ?? "stopped";
  const chat = new Chat(ending);
  const host = new FakeHost();
  host.emit = (event) => chat.shows(event);
  let claude: SteppedClaudeCode | undefined;
  const session = new ClaudeSession(PARAMS, host, {
    query: ({ prompt }) =>
      (claude = new SteppedClaudeCode(prompt, chance, (request) => chat.trace.push(`    Claude Code answers ${request}`))),
    resolveExecutable: () => undefined,
    baseEnv: {},
    initTimeoutMs: 1e9,
    contextTimeoutMs: 1e9,
    stopTimeoutMs: 1e9,
    sendNowGraceMs: GRACE_MS,
  });
  await session.start();
  const cli = claude as SteppedClaudeCode;
  cli.dawdles = chance(3);

  let cuts = 0;
  const act = async (what: string, run: () => unknown) => {
    chat.trace.push(what);
    const answer = run();
    if (answer instanceof Promise) chat.awaits(what, answer);
    await settled();
    for (; cuts < cli.cuts.length; cuts++) chat.isStopped(cli.cuts[cuts] as Cut);
  };
  const named = (what: string) => `#${chat.trace.length} ${what}`;

  const send = (id: string) =>
    act(`send ${id}`, () => {
      chat.sends(id);
      session.send(id, [], id);
    });
  const esc = () =>
    act(named("Esc"), () => {
      chat.pressesEsc();
      return session.interrupt();
    });
  const sendNow = () =>
    act(named("send now"), () => {
      chat.wantsNow();
      return session.sendNow();
    });
  const withdraw = (id: string) =>
    act(named(`withdraw ${id}`), async () => {
      const already = chat.withdrew(id);
      const withdrawn = await session.withdraw(id);
      if (!already && withdrawn !== chat.withdrew(id)) chat.problems.push(`withdraw ${id} answers ${withdrawn}`);
    });
  const timePasses = () => act("time passes", () => jest.advanceTimersByTime(GRACE_MS));

  let messages = 0;
  const user = async () => {
    const pick = draw(20);
    if (pick < 9) await send(`${chance(8) ? "/compact " : ""}m${++messages}`);
    else if (pick < 12) await withdraw(chat.sent.at(-1 - draw(3)) ?? "nothing");
    else if (pick < 15) await sendNow();
    else if (pick < 18) await esc();
    else await timePasses();
  };
  const claudeCode = async () => {
    const pick = draw(3);
    if (pick === 0) await act("reads", () => cli.reads());
    else if (pick === 1) await act("says", () => cli.says());
    else await act("works", () => cli.works());
  };
  /** All that was sent is read, all that was said is heard, and Claude Code goes on as told, until nothing moves. */
  const settles = async (goesOn: () => boolean) => {
    for (let still = 0; still < 20; still++) {
      const moved = [cli.says(), cli.reads(), goesOn()];
      if (moved.includes(true)) still = 0;
      await act("-", () => {});
    }
  };
  const rests = () => {
    cli.hurries = true;
    cli.dawdles = false;
    return settles(() => cli.works());
  };

  for (let step = 0; step < STEPS; step++) {
    const pick = draw(13);
    if (pick < 9) await claudeCode();
    else if (pick < 12) await user();
    else if (ending !== "Esc") await act("wakes", () => cli.wakes());
  }
  if (ending === "Esc") {
    if (chance(2)) {
      // On a turn of one message, wherever it stands by then.
      await rests();
      await send("last");
      for (let left = draw(30); left > 0; left--) await claudeCode();
    }
    // One more may still be on its way when Esc is pressed.
    if (chance(3)) await send("late");
    const shown = chat.turn;
    await esc();
    // Claude Code starts what waits, and goes no further of itself in the turn that runs.
    await settles(() => cli.starts() || cli.finishes());
    if (shown && chat.turn === shown && cli.running) chat.problems.push(`Esc leaves the turn of ${cli.running} running`);
  }
  if (ending === "stopped") {
    await act("stop", () => session.stop());
    // Claude Code goes on for a while, and may be too busy to hear what it is asked.
    for (let left = draw(12); left > 0; left--) await claudeCode();
    await act("time passes", () => jest.advanceTimersByTime(RECALL_MS));
    // What Claude Code had said by then is gone through first.
    for (let left = 100; left > 0 && chat.unanswered; left--) await settled();
  } else {
    await rests();
    await timePasses();
    await rests();
    if (session.keptBy().length > 0) chat.problems.push(`the session is kept by ${session.keptBy()}`);
  }
  chat.ends(cli.taken);
  await session.stop();
  if (chat.problems.length > 0) throw new Error(`seed ${seed}, ${ending}: ${chat.problems.join("; ")}\n${chat.trace.join("\n")}`);
}

/** Whole numbers below `outOf`, the same ones for a seed (mulberry32). */
function drawn(seed: number): (outOf: number) => number {
  let state = seed;
  return (outOf) => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) % outOf;
  };
}

/** Lets the promises settle without a timer: those are the run's to move. */
async function settled(): Promise<void> {
  for (let i = 0; i < 60; i++) await null;
}

beforeAll(() => {
  jest.useFakeTimers();
});
afterAll(() => {
  jest.useRealTimers();
});

test("in any order, a message is read once, taken back or said unread, a turn that opens ends, and one is stopped only when asked", async () => {
  for (let seed = 0; seed < RUNS; seed++) await play(seed);
}, 60_000);
