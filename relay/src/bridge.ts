import { createHash } from "node:crypto";
import { deflateRawSync } from "node:zlib";
import { lightEvent } from "./light";
import { reusable, JsonChannel, HISTORY_PAGE_EVENTS, HISTORY_PAGE_BYTES, HISTORY_PAGE_TOO_LARGE, Tunnels, type TunnelEnd, type TunnelHandle } from "@chauffeur/remote";
import type { AgentKind, EventEnvelope, HistoryResult, CanvasResult, ReposListResult } from "@chauffeur/protocol";
import { MOBILE_HOST_METHODS, PHONE_METHODS } from "@chauffeur/protocol";
import { connectPhone, daemonSocket, openPreview, type DaemonConnection } from "./daemon";

// Declared with each method (`#[access(.., phone)]` in chauffeur-protocol).
const METHODS = new Set<string>(PHONE_METHODS);
// The phone's own push notifications and this Mac's name, which this host answers (`hostCall`).
const HOST_METHODS = new Set<string>(MOBILE_HOST_METHODS);

const AGENTS: unknown[] = ["claude", "codex", "vibe"] satisfies AgentKind[];

// Deliberately scoped: no terminals, filesystem, settings, archive, shutdown or
// arbitrary RPC forwarding. A workspace is created only as `phoneWorkspace` allows, and a pull request
// merged only once ready (docs/adr/mobile-inbox-and-merging.md). The daemon still validates every method's params.
// Beside them, tunnels (`tunnel_*` messages) carry connections to a moved workspace's declared
// previews only: the daemon's `/preview` route refuses any other port.
export function allowedRequest(method: string, params: unknown): boolean {
  if (!METHODS.has(method) || !params || typeof params !== "object" || Array.isArray(params)) return false;
  const p = params as Record<string, unknown>;
  // A phone may choose the model/provider, never change permission modes or other settings.
  if (method === "chat.configure") return typeof p.chat === "string" && typeof p.model === "string" && p.model.length > 0 &&
    Object.keys(p).every(key => ["chat", "model", "agent", "confirm_agent", "effort", "fast", "ultracode"].includes(key)) &&
    [p.agent, p.confirm_agent].every(agent => agent === undefined || AGENTS.includes(agent)) &&
    (p.effort === undefined || typeof p.effort === "string") && [p.fast, p.ultracode].every(value => value === undefined || typeof value === "boolean");
  if (method === "design.canvas") return Object.keys(p).length === 1 && typeof p.chat === "string";
  if (method === "design.resource") return Object.keys(p).every(key => ["chat", "file", "offset", "version"].includes(key)) && typeof p.chat === "string" &&
    typeof p.file === "string" && p.file.length > 0 && p.file.length <= 2048 &&
    Number.isInteger(p.offset) && Number(p.offset) >= 0 && Number(p.offset) <= 16 * 1024 * 1024 &&
    (p.version === null || typeof p.version === "string");
  if (method === "models.list") return Object.keys(p).every(key => ["refresh", "workspace"].includes(key)) &&
    typeof p.refresh === "boolean" && (p.workspace === undefined || typeof p.workspace === "string");
  if (method === "events.history") return typeof p.chat === "string" && Number.isInteger(p.limit) && Number(p.limit) >= 1 && Number(p.limit) <= HISTORY_PAGE_EVENTS;
  // One conversation, or one workspace to follow: never the registry nor the Office, whose events
  // carry what the phone's answers leave out.
  if (method === "events.subscribe") return only(p, "all", "registry", "chats", "workspaces", "ephemeral", "after_seq", "light") && (p.light === undefined || typeof p.light === "boolean") && !p.registry &&
    p.all === false && Array.isArray(p.chats) && Array.isArray(p.workspaces) && (
    (p.chats.length <= 1 && p.workspaces.length === 0) || (transferSubscription(p) && p.after_seq === undefined));
  if (method === "cloud.transfer.start" || method === "cloud.transfer.cancel") return transferBetweenHereAndMachine(p);
  if (method === "attachment.upload") return only(p, "upload", "size", "offset", "data") &&
    uploadId(p.upload) && byteCount(p.size) && byteCount(p.offset) && p.offset <= p.size &&
    typeof p.data === "string" && p.data.length <= 512 * 1024 && p.data.length % 4 === 0 &&
    /^[A-Za-z0-9+/]*={0,2}$/.test(p.data) && (p.data.length > 0 || p.size === 0);
  if (method === "attachment.read") return only(p, "workspace", "file", "offset") &&
    text(p.workspace, 200) && typeof p.file === "string" && p.file.length <= 255 &&
    /^[A-Za-z0-9_-][A-Za-z0-9_.-]*$/.test(p.file) && byteCount(p.offset);
  // The daemon reads only an image that this answer shows.
  if (method === "chat.image") return only(p, "chat", "message", "path", "offset", "version") && text(p.chat, 200) && text(p.message, 200) &&
    text(p.path, 4096) && byteCount(p.offset) && (p.version === null || text(p.version, 200));
  if (method === "workspace.create") return phoneWorkspace(p);
  // The list as the Mac last read it: refreshing it from GitHub stays the Mac's.
  if (method === "repos.cached") return Object.keys(p).every(key => key === "refresh") && (p.refresh === undefined || p.refresh === false);
  if (method === "linear.search") return Object.keys(p).every(key => ["query", "mine", "limit"].includes(key)) &&
    (p.query === undefined || (typeof p.query === "string" && p.query.length <= 200)) && (p.mine === undefined || typeof p.mine === "boolean") &&
    (p.limit === undefined || (Number.isInteger(p.limit) && Number(p.limit) >= 1 && Number(p.limit) <= 50));
  // The phone logs in to a declared session through its `login_remote` only: the Mac's `login`
  // may open a browser on a Mac nobody is in front of.
  if (method === "session.login") return Object.keys(p).every(key => ["workspace", "name", "remote"].includes(key)) &&
    text(p.workspace, 200) && text(p.name, 200) && p.remote === true;
  if (method === "cloud.transfer.interrupt") return Object.keys(p).length === 1 && typeof p.workspace === "string";
  if (method === "previews.list" || method === "workspace.seen") return Object.keys(p).length === 1 && typeof p.workspace === "string";
  // The weekly review: read it, decide, undo, prepare a code fix. The daemon knows this host's
  // calls for the phone's and refuses there to apply a permission (docs/mobile.md).
  if (method === "reviews.info") return Object.keys(p).length === 0;
  if (method === "reviews.decide") return Object.keys(p).every(key => ["subject_ids", "fix", "action", "note", "idempotency_key"].includes(key)) &&
    names(p.subject_ids, 100) && (p.subject_ids as unknown[]).length > 0 && ["apply", "decline", "later", "done"].includes(p.action as string) &&
    (p.note === undefined || p.note === null || (typeof p.note === "string" && p.note.length <= 2000)) && text(p.idempotency_key, 100);
  if (method === "reviews.undo") return Object.keys(p).length === 1 && text(p.decision_id, 200);
  if (method === "reviews.prepare_fix") return Object.keys(p).length === 1 && text(p.subject_id, 200);
  // What a conversation says and asks, read at once: a wait would hold one of the session's calls.
  if (method === "workspace.wait") return only(p, "workspace", "timeout_secs") && text(p.workspace, 200) && p.timeout_secs === 0;
  if (method === "routine.list") return Object.keys(p).length === 0;
  if (method === "routine.decide") return only(p, "routine", "proposal", "accept", "note") && text(p.routine, 200) && text(p.proposal, 200) &&
    typeof p.accept === "boolean" && (p.note === undefined || (typeof p.note === "string" && p.note.length <= 2000));
  if (method === "inbox.later") return Object.keys(p).length === 0;
  if (method === "inbox.set_later") return only(p, "key", "at", "until", "to_tell") && text(p.key, 400) && [p.at, p.until].every(value => value === undefined || text(value, 40)) &&
    (p.to_tell === undefined || (names(p.to_tell, 2) && (p.to_tell as unknown[]).every(screen => screen === "desktop" || screen === "phone")));
  // A setup that failed: run it again, by the one that did, or say that the user has seen it.
  if (method === "process.setup") return only(p, "workspace", "process") && text(p.workspace, 200) && text(p.process, 200);
  if (method === "setup.seen") return only(p, "repo", "command", "exit_code") && text(p.repo, 200) && typeof p.command === "string" &&
    (p.exit_code === null || Number.isInteger(p.exit_code));
  if (method === "pr.status" || method === "board.get") return only(p, "workspace") && text(p.workspace, 200);
  if (method === "pr.describe") return only(p, "workspace", "pr") && text(p.workspace, 200) && pullRequest(p.pr);
  // One pull request, as the phone showed it: the daemon merges it only when it is ready and still that one.
  if (method === "pr.merge_ready") return only(p, "workspace", "pr", "method", "number", "base", "head") && text(p.workspace, 200) &&
    pullRequest(p.pr) && ["squash", "merge", "rebase"].includes(p.method as string) && Number.isSafeInteger(p.number) && Number(p.number) > 0 &&
    text(p.base, 300) && typeof p.head === "string" && /^[0-9a-f]{40,64}$/.test(p.head);
  if (method === "chat.send") return text(p.text, 16_000) && p.images === undefined;
  if (method === "chat.send_confirmed") return only(p, "chat", "text", "client_id", "mode", "images") &&
    text(p.chat, 200) && text(p.client_id, 200) && typeof p.text === "string" && phoneMessage(p.text, p.images);
  return true;
}

