import type {
  McpServerStatus,
  ModelInfo,
  Options,
  PermissionMode,
  SDKControlGetContextUsageResponse,
  SDKControlInitializeResponse,
  SDKControlSetPermissionModeResponse,
  SDKMessage,
  SDKUserMessage,
  SlashCommand,
} from "@anthropic-ai/claude-agent-sdk";
import type { SessionHost } from "../../src/agents/agent.ts";
import type { QueryLike } from "../../src/agents/claude/session.ts";
import { silentLogger } from "../../src/log.ts";
import type {
  ChatEvent,
  ToolAddRepoResult,
  ToolDelegateParams,
  ToolDelegateResult,
  ToolDelegateStarted,
  ToolListReposResult,
  ToolSaveRunCommandParams,
  ToolSaveRunCommandResult,
  LoginSessionInfo,
  Board,
  BoardOp,
  ProposedChange,
  RunOutcome,
} from "../../src/protocol.ts";
import { AsyncQueue } from "../../src/util/async-queue.ts";
import { CommandQueue } from "./command-queue.ts";

export { flush } from "./flush.ts";

export class FakeHost implements SessionHost {
  readonly chatId = "chat-1";
  readonly log = silentLogger;
  readonly events: ChatEvent[] = [];
  readonly worktrees: string[] = [];
  readonly removed: string[] = [];
  readonly observed: string[] = [];
  endedCount = 0;
  worktreeError: Error | undefined;

  emit(event: ChatEvent): void {
    this.events.push(event);
  }

  async createWorktree(name: string): Promise<string> {
    if (this.worktreeError) throw this.worktreeError;
    this.worktrees.push(name);
    return `/workspaces/w/.worktrees/${name}`;
  }

  async removeWorktree(path: string): Promise<void> {
    if (this.worktreeError) throw this.worktreeError;
    this.removed.push(path);
  }

  async observeWorktree(path: string): Promise<void> {
    this.observed.push(path);
  }

  /** The repos `listRepos` answers: web in the workspace, analytics not. */
  repos: ToolListReposResult = {
    workspace: "w",
    explore: false,
    state: "ready",
    repos: [
      { name: "web", description: "The monolith", path: "/workspaces/w/web" },
      { name: "analytics", description: "Dashboards", path: null },
    ],
  };
  readonly added: string[] = [];
  addRepoError: Error | undefined;

  async listRepos(): Promise<ToolListReposResult> {
    return this.repos;
  }

  async addRepo(repo: string): Promise<ToolAddRepoResult> {
    if (this.addRepoError) throw this.addRepoError;
    this.added.push(repo);
    return { path: `/workspaces/w/${repo}`, branch: "tester/w", setup: true };
  }

  /** The run commands kept, and the daemon's refusal. */
  readonly runCommands: Array<Omit<ToolSaveRunCommandParams, "chat_id">> = [];
  runCommandError: Error | undefined;

  async saveRunCommand(command: Omit<ToolSaveRunCommandParams, "chat_id">): Promise<ToolSaveRunCommandResult> {
    if (this.runCommandError) throw this.runCommandError;
    this.runCommands.push(command);
    return { name: command.name ?? "dev", file: command.keep === "team" ? `${command.repo}/.chauffeur/settings.toml` : null };
  }

  /** The sessions asked for, and what the daemon answers (a declined login: an error). */
  readonly ensured: string[] = [];
  ensureError: Error | undefined;

  /** What the agent put to the user, and the answers it recorded; `refusal` is the daemon's. */
  readonly proposed: ProposedChange[] = [];
  readonly recorded: Array<{ accepted: boolean; note?: string }> = [];
  refusal: Error | undefined;

  async propose(what: ProposedChange): Promise<void> {
    if (this.refusal) throw this.refusal;
    this.proposed.push(what);
  }

  async recordAnswer(accepted: boolean, note?: string): Promise<void> {
    if (this.refusal) throw this.refusal;
    this.recorded.push({ accepted, note });
  }

