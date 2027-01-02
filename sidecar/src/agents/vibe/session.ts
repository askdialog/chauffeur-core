// One Mistral Vibe chat: a `vibe-acp` process per session (its environment carries the workspace's
// variables), one ACP session in it (docs/adr/mistral-vibe-third-agent.md).
//
// Workspace Auto uses Vibe's native classifier where offered. In other modes Vibe runs in `ask`
// and Chauffeur decides its permission requests. ACP has no steering: a message sent while a turn
// runs waits for its end, then goes with
// the others as the next prompt. ACP has no system prompt either: Chauffeur's instructions go
// before the first message of a new session, which Vibe keeps in its history.

import { readFile } from "node:fs/promises";
import { basename } from "node:path";
import { errorMessage } from "../../log.ts";
import { type AlwaysRule, ErrorCode, type Attachment, type ChatEvent, type ModelUnavailable, type PermissionMode, type RequestResponse, type SessionConnection, type SessionStartParams, type SessionStartResult } from "../../protocol.ts";
import { isUnanswered, RpcError, type RpcId } from "../../rpc/peer.ts";
import { settlesWithin } from "../../util/settles-within.ts";
import { SIDECAR_VERSION, VIBE_VERSION } from "../../version.ts";
import { type CloneMemory, memoriesGiven, memoriesPrompt, readCloneMemories } from "../clone-memory.ts";
import type { AgentSession, SessionChanges, SessionHost } from "../agent.ts";
import { toolRule } from "../always-rule.ts";
import { attachmentNote, isImage } from "../attachments.ts";
import { notice } from "../claude/events.ts";
import { PLAN_NOTE } from "../codex/options.ts";
import { DESIGN_BROWSER, designBrowserCommand } from "../design-browser.ts";
import { PendingRequests, type Outcome } from "../pending.ts";
import { endLeaving } from "../turn-end.ts";
import { CHAUFFEUR_TOOLS, TOOLS_DESCRIPTION } from "../repo-tools.ts";
import { proposesRunCommands } from "../run-command-tool.ts";
import type { AcpConnection, SpawnAcp } from "../acp/connection.ts";
import { AcpEventMapper, describe, type AcpToolCall } from "../acp/events.ts";
import { decide } from "../acp/permissions.ts";
import { vibePlaywrightEnv } from "../../browser/user-playwright.ts";
import { type GuardedClone, withRealPaths } from "../../guard/clone-guard.ts";
import { ACP_PROTOCOL_VERSION, type ContentBlock, type InitializeResponse, type McpServerSpec, type NewSessionResponse, type PermissionOption, type PromptResponse, type RequestPermissionOutcome, type RequestPermissionRequest, type SessionNotification, type ToolCallFields } from "../acp/protocol.ts";
import { serveTools, type ToolsServer } from "../acp/tools-server.ts";
import { isGitHubPullRequestRead } from "./github-reads.ts";
import { identifier, vibeConnections, type VibeConnections } from "./connections.ts";
import { vibeBrowserTools, vibeChauffeurTools } from "./tools.ts";
import { observedWorktree } from "./worktree.ts";

export interface VibeSessionDeps {
  spawn: SpawnAcp;
  /** The vibe-acp binary for this environment. May throw an RpcError. */
  resolveExecutable: (env: Record<string, string | undefined>) => string;
  baseEnv: Record<string, string | undefined>;
  /** How long `start` waits for Vibe to initialize and open the session. */
  initTimeoutMs?: number;
  /** Bounds shutdown confirmation; timeout does not release the retained session. */
  stopTimeoutMs?: number;
  newRequestId?: () => string;
  /** Receives every notification and request from Vibe (CHAUFFEUR_SIDECAR_TRACE). */
  trace?: (chatId: string, message: unknown) => void;
  /** How long Chauffeur's waiting tools wait before answering (see tools.ts). */
  answerWithinMs?: number;
}

/** Vibe's mode in which every tool call it gates asks the client. */
export const VIBE_ASK_MODE = "ask";
const VIBE_SMART_APPROVE = "smart-approve";
/** Vibe's error code for a limit reached. A credit used up, a service down and a lost network share the internal error's. */
const VIBE_RATE_LIMITED = -31001;

type State = "new" | "starting" | "running" | "stopping" | "ended";

/** A user message waiting for a turn; the id is the daemon's, to say what becomes of it. */
type Message = { text: string; attachments: Attachment[]; id?: string | undefined };