const text = (value: unknown, max: number) => typeof value === "string" && value.trim().length > 0 && value.length <= max;
const names = (value: unknown, max: number) => Array.isArray(value) && value.length <= max && value.every(item => text(item, 200));
const only = (params: object, ...keys: string[]) => Object.keys(params).every(key => keys.includes(key));
function pullRequest(value: unknown) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const { repo, branch } = value as Record<string, unknown>;
  return only(value, "repo", "branch") && text(repo, 200) && text(branch, 300);
}

function uploadId(value: unknown) {
  return typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
}

function byteCount(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 20 * 1024 * 1024;
}

function phoneMessage(prompt: unknown, images: unknown) {
  if (images === undefined) return text(prompt, 16_000);
  if (prompt !== undefined && (typeof prompt !== "string" || prompt.length > 16_000)) return false;
  return Array.isArray(images) && images.length > 0 && images.length <= 20 && images.every(image => {
    if (!image || typeof image !== "object" || Array.isArray(image)) return false;
    return only(image, "upload", "name", "media_type") && uploadId(image.upload) &&
      (image.name === undefined || text(image.name, 255)) &&
      (image.media_type === undefined || text(image.media_type, 255));
  });
}

// A workspace from the phone (docs/adr/mobile-workspace-creation.md): repos the Mac has cloned,
// tickets, a first prompt and its model, created in the background. Never a share, a parent,
// an exploration, a design or a permission mode.
function phoneWorkspace(p: Record<string, unknown>) {
  return Object.keys(p).every(key => ["repos", "tickets", "name", "branch", "prompt", "images", "agent", "model", "effort", "fast", "ultracode", "background"].includes(key)) &&
    p.background === true && names(p.repos, 20) && (p.repos as unknown[]).length > 0 && (p.tickets === undefined || names(p.tickets, 10)) &&
    phoneMessage(p.prompt, p.images) && [p.name, p.branch, p.model, p.effort].every(value => value === undefined || text(value, 200)) &&
    (p.agent === undefined || AGENTS.includes(p.agent)) && [p.fast, p.ultracode].every(value => value === undefined || typeof value === "boolean");
}

