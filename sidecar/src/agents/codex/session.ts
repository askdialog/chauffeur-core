// One Codex chat: a `codex app-server` process per session (its environment carries the
// workspace's variables), one thread in it.
//
// Messages sent while a turn runs are steered into it with `turn/steer`: the model reads them at
// its next step, as Claude does with messages queued mid-turn, and as Codex's own TUI does. Only
// the gaps around a turn (its `turn/start` in flight, or a steer that loses the race with the
// turn's end) fall back to a local queue, flushed into the turn once it has an id or into the
// next `turn/start`.
//
// Codex compacts a thread on its own as it fills up; `/compact` has it do so on demand, in a turn of
// its own, and messages sent meanwhile wait for its end.

import { settlesWithin } from "../../util/settles-within.ts";
import { basename } from "node:path";
import { errorMessage } from "../../log.ts";
import {
  ErrorCode,
  type AlwaysRule,
  type Attachment,
  type ChatEvent,
  type JsonValue,
  type McpConnectResult,
  type McpServer,
  type McpStatus,
  type PermissionMode,
  type Question,
  type RequestResponse,
  type SessionStartParams,
  type SessionStartResult,
} from "../../protocol.ts";
import { isUnanswered, RpcError, type RpcId } from "../../rpc/peer.ts";
import { CODEX_APP_SERVER_VERSION, SIDECAR_VERSION } from "../../version.ts";
import type { AgentSession, SessionChanges, SessionHost } from "../agent.ts";
import { type CloneMemory, memoriesGiven, memoriesPrompt, readCloneMemories } from "../clone-memory.ts";
import { McpTracker } from "../mcp.ts";
import { type CodexConfigRead, type CodexDeclaration, codexDeclaration, codexDeclaredIn, codexMissingEnv, unsetVariables } from "../mcp-env.ts";
import { notice } from "../claude/events.ts";
import { boardPathsRefusal } from "../../guard/board-guard.ts";
import { PendingRequests, type Outcome } from "../pending.ts";
import { askMcpElicitation } from "./elicitation.ts";
import { toolRule } from "../always-rule.ts";
import { CodexAlwaysAllowed, commandRules, fileRules } from "./always.ts";
import type { AppServer, SpawnAppServer } from "./app-server.ts";
import { FAST_SERVICE_TIER, readCodexModels } from "./models.ts";
import { CODEX_TOOLS, CodexEventMapper, shellScript } from "./events.ts";
import type { HookSetup } from "./hook.ts";
import { readSessionMeta } from "./history.ts";
import { mergeRepoLayers, readRepoLayers, type RepoLayer, type Table, threadOverrides, withRepoLayers } from "./repo-config.ts";
import { type CodexConnections, codexConnections, pluginServers } from "./connections.ts";
import { DELEGATE } from "../delegate-tool.ts";
import { proposesRunCommands } from "../run-command-tool.ts";
import { endLeaving, type TurnEnded } from "../turn-end.ts";
import { codexChauffeurTools, codexDesignBrowserTools, codexToolCall, type FinishedToolCall, hasBoardTools, hasBrowserTools, heldBackDelegate } from "./repo-tools.ts";
import { playwrightServers } from "../../browser/user-playwright.ts";
import { givesFiles, UPLOAD_REFUSED, uploadTitle } from "../../browser/tools.ts";
import { codexSkills, repoSkillRoots, skillInput } from "./skills.ts";
import {
  appServerArgs,
  type ChauffeurHooks,
  daemonSocket,
  designSandboxPolicy,
  designThreadConfig,
  LOCAL_CONTEXT_WINDOW,
  localModelName,
  longDocNote,
  modeSettings,
  OPTED_OUT_NOTIFICATIONS,
  projectDocMaxBytes,
  SANDBOX_NOTE,
  sandboxNetworkOpen,
  sandboxPolicy,
  threadConfig,
  threadModel,
  userInputs,
} from "./options.ts";
import type {
  CommandExecutionApprovalDecision,
  FileChangeApprovalDecision,
  FileUpdateChange,
  McpServerStatus,
  Model,
  PermissionsRequestApprovalResponse,
  ServerNotification,
  ServerRequest,
  ThreadResumeParams,
  ThreadStartWithToolsParams,
  ToolRequestUserInputResponse,
  TurnStartParams,
  UserInput,
} from "./protocol.ts";

export interface CodexSessionDeps {
  spawn: SpawnAppServer;
  /** The codex binary for this environment. May throw an RpcError. */
  resolveExecutable: (env: Record<string, string | undefined>) => string;
  baseEnv: Record<string, string | undefined>;
  /** The guard hook's command line, or undefined to run without it. */
  hookCommand: (setup: HookSetup) => string | undefined;
  /** How long `start` waits for the app-server to initialize and open the thread. */
  initTimeoutMs?: number;
  writerRetryDelaysMs?: readonly number[];
  /** Bounds how long the first message can wait for the app-server's catalog. */
  modelCatalogTimeoutMs?: number;
  /** Bounds shutdown confirmation; timeout does not release the retained session. */
  stopTimeoutMs?: number;
  newRequestId?: () => string;
  /** Receives every notification and request from the app-server (CHAUFFEUR_SIDECAR_TRACE). */
  trace?: (chatId: string, message: unknown) => void;
}

type State = "new" | "starting" | "running" | "stopping" | "ended";

/** A user message waiting for a turn; the id is the daemon's, to say what becomes of it. */
type Message = { text: string; attachments: Attachment[]; id?: string | undefined };

const MODEL_CATALOG_WAIT_MS = 2_000;

function isCompactCommand(message: Message): boolean {
  return message.text.trim() === "/compact" && message.attachments.length === 0;
}

export class CodexSession implements AgentSession {
  private readonly mapper = new CodexEventMapper((kind) => this.host.log.info(`Codex sent a "${kind}" event, unknown here: not shown`));
  private readonly requests: PendingRequests;
  /** The rules the user allowed always in this chat (see always.ts). */
  private readonly always: CodexAlwaysAllowed;
  /** The tools Chauffeur connected, as the thread has them. */
  private connected: CodexConnections = { config: {}, named: new Map() };
  /** App-server request id → the request id the daemon answers. */
  private readonly serverRequests = new Map<RpcId, string>();
  /**
   * Chauffeur's tool calls running, by Codex's request id. Withdrawn by Codex (its turn ended) or
   * by the session's end, they are aborted, but a `delegate` call: its delegated chat works on,
   * its answer to come as a message (`detach`), unless the user interrupted or stopped the chat.
   */
  private readonly toolCalls = new Map<RpcId, { abort: AbortController; detach: AbortController; delegate: boolean }>();
  /** The last of Chauffeur's tool calls to have answered (see `heldBackDelegate`). */
  private lastToolCall: FinishedToolCall | undefined;
  private server: AppServer | undefined;
  private state: State = "new";
  private stopping: Promise<void> | undefined;
  private threadId = "";
  private forkedFrom?: string;
  /** Codex's skills by name → their SKILL.md, for messages starting with `/name`. */
  private skills = new Map<string, string>();
  private failStart: ((error: unknown) => void) | undefined;
  private modelCatalog: Promise<Model[] | null> | undefined;
  private modelCatalogWait: AbortController | undefined;
  private firstTurn = true;
  /** The running turn, once Codex gave its id. */
  private activeTurnId: string | null = null;
  /** A `turn/start` is in flight. */
  private turnStarting = false;
  /** Its messages, until Codex says it has them; `asked` once it was given them. */
  private opening: { messages: Message[]; asked: boolean } | undefined;
  private readonly completedTurns = new Set<string>();
  /** Between our `turn_started` and `turn_ended`. */
  private busy = false;
  /** Messages waiting for a turn id or for the next turn. */
  private readonly queue: Message[] = [];
  /** Steers Codex has not answered: one that loses the race with the turn's end waits for the next. */
  private readonly steering = new Set<Message>();
  private interruptPending = false;
  private mode: PermissionMode;
  private effort: string | undefined;
  /** Settings changed by `session.configure`, sent with the next `turn/start`. */
  private pendingModel: string | undefined;
  private pendingFast: boolean | undefined;
  /** The mode's approval policy and sandbox are to be sent with the next turn (also the first turn of a thread begun in another sandbox). */
  private modeChanged = false;
  /** The memory of the workspace's repos this session was given. */
  private memories: CloneMemory[] = [];
  private readonly mcp: McpTracker;
  /** The environment Codex was started with. */
  private agentEnv: Record<string, string | undefined> = {};
  /**
   * What Codex's config says of each broken server (its variables' names, its file), read once
   * per session and again after Codex reloads its servers' config. Undefined: not in the config.
   */
  private readonly declarations = new Map<string, CodexDeclaration | undefined>();
  /** What each repo's own `.codex/config.toml` gave the thread (see repo-config.ts). */
  private repoLayers: RepoLayer[] = [];
  /** Told the daemon once that Codex refused its credentials. */
  private accountLost = false;
  /** How the thread was opened, to open it again. */
  private threadSettings: ThreadStartWithToolsParams | undefined;
  /** The thread runs at fast speed (the chat's setting, as last sent). */
  private fast: boolean;
  /**
   * The compaction running: `abort` gives it up before it started; `nativeEnded` takes the end of
   * its turn, which belongs to the compaction rather than the chat.
   */
  private compaction: { abort: AbortController; nativeEnded?: (event: TurnEnded) => void } | undefined;

