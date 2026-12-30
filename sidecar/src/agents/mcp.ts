// Where a session's MCP servers stand, for both agents: each agent reads its servers its own way
// (Claude Code's `mcpServerStatus`, Codex's `mcpServerStatus/list` and startup notifications) and
// hands them here; the tracker tells the daemon when they change (`mcp_status`), notes the servers
// a tool call needed while they were broken (`failed_call`, what the app notifies about), and
// watches a login the user finishes in a browser until the server connects.

import { type ChatEvent, ErrorCode, type McpServer, type McpStatus } from "../protocol.ts";
import { RpcError } from "../rpc/peer.ts";

const BROKEN: ReadonlySet<McpStatus> = new Set(["needs_auth", "failed"]);

/** How often servers still connecting are read again, and for how long after the session starts. */
const PENDING_POLL_MS = 3_000;
const PENDING_POLL_FOR_MS = 60_000;
const STATUS_POLL_MS = 30_000;
/** How often a server whose login was started is read again, and for how long. */
const LOGIN_POLL_MS = 3_000;
const LOGIN_POLL_FOR_MS = 5 * 60_000;
/** How often a server the user connects is read while it still starts, and for how long. */
const SETTLE_POLL_MS = 500;
const SETTLE_FOR_MS = 20_000;
/** How long after its start a session may still leave a server out of its list. */
const LISTED_WITHIN_MS = 10_000;

export interface McpTrackerDeps {
  emit: (event: ChatEvent) => void;
  /** The servers as the agent reports them now. */
  read: () => Promise<McpServer[]>;
  log?: (message: string) => void;
  /** Overridable in tests. */
  setTimeout?: (fn: () => void, ms: number) => unknown;
  clearTimeout?: (handle: unknown) => void;
  now?: () => number;
}

/** The part of a tool's name that names its server: `mcp__claude_ai_Linear__list_issues` → `claude_ai_Linear`. */
export function mcpToolServer(toolName: string): string | undefined {
  const match = /^mcp__(.+?)__/.exec(toolName);
  return match?.[1];
}

/** Server names as they appear in tool names: characters outside `[A-Za-z0-9_-]` become `_`. */
export function normalizeServerName(name: string): string {
  return name.replace(/[^A-Za-z0-9_-]/g, "_");
}

export class McpTracker {
  private servers: McpServer[] = [];
  private needed = new Set<string>();
  /** MCP tool calls in flight: tool_use_id → server name as in the tool's name. */
  private calls = new Map<string, string>();
  private reading: Promise<void> | undefined;
  private pollTimer: unknown;
  private pendingUntil = 0;
  /** When a session that has just started has listed all its servers. */
  private listedBy = 0;
  private logins = new Map<string, { until: number; timer: unknown; tick?: () => Promise<void> }>();
  private readonly attempts = new Set<{ name: string; until: number }>();
  private stopped = false;
  private readonly end = Promise.withResolvers<void>();
  private started = false;

  constructor(private readonly deps: McpTrackerDeps) {}

  /** The servers last read. */
  current(): McpServer[] {
    return this.servers;
  }

  find(name: string): McpServer | undefined {
    return this.servers.find((server) => server.name === name);
  }

  /** Follows the running session even while idle, more often while its servers connect. */
  start(): void {
    if (this.started || this.stopped) return;
    this.started = true;
    this.pendingUntil = this.now() + PENDING_POLL_FOR_MS;
    this.listedBy = this.now() + LISTED_WITHIN_MS;
    void this.refresh();
  }

  /** Reads the servers again (one read at a time; a read asked meanwhile joins it). */
  refresh(): Promise<void> {
    if (this.stopped) return Promise.resolve();
    this.reading ??= this.deps
      .read()
      .then((servers) => this.update(servers))
      .catch((error: unknown) => this.deps.log?.(`could not read the MCP servers: ${String(error)}`))
      .finally(() => {
        this.reading = undefined;
        this.schedulePoll();
      });
    return this.reading;
  }

  /**
   * A server as read now, once it is done starting: in a session that has just started it is
   * pending, or not listed yet, for a few seconds, which does not say whether it needs a login.
   * Whatever the agent answers, no later than `SETTLE_FOR_MS`, or the session's end.
   */
  async settled(name: string): Promise<McpServer | undefined> {
    let late = false;
    const limit = Promise.withResolvers<void>();
    const timer = this.schedule(() => {
      late = true;
      limit.resolve();
    }, SETTLE_FOR_MS);
    const over = Promise.race([limit.promise, this.end.promise]);
    try {
      await Promise.race([this.refresh(), over]);
      while (this.starting(name) && !late && !this.stopped) {
        let pause: unknown;
        await Promise.race([new Promise<void>((resolve) => (pause = this.schedule(resolve, SETTLE_POLL_MS))), over]);
        this.unschedule(pause);
        await Promise.race([this.refresh(), over]);
      }
    } finally {
      this.unschedule(timer);
    }
    if (this.stopped) throw new RpcError(ErrorCode.CONFLICT, "the session is not running");
    return this.find(name);
  }