/** Only the repos cloned on this Mac, without where they are on its disk. */
export function phoneRepos(list: ReposListResult): ReposListResult {
  return { ...list, repos: list.repos.filter(repo => repo.clone_path).map(repo => ({ ...repo, clone_path: null })) };
}

// A phone creates a workspace from the repos already cloned on this Mac: the daemon would clone a
// missing one, which stays the Mac's decision.
async function clonedRepos(connection: DaemonConnection, params: unknown) {
  const { repos } = await connection.call("repos.cached", { refresh: false }) as ReposListResult;
  const cloned = new Set(repos.filter(repo => repo.clone_path).flatMap(repo => [repo.key, repo.name]));
  const missing = (params as { repos: string[] }).repos.filter(repo => !cloned.has(repo));
  if (missing.length) throw new Error(`Not cloned on this Mac: ${missing.join(", ")}`);
}

/** Under the session's 1 MiB message limit, with room for the reply's envelope. */
export const REPLY_BYTES = 900 * 1024;
export const REPLY_TOO_LARGE = "This is too large to show on the phone: open it on your Mac.";
/** The daemon already leaves out of a phone's answers what the phone does not show. */
export const REVIEW_TOO_LARGE = "The weekly review is too large to show on the phone: open the Inbox on your Mac. A decision sent was recorded there.";

/** A phone needs screen availability, never the Mac server's filesystem capability URLs. */
export function phoneCanvas(canvas: CanvasResult): CanvasResult {
  const screen = (item: CanvasResult["unsorted"][number]) => ({ ...item, url: item.url ? "canvas:available" : undefined });
  return { ...canvas, pages: canvas.pages.map(page => ({ ...page, sections: page.sections.map(section => ({ ...section, screens: section.screens.map(screen) })) })), unsorted: canvas.unsorted.map(screen) };
}

// One workspace, to follow its transfer or its creation: only those events reach the phone. No
// registry or Office scope, whose events could pass before the subscription's id is known.
function transferSubscription(p: Record<string, unknown>) {
  return Array.isArray(p.chats) && p.chats.length === 0 && Array.isArray(p.workspaces) && p.workspaces.length === 1 && typeof p.workspaces[0] === "string" && !p.registry && !p.office;
}