export class VibeSession implements AgentSession {
  private readonly mapper = new AcpEventMapper();
  private readonly requests: PendingRequests;
  /** The rules the user allowed always in this chat. */
  private readonly always: Set<string>;
  private connection: AcpConnection | undefined;
  /** The workspace's source clones as the guard reads them. */
  private readonly clones: GuardedClone[];
  private tools: ToolsServer | undefined;
  /** What Vibe is told of the tools connected once for every agent. */
  private connected: VibeConnections | undefined;
  private state: State = "new";
  private stopping: Promise<void> | undefined;
  private sessionId = "";
  /** The memory of the workspace's repos this session was given: none when it resumes. */
  private memories: CloneMemory[] = [];
  private failStart: ((error: unknown) => void) | undefined;
  /** Between our `turn_started` and `turn_ended`. */
  private busy = false;
  /** A `session/prompt` is running. */
  private prompting = false;
  /** Its messages, until Vibe shows that it reads them; `asked` once it was given them. */
  private opening: { messages: Message[]; asked: boolean } | undefined;
  private readonly queue: Message[] = [];
  private mode: PermissionMode;
  private nativeMode: string | undefined;
  private smartApproveAvailable = false;
  private warnedAboutSmartApprove = false;
  private readonly worktreeObservations = new Set<Promise<void>>();
  private readonly shellInputs = new Map<string, unknown>();
  /** Settings changed while a turn ran, sent before the next prompt. */
  private pendingModel: string | undefined;
  private pendingEffort: string | undefined;
  /** Aborted by the user's interrupt or the session's stop (Chauffeur's tools, delegated chats). */
  private interruption = new AbortController();
  /** `session/load` replays the conversation as updates: not the chat's to show again. */
  private loading = false;
  /** Chauffeur's instructions, still to go before the first message of a new session. */
  private instructions: string | undefined;
  private sentGitHubReadGuidance = false;
  /** Refusals in the turn, told to the agent at once (guards) or with the next message (the user's). */
  private refusals: string[] = [];
  /** The turn's step was cancelled for a guard's refusal: Vibe is prompted again with why. */
  private cancelledForRefusal = false;
  /** The user interrupted the turn. */
  private userInterrupted = false;
  /** The user's interruption of the prompt under way was sent: one more would add nothing to it. */
  private cancelled = false;
  /** Told the daemon once that Vibe refused its credentials. */
  private accountLost = false;
  /** Said in the chat once the session has started. */
  private pendingNotice: string | undefined;

  constructor(
    private readonly params: SessionStartParams,
    private readonly host: SessionHost,
    private readonly deps: VibeSessionDeps,
  ) {
    this.requests = new PendingRequests((event) => this.emit(event), deps.newRequestId);
    this.always = new Set(params.always_allow ?? []);
    this.clones = withRealPaths(params.source_clones ?? []);
    this.mode = params.permission_mode;
    this.instructions = params.resume_session_id ? undefined : params.append_system_prompt?.trim() || undefined;
  }