  private starting(name: string): boolean {
    const server = this.find(name);
    return server === undefined ? this.now() < this.listedBy : server.status === "pending";
  }

  /** Runs the user's connection of a server: under way from now on, before its login is followed. */
  async connect<T>(name: string, run: () => Promise<T>): Promise<T> {
    const attempt = { name, until: this.now() + LOGIN_POLL_FOR_MS };
    this.attempts.add(attempt);
    try {
      return await run();
    } finally {
      this.attempts.delete(attempt);
    }
  }

  /** The servers the user is connecting. None for longer than a login is followed, even by an agent that no longer answers. */
  connecting(): string[] {
    const under = [...this.attempts, ...[...this.logins].map(([name, { until }]) => ({ name, until }))];
    return [...new Set(under.filter(({ until }) => this.now() < until).map(({ name }) => name))];
  }

  /** Takes the servers as read, tells the daemon if anything changed. */
  update(servers: McpServer[]): void {
    if (this.stopped) return;
    if (servers.some((server) => server.status === "pending" && this.find(server.name)?.status !== "pending")) {
      this.pendingUntil = this.now() + PENDING_POLL_FOR_MS;
    }
    for (const server of servers) {
      // Needed while it stays broken; a server that connects again is fine again.
      if (!BROKEN.has(server.status)) this.needed.delete(server.name);
    }
    const next = servers.map((server) => ({ ...server, failed_call: this.needed.has(server.name) }));
    const changed = JSON.stringify(next) !== JSON.stringify(this.servers);
    this.servers = next;
    if (changed) this.deps.emit({ type: "mcp_status", servers: next });
    for (const name of this.logins.keys()) {
      if (this.find(name)?.status === "connected") this.endLogin(name);
    }
    this.schedulePoll();
  }

  /**
   * Follows the session's events: an MCP tool call that fails, or that a broken server got, reads
   * the servers again and marks the server needed while it stays broken.
   */
  observe(event: ChatEvent): void {
    if (event.type === "tool_call") {
      const server = mcpToolServer(event.name);
      if (server) this.calls.set(event.tool_use_id, server);
      return;
    }
    if (event.type !== "tool_result") return;
    const tool = this.calls.get(event.tool_use_id);
    if (tool === undefined) return;
    this.calls.delete(event.tool_use_id);
    const known = this.byToolName(tool);
    if (!event.is_error && !(known && BROKEN.has(known.status))) return;
    void this.refresh().then(() => {
      const server = this.byToolName(tool);
      if (!server || !BROKEN.has(server.status) || this.needed.has(server.name)) return;
      this.needed.add(server.name);
      this.update(this.servers);
    });
  }

  /**
   * A login or reconnection was started: read again every few seconds until it connects (or
   * after a few minutes). `tick` runs before each read (Claude asks claude.ai connectors to
   * reconnect, which has no callback of its own).
   */
  watchLogin(name: string, tick?: () => Promise<void>): void {
    this.endLogin(name);
    const login = { until: this.now() + LOGIN_POLL_FOR_MS, timer: undefined as unknown, tick };
    this.logins.set(name, login);
    const poll = () => {
      if (this.stopped || this.logins.get(name) !== login) return;
      if (this.now() >= login.until) return void this.logins.delete(name);
      login.timer = this.schedule(async () => {
        await login.tick?.().catch((error: unknown) => this.deps.log?.(`reconnecting ${name}: ${String(error)}`));
        await this.refresh();
        poll();
      }, LOGIN_POLL_MS);
    };
    poll();
  }

  stop(): void {
    this.stopped = true;
    this.end.resolve();
    if (this.pollTimer !== undefined) this.unschedule(this.pollTimer);
    for (const name of [...this.logins.keys()]) this.endLogin(name);
  }

  private endLogin(name: string): void {
    const login = this.logins.get(name);
    if (!login) return;
    if (login.timer !== undefined) this.unschedule(login.timer);
    this.logins.delete(name);
  }

  private byToolName(tool: string): McpServer | undefined {
    return this.servers.find((server) => normalizeServerName(server.name) === tool);
  }

  private schedulePoll(): void {
    if (!this.started || this.stopped) return;
    if (this.pollTimer !== undefined) this.unschedule(this.pollTimer);
    const pending = this.servers.some((server) => server.status === "pending") && this.now() < this.pendingUntil;
    this.pollTimer = this.schedule(() => {
      this.pollTimer = undefined;
      void this.refresh();
    }, pending ? PENDING_POLL_MS : STATUS_POLL_MS);
  }

  private schedule(fn: () => void | Promise<void>, ms: number): unknown {
    const set = this.deps.setTimeout ?? ((f: () => void, delay: number) => setTimeout(f, delay));
    return set(() => void fn(), ms);
  }

  private unschedule(handle: unknown): void {
    const clear = this.deps.clearTimeout ?? ((h: unknown) => clearTimeout(h as ReturnType<typeof setTimeout>));
    clear(handle);
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }
}