// The daemon takes daemon sockets and another controller from its Unix endpoint, which this host
// uses: they are the CLI's. The phone, as the desktop app, names this Mac and a declared machine.
function transferBetweenHereAndMachine(p: Record<string, unknown>) {
  if (Object.keys(p).some((key) => !["workspace", "source", "destination", "keep_local_copy", "interrupt"].includes(key))) return false;
  if (typeof p.workspace !== "string") return false;
  if ([p.keep_local_copy, p.interrupt].some((flag) => flag !== undefined && typeof flag !== "boolean")) return false;
  const ends = [endpoint(p.source), endpoint(p.destination)];
  return ends.includes("here") && ends.includes("machine");
}
function endpoint(value: unknown): "here" | "machine" | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const end = value as Record<string, unknown>;
  const keys = Object.keys(end).length;
  if (end.kind === "here" && keys === 1) return "here";
  if (end.kind === "machine" && typeof end.name === "string" && keys === 2) return "machine";
  return null;
}

const CREATION_EVENTS = new Set(["transfer", "state_changed", "progress", "warning", "worktree_added"]);

// A workspace's other events carry terminal, run and archive output: of scripts, only its setup
// scripts' reach the phone, which follows its creation. A transfer subscription's chat events are
// dropped once its id is known; any before that are chats the phone may read anyway.
function forwarded(event: unknown, transferSubscriptions: Set<string>, setups: Set<string>) {
  const params = (event as { params?: { subscription?: string; envelope?: { event?: { scope?: string; event?: { type?: string; kind?: string; process_id?: string } } } } } | null)?.params;
  const scoped = params?.envelope?.event;
  if (scoped?.scope === "workspace") {
    const inner = scoped.event;
    if (inner?.type === "process_started" && inner.kind === "setup" && inner.process_id) setups.add(inner.process_id);
    if (inner?.type === "process_started" || inner?.type === "process_output" || inner?.type === "process_exited") return setups.has(inner.process_id ?? "");
    return CREATION_EVENTS.has(inner?.type ?? "");
  }
  return !transferSubscriptions.has(params?.subscription ?? "");
}

