import type { EventEnvelope, RemoteDevice, RoutineNotification, WaitResult } from "@chauffeur/protocol";
// What comes back to the Inbox is found by the same rules as on the Mac.
import { onlySessionRequests } from "../../app/src/lib/attention";
import { type CameBack, isToTell, tellEach } from "../../app/src/lib/comeBack";
import { conversationOf, type InboxItem } from "../../app/src/lib/inbox";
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
  if (event.type === "permission_request" || event.type === "question") return "approval";
  // A declared session to log in to: its own kind, off unless the phone turns it on.
  if (event.type === "session_request") return "session";
  if (event.type === "turn_ended" && event.routine_notification === undefined) return event.outcome === "success" ? "completed" : event.outcome === "error" ? "error" : null;
  return null;
}
type Target = {workspaces: string[], subject: string, chat?: string};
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
  if (about) return { workspaces: [about.workspace], subject: about.chat ?? about.workspace, chat: about.chat ?? undefined };
  const routine = item.kind === "routine" ? item.routine : item.kind === "login" ? item.routines[0] : undefined;
  const workspace = item.kind === "setup" ? item.last.id : routine?.workspace_id;
  return { workspaces: workspace ? [workspace] : [], subject: item.key };
}
/** The relay takes one push a second for a phone, and refuses the others. */
const RELAY_PAUSE_MS = 1_100;
/** What reminders ask of the daemon at once: it takes sixteen calls from a connection. */
const LANES = 4;

