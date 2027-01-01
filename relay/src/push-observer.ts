import type { EventEnvelope, InboxPhone, PushPreferences, RemoteDevice, RoutineNotification } from "@chauffeur/protocol";
// What comes back to the Inbox is found by the same rules as on the Mac.
import { onlySessionRequests } from "../../app/src/lib/attention";
import { type Ask, type CameBack, heldBy, isToTell, waiting } from "../../app/src/lib/comeBack";
import { conversationOf, type InboxItem } from "../../app/src/lib/inbox";
import { waitingFor, waitingNow } from "./phone-inbox";
import type { DaemonConnection } from "./daemon";

export type PushKind = "approval" | "completed" | "error" | "idle" | "session" | "review";
/** What became of a run: blocked, it needs the user; a login it goes without is a kind of its own, off unless the phone turns it on. */
const RUN_KINDS: Record<RoutineNotification, PushKind | null> = { silent: null, finished: "completed", partial: "completed", undeclared: "completed", failed: "error", blocked: "approval", login: "session" };
export function pushKind(envelope: EventEnvelope): PushKind | null {
  if (envelope.seq == null) return null;
  // Moved workspaces left an hour without activity, one reminder for all of them.
  if (envelope.event.scope === "registry") {
    const event = envelope.event.event;
    if (event.type === "routine_upserted" && event.routine_notification) return RUN_KINDS[event.routine_notification];
    if (event.type === "chat_upserted" && event.chat.routine_notification) return RUN_KINDS[event.chat.routine_notification];
    if (envelope.event.event.type === "idle_reminder") return "idle";
    // The Sunday review counted and started its fixes, with subjects to decide: once a week.
    if (envelope.event.event.type === "weekly_review_ready") return "review";
    return null;
  }
  if (envelope.event.scope !== "chat") return null;
  const event = envelope.event.event;
  if (event.type === "permission_request" || event.type === "question" || event.type === "mcp_elicitation") return "approval";
  // A declared session to log in to: its own kind, off unless the phone turns it on.
  if (event.type === "session_request") return "session";
  if (event.type === "turn_ended" && event.routine_notification === undefined) return event.outcome === "success" ? "completed" : event.outcome === "error" ? "error" : null;
  return null;
}
type Target = {workspaces: string[], subject: string, chat?: string, request?: string, asks?: boolean};
function pushTarget(event: EventEnvelope["event"]): Target {
  if (event.scope === "chat") return {workspaces: [event.workspace_id], subject: event.chat_id, chat: event.chat_id};
  if (event.scope === "registry") {
    switch (event.event.type) {
      case "routine_upserted": return {workspaces: [event.event.routine.workspace_id], subject: event.event.routine.id};
      case "chat_upserted": return {workspaces: [event.event.chat.workspace_id], subject: event.event.chat.id, chat: event.event.chat.id};
      case "weekly_review_ready": return {workspaces: [], subject: event.event.week};
      case "idle_reminder": return {workspaces: event.event.workspace_ids, subject: event.event.workspace_ids.join(",")};
    }
  }
  return {workspaces: [], subject: ""};
}

/** What comes back to the Inbox goes by the kind it had: the relay says a sentence of its own for each. A mention stays on the Mac. */
const INBOX_KINDS: Record<InboxItem["kind"], PushKind | null> = { request: "approval", failed: "error", setup: "error", blocked: "approval", login: "session", routine: "error", review_start: "error", finished: "completed", proposal: "completed", reminder: "completed", subject: "review", mention: null };
function inboxTarget(item: InboxItem): Target {
  const about = conversationOf(item);
  if (about) return { workspaces: [about.workspace], subject: about.chat ?? about.workspace, chat: about.chat ?? undefined, asks: item.kind === "request" };
  const routine = item.kind === "routine" ? item.routine : item.kind === "login" ? item.routines[0] : undefined;
  const workspace = item.kind === "setup" ? item.last.id : routine?.workspace_id;
  return { workspaces: workspace ? [workspace] : [], subject: item.key };
}
/** The relay takes one push a second for a phone, and refuses the others. */
const RELAY_PAUSE_MS = 1_100;
/** What reminders ask of the daemon at once: it takes sixteen calls from a connection. */
const LANES = 4;