export function createBridge(channel: JsonChannel, connect: () => Promise<DaemonConnection> = connectPhone, onClose: (reason: string) => void = () => {}, options: {
  /** `link`: what the phone says of how it came to connect. */
  onGreeting?: (link: unknown) => Promise<void>;
  authorization?: Record<string, unknown>;
  beforeCall?: () => Promise<void>;
  hostCall?: (method: string, params: unknown) => Promise<unknown>;
  openPreview?: (workspace: string, offset: number, handle: TunnelHandle) => Promise<TunnelEnd>;
} = {}) {
  let daemon: DaemonConnection | undefined;
  let closed = false;
  let approving = false;
  const pending = new Set<number>();
  const subscriptions = new Set<string>();
  const lightSubscriptions = new Set<string>();
  const pendingLight = new Map<number, string>();
  const transferSubscriptions = new Set<string>();
  const setups = new Set<string>();
  let greeted = false;
  const tunnels = new Tunnels((message) => channel.send(message), async (workspace, offset, handle) => {
    await options.beforeCall?.();
    if (closed || !daemon) throw new Error("Session ended");
    return (options.openPreview ?? ((w, o, h) => openPreview(daemonSocket(), w, o, h)))(workspace, offset, handle);
  });
  const close = (reason = "disconnected") => { if (!closed) { closed = true; tunnels.closeAll(); onClose(reason); daemon?.close(); channel.close(); } };
  channel.onclose = () => close(channel.failure ?? "transport_closed");
  channel.onmessage = (value) => {
    if (closed) return;
    const message = value as { type?: string; id?: number; method?: string; tag?: string; params?: unknown; link?: unknown; inflates?: unknown } | null;
    if (message?.type === "check") {
      if (!greeted) {
        greeted = true;
        if (message.inflates === true) channel.deflate = (body) => deflateRawSync(body);
        if (options.onGreeting) void options.onGreeting(message.link).catch(() => close("authorization_failed"));
        else channel.send({ type: "approval_required" });
      }
      return;
    }
    if (typeof message?.type === "string" && message.type.startsWith("tunnel_")) {
      if (message.type === "tunnel_open" && !daemon) {
        try { channel.send({ type: "tunnel_close", tunnel: (message as { tunnel?: unknown }).tunnel, error: "Approve access on your Mac first" }); } catch { close(); }
        return;
      }
      tunnels.receive(message);
      return;
    }
    if (!message || message.type !== "rpc" || !Number.isSafeInteger(message.id) || message.id! < 1) { close("invalid_request"); return; }
    const id = message.id!;
    const reply = (result: unknown, error?: string) => {
      if (closed) return;
      try {
        if (error) { channel.send({ type: "result", id, error }); return; }
        if (message.method && reusable(message.method, message.params)) {
          const content = JSON.stringify(result);
          if (content && Buffer.byteLength(content) > 2048) {
            const tag = createHash("sha256").update(content).digest("base64url");
            channel.send(tag === message.tag ? { type: "result", id, tag, unchanged: true } : { type: "result", id, tag, result });
            return;
          }
        }
        channel.send({ type: "result", id, result });
      } catch { close(); }
    };
    if (!daemon) { reply(null, "Approve access on your Mac first"); return; }
    if (!message.method || !(allowedRequest(message.method, message.params) || (options.hostCall && HOST_METHODS.has(message.method)))) { reply(null, "Method not available from mobile"); return; }
    if (pending.has(id) || pending.size >= 8 || (message.method === "events.subscribe" && subscriptions.size + pending.size >= 8)) { close(); return; }
    const params = message.params as { light?: boolean; chats?: string[] };
    const light = params?.light === true;
    if (light && message.method === "events.subscribe" && params.chats?.length) pendingLight.set(id, params.chats[0]);
    pending.add(id);
    const connection = daemon;
    void (async () => {
      await options.beforeCall?.();
      if (closed) throw new Error("Session ended");
      if (options.hostCall && HOST_METHODS.has(message.method!)) return options.hostCall(message.method!, message.params);
      if (message.method === "workspace.create") await clonedRepos(connection, message.params);
      return connection.call(message.method!, message.params);
    })().then((result) => {
      if (message.method === "events.subscribe") {
        const { subscription } = result as { subscription: string };
        subscriptions.add(subscription);
        if (pendingLight.has(id)) lightSubscriptions.add(subscription);
        if (transferSubscription(message.params as Record<string, unknown>)) transferSubscriptions.add(subscription);
      }
      if (message.method === "events.unsubscribe") {
        const { subscription } = message.params as { subscription: string };
        subscriptions.delete(subscription); lightSubscriptions.delete(subscription); transferSubscriptions.delete(subscription);
      }
      if (light && message.method === "events.history") {
        const page = result as HistoryResult;
        if (page.tail) result = { ...page, light: true, events: page.events.map(lightEvent) };
      }
      const shown = message.method === "design.canvas" ? phoneCanvas(result as CanvasResult)
        : message.method === "repos.cached" ? phoneRepos(result as ReposListResult) : result;
      const bytes = Buffer.byteLength(JSON.stringify({ type: "result", id, result: shown }), "utf8");
      if (message.method === "events.history" && bytes > HISTORY_PAGE_BYTES) reply(null, HISTORY_PAGE_TOO_LARGE);
      // Closing the session would lose the answer the same way, and every read after it.
      else if (bytes > REPLY_BYTES) reply(null, message.method!.startsWith("reviews.") ? REVIEW_TOO_LARGE : REPLY_TOO_LARGE);
      else reply(shown);
    }, (error: Error) => reply(null, error.message)).finally(() => { pending.delete(id); pendingLight.delete(id); });
  };
  return {
    close,
    async approve(authorization: Record<string, unknown> = options.authorization ?? {}) {
      if (closed || daemon || approving) throw new Error("No session to approve");
      approving = true;
      try {
        const connection = await connect();
        if (closed) { connection.close(); throw new Error("Session ended before approval"); }
        daemon = connection;
        daemon.onClose = () => close("daemon_closed");
        daemon.onEvent = (event) => {
          if (!forwarded(event, transferSubscriptions, setups)) return;
          // Replay may arrive before the daemon returns the subscription id.
          const notification = event as { params: { subscription: string; envelope: EventEnvelope } };
          const { subscription, envelope } = notification?.params ?? {};
          if (envelope?.event?.scope === "chat" && (lightSubscriptions.has(subscription) ||
              (!subscriptions.has(subscription) && [...pendingLight.values()].includes(envelope.event.chat_id)))) {
            event = { ...notification, params: { ...notification.params, envelope: lightEvent(envelope) } };
          }
          try { channel.send({ type: "event", event }); } catch { close(); }
        };
        channel.send({ type: "authorized", ...authorization });
      } catch (error) { close(); throw error; }
      finally { approving = false; }
    },
  };
}
