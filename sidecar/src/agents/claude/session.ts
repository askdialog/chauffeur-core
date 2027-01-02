// One Claude chat: a long-lived SDK query() fed by a streaming input queue, so messages sent
// mid-turn are queued by the CLI itself.
//
// What became of a message is what Claude Code says of it (`command_lifecycle`, by uuid, seen from
// 2.1.303 to 2.1.354): it has it, a turn takes it in, it was taken back. Nothing else tells: the
// `queued_turn_count` of a result is 0 with a message about to run. A turn opens when Claude Code
// runs one, or on the message sent while it rests, never ahead for those that wait.

import { ClaudeProcess } from "./process.ts";
import { settlesWithin } from "../../util/settles-within.ts";
import { randomUUID } from "node:crypto";
import type {
  McpServerStatus as SdkMcpServerStatus,
  Options,
  PermissionMode as SdkPermissionMode,
  Query,
  SDKControlGetContextUsageResponse,
  SDKControlInitializeResponse,
  SDKMessage,
  SDKResultMessage,
  SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import {
  ErrorCode,
  type Attachment,
  type ChatEvent,
  type ContextDetail,
  type ContextUsage,
  type McpConnectResult,
  type McpServer,
  type McpStatus,
  type PermissionMode,
  type RequestResponse,
  type SessionStartParams,
  type SessionStartResult,
} from "../../protocol.ts";
import { RpcError } from "../../rpc/peer.ts";
import { errorMessage } from "../../log.ts";
import { AsyncQueue } from "../../util/async-queue.ts";
import type { AgentSession, SessionChanges, SessionHost } from "../agent.ts";
import { McpTracker, normalizeServerName } from "../mcp.ts";
import { claudeDeclaration, type Declaration, referencedVariables, unsetReferences } from "../mcp-env.ts";
import { contextUsageOf } from "./context.ts";
import { ClaudeEventMapper, notice } from "./events.ts";
import { buildHooks, type Confinement, type WriteFolder, writeRefusal } from "./hooks.ts";
import { type CloneMemory, memoriesGiven, readCloneMemories } from "../clone-memory.ts";
import { buildClaudeOptions, effortLevel, PERMISSION_MODES } from "./options.ts";
import { claudeDesignBrowser, claudeRepoTools } from "./repo-tools.ts";
import { proposesRunCommands } from "../run-command-tool.ts";
import { DESIGN_BROWSER } from "../design-browser.ts";
import { claudePlaywright } from "../../browser/user-playwright.ts";
import { claudeConnections, type Connected, connectedTo } from "./connections.ts";
import { readOnce } from "./user-config.ts";
import { PendingRequests } from "../pending.ts";
import { AlwaysAllowed } from "./always.ts";
import { claudeCanUseTool } from "./requests.ts";
import { userContent } from "./content.ts";
import { TurnCalls } from "./turn-calls.ts";
import { endLeaving } from "../turn-end.ts";

/** The part of the SDK's Query the session uses (tests provide a fake). */
export type QueryLike = AsyncIterable<SDKMessage> &
  Pick<
    Query,
    | "interrupt"
    | "setModel"
    | "setPermissionMode"
    | "applyFlagSettings"
    | "initializationResult"
    | "supportedModels"
    | "supportedCommands"
    | "getContextUsage"
    | "stopTask"
    | "close"
  > &
  Partial<Pick<Query, "mcpServerStatus" | "reconnectMcpServer" | "backgroundTasks">> & {
    /**
     * Drops a message from the CLI's queue by its uuid. False once the CLI took it in, and while it
     * is on its way to the queue, which then drops it all the same. The SDK has it, its types do
     * not yet.
     */
    cancelAsyncMessage?(uuid: string): Promise<boolean>;
    /**
     * Interrupts the turn for a message that waits in the CLI's queue, by its uuid: "stopped" when it
     * did; "nothing_waiting" or "delivering" when the CLI took the message in, the turn going on. A
     * CLI that does not know it (`AIMS`) interrupts, and says nothing. The SDK has it, its types do
     * not yet.
     */
    sendQueuedNow?(uuid: string): Promise<unknown>;
  };

export type QueryFn = (args: { prompt: AsyncIterable<SDKUserMessage>; options: Options }) => QueryLike;

export interface ClaudeSessionDeps {
  query: QueryFn;
  /** `pathToClaudeCodeExecutable`, or undefined for the SDK's own resolution. May throw an RpcError. */
  resolveExecutable: () => string | undefined;
  baseEnv: Record<string, string | undefined>;
  /** How long `start` waits for the CLI's initialize handshake. */
  initTimeoutMs?: number;
  /** Grace for native root exit and, separately, SDK consumption-loop completion. */
  stopTimeoutMs?: number;
  newRequestId?: () => string;
  /** Receives every raw SDK message (CHAUFFEUR_SIDECAR_TRACE). */
  trace?: (chatId: string, message: SDKMessage) => void;
  /** How long the reading of the context after a turn may hold the turn's end. */
  contextTimeoutMs?: number;
  /** How long after "Send now" a message may still be unread before the turn is interrupted. */
  sendNowGraceMs?: number;
}

const AUTO_UNAVAILABLE = "Auto mode is unavailable for this chat";
const AUTO_FALLBACK = 'Claude asks before acting instead, as in "Ask for permissions"';
/** A design chat without auto mode still writes its screens without asking. */
const DESIGN_AUTO_FALLBACK = "Claude writes the screens without asking, and asks before other tools (MCP servers, reading outside the repos and the notes)";

/** Whether the initialize answer lists `model` without auto mode (none said: it has it). */
function lacksAutoMode(init: SDKControlInitializeResponse, model: string | undefined): boolean {
  const info = init.models.find((candidate) => candidate.value === model);
  return info !== undefined && info.supportsAutoMode !== true;
}

/** Claude Code's permission modes as Chauffeur names them (`dontAsk` has no counterpart). */
const OUR_PERMISSION_MODES = new Map<SdkPermissionMode, PermissionMode>(
  Object.entries(PERMISSION_MODES).map(([ours, theirs]) => [theirs, ours as PermissionMode]),
);

/** Said in the chat once a `/clear` started Claude Code on an empty conversation. */
export const CLEARED = "Conversation cleared: the agent starts again from an empty context. The messages above stay here, but it no longer sees them";

/** Longer than Claude Code takes to register a command's task, which moves only then. */
const SEND_NOW_GRACE_MS = 10_000;

/** How long a session that stops waits for Claude Code to say which messages it drops. */
export const RECALL_MS = 1_000;

/** Among an init's `capabilities`: it says what becomes of each message. */
const ANNOUNCES = "msg_lifecycle_v1";
/** Among them too: it can interrupt a turn for a message that waits, and only while it does. */
const AIMS = "interrupt_send_now_v1";

type State = "new" | "starting" | "running" | "stopping" | "ended";

/** A message given to Claude Code that no turn has taken in yet. */
interface Message {
  /** What Claude Code knows it by. */
  readonly uuid: string;
  /** The daemon's id: none on Chauffeur's own. */
  readonly id: string | undefined;
  readonly clear: boolean;
  /** Sent while the agent rests: it starts a turn, and is not taken back. */
  readonly starts: boolean;
  /** When "Send now" was first asked for it. */
  askedAt?: number;
  /** The user takes it back. */
  unwanted?: boolean;
  /** Since it was sent, the agent had results or ended its turn: its next reply has read it. */
  passed?: boolean;
  /** Settles once Claude Code has it, or no longer. */
  readonly arrived: PromiseWithResolvers<void>;
  /** Settles with what became of it: `dropped` when the session ends first. */
  readonly left: PromiseWithResolvers<"read" | "withdrawn" | "dropped">;
}

/** The turn under way, as the chat knows it. */
interface Turn {
  /** Claude Code runs it: the message that starts it may still be on its way. */
  begun: boolean;
  /** Claude Code has ended it, which the chat is told once its context is read. */
  over: boolean;
  /** The agent has taken messages in, which its next reply answers. */
  owes: boolean;
  /** The user wants it stopped. */
  stop: boolean;
  /** Claude Code said it stopped it. */
  stopped: boolean;
  /** An interruption is being asked, one at a time. */
  asking?: Promise<void>;
}

export class ClaudeSession implements AgentSession {
  private readonly input = new AsyncQueue<SDKUserMessage>();
  private readonly abortController = new AbortController();
  private readonly requests: PendingRequests;
  private readonly mapper = new ClaudeEventMapper((kind) => this.host.log.info(`Claude Code sent a "${kind}" message, unknown here: not shown`));
  private readonly ready: Promise<void>;
  private markReady!: () => void;
  private query: QueryLike | undefined;
  private loop: Promise<void> | undefined;
  private state: State = "new";
  private stopping: Promise<void> | undefined;
  private readonly process = new ClaudeProcess((data) => this.host.log.debug(`claude: ${data.trimEnd()}`));
  /** Between `turn_started` and `turn_ended`. What is asked of it is dropped once it is over. */
  private turn: Turn | undefined;
  /** Background tasks that will wake the agent when they end (not ambient watchers). */
  private backgroundTasks = 0;
  /** What Claude Code was given and no turn has taken in yet, by uuid, oldest first. */
  private readonly waiting = new Map<string, Message>();
  /**
   * Claude Code says what becomes of each. With one that says nothing, a message waits until the
   * first reply after a result or a turn's end (`passed`), which has read it.
   */
  private announces = false;
  /**
   * Claude Code can interrupt the turn for a message alone, and says whether it did: so have all that
   * announce their messages, unless its init says otherwise.
   */
  private aims = true;
  /** The API message the agent writes, or last wrote. */
  private reply: string | undefined;
  private readonly turnCalls: TurnCalls;
  /** Runs out when a message "Send now" was asked for must have been read. */
  private sendNowTimer: ReturnType<typeof setTimeout> | undefined;
  private failStart: ((error: unknown) => void) | undefined;
  /**
   * A `/clear` was sent: Claude Code starts another session, which the chat then follows, while
   * the conversation above stays on screen. The new session's init says so in the chat.
   */
  private clearing = false;
  /** The session id of the last init. */
  private sessionSeen: string | undefined;
  /** The memory of the workspace's repos this session was given. */
  private memories: CloneMemory[] = [];
  /** The permission mode the chat asks for: auto may be unavailable, see `effectiveMode`. */
  private requestedMode: SdkPermissionMode;
  /** Whether the chat asks for ultracode, which Claude Code drops when the effort changes alone. */
  private ultracode: boolean;
  /** The permission mode Claude Code runs in, as last reported to the daemon. */
  private effectiveMode: PermissionMode | undefined;
  /** Whether the chat was told that auto mode is unavailable (once a session). */
  private autoFellBack = false;
  /** Whether the session's first turn ended: auto mode turned off by the plan or settings shows during it. */
  private firstTurnOver = false;
  private readonly mcp: McpTracker;
  /** The environment Claude Code was started with: an MCP server's `${VAR}` is checked in it. */
  private agentEnv: Record<string, string | undefined> = {};
  private readonly declarations = new Map<string, Declaration | undefined>();
  /** Tells the tools connected once for every agent among the session's servers. */
  private connected: Connected | undefined;
  /** Told the daemon once that Claude Code refused its credentials. */
  private accountLost = false;

  constructor(
    private readonly params: SessionStartParams,
    private readonly host: SessionHost,
    private readonly deps: ClaudeSessionDeps,
  ) {
    this.requests = new PendingRequests((event) => this.emit(event), deps.newRequestId);
    this.ready = new Promise((resolve) => {
      this.markReady = resolve;
    });
    // A design chat runs in auto mode whatever was asked: its guards and sandbox keep it to its
    // folder, the classifier decides the rest (MCP servers, reads elsewhere).
    this.ultracode = params.ultracode;
    this.requestedMode = params.design_dir ? "auto" : params.read_only ? "plan" : PERMISSION_MODES[params.permission_mode];
    // Until Claude Code says otherwise, it runs in the mode asked: the daemon assumes so too.
    this.effectiveMode = OUR_PERMISSION_MODES.get(this.requestedMode);
    this.mcp = new McpTracker({
      emit: (event) => this.emit(event),
      read: () => this.readMcp(),
      log: (message) => host.log.debug(message),
    });
    this.turnCalls = new TurnCalls({
      move: async (toolUseId) => {
        if (!this.query?.backgroundTasks) throw new Error("this Claude Agent SDK moves no call to the background");
        await this.query.backgroundTasks(toolUseId);
      },
      refused: (why) => this.interruptFor(why),
    });
  }

  async start(): Promise<SessionStartResult> {
    if (this.state !== "new") throw new RpcError(ErrorCode.CONFLICT, "session already started");
    this.state = "starting";
    let query: QueryLike;
    try {
      // A design chat writes only its design folder (even inside an exploration), an exploration
      // only its plans.
      const { design_dir: design, plans_dir: plans, cwd } = this.params;
      const confinement: Confinement | undefined = design ? "design" : this.params.read_only ? "exploration" : undefined;
      const folder: WriteFolder | undefined = design
        ? { kind: "design", dir: design, cwd }
        : plans
          ? { kind: "plans", dir: plans, cwd }
          : undefined;
      const clones = this.params.memory_clones ?? [];
      if (clones.length > 0) this.memories = await readCloneMemories(clones, { ...this.deps.baseEnv, ...this.params.env });
      // Stopped while the memory was read: no agent is started for a stopped session.
      if (this.state !== "starting") throw new RpcError(ErrorCode.UNAVAILABLE, "the session was stopped while starting");
      const userConfig = { env: { ...this.deps.baseEnv, ...this.params.env }, cwd, directories: this.params.additional_directories, readJson: readOnce() };
      const connections = claudeConnections(this.params, userConfig, this.host.log);
      const connected = (this.connected = connections && connectedTo(connections));
      const options = buildClaudeOptions(this.params, {
        connections,
        memories: this.memories,
        baseEnv: this.deps.baseEnv,
        executable: this.deps.resolveExecutable(),
        canUseTool: claudeCanUseTool(
          this.requests,
          confinement ? (tool, input) => writeRefusal(folder, tool, input) : undefined,
          (agentId) => this.mapper.tasks.agent(agentId),
          (toolUseId) => {
            for (const event of this.mapper.checkOver(toolUseId)) this.emit(event);
          },
          new AlwaysAllowed([...(this.params.always_allow ?? []), ...(connections?.always ?? [])]),
          connected,
        ),
        hooks: buildHooks(
          this.host,
          confinement,
          folder,
          { clones: this.params.source_clones ?? [], cwd },
          this.params.board_file,
          this.params.unattended?.protected_branches,
          (toolName) => this.readOnlyMcpTool(toolName),
          this.params.automation,
          connected,
        ),
        abortController: this.abortController,
        stderr: (data) => this.host.log.debug(`claude: ${data.trimEnd()}`),
        // An exploration's agent has no CLI: `session_ensure` is its `chauffeur session ensure`.
        repoTools: design
          ? undefined
          : claudeRepoTools(this.host, this.requests, {
              delegate: this.params.delegate,
              sessionEnsure: this.params.read_only,
              runCommand: proposesRunCommands(this.params),
              run: !!this.params.automation,
              detach: (toolUseId) => this.turnCalls.detachSignal(toolUseId),
            }),
        designBrowser: design && this.host.browser ? claudeDesignBrowser(DESIGN_BROWSER, this.host.browser) : undefined,
        userPlaywright: this.params.browser ? claudePlaywright(userConfig) : undefined,
      });
      options.spawnClaudeCodeProcess = this.process.spawn;
      this.agentEnv = options.env ?? {};
      query = this.deps.query({ prompt: this.inputMessages(), options });
    } catch (error) {
      this.state = "ended";
      this.shutdown();
      throw error instanceof RpcError ? error : new RpcError(ErrorCode.UNAVAILABLE, `Claude Code failed to start: ${errorMessage(error)}`);
    }
    this.query = query;
    // Queued now so it stays first; the input stream holds it until the CLI is initialized.
    if (this.params.prompt || this.params.prompt_attachments.length > 0) {
      this.send(this.params.prompt ?? "", this.params.prompt_attachments, this.params.prompt_message_id);
    }

    const failed = new Promise<never>((_, reject) => {
      this.failStart = reject;
    });
    this.loop = this.consume(query);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeoutMs = this.deps.initTimeoutMs ?? 60_000;
    const timedOut = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`no answer after ${timeoutMs / 1000}s`)), timeoutMs);
    });
    let init: SDKControlInitializeResponse;
    try {
      init = await Promise.race([query.initializationResult(), failed, timedOut]);
    } catch (error) {
      this.state = "ended";
      this.shutdown();
      throw new RpcError(ErrorCode.UNAVAILABLE, `Claude Code failed to start: ${errorMessage(error)}`);
    } finally {
      clearTimeout(timer);
      this.failStart = undefined;
    }
    if (this.state !== "starting") throw new RpcError(ErrorCode.UNAVAILABLE, "the session was stopped while starting");
    this.state = "running";
    this.markReady();
    if (this.requestedMode === "auto" && lacksAutoMode(init, this.params.model)) await this.fallBackFromAuto();
    this.mcp.start();
    return {
      agent_session_id: this.params.resume_session_id ?? null,
      ...(this.process.pid === undefined ? {} : { native_pid: this.process.pid }),
      ...(this.memories.length > 0 ? { memory: memoriesGiven(this.memories) } : {}),
    };
  }

  /**
   * The session's MCP servers as Claude Code reports them: not the SDK's in-process ones, nor the
   * tools Chauffeur connected, which are mended in its settings, never by a login of the agent's.
   */
  private async readMcp(): Promise<McpServer[]> {
    const read = this.query?.mcpServerStatus;
    if (!this.query || typeof read !== "function") return [];
    const servers = await read.call(this.query);
    const check: McpEnvCheck = { env: this.agentEnv, declaration: (name, scope) => this.declaration(name, scope) };
    return servers
      .filter((server) => server.source !== "sdk" && server.config?.type !== "sdk" && !this.connected?.(server))
      .map((server) => mcpServerOf(server, check));
  }

  /**
   * Whether Claude Code reports the MCP tool as marked read-only by its server, asked at each call:
   * a server may connect, or change its tools, during the session. False when it cannot tell.
   */
  private async readOnlyMcpTool(toolName: string): Promise<boolean> {
    const read = this.query?.mcpServerStatus;
    if (!this.query || typeof read !== "function") return false;
    try {
      const servers = await read.call(this.query);
      return servers.some((server) =>
        (server.tools ?? []).some(
          (tool) => `mcp__${normalizeServerName(server.name)}__${tool.name}` === toolName && tool.annotations?.readOnly === true,
        ),
      );
    } catch (error) {
      this.host.log.warn("could not read the MCP tools' annotations", errorMessage(error));
      return false;
    }
  }

  /** A server's declaration, read once per session (the file is read again by the next one). */
  private declaration(name: string, scope: string | undefined): Declaration | undefined {
    const key = `${scope ?? ""}\0${name}`;
    if (!this.declarations.has(key)) {
      const context = { env: this.agentEnv, cwd: this.params.cwd, directories: this.params.additional_directories };
      this.declarations.set(key, claudeDeclaration(name, scope, context));
    }
    return this.declarations.get(key);
  }

  mcpConnect(name: string): Promise<McpConnectResult> {
    return this.mcp.connect(name, () => this.connectServer(name));
  }

  private async connectServer(name: string): Promise<McpConnectResult> {
    const query = this.query as (QueryLike & ClaudeMcpControls) | undefined;
    if (!query || this.state !== "running") throw new RpcError(ErrorCode.CONFLICT, "the session is not running");
    const server = await this.mcp.settled(name);
    if (!server) throw new RpcError(ErrorCode.NOT_FOUND, `no MCP server ${name} in this chat`);
    if (server.status === "connected") return { auth_url: null };
    if (server.status === "needs_auth") {
      if (typeof query.mcpAuthenticate !== "function") {
        throw new RpcError(ErrorCode.UNAVAILABLE, "this Claude Agent SDK cannot log MCP servers in");
      }
      const answer = await query.mcpAuthenticate(name, undefined);
      // claude.ai connectors are logged in on claude.ai, without a callback to Claude Code: ask it
      // to reconnect them while the user is at it. Others come back to the CLI's own callback.
      const reconnect = answer?.callbackExpected === false ? () => this.reconnectQuietly(name) : undefined;
      this.mcp.watchLogin(name, reconnect);
      if (answer?.authUrl) return { auth_url: answer.authUrl };
      return { auth_url: null };
    }
    if (typeof query.reconnectMcpServer !== "function") {
      throw new RpcError(ErrorCode.UNAVAILABLE, "this Claude Agent SDK cannot reconnect MCP servers");
    }
    try {
      await query.reconnectMcpServer(name);
    } finally {
      await this.mcp.refresh();
    }
    if (this.mcp.find(name)?.status === "pending") this.mcp.watchLogin(name);
    return { auth_url: null };
  }

  private async reconnectQuietly(name: string): Promise<void> {
    if (this.mcp.find(name)?.status !== "needs_auth") return;
    await this.query?.reconnectMcpServer?.(name);
  }

  send(text: string, attachments: Attachment[] = [], messageId?: string): void {
    if (this.state === "stopping" || this.state === "ended") {
      throw new RpcError(ErrorCode.NOT_FOUND, "the session is stopping");
    }
    const clear = /^\/clear(\s|$)/.test(text.trim());
    if (clear) this.clearing = true;
    const starts = !this.turn && this.waiting.size === 0;
    const uuid = randomUUID();
    this.waiting.set(uuid, { uuid, id: messageId, clear, starts, arrived: Promise.withResolvers(), left: Promise.withResolvers() });
    this.input.push({
      type: "user",
      message: { role: "user", content: userContent(text, attachments, this.params.cwd) },
      parent_tool_use_id: null,
      uuid,
    });
  }

  async withdraw(messageId: string): Promise<boolean> {
    const message = this.steering().find(({ id }) => id === messageId);
    if (!message) return false;
    message.unwanted = true;
    // Still in the input stream, or in the CLI's queue until a turn takes it in.
    let withdrawn = this.input.remove(({ uuid }) => uuid === message.uuid);
    if (!withdrawn) {
      if (!this.query?.cancelAsyncMessage) return false;
      try {
        withdrawn = await this.query.cancelAsyncMessage(message.uuid);
      } catch (error) {
        throw new RpcError(ErrorCode.INTERNAL, `could not take the message back: ${errorMessage(error)}`);
      }
    }
    if (withdrawn) this.leave(message, "withdrawn");
    // Refused, it was just taken in, or is dropped on its way to the queue: Claude Code says which.
    else if (!this.announces) return false;
    return (await message.left.promise) === "withdrawn";
  }

  keptBy(): string[] {
    return [
      this.state !== "running" && `session ${this.state}`,
      this.turn && "turn running",
      this.waiting.size > 0 && "messages queued",
      this.backgroundTasks > 0 && `${this.backgroundTasks} background task(s)`,
      this.requests.waiting() && "waiting for an answer",
      ...this.mcp.connecting().map((name) => `connecting ${name}`),
    ].filter((reason): reason is string => typeof reason === "string");
  }

  async interrupt(): Promise<void> {
    // The turn ends, not the background subagents (perTaskStopAffordance): their requests stay
    // open, answerable across turns.
    this.requests.cancelTurn();
    const turn = this.turn;
    if (this.state !== "running" || !turn || turn.stopped) return;
    turn.stop = true;
    // Asked before Claude Code runs it, the interruption would hit nothing (`runTurn`); once it is
    // over, the next one (`askToStop`).
    if (turn.begun) await this.stopTurn(turn);
  }

  /** Several may ask at once: Esc, "Send now", its delay. */
  private stopTurn(turn: Turn): Promise<void> {
    turn.asking ??= this.askToStop(turn).finally(() => (turn.asking = undefined));
    return turn.asking;
  }

  /**
   * Asks Claude Code to interrupt the turn, for a message while one waits: it then stops this turn,
   * never the one that takes the message in, which may have begun without the session knowing it
   * yet. A plain interruption would stop that one, and leave the message without an answer.
   */
  private async askToStop(turn: Turn): Promise<void> {
    const query = this.query;
    while (query && this.turn === turn && !turn.over) {
      const aims = this.announces && this.aims && query.sendQueuedNow;
      const message = aims ? (turn.stop ? [...this.waiting.values()][0] : this.wanted) : undefined;
      try {
        if (!message) {
          if (turn.stop) await query.interrupt();
          return;
        }
        await message.arrived.promise;
        if (!this.waiting.has(message.uuid) || turn.over) continue;
        const answer = await query.sendQueuedNow?.(message.uuid);
        if (answer === "stopped") {
          turn.stopped = true;
          if (this.turn === turn && !turn.over) this.requests.cancelTurn();
          return;
        }
        if (answer !== "nothing_waiting" && answer !== "delivering") {
          this.host.log.warn(`Claude Code does not say whether it interrupted the turn (${String(answer)}): not asked again for a message`);
          this.aims = false;
          continue;
        }
      } catch (error) {
        turn.stop = false;
        throw new RpcError(ErrorCode.INTERNAL, `interrupt failed: ${errorMessage(error)}`);
      }
      // Just taken in, by this turn or as the next one: what Claude Code says next tells which.
      await message.left.promise;
      if (!turn.stop) return;
    }
  }

  async sendNow(): Promise<void> {
    const now = Date.now();
    for (const message of this.steering()) message.askedAt ??= now;
    const turn = this.stoppable;
    if (turn && !(this.turnCalls.movable && !this.requests.turnWaits())) await this.stopTurn(turn);
    else this.followSendNow();
  }

  /** The messages sent while the agent works, which wait. */
  private steering(): Message[] {
    return [...this.waiting.values()].filter((message) => !message.starts);
  }

  /** The oldest message "Send now" was asked for: the first asked. */
  private get wanted(): Message | undefined {
    return this.steering().find((message) => message.askedAt !== undefined);
  }

  /**
   * The turn, when it can be interrupted for a message that is wanted now: not before the reply that
   * answers those the agent has just taken in, which would lose it.
   */
  private get stoppable(): Turn | undefined {
    const turn = this.turn;
    return this.wanted && turn?.begun && !turn.over && !turn.owes && !turn.stopped ? turn : undefined;
  }

  /**
   * While a message waits that "Send now" was asked for, the turn is to let go of its calls, and is
   * interrupted once the message has waited too long, whatever the agent does then.
   */
  private followSendNow(): void {
    const askedAt = this.wanted?.askedAt;
    if (askedAt === undefined) {
      this.stopSendNow();
      return;
    }
    this.turnCalls.release(askedAt);
    clearTimeout(this.sendNowTimer);
    const graceMs = this.deps.sendNowGraceMs ?? SEND_NOW_GRACE_MS;
    this.sendNowTimer = setTimeout(
      () => this.interruptFor(`a message is still not read after ${graceMs / 1000} s`),
      Math.max(0, askedAt + graceMs - Date.now()),
    );
  }

  /** Where it cannot yet, it is looked at again as the turn begins, or its next reply (`followSendNow`). */
  private interruptFor(why: string): void {
    const turn = this.stoppable;
    if (!turn) return;
    this.host.log.info(`"Send now" interrupts the turn, where Claude Code can for a message that still waits: ${why}`);
    this.stopTurn(turn).catch((error: unknown) => this.host.log.warn(errorMessage(error)));
  }

  private stopSendNow(): void {
    clearTimeout(this.sendNowTimer);
    this.turnCalls.settle();
  }

  respond(requestId: string, response: RequestResponse): void {
    this.requests.respond(requestId, response);
  }

  async stopTask(taskId: string): Promise<void> {
    if (this.state !== "running" || !this.query) throw new RpcError(ErrorCode.NOT_FOUND, "the session is not running");
    if (!this.mapper.tasks.running(taskId)) throw new RpcError(ErrorCode.NOT_FOUND, `no running task ${taskId}`);
    try {
      // Claude Code reports the task stopped with a task_notification.
      await this.query.stopTask(taskId);
    } catch (error) {
      throw new RpcError(ErrorCode.INTERNAL, `stopping the task failed: ${errorMessage(error)}`);
    }
  }

  async configure(changes: SessionChanges): Promise<void> {
    if (this.state !== "running" || !this.query) throw new RpcError(ErrorCode.CONFLICT, "the session is not running");
    const query = this.query;
    // Before anything changes: a design chat's mode is not the client's to pick (accept_edits is
    // what design chats made before auto mode keep in the daemon, and is ignored as auto is).
    if (this.params.design_dir && changes.permissionMode !== undefined && changes.permissionMode !== "auto" && changes.permissionMode !== "accept_edits") {
      throw new RpcError(ErrorCode.CONFLICT, "a design chat edits its screens and nothing else: its permission mode is fixed");
    }
    const effort = changes.effort === undefined ? undefined : effortLevel(changes.effort);
    try {
      if (changes.model !== undefined) await query.setModel(changes.model || undefined);
      if (changes.permissionMode !== undefined && !this.params.read_only && !this.params.design_dir) {
        this.requestedMode = PERMISSION_MODES[changes.permissionMode];
        await this.setPermissionMode(query, this.requestedMode);
      } else if (changes.model !== undefined && this.requestedMode === "auto") {
        // Auto mode depends on the model: asked again, it is taken back or refused for this one.
        await this.setPermissionMode(query, "auto");
      }
    } catch (error) {
      throw new RpcError(ErrorCode.INTERNAL, `configure failed: ${errorMessage(error)}`);
    }
    if (changes.ultracode !== undefined) this.ultracode = changes.ultracode;
    if (effort !== undefined) {
      try {
        await query.applyFlagSettings({ effortLevel: effort, ...(this.ultracode && { ultracode: true }) });
      } catch (error) {
        this.emit(notice("warning", `Effort "${effort}" will apply when the chat restarts (${errorMessage(error)})`));
      }
    }
    if (changes.fast !== undefined) {
      try {
        await query.applyFlagSettings({ fastMode: changes.fast });
      } catch (error) {
        this.emit(notice("warning", `Fast mode will change when the chat restarts (${errorMessage(error)})`));
      }
    }
    if (changes.ultracode !== undefined) {
      try {
        await query.applyFlagSettings({ ultracode: changes.ultracode });
      } catch (error) {
        this.emit(notice("warning", `Ultracode will change when the chat restarts (${errorMessage(error)})`));
      }
    }
  }

  /**
   * Claude Code refuses auto mode where it is unavailable (a model without it, a plan, a setting):
   * the chat then asks, as in `default` (a design chat: `acceptEdits`), and says why.
   */
  private async setPermissionMode(query: QueryLike, mode: SdkPermissionMode): Promise<void> {
    try {
      await query.setPermissionMode(mode);
      this.reportMode(mode, true);
    } catch (error) {
      if (mode !== "auto") throw error;
      const fallback = this.params.design_dir ? "acceptEdits" : "default";
      await query.setPermissionMode(fallback);
      this.reportMode(fallback, true);
      // Said here: not again from the first turn's mode.
      this.autoFellBack = true;
      this.emit(notice("warning", `${AUTO_UNAVAILABLE} (${errorMessage(error)}). ${this.params.design_dir ? DESIGN_AUTO_FALLBACK : AUTO_FALLBACK}`));
    }
  }

  /**
   * Tells the daemon the permission mode Claude Code runs in when it changes (from the mode asked,
   * at first), so that the picker shows a fallback from auto rather than the mode asked for.
   * `always` after the chat asked for a mode: the daemon's idea of it changed with the request.
   */
  private reportMode(mode: unknown, always = false): void {
    const ours = OUR_PERMISSION_MODES.get(mode as SdkPermissionMode);
    if (ours === undefined || (ours === this.effectiveMode && !always)) return;
    this.effectiveMode = ours;
    this.emit({ type: "permission_mode_effective", mode: ours });
  }

  /**
   * A session asking for auto mode where it is unavailable runs in `default` (Claude Code
   * downgrades it without an error): says so, once. A design chat is switched to `acceptEdits`
   * then, so that it still writes its screens without asking.
   */
  private async fallBackFromAuto(): Promise<void> {
    if (this.autoFellBack || this.requestedMode !== "auto" || this.state !== "running") return;
    this.autoFellBack = true;
    this.reportMode("default");
    const model = this.params.model ? ` with ${this.params.model}` : "";
    const why = `${AUTO_UNAVAILABLE}${model} (its model, plan or settings turn it off)`;
    if (!this.params.design_dir) {
      this.emit(notice("warning", `${why}. ${AUTO_FALLBACK}`));
      return;
    }
    try {
      await this.query?.setPermissionMode("acceptEdits");
      this.reportMode("acceptEdits", true);
      this.emit(notice("warning", `${why}. ${DESIGN_AUTO_FALLBACK}`));
    } catch (error) {
      this.emit(notice("warning", `${why}, and accepting edits failed (${errorMessage(error)}): Claude asks before writing the screens too`));
    }
  }

  stop(): Promise<void> {
    if (this.stopping) return this.stopping;
    const stopping = this.stopSession();
    this.stopping = stopping;
    // A failed attempt stays stopping but can be retried against the same native child.
    void stopping.catch(() => { if (this.stopping === stopping) this.stopping = undefined; });
    return stopping;
  }

  private async stopSession(): Promise<void> {
    const running = this.state === "running";
    this.state = "stopping";
    this.failStart?.(new Error("the session was stopped while starting"));
    this.requests.cancelAll();
    if (running && this.turn) this.endTurn({ outcome: "interrupted", error: null });
    if (running && this.waiting.size > 0) await this.recall();
    this.shutdown();
    const timeout = this.deps.stopTimeoutMs ?? 5_000;
    await this.process.stop(timeout);
    if (this.loop && !(await settlesWithin(this.loop, timeout))) {
      throw new RpcError(ErrorCode.UNAVAILABLE, "Claude session shutdown is unconfirmed; keep the workspace fenced and retry stopping it");
    }
    for (const event of this.mapper.tasks.endAll("The agent session was closed")) this.emit(event);
    this.state = "ended";
  }

  /**
   * Says of the messages that wait, as the session stops, that Claude Code did not read them: those it
   * never had, or drops from its queue now. It may have just taken in the others.
   */
  private async recall(): Promise<void> {
    const recalled = [...this.waiting.values()].map(async (message) => {
      let dropped = this.input.remove(({ uuid }) => uuid === message.uuid);
      const asked = async () => {
        dropped = (await this.query?.cancelAsyncMessage?.(message.uuid)) === true;
      };
      if (!dropped) await settlesWithin(asked(), RECALL_MS).catch(() => false);
      // The user may have taken it back meanwhile.
      if (this.waiting.has(message.uuid)) this.lose(message, !dropped);
    });
    await Promise.all(recalled);
  }

  /** The session ends with the message, which the agent did not read, or may have (`inDoubt`). */
  private lose({ id }: Message, inDoubt: boolean): void {
    if (id) this.emit({ type: "user_message_undelivered", message_id: id, ...(inDoubt && { in_doubt: true }) });
  }

  /** Feeds the SDK. Emits `turn_started` when a message is handed over while the session is idle. */
  private async *inputMessages(): AsyncGenerator<SDKUserMessage> {
    await this.ready;
    for await (const message of this.input) {
      if (this.state !== "running") return;
      if (this.waiting.get(message.uuid ?? "")?.starts) {
        const turn = this.openTurn();
        // One that announces nothing may show nothing of this turn before its end (`/compact`).
        if (this.sessionSeen !== undefined && !this.announces) turn.begun = true;
      }
      yield message;
    }
  }

  private async consume(query: QueryLike): Promise<void> {
    let failure: unknown;
    try {
      for await (const message of query) await this.handle(message);
    } catch (error) {
      failure = error;
    }
    await this.queryEnded(failure);
  }

  private async handle(message: SDKMessage): Promise<void> {
    this.deps.trace?.(this.host.chatId, message);
    // What Claude Code had said before it was stopped is still to come: it would open a turn again.
    if (this.state === "stopping" || this.state === "ended") return;
    this.noteAccount(message);
    if (message.type === "result") return this.turnOver(message);
    if (isAnnouncement(message)) return this.announced(message);
    // A suggestion for a turn already followed by another (a queued message, a steer) is stale.
    if (message.type === "prompt_suggestion" && (this.turn || this.waiting.size > 0)) return;
    // Each turn's init, and status messages, carry the mode Claude Code runs in; once auto mode fell
    // back, a turn's init only repeats the mode asked (the status right after says default).
    if (message.type === "system" && (message.subtype === "init" || message.subtype === "status")) {
      const mode = message.permissionMode;
      if (!(message.subtype === "init" && this.autoFellBack && mode === this.requestedMode)) this.reportMode(mode);
      // Auto mode that the plan or settings turn off: Claude Code runs the first turn in default.
      if (mode === "default" && !this.firstTurnOver) void this.fallBackFromAuto();
      // From one that announces nothing, the first sign of a `/compact` the session starts with.
      if (message.subtype === "status" && message.status && this.turn && !this.announces) this.runTurn();
    }
    if (message.type === "system" && message.subtype === "background_tasks_changed") {
      this.backgroundTasks = message.tasks.filter((task) => !task.ambient).length;
    }
    this.turnCalls.observe(message);
    // Only the agent itself opens a turn: a background subagent goes on after the turn that
    // started it ended, and the chat stays idle meanwhile (its task shows as running). When the
    // subagent hands back, Claude Code starts a turn of the agent's own, which opens one here.
    if (isTurnActivity(message) && fromAgentItself(message)) this.follow(this.runTurn(), message);
    for (const event of this.mapper.map(message)) this.emit(event);
    if (message.type === "system" && message.subtype === "init") {
      this.announces ||= message.capabilities?.includes(ANNOUNCES) === true;
      this.aims &&= message.capabilities?.includes(AIMS) === true;
      if (this.clearing && this.sessionSeen !== undefined && message.session_id !== this.sessionSeen) {
        this.clearing = false;
        this.emit(notice("info", CLEARED));
      }
      this.sessionSeen = message.session_id;
    }
  }

  private async turnOver(result: SDKResultMessage): Promise<void> {
    this.firstTurnOver = true;
    this.turnCalls.turnEnded();
    // Keep turn_started / turn_ended paired even for a turn the CLI started on its own.
    const turn = this.openTurn();
    turn.over = true;
    const interrupted = turn.stopped || turn.stop;
    // One reading of the context per turn, for the app's meter.
    const reading = await this.readContext();
    // The session's own end closed it meanwhile.
    if (this.turn !== turn) return;
    let events = this.mapper.map(result, { interrupted });
    if (!this.announces) {
      // Those sent while the context was read as well: the next reply has read them all.
      for (const message of this.waiting.values()) {
        if (message.starts) this.leave(message, "read");
        else message.passed = true;
      }
    }
    if (reading) events = withReading(events, contextUsageOf(reading));
    this.turn = undefined;
    for (const event of events) this.emit(event.type === "turn_ended" ? endLeaving(event, [...this.waiting.values()]) : event);
    // A turn may have used, or lost, a server: read them again.
    void this.mcp.refresh();
  }

  /**
   * Claude Code's `/context` summary (the last response's usage and estimates, a few ms);
   * undefined when unavailable or slow, so that it never holds a turn's end for long.
   */
  private async readContext(): Promise<SDKControlGetContextUsageResponse | undefined> {
    if (this.state !== "running" || !this.query) return undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeoutMs = this.deps.contextTimeoutMs ?? 5_000;
    try {
      return await Promise.race([
        this.query.getContextUsage({ detail: "summary" }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(`no answer after ${timeoutMs / 1000}s`)), timeoutMs);
        }),
      ]);
    } catch (error) {
      this.host.log.debug(`context usage unavailable: ${errorMessage(error)}`);
      return undefined;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * How full the context is now, for the app's context panel: `full` counts each category with
   * the token-count API (slower) and lists what they hold.
   */
  async contextUsage(detail: ContextDetail): Promise<ContextUsage> {
    if (this.state !== "running" || !this.query) throw new RpcError(ErrorCode.NOT_FOUND, "the session is not running");
    try {
      const reading = await this.query.getContextUsage({ detail });
      return contextUsageOf(reading, { details: detail === "full" });
    } catch (error) {
      throw new RpcError(ErrorCode.INTERNAL, `reading the context failed: ${errorMessage(error)}`);
    }
  }

  private announced({ command_uuid, state }: Announcement): void {
    this.announces = true;
    const message = this.waiting.get(command_uuid);
    if (!message) return;
    if (state === "queued") message.arrived.resolve();
    if (state === "started") {
      this.runTurn();
      this.leave(message, "read");
    }
    // Unasked, its turn was cut before it began: the agent has the message all the same.
    if (state === "cancelled") this.leave(message, message.unwanted ? "withdrawn" : "read");
  }

  /** What the agent's own messages say of the ones it was sent. */
  private follow(turn: Turn, message: SDKMessage): void {
    const reply = replyOf(message);
    if (reply !== undefined && reply !== this.reply) {
      this.reply = reply;
      if (!this.announces) {
        for (const waiting of this.waiting.values()) if (waiting.starts || waiting.passed) this.leave(waiting, "read");
      }
      turn.owes = false;
      this.followSendNow();
    } else if (message.type === "user") {
      for (const waiting of this.waiting.values()) waiting.passed = true;
    }
  }

  /** The message waits no longer: the agent has it, or never will. */
  private leave(message: Message, how: "read" | "withdrawn"): void {
    if (!this.waiting.delete(message.uuid)) return;
    message.arrived.resolve();
    message.left.resolve(how);
    if (how === "withdrawn" && message.clear) this.clearing = false;
    if (how === "read" && !message.starts && this.turn) this.turn.owes = true;
    if (message.id) this.emit({ type: how === "read" ? "user_message_delivered" : "user_message_withdrawn", message_id: message.id });
    this.followSendNow();
  }

  private async queryEnded(failure: unknown): Promise<void> {
    this.failStart?.(failure ?? new Error("Claude Code exited during startup"));
    if (this.state !== "running") return;
    // The CLI crashed or exited on its own: report it and let the daemon resume the chat. Its
    // requests are reported cancelled first: a background subagent's may outlive any turn.
    this.requests.cancelAll();
    this.state = "stopping";
    const reason = failure === undefined ? "Claude Code exited unexpectedly" : errorMessage(failure);
    this.host.log.error(`session ended: ${reason}`);
    this.host.emit(notice("error", `Claude session ended: ${reason}`));
    for (const event of this.mapper.tasks.endAll("The agent process stopped")) this.host.emit(event);
    if (this.turn) this.endTurn({ outcome: "error", error: reason }, true);
    // All it had to say was heard: one that says what it takes in, or never ran a turn, read none.
    const said = this.announces || this.sessionSeen === undefined;
    for (const message of this.waiting.values()) {
      const given = !this.input.remove(({ uuid }) => uuid === message.uuid);
      this.lose(message, given && !said);
    }
    this.shutdown();
    try {
      await this.process.stop(this.deps.stopTimeoutMs ?? 5_000);
      this.state = "ended";
      this.host.ended();
    } catch (error) {
      this.host.log.error(`Claude exit remains unconfirmed: ${errorMessage(error)}`);
      this.host.emit(notice("error", "Claude process exit is unconfirmed; retry stopping the session before resuming"));
    }
  }

  private openTurn(): Turn {
    if (!this.turn) {
      this.turn = { begun: false, over: false, owes: false, stop: false, stopped: false };
      this.emit({ type: "turn_started" });
    }
    return this.turn;
  }

  /** Claude Code runs a turn: the one the chat knows of, or a new one. */
  private runTurn(): Turn {
    const turn = this.openTurn();
    if (!turn.begun) {
      turn.begun = true;
      if (turn.stop) this.stopTurn(turn).catch((error: unknown) => this.host.log.warn(errorMessage(error)));
    }
    return turn;
  }

  private endTurn(end: { outcome: "error" | "interrupted"; error: string | null }, force = false): void {
    this.turn = undefined;
    const event: ChatEvent = {
      type: "turn_ended",
      outcome: end.outcome,
      duration_ms: null,
      cost_usd: null,
      context_tokens: null,
      error: end.error,
    };
    for (const told of [...this.mapper.unsaid(end.error), event]) {
      if (force) this.host.emit(told);
      else this.emit(told);
    }
  }

  /** Ends the input, aborts the CLI and releases a pending start. */
  private shutdown(): void {
    this.mcp.stop();
    this.stopSendNow();
    for (const message of this.waiting.values()) {
      message.arrived.resolve();
      message.left.resolve("dropped");
    }
    this.waiting.clear();
    this.input.end();
    this.markReady();
    if (!this.abortController.signal.aborted) this.abortController.abort();
    try {
      this.query?.close();
    } catch (error) {
      this.host.log.debug(`close failed: ${errorMessage(error)}`);
    }
  }

  private emit(event: ChatEvent): void {
    if (this.state === "ended" || this.state === "new") return;
    this.host.emit(event);
    this.mcp.observe(event);
  }

  /** Claude Code refused its own credentials: the daemon marks Claude signed out (once a session). */
  private noteAccount(message: SDKMessage): void {
    if (this.accountLost) return;
    let why: string | undefined;
    if (message.type === "auth_status" && message.error) why = message.error;
    if (message.type === "assistant" && (message.error === "authentication_failed" || message.error === "oauth_org_not_allowed")) {
      why = message.error === "authentication_failed" ? "Claude Code's login was refused" : "Claude Code's organization does not allow this login";
    }
    if (why === undefined) return;
    this.accountLost = true;
    this.emit({ type: "account_lost", message: why });
  }
}