// Separate live subscription: pushes keep working when the phone's UI socket is closed.
// No historical replay, transcript, command or agent output is sent to FCM.
export class PushObserver {
  private stopped = false;
  private subscription?: string;
  private queue: EventEnvelope[] = [];
  private draining = false;
  /** When each was sent, by a clock that nothing sets back. */
  private sent = new Map<string, number>();
  /** One push at a time, an event's or a reminder's. */
  private turn: Promise<void> = Promise.resolve();
  private lanes: Promise<unknown>[] = Array(LANES).fill(this.turn);
  private asked = 0;
  private reminders: ReturnType<typeof tellEach>;
  constructor(private daemon: DaemonConnection, private devices: () => RemoteDevice[], private connected: (id: string) => boolean, private send: typeof fetch = fetch, retryMs?: number) {
    // The daemon answers a method as the protocol says.
    this.reminders = tellEach((method, params) => this.ask(method, params) as Promise<never>, "phone", (back, take) => this.remind(back, take), retryMs);
  }
  /** `trustChanged` runs when the daemon says a device was approved, revoked or its push changed. */
  async start(trustChanged: () => void = () => {}) {
    this.daemon.onEvent = message => {
      const envelope = (message as {params?: {envelope?: EventEnvelope}})?.params?.envelope;
      if (envelope?.event.scope === "registry" && envelope.event.event.type === "remote_trust_changed" && !this.stopped) { trustChanged(); return; }
      if (!envelope || this.stopped) return;
      if (envelope.event.scope === "registry" && envelope.event.event.type === "inbox_later_changed" && envelope.event.event.later.some((entry) => isToTell(entry, "phone"))) this.reminders.look();
      if (!pushKind(envelope)) return;
      if (this.queue.length >= 64) this.queue.shift();
      this.queue.push(envelope); void this.drain();
    };
    const result = await this.daemon.call("events.subscribe", {all:true,registry:true,workspaces:[],chats:[],ephemeral:false}) as {subscription:string};
    this.subscription = result.subscription;
    // What came while no host was there.
    this.reminders.look();
  }
  stop() { this.stopped = true; this.queue = []; this.reminders.stop(); if (this.subscription) void this.daemon.call("events.unsubscribe",{subscription:this.subscription}).catch(()=>{}); }
  private async drain() {
    if (this.draining) return;
    this.draining=true;
    try { while (!this.stopped && this.queue.length) { const envelope=this.queue.shift()!; try { await this.inTurn(() => this.deliver(pushKind(envelope), pushTarget(envelope.event))); } catch { /* No payloads or tokens in logs. Next event can retry. */ } } }
    finally { this.draining=false; }
  }
  private inTurn(push: () => Promise<void>): Promise<void> {
    const sent = this.turn.then(push);
    this.turn = sent.catch(() => {});
    return sent;
  }
  /** Asks the daemon, behind what the same lane asked before. */
  private ask(method: string, params: unknown): Promise<unknown> {
    const lane = this.asked++ % LANES;
    const answer = this.lanes[lane]!.then(() => this.daemon.call(method, params));
    this.lanes[lane] = answer.catch(() => {});
    return answer;
  }
  /** Pushes what came back, then has it kept as told: one that no relay could take stays to be told. */
  private async remind({ item, chat }: CameBack, take: () => Promise<boolean>) {
    let kind = INBOX_KINDS[item.kind];
    if (item.kind === "request" && chat) {
      const { open_requests } = await this.ask("workspace.wait", { workspace: chat.id, timeout_secs: 0 }) as WaitResult;
      if (onlySessionRequests(open_requests, chat.id)) kind = "session";
    }
    await this.inTurn(() => this.deliver(kind, inboxTarget(item), item.reminder?.id));
    await take();
  }
  /** Throws when a phone could not be sent it: a `reminder`, by its name, is then tried again for those it did not reach. */
  private async deliver(kind: PushKind | null, {workspaces, subject, chat}: Target, reminder?: string) {
    if(!kind)return;
    let workspace: string | undefined;
    let left = false;
    // What a tap opens. The phone reads everything else from this Mac, over its own session.
    const about={workspace_id:workspaces.length===1?workspaces[0]:undefined,chat_id:chat};
    for(const initial of this.devices()) {
      if(this.stopped)throw new Error("Host stopped");
      // Re-read the latest grant/preferences before delivery; never retain an old grant.
      const device=this.devices().find(d=>d.info.id===initial.info.id);
      const push=device?.push; const pref=push?.preferences;
      if(!device || !push || !pref?.enabled || this.connected(device.info.id) || !(kind==="approval"?pref.approvals:kind==="completed"?pref.completed:kind==="idle"?pref.idle_reminders:kind==="session"?pref.sessions===true:kind==="review"?pref.weekly_review===true:pref.errors))continue;
      const key=`${device.info.id}:${subject}:${kind}`; const reminded=`${device.info.id}:${reminder}`;
      if(performance.now()-(this.sent.get(key)??-Infinity)<10_000 || this.sent.has(reminded))continue;
      try {
        await this.daemon.call("remote.check",{device_id:device.info.id});
        if(pref.show_workspace && workspace===undefined) {
          const names:string[]=[];
          for(const id of workspaces) {
            const value=await this.daemon.call("workspace.get",{workspace:id}) as {title?:string;slug?:string};
            names.push((value.title||value.slug||"").replace(/[\u0000-\u001f\u007f]/g,""));
          }
          workspace=names.filter(Boolean).join(", ").slice(0,80);
        }
        if(this.stopped || !this.devices().some(d=>d.info.id===device.info.id && d.push?.preferences.enabled))continue;
        const url=new URL(device.info.relay);url.protocol=url.protocol==="wss:"?"https:":"http:";url.pathname=`/v1/devices/${device.info.id}/push`;
        const post=()=>this.send(url,{method:"POST",headers:{Authorization:`Bearer ${device.host_token}`,"Content-Type":"application/json"},body:JSON.stringify({provider:push.provider ?? "fcm",token:push.token,kind,language:pref.language,workspace:pref.show_workspace?workspace:undefined,...about,mac:push.mac?.tag,mac_name:pref.show_workspace?push.mac?.name:undefined}),signal:AbortSignal.timeout(8000)});
        let response=await post();
        if(response.status===429) { await new Promise(resolve=>setTimeout(resolve,RELAY_PAUSE_MS)); if(this.stopped)throw new Error("Host stopped"); response=await post(); }
        if(response.status===410) { await this.daemon.call("remote.push_set",{device_id:device.info.id,config:{token:null,preferences:{...pref,enabled:false}}}); }
        if(response.ok) { this.sent.set(key,performance.now()); if(reminder)this.sent.set(reminded,performance.now()); }
        while(this.sent.size>256)this.sent.delete(this.sent.keys().next().value!);
        // The relay is away, busy, or no longer knows a phone that it is about to be told of again.
        if(response.status===401 || response.status===429 || response.status>=500)left=true;
      } catch { left=true; }
    }
    if(left)throw new Error("A phone could not be reached");
  }
}