  constructor(
    private readonly params: SessionStartParams,
    private readonly host: SessionHost,
    private readonly deps: CodexSessionDeps,
  ) {
    this.requests = new PendingRequests((event) => this.emit(event), deps.newRequestId);
    this.always = new CodexAlwaysAllowed(params.always_allow);
    this.mode = params.permission_mode;
    this.effort = params.effort;
    this.fast = params.fast;
    this.mapper.fast = params.fast;
    this.mapper.local = localModelName(params.model) !== undefined;
    this.mcp = new McpTracker({
      emit: (event) => this.emit(event),
      read: () => this.readMcp(),
      log: (message) => host.log.debug(message),
    });
  }

  async start(): Promise<SessionStartResult> {
    if (this.state !== "new") throw new RpcError(ErrorCode.CONFLICT, "session already started");
    this.state = "starting";
    const env = { ...this.deps.baseEnv, ...this.params.env };
    // Codex Security may disable Git discovery when an earlier checkout is gone.
    // Pin only the system Git when it is already the session's selected executable.
    if (env.CODEX_SECURITY_GIT === undefined && env.PATH &&
        Bun.which("git", { PATH: env.PATH, cwd: this.params.cwd }) === "/usr/bin/git") {
      env.CODEX_SECURITY_GIT = "/usr/bin/git";
    }
    this.agentEnv = env;
    const clones = this.params.memory_clones ?? [];
    if (clones.length > 0) {
      this.memories = await readCloneMemories(clones, env);
      // Stopped while the memory was read: no agent is started for a stopped session.
      if (this.state !== "starting") throw new RpcError(ErrorCode.UNAVAILABLE, "the session was stopped while starting");
    }
    let server: AppServer;
    const hooks: ChauffeurHooks = { start: this.params.start_hook ?? undefined };
    try {
      const executable = this.deps.resolveExecutable(env);
      hooks.guard = this.deps.hookCommand({
        guard: this.params.design_dir ? "design" : this.params.read_only ? "read-only" : undefined,
        clones: this.params.source_clones ?? [],
        board: this.params.board_file,
        unattended: this.params.unattended?.protected_branches,
        automation: this.params.automation,
      });
      server = this.deps.spawn({
        executable,
        args: appServerArgs(hooks, !!this.params.automation),
        cwd: this.params.cwd,
        env,
        log: this.host.log,
        handlers: {
          notification: (message) => this.onNotification(message),
          request: (message) => this.onRequest(message),
        },
      });
    } catch (error) {
      this.state = "ended";
      throw error instanceof RpcError ? error : new RpcError(ErrorCode.UNAVAILABLE, `Codex failed to start: ${errorMessage(error)}`);
    }
    this.server = server;
    void server.exited.then((reason) => this.onExit(reason));

    const failed = new Promise<never>((_, reject) => {
      this.failStart = reject;
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeoutMs = this.deps.initTimeoutMs ?? 60_000;
    const timedOut = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`no answer after ${timeoutMs / 1000}s`)), timeoutMs);
    });
    let model: string;
    try {
      ({ model } = await Promise.race([this.openThread(server, hooks), failed, timedOut]));
    } catch (error) {
      this.state = "ended";
      void server.close().catch((error: unknown) => this.host.log.error(`Codex startup cleanup remains unconfirmed: ${errorMessage(error)}`));
      throw new RpcError(ErrorCode.UNAVAILABLE, `Codex failed to start: ${errorMessage(error)}`);
    } finally {
      clearTimeout(timer);
      this.failStart = undefined;
    }
    if (this.state !== "starting") throw new RpcError(ErrorCode.UNAVAILABLE, "the session was stopped while starting");
    this.state = "running";
    this.mapper.model = model || null;
    this.emit({
      type: "session_started",
      agent_session_id: this.threadId,
      model: model || null,
      ...(this.forkedFrom ? { forked_from_session_id: this.forkedFrom } : {}),
    });
    if (this.forkedFrom) {
      this.emit(notice("info", "This conversation is open in another app, so you're now in a copy and new messages won't sync between the two."));
    }
    this.mcp.start();
    if (this.params.prompt || this.params.prompt_attachments.length > 0) {
      this.queue.unshift({ text: this.params.prompt ?? "", attachments: this.params.prompt_attachments, id: this.params.prompt_message_id });
    }
    this.flushQueue();
    return {
      agent_session_id: this.threadId,
      ...(server.pid === undefined ? {} : { native_pid: server.pid }),
      ...(this.memories.length > 0 ? { memory: memoriesGiven(this.memories) } : {}),
    };
  }

  send(text: string, attachments: Attachment[] = [], messageId?: string): void {
    if (this.state === "stopping" || this.state === "ended") {
      throw new RpcError(ErrorCode.NOT_FOUND, "the session is stopping");
    }
    const message: Message = { text, attachments, id: messageId };
    if (this.state !== "running" || this.compaction) {
      this.queue.push(message);
    } else if (isCompactCommand(message)) {
      // Not steered into a turn: it runs once the turn ends.
      this.queue.push(message);
      if (!this.busy && !this.activeTurnId && !this.turnStarting) this.flushQueue();
    } else if (this.activeTurnId) {
      void this.steer(message, this.activeTurnId);
    } else if (this.turnStarting) {
      this.queue.push(message);
    } else {
      this.queue.push(message);
      this.flushQueue();
    }
  }

  keptBy(): string[] {
    return [
      this.state !== "running" && `session ${this.state}`,
      (this.busy || this.activeTurnId || this.turnStarting) && "turn running",
      this.compaction && "compacting",
      this.queue.length > 0 && "messages queued",
      this.requests.waiting() && "waiting for an answer",
      ...this.mcp.connecting().map((name) => `connecting ${name}`),
    ].filter((reason): reason is string => typeof reason === "string");
  }

  /**
   * Cancels the open requests (an interrupt, the turn's end, a stop) and Chauffeur's tool calls,
   * whose delegated chats are interrupted only by the user's interrupt or stop (`interrupt`).
   */
  private cancelRequests(delegated: "interrupt" | "detach"): void {
    this.requests.cancelAll();
    for (const id of this.toolCalls.keys()) this.withdrawToolCall(id, delegated);
  }

  /** A tool call Codex no longer waits for: aborted, or for `delegate`, as `cancelRequests` says. */
  private withdrawToolCall(id: RpcId, delegated: "interrupt" | "detach"): void {
    const call = this.toolCalls.get(id);
    if (!call) return;
    if (call.delegate && delegated === "detach") call.detach.abort();
    else call.abort.abort();
  }

  /** Only a message still in the local queue (between turns, or behind a compaction) can be taken back: a steered one is read at once. */
  async withdraw(messageId: string): Promise<boolean> {
    const index = this.queue.findIndex((message) => message.id === messageId);
    if (index < 0) return false;
    this.queue.splice(index, 1);
    this.emit({ type: "user_message_withdrawn", message_id: messageId });
    return true;
  }

  async interrupt(): Promise<void> {
    this.cancelRequests("interrupt");
    this.compaction?.abort.abort();
    if (this.state !== "running" || !this.server) return;
    if (this.activeTurnId) {
      try {
        await this.server.request("turn/interrupt", { threadId: this.threadId, turnId: this.activeTurnId });
      } catch (error) {
        throw new RpcError(ErrorCode.INTERNAL, `interrupt failed: ${errorMessage(error)}`);
      }
    } else if (this.modelCatalogWait) {
      this.modelCatalogWait.abort();
    } else if (this.turnStarting || this.compaction?.nativeEnded) {
      // Interrupted once Codex says which turn it started.
      this.interruptPending = true;
    }
  }

  respond(requestId: string, response: RequestResponse): void {
    this.requests.respond(requestId, response);
  }

  /** Codex reports no task of its own that could be stopped apart from its turn. */
  async stopTask(): Promise<void> {
    throw new RpcError(ErrorCode.BAD_REQUEST, "Codex has no task to stop: interrupt the chat instead");
  }

  async configure(changes: SessionChanges): Promise<void> {
    if (this.state !== "running") throw new RpcError(ErrorCode.CONFLICT, "the session is not running");
    if (changes.effort !== undefined && changes.effort.trim() === "") {
      throw new RpcError(ErrorCode.INVALID_PARAMS, "effort must not be empty");
    }
    if (changes.model !== undefined) this.pendingModel = changes.model;
    if (changes.effort !== undefined) this.effort = changes.effort;
    if (changes.fast !== undefined) this.pendingFast = changes.fast;
    if (changes.permissionMode !== undefined && changes.permissionMode !== this.mode) {
      this.mode = changes.permissionMode;
      this.modeChanged = true;
    }
    if (this.busy) {
      this.emit(notice("info", "Codex applies model, effort and permission changes from the next turn"));
    }
  }

  stop(): Promise<void> {
    if (this.stopping) return this.stopping;
    const stopping = this.stopSession();
    this.stopping = stopping;
    void stopping.catch(() => { if (this.stopping === stopping) this.stopping = undefined; });
    return stopping;
  }

  private async stopSession(): Promise<void> {
    const running = this.state === "running";
    this.state = "stopping";
    this.failStart?.(new Error("the session was stopped while starting"));
    this.cancelRequests("interrupt");
    this.compaction?.abort.abort();
    this.modelCatalogWait?.abort();
    if (running && this.busy) this.endTurnLocally("interrupted", null);
    this.loseMessages();
    this.mcp.stop();
    const server = this.server;
    if (server && !(await settlesWithin((async () => { await server.close(); await server.exited; })(), this.deps.stopTimeoutMs ?? 15_000))) {
      throw new RpcError(ErrorCode.UNAVAILABLE, "Codex process exit is unconfirmed; keep the workspace fenced and retry stopping the session");
    }
    this.state = "ended";
  }

  /**
   * The thread's MCP servers as Codex reports them, but the tools Chauffeur connected: those are
   * mended in its settings, never by a login of the agent's.
   */
  private async readMcp(): Promise<McpServer[]> {
    const server = this.server;
    if (!server || !this.threadId) return [];
    const statuses: McpServerStatus[] = [];
    let cursor: string | null = null;
    do {
      const page: { data: McpServerStatus[]; nextCursor: string | null } = await server.request("mcpServerStatus/list", { threadId: this.threadId, detail: "toolsAndAuthOnly", cursor });
      statuses.push(...page.data.filter(({ name }) => !this.connected.named.has(name)));
      cursor = page.nextCursor;
    } while (cursor);
    const unknown = statuses.filter((status) => !status.pluginId && isBrokenStatus(codexStatus(status)) && !this.declarations.has(status.name));
    if (unknown.length > 0) await this.readDeclarations(server, unknown.map((status) => status.name));
    return statuses.map((status) => codexMcpServer(status, this.agentEnv, this.declarations.get(status.name)));
  }

  /**
   * The entries of these servers in Codex's config, as the thread sees it (its cwd: a trusted
   * project's `.codex/config.toml` over the user's). Only their variables' names and their file are
   * kept, never a value.
   */
  private async readDeclarations(server: AppServer, names: string[]): Promise<void> {
    let read: CodexConfigRead | undefined;
    try {
      read = (await server.request("config/read", { includeLayers: true, cwd: this.params.cwd })) as CodexConfigRead;
    } catch (error) {
      this.host.log.debug(`reading Codex's config: ${errorMessage(error)}`);
    }
    // The repos' layers are the thread's overrides, which `config/read` does not see.
    const seen = read ? withRepoLayers(read, this.repoLayers) : undefined;
    for (const name of names) this.declarations.set(name, seen ? codexDeclaration(name, seen, this.agentEnv) : undefined);
  }

  /** Codex read its servers' config again: so does the next reading of their variables. */
  private async reloadMcpConfig(server: AppServer): Promise<void> {
    this.declarations.clear();
    await server.request("config/mcpServer/reload", undefined);
  }

  mcpConnect(name: string): Promise<McpConnectResult> {
    return this.mcp.connect(name, () => this.connectServer(name));
  }

  private async connectServer(name: string): Promise<McpConnectResult> {
    const server = this.server;
    if (!server || this.state !== "running") throw new RpcError(ErrorCode.CONFLICT, "the session is not running");
    const known = await this.mcp.settled(name);
    if (!known) throw new RpcError(ErrorCode.NOT_FOUND, `no MCP server ${name} in this chat`);
    if (known.status === "connected") return { auth_url: null };
    if (known.status === "needs_auth") {
      const { authorizationUrl } = await server.request("mcpServer/oauth/login", { name, threadId: this.threadId });
      // Codex says when the login completes (`mcpServer/oauthLogin/completed`); reading the server
      // meanwhile also catches it.
      this.mcp.watchLogin(name);
      return { auth_url: authorizationUrl };
    }
    try {
      await this.reloadMcpConfig(server);
    } finally {
      await this.mcp.refresh();
    }
    if (this.mcp.find(name)?.status === "pending") this.mcp.watchLogin(name);
    return { auth_url: null };
  }

  /** Codex refused its credentials in a turn: the daemon marks Codex signed out (once a session). */
  private noteAccount(message: ServerNotification): void {
    if (this.accountLost) return;
    let error: { message: string; codexErrorInfo: unknown } | null | undefined;
    if (message.method === "error") error = message.params.error;
    if (message.method === "turn/completed") error = message.params.turn.error;
    if (!error || error.codexErrorInfo !== "unauthorized") return;
    this.accountLost = true;
    this.emit({ type: "account_lost", message: error.message || "Codex's login was refused" });
  }

  /** initialize → initialized → (hooks/list) → thread/start or thread/resume. */
  private async openThread(server: AppServer, hooks: ChauffeurHooks): Promise<{ model: string }> {
    const init = await server.request("initialize", {
      clientInfo: { name: "chauffeur", title: "Chauffeur", version: SIDECAR_VERSION },
      // The experimental API, for the thread's dynamic tools (Chauffeur's repo tools).
      capabilities: { experimentalApi: true, requestAttestation: false, optOutNotificationMethods: OPTED_OUT_NOTIFICATIONS },
    });
    const version = /\/(\d+\.\d+\.\d+)/.exec(init.userAgent)?.[1];
    if (version && version !== CODEX_APP_SERVER_VERSION) {
      this.host.log.warn(`codex ${version} differs from the protocol types (generated from ${CODEX_APP_SERVER_VERSION})`);
    }
    server.notify("initialized");
    // The picker reads a different process. Warm this one while the hook and thread open.
    if (this.params.model && !this.mapper.local) this.modelCatalog = this.loadModelCatalog(server);
    const trust = await this.trustHooks(server, hooks);
    await this.addRepoSkills(server);
    // A local model's Codex runs apart from the user's config (the daemon gives it a CODEX_HOME of
    // its own), which trusts no repo: their layers, mostly MCP servers, are left out rather than
    // said untrusted in the chat.
    const repoConfig = this.mapper.local ? {} : await this.repoConfig(server);
    const socket = await this.daemonSocket(server, repoConfig);
    const design = this.params.design_dir;
    const { approvalPolicy, sandbox, approvalsReviewer } = modeSettings(this.mode, this.params.read_only, !!design);
    const docMaxBytes = projectDocMaxBytes(this.mapper.local);
    const longDoc = longDocNote(this.params.cwd, docMaxBytes);
    // A thread that may not leave its sandbox is not told to ask. The board's paragraph (the
    // daemon's, none in a design chat) goes with its tools: to a thread given them, never to one
    // started without them.
    const instructions = (board: boolean) => {
      const text = [this.params.append_system_prompt, longDoc, board ? this.params.board_notice : undefined, memoriesPrompt(this.memories, "codex"), this.params.read_only || design ? undefined : SANDBOX_NOTE]
        .filter(Boolean)
        .join("\n\n");
      return text ? { developerInstructions: text } : {};
    };
    // With the daemon's socket, or an exploration's network (GitHub alone), the thread begins in
    // the sandbox that starts Codex's network proxy, and its first turn sets the mode's own (see
    // daemonSocketConfig and explorationNetworkConfig). A design chat's first turn sets its
    // sandbox too, which a thread can only be given by name.
    const exploration = this.params.read_only && !design;
    const network = !!socket || exploration;
    // Chauffeur's browser, for a new thread, or a resumed one that started with its tools (a thread
    // keeps the tools it started with): the user's own Playwright servers are not started in it.
    const resumed = this.params.resume_session_id;
    const resumedTools = resumed ? await this.threadTools(server, resumed) : undefined;
    const browser = !!this.params.browser && !design;
    const browsing = browser && (!resumed || hasBrowserTools(resumedTools));
    const playwrightOff = browsing ? await this.playwrightOff(server, repoConfig) : {};
    if (this.params.connections?.length) this.connected = await this.connections(server);
    if (network || design) this.modeChanged = true;
    const common = {
      cwd: this.params.cwd,
      approvalPolicy,
      approvalsReviewer,
      sandbox: network ? "workspace-write" : sandbox,
      config: {
        ...threadOverrides(repoConfig, {
          ...threadConfig(design ? [] : this.params.additional_directories, trust, exploration, socket, this.params.gitlab_host),
          ...(design ? designThreadConfig(design, !!this.params.browser) : {}),
          ...playwrightOff,
          ...this.connected.config,
        }),
        project_doc_max_bytes: docMaxBytes,
        // Codex has no metadata for a local model: it would assume a hosted model's window.
        ...(this.mapper.local ? { model_context_window: LOCAL_CONTEXT_WINDOW } : {}),
      },
      ...threadModel(this.params.model),
      ...(this.params.fast ? { serviceTier: FAST_SERVICE_TIER } : {}),
    };
    // A design chat adds no repo, delegates nothing and keeps no board: no Chauffeur tools. An
    // exploration's agent has no CLI: `session_ensure` is its `chauffeur session ensure`.
    const tools = {
      delegate: this.params.delegate,
      sessionEnsure: this.params.read_only,
      runCommand: proposesRunCommands(this.params),
      run: !!this.params.automation,
      browser,
    };
    const designTools = design && this.params.browser ? codexDesignBrowserTools() : [];
    this.threadSettings = { ...common, ...instructions(!design), dynamicTools: design ? designTools : codexChauffeurTools(tools) };
    const response = resumed
      ? await this.resumeThread(server, resumed, { ...common, ...instructions(!design && hasBoardTools(resumedTools)) })
      : await server.request("thread/start", this.threadSettings);
    this.threadId = response.thread.id;
    await this.loadSkills(server);
    // A local model keeps its `ollama/` id: Codex reports Ollama's name alone.
    return { model: this.mapper.local && this.params.model ? this.params.model : response.model };
  }

  /**
   * The dynamic tools the thread `threadId` started with, from its rollout: one started before
   * Chauffeur gave the board's or the browser's has none of them. Unknown is none: the board's
   * tools' descriptions still say when to keep it, and the user's own browser stays.
   */
  private async threadTools(server: AppServer, threadId: string): Promise<unknown> {
    try {
      const { thread } = await server.request("thread/read", { threadId, includeTurns: false });
      const meta = thread.path ? await readSessionMeta(thread.path) : undefined;
      return meta?.dynamic_tools;
    } catch (error) {
      this.host.log.debug(`the tools of thread ${threadId} are unknown: ${errorMessage(error)}`);
      return undefined;
    }
  }

  /**
   * The user's Playwright servers (their config's, a trusted project's, the repos'), turned off
   * for this thread only: `mcp_servers.<name>.enabled = false` (docs/adr/shared-browser-for-agents.md).
   */
  private async playwrightOff(server: AppServer, repoConfig: Record<string, JsonValue>): Promise<Record<string, JsonValue>> {
    const names = new Set(playwrightServers(repoConfig.mcp_servers));
    try {
      const read = (await server.request("config/read", { includeLayers: false, cwd: this.params.cwd })) as CodexConfigRead;
      const servers = read.config && typeof read.config === "object" ? (read.config as Record<string, unknown>).mcp_servers : undefined;
      for (const name of playwrightServers(servers)) names.add(name);
    } catch (error) {
      this.host.log.debug(`reading Codex's config: ${errorMessage(error)}`);
    }
    // Codex splits an override's key on its dots: a server whose name has one is left as it is.
    return Object.fromEntries([...names].filter((name) => !name.includes(".")).map((name) => [`mcp_servers.${name}.enabled`, false]));
  }

  /** What the thread is told of the tools connected once for every agent: none of them when what the user has is not known. */
  private async connections(server: AppServer): Promise<CodexConnections> {
    const plugins = pluginServers(this.agentEnv);
    try {
      const read = (await server.request("config/read", { includeLayers: false, cwd: this.params.cwd })) as CodexConfigRead;
      const config = withRepoLayers(read, this.repoLayers).config as Table;
      // Unlike `account/read`, it waits on no network.
      const account = plugins.some(({ app }) => app) ? await server.request("getAuthStatus", { includeToken: false, refreshToken: false }) : undefined;
      const listed = account?.authMethod?.startsWith("chatgpt") ? await server.request("hooks/list", { cwds: [this.params.cwd] }) : undefined;
      const hooks = listed?.data.flatMap((folder) => folder.hooks);
      return codexConnections(this.params, { config, plugins, hooks }, this.host.log);
    } catch (error) {
      this.host.log.warn(`the thread goes without the tools connected in Chauffeur: ${errorMessage(error)}`);
      return this.connected;
    }
  }

  /**
   * Resumes the chat's thread. Codex writes a thread down only at its first turn: one whose first
   * turn never started (its model missing from an outdated Codex's catalog, then Codex updated)
   * has nothing to resume, and a new thread carries on in its place, nothing lost.
   */
  private async resumeThread(server: AppServer, threadId: string, common: Omit<ThreadResumeParams, "threadId" | "excludeTurns">) {
    const fresh = this.threadSettings;
    const params = { threadId, excludeTurns: true, ...common };
    // A previous app-server can still hold the writer lock briefly while shutting down.
    const delays = this.deps.writerRetryDelaysMs ?? [250, 500, 1250];
    for (let attempt = 0; ; attempt++) {
      try {
        return await server.request("thread/resume", params);
      } catch (error) {
        if (fresh && /no rollout found/i.test(errorMessage(error))) {
          this.host.log.info(`thread ${threadId} never had a turn: a new thread replaces it`);
          return server.request("thread/start", fresh);
        }
        if (!/already has an active writer/i.test(errorMessage(error))) throw error;
        const delay = delays[attempt];
        if (delay === undefined) {
          const copy = await server.request("thread/fork", params);
          this.host.log.info(`thread ${threadId} is open in another app: the chat goes on in a copy, ${copy.thread.id}`);
          this.forkedFrom = threadId;
          return copy;
        }
        await Bun.sleep(delay);
        if (this.state !== "starting") throw error;
      }
    }
  }

  /**
   * The daemon's socket to allow in the thread's sandbox, for `chauffeur` commands: none in an
   * exploration (no `CHAUFFEUR_HOME` in its environment), nor when the user's config or a repo's
   * already gives the sandbox the network, which reaches the socket as it is.
   */
  private async daemonSocket(server: AppServer, repoConfig: Record<string, JsonValue>): Promise<string | undefined> {
    const socket = daemonSocket(this.params.env, this.params.read_only || !!this.params.design_dir);
    if (!socket || sandboxNetworkOpen(repoConfig)) return undefined;
    try {
      const read = (await server.request("config/read", { includeLayers: false, cwd: this.params.cwd })) as CodexConfigRead;
      if (sandboxNetworkOpen(read.config)) return undefined;
    } catch (error) {
      this.host.log.debug(`reading Codex's config: ${errorMessage(error)}`);
    }
    return socket;
  }

  /**
   * Codex only runs hooks the user trusted. Chauffeur's own come from the app-server's command line,
   * so the sidecar trusts these exact hooks (by the hash Codex computed) for this thread, and no other.
   */
  private async trustHooks(server: AppServer, { guard, start }: ChauffeurHooks): Promise<Record<string, JsonValue> | undefined> {
    const own = [guard, start].filter((command) => command !== undefined);
    if (own.length === 0) return undefined;
    const trust: Record<string, JsonValue> = {};
    const trusted = new Set<string>();
    try {
      const listed = await server.request("hooks/list", { cwds: [this.params.cwd] });
      for (const entry of listed.data) {
        for (const metadata of entry.hooks) {
          if (metadata.source === "sessionFlags" && metadata.handlerType === "command" && own.includes(metadata.command)) {
            trust[metadata.key] = { trusted_hash: metadata.currentHash };
            trusted.add(metadata.command);
          }
        }
      }
      const unlisted = own.filter((command) => !trusted.has(command));
      if (unlisted.length > 0) this.host.log.warn(`Codex did not list Chauffeur's hooks: ${unlisted.join("; ")}`);
    } catch (error) {
      this.host.log.warn(`hooks/list failed: ${errorMessage(error)}`);
    }
    if (guard && !trusted.has(guard)) {
      this.emit(
        notice(
          "warning",
          "Chauffeur's guards are not active for this Codex chat: `git worktree add`, writes into the user's own clones, and patches of the workspace's board file; the workspace instructions still forbid the first two",
        ),
      );
    }
    return trusted.size > 0 ? trust : undefined;
  }

  private async startTurn(messages: Message[]): Promise<void> {
    const server = this.server;
    if (!server || this.state !== "running") return;
    this.turnStarting = true;
    const opening = { messages, asked: false };
    this.opening = opening;
    // Announced now, as Claude does when it hands a message over: by the time `session.send`
    // (or `session.start` with a prompt) answers, the chat is working.
    this.beginTurn();
    const pendingModel = this.pendingModel;
    const model = pendingModel ?? this.params.model;
    if (this.firstTurn && model && !localModelName(model)) {
      const wait = new AbortController();
      this.modelCatalogWait = wait;
      try {
        await this.confirmModel(server, model, wait.signal);
      } catch (error) {
        if (this.state === "running") {
          this.loseOpening(false);
          if (wait.signal.aborted) this.endTurnLocally("interrupted", null);
          // OpenAI offers a new model only to a Codex recent enough for it.
          else if (error instanceof ModelMissing) {
            this.endTurnLocally("error", `${model} is not in this Codex's model catalog: a newer Codex may offer it. Update Codex or select another model, then try again.`, false, { remedy: "update_codex", unavailable: "not_offered" });
          } else {
            this.endTurnLocally("error", `Codex could not confirm ${model} in its model catalog. Try again, or select another model first.`);
          }
        }
        return;
      } finally {
        this.modelCatalogWait = undefined;
      }
      if (this.state !== "running") return;
    }
    const params: TurnStartParams = {
      threadId: this.threadId,
      input: messages.flatMap((message) => this.inputsOf(message)),
      // Reasoning summaries become `thinking` events.
      summary: "auto",
      ...(this.effort ? { effort: this.effort } : {}),
      ...(pendingModel !== undefined ? { model: localModelName(pendingModel) ?? (pendingModel || null) } : {}),
      // null clears the thread's tier: standard speed.
      ...(this.pendingFast !== undefined ? { serviceTier: this.pendingFast ? FAST_SERVICE_TIER : null } : {}),
      ...(this.modeChanged
        ? {
            approvalPolicy: modeSettings(this.mode, this.params.read_only, !!this.params.design_dir).approvalPolicy,
            approvalsReviewer: modeSettings(this.mode, this.params.read_only, !!this.params.design_dir).approvalsReviewer,
            sandboxPolicy: this.params.design_dir
              ? designSandboxPolicy(this.params.design_dir)
              : sandboxPolicy(this.mode, [this.params.cwd, ...this.params.additional_directories], this.params.read_only),
          }
        : {}),
    };
    try {
      opening.asked = true;
      const { turn } = await server.request("turn/start", params);
      this.opening = undefined;
      this.firstTurn = false;
      this.modelCatalog = undefined;
      this.delivered(messages);
      if (pendingModel) this.mapper.model = pendingModel;
      if (this.pendingFast !== undefined) this.fast = this.pendingFast;
      if (this.pendingModel === pendingModel) this.pendingModel = undefined;
      this.pendingFast = undefined;
      this.modeChanged = false;
      if (!this.activeTurnId && !this.completedTurns.has(turn.id)) this.activeTurnId = turn.id;
    } catch (error) {
      // Refused, though a turn runs: Codex has them.
      if (this.activeTurnId) this.delivered(this.opening?.messages ?? []);
      else {
        this.loseOpening(isUnanswered(error));
        this.endTurnLocally("error", `Codex could not start the turn: ${errorMessage(error)}`);
      }
      this.opening = undefined;
    } finally {
      this.turnStarting = false;
    }
    if (this.activeTurnId) {
      if (this.interruptPending) {
        this.interruptPending = false;
        void this.interrupt().catch((error: unknown) => this.host.log.warn(errorMessage(error)));
      }
      // The turn ended before Codex answered, and a compaction runs now: what waits is for after it.
      if (this.compaction) return;
      const steered = this.queue.findIndex(isCompactCommand);
      for (const message of this.queue.splice(0, steered < 0 ? this.queue.length : steered)) void this.steer(message, this.activeTurnId);
    } else {
      this.flushQueue();
    }
  }

  private loadModelCatalog(server: AppServer): Promise<Model[] | null> {
    return readCodexModels(server, true).catch((error: unknown) => {
      this.host.log.debug(`reading the Codex session's model catalog: ${errorMessage(error)}`);
      return null;
    });
  }

  private async confirmModel(server: AppServer, model: string, signal: AbortSignal): Promise<void> {
    const catalog = this.modelCatalog ??= this.loadModelCatalog(server);
    const deadline = AbortSignal.timeout(this.deps.modelCatalogTimeoutMs ?? MODEL_CATALOG_WAIT_MS);
    try {
      const models = await untilAborted(catalog, AbortSignal.any([signal, deadline]));
      if (models?.some((entry) => entry.model === model || entry.id === model)) return;
      throw models ? new ModelMissing() : new Error("Codex's model catalog could not be read");
    } catch (error) {
      // A retry must be able to look again if Codex never answered the first request.
      if (!signal.aborted) this.modelCatalog = undefined;
      throw error;
    }
  }

  /**
   * Runs what waits: the messages up to the first `/compact` as one turn, or that compaction. Not
   * while a turn or a compaction runs; their end calls it again.
   */
  private flushQueue(): void {
    if (this.state !== "running" || this.busy || this.activeTurnId || this.turnStarting || this.compaction || this.queue.length === 0) return;
    const index = this.queue.findIndex(isCompactCommand);
    if (index !== 0) {
      void this.startTurn(this.queue.splice(0, index < 0 ? this.queue.length : index));
      return;
    }
    const [command] = this.queue.splice(0, 1);
    this.beginTurn();
    if (command) this.delivered([command]);
    void this.compact();
  }

  /**
   * Has Codex compact the thread (`/compact`), then ends the turn it runs in.
   */
  private async compact(): Promise<void> {
    const abort = new AbortController();
    this.compaction = { abort };
    const startedAt = Date.now();
    let failure: string | undefined;
    let after: number | null = null;
    try {
      after = await this.compactNatively(abort.signal);
    } catch (error) {
      failure = abort.signal.aborted ? "interrupted" : errorMessage(error);
    } finally {
      this.compaction = undefined;
      // An interrupt meant for the compaction's turn, which never started.
      this.interruptPending = false;
    }
    if (this.state !== "running") return;
    if (failure) this.emit(notice("warning", `The compaction did not finish: ${failure}`));
    this.busy = false;
    this.emit({
      type: "turn_ended",
      outcome: failure === "interrupted" ? "interrupted" : failure ? "error" : "success",
      duration_ms: Date.now() - startedAt,
      cost_usd: null,
      context_tokens: after,
      error: failure && failure !== "interrupted" ? failure : null,
    });
    this.flushQueue();
  }

  /**
   * Codex's own compaction of the thread: a turn of its own, whose end is the compaction's (its
   * context tokens, when Codex reported them).
   */
  private async compactNatively(signal: AbortSignal): Promise<number | null> {
    const server = this.server;
    const compaction = this.compaction;
    if (!server || !compaction) throw new Error("the session is not running");
    signal.throwIfAborted();
    const ended = new Promise<TurnEnded>((resolve) => {
      compaction.nativeEnded = resolve;
    });
    // Not raced with an interrupt, which interrupts the compaction's turn (once it started): its
    // end comes here.
    await server.request("thread/compact/start", { threadId: this.threadId });
    const event = await ended;
    if (event.outcome === "interrupted") throw new Error("interrupted");
    if (event.outcome !== "success") throw new Error(event.error ?? "Codex failed to compact");
    return event.context_tokens;
  }

  /**
   * Each repo's own `.codex/config.toml`, as Codex loads it in the repo (trusted repos only), for
   * the thread's config. What Codex leaves out, and clashes between repos, are said in the chat
   * when it starts, not when it resumes.
   */
  private async repoConfig(server: AppServer): Promise<Record<string, JsonValue>> {
    const read = await readRepoLayers(server, this.params.additional_directories);
    const merged = mergeRepoLayers(read.enabled);
    this.repoLayers = merged.given;
    const said: string[] = [
      ...read.untrusted.map(({ dir, reason }) => `${basename(dir)}'s .codex/config.toml is not loaded: Codex does not trust this repo. ${reason}`),
      ...read.failed.map(({ dir, error }) => `${basename(dir)}'s .codex/config.toml is not loaded: ${error}`),
      ...merged.clashes,
    ];
    for (const message of said) {
      this.host.log.warn(message);
      if (!this.params.resume_session_id) this.emit(notice("warning", message));
    }
    return merged.config;
  }

  /** Lets the thread see each repo's own skills (see repoSkillRoots). */
  private async addRepoSkills(server: AppServer): Promise<void> {
    const extraRoots = repoSkillRoots(this.params.additional_directories);
    if (extraRoots.length === 0) return;
    try {
      await server.request("skills/extraRoots/set", { extraRoots });
    } catch (error) {
      this.host.log.warn(`skills/extraRoots/set failed: ${errorMessage(error)}`);
    }
  }

  private async loadSkills(server: AppServer): Promise<void> {
    try {
      const skills = await codexSkills(server, this.params.cwd, this.params.additional_directories);
      this.skills = new Map(skills.map((skill) => [skill.name, skill.path]));
    } catch (error) {
      this.host.log.warn(`skills/list failed: ${errorMessage(error)}`);
    }
  }

  /** A message's inputs, with the skill it runs when it starts with `/name`. */
  private inputsOf(message: Message): UserInput[] {
    const inputs = userInputs(message.text, message.attachments, this.mode, this.params.cwd, this.params.read_only);
    const skill = skillInput(message.text, this.skills);
    return skill ? [skill, ...inputs] : inputs;
  }

  private async steer(message: Message, turnId: string): Promise<void> {
    const server = this.server;
    if (!server) return;
    this.steering.add(message);
    try {
      await server.request("turn/steer", {
        threadId: this.threadId,
        input: this.inputsOf(message),
        expectedTurnId: turnId,
      });
      this.steering.delete(message);
      this.delivered([message]);
    } catch (error) {
      // Told of already, by the session's end.
      if (!this.steering.delete(message)) return;
      if (isUnanswered(error)) return this.lose([message], true);
      // Usually the turn ended meanwhile: run the message as the next turn.
      this.host.log.debug(`steer failed, queuing: ${errorMessage(error)}`);
      this.queue.push(message);
      this.flushQueue();
    }
  }

  /** Codex will not have read these, or may have (`inDoubt`): its session ends, or its turn did not start. */
  private lose(messages: Iterable<Message>, inDoubt: boolean): void {
    for (const { id } of messages) {
      if (id) this.host.emit({ type: "user_message_undelivered", message_id: id, ...(inDoubt && { in_doubt: true }) });
    }
  }

  /** The messages of a turn that does not start, and what waits behind them: read alone, it would go first. */
  private loseOpening(inDoubt: boolean): void {
    this.lose(this.opening?.messages ?? [], inDoubt);
    this.opening = undefined;
    this.lose(this.queue.splice(0), false);
  }

  /** The session ends: those Codex was given and has not said it has may have been read. */
  private loseMessages(): void {
    this.loseOpening(this.opening?.asked === true);
    this.lose(this.steering, true);
    this.steering.clear();
  }

  private delivered(messages: Message[]): void {
    for (const message of messages) {
      if (message.id) this.emit({ type: "user_message_delivered", message_id: message.id });
    }
  }

  private onNotification(message: ServerNotification): void {
    this.deps.trace?.(this.host.chatId, message);
    if (this.state === "ended") return;
    this.noteAccount(message);
    if (ofAnotherThread(message, this.threadId)) return;
    switch (message.method) {
      case "mcpServer/startupStatus/updated":
        if (message.params.threadId === null || message.params.threadId === this.threadId) void this.mcp.refresh();
        break;
      case "mcpServer/oauthLogin/completed":
        if (message.params.success && this.server) {
          // The thread connects with its new login once its servers are reloaded.
          void this.reloadMcpConfig(this.server)
            .catch((error: unknown) => this.host.log.debug(`reloading MCP servers: ${errorMessage(error)}`))
            .then(() => this.mcp.refresh());
        }
        break;
      case "turn/started":
        if (this.pendingModel) this.mapper.model = this.pendingModel;
        this.mapper.fast = this.pendingFast ?? this.fast;
        this.activeTurnId = message.params.turn.id;
        if (this.interruptPending && this.compaction?.nativeEnded) {
          this.interruptPending = false;
          void this.interrupt().catch((error: unknown) => this.host.log.warn(errorMessage(error)));
        }
        break;
      case "serverRequest/resolved": {
        // Codex withdrew a request (turn interrupted or ended): close it on our side too.
        const requestId = this.serverRequests.get(message.params.requestId);
        if (requestId) this.requests.cancel(requestId);
        // An interrupt of the user's has already stopped its delegated chats: this is the turn's end.
        this.withdrawToolCall(message.params.requestId, "detach");
        break;
      }
      case "turn/completed":
        // Requests of the turn resolve before its `turn_ended`, which leaves the chat idle.
        this.cancelRequests("detach");
        break;
      default:
        break;
    }
    for (const event of this.mapper.map(message)) {
      const nativeEnded = this.compaction?.nativeEnded;
      if (event.type === "turn_started") {
        if (!nativeEnded) this.beginTurn();
        continue;
      }
      if (event.type === "turn_ended") {
        if (nativeEnded) {
          nativeEnded(event);
          continue;
        }
        this.beginTurn();
        this.busy = false;
      }
      this.emit(event);
    }
    if (message.method === "turn/completed") {
      // A turn may have used, or lost, a server: read them again.
      if (this.state === "running") void this.mcp.refresh();
      this.completedTurns.add(message.params.turn.id);
      if (this.activeTurnId === message.params.turn.id) this.activeTurnId = null;
      this.interruptPending = false;
      this.flushQueue();
    }
  }

  private async onRequest(message: ServerRequest): Promise<unknown> {
    this.deps.trace?.(this.host.chatId, message);
    switch (message.method) {
      case "item/commandExecution/requestApproval": {
        const p = message.params;
        const input: Record<string, JsonValue> = { command: p.command ? shellScript(p.command) : null, cwd: p.cwd ?? null };
        if (p.kind !== "command") input.kind = p.kind;
        if (p.reason) input.reason = p.reason;
        const outcome = await this.askPermission(message.id, CODEX_TOOLS.command, input, p.reason ?? null, commandRules(p));
        return { decision: commandDecision(outcome) };
      }
      case "item/fileChange/requestApproval": {
        const p = message.params;
        const changes = this.mapper.changesOf(p.itemId);
        // The board is never put to the user: its tools change it (the hook refuses such a patch first).
        const board = this.boardChange(changes);
        if (board) {
          this.emit(notice("warning", `An edit was refused: ${board}`));
          if (this.activeTurnId) void this.steer({ text: `Chauffeur refused that edit: ${board}`, attachments: [] }, this.activeTurnId);
          return { decision: "decline" satisfies FileChangeApprovalDecision };
        }
        const input: Record<string, JsonValue> = {
          changes: changes.map((change) => ({ path: change.path, kind: change.kind.type, diff: change.diff })),
        };
        if (p.reason) input.reason = p.reason;
        if (p.grantRoot) input.grant_root = p.grantRoot;
        const outcome = await this.askPermission(message.id, CODEX_TOOLS.fileChange, input, p.reason ?? null, fileRules(p, changes));
        return { decision: fileDecision(outcome) };
      }
      case "item/permissions/requestApproval": {
        const p = message.params;
        const input = { permissions: p.permissions as JsonValue, cwd: p.cwd, reason: p.reason };
        const outcome = await this.askPermission(message.id, "permissions", input, p.reason);
        const granted: PermissionsRequestApprovalResponse =
          outcome.type === "allow"
            ? {
                permissions: {
                  ...(p.permissions.network ? { network: p.permissions.network } : {}),
                  ...(p.permissions.fileSystem ? { fileSystem: p.permissions.fileSystem } : {}),
                },
                scope: outcome.always ? "session" : "turn",
              }
            : { permissions: {}, scope: "turn" };
        return granted;
      }
      case "item/tool/requestUserInput": {
        // Codex's AskUserQuestion: the same question card, answers sent back by question id.
        const p = message.params;
        const questions: Question[] = p.questions.map((q) => ({
          question: q.question,
          header: q.header,
          multi_select: false,
          options: (q.options ?? []).map((o) => ({ label: o.label, description: o.description })),
        }));
        const outcome = await this.requests.ask("question", (requestId) => {
          this.serverRequests.set(message.id, requestId);
          return { type: "question", request_id: requestId, questions };
        });
        this.serverRequests.delete(message.id);
        const answers: ToolRequestUserInputResponse["answers"] = {};
        if (outcome.type === "answer") {
          for (const q of p.questions) {
            const answer = outcome.answers[q.question];
            if (answer) answers[q.id] = { answers: [answer] };
          }
        } else if (outcome.type === "deny" && outcome.message && this.activeTurnId) {
          void this.steer({ text: outcome.message, attachments: [] }, this.activeTurnId);
        }
        return { answers } satisfies ToolRequestUserInputResponse;
      }
      case "item/tool/call": {
        // Chauffeur's tools; those that ask the user have their question withdrawn if Codex withdraws the call, and
        // `delegate` waits for a delegated chat (`toolCalls` says what becomes of it when Codex stops waiting).
        // Aborted too while it has not asked yet (it first reads the repos from the daemon).
        const startedAt = Date.now();
        const held = heldBackDelegate(message.params, this.lastToolCall, startedAt);
        if (held) return { contentItems: [{ type: "inputText", text: held.text }], success: false };
        // A browser tool that gives the page local files: the user is asked, but in bypass mode (and
        // in a design chat, which never asks), Always allow on one holding for it in the chat.
        const { tool, namespace } = message.params;
        if (givesFiles(tool) && this.mode !== "bypass_permissions" && !this.params.design_dir) {
          const name = `mcp__${namespace}__${tool}`;
          const input = (message.params.arguments ?? {}) as Record<string, JsonValue>;
          const outcome = await this.askPermission(message.id, name, input, uploadTitle(tool, input), [toolRule(name)]);
          if (outcome.type !== "allow") return { contentItems: [{ type: "inputText", text: UPLOAD_REFUSED }], success: false };
        }
        const call = { abort: new AbortController(), detach: new AbortController(), delegate: tool === DELEGATE };
        this.toolCalls.set(message.id, call);
        try {
          return await codexToolCall(message.params, this.host, this.requests, {
            signal: call.abort.signal,
            detach: call.detach.signal,
            asked: (requestId) => this.serverRequests.set(message.id, requestId),
          });
        } finally {
          this.toolCalls.delete(message.id);
          this.serverRequests.delete(message.id);
          this.lastToolCall = { turnId: message.params.turnId, startedAt, endedAt: Date.now() };
        }
      }
      case "mcpServer/elicitation/request":
        return askMcpElicitation(
          message.params,
          this.requests,
          this.always,
          (requestId) => {
            if (requestId) this.serverRequests.set(message.id, requestId);
            else this.serverRequests.delete(message.id);
          },
          this.connected.named.get(message.params.serverName),
        );
      default:
        this.host.log.warn(`unhandled Codex request ${message.method}`);
        throw new RpcError(ErrorCode.METHOD_NOT_FOUND, `Chauffeur does not handle ${message.method}`);
    }
  }

  /** The board's denial when a patch's changes write it (a move's destination included), else undefined. */
  private boardChange(changes: FileUpdateChange[]): string | undefined {
    const board = this.params.board_file;
    if (!board) return undefined;
    const paths = changes.flatMap((change) => (change.kind.type === "update" && change.kind.move_path ? [change.path, change.kind.move_path] : [change.path]));
    return boardPathsRefusal(board, paths, this.params.cwd);
  }

  /**
   * Puts an approval to the user. `always`: what Always allow on it stands for, Codex's session
   * approval (none where Codex would ask again, absent where it keeps something the request does
   * not show, a network port): a request these rules cover is allowed without asking, and allowing
   * one always allows the open requests the chat's rules then cover, each for the session as Codex
   * would have had it.
   */
  private async askPermission(
    serverId: RpcId,
    toolName: string,
    input: Record<string, JsonValue>,
    title: string | null,
    always?: AlwaysRule[],
  ): Promise<Outcome> {
    const rules = always?.map(({ rule }) => rule) ?? [];
    // Codex asks again for what it does not show (a variant of the command) or no longer knows (a
    // new app-server since the chat's session was closed): the chat's own answer.
    if (this.always.covers(rules)) return { type: "allow", always: true };
    const outcome = await this.requests.ask(
      "permission",
      (requestId) => {
        this.serverRequests.set(serverId, requestId);
        return { type: "permission_request", request_id: requestId, tool_name: toolName, input, title, ...(always ? { always } : {}) };
      },
      {
        subject: { toolName, input, rules },
        resolution: (o) => (rules.length > 0 && o.type === "allow" && o.always ? { rules } : {}),
      },
    );
    this.serverRequests.delete(serverId);
    if (rules.length > 0 && outcome.type === "allow" && outcome.always) {
      this.always.add(rules);
      this.requests.allowCovered((call) => this.always.covering(call.rules), true);
    }
    // Codex's decline carries no message: pass the user's words on to the running turn.
    if (outcome.type === "deny" && outcome.message && this.activeTurnId) {
      void this.steer({ text: `I declined that: ${outcome.message}`, attachments: [] }, this.activeTurnId);
    }
    return outcome;
  }

  private onExit(reason: string): void {
    this.failStart?.(new Error(`codex app-server ${reason}`));
    if (this.state !== "running") return;
    // The app-server died on its own: report it and let the daemon resume the thread.
    this.state = "ended";
    this.host.log.error(`codex app-server ${reason}`);
    // Not the user's stop: the delegated chats work on, their answers wake the resumed thread.
    this.cancelRequests("detach");
    this.host.emit(notice("error", `Codex session ended: codex app-server ${reason}`));
    if (this.busy) this.endTurnLocally("error", `codex app-server ${reason}`, true);
    this.loseMessages();
    this.mcp.stop();
    this.host.ended();
  }

  private beginTurn(): void {
    if (this.busy) return;
    this.busy = true;
    this.emit({ type: "turn_started" });
  }

  private endTurnLocally(outcome: "error" | "interrupted", error: string | null, force = false, more: Pick<TurnEnded, "remedy" | "unavailable"> = {}): void {
    this.busy = false;
    this.activeTurnId = null;
    this.turnStarting = false;
    const event: ChatEvent = { type: "turn_ended", outcome, duration_ms: null, cost_usd: null, context_tokens: null, error, ...more };
    if (force) this.host.emit(event);
    else this.emit(event);
  }

  private emit(event: ChatEvent): void {
    if (this.state === "ended" || this.state === "new") return;
    // One that stops runs no other turn: nothing waits for it.
    this.host.emit(event.type === "turn_ended" && this.state === "running" ? endLeaving(event, [...this.steering, ...this.queue]) : event);
    this.mcp.observe(event);
  }
}