/** The SDK's MCP controls the session uses that its types do not declare. */
type ClaudeMcpControls = {
  mcpAuthenticate?: (
    serverName: string,
    redirectUri: string | undefined,
  ) => Promise<{ authUrl?: string; requiresUserAction?: boolean; callbackExpected?: boolean } | undefined>;
};

const MCP_STATUSES: Record<SdkMcpServerStatus["status"], McpStatus> = {
  connected: "connected",
  pending: "pending",
  "needs-auth": "needs_auth",
  failed: "failed",
  disabled: "disabled",
};

/** What tells the variables a broken server lacks: the session's environment, its declarations. */
export interface McpEnvCheck {
  env: Record<string, string | undefined>;
  declaration: (name: string, scope: string | undefined) => Declaration | undefined;
}

export function mcpServerOf(server: SdkMcpServerStatus, check?: McpEnvCheck): McpServer {
  const status = MCP_STATUSES[server.status] ?? "failed";
  const mapped: McpServer = {
    name: server.name,
    status,
    error: server.error ?? null,
    failed_call: false,
    missing_env: [],
    uses_env: [],
    declared_in: null,
  };
  if (!check || (status !== "failed" && status !== "needs_auth")) return mapped;
  // The status hides a stdio server's `env`: its declaration has it.
  const declaration = check.declaration(server.name, server.scope);
  const configs = [server.config, declaration?.config];
  const missing = unsetReferences(configs, check.env);
  return {
    ...mapped,
    missing_env: missing,
    uses_env: referencedVariables(configs),
    declared_in: missing.length > 0 ? (declaration?.where ?? null) : null,
  };
}

