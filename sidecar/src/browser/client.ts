// The sidecar's side of the browser host (host.ts): started on the first browser tool call of any
// chat, given each chat's calls, told when a chat's session ends so that its context closes, and
// stopped once no chat has had a context for a while, which gives Chrome's memory back. A host
// that died (a crash, a kill) is started again at the next call; the chats that had a context are
// told that their pages are gone.

import type { Subprocess } from "bun";
import { errorMessage, type Logger } from "../log.ts";
import { type BrowserResult, type BrowserToolName, browserError } from "./tools.ts";
import { chromeMark, type HostPlace } from "./host.ts";

/** How long the host stays up without any chat's context. */
export const IDLE_STOP_MS = 5 * 60_000;
/** A tool call that takes longer has hung: the host is stopped, and the chat told. */
const CALL_TIMEOUT_MS = 3 * 60_000;

const STOPPED =
  "Chauffeur's browser stopped while this chat used it, and will start again at the next browser tool: this chat's " +
  "tabs are gone, its logins and storage are as last saved.";

export interface BrowserHostOptions {
  /** The command that runs the host: this sidecar's own binary in `browser-host` mode. */
  command?: string[];
  log: Logger;
  idleStopMs?: number;
  callTimeoutMs?: number;
  /** Overridable in tests. */
  setTimeout?: (fn: () => void, ms: number) => unknown;
  clearTimeout?: (handle: unknown) => void;
}

interface Pending {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
}

interface Running {
  process: Subprocess<"pipe", "pipe", "pipe">;
  pending: Map<number, Pending>;
}

/** The sidecar binary run as the browser host, compiled or from its sources. */
export function hostCommand(): string[] {
  return Bun.isStandaloneExecutable ? [process.execPath, "browser-host"] : [process.execPath, Bun.main, "browser-host"];
}

export class BrowserHost {
  private running: Running | undefined;
  private nextId = 1;
  /** Chats that have (or are getting) a context in the running host. */
  private readonly open = new Set<string>();
  /** Chats whose context went with a host that stopped: told once, at their next call. */
  private readonly lost = new Set<string>();
  private idleTimer: unknown;

  constructor(private readonly options: BrowserHostOptions) {}

  /** Whether the host process runs now. */
  get started(): boolean {
    return this.running !== undefined;
  }

  /** The host's process id, while it runs. */
  get pid(): number | undefined {
    return this.running?.process.pid;
  }

  /** Runs a chat's browser tool, starting the host if needed. */
  /**
   * `signal`: the agent gave up on the call (the user interrupted the turn). The call answers at
   * once, and the host cancels it.
   */
  async call(chatId: string, tool: BrowserToolName, args: unknown, browser: HostPlace, signal?: AbortSignal): Promise<BrowserResult> {
    this.cancelIdle();
    const lost = this.lost.delete(chatId);
    if (tool === "browser_close") this.open.delete(chatId);
    else this.open.add(chatId);
    let result: BrowserResult;
    try {
      const params = { chat: chatId, tool, args, chrome: browser.chrome, dir: browser.dir };
      const answer = this.request("call", params, this.options.callTimeoutMs ?? CALL_TIMEOUT_MS) as Promise<BrowserResult>;
      result = signal ? await Promise.race([answer, this.cancelled(chatId, tool, signal)]) : await answer;
    } catch (error) {
      result = browserError(`Chauffeur's browser could not run ${tool}: ${errorMessage(error)}`);
    }
    if (lost && tool !== "browser_close") result.content.unshift({ type: "text", text: STOPPED });
    this.scheduleIdle();
    return result;
  }

  private cancelled(chatId: string, tool: BrowserToolName, signal: AbortSignal): Promise<BrowserResult> {
    return new Promise((resolve) => {
      const stop = () => {
        if (this.running) void this.request("cancel", { chat: chatId }, 10_000).catch(() => {});
        resolve(browserError(`${tool} was cancelled: the user interrupted the turn.`));
      };
      if (signal.aborted) stop();
      else signal.addEventListener("abort", stop, { once: true });
    });
  }

  /** A chat's session ended: its context closes, and its memory comes back. */
  async closeChat(chatId: string): Promise<void> {
    this.lost.delete(chatId);
    if (!this.open.delete(chatId) || !this.running) return this.scheduleIdle();
    try {
      await this.request("close", { chat: chatId }, this.options.callTimeoutMs ?? CALL_TIMEOUT_MS);
    } catch (error) {
      this.options.log.warn(`could not close a chat's browser context: ${errorMessage(error)}`);
    }
    this.scheduleIdle();
  }