const CATEGORY = {
  approval: "approvals", completed: "completed", error: "errors", idle: "idle_reminders", session: "sessions", review: "weekly_review",
} satisfies Record<PushKind, keyof PushPreferences>;

const LEFT_MS = 15_000;
type Result = "done" | "quiet" | "later" | "retry" | "covered";
type Current = { item: InboxItem; session: boolean };
type Check = () => Promise<Current | null | "later">;
type Batch = { pending: InboxPhone[]; present?: Promise<boolean> };
const kindOf = (current: Current) => current.session ? "session" : INBOX_KINDS[current.item.kind];

// A new pairing can change the relay device id. Only the same authenticated peer on the
// same relay can take its place. Fall back to the device id for ambiguous identities.
const identity = (device: RemoteDevice) => device.info.peer_id + "@" + device.info.relay;

// A subscription can restart on the same connection. Keep unconfirmed acknowledgements
// for its lifetime, or for the whole host when it provides its own set across connections.
const acknowledgements = new WeakMap<DaemonConnection, Set<string>>();

// Separate live subscription: pushes keep working when the phone's UI socket is closed.
// No historical replay, transcript, command or agent output is sent to FCM.
export class PushObserver {
  private stopped = false;
  private subscription?: string;
  private sent = new Map<string, { at: number; requests: string[] }>();
  private turns = new Map<string, Promise<void>>();
  private liveCalls = new Set<Promise<void>>();
  private transient = 0;
  private lanes: Promise<unknown>[] = Array(LANES).fill(Promise.resolve());
  private asked = 0;
  private presence?: Promise<boolean>;
  private leavingUntil = 0;

  // One clock for live receipts and reminders. Only the Inbox holds what to send.
  private timer?: ReturnType<typeof setTimeout>;
  private scheduledAt = Infinity;
  private looking?: Promise<void>;
  private again = false;
  private postponed = new Set<string>();
  /** Something happened in a conversation of `postponed` since the last look. */
  private stirred = false;
  /** By receipt, the requests its conversation last rang for: it waits for them. */
  private covered = new Map<string, string[]>();
  private quiet = new Map<string, Set<PushKind>>();
  private retries = new Map<string, { delay: number; at: number }>();

  constructor(
    private daemon: DaemonConnection,
    private devices: () => RemoteDevice[],
    private connected: (id: string) => boolean,
    private send: typeof fetch = fetch,
    private retryMs = LEFT_MS,
    private delivered = acknowledgements.get(daemon) ?? new Set<string>(),
  ) {
    acknowledgements.set(daemon, this.delivered);
  }