  /** How the run said it went; whether it has still to say it. */
  readonly finished: Array<{ outcome: RunOutcome; summary: string }> = [];
  owes = false;

  async finishRun(outcome: RunOutcome, summary: string): Promise<void> {
    if (this.refusal) throw this.refusal;
    this.finished.push({ outcome, summary });
  }

  async owesResult(): Promise<boolean> {
    if (this.refusal) throw this.refusal;
    return this.owes;
  }

  async sessionEnsure(name: string): Promise<LoginSessionInfo> {
    this.ensured.push(name);
    if (this.ensureError) throw this.ensureError;
    return {
      name,
      label: "AWS SSO (staging)",
      repo: "web",
      state: "holds",
      expires_at: "2030-01-01T00:00:00+00:00",
      checked_at: "2026-11-23T10:00:00Z",
      logging_in: false,
      remote_login: false,
    };
  }

  /** The board the daemon answers, the changes asked of it, and its refusal. */
  board: Board = { steps: [], note: { text: "", version: 0 } };
  readonly boardChanges: BoardOp[][] = [];
  boardError: Error | undefined;

  async readBoard(): Promise<Board> {
    if (this.boardError) throw this.boardError;
    return this.board;
  }

  async updateBoard(ops: BoardOp[]): Promise<Board> {
    if (this.boardError) throw this.boardError;
    this.boardChanges.push(ops);
    return this.board;
  }

  /** The tasks given to subagents, and the subagents interrupted. */
  readonly delegated: Array<Omit<ToolDelegateParams, "chat_id">> = [];
  readonly stopped: string[] = [];
  readonly detached: string[] = [];
  delegateError: Error | undefined;
  /** What the daemon says it chose otherwise than asked. */
  delegateNotice: string | null = null;
  private readonly answers = new Map<string, (result: ToolDelegateResult) => void>();

  async delegate(params: Omit<ToolDelegateParams, "chat_id">): Promise<ToolDelegateStarted> {
    if (this.delegateError) throw this.delegateError;
    this.delegated.push(params);
    return {
      chat: params.chat ?? `sub-${this.delegated.length}`,
      agent: params.agent ?? "claude",
      title: "Review the diff",
      model: params.model ?? null,
      effort: params.effort ?? null,
      notice: this.delegateNotice,
    };
  }

  /** Pending until the test answers for the subagent (`answerFor`). */
  delegateWait(child: string): Promise<ToolDelegateResult> {
    return new Promise((resolve) => this.answers.set(child, resolve));
  }

  answerFor(child: string, result: Partial<ToolDelegateResult> = {}): void {
    this.answers.get(child)?.({
      chat: child,
      agent: "codex",
      title: "Review the diff",
      status: "idle",
      outcome: "success",
      error: null,
      text: "LGTM",
      ...result,
    });
  }

  async delegateStop(child: string): Promise<void> {
    this.stopped.push(child);
  }

  async delegateDetach(child: string): Promise<void> {
    this.detached.push(child);
  }

  ended(): void {
    this.endedCount++;
  }

  types(): string[] {
    return this.events.map((event) => event.type);
  }
}

/**
 * Stands in for the SDK's Query: the test pushes SDK messages and reads what the session sent. In
 * between, it says what becomes of each message it was given, as Claude Code does (`announces`).
 */
export class FakeQuery implements QueryLike {
  readonly sent: SDKUserMessage[] = [];
  readonly calls: string[] = [];
  readonly options: Options;
  private readonly output = new AsyncQueue<SDKMessage | Error>();
  private readonly init: Promise<SDKControlInitializeResponse>;
  private settleInit!: (error?: Error) => void;
  private sentWaiters: Array<() => void> = [];
  applyFlagSettingsError: Error | undefined;
  /** What `initializationResult()` answers, only fields the SDK declares; set before it settles. */
  initResult: Partial<SDKControlInitializeResponse> = { models: [] };