  /** Stops the host and its browser. */
  async stop(): Promise<void> {
    this.cancelIdle();
    const running = this.running;
    if (!running) return;
    this.lose(running);
    // Its stdin closing makes the host close the browser and exit; a host that hangs is killed.
    void running.process.stdin.end();
    const exited = await Promise.race([running.process.exited.then(() => true), sleep(5_000).then(() => false)]);
    if (!exited) running.process.kill("SIGKILL");
  }

  private request(method: string, params: unknown, timeoutMs: number): Promise<unknown> {
    const running = this.running ?? this.spawn();
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`no answer after ${Math.round(timeoutMs / 1000)} s; the browser was stopped`));
        this.options.log.warn(`the browser host did not answer ${method} in time: stopping it`);
        void this.stop();
      }, timeoutMs);
      running.pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
      void Promise.resolve(running.process.stdin.write(`${JSON.stringify({ id, method, params })}\n`)).catch(() => {});
      void Promise.resolve(running.process.stdin.flush()).catch(() => {});
    });
  }

  private spawn(): Running {
    const command = this.options.command ?? hostCommand();
    const process = Bun.spawn(command, { stdin: "pipe", stdout: "pipe", stderr: "pipe" });
    const running: Running = { process, pending: new Map() };
    this.running = running;
    this.options.log.info(`browser host started (pid ${process.pid})`);
    void this.read(running);
    void this.readLog(running);
    void process.exited.then((code) => {
      // A host killed outright leaves its Chrome behind: it is found by its mark and stopped.
      if (code !== 0) Bun.spawnSync(["pkill", "-KILL", "-f", `${chromeMark(process.pid).slice(2)}( |$)`]);
      if (this.running !== running) return;
      this.options.log.warn(`the browser host exited (code ${code}): every chat's pages are gone`);
      this.lose(running);
    });
    return running;
  }

  /** The host is gone: its calls fail, and the chats that had a context will be told. */
  private lose(running: Running): void {
    if (this.running === running) this.running = undefined;
    for (const chatId of this.open) this.lost.add(chatId);
    this.open.clear();
    for (const pending of running.pending.values()) pending.reject(new Error("the browser stopped"));
    running.pending.clear();
  }

  private async read(running: Running): Promise<void> {
    for await (const line of lines(running.process.stdout)) {
      let message: { id?: number; result?: unknown; error?: { message?: string } };
      try {
        message = JSON.parse(line) as typeof message;
      } catch {
        continue;
      }
      const pending = message.id === undefined ? undefined : running.pending.get(message.id);
      if (!pending || message.id === undefined) continue;
      running.pending.delete(message.id);
      if (message.error) pending.reject(new Error(message.error.message ?? "the browser host failed"));
      else pending.resolve(message.result);
    }
  }

  private async readLog(running: Running): Promise<void> {
    for await (const line of lines(running.process.stderr)) if (line.trim()) this.options.log.info(`browser host: ${line}`);
  }

  private scheduleIdle(): void {
    if (!this.running || this.open.size > 0) return;
    this.cancelIdle();
    const set = this.options.setTimeout ?? ((fn: () => void, ms: number) => setTimeout(fn, ms));
    this.idleTimer = set(() => {
      this.idleTimer = undefined;
      if (this.open.size > 0 || !this.running) return;
      this.options.log.info("no chat uses the browser: stopping it");
      void this.stop();
    }, this.options.idleStopMs ?? IDLE_STOP_MS);
  }

  private cancelIdle(): void {
    if (this.idleTimer === undefined) return;
    const clear = this.options.clearTimeout ?? ((h: unknown) => clearTimeout(h as ReturnType<typeof setTimeout>));
    clear(this.idleTimer);
    this.idleTimer = undefined;
  }
}

async function* lines(stream: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const decoder = new TextDecoder();
  let buffer = "";
  for await (const chunk of stream) {
    buffer += decoder.decode(chunk, { stream: true });
    let newline = buffer.indexOf("\n");
    while (newline >= 0) {
      yield buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      newline = buffer.indexOf("\n");
    }
  }
  if (buffer) yield buffer;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