  async start(trustChanged: () => void = () => {}) {
    this.daemon.onEvent = message => {
      const envelope = (message as {params?: {envelope?: EventEnvelope}})?.params?.envelope;
      if (!envelope || this.stopped) return;
      const event = envelope.event;
      // Chat activity can bring a question back, or answer the one it waits for, without an
      // inbox_later_changed event. Looked at on the next tick: an agent at work says much.
      if (this.postponed.size && !this.stirred) {
        this.stirred = this.postponed.has("request:" + pushTarget(event).chat);
        this.schedule();
      }
      if (event.scope === "registry") {
        const change = event.event;
        if (change.type === "remote_trust_changed") { trustChanged(); return; }
        if (change.type === "inbox_later_changed" || (this.quiet.size && (
          change.type === "chat_removed" || change.type === "workspace_removed" || change.type === "routine_removed" ||
          (change.type === "routine_upserted" && !change.routine_notification)
        ))) void this.look();
      }
      if (event.scope === "chat" && event.event.type === "request_resolved" && (this.quiet.size || this.liveCalls.size || this.looking)) {
        // The answer can precede the write of the receipt for the very same question.
        void Promise.all(this.liveCalls).then(() => this.look());
      }
      const kind = pushKind(envelope);
      if (!kind) return;
      const wait = waitingFor(event);
      const phones = this.recipients(kind, !!wait);
      if (!phones.length || (!wait && this.transient >= 64)) return;
      if (!wait) this.transient++;
      const target = pushTarget(event);
      const live = Promise.allSettled(phones.map(id => this.live(id, kind, target, wait))).then(() => {
        if (!wait) this.transient--;
        this.liveCalls.delete(live);
      });
      this.liveCalls.add(live);
    };
    const result = await this.daemon.call("events.subscribe", {all:true,registry:true,workspaces:[],chats:[],ephemeral:false}) as {subscription:string};
    this.subscription = result.subscription;
    void this.look();
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.timer);
    if (this.subscription) void this.daemon.call("events.unsubscribe", { subscription: this.subscription }).catch(() => {});
  }

  async powerChange(sleeping: boolean) {
    // The daemon independently releases sleep after five seconds, even if this host stalls.
    this.leavingUntil = sleeping ? performance.now() + 5_000 : 0;
    this.presence = undefined;
    if (!this.devices().some(device => device.push?.preferences.enabled)) return;
    // A slow live push on another phone must not delay the start of the flush.
    const live = sleeping ? Promise.all(this.liveCalls) : undefined;
    if (this.looking || this.quiet.size || this.postponed.size || this.retries.size) {
      this.retries.clear();
      await this.look();
    }
    await live;
    if (sleeping && this.quiet.size && performance.now() < this.leavingUntil) await this.look();
  }

  private inTurn(id: string, push: () => Promise<Result>) {
    const sent = (this.turns.get(id) ?? Promise.resolve()).then(push);
    const done = () => { if (this.turns.get(id) === turn) this.turns.delete(id); };
    const turn = sent.then(done, done);
    this.turns.set(id, turn);
    return sent;
  }

  private ask: Ask = (method, params) => {
    const lane = this.asked++ % LANES;
    const answer = this.lanes[lane]!.then(() => this.daemon.call(method, params));
    this.lanes[lane] = answer.catch(() => {});
    // The local daemon answers each method with its protocol result.
    return answer as Promise<never>;
  };

  private phone(id: string) {
    return this.devices().find(d => d.info.id === id || identity(d) === id);
  }

  private eligible(id: string, kind: PushKind) {
    const device = this.phone(id);
    const pref = device?.push?.preferences;
    return pref?.enabled && pref[CATEGORY[kind]] ? device : undefined;
  }

  private recipients(kind: PushKind, waits: boolean) {
    const devices = this.devices();
    return devices.flatMap(device => {
      const id = device.info.id;
      if (!this.eligible(id, kind)) return [];
      // A brief foreground session at the Mac does not answer an outstanding question.
      if ((!waits || device.push?.preferences.while_at_mac !== false) && this.connected(id)) return [];
      const peer = identity(device);
      return [devices.filter(d => identity(d) === peer).length === 1 ? peer : id];
    });
  }

  private silent(id: string) {
    const preferences = this.phone(id)?.push?.preferences;
    return preferences?.enabled && preferences.while_at_mac === false;
  }

  private defer(id: string, kind: PushKind) {
    const kinds = this.quiet.get(id) ?? new Set<PushKind>();
    kinds.add(kind);
    this.quiet.set(id, kinds);
  }

  private async atMac() {
    if (performance.now() < this.leavingUntil) return false;
    // Share only a read already in flight. Unreadable presence leaves notifications on.
    this.presence ??= this.daemon.call("remote.presence", {}).then(answer => (answer as {at_mac: boolean}).at_mac === true, () => false)
      .finally(() => { this.presence = undefined; });
    return await this.presence && performance.now() >= this.leavingUntil;
  }

  private async live(id: string, kind: PushKind, target: Target, wait: ReturnType<typeof waitingFor>) {
    const aware = this.phone(id)?.push?.preferences.while_at_mac !== undefined;
    // Decide at arrival too: a turn that ended at the Mac must never ring behind a slow send.
    const result = this.silent(id) && await this.atMac() ? "quiet" :
      await this.inTurn(id, () => this.deliver(id, kind, { ...target, request: wait?.request_id, asks: !!wait?.request_id })).catch(() => "retry");
    if (!wait || !aware || result === "done") return;
    const put = { ...wait, id: crypto.randomUUID(), to_tell: [id], reminder: false };
    await this.ask("inbox.phone", { put });
    if (result === "quiet") this.defer(id, kind);
    else if (result === "covered") this.cover(put, id, target.subject);
    else this.backoff(put.id + ":" + id);
    this.schedule();
  }

  private cover(entry: Pick<InboxPhone, "id" | "key">, recipient: string, subject: string) {
    const rang = this.sent.get(this.phone(recipient)?.info.id + ":" + subject + ":request");
    this.covered.set(entry.id + ":" + recipient, rang?.requests ?? []);
    this.postponed.add(entry.key);
  }

  private backoff(id: string) {
    const delay = Math.min(600_000, (this.retries.get(id)?.delay ?? this.retryMs) * 2);
    this.retries.set(id, { delay, at: performance.now() + delay });
  }

  private schedule() {
    if (this.stopped || this.looking) return;
    const now = performance.now();
    let next = this.quiet.size || this.stirred ? now + this.retryMs : Infinity;
    for (const [id, { at }] of this.retries) {
      // A receipt cannot make progress until its Inbox row can be read again.
      const [row] = id.split(":");
      if (row !== id && this.retries.has(row)) continue;
      next = Math.min(next, at);
    }
    next = this.retries.get("scan")?.at ?? next;
    if (next >= this.scheduledAt) return;
    clearTimeout(this.timer);
    this.scheduledAt = next;
    this.timer = setTimeout(() => void this.look(true), Math.max(1, next - now));
  }

  private look(tick = false): Promise<void> {
    if (this.stopped) return Promise.resolve();
    if (this.looking) {
      this.again = true;
      return this.looking;
    }
    clearTimeout(this.timer);
    this.scheduledAt = Infinity;
    this.stirred = false;
    this.looking = this.scan(tick).catch(() => this.backoff("scan")).finally(() => {
      this.looking = undefined;
      if (this.again) {
        this.again = false;
        return this.look();
      }
      this.schedule();
    });
    return this.looking;
  }

  private async scan(tick: boolean) {
    // While everyone left to tell is quiet, nothing else needs reading. Inbox changes,
    // answers and sleep explicitly wake this same pass.
    if (tick && this.quiet.size) {
      const unchanged = [...this.quiet].every(([id, kinds]) =>
        this.silent(id) && [...kinds].every(kind => this.eligible(id, kind)));
      const retryDue = [...this.retries.values()].some(retry => retry.at <= performance.now());
      if (unchanged && !retryDue && await this.atMac()) return;
    }
    this.quiet.clear();
    this.postponed.clear();
    const outstanding = [...this.retries.keys()];
    const unconfirmed = [...this.delivered];
    const [{ later }, { pending }] = await Promise.all([this.ask("inbox.later", {}), this.ask("inbox.phone", {})]);
    this.retries.delete("scan");
    const due = later.flatMap(row => row.id && isToTell(row, "phone") ? [{ id: row.id, key: row.key }] : []);
    const ids = new Set([...pending, ...due].map(row => row.id));
    for (const id of outstanding) if (!ids.has(id.split(":")[0])) this.retries.delete(id);
    for (const receipt of unconfirmed) if (!ids.has(receipt.split(":")[0])) this.delivered.delete(receipt);
    const batch: Batch = { pending };
    // On restart and on Inbox changes the first read after the receipts is presence.
    // Reconcile edits even while quiet, so resolved and postponed items stop the timer.
    const pendingQuiet = pending.some(entry => entry.to_tell.some(id =>
      this.silent(id) && !this.delivered.has(entry.id + ":" + id)));
    if (pendingQuiet) {
      batch.present = this.atMac();
      await batch.present;
    }
    let held: ReturnType<typeof heldBy> | undefined;
    const attempt = async (id: string, run: () => Promise<unknown>) => {
      if ((this.retries.get(id)?.at ?? 0) > performance.now()) return;
      try {
        await run();
        this.retries.delete(id);
      } catch { this.backoff(id); }
    };
    await Promise.all([
      ...pending.map(entry => attempt(entry.id, () => this.resume(entry, batch, () => waitingNow(this.ask, entry, ids)))),
      ...due.map(({ id, key }) => attempt(id, async () => {
        held ??= heldBy(this.ask, later);
        const back = await waiting(this.ask, id, key, await held);
        if (back && !await this.remind(back, batch, id, key)) return;
        if (!this.stopped) await this.ask("inbox.told", { id, on: "phone" });
      })),
    ]);
  }

  private async reminder({ item, chat }: CameBack): Promise<Current> {
    let session = item.kind === "login";
    if (item.kind === "request" && chat) {
      const { open_requests } = await this.ask("workspace.wait", { workspace: chat.id, timeout_secs: 0 });
      session = onlySessionRequests(open_requests, chat.id);
    }
    return { item, session };
  }

  private async remind(back: CameBack, batch: Batch, id: string, key: string) {
    const current = await this.reminder(back);
    const kind = kindOf(current);
    if (!kind) return true;
    const put = { id, reminder: true, key, to_tell: this.recipients(kind, true) };
    // A read-only disk must not prevent a reminder that was already due from reaching a phone.
    const { pending } = await this.ask("inbox.phone", { put }).catch(() => ({ pending: [put] }));
    if (!pending[0]) return true;
    const check = async () => {
      const { later } = await this.ask("inbox.later", {});
      const fresh = await waiting(this.ask, id, key, await heldBy(this.ask, later));
      return fresh && this.reminder(fresh);
    };
    // A moved workspace can go offline between reads. The Inbox already established what came back.
    return this.resume(pending[0], batch, () => check().catch(() => current), current);
  }

  private async resume(entry: InboxPhone, batch: Batch, check: Check, back?: Current) {
    const needsCheck = entry.to_tell.some(id => !this.delivered.has(entry.id + ":" + id));
    const current = back ?? (needsCheck ? await check() : null);
    if (current === "later") {
      if (entry.request_id) this.postponed.add(entry.key);
      for (const id of entry.to_tell) this.retries.delete(entry.id + ":" + id);
      return false;
    }
    const results = await Promise.all(entry.to_tell.map(async recipient => {
      const receipt = entry.id + ":" + recipient;
      if (this.stopped || (this.retries.get(receipt)?.at ?? 0) > performance.now()) return false;
      try {
        const done = await this.tell(entry, recipient, receipt, current, batch, check);
        this.retries.delete(receipt);
        return done;
      } catch {
        this.backoff(receipt);
        return false;
      }
    }));
    return results.every(Boolean);
  }

  private async tell(entry: InboxPhone, recipient: string, receipt: string, current: Current | null, batch: Batch, check: Check) {
    const kind = current && kindOf(current);
    if (!this.delivered.has(receipt) && current && kind && this.eligible(recipient, kind)) {
      const { item } = current;
      if (item.kind === "request" && this.covered.get(receipt)?.some(id => item.requests.includes(id))) {
        this.postponed.add(entry.key);
        return false;
      }
      const quiet = this.silent(recipient) && await (batch.present ??= this.atMac());
      const result = quiet ? "quiet" : await this.inTurn(recipient, async () => {
        if (this.delivered.has(receipt)) return "done";
        return this.deliver(recipient, kind, { ...inboxTarget(current.item), request: entry.request_id }, check, batch);
      });
      if (result === "retry") throw new Error("A phone is still to be told");
      if (result === "quiet") this.defer(recipient, kind);
      if (result === "covered") this.cover(entry, recipient, inboxTarget(current.item).subject);
      if (result !== "done") return false;
    }
    this.covered.delete(receipt);
    // An acknowledgement can fail for longer than the relay's duplicate window. Retry only
    // the write until the daemon confirms it, independently for each original recipient.
    this.delivered.add(receipt);
    await this.ask("inbox.told", { id: entry.id, on: "phone", device_id: recipient });
    this.delivered.delete(receipt);
    return true;
  }

  private async deliver(recipient: string, kind: PushKind, target: Target, check?: Check, batch?: Batch, retry = false): Promise<Result> {
    if (this.stopped) throw new Error("Host stopped");
    const initial = this.eligible(recipient, kind);
    if (!initial) return "done";
    const id = initial.info.id;
    const aware = initial.push?.preferences.while_at_mac !== undefined;
    const key = id + ":" + target.subject + ":" + (aware && target.asks ? "request" : kind);
    const previous = this.sent.get(key);
    // A clock correction must never extend the ten-second duplicate window.
    if (previous && performance.now() - previous.at < 10_000) {
      if (!aware || !target.asks || !target.chat) return "done";
      // A burst shares a notification while an earlier question is still open. One asked after
      // that notification waits for the earlier ones, then rings if it is still open.
      const { chats } = await this.ask("workspace.wait", { workspace: target.chat, timeout_secs: 0 });
      const open = chats.find(chat => chat.id === target.chat)?.open_requests ?? [];
      if (previous.requests.some(id => open.includes(id))) return !target.request || previous.requests.includes(target.request) ? "done" : "covered";
      return "retry";
    }
    // The device list may predate a revocation. Check the grant for every attempt, including
    // after a 429, without waiting behind a slow worker in the Inbox read lanes.
    await this.daemon.call("remote.check", { device_id: id });
    let workspace: string | undefined;
    if (initial.push?.preferences.show_workspace) {
      const names: string[] = [];
      for (const workspace of target.workspaces) {
        const value = await this.daemon.call("workspace.get", { workspace }) as { title?: string; slug?: string };
        names.push((value.title || value.slug || "").replace(/[\u0000-\u001f\u007f]/g, ""));
      }
      workspace = names.filter(Boolean).join(", ").slice(0, 80);
    }
    let item: InboxItem | undefined;
    if (check) {
      const now = await check();
      if (now === "later") return "later";
      if (!now || kindOf(now) !== kind) return "done";
      item = now.item;
    }
    if (this.silent(recipient) && await this.atMac()) return "quiet";
    if (this.stopped) throw new Error("Host stopped");
    const device = this.eligible(recipient, kind);
    const push = device?.push;
    if (!device || !push || this.connected(id)) return "done";
    if (device.info.id !== id) return "retry";
    const pref = push.preferences;
    const url = new URL(device.info.relay);
    url.protocol = url.protocol === "wss:" ? "https:" : "http:";
    url.pathname = `/v1/devices/${id}/push`;
    const response = await this.send(url, {
      method: "POST",
      headers: { Authorization: `Bearer ${device.host_token}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        provider: push.provider ?? "fcm", token: push.token, kind, language: pref.language,
        workspace: pref.show_workspace ? workspace : undefined,
        workspace_id: target.workspaces.length === 1 ? target.workspaces[0] : undefined, chat_id: target.chat,
        mac: push.mac?.tag, mac_name: pref.show_workspace ? push.mac?.name : undefined,
      }),
      signal: AbortSignal.timeout(8000),
    });
    if (response.status === 429 && !retry) {
      await new Promise(resolve => setTimeout(resolve, RELAY_PAUSE_MS));
      return this.deliver(recipient, kind, target, check, batch, true);
    }
    if (response.status === 410) {
      await this.daemon.call("remote.push_set", {device_id: id, config: {token: null, preferences: {...pref, enabled: false}}});
    }
    if (response.ok) {
      // Only a successful push covers the other receipts for this Inbox row.
      if (item && batch) {
        for (const other of batch.pending) {
          if (other.key !== item.key || !other.to_tell.includes(recipient)) continue;
          if (other.request_id && (item.kind !== "request" || !item.requests.includes(other.request_id))) continue;
          this.delivered.add(other.id + ":" + recipient);
          if (item.reminder) this.again = true;
        }
      }
      this.sent.set(key, { at: performance.now(), requests: item?.kind === "request" ? item.requests : target.request ? [target.request] : [] });
      while (this.sent.size > 256) this.sent.delete(this.sent.keys().next().value!);
    }
    // A restarted relay may answer 401 until the host registers its devices again.
    if (response.status === 401 || response.status === 429 || response.status >= 500) throw new Error("A phone could not be reached");
    return "done";
  }
}