  async start(): Promise<SessionStartResult> {
    if (this.state !== "new") throw new RpcError(ErrorCode.CONFLICT, "session already started");
    this.state = "starting";
    const folders = { cwd: this.params.cwd, directories: this.params.additional_directories };
    let env: Record<string, string | undefined> = { ...this.deps.baseEnv, ...this.params.env };
    // Given Chauffeur's browser, the user's own Playwright servers are not started in this session.
    if (this.params.browser && !this.params.design_dir) env = { ...env, ...vibePlaywrightEnv({ env, ...folders }) };
    this.connected = vibeConnections(this.params, { env, ...folders });
    env = { ...env, ...this.connected.env };
    for (const rule of this.connected.always) this.always.add(rule);
    // A resumed session takes no instructions, so no memory either.
    const clones = this.params.memory_clones ?? [];
    if (!this.params.resume_session_id && clones.length > 0) {
      this.memories = await readCloneMemories(clones, env);
      // Stopped while the memory was read: no agent is started for a stopped session.
      if (this.state !== "starting") throw new RpcError(ErrorCode.UNAVAILABLE, "the session was stopped while starting");
      this.instructions = [this.instructions, memoriesPrompt(this.memories, "vibe")].filter(Boolean).join("\n\n") || undefined;
    }
    let connection: AcpConnection;
    try {
      const executable = this.deps.resolveExecutable(env);
      connection = this.deps.spawn({
        executable,
        args: [],
        cwd: this.params.design_dir ?? this.params.cwd,
        env,
        log: this.host.log,
        name: "vibe-acp",
        handlers: {
          notification: (method, params) => this.onNotification(method, params),
          request: (method, params, id) => this.onRequest(method, params, id),
        },
      });
    } catch (error) {
      this.state = "ended";
      throw error instanceof RpcError ? error : new RpcError(ErrorCode.UNAVAILABLE, `Mistral Vibe failed to start: ${errorMessage(error)}`);
    }
    this.connection = connection;
    void connection.exited.then(async (reason) => {
      await Promise.all(this.worktreeObservations);
      this.onExit(reason);
    });

    const failed = new Promise<never>((_, reject) => {
      this.failStart = reject;
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeoutMs = this.deps.initTimeoutMs ?? 60_000;
    const timedOut = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`no answer after ${timeoutMs / 1000}s`)), timeoutMs);
    });
    let model: string | null;
    try {
      model = await Promise.race([this.openSession(connection), failed, timedOut]);
    } catch (error) {
      this.state = "ended";
      this.tools?.close();
      void connection.close().catch((error: unknown) => this.host.log.error(`Vibe startup cleanup remains unconfirmed: ${errorMessage(error)}`));
      if (isSignedOut(error)) this.loseAccount(errorMessage(error));
      throw new RpcError(ErrorCode.UNAVAILABLE, `Mistral Vibe failed to start: ${errorMessage(error)}`);
    } finally {
      clearTimeout(timer);
      this.failStart = undefined;
    }
    if (this.state !== "starting") throw new RpcError(ErrorCode.UNAVAILABLE, "the session was stopped while starting");
    this.state = "running";
    this.mapper.model = model;
    this.emit({ type: "session_started", agent_session_id: this.sessionId, model });
    if (this.pendingNotice) this.emit(notice("warning", this.pendingNotice));
    this.pendingNotice = undefined;
    if (this.params.prompt || this.params.prompt_attachments.length > 0) {
      this.queue.unshift({ text: this.params.prompt ?? "", attachments: this.params.prompt_attachments, id: this.params.prompt_message_id });
    }
    this.flushQueue();
    return {
      agent_session_id: this.sessionId,
      ...(connection.pid === undefined ? {} : { native_pid: connection.pid }),
      ...(this.memories.length > 0 ? { memory: memoriesGiven(this.memories) } : {}),
    };
  }

  /** Opens the native session and applies the chat's settings before the first prompt. */
  private async openSession(connection: AcpConnection): Promise<string | null> {
    const init = await connection.request<InitializeResponse>("initialize", {
      protocolVersion: ACP_PROTOCOL_VERSION,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: "chauffeur", title: "Chauffeur", version: SIDECAR_VERSION },
    });
    const version = init.agentInfo?.version;
    if (version && version !== VIBE_VERSION) this.host.log.warn(`vibe ${version} differs from the version Chauffeur was tried with (${VIBE_VERSION})`);
    const mcpServers = [...this.mcpServers(), ...(this.connected?.servers ?? [])];
    const directories = this.params.design_dir ? [] : this.params.additional_directories;
    let opened: NewSessionResponse;
    if (this.params.resume_session_id) {
      this.loading = true;
      try {
        opened = await connection.request<NewSessionResponse>("session/load", {
          sessionId: this.params.resume_session_id,
          cwd: this.params.design_dir ?? this.params.cwd,
          mcpServers,
          ...(directories.length > 0 ? { additionalDirectories: directories } : {}),
        });
      } finally {
        this.loading = false;
      }
      this.sessionId = this.params.resume_session_id;
    } else {
      const open = () =>
        connection.request<NewSessionResponse>("session/new", {
          cwd: this.params.design_dir ?? this.params.cwd,
          mcpServers,
          ...(directories.length > 0 ? { additionalDirectories: directories } : {}),
        });
      opened = await open();
      this.sessionId = opened.sessionId;
      // Trust takes effect from the next session: the first, still empty, is left (Vibe keeps none
      // that never got a prompt).
      if (await this.trustWorkspace(connection, opened)) {
        opened = await open();
        this.sessionId = opened.sessionId;
      }
    }
    this.nativeMode = opened.modes?.currentModeId;
    this.smartApproveAvailable = opened.modes?.availableModes.some((mode) => mode.id === VIBE_SMART_APPROVE) ?? false;
    await this.applyMode(connection);
    let model = currentValue(opened, "model");
    if (this.params.model && this.params.model !== model) {
      if (offers(opened, "model", this.params.model)) {
        await this.setOption(connection, "model", this.params.model);
        model = this.params.model;
      } else {
        this.host.log.warn(`Mistral Vibe offers no model ${this.params.model}`);
        this.pendingNotice = `Mistral Vibe does not offer ${this.params.model} on this account: the chat runs on ${model ?? "its default model"}.`;
      }
    }
    if (this.params.effort && this.params.effort !== currentValue(opened, "thinking") && offers(opened, "thinking", this.params.effort)) {
      await this.setOption(connection, "thinking", this.params.effort);
    }
    return model;
  }

  /**
   * Vibe reads a folder's AGENTS.md, where Chauffeur writes the workspace's and the repos'
   * instructions, only once the user trusted the folder. Chauffeur made the workspace folder: it is
   * trusted for Vibe (`trust_cwd`, kept in Vibe's own trust store). A design chat's folder has no
   * AGENTS.md: left as it is. True when it was trusted now.
   */
  private async trustWorkspace(connection: AcpConnection, opened: NewSessionResponse): Promise<boolean> {
    if (this.params.design_dir) return false;
    const trust = (opened._meta?.workspace_trust as { status?: string } | undefined)?.status;
    if (trust !== "untrusted") return false;
    try {
      await connection.request("_trust/decision", { sessionId: this.sessionId, decision: "trust_cwd", cwd: this.params.cwd });
      return true;
    } catch (error) {
      this.host.log.warn(`Vibe did not trust the workspace folder: ${errorMessage(error)}`);
      return false;
    }
  }

  private async setOption(connection: AcpConnection, configId: string, value: string): Promise<void> {
    await connection.request("session/set_config_option", { sessionId: this.sessionId, configId, value });
  }

  private async applyMode(connection: AcpConnection): Promise<void> {
    const wantsSmartApprove = this.mode === "auto" && !this.params.read_only && !this.params.design_dir;
    if (wantsSmartApprove && !this.smartApproveAvailable && !this.warnedAboutSmartApprove) {
      this.warnedAboutSmartApprove = true;
      const message = "This Vibe session does not offer Smart Approve. Chauffeur asks before running new shell commands in Auto.";
      if (this.state === "starting") this.pendingNotice = message;
      else this.emit(notice("warning", message));
    }
    const mode = wantsSmartApprove && this.smartApproveAvailable ? VIBE_SMART_APPROVE : VIBE_ASK_MODE;
    if (this.nativeMode === mode) return;
    const switched = await connection.request("session/set_mode", { sessionId: this.sessionId, modeId: mode });
    if (switched === null) throw new Error(`Vibe did not switch to ${mode}`);
    this.nativeMode = mode;
  }

  /** Chauffeur's tools (not in a design chat), and a design chat's headless browser. */
  private mcpServers(): McpServerSpec[] {
    const design = this.params.design_dir;
    if (design && this.host.browser) {
      this.tools = serveTools(DESIGN_BROWSER, "A browser without a window, to check the design's screens.", vibeBrowserTools(this.host.browser), this.host.log);
      return [this.tools.spec];
    }
    if (design) {
      const browser = designBrowserCommand(design);
      return [{ name: DESIGN_BROWSER, command: browser.command, args: browser.args, env: [] }];
    }
    this.tools = serveTools(
      CHAUFFEUR_TOOLS,
      TOOLS_DESCRIPTION,
      vibeChauffeurTools(this.host, this.requests, {
        delegate: !!this.params.delegate,
        runCommand: proposesRunCommands(this.params),
        run: !!this.params.automation,
        interrupted: () => this.interruption.signal,
        followUp: (text) => this.followUp(text),
        ...(this.deps.answerWithinMs === undefined ? {} : { answerWithinMs: this.deps.answerWithinMs }),
      }),
      this.host.log,
    );
    return [this.tools.spec];
  }

  send(text: string, attachments: Attachment[] = [], messageId?: string): void {
    if (this.state === "stopping" || this.state === "ended") {
      throw new RpcError(ErrorCode.NOT_FOUND, "the session is stopping");
    }
    this.queue.push({ text, attachments, id: messageId });
    this.flushQueue();
  }

  /** A message of Chauffeur's for the agent (an answer that came after its tool call). */
  private followUp(text: string): void {
    if (this.state !== "running") return;
    this.queue.push({ text, attachments: [] });
    this.flushQueue();
  }

  keptBy(): string[] {
    return [
      this.state !== "running" && `session ${this.state}`,
      (this.busy || this.prompting) && "turn running",
      this.queue.length > 0 && "messages queued",
      this.requests.waiting() && "waiting for an answer",
    ].filter((reason): reason is string => typeof reason === "string");
  }

  /** A message still waiting for the next prompt is taken out of it. */
  async withdraw(messageId: string): Promise<boolean> {
    const index = this.queue.findIndex((message) => message.id === messageId);
    if (index < 0) return false;
    this.queue.splice(index, 1);
    this.emit({ type: "user_message_withdrawn", message_id: messageId });
    return true;
  }

  async interrupt(): Promise<void> {
    this.userInterrupted = true;
    this.requests.cancelAll();
    this.interruption.abort();
    this.interruption = new AbortController();
    if (this.state !== "running" || !this.connection || !this.prompting || this.cancelled) return;
    this.cancelled = true;
    this.connection.notify("session/cancel", { sessionId: this.sessionId });
  }

  /** Vibe reads nothing mid-turn: the turn a message waits for is interrupted. */
  async sendNow(): Promise<void> {
    if (this.queue.length > 0) await this.interrupt();
  }

  respond(requestId: string, response: RequestResponse): void {
    this.requests.respond(requestId, response);
  }

  async stopTask(): Promise<void> {
    throw new RpcError(ErrorCode.BAD_REQUEST, "Mistral Vibe has no task to stop: interrupt the chat instead");
  }

  async configure(changes: SessionChanges): Promise<void> {
    if (this.state !== "running") throw new RpcError(ErrorCode.CONFLICT, "the session is not running");
    if (changes.effort !== undefined && changes.effort.trim() === "") {
      throw new RpcError(ErrorCode.INVALID_PARAMS, "effort must not be empty");
    }
    if (changes.permissionMode !== undefined) this.mode = changes.permissionMode;
    if (changes.model !== undefined) this.pendingModel = changes.model;
    if (changes.effort !== undefined) this.pendingEffort = changes.effort;
    if (this.busy) {
      this.emit(notice("info", "Mistral Vibe applies mode, model and effort changes from the next turn"));
      return;
    }
    await this.applySettings();
  }

  /** Gives Vibe changes before the next prompt. */
  private async applySettings(): Promise<void> {
    const connection = this.connection;
    if (!connection) return;
    await this.applyMode(connection);
    const model = this.pendingModel;
    const effort = this.pendingEffort;
    this.pendingModel = undefined;
    this.pendingEffort = undefined;
    if (model) {
      await this.setOption(connection, "model", model);
      this.mapper.model = model;
      this.emit({ type: "session_started", agent_session_id: this.sessionId, model });
    }
    if (effort) await this.setOption(connection, "thinking", effort);
  }

  stop(): Promise<void> {
    if (this.stopping) return this.stopping;
    const stopping = this.stopSession();
    this.stopping = stopping;
    void stopping.catch(() => {
      if (this.stopping === stopping) this.stopping = undefined;
    });
    return stopping;
  }

  private async stopSession(): Promise<void> {
    const running = this.state === "running";
    this.state = "stopping";
    this.failStart?.(new Error("the session was stopped while starting"));
    this.requests.cancelAll();
    this.interruption.abort();
    if (running && this.busy) this.endTurnLocally("interrupted", null);
    this.loseOpening(this.opening?.asked === true);
    this.tools?.close();
    const connection = this.connection;
    if (connection && !(await settlesWithin((async () => { await connection.close(); await connection.exited; })(), this.deps.stopTimeoutMs ?? 15_000))) {
      throw new RpcError(ErrorCode.UNAVAILABLE, "Mistral Vibe's process exit is unconfirmed; keep the workspace fenced and retry stopping the session");
    }
    await Promise.all(this.worktreeObservations);
    this.state = "ended";
  }

  /** Sends what waits as one prompt, once no turn runs. */
  private flushQueue(): void {
    if (this.state !== "running" || this.busy || this.prompting || this.queue.length === 0) return;
    void this.prompt(this.queue.splice(0, this.queue.length));
  }

  /**
   * One turn of the chat. When Chauffeur's guards refused a call, the turn's step is cancelled and
   * Vibe prompted again at once with why (ACP carries no reason with a refusal, so the model would
   * retry blindly): the chat sees one turn.
   */
  private async prompt(messages: Message[]): Promise<void> {
    const connection = this.connection;
    if (!connection) return;
    this.prompting = true;
    this.userInterrupted = false;
    const opening = { messages, asked: false };
    this.opening = opening;
    this.beginTurn();
    const startedAt = Date.now();
    let outcome: { response?: PromptResponse; error?: string; unavailable?: ModelUnavailable };
    try {
      await this.applySettings();
      let prompt = await this.promptBlocks(messages);
      opening.asked = true;
      this.delivered(messages);
      for (;;) {
        this.cancelled = false;
        outcome = { response: await connection.request<PromptResponse>("session/prompt", { sessionId: this.sessionId, prompt }) };
        const cancelledForRefusal = this.cancelledForRefusal;
        this.cancelledForRefusal = false;
        if (!cancelledForRefusal || this.userInterrupted || this.state !== "running" || this.refusals.length === 0) break;
        for (const event of this.mapper.closeOpen("Chauffeur refused this call.")) this.emit(event);
        prompt = this.refusalBlocks();
      }
    } catch (error) {
      const signedOut = isSignedOut(error);
      if (signedOut) this.loseAccount(errorMessage(error));
      const limited = error instanceof RpcError && error.code === VIBE_RATE_LIMITED;
      // Never given them (a setting it refused), it did not read them, nor when it turned them down
      // (an image it does not take, say); gone without a word, it may have.
      const refused = error instanceof RpcError && error.code === ErrorCode.INVALID_PARAMS;
      if (!opening.asked || refused || isUnanswered(error)) this.loseOpening(opening.asked && !refused);
      outcome = { error: errorMessage(error), ...(signedOut ? { unavailable: "signed_out" } : limited ? { unavailable: "usage_limit" } : {}) };
    } finally {
      this.opening = undefined;
      await Promise.all(this.worktreeObservations);
      this.shellInputs.clear();
      this.prompting = false;
    }
    if (this.state !== "running") return;
    this.requests.cancelAll();
    this.busy = false;
    for (const event of this.mapper.endTurn(outcome, Date.now() - startedAt)) this.emit(event);
    this.flushQueue();
  }

  /** Why Chauffeur refused the calls of the turn, for the agent. */
  private refusalBlocks(): ContentBlock[] {
    const text = `Chauffeur refused these tool calls, and stopped your last step so that you read why:\n${this.refusals.map((r) => `- ${r}`).join("\n")}\nDo not retry them: carry on otherwise.`;
    this.refusals = [];
    return [{ type: "text", text }];
  }

  /** The prompt's blocks: Chauffeur's instructions first in a new session, then each message. */
  private async promptBlocks(messages: Message[]): Promise<ContentBlock[]> {
    const blocks: ContentBlock[] = [];
    const instructions = this.instructions ? [this.instructions] : [];
    this.instructions = undefined;
    if (this.allowsRoutineGitHubReads() && !this.sentGitHubReadGuidance) {
      instructions.push(
        "When inspecting GitHub pull requests, prefer direct gh pr view, gh pr diff and gh pr checks commands. " +
        "Use --repo OWNER/REPO and --json fields or --name-only as appropriate. For more complex output filtering, " +
        "read the result first instead of piping it through awk, chaining commands or running a script.",
      );
      this.sentGitHubReadGuidance = true;
    }
    if (instructions.length > 0) {
      blocks.push({ type: "text", text: `<chauffeur-instructions>\n${instructions.join("\n\n")}\n</chauffeur-instructions>` });
    }
    if (this.refusals.length > 0) blocks.push(...this.refusalBlocks());
    const cwd = this.params.design_dir ?? this.params.cwd;
    for (const message of messages) {
      const body = this.mode === "plan" && !this.params.read_only && !this.params.design_dir ? `${PLAN_NOTE}\n\n${message.text}` : message.text;
      const text = `${body}${attachmentNote(message.attachments, cwd)}`.trimStart();
      if (text) blocks.push({ type: "text", text });
      for (const attachment of message.attachments) {
        if (!isImage(attachment)) continue;
        try {
          const data = await readFile(attachment.path);
          blocks.push({ type: "image", data: data.toString("base64"), mimeType: imageType(attachment.path), uri: `file://${attachment.path}` });
        } catch (error) {
          this.host.log.warn(`could not read ${basename(attachment.path)}: ${errorMessage(error)}`);
        }
      }
    }
    return blocks;
  }

  private delivered(messages: Message[]): void {
    for (const message of messages) {
      if (message.id) this.emit({ type: "user_message_delivered", message_id: message.id });
    }
  }

  /** Vibe will not have read these, or may have (`inDoubt`): its session ends, or its turn did not start. */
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

  private onNotification(method: string, params: unknown): void {
    this.deps.trace?.(this.host.chatId, { method, params });
    if (this.state === "ended" || method !== "session/update" || this.loading) return;
    const notification = params as SessionNotification;
    if (notification.sessionId !== this.sessionId) return;
    if (this.opening?.asked) this.opening = undefined;
    const update = notification.update;
    if (this.nativeMode === VIBE_SMART_APPROVE &&
        (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update")) this.observeShell(update);
    for (const event of this.mapper.map(notification.update)) this.emit(event);
  }

  private observeShell(update: ToolCallFields): void {
    const id = update.toolCallId;
    const tool = this.mapper.tool(id);
    if (tool?.ended || (update.kind ?? tool?.kind) !== "execute") return;
    if (update.rawInput !== undefined && update.rawInput !== null) this.shellInputs.set(id, update.rawInput);
    if (update.status !== "completed" && update.status !== "failed") return;
    const input = this.shellInputs.get(id);
    this.shellInputs.delete(id);
    if (update.status !== "completed") return;
    const observation = observedWorktree(update.rawOutput, input, this.params.cwd);
    if (observation?.type === "unresolved") {
      this.emit(notice("warning", "Vibe ran a Git worktree command whose new checkout could not be identified. Check the worktree before archiving."));
    } else if (observation) {
      const pending = this.host.observeWorktree(observation.path).catch((error: unknown) => {
        this.emit(notice("warning", `Chauffeur could not track the Vibe worktree at ${observation.path}: ${errorMessage(error)}`));
      }).finally(() => this.worktreeObservations.delete(pending));
      this.worktreeObservations.add(pending);
    }
  }

  private async onRequest(method: string, params: unknown, id: RpcId): Promise<unknown> {
    this.deps.trace?.(this.host.chatId, { method, id, params });
    if (method === "session/request_permission") return { outcome: await this.permission(params as RequestPermissionRequest) };
    this.host.log.warn(`unhandled Vibe request ${method}`);
    throw new RpcError(ErrorCode.METHOD_NOT_FOUND, `Chauffeur does not handle ${method}`);
  }

  /** Allows, refuses or asks, as acp/permissions.ts decides; the user's answer becomes Vibe's option. */
  private async permission(request: RequestPermissionRequest): Promise<RequestPermissionOutcome> {
    const known = this.mapper.tool(request.toolCall.toolCallId);
    const tool = known && request.toolCall.rawInput == null ? known
      : describe({ kind: known?.kind, title: known?.title, ...request.toolCall });
    const connection = this.connectionOf(tool.name);
    if (connection?.reads_only) return select(request.options, "allow_once");
    const decision = decide(tool, {
      mode: this.mode,
      readOnly: this.params.read_only,
      unattended: this.params.unattended?.protected_branches,
      automation: this.params.automation,
      designDir: this.params.design_dir ?? undefined,
      cwd: this.params.design_dir ?? this.params.cwd,
      roots: [this.params.cwd, ...this.params.additional_directories],
      clones: this.clones,
      board: this.params.board_file,
    });
    if (decision.type === "allow" && (this.nativeMode !== VIBE_SMART_APPROVE || tool.name.startsWith("mcp__chauffeur__"))) {
      return select(request.options, "allow_once");
    }
    if (decision.type === "deny") {
      this.refusals.push(`${tool.title ?? tool.name}: ${decision.reason}`);
      this.emit(notice("warning", decision.reason));
      if (!this.cancelledForRefusal && this.prompting && this.connection) {
        this.cancelledForRefusal = true;
        this.connection.notify("session/cancel", { sessionId: this.sessionId });
      }
      return select(request.options, "reject_once");
    }
    if (this.allowsRoutineGitHubReads() && tool.literalBashInput && tool.command &&
        isGitHubPullRequestRead(tool.command, this.params.cwd, [this.params.cwd, ...this.params.additional_directories])) {
      const once = request.options.find((option) => option.kind === "allow_once");
      if (once) return { outcome: "selected", optionId: once.optionId };
    }
    // The daemon keeps one of a tool Chauffeur connected for each of Vibe's chats.
    const always: AlwaysRule = { ...alwaysRule(tool), ...(connection ? { kept_in: "everywhere" } : {}) };
    const { rule } = always;
    if (this.always.has(rule)) return select(request.options, "allow_once");
    const outcome: Outcome = await this.requests.ask(
      "permission",
      (requestId) => ({ type: "permission_request", request_id: requestId, tool_name: tool.name, input: tool.input, title: tool.title, always: [always] }),
      { subject: { toolName: tool.name, input: tool.input, rules: [rule] }, resolution: (o) => (o.type === "allow" && o.always ? { rules: [rule] } : {}) },
    );
    switch (outcome.type) {
      case "allow":
        if (outcome.always) {
          this.always.add(rule);
          this.requests.allowCovered((call) => {
            const rules = call.rules ?? [];
            return rules.length > 0 && rules.every((r) => this.always.has(r)) ? rules : undefined;
          }, true);
        }
        return select(request.options, "allow_once");
      case "cancelled":
        return { outcome: "cancelled" };
      default:
        if (outcome.type === "deny" && outcome.message) this.refusals.push(`${tool.title ?? tool.name}: the user declined: ${outcome.message}`);
        return select(request.options, "reject_once");
    }
  }

  /** The connection a tool is of, if any: nothing is asked of one that only lets this session read, whatever the mode. */
  private connectionOf(tool: string): SessionConnection | undefined {
    return this.params.connections?.find(({ name }) => tool.startsWith(`mcp__${identifier(name)}__`));
  }

  private allowsRoutineGitHubReads(): boolean {
    return !this.params.design_dir && (this.mode === "auto" || this.params.read_only);
  }

  /** Vibe refused its credentials: the daemon marks Vibe signed out (once a session). */
  private loseAccount(message: string): void {
    if (this.accountLost) return;
    this.accountLost = true;
    this.host.emit({ type: "account_lost", message });
  }

  private onExit(reason: string): void {
    this.failStart?.(new Error(`vibe-acp ${reason}`));
    if (this.state !== "running") return;
    // Vibe died on its own: report it and let the daemon resume the session.
    this.state = "ended";
    this.tools?.close();
    this.host.log.error(`vibe-acp ${reason}`);
    this.requests.cancelAll();
    this.host.emit(notice("error", `Mistral Vibe session ended: vibe-acp ${reason}`));
    if (this.busy) this.endTurnLocally("error", `vibe-acp ${reason}`, true);
    this.loseOpening(this.opening?.asked === true);
    this.host.ended();
  }

  private beginTurn(): void {
    if (this.busy) return;
    this.busy = true;
    this.emit({ type: "turn_started" });
  }

  private endTurnLocally(outcome: "error" | "interrupted", error: string | null, force = false): void {
    this.busy = false;
    this.prompting = false;
    const event: ChatEvent = { type: "turn_ended", outcome, duration_ms: null, cost_usd: null, context_tokens: null, error };
    if (force) this.host.emit(event);
    else this.emit(event);
  }

  private emit(event: ChatEvent): void {
    if (this.state === "ended" || this.state === "new") return;
    // One that stops runs no other turn: nothing waits for it.
    this.host.emit(event.type === "turn_ended" && this.state === "running" ? endLeaving(event, this.queue) : event);
  }
}

/** The option of `kind` Vibe offers, the first one when it offers none such. */
function select(options: PermissionOption[], kind: "allow_once" | "reject_once"): RequestPermissionOutcome {
  const option = options.find((o) => o.kind === kind) ?? options.find((o) => o.kind.startsWith(kind.split("_")[0] ?? "")) ?? options[0];
  return option ? { outcome: "selected", optionId: option.optionId } : { outcome: "cancelled" };
}

/** What Always allow on a call stands for: its exact command, or the tool itself. */
export function alwaysRule(tool: AcpToolCall): AlwaysRule {
  return tool.command !== null ? { rule: `Bash(${tool.command})`, reach: "command", of: tool.command } : toolRule(tool.name);
}

/** The session's option `id` takes `value`; true when Vibe did not list the option at all. */
function offers(session: NewSessionResponse, id: string, value: string): boolean {
  const option = session.configOptions?.find((o) => o.id === id);
  return !option || option.options.some((o) => o.value === value);
}

function currentValue(session: NewSessionResponse, id: string): string | null {
  return session.configOptions?.find((option) => option.id === id)?.currentValue ?? null;
}

/** Vibe's error when it has no key, or the key was refused. */
export function isSignedOut(error: unknown): boolean {
  const message = errorMessage(error);
  return /missing api key|unauthori[sz]ed|401|invalid api key/i.test(message);
}

function imageType(path: string): string {
  const extension = path.slice(path.lastIndexOf(".") + 1).toLowerCase();
  return extension === "jpg" || extension === "jpeg" ? "image/jpeg" : extension === "gif" ? "image/gif" : extension === "webp" ? "image/webp" : "image/png";
}