  private readonly queue = new CommandQueue((message) => {
    if (this.announces) this.output.push(message);
  });
  /** Whether the turn of what waits starts as soon as the one before has ended. */
  startsNext = true;
  /** The calls of the main conversation without a result yet, and whether its reply is still written. */
  private readonly running = new Set<string>();
  private writing = false;

  constructor(
    prompt: AsyncIterable<SDKUserMessage>,
    options: Options,
    initialized = true,
    private readonly announces = true,
  ) {
    this.options = options;
    this.init = new Promise((resolve, reject) => {
      this.settleInit = (error) => (error ? reject(error) : resolve(this.initResult as SDKControlInitializeResponse));
    });
    if (initialized) this.settleInit();
    void this.consume(prompt);
  }

  /** Completes (or fails) the initialize handshake. */
  initialize(error?: Error): void {
    this.settleInit(error);
  }

  push(...messages: SDKMessage[]): void {
    for (const message of messages) {
      this.output.push(message);
      if ((message as { parent_tool_use_id?: string | null }).parent_tool_use_id == null) this.follow(message);
    }
  }

  /** What Claude Code does, after what it has just said, with the messages that wait. */
  private follow(message: SDKMessage): void {
    if (message.type === "assistant" || message.type === "stream_event") this.queue.turn ??= [];
    if (message.type === "stream_event" && message.event.type === "message_start") this.writing = true;
    if (message.type === "stream_event" && message.event.type === "message_stop") this.writing = false;
    if (message.type === "assistant") {
      for (const block of message.message.content) if (block.type === "tool_use") this.running.add(block.id);
    }
    if (message.type === "user" && Array.isArray(message.message.content)) {
      for (const block of message.message.content) if (block.type === "tool_result") this.running.delete(block.tool_use_id);
      if (this.running.size === 0 && !this.writing) this.queue.takeIn();
    }
    if (message.type === "result") {
      this.running.clear();
      this.writing = false;
      this.queue.endTurn();
      if (this.queue.size > 0 && this.startsNext) this.queue.takeIn();
    }
  }

  /** Makes the query's iteration throw, as a crashed CLI would. */
  crash(error: Error): void {
    this.output.push(error);
  }

  /** Ends the iteration, as a CLI exiting on its own would. */
  exit(): void {
    this.output.end();
  }

  /** Resolves once the session has handed `count` messages to the SDK. */
  async waitForSent(count: number): Promise<void> {
    while (this.sent.length < count) await new Promise<void>((resolve) => this.sentWaiters.push(resolve));
  }

  async *[Symbol.asyncIterator](): AsyncIterator<SDKMessage> {
    for await (const item of this.output) {
      if (item instanceof Error) throw item;
      yield item;
    }
  }

  initializationResult(): Promise<SDKControlInitializeResponse> {
    return this.init;
  }

  interruptError: Error | undefined;

  /** Without a turn to stop, as while a message is on its way, it says yes and does nothing. */
  async interrupt(): Promise<undefined> {
    this.calls.push(this.queue.turn ? "interrupt" : "interrupt:idle");
    if (this.interruptError) throw this.interruptError;
    return undefined;
  }

  /** The messages it was asked to interrupt the turn for, in order. */
  readonly interruptedFor: string[] = [];
  /** It takes in what waits just before what it is asked reaches it, which its answer is then about. */
  takesInFirst = false;

  async sendQueuedNow(uuid: string): Promise<unknown> {
    this.interruptedFor.push(uuid);
    if (this.takesInFirst) this.queue.takeIn();
    if (!this.queue.waits(uuid)) return "nothing_waiting";
    this.calls.push("interrupt");
    if (this.interruptError) throw this.interruptError;
    return "stopped";
  }

  async cancelAsyncMessage(uuid: string): Promise<boolean> {
    this.calls.push(`cancel:${uuid}`);
    if (this.takesInFirst) this.queue.takeIn();
    return this.queue.cancel(uuid);
  }