/**
 * A notification of another thread than the chat's: Codex reports the threads of the subagents it
 * spawns (`spawn_agent`) on the same connection. Their turns, text and tools are not the chat's: a
 * subagent's `turn/completed` would end the chat's turn while its own goes on, and the rest of a
 * message streaming then would show twice. Their requests still come to the chat, so their
 * withdrawal does too.
 */
function ofAnotherThread(message: ServerNotification, threadId: string): boolean {
  if (message.method === "serverRequest/resolved") return false;
  const params = message.params as { threadId?: unknown };
  return typeof params.threadId === "string" && params.threadId !== threadId;
}

/** Codex's catalog was read and lacks the chat's model. */
class ModelMissing extends Error {
  constructor() {
    super("model missing from Codex's catalog");
  }
}

/** `promise`, or a rejection as soon as `signal` aborts (an interrupt, a stop). */
function untilAborted<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const aborted = () => reject(signal.reason);
    signal.addEventListener("abort", aborted, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", aborted));
  });
}

const RUNTIME_STATUSES: Record<NonNullable<McpServerStatus["runtimeStatus"]>, McpStatus> = {
  connected: "connected",
  starting: "pending",
  notStarted: "pending",
  authenticationRequired: "needs_auth",
  failed: "failed",
  cancelled: "failed",
  disabled: "disabled",
};