/** The turn's events with its context reading, just before its `turn_ended`. */
function withReading(events: ChatEvent[], usage: ContextUsage): ChatEvent[] {
  const reading: ChatEvent = { type: "context_usage", usage };
  const end = events.findIndex((event) => event.type === "turn_ended");
  return end < 0 ? [...events, reading] : [...events.slice(0, end), reading, ...events.slice(end)];
}

/** Not a subagent's: its own messages carry the Agent tool call that started it. */
function fromAgentItself(message: SDKMessage): boolean {
  return (message as { parent_tool_use_id?: string | null }).parent_tool_use_id == null;
}

/** What Claude Code says of a message it was given, outside the SDK's types. */
interface Announcement {
  type: "command_lifecycle";
  command_uuid: string;
  /** `completed` also exists: the turn that took it in has ended. */
  state: string;
}

function isAnnouncement(message: SDKMessage | Announcement): message is Announcement {
  return message.type === "command_lifecycle";
}

/** The id of the API message a message begins or belongs to. */
function replyOf(message: SDKMessage): string | undefined {
  if (message.type === "assistant") return message.message.id;
  return message.type === "stream_event" && message.event.type === "message_start" ? message.event.message.id : undefined;
}

/** Messages that only exist inside a turn (the agent's or a subagent's). */
function isTurnActivity(message: SDKMessage): boolean {
  if (message.type === "assistant" || message.type === "stream_event") return true;
  if (message.type !== "user") return false;
  const content = message.message.content;
  return Array.isArray(content) && content.some((block) => block.type === "tool_result");
}