  async setModel(model?: string): Promise<void> {
    this.calls.push(`setModel:${model}`);
  }

  /** Errors `setPermissionMode` throws, by mode (Claude Code refusing auto mode). */
  permissionModeErrors: Record<string, Error> = {};

  /** Answers as `claude -p` does: with the mode now in effect, here the one asked for. */
  async setPermissionMode(mode: PermissionMode): Promise<SDKControlSetPermissionModeResponse | undefined> {
    const error = this.permissionModeErrors[mode];
    if (error) throw error;
    this.calls.push(`setPermissionMode:${mode}`);
    return { mode };
  }

  async applyFlagSettings(settings: Record<string, unknown>): Promise<void> {
    if (this.applyFlagSettingsError) throw this.applyFlagSettingsError;
    this.calls.push(`applyFlagSettings:${JSON.stringify(settings)}`);
  }

  /** Rows `supportedModels` answers with. */
  models: ModelInfo[] = [];

  async supportedModels(): Promise<ModelInfo[]> {
    this.calls.push("supportedModels");
    return this.models;
  }

  /** Rows `supportedCommands` answers with. */
  commands: SlashCommand[] = [];

  async supportedCommands(): Promise<SlashCommand[]> {
    this.calls.push("supportedCommands");
    return this.commands;
  }

  /** What `getContextUsage` answers: the share of the context in use, in %. */
  contextPercentage = 0;
  /** The details asked of `getContextUsage`, in order. */
  readonly contextReads: string[] = [];
  contextError: Error | undefined;

  async getContextUsage(opts?: { detail?: "summary" | "full" }): Promise<SDKControlGetContextUsageResponse> {
    this.contextReads.push(opts?.detail ?? "full");
    if (this.contextError) throw this.contextError;
    return contextReading(this.contextPercentage);
  }

  /** The calls whose task `backgroundTasks` finds, by tool use id: none until a test registers one. */
  readonly foreground = new Set<string>();
  backgroundTasksError: Error | undefined;

  async backgroundTasks(toolUseId?: string): Promise<boolean> {
    this.calls.push(`background:${toolUseId}`);
    if (this.backgroundTasksError) throw this.backgroundTasksError;
    return toolUseId !== undefined && this.foreground.has(toolUseId);
  }

  stopTaskError: Error | undefined;

  async stopTask(taskId: string): Promise<void> {
    if (this.stopTaskError) throw this.stopTaskError;
    this.calls.push(`stopTask:${taskId}`);
  }

  /** The servers `mcpServerStatus` reports. */
  mcpServers: McpServerStatus[] = [];
  /** What `mcpAuthenticate` answers. */
  mcpAuthAnswer: { authUrl?: string; requiresUserAction?: boolean; callbackExpected?: boolean } = {
    authUrl: "https://mcp.example.com/authorize",
    requiresUserAction: true,
  };
  reconnectError: Error | undefined;

  async mcpServerStatus(): Promise<McpServerStatus[]> {
    return this.mcpServers;
  }

  async reconnectMcpServer(name: string): Promise<void> {
    this.calls.push(`reconnectMcpServer:${name}`);
    if (this.reconnectError) throw this.reconnectError;
  }

  async mcpAuthenticate(name: string): Promise<unknown> {
    this.calls.push(`mcpAuthenticate:${name}`);
    return this.mcpAuthAnswer;
  }

  close(): void {
    this.calls.push("close");
    this.output.end();
  }

  /** What it was sent stays unread, as on a busy machine, until `readsOn`. */
  private unread: SDKUserMessage[] | undefined;

  stopsReading(): void {
    this.unread = [];
  }

  readsOn(): void {
    const unread = this.unread ?? [];
    this.unread = undefined;
    for (const message of unread) this.read(message);
  }