/** A server's status as Codex lists it; without a runtime status (not started yet), its login and tools tell. */
function codexStatus(server: McpServerStatus): McpStatus {
  let status: McpStatus;
  if (server.runtimeStatus) status = RUNTIME_STATUSES[server.runtimeStatus] ?? "failed";
  else if (server.authStatus === "notLoggedIn") status = "needs_auth";
  else if (server.toolsError) status = "failed";
  else status = "connected";
  if (status === "failed" && server.authStatus === "notLoggedIn") status = "needs_auth";
  return status;
}

function isBrokenStatus(status: McpStatus): boolean {
  return status === "failed" || status === "needs_auth";
}

/**
 * A server as Codex lists it. A broken one lacks the variables its error names
 * (`bearer_token_env_var`) and those of its entry in Codex's config (`declaration`: also
 * `env_http_headers` and `env_vars`, which Codex drops without a word) that `env`, the session's,
 * lacks.
 */
export function codexMcpServer(server: McpServerStatus, env: Record<string, string | undefined> = {}, declaration?: CodexDeclaration): McpServer {
  const status = codexStatus(server);
  const mapped: McpServer = {
    name: server.name,
    status,
    error: server.toolsError,
    failed_call: false,
    missing_env: [],
    uses_env: [],
    declared_in: null,
  };
  if (!isBrokenStatus(status)) return mapped;
  const named = codexMissingEnv(server.toolsError);
  const variables = declaration?.variables ?? [];
  const missing = [...new Set([...named, ...unsetVariables(variables, env)])];
  return {
    ...mapped,
    missing_env: missing,
    uses_env: [...new Set([...named, ...variables])],
    declared_in: missing.length === 0 ? null : (declaration?.where ?? codexDeclaredIn(server.name, server.pluginId, env)),
  };
}

function commandDecision(outcome: Outcome): CommandExecutionApprovalDecision {
  switch (outcome.type) {
    case "allow":
      return outcome.always ? "acceptForSession" : "accept";
    case "cancelled":
      return "cancel";
    default:
      return "decline";
  }
}

function fileDecision(outcome: Outcome): FileChangeApprovalDecision {
  switch (outcome.type) {
    case "allow":
      return outcome.always ? "acceptForSession" : "accept";
    case "cancelled":
      return "cancel";
    default:
      return "decline";
  }
}
