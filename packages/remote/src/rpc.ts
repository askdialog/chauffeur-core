import type { ClientMethods, EventEnvelope, MobileHostMethods } from "@chauffeur/protocol";
import { RecentReads, reusable } from "./reads";
import { JsonChannel } from "./channel";
import { Tunnels } from "./tunnel";

/** What the phone may ask: the daemon's methods the mobile host forwards, and its own. */
type PhoneMethods = ClientMethods & MobileHostMethods;
type Params<M extends keyof PhoneMethods> = PhoneMethods[M][0] &
  (M extends "events.history" | "events.subscribe" ? { light?: boolean } : unknown);
type Result<M extends keyof PhoneMethods> = PhoneMethods[M][1] &
  (M extends "events.history" ? { light?: boolean } : unknown);

/** An explicit refusal from the Mac, distinct from an unconfirmed transport failure. */
export class RemoteError extends Error {}

export class RemoteClient {
  reads = new RecentReads();
  private closed = false;
  private nextId = 0;
  private pending = new Map<number, { resolve: (value: unknown, tag?: string, unchanged?: boolean) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  private listeners = new Set<(event: EventEnvelope) => void>();
  /** Connections to a moved workspace's previews, carried in this session. */
  readonly tunnels: Tunnels;
  constructor(private channel: JsonChannel) { this.tunnels = new Tunnels((message) => channel.send(message)); }
  receive(message: { type?: string; id?: number; result?: unknown; tag?: string; unchanged?: boolean; error?: string; event?: { params?: { envelope?: EventEnvelope } } }) {
    if (this.tunnels.receive(message)) return;
    if (message.type === "event") {
      const envelope = message.event?.params?.envelope;
      if (envelope) for (const listener of this.listeners) listener(envelope);
      return;
    }
    if (message.type !== "result") return;
    const entry = this.pending.get(message.id!);
    if (!entry) return;
    this.pending.delete(message.id!); clearTimeout(entry.timer);
    if (message.error) entry.reject(new RemoteError(message.error)); else entry.resolve(message.result, message.tag, message.unchanged);
  }
  call<M extends keyof PhoneMethods>(method: M, params: Params<M>): Promise<Result<M>> {
    if (this.closed) return Promise.reject(new Error("Connection ended. Check the conversation before retrying an unconfirmed message."));
    if (this.pending.size >= 8) return Promise.reject(new Error("Too many pending requests"));
    return new Promise((resolve, reject) => {
      const id = ++this.nextId;
      const key = reusable(method, params) ? JSON.stringify([method, params]) : null;
      const previous = key && this.reads.get(key);
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error("No confirmation received. Check the conversation before trying again.")); }, 30_000);
      this.pending.set(id, { reject, timer, resolve: (value, tag, unchanged) => {
        if (unchanged) {
          if (!previous || tag !== previous.tag) { reject(new Error("Missing cached response")); return; }
          value = previous.value;
        }
        if (key && tag) this.reads.keep(key, { value, tag });
        resolve(value as Result<M>);
      } });
      try { this.channel.send({ type: "rpc", id, method, params, ...(previous && { tag: previous.tag }) }); }
      catch { clearTimeout(timer); this.pending.delete(id); reject(new Error("Connection closed")); }
    });
  }
  onEvent(listener: (event: EventEnvelope) => void) { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; }
  close() {
    this.closed = true;
    this.tunnels.closeAll();
    for (const entry of this.pending.values()) { clearTimeout(entry.timer); entry.reject(new Error("Connection ended before confirmation. Check the conversation before retrying.")); }
    this.pending.clear(); this.listeners.clear();
  }
}