  private read(message: SDKUserMessage): void {
    if (this.unread) {
      this.unread.push(message);
      return;
    }
    this.queue.add(message.uuid ?? "", message.message.content);
    if (!this.queue.turn && this.startsNext) this.queue.takeIn();
  }

  private async consume(prompt: AsyncIterable<SDKUserMessage>): Promise<void> {
    for await (const message of prompt) {
      this.sent.push(message);
      this.read(message);
      const waiters = this.sentWaiters;
      this.sentWaiters = [];
      for (const resolve of waiters) resolve();
    }
  }
}

/** Claude Code's `/context` with this share of the context in use, in %. */
export function contextReading(percentage: number): SDKControlGetContextUsageResponse {
  const total = percentage * 2_000;
  return {
    percentage,
    totalTokens: total,
    maxTokens: 200_000,
    rawMaxTokens: 200_000,
    model: "claude-opus-5-5",
    categories: [
      { name: "System prompt", tokens: 3_000, color: "promptBorder", kind: "used" },
      { name: "Messages", tokens: Math.max(0, total - 3_000), color: "purple", kind: "used" },
      { name: "MCP tools (deferred)", tokens: 9_000, color: "inactive", isDeferred: true, kind: "deferred" },
      { name: "Autocompact buffer", tokens: 33_000, color: "inactive", kind: "buffer" },
      { name: "Free space", tokens: 167_000 - total, color: "promptBorder", kind: "free" },
    ],
    gridRows: [],
    memoryFiles: [{ path: "/w/CLAUDE.md", type: "Project", tokens: 120 }],
    mcpTools: [
      { name: "mcp__linear__get_issue", serverName: "linear", tokens: 400, isLoaded: false },
      { name: "mcp__linear__list_issues", serverName: "linear", tokens: 600 },
    ],
    skills: { totalSkills: 1, includedSkills: 1, tokens: 80, skillFrontmatter: [{ name: "release", source: "projectSettings", tokens: 80 }] },
    agents: [{ agentType: "reviewer", source: "projectSettings", tokens: 50 }],
    autoCompactThreshold: 167_000,
    isAutoCompactEnabled: true,
    apiUsage: null,
  } as SDKControlGetContextUsageResponse;
}

/** Minimal SDK messages, typed loosely: tests only fill the fields the sidecar reads. */
export const sdk = {
  init(sessionId = "sess-1", model = "claude-haiku-4-5-20251001", capabilities = ["msg_lifecycle_v1", "interrupt_send_now_v1"]): SDKMessage {
    return { type: "system", subtype: "init", session_id: sessionId, model, capabilities } as SDKMessage;
  },
  text(id: string, text: string, parent: string | null = null): SDKMessage {
    return {
      type: "assistant",
      parent_tool_use_id: parent,
      message: { id, content: [{ type: "text", text }], usage: { input_tokens: 10, output_tokens: 5 } },
    } as unknown as SDKMessage;
  },
  toolUse(id: string, toolUseId: string, name: string, input: unknown): SDKMessage {
    return {
      type: "assistant",
      parent_tool_use_id: null,
      message: { id, content: [{ type: "tool_use", id: toolUseId, name, input }] },
    } as unknown as SDKMessage;
  },
  toolResult(toolUseId: string, content: unknown, isError = false): SDKMessage {
    return {
      type: "user",
      parent_tool_use_id: null,
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: toolUseId, content, is_error: isError }] },
    } as unknown as SDKMessage;
  },
  suggestion(text: string): SDKMessage {
    return { type: "prompt_suggestion", suggestion: text, uuid: "u-suggestion", session_id: "sess-1" } as unknown as SDKMessage;
  },
  result(fields: Record<string, unknown> = {}): SDKMessage {
    return {
      type: "result",
      subtype: "success",
      is_error: false,
      duration_ms: 1200,
      total_cost_usd: 0.01,
      num_turns: 1,
      result: "done",
      usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 100, cache_creation_input_tokens: 0 },
      errors: [],
      ...fields,
    } as unknown as SDKMessage;
  },
};
