import { expect,spyOn,test } from "bun:test";
import { notificationPayload, fcmSender, type PushMessage } from "../src/fcm";
import { pushKind, PushObserver } from "../src/push-observer";
import { startRelay } from "../src/server";
import { type InboxSource, inboxItems } from "../../app/src/lib/inbox";
import type { ChatInfo, EventEnvelope, InboxPhone, InboxLater, RemoteDevice, PushPreferences, WorkspaceInfo } from "@chauffeur/protocol";
import type { DaemonConnection } from "../src/daemon";
const preferences:PushPreferences={enabled:true,approvals:true,completed:true,errors:true,idle_reminders:true,sessions:false,weekly_review:false,show_workspace:false,language:"fr"};
function event(type:string,extra:object={}):EventEnvelope{return {seq:1,ts:new Date().toISOString(),event:{scope:"chat",workspace_id:"w",chat_id:"c",event:{type,...extra} as never}};}
function device():RemoteDevice{return {info:{id:"a".repeat(22),peer_id:"peer",name:"phone",relay:"ws://127.0.0.1:41240",created_at:"now"},host_token:"h".repeat(43),phone_token:"p".repeat(43),secret:"s".repeat(43),push:{token:"fcm_token_123456789",preferences:{...preferences}}};}
test("only actionable live events create push kinds; no interrupted or text events",()=>{
 expect(pushKind(event("permission_request"))).toBe("approval");expect(pushKind(event("question"))).toBe("approval");
 expect(pushKind(event("turn_ended",{outcome:"success"}))).toBe("completed");expect(pushKind(event("turn_ended",{outcome:"error"}))).toBe("error");
 expect(pushKind(event("turn_ended",{outcome:"interrupted"}))).toBeNull();expect(pushKind({...event("question"),seq:null})).toBeNull();expect(pushKind(event("assistant_text",{text:"private"}))).toBeNull();
});
test("routine pushes use the single completion decision recorded by the daemon", () => {
  const update = (decision: string): EventEnvelope => ({seq: 2, ts: "now", event: {scope: "registry", event: {type: "chat_upserted", chat: {routine_notification: decision} as never}}});
  expect(pushKind(event("turn_ended", {outcome: "success", routine_notification: "finished"}))).toBeNull();
  expect(pushKind(update("silent"))).toBeNull();
  expect(pushKind(update("failed"))).toBe("error");
  expect(pushKind(update("finished"))).toBe("completed");
  expect(pushKind(update("partial"))).toBe("completed");
  expect(pushKind(update("undeclared"))).toBe("completed");
  expect(pushKind(update("blocked"))).toBe("approval");
});
test("FCM payload has only approved labels and optional workspace name",()=>{
 const payload=notificationPayload({token:"fcm_token_123456789",kind:"approval",language:"fr",workspace:"My workspace"});
 expect(payload.message.notification.title).toBe("My workspace");expect(payload.message.notification.body).toContain("autorisation");expect(payload.message.android.notification.channel_id).toBe("approvals");expect(payload.message.data).toEqual({chauffeur:"update",kind:"approval"});
 expect(notificationPayload({token:"token",kind:"completed",language:"en"}).message.notification.title).toBe("Chauffeur");
});
const workspace_id="01a2a1c1-ac06-707f-a0a1-6bd757a0ea8e",chat_id="01a2a1c1-ac38-74de-a058-d6fddebf36cb";
test("a notification names its conversation, and only that conversation's next one replaces it",()=>{
 const push=(kind:PushMessage["kind"],about:Partial<PushMessage>)=>notificationPayload({token:"token",kind,language:"en",...about}).message;
 const asked=push("approval",{workspace_id,chat_id});
 expect(asked.data).toEqual({chauffeur:"update",kind:"approval",workspace_id,chat_id});
 const tag=(message:ReturnType<typeof push>)=>{expect(message.android.collapse_key).toBe(message.android.notification.tag);return message.android.notification.tag;};
 expect(tag(push("completed",{workspace_id,chat_id}))).toBe(tag(asked));
 expect(tag(push("approval",{workspace_id,chat_id:chat_id.replace("01a2","01a3")}))).not.toBe(tag(asked));
 expect(tag(push("error",{workspace_id}))).not.toBe(tag(push("error",{workspace_id:chat_id})));
 expect(tag(push("idle",{}))).toBe("chauffeur-idle");
});
test("a push names the one conversation or workspace its event is about, whatever the name's preference",async()=>{
 const phone=device();phone.push!.preferences.weekly_review=true;const sends:any[]=[];
 const daemon:DaemonConnection={onEvent:()=>{},onClose:()=>{},close(){},async call(method){return method==="events.subscribe"?{subscription:"s"}:{};}};
 const observer=new PushObserver(daemon,()=>[phone],()=>false,(async(_url:unknown,options?:RequestInit)=>{sends.push(JSON.parse(String(options?.body)));return new Response("ok");}) as unknown as typeof fetch);
 await observer.start();
 const registry=(value:object):EventEnvelope=>({seq:3,ts:"now",event:{scope:"registry",event:value as never}});
 const target=async(envelope:EventEnvelope)=>{daemon.onEvent({params:{envelope}});await Bun.sleep(20);const {workspace_id,chat_id}=sends.at(-1);return {workspace_id,chat_id};};
 expect(await target(event("question"))).toEqual({workspace_id:"w",chat_id:"c"});
 expect(await target(registry({type:"chat_upserted",chat:{id:"run",workspace_id:"routine",routine_notification:"finished"}}))).toEqual({workspace_id:"routine",chat_id:"run"});
 expect(await target(registry({type:"routine_upserted",routine:{id:"r",workspace_id:"routine"},routine_notification:"failed"}))).toEqual({workspace_id:"routine",chat_id:undefined});
 // A login that runs go without: a kind of its own, off unless the phone turns it on.
 const login=registry({type:"routine_upserted",routine:{id:"r",workspace_id:"routine"},routine_notification:"login"});
 expect(pushKind(login)).toBe("session");
 expect(await target(registry({type:"idle_reminder",workspace_ids:["moved"]}))).toEqual({workspace_id:"moved",chat_id:undefined});
 expect(await target(registry({type:"idle_reminder",workspace_ids:["w1","w2"]}))).toEqual({workspace_id:undefined,chat_id:undefined});
 expect(await target(registry({type:"weekly_review_ready",week:"2026-12-20"}))).toEqual({workspace_id:undefined,chat_id:undefined});
 expect(sends).toHaveLength(6);observer.stop();
});
test("observer respects preferences, foreground, revocation, and does not replay history",async()=>{
 let devices=[device()];let connected=true;let calls:{method:string;params:any}[]=[];let sends:any[]=[];
 const daemon:DaemonConnection={onEvent:()=>{},onClose:()=>{},close(){},async call(method,params){calls.push({method,params});if(method==="events.subscribe")return {subscription:"s"};if(method==="workspace.get")return {title:"Private workspace"};return {};}};
 const observer=new PushObserver(daemon,()=>devices,()=>connected,(async(_url:unknown,options?:RequestInit)=>{sends.push(JSON.parse(String(options?.body)));return new Response("ok");}) as unknown as typeof fetch);
 await observer.start();expect(calls[0].params.after_seq).toBeUndefined();
 const notify=()=>daemon.onEvent({params:{envelope:event("permission_request",{input:{command:"secret command"}})}});
 notify();await Bun.sleep(20);expect(sends).toHaveLength(0);
 connected=false;notify();await Bun.sleep(20);expect(sends).toHaveLength(1);expect(sends[0].workspace).toBeUndefined();expect(JSON.stringify(sends)).not.toContain("secret command");expect(calls.some(c=>c.method==="workspace.get")).toBe(false);
 notify();await Bun.sleep(20);expect(sends).toHaveLength(1);
 devices=[];daemon.onEvent({params:{envelope:event("turn_ended",{outcome:"success"})}});await Bun.sleep(20);expect(sends).toHaveLength(1);observer.stop();
});
test("push endpoint requires host role and strips unknown fields before sending",async()=>{
 const sent:any[]=[];const relay=startRelay({adminToken:"a".repeat(64),port:0,push:async value=>{sent.push(value);return "ok";}});
 const url=`http://127.0.0.1:${relay.server.port}`;const id="d".repeat(22),hostToken="h".repeat(43),phoneToken="p".repeat(43);
 try {
 await fetch(`${url}/v1/devices`,{method:"POST",headers:{Authorization:`Bearer ${"a".repeat(64)}`},body:JSON.stringify({deviceId:id,hostToken,phoneToken})});
 const send=(token:string,body:object)=>fetch(`${url}/v1/devices/${id}/push`,{method:"POST",headers:{Authorization:`Bearer ${token}`},body:JSON.stringify(body)});
 const body={token:"fcm_token_123456789",kind:"approval",language:"fr",workspace:"Workspace",workspace_id,chat_id,text:"secret command"};
 expect((await send(phoneToken,body)).status).toBe(401);expect((await send(hostToken,{...body,token:"bad"})).status).toBe(400);
 for(const about of [{chat_id:"a conversation's text"},{workspace_id:"../settings"},{chat_id:[chat_id]}])expect((await send(hostToken,{...body,...about})).status).toBe(400);
 expect((await send(hostToken,body)).status).toBe(200);expect(sent).toHaveLength(1);expect(sent[0].text).toBeUndefined();expect(sent[0]).toMatchObject({workspace_id,chat_id});expect((await send(hostToken,body)).status).toBe(429);
 }finally{relay.stop();}
});
test("disabled notifications and category preferences prevent delivery", async () => {
  const phone = device();
  const pref = phone.push!.preferences;
  const sends: unknown[] = [];
  const calls: string[] = [];
  const daemon: DaemonConnection = {
    onEvent() {}, onClose() {}, close() {},
    async call(method) {
      calls.push(method);
      return method === "events.subscribe" ? {subscription:"test"} : {};
    },
  };
  const observer = new PushObserver(daemon, () => [phone], () => false,
    (async (_url: unknown, options?: RequestInit) => {
      sends.push(JSON.parse(String(options?.body)));
      return new Response("ok");
    }) as unknown as typeof fetch);
  try {
    await observer.start();
    pref.enabled = false;
    daemon.onEvent({params:{envelope:event("question")}});
    await Bun.sleep(20);
    expect(sends).toHaveLength(0);
    pref.enabled = true;
    pref.approvals = pref.completed = pref.errors = false;
    for (const envelope of [event("question"), event("turn_ended", {outcome:"success"}), event("turn_ended", {outcome:"error"})]) {
      daemon.onEvent({params:{envelope}});
    }
    await Bun.sleep(20);
    expect(sends).toHaveLength(0);
    expect(calls).not.toContain("remote.check");
    pref.errors = true;
    daemon.onEvent({params:{envelope:event("turn_ended", {outcome:"error"})}});
    await Bun.sleep(20);
    expect(sends).toHaveLength(1);
    expect(sends[0]).toMatchObject({kind:"error", language:"fr"});
  } finally { observer.stop(); }
});
test("workspace names are included only when allowed and removed on later events", async () => {
  const phone = device();
  const sends: Record<string, unknown>[] = [];
  let workspaceReads = 0;
  const daemon: DaemonConnection = {
    onEvent() {}, onClose() {}, close() {},
    async call(method) {
      if (method === "events.subscribe") return {subscription:"test"};
      if (method === "workspace.get") { workspaceReads++; return {title:"My workspace\n"}; }
      return {};
    },
  };
  const observer = new PushObserver(daemon, () => [phone], () => false,
    (async (_url: unknown, options?: RequestInit) => {
      sends.push(JSON.parse(String(options?.body)));
      return new Response("ok");
    }) as unknown as typeof fetch);
  try {
    await observer.start();
    phone.push!.preferences.show_workspace = true;
    daemon.onEvent({params:{envelope:event("question")}});
    await Bun.sleep(20);
    expect(sends[0].workspace).toBe("My workspace");
    expect(workspaceReads).toBe(1);
    phone.push!.preferences.show_workspace = false;
    daemon.onEvent({params:{envelope:event("turn_ended", {outcome:"success"})}});
    await Bun.sleep(20);
    expect(sends).toHaveLength(2);
    expect(sends[1].workspace).toBeUndefined();
    expect(workspaceReads).toBe(1);
  } finally { observer.stop(); }
});
test("unregistered FCM device is reported without leaking provider errors",async()=>{
 let count=0;const sender=fcmSender("acme-chauffeur",(async()=>++count===1?Response.json({access_token:"secret",expires_in:3600}):Response.json({error:{details:[{errorCode:"UNREGISTERED"}]}},{status:404})) as unknown as typeof fetch);
 expect(await sender({token:"token",kind:"error",language:"en"})).toBe("unregistered");
});
test("an idle reminder pushes once for all its workspaces, with their names when allowed",async()=>{
 const reminder:EventEnvelope={seq:7,ts:new Date().toISOString(),event:{scope:"registry",event:{type:"idle_reminder",workspace_ids:["w1","w2"]}}};
 expect(pushKind(reminder)).toBe("idle");expect(pushKind({...reminder,seq:null})).toBeNull();
 expect(pushKind({seq:8,ts:"now",event:{scope:"registry",event:{type:"chat_removed",workspace_id:"w",chat_id:"c"}}})).toBeNull();
 const phone=device();phone.push!.preferences.show_workspace=true;const sends:any[]=[];
 const daemon:DaemonConnection={onEvent:()=>{},onClose:()=>{},close(){},async call(method,params:any){if(method==="events.subscribe"){expect(params.registry).toBe(true);return {subscription:"s"};}if(method==="workspace.get")return {slug:params.workspace==="w1"?"alpha":"beta"};return {};}};
 const observer=new PushObserver(daemon,()=>[phone],()=>false,(async(_url:unknown,options?:RequestInit)=>{sends.push(JSON.parse(String(options?.body)));return new Response("ok");}) as unknown as typeof fetch);
 await observer.start();
 daemon.onEvent({params:{envelope:reminder}});await Bun.sleep(20);
 expect(sends).toHaveLength(1);expect(sends[0].kind).toBe("idle");expect(sends[0].workspace).toBe("alpha, beta");
 phone.push!.preferences.idle_reminders=false;daemon.onEvent({params:{envelope:{...reminder,seq:9,event:{scope:"registry",event:{type:"idle_reminder",workspace_ids:["w3"]}}}}});await Bun.sleep(20);
 expect(sends).toHaveLength(1);observer.stop();
 const payload=notificationPayload({token:"fcm_token_123456789",kind:"idle",language:"fr",workspace:"alpha, beta"});
 expect(payload.message.notification.body).toContain("Aucune activité depuis une heure");expect(payload.message.android.notification.channel_id).toBe("activity");expect(payload.message.android.notification.default_sound).toBe(false);
});
test("a session request pushes its own generic kind, only to a phone that turned it on",async()=>{
 expect(pushKind(event("session_request",{request_id:"r",session:"aws",label:"AWS SSO (staging)"}))).toBe("session");
 const phone=device();const sends:any[]=[];
 const daemon:DaemonConnection={onEvent:()=>{},onClose:()=>{},close(){},async call(method){if(method==="events.subscribe")return {subscription:"s"};return {};}};
 const observer=new PushObserver(daemon,()=>[phone],()=>false,(async(_url:unknown,options?:RequestInit)=>{sends.push(JSON.parse(String(options?.body)));return new Response("ok");}) as unknown as typeof fetch);
 await observer.start();
 daemon.onEvent({params:{envelope:event("session_request",{request_id:"r1",session:"aws",label:"AWS SSO (staging)"})}});await Bun.sleep(20);
 expect(sends).toHaveLength(0);
 phone.push!.preferences.sessions=true;
 daemon.onEvent({params:{envelope:{...event("session_request",{request_id:"r2",session:"aws",label:"AWS SSO (staging)"}),seq:2}}});await Bun.sleep(20);
 expect(sends).toHaveLength(1);expect(sends[0].kind).toBe("session");expect(JSON.stringify(sends[0])).not.toContain("AWS");
 observer.stop();
 const payload=notificationPayload({token:"fcm_token_123456789",kind:"session",language:"fr"});
 expect(payload.message.notification.body).toBe("Une connexion est à renouveler.");expect(payload.message.android.notification.channel_id).toBe("approvals");
});
test("the weekly review pushes a fixed sentence once a week, only to a phone that kept it on",async()=>{
 const ready=(week:string,seq:number):EventEnvelope=>({seq,ts:new Date().toISOString(),event:{scope:"registry",event:{type:"weekly_review_ready",week}}});
 expect(pushKind(ready("2026-11-29",1))).toBe("review");expect(pushKind({...ready("2026-11-29",1),seq:null})).toBeNull();
 const phone=device();phone.push!.preferences.weekly_review=true;phone.push!.preferences.show_workspace=true;const sends:any[]=[];
 const daemon:DaemonConnection={onEvent:()=>{},onClose:()=>{},close(){},async call(method){if(method==="events.subscribe")return {subscription:"s"};return {};}};
 const observer=new PushObserver(daemon,()=>[phone],()=>false,(async(_url:unknown,options?:RequestInit)=>{sends.push(JSON.parse(String(options?.body)));return new Response("ok");}) as unknown as typeof fetch);
 await observer.start();
 daemon.onEvent({params:{envelope:ready("2026-11-29",1)}});await Bun.sleep(20);
 daemon.onEvent({params:{envelope:ready("2026-11-29",2)}});await Bun.sleep(20);
 expect(sends).toHaveLength(1);expect(sends[0].kind).toBe("review");expect(sends[0].workspace).toBe("");
 phone.push!.preferences.weekly_review=false;
 daemon.onEvent({params:{envelope:ready("2026-12-06",3)}});await Bun.sleep(20);
 expect(sends).toHaveLength(1);observer.stop();
 const payload=notificationPayload({token:"fcm_token_123456789",kind:"review",language:"en"});
 expect(payload.message.notification).toEqual({title:"Chauffeur",body:"Your weekly review is ready."});
 expect(payload.message.data).toEqual({chauffeur:"update",kind:"review"});
 expect(payload.message.android.notification.channel_id).toBe("activity");
 expect(notificationPayload({token:"fcm_token_123456789",kind:"review",language:"fr"}).message.notification.body).toBe("Votre revue hebdomadaire est prête.");
});

/** A Mac with an Inbox, for its host: what the daemon holds, and what it is asked. */
function inbox({ workspaces = [] as Partial<WorkspaceInfo>[], chats = [] as Partial<ChatInfo>[], routines = [] as object[], reviews = null as object | null, asks = "permission_request" } = {}) {
  const calls: string[] = [];
  let later: InboxLater[] = [];
  const deliveries = new Map<string, InboxPhone>();
  const presence = { at_mac: false };
  let named = 0;
  const chatsOf = (id: string) => chats.filter((one) => one.workspace_id === id).map((one) => ({ status: "idle", closed: false, last_activity_at: "2026-12-27T14:00:00Z", ...one }));
  const daemon: DaemonConnection = {
    onEvent() {}, onClose() {}, close() {},
    async call(method, params: any) {
      calls.push(method);
      switch (method) {
        case "events.subscribe": return { subscription: "s" };
        case "workspace.list": return { workspaces: workspaces.map((one) => ({ state: "ready", activity: "idle", unread: false, running_tasks: 0, ...one })), sections: [] };
        case "routine.list": return { routines };
        case "reviews.info": return reviews;
        case "mentions.list": return { mentions: [{ id: "m", seen: false, at: 0 }] };
        case "inbox.later": return { later };
        case "remote.presence": return { ...presence };
        case "inbox.phone": {
          const put: InboxPhone | undefined = params.put;
          if (!put) return { pending: [...deliveries.values()].filter(entry => !entry.reminder) };
          if (!deliveries.has(put.id)) deliveries.set(put.id, put);
          return { pending: [deliveries.get(put.id)] };
        }
        case "inbox.told": {
          if (params.device_id) {
            const entry = deliveries.get(params.id)!;
            const to_tell = entry.to_tell.filter(device => device !== params.device_id);
            if (to_tell.length || entry.reminder) deliveries.set(entry.id, { ...entry, to_tell });
            else deliveries.delete(entry.id);
            return { first: to_tell.length < entry.to_tell.length };
          }
          const entry = later.find(({ id }) => id === params.id);
          const first = !!entry?.to_tell?.includes(params.on);
          later = later.map((one) => (one === entry ? { ...one, to_tell: one.to_tell!.filter((screen) => screen !== params.on) } : one));
          return { first };
        }
        case "chat.list": return { chats: chatsOf(params.workspace) };
        case "workspace.wait": {
          const chat = chats.find((one) => one.id === params.workspace);
          if (!chat) throw Object.assign(new Error("gone"), { code: 404 });
          const workspace = workspaces.find(one => one.id === chat.workspace_id);
          return {
            workspace: { state: "ready", ...workspace },
            chats: chatsOf(chat.workspace_id!).filter(one => one.id === chat.id),
            open_requests: (chat.open_requests ?? []).map(request_id => ({ chat_id: chat.id, request: { type: asks, request_id } })),
          };
        }
        case "workspace.get": return { title: `The ${params.workspace}` };
        default: return {};
      }
    },
  };
  return {
    daemon, calls, deliveries, presence,
    emit(envelope: EventEnvelope) { daemon.onEvent({ params: { envelope } }); },
    postpone(key: string, at: string | null = null) { later.push({ key, until: new Date(Date.now() + 60_000).toISOString(), at }); },
    undo(key: string) {
      later = later.filter(entry => entry.key !== key);
      this.comes([]);
    },
    /** The keys of those the phone is still to be told of. */
    left: () => later.filter((entry) => entry.to_tell?.includes("phone")).map(({ key }) => key),
    /** The daemon says that these came. */
    comes(keys: string[], came_at = "2026-12-27T14:30:00Z") {
      later = [...later.filter((entry) => !keys.includes(entry.key)), ...keys.map((key): InboxLater => ({ key, at: null, until: "2026-12-27T14:30:00Z", id: `#${++named}`, came_at, to_tell: ["desktop", "phone"] }))];
      daemon.onEvent({ params: { envelope: { seq: null, ts: "now", event: { scope: "registry", event: { type: "inbox_later_changed", later } } } } });
    },
  };
}
/** A relay that answers what `status` says, and keeps what it took. */
const sending = (sends: any[], status: (url: string) => number = () => 200) => (async (url: unknown, options?: RequestInit) => {
  const answer = status(String(url));
  if (answer === 200) sends.push(JSON.parse(String(options?.body)));
  return new Response(null, { status: answer });
}) as unknown as typeof fetch;

test("what comes back to the Inbox pushes by the kind it had, once, and not when it was dealt with", async () => {
  const setup = { process_id: "p", repo: "api", command: "uv sync", exit_code: 2, started_at: "2026-12-27T14:00:00Z", ended_at: "2026-12-27T14:00:14Z", tail: ["error: too old"], retrying: false };
  const workspaces: Partial<WorkspaceInfo>[] = [{ id: "asks", activity: "needs_input", unread: true }, { id: "done", unread: true }, { id: "seen" }, { id: "quiet" }, { id: "away", state: "archived", unread: true }, { id: "stopped", unread: true }, { id: "bare", state: "ready", failed_setups: [setup] }];
  const [bare] = inboxItems({ workspaces: { bare: workspaces.at(-1) } as never, chats: {}, routines: {}, reviews: null, mentions: [], inboxLater: [] }, new Date());
  const mac = inbox({
    workspaces,
    chats: [{ id: "a", workspace_id: "asks", status: "needs_input", open_requests: ["r"] }, { id: "d", workspace_id: "done" }, { id: "s", workspace_id: "seen" }, { id: "q", workspace_id: "quiet" }, { id: "x", workspace_id: "stopped", last_turn_error: "529" }],
    routines: [{ id: "digest", workspace_id: "w", error: "Log in", spec: { name: "Digest" } }],
    reviews: { counted_week: "2026-12-20", subjects: [{ id: "s", first_proposed: "2026-12-20T17:00:00Z", state: "open", weight: { value: 30 } }] },
  });
  const phone = device();
  phone.push!.preferences.weekly_review = true;
  const sends: any[] = [];
  const observer = new PushObserver(mac.daemon, () => [phone], () => false, sending(sends));
  await observer.start();
  await Bun.sleep(20);
  // While nothing came, only the two lists of outstanding deliveries are read.
  expect(mac.calls).toEqual(["events.subscribe", "inbox.later", "inbox.phone"]);
  mac.comes(["request:a", "finished:done", "finished:seen", "finished:away", "reminder:away", "reminder:quiet:q", "reminder:gone", "failed:x", bare!.key, "subject:s", "mention:m"]);
  await Bun.sleep(50);
  const about = sends.map(({ kind, workspace_id, chat_id }) => [kind, workspace_id, chat_id]);
  expect(about).toHaveLength(6);
  expect(about).toEqual(expect.arrayContaining([["approval", "asks", "a"], ["completed", "done", "d"], ["completed", "quiet", "q"], ["error", "stopped", "x"], ["error", "bare", undefined], ["review", undefined, undefined]]));
  expect(mac.left()).toEqual([]);
  // Another change of the same list tells nothing again; what stays on the Mac is not in the push.
  mac.comes([]);
  await Bun.sleep(50);
  expect(sends).toHaveLength(6);
  expect(JSON.stringify(sends)).not.toMatch(/reminder|529|Log in|uv sync|too old/);
  observer.stop();
});

test("what came while no host was there is pushed once one is, and what was before it restarts is not again", async () => {
  const mac = inbox({ workspaces: [{ id: "w" }], chats: [{ id: "c", workspace_id: "w" }] });
  mac.comes(["reminder:w"]);
  const phone = device();
  const sends: any[] = [];
  for (const run of ["first", "restarted"]) {
    const observer = new PushObserver(mac.daemon, () => [phone], () => false, sending(sends));
    await observer.start();
    await Bun.sleep(30);
    expect([run, sends.map(({ kind, chat_id }) => [kind, chat_id])]).toEqual([run, [["completed", "c"]]]);
    observer.stop();
  }
});

test("a clock set back after one was pushed keeps no other from the phone", async () => {
  const mac = inbox({ workspaces: [{ id: "a" }, { id: "b" }], chats: [{ id: "x", workspace_id: "a" }, { id: "y", workspace_id: "b" }] });
  const phone = device();
  const sends: any[] = [];
  const observer = new PushObserver(mac.daemon, () => [phone], () => false, sending(sends));
  await observer.start();
  mac.comes(["reminder:a"], "2026-12-27T15:30:00Z");
  await Bun.sleep(30);
  mac.comes(["reminder:b"], "2026-12-27T14:30:00Z");
  await Bun.sleep(30);
  expect(sends.map(({ chat_id }) => chat_id)).toEqual(["x", "y"]);
  observer.stop();
});

test("one that a relay cannot take is pushed later, to the phones it did not reach", async () => {
  const mac = inbox({ workspaces: [{ id: "w" }], chats: [{ id: "c", workspace_id: "w" }] });
  const phones = [device(), device()];
  phones[1]!.info.id = "other";
  const sends: any[] = [];
  // Off for the night, the relay forgot the second phone, until its host has it registered again.
  let known = false;
  const reached: string[] = [];
  const observer = new PushObserver(mac.daemon, () => phones, () => false, sending(sends, (url) => {
    const answer = url.includes("/other/") && !known ? 401 : 200;
    if (answer === 200) reached.push(url.includes("/other/") ? "second" : "first");
    return answer;
  }), 15);
  await observer.start();
  mac.comes(["reminder:w"]);
  await Bun.sleep(5);
  expect([reached, mac.left()]).toEqual([["first"], ["reminder:w"]]);
  // A minute later, when a push like it would no longer be taken for the same.
  const minuteLater = performance.now() + 60_000;
  const clock = spyOn(performance, "now").mockImplementation(() => minuteLater);
  known = true;
  await Bun.sleep(60);
  clock.mockRestore();
  expect([reached, mac.left()]).toEqual([["first", "second"], []]);
  observer.stop();
});

test("what the phone turned off is not pushed, now or once it is turned on", async () => {
  const mac = inbox({ workspaces: [{ id: "w" }], chats: [{ id: "c", workspace_id: "w" }] });
  const phone = device();
  phone.push!.preferences.completed = false;
  const sends: any[] = [];
  const observer = new PushObserver(mac.daemon, () => [phone], () => false, sending(sends));
  await observer.start();
  mac.comes(["reminder:w"]);
  await Bun.sleep(30);
  phone.push!.preferences.completed = true;
  mac.comes([]);
  await Bun.sleep(30);
  expect(sends).toEqual([]);
  mac.comes(["reminder:w"]);
  await Bun.sleep(30);
  expect(sends).toMatchObject([{ kind: "completed", workspace_id: "w", chat_id: "c" }]);
  observer.stop();
});

test("a login put off comes back as a login, which a phone gets only when it asked for them", async () => {
  // Asked in a conversation, and by an automation that goes without it.
  const costs = { id: "costs", workspace_id: "costs-ws", spec: { name: "Costs" }, last_run: { chat_id: "r", state: "blocked", trigger: "schedule", started_at: "2026-12-27T14:00:00Z", logins: [{ name: "aws", label: "AWS (staging)" }] } };
  const mac = inbox({ workspaces: [{ id: "w", activity: "needs_input" }, { id: "costs-ws" }], chats: [{ id: "c", workspace_id: "w", status: "needs_input", open_requests: ["r"] }], routines: [costs], asks: "session_request" });
  const phone = device();
  const sends: any[] = [];
  const observer = new PushObserver(mac.daemon, () => [phone], () => false, sending(sends));
  await observer.start();
  mac.comes(["request:c"]);
  await Bun.sleep(30);
  expect(sends).toEqual([]);
  phone.push!.preferences.sessions = true;
  mac.comes(["request:c"]);
  await Bun.sleep(30);
  expect(sends).toMatchObject([{ kind: "session", chat_id: "c" }]);
  const held = { workspaces: { "costs-ws": { state: "ready" } }, chats: {}, routines: { costs }, reviews: null, mentions: [], inboxLater: [] } as unknown as InboxSource;
  mac.comes(inboxItems(held, new Date()).map(({ key }) => key));
  await Bun.sleep(30);
  expect(sends.slice(1)).toMatchObject([{ kind: "session", workspace_id: "costs-ws" }]);
  expect(JSON.stringify(sends)).not.toContain("AWS");
  observer.stop();
});

test("twenty that come back at nine all reach the phone, though the relay takes one a second and the daemon sixteen calls at once", async () => {
  const pushed: PushMessage[] = [];
  const relay = startRelay({ adminToken: "a".repeat(64), port: 0, push: async (message) => { pushed.push(message); return "ok"; } });
  const phone = device();
  phone.info.relay = `ws://127.0.0.1:${relay.server.port}`;
  const ids = ["01a2a1c1-ac06-707f-a0a1-6bd757a0ea01", "01a2a1c1-ac06-707f-a0a1-6bd757a0ea02", "01a2a1c1-ac06-707f-a0a1-6bd757a0ea03"];
  const quiet = Array.from({ length: 17 }, (_, i) => `seen-${i}`);
  const mac = inbox({ workspaces: [...quiet.map((id) => ({ id })), ...ids.map((id) => ({ id, unread: true }))] });
  let busy = 0;
  const { call } = mac.daemon;
  mac.daemon.call = async (method, params) => {
    if (busy >= 16) throw new Error("Daemon unavailable or busy");
    busy++;
    try { await Bun.sleep(1); return await call(method, params); } finally { busy--; }
  };
  const observer = new PushObserver(mac.daemon, () => [phone], () => false);
  try {
    await fetch(`http://127.0.0.1:${relay.server.port}/v1/devices`, { method: "POST", headers: { Authorization: `Bearer ${"a".repeat(64)}` }, body: JSON.stringify({ deviceId: phone.info.id, hostToken: phone.host_token, phoneToken: phone.phone_token }) });
    await observer.start();
    mac.comes([...quiet, ...ids].map((id) => `finished:${id}`));
    for (let i = 0; i < 100 && mac.left().length > 0; i++) await Bun.sleep(50);
    expect(pushed.map((message) => message.workspace_id).sort()).toEqual(ids);
    expect(mac.left()).toEqual([]);
  } finally {
    observer.stop();
    relay.stop();
  }
}, 15_000);
const mac = "Zx3-qT_0aB9kLm2p";
test("a phone with several Macs is told which one a notification comes from, by its tag alone",()=>{
 const push=(about:Partial<PushMessage>)=>notificationPayload({token:"token",kind:"review",language:"fr",...about}).message;
 const {data,android,notification}=push({kind:"approval",workspace_id,chat_id,mac});
 expect(data).toEqual({chauffeur:"update",kind:"approval",workspace_id,chat_id,mac});
 // The phone counts there what waits from each Mac: Android tells it nothing else of one it shows.
 expect(android.notification.tag).toBe(`chauffeur-${mac}.${chat_id}`);
 expect(android.collapse_key).toBe(android.notification.tag);
 // Apple takes 64 characters.
 expect(android.notification.tag.length).toBeLessThanOrEqual(64);
 // Its review never replaces another Mac's.
 expect(push({mac}).android.notification.tag).not.toBe(push({mac:"a".repeat(16)}).android.notification.tag);
 expect(notification.title).toBe("Chauffeur");
});
test("the name the phone gives its Mac comes before the workspace's, in the phone's language",()=>{
 const title=(about:Partial<PushMessage>)=>notificationPayload({token:"token",kind:"completed",language:"fr",mac,...about}).message.notification.title;
 expect(title({mac_name:"Perso",workspace:"Garden"})).toBe("Perso\u00a0: Garden");
 expect(title({mac_name:"Home",workspace:"Garden",language:"en"})).toBe("Home: Garden");
 expect(title({mac_name:"Perso"})).toBe("Perso");
 expect(title({workspace:"Garden"})).toBe("Garden");
});
test("a Mac's name leaves with its notifications only while workspace names may show, its tag always",async()=>{
 const phone=device();phone.push!.mac={tag:mac,name:"Perso"};const sends:any[]=[];
 const daemon:DaemonConnection={onEvent:()=>{},onClose:()=>{},close(){},async call(method){return method==="events.subscribe"?{subscription:"s"}:method==="workspace.get"?{title:"Garden"}:{};}};
 const observer=new PushObserver(daemon,()=>[phone],()=>false,(async(_url:unknown,options?:RequestInit)=>{sends.push(JSON.parse(String(options?.body)));return new Response("ok");}) as unknown as typeof fetch);
 await observer.start();
 const send=async(type:string)=>{daemon.onEvent({params:{envelope:event(type,{outcome:"success"})}});await Bun.sleep(20);return sends.at(-1);};
 expect(await send("question")).toMatchObject({mac});
 expect(JSON.stringify(sends)).not.toContain("Perso");
 phone.push!.preferences.show_workspace=true;
 expect(await send("turn_ended")).toMatchObject({mac,mac_name:"Perso",workspace:"Garden"});
 // Registered by a version of the phone that knows one Mac only.
 phone.push!.mac=undefined;
 daemon.onEvent({params:{envelope:event("turn_ended",{outcome:"error"})}});await Bun.sleep(20);
 expect(sends).toHaveLength(3);expect(sends[2]).not.toHaveProperty("mac");expect(sends[2]).not.toHaveProperty("mac_name");
 observer.stop();
});
test("the relay hands on a tag and a short name, and refuses anything else in their place",async()=>{
 const sent:any[]=[];const relay=startRelay({adminToken:"a".repeat(64),port:0,push:async value=>{sent.push(value);return "ok";}});
 const url=`http://127.0.0.1:${relay.server.port}`;const hostToken="h".repeat(43);let next=0;
 try {
 // Each on a device of its own: one is pushed to once a second.
 const send=async(about:object)=>{
  const id=String(next++).padStart(22,"d");
  await fetch(`${url}/v1/devices`,{method:"POST",headers:{Authorization:`Bearer ${"a".repeat(64)}`},body:JSON.stringify({deviceId:id,hostToken,phoneToken:"p".repeat(43)})});
  return (await fetch(`${url}/v1/devices/${id}/push`,{method:"POST",headers:{Authorization:`Bearer ${hostToken}`},body:JSON.stringify({token:"fcm_token_123456789",kind:"approval",language:"fr",...about})})).status;
 };
 for(const about of [{mac:"Perso"},{mac:"a".repeat(17)},{mac:["a".repeat(16)]},{mac:"secret command !"},{mac,mac_name:""},{mac,mac_name:"n".repeat(41)},{mac,mac_name:"🎄".repeat(41)},{mac,mac_name:"two\nlines"},{mac,mac_name:7}])expect([about,await send(about)]).toEqual([about,400]);
 expect(await send({mac,mac_name:"Perso"})).toBe(200);
 expect(await send({})).toBe(200);
 // Counted as the daemon counts them: what it keeps is never refused here.
 expect(await send({mac,mac_name:"🎄".repeat(40)})).toBe(200);
 expect(sent).toHaveLength(3);expect(sent[0]).toMatchObject({mac,mac_name:"Perso"});expect(sent[1].mac).toBeUndefined();
 }finally{relay.stop();}
});

function silent(id = "quiet") {
  const phone = device();
  phone.info.id = id;
  phone.push!.preferences.while_at_mac = false;
  return phone;
}

const asking = (id = "c"): Partial<ChatInfo> => ({ id, workspace_id: "w", status: "needs_input", open_requests: ["r"] });
function questions(chats = [asking()], asks = "question") {
  const mac = inbox({ workspaces: [{ id: "w", activity: "needs_input" }], chats, asks });
  mac.presence.at_mac = true;
  return mac;
}
function question(chat_id = "c", type = "question") {
  const envelope = event(type, { request_id: "r" });
  if (envelope.event.scope === "chat") envelope.event.chat_id = chat_id;
  return envelope;
}
async function until(done: () => boolean) {
  for (let i = 0; i < 200 && !done(); i++) await Bun.sleep(5);
  expect(done()).toBe(true);
}

test("only an eligible phone with the new switch reads presence, and a failed read rings", async () => {
  const mac = questions();
  const phone = silent();
  const sends: PushMessage[] = [];
  let foreground = true;
  const observer = new PushObserver(mac.daemon, () => [phone], () => foreground, sending(sends));
  try {
    await observer.start();
    mac.emit(event("turn_ended", { outcome: "success" }));
    foreground = false;
    phone.push!.preferences.approvals = false;
    mac.emit(question());
    await Bun.sleep(10);
    expect(mac.calls).not.toContain("remote.presence");
    expect(mac.deliveries.size).toBe(0);
    phone.push!.preferences.approvals = true;
    const call = mac.daemon.call;
    mac.daemon.call = async (method, params) => {
      if (method === "remote.presence") throw new Error("unreadable");
      return call(method, params);
    };
    mac.emit(question("c", "mcp_elicitation"));
    await until(() => sends.length === 1);
    expect(sends[0]).toMatchObject({ kind: "approval", chat_id: "c" });
  } finally { observer.stop(); }
});

test("ends of turns, idle and weekly updates stay silent and are never caught up", async () => {
  const mac = questions();
  const phone = silent();
  phone.push!.preferences.weekly_review = true;
  const sends: PushMessage[] = [];
  const observer = new PushObserver(mac.daemon, () => [phone], () => false, sending(sends), 8);
  try {
    await observer.start();
    for (const outcome of ["success", "error"]) mac.emit(event("turn_ended", { outcome }));
    mac.emit({ seq: 2, ts: "now", event: { scope: "registry", event: { type: "idle_reminder", workspace_ids: ["w"] } } });
    mac.emit({ seq: 3, ts: "now", event: { scope: "registry", event: { type: "weekly_review_ready", week: "2026-12-27" } } });
    await Bun.sleep(30);
    expect(mac.deliveries.size).toBe(0);
    expect(sends).toEqual([]);
    mac.presence.at_mac = false;
    mac.emit(event("turn_ended", { outcome: "success" }));
    await until(() => sends.length === 1);
    expect(sends[0]?.kind).toBe("completed");
    expect(mac.calls.filter(call => call === "inbox.phone")).toHaveLength(1);
  } finally { observer.stop(); }
});

test("only original quiet recipients catch up across restart, even after switching preferences", async () => {
  const mac = questions();
  const always = silent("always");
  always.push!.preferences.while_at_mac = true;
  const off = silent("off");
  off.push!.preferences.approvals = false;
  const quiet = silent();
  const phones = [device(), always, quiet, off, silent("foreground")];
  const reached: string[] = [];
  let foreground = true;
  const start = () => new PushObserver(mac.daemon, () => phones, id => foreground && id === "foreground",
    sending([], url => { reached.push(new URL(url).pathname.split("/")[3]!); return 200; }), 10);
  let observer = start();
  try {
    await observer.start();
    mac.emit(question());
    await until(() => reached.length === 2 && mac.deliveries.size === 2);
    expect(reached).toEqual([phones[0]!.info.id, "always"]);
    observer.stop();
    foreground = false;
    always.push!.preferences.while_at_mac = false;
    quiet.push!.preferences.while_at_mac = true;
    off.push!.preferences.approvals = true;
    phones.push(silent("new"));
    observer = start();
    await observer.start();
    await until(() => mac.deliveries.size === 1);
    expect(reached).toEqual([phones[0]!.info.id, "always", "quiet"]);
    observer.stop();
    mac.presence.at_mac = false;
    observer = start();
    await observer.start();
    await Bun.sleep(25);
    expect(reached).toEqual([phones[0]!.info.id, "always", "quiet", "foreground"]);
  } finally { observer.stop(); }
});

test("a deferred session remains a session and a due reminder stays outstanding across host restarts", async () => {
  const mac = questions([asking("live"), asking("due")], "session_request");
  const phone = silent();
  phone.push!.preferences.sessions = true;
  phone.push!.preferences.approvals = false;
  const second = silent("always");
  second.push!.preferences.sessions = true;
  second.push!.preferences.while_at_mac = true;
  const sends: PushMessage[] = [];
  const start = () => new PushObserver(mac.daemon, () => [phone, second, silent("no sessions")], () => false, sending(sends), 10);
  let observer = start();
  try {
    await observer.start();
    mac.emit(question("live", "session_request"));
    mac.comes(["request:due"]);
    await until(() => mac.deliveries.size === 2 && sends.length === 2);
    expect(mac.left()).toEqual(["request:due"]);
    observer.stop();
    mac.presence.at_mac = false;
    observer = start();
    await observer.start();
    await until(() => mac.left().length === 0);
    expect(sends.map(push => push.kind)).toEqual(Array(4).fill("session"));
    expect(sends.map(push => push.chat_id).sort()).toEqual(["due", "due", "live", "live"]);
  } finally { observer.stop(); }
});

test("answered, replaced and postponed requests stop presence checks, even with other requests open", async () => {
  const chats = [asking("answered"), asking("replaced"), asking("later")];
  const mac = questions(chats);
  const sends: PushMessage[] = [];
  const observer = new PushObserver(mac.daemon, () => [silent()], () => false, sending(sends), 15);
  try {
    await observer.start();
    for (const chat of chats) mac.emit(question(chat.id));
    await until(() => mac.deliveries.size === 3);
    chats[0]!.open_requests = [];
    chats[1]!.open_requests = ["other"];
    mac.postpone("request:later");
    mac.emit(event("request_resolved", { request_id: "r", outcome: "answered" }));
    await until(() => mac.deliveries.size === 1);
    expect([...mac.deliveries.values()][0].key).toBe("request:later");
    const count = mac.calls.length;
    mac.presence.at_mac = false;
    await Bun.sleep(55);
    expect(mac.calls).toHaveLength(count);
    expect(sends).toEqual([]);
  } finally { observer.stop(); }
});

test("a failed check, a network outage and temporary relay refusals keep the same delivery pending", async () => {
  const mac = questions();
  const phone = silent();
  const sends: PushMessage[] = [];
  const failures = [0, 401, 503, 429, 429];
  const call = mac.daemon.call;
  let check = false;
  mac.daemon.call = async (method, params) => {
    if (method === "remote.check" && check) { check = false; throw new Error("offline"); }
    return call(method, params);
  };
  const observer = new PushObserver(mac.daemon, () => [phone], () => false, sending(sends, () => {
    const status = failures.shift();
    if (status === 0) throw new Error("offline");
    return status ?? 200;
  }), 10);
  try {
    await observer.start();
    mac.emit(question());
    await until(() => mac.deliveries.size === 1);
    check = true;
    mac.presence.at_mac = false;
    for (let i = 0; i < 80 && mac.deliveries.size; i++) await Bun.sleep(50);
    expect(failures).toEqual([]);
    expect(check).toBe(false);
    expect(sends).toMatchObject([{ kind: "approval", chat_id: "c" }]);
    expect(mac.deliveries.size).toBe(0);
  } finally { observer.stop(); }
}, 8_000);

test("65 chats survive a slow presence read and one unreadable machine holds back no other", async () => {
  const chats = Array.from({ length: 65 }, (_, i) => asking(String(i)));
  const mac = questions(chats);
  const call = mac.daemon.call;
  const gate = Promise.withResolvers<void>();
  let away = false;
  let checking = false;
  mac.daemon.call = async (method, params) => {
    if (method === "remote.presence" && !checking) {
      checking = true;
      await gate.promise;
    }
    if (method === "workspace.wait" && (params as { workspace: string }).workspace === "1" && !away) throw new Error("unreachable");
    return call(method, params);
  };
  const sends: PushMessage[] = [];
  const observer = new PushObserver(mac.daemon, () => [silent()], () => false, sending(sends), 35);
  try {
    await observer.start();
    mac.emit(question("0"));
    await until(() => checking);
    for (const chat of chats.slice(1)) mac.emit(question(chat.id));
    gate.resolve();
    await until(() => mac.deliveries.size === 65);
    mac.presence.at_mac = false;
    await until(() => sends.length === 64);
    expect(sends.some(push => push.chat_id === "0")).toBe(true);
    away = true;
    await until(() => mac.deliveries.size === 0);
    expect(new Set(sends.map(push => push.chat_id)).size).toBe(65);
  } finally { observer.stop(); }
});

test("returning to the Mac, answering or postponing during a batch stops later pushes", async () => {
  const chats = ["a", "b", "c", "d"].map(asking);
  const mac = questions(chats);
  const sends: PushMessage[] = [];
  const phone = silent();
  const observer = new PushObserver(mac.daemon, () => [phone], () => false, sending(sends, () => {
    if (!sends.length) {
      mac.presence.at_mac = true;
      chats[1]!.open_requests = [];
      mac.postpone("request:c");
    }
    return 200;
  }), 100);
  try {
    await observer.start();
    for (const [i, chat] of chats.entries()) {
      mac.emit(question(chat.id));
      await until(() => mac.deliveries.size === i + 1);
    }
    mac.presence.at_mac = false;
    await until(() => mac.deliveries.size === 2);
    expect(sends.map(push => push.chat_id)).toEqual(["a"]);
    mac.presence.at_mac = false;
    await until(() => mac.deliveries.size === 1);
    expect(sends.map(push => push.chat_id)).toEqual(["a", "d"]);
  } finally { observer.stop(); }
});

test("a blocked run names its own chat, and a login follows its shared Inbox key when another routine joins", async () => {
  const login = { name: "private-name", label: "private-label" };
  const run = (chat_id: string) => ({ chat_id, state: "blocked", started_at: "2026-12-27T15:00:00Z", trigger: "manual", logins: [login] });
  const first = { id: "one", workspace_id: "w", last_run: run("x"), spec: { name: "One" }, error: "an older failure" };
  const routines = [first, { id: "two", workspace_id: "b", last_run: { ...run("blocked"), logins: [] }, spec: { name: "Two" }, error: "" }];
  const mac = inbox({ workspaces: [{ id: "w" }, { id: "other" }, { id: "b" }], routines });
  mac.presence.at_mac = true;
  const phone = silent();
  phone.push!.preferences.sessions = true;
  const sends: PushMessage[] = [];
  const observer = new PushObserver(mac.daemon, () => [phone], () => false, sending(sends), 25);
  try {
    await observer.start();
    mac.emit({ seq: 1, ts: "now", event: { scope: "registry", event: { type: "routine_upserted", routine: first as never, routine_notification: "login" } } });
    for (const id of ["gone", "blocked"]) {
      mac.emit({ seq: 2, ts: "now", event: { scope: "registry", event: { type: "chat_upserted", chat: { id, workspace_id: id === "gone" ? "w" : "b", routine_notification: "blocked" } as ChatInfo } } });
    }
    await until(() => mac.deliveries.size === 3);
    routines.unshift({ ...first, id: "earlier", workspace_id: "other", last_run: run("older"), error: "" });
    mac.presence.at_mac = false;
    await until(() => mac.deliveries.size === 0);
    expect(sends).toHaveLength(2);
    expect(sends).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "session", workspace_id: "other" }),
      expect.objectContaining({ kind: "approval", chat_id: "blocked" }),
    ]));
    expect(JSON.stringify(sends)).not.toContain("private");
  } finally { observer.stop(); }
});

test("the relay's one-second pause is long enough to answer a deferred permission", async () => {
  const chat = asking();
  const mac = questions([chat], "permission_request");
  const sends: PushMessage[] = [];
  let attempts = 0;
  const observer = new PushObserver(mac.daemon, () => [silent()], () => false, sending(sends, () => {
    attempts++;
    chat.open_requests = [];
    return attempts === 1 ? 429 : 200;
  }), 15);
  try {
    await observer.start();
    mac.emit(question("c", "permission_request"));
    await until(() => mac.deliveries.size === 1);
    mac.presence.at_mac = false;
    await until(() => attempts > 0);
    for (let i = 0; i < 60 && mac.deliveries.size; i++) await Bun.sleep(50);
    expect([attempts, sends, mac.deliveries.size]).toEqual([1, [], 0]);
  } finally { observer.stop(); }
});

test("a deferred MCP confirmation only rings if that exact request is still open", async () => {
  const chats = [asking("pending"), asking("gone")];
  const mac = questions(chats, "mcp_elicitation");
  const sends: PushMessage[] = [];
  const observer = new PushObserver(mac.daemon, () => [silent()], () => false, sending(sends), 20);
  try {
    await observer.start();
    for (const chat of chats) mac.emit(question(chat.id, "mcp_elicitation"));
    await until(() => mac.deliveries.size === 2);
    chats.pop();
    mac.presence.at_mac = false;
    await until(() => mac.deliveries.size === 0);
    expect(sends).toMatchObject([{ kind: "approval", chat_id: "pending" }]);
  } finally { observer.stop(); }
});

test("returning to the Mac during a slow grant check suppresses even the first live push", async () => {
  const mac = questions();
  mac.presence.at_mac = false;
  const call = mac.daemon.call;
  mac.daemon.call = async (method, params) => {
    if (method === "remote.check") mac.presence.at_mac = true;
    return call(method, params);
  };
  const sends: PushMessage[] = [];
  const observer = new PushObserver(mac.daemon, () => [silent()], () => false, sending(sends));
  try {
    await observer.start();
    mac.emit(question());
    await until(() => mac.deliveries.size === 1);
    expect(sends).toEqual([]);
  } finally { observer.stop(); }
});

// Advance the monotonic clock past duplicate suppression. Keep real timers short and let
// each assertion wait for observable work instead of depending on the machine's speed.
function movingClock() {
  const now = performance.now.bind(performance);
  let offset = 0;
  const mock = spyOn(performance, "now").mockImplementation(() => now() + offset);
  return { advance: (ms = 60_000) => { offset += ms; }, restore: () => mock.mockRestore() };
}

test("closing the lid flushes pending requests before sleep even with recent input, once", async () => {
  const mac = questions();
  const clock = movingClock();
  const sends: PushMessage[] = [];
  const observer = new PushObserver(mac.daemon, () => [silent()], () => false, sending(sends));
  try {
    await observer.start();
    mac.emit(question());
    await observer.powerChange(true);
    expect(sends.map(push => push.chat_id)).toEqual(["c"]);
    expect(mac.deliveries.size).toBe(0);
    clock.advance();
    await observer.powerChange(false);
    const calls = mac.calls.length;
    await observer.powerChange(true);
    expect(mac.calls).toHaveLength(calls);
    expect(sends).toHaveLength(1);
  } finally { observer.stop(); clock.restore(); }
});

test("wake retries a sleeping relay, and a return to the Mac keeps the retry quiet", async () => {
  const mac = questions();
  const sends: PushMessage[] = [];
  let online = false;
  let attempts = 0;
  const observer = new PushObserver(mac.daemon, () => [silent()], () => false, sending(sends, () => {
    attempts++;
    return online ? 200 : 503;
  }), 12);
  try {
    await observer.start();
    mac.emit(question());
    await until(() => mac.deliveries.size === 1);
    await observer.powerChange(true);
    expect(attempts).toBe(1);
    mac.presence.at_mac = false;
    await observer.powerChange(false);
    expect(attempts).toBe(2);
    online = mac.presence.at_mac = true;
    await Bun.sleep(70);
    expect(attempts).toBe(2);
    mac.presence.at_mac = false;
    await until(() => mac.deliveries.size === 0);
    expect(sends).toHaveLength(1);
  } finally { observer.stop(); }
});

for (const openAtArrival of [false, true]) test("foreground at the Mac keeps a question through re-pairing, open at arrival " + openAtArrival, async () => {
  const mac = questions();
  let open = openAtArrival;
  let phone = silent();
  const reached: string[] = [];
  const observer = new PushObserver(mac.daemon, () => [phone], () => open, sending([], url => {
    reached.push(new URL(url).pathname.split("/")[3]);
    return 200;
  }), 10);
  try {
    await observer.start();
    mac.emit(question());
    await until(() => mac.deliveries.size === 1);
    open = true;
    await Bun.sleep(40);
    expect(mac.deliveries.size).toBe(1);
    phone = silent("paired-again");
    open = mac.presence.at_mac = false;
    await until(() => reached.length === 1);
    expect(reached).toEqual(["paired-again"]);
  } finally { observer.stop(); }
});

test("Later pauses a delivery and Undo restores it even after leaving the Mac", async () => {
  const mac = questions();
  const sends: PushMessage[] = [];
  const observer = new PushObserver(mac.daemon, () => [silent()], () => false, sending(sends), 8);
  try {
    await observer.start();
    mac.emit(question());
    await until(() => mac.deliveries.size === 1);
    mac.postpone("request:c");
    mac.comes([]);
    mac.presence.at_mac = false;
    await Bun.sleep(35);
    expect(sends).toEqual([]);
    expect(mac.deliveries.size).toBe(1);
    mac.undo("request:c");
    await until(() => sends.length === 1);
  } finally { observer.stop(); }
});

test("a requested reminder of an idle chat and a due failure both wait for departure", async () => {
  const mac = inbox({ workspaces: [{ id: "w" }, { id: "x", unread: true }],
    chats: [{ id: "a", workspace_id: "w" }, { id: "b", workspace_id: "x", last_turn_error: "failed" }] });
  mac.presence.at_mac = true;
  const sends: PushMessage[] = [];
  const observer = new PushObserver(mac.daemon, () => [silent()], () => false, sending(sends), 10);
  try {
    await observer.start();
    mac.comes(["reminder:w:a", "failed:b"]);
    await until(() => mac.deliveries.size === 2);
    await Bun.sleep(25);
    expect(mac.left()).toHaveLength(2);
    mac.presence.at_mac = false;
    await until(() => sends.length === 2);
    expect(sends.map(push => push.kind).sort()).toEqual(["completed", "error"]);
  } finally { observer.stop(); }
});

test("a cloud reminder still reaches a legacy phone when the worker cannot list chats", async () => {
  const mac = inbox({ workspaces: [{ id: "w", activity: "needs_input", unread: true }] });
  const call = mac.daemon.call;
  mac.daemon.call = async (method, params) => {
    if (method === "chat.list" || method === "workspace.wait") throw new Error("worker offline");
    return call(method, params);
  };
  const sends: PushMessage[] = [];
  const observer = new PushObserver(mac.daemon, () => [device()], () => false, sending(sends));
  try {
    await observer.start();
    mac.comes(["reminder:w"]);
    await until(() => mac.left().length === 0);
    expect(sends).toMatchObject([{ kind: "approval", workspace_id: "w" }]);
  } finally { observer.stop(); }
});

for (const reason of ["401", "duplicate"]) test("a direct " + reason + " leaves a question for the next host", async () => {
  const mac = questions();
  mac.presence.at_mac = false;
  const phone = silent();
  const clock = movingClock();
  const sends: PushMessage[] = [];
  let status = reason === "401" ? 401 : 200;
  const start = () => new PushObserver(mac.daemon, () => [phone], () => false, sending(sends, () => status));
  let observer = start();
  try {
    await observer.start();
    if (reason === "duplicate") {
      mac.emit(event("question", { request_id: "previous" }));
      await until(() => sends.length === 1);
    }
    mac.emit(question());
    await until(() => mac.deliveries.size === 1);
    observer.stop();
    status = 200;
    clock.advance();
    observer = start();
    await observer.start();
    await until(() => mac.deliveries.size === 0);
    expect(sends).toHaveLength(reason === "401" ? 1 : 2);
  } finally { observer.stop(); clock.restore(); }
});

for (const mode of ["live", "reminder", "read-only"]) test(mode + " retries the acknowledgement alone after a minute", async () => {
  const mac = questions();
  const phone = mode === "live" ? silent() : device();
  const clock = movingClock();
  const sends: PushMessage[] = [];
  let writes = 0;
  let full = true;
  const call = mac.daemon.call;
  mac.daemon.call = async (method, params) => {
    if (full && method === "inbox.told") { writes++; throw new Error("full"); }
    if (full && mode === "read-only" && method === "inbox.phone" && (params as {put?: unknown}).put) throw new Error("full");
    return call(method, params);
  };
  const observer = new PushObserver(mac.daemon, () => [phone], () => false, sending(sends), 8);
  try {
    await observer.start();
    if (mode === "live") {
      mac.emit(question());
      await until(() => mac.deliveries.size === 1);
      mac.presence.at_mac = false;
    } else mac.comes(["request:c"]);
    await until(() => writes > 0);
    clock.advance();
    await until(() => writes >= 2);
    full = false;
    clock.advance();
    await until(() => !mac.left().length && (mode !== "live" || !mac.deliveries.size));
    expect(sends).toHaveLength(1);
  } finally { observer.stop(); clock.restore(); }
});

test("one conversation reminder and its live question ring once beyond the duplicate window", async () => {
  const mac = questions();
  const clock = movingClock();
  const sends: PushMessage[] = [];
  const observer = new PushObserver(mac.daemon, () => [silent()], () => false, sending(sends, () => {
    clock.advance();
    return 200;
  }), 10);
  try {
    await observer.start();
    mac.emit(question());
    await until(() => mac.deliveries.size === 1);
    mac.comes(["reminder:w:c"]);
    await until(() => [...mac.deliveries.values()].some(entry => entry.reminder));
    mac.presence.at_mac = false;
    await until(() => mac.left().length === 0);
    clock.advance();
    mac.comes([]);
    await Bun.sleep(45);
    expect(sends).toHaveLength(1);
    expect([...mac.deliveries.values()].flatMap(entry => entry.to_tell)).toEqual([]);
  } finally { observer.stop(); clock.restore(); }
});

test("a run missing three logins leaves one notification", async () => {
  const logins = ["a", "b", "c"].map(name => ({ name, label: name }));
  const routine = { id: "run", workspace_id: "w", spec: { name: "Run" }, last_run: {
    state: "blocked", chat_id: "c", trigger: "manual", started_at: "2026-12-27T14:00:00Z", logins,
  }};
  const mac = inbox({ workspaces: [{ id: "w" }], routines: [routine] });
  mac.presence.at_mac = true;
  const phone = silent();
  phone.push!.preferences.sessions = true;
  const sends: PushMessage[] = [];
  const observer = new PushObserver(mac.daemon, () => [phone], () => false, sending(sends), 10);
  try {
    await observer.start();
    mac.emit({ seq: 1, ts: "now", event: { scope: "registry", event: { type: "routine_upserted", routine: routine as never, routine_notification: "login" } } });
    await until(() => mac.deliveries.size > 0);
    expect(mac.deliveries.size).toBe(1);
    logins.shift();
    mac.presence.at_mac = false;
    await until(() => !mac.deliveries.size);
    expect(sends.map(push => push.kind)).toEqual(["session"]);
  } finally { observer.stop(); }
});

test("a long wait at the Mac reads presence first, once per tick across all due and live items", async () => {
  const chats = Array.from({ length: 10 }, (_, i) => asking(String(i)));
  const mac = questions(chats);
  const observer = new PushObserver(mac.daemon, () => [silent()], () => false, sending([]), 15);
  try {
    await observer.start();
    for (const chat of chats.slice(0, 5)) mac.emit(question(chat.id));
    mac.comes(chats.slice(5).map(chat => "request:" + chat.id));
    await until(() => mac.deliveries.size === 10);
    await Bun.sleep(30);
    mac.calls.length = 0;
    await until(() => mac.calls.filter(call => call === "remote.presence").length >= 3);
    expect(new Set(mac.calls)).toEqual(new Set(["remote.presence"]));
  } finally { observer.stop(); }
});

test("live pushes bypass all four busy reminder lanes", async () => {
  const mac = questions();
  const call = mac.daemon.call;
  const gate = Promise.withResolvers<void>();
  let blocked = 0;
  mac.daemon.call = async (method, params) => {
    if (method === "workspace.wait") { blocked++; await gate.promise; }
    return call(method, params);
  };
  const sends: PushMessage[] = [];
  const observer = new PushObserver(mac.daemon, () => [device()], () => false, sending(sends));
  try {
    await observer.start();
    mac.comes(["request:a", "request:b", "request:c", "request:d"]);
    await until(() => blocked === 4);
    mac.emit(question("live"));
    await until(() => sends.length === 1);
    expect(sends[0]?.chat_id).toBe("live");
  } finally { observer.stop(); gate.resolve(); }
});

test("a blocked send on another phone leaves live legacy pushes free", async () => {
  const mac = questions([asking("a"), asking("slow")]);
  const legacy = device();
  const gate = Promise.withResolvers<void>();
  let stuck = false;
  const call = mac.daemon.call;
  mac.daemon.call = async (method, params) => {
    if (method === "workspace.wait" && (params as {workspace: string}).workspace === "slow") await gate.promise;
    return call(method, params);
  };
  const reached: string[] = [];
  const send = (async (url: URL) => {
    if (url.pathname.includes("quiet")) { stuck = true; await gate.promise; }
    reached.push(url.pathname);
    return new Response(null);
  }) as unknown as typeof fetch;
  const observer = new PushObserver(mac.daemon, () => [silent(), legacy], () => false, send, 10);
  try {
    await observer.start();
    legacy.push!.preferences.approvals = false;
    mac.emit(question("a"));
    await until(() => !!mac.deliveries.size);
    mac.presence.at_mac = false;
    await until(() => stuck);
    mac.comes(["request:slow"]);
    legacy.push!.preferences.approvals = true;
    for (let i = 0; i < 10; i++) mac.emit(question("other" + i));
    await until(() => reached.length === 10);
  } finally { observer.stop(); gate.resolve(); }
});

test("a stalled relay cannot retain more than 64 live ends of turns", async () => {
  const mac = questions();
  const gate = Promise.withResolvers<void>();
  let attempts = 0;
  const send = (async () => { attempts++; await gate.promise; return new Response(null); }) as unknown as typeof fetch;
  const observer = new PushObserver(mac.daemon, () => [device()], () => false, send);
  try {
    await observer.start();
    for (let i = 0; i < 220; i++) {
      const end = event("turn_ended", { outcome: "success" });
      if (end.event.scope === "chat") end.event.chat_id = String(i);
      mac.emit(end);
    }
    await until(() => attempts === 1);
    gate.resolve();
    await until(() => attempts >= 64);
    await Bun.sleep(20);
    expect(attempts).toBe(64);
  } finally { gate.resolve(); observer.stop(); }
});

test("a failing relay backs off from thirty seconds to ten minutes", async () => {
  const mac = questions();
  const clock = movingClock();
  const delays: number[] = [];
  const original = globalThis.setTimeout;
  const timer = spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void, delay: number) => {
    delays.push(Math.round(delay / 1000));
    return original(() => { clock.advance(delay + 100); fn(); }, 10);
  }) as typeof setTimeout);
  const observer = new PushObserver(mac.daemon, () => [device()], () => false, sending([], () => 503));
  try {
    await observer.start();
    mac.comes(["request:c"]);
    await until(() => delays.length >= 7);
    expect(delays.slice(0, 7)).toEqual([30, 60, 120, 240, 480, 600, 600]);
  } finally { observer.stop(); timer.mockRestore(); clock.restore(); }
});

test("a legacy phone receives MCP confirmations and a quiet phone catches up on a failed start", async () => {
  const routine = { id: "run", workspace_id: "w", spec: { name: "Run" }, error: "Could not start" };
  const mac = inbox({ workspaces: [{ id: "w" }], routines: [routine] });
  mac.presence.at_mac = true;
  const legacy = device();
  legacy.push!.preferences.errors = false;
  const phone = silent();
  phone.push!.preferences.approvals = false;
  const sends: PushMessage[] = [];
  const clock = movingClock();
  const call = mac.daemon.call;
  let offline = true;
  mac.daemon.call = async (method, params) => {
    if (method === "inbox.told" && offline) throw new Error("offline");
    return call(method, params);
  };
  const observer = new PushObserver(mac.daemon, () => [legacy, phone], () => false, sending(sends), 10);
  try {
    await observer.start();
    mac.emit(question("a", "mcp_elicitation"));
    mac.emit({ seq: 1, ts: "now", event: { scope: "registry", event: { type: "routine_upserted", routine: routine as never, routine_notification: "failed" } } });
    await until(() => sends.length === 1 && mac.deliveries.size === 1);
    mac.presence.at_mac = false;
    await until(() => sends.length === 2);
    clock.advance();
    offline = false;
    await until(() => !mac.deliveries.size);
    expect(sends.map(push => push.kind)).toEqual(["approval", "error"]);
  } finally { observer.stop(); clock.restore(); }
});

test("one phone's relay backoff does not postpone another phone's departure", async () => {
  const mac = questions();
  const legacy = device();
  const reached: string[] = [];
  const observer = new PushObserver(mac.daemon, () => [legacy, silent()], () => false, sending([], url => {
    const id = new URL(url).pathname.split("/")[3];
    reached.push(id);
    return id === "quiet" ? 200 : 503;
  }), 80);
  try {
    await observer.start();
    mac.comes(["request:c"]);
    await until(() => reached.length === 1);
    mac.presence.at_mac = false;
    await until(() => reached.includes("quiet"));
    expect(reached).toEqual([legacy.info.id, "quiet"]);
    expect(mac.left()).toEqual(["request:c"]);
  } finally { observer.stop(); }
});

for (const reconnect of [false, true]) test("restarting the subscription retries only the receipt, new connection " + reconnect, async () => {
  const mac = questions();
  const clock = movingClock();
  const delivered = new Set<string>();
  const sends: PushMessage[] = [];
  const start = (connection = mac.daemon) => new PushObserver(connection, () => [silent()], () => false, sending(sends), 20, reconnect ? delivered : undefined);
  let observer = start();
  const call = mac.daemon.call;
  try {
    await observer.start();
    mac.emit(question());
    await until(() => mac.deliveries.size === 1);
    mac.daemon.call = async (method, params) => {
      if (method === "inbox.told") throw new Error("disconnected");
      return call(method, params);
    };
    mac.presence.at_mac = false;
    await until(() => sends.length === 1);
    observer.stop();
    clock.advance();
    mac.daemon.call = call;
    observer = start(reconnect ? { ...mac.daemon } : mac.daemon);
    await observer.start();
    await until(() => mac.deliveries.size === 0);
    expect(delivered.size).toBe(0);
    expect(sends).toHaveLength(1);
  } finally { observer.stop(); clock.restore(); }
});

test("a conversation reminder already delivered does not swallow a later question", async () => {
  const mac = questions();
  mac.presence.at_mac = false;
  const sends: PushMessage[] = [];
  const clock = movingClock();
  const observer = new PushObserver(mac.daemon, () => [silent()], () => false, sending(sends), 12);
  try {
    await observer.start();
    mac.comes(["reminder:w:c"]);
    await until(() => sends.length === 1 && !mac.left().length);
    clock.advance();
    mac.presence.at_mac = true;
    mac.emit(question());
    await until(() => mac.deliveries.size === 2);
    await Bun.sleep(50);
    mac.presence.at_mac = false;
    await until(() => sends.length === 2);
  } finally { observer.stop(); clock.restore(); }
});

test("turning off the last pending category stops polling and never revives old questions", async () => {
  const mac = questions();
  const phone = silent();
  const sends: PushMessage[] = [];
  const observer = new PushObserver(mac.daemon, () => [phone], () => false, sending(sends), 8);
  try {
    await observer.start();
    mac.emit(question());
    await until(() => mac.deliveries.size === 1);
    phone.push!.preferences.approvals = false;
    await until(() => !mac.deliveries.size);
    phone.push!.preferences.approvals = true;
    const calls = mac.calls.length;
    mac.presence.at_mac = false;
    await Bun.sleep(45);
    expect(mac.calls).toHaveLength(calls);
    expect(sends).toEqual([]);
  } finally { observer.stop(); }
});

test("one hundred answered permissions stop all reads before departure", async () => {
  const chats = Array.from({ length: 100 }, (_, i) => asking(String(i)));
  const mac = questions(chats, "permission_request");
  const sends: PushMessage[] = [];
  const observer = new PushObserver(mac.daemon, () => [silent()], () => false, sending(sends), 15);
  try {
    await observer.start();
    for (const chat of chats) mac.emit(question(chat.id, "permission_request"));
    await until(() => mac.deliveries.size === chats.length);
    for (const chat of chats) {
      chat.open_requests = [];
      const resolved = event("request_resolved", { request_id: "r", outcome: "allowed" });
      if (resolved.event.scope === "chat") resolved.event.chat_id = chat.id!;
      mac.emit(resolved);
    }
    await until(() => mac.deliveries.size === 0);
    await Bun.sleep(25);
    const count = mac.calls.length;
    mac.presence.at_mac = false;
    await Bun.sleep(55);
    expect(mac.calls).toHaveLength(count);
    expect(sends).toEqual([]);
  } finally { observer.stop(); }
});

for (const refused of [false, true]) test("opening a reminded conversation keeps its question, relay refused " + refused, async () => {
  const mac = questions();
  const sends: PushMessage[] = [];
  let status = 503;
  const observer = new PushObserver(mac.daemon, () => [silent()], () => false, sending(sends, () => status));
  try {
    await observer.start();
    mac.emit(question());
    await until(() => mac.deliveries.size === 1);
    mac.comes(["reminder:w:c"]);
    await until(() => [...mac.deliveries.values()].some(entry => entry.reminder));
    if (refused) {
      await observer.powerChange(true);
      await observer.powerChange(false);
    }
    mac.undo("reminder:w:c"); // Opening the conversation drops its reminder, without answering.
    expect(sends).toEqual([]);
    status = 200;
    await observer.powerChange(true);
    expect(sends.map(push => push.kind)).toEqual(["approval"]);
  } finally { observer.stop(); }
});

for (const atMac of [true, false]) test("four permissions in one conversation ring once per phone, at Mac " + atMac, async () => {
  const ids = ["a", "b", "c", "d"];
  const mac = questions([{ ...asking(), open_requests: ids }], "permission_request");
  mac.presence.at_mac = atMac;
  const phones = [silent("one"), silent("two")];
  const clock = movingClock();
  const reached: string[] = [];
  const observer = new PushObserver(mac.daemon, () => phones, () => false, sending([], url => {
    reached.push(new URL(url).pathname.split("/")[3]);
    return 200;
  }));
  try {
    await observer.start();
    for (const request_id of ids) mac.emit(event("permission_request", { request_id }));
    await until(() => atMac ? mac.deliveries.size === 8 : reached.length >= 2);
    mac.presence.at_mac = false;
    for (let i = 0; i < 4; i++) {
      clock.advance();
      await observer.powerChange(true);
      await observer.powerChange(false);
    }
    expect(reached.sort()).toEqual(["one", "two"]);
    // Asked after the ring, the three others wait for the first answer.
    expect(mac.deliveries.size).toBe(atMac ? 0 : 6);
  } finally { observer.stop(); clock.restore(); }
});

for (const where of ["away", "at the Mac"]) test("a question asked right after a ring rings once the earlier one is answered " + where, async () => {
  const chat = asking();
  const mac = questions([chat]);
  mac.presence.at_mac = false;
  const clock = movingClock();
  const sends: PushMessage[] = [];
  const observer = new PushObserver(mac.daemon, () => [silent()], () => false, sending(sends), 15);
  try {
    await observer.start();
    mac.emit(question());
    await until(() => sends.length === 1);
    clock.advance(5_000);
    chat.open_requests = ["r", "next"];
    mac.emit(event("question", { request_id: "next" }));
    await until(() => mac.deliveries.size === 1);
    clock.advance();
    mac.emit(event("assistant_text", { text: "still asking" }));
    await Bun.sleep(40);
    expect(sends).toHaveLength(1);

    mac.presence.at_mac = where !== "away";
    chat.open_requests = ["next"];
    mac.emit(event("request_resolved", { request_id: "r", outcome: "answered" }));
    if (where !== "away") {
      await Bun.sleep(40);
      expect(sends).toHaveLength(1);
      mac.presence.at_mac = false;
    }
    await until(() => sends.length === 2 && !mac.deliveries.size);
    clock.advance();
    await observer.powerChange(true);
    expect(sends).toHaveLength(2);
  } finally { observer.stop(); clock.restore(); }
});

for (const legacy of [true, false]) for (const first of ["question", "reminder"]) test(`a question and a reminder of its conversation ring once, ${first} first, legacy ${legacy}`, async () => {
  const mac = questions();
  mac.presence.at_mac = false;
  const clock = movingClock();
  const sends: PushMessage[] = [];
  const observer = new PushObserver(mac.daemon, () => [legacy ? device() : silent()], () => false, sending(sends), 15);
  const happen = (what: string) => what === "question" ? mac.emit(question()) : mac.comes(["reminder:w:c"]);
  try {
    await observer.start();
    happen(first);
    await until(() => sends.length === 1);
    clock.advance(5_000);
    happen(first === "question" ? "reminder" : "question");
    await Bun.sleep(60);
    clock.advance();
    await observer.powerChange(true);
    await Bun.sleep(40);
    expect(sends).toHaveLength(1);
  } finally { observer.stop(); clock.restore(); }
});

test("a legacy phone hears of a permission right after a login it answered", async () => {
  const chat = asking();
  const mac = questions([chat]);
  const phone = device();
  phone.push!.preferences.sessions = true;
  const clock = movingClock();
  const sends: PushMessage[] = [];
  const observer = new PushObserver(mac.daemon, () => [phone], () => false, sending(sends));
  try {
    await observer.start();
    mac.emit(event("session_request", { request_id: "login" }));
    await until(() => sends.length === 1);
    clock.advance(5_000);
    mac.emit(event("permission_request", { request_id: "r" }));
    await until(() => sends.length === 2);
    expect(sends.map(push => push.kind)).toEqual(["session", "approval"]);
  } finally { observer.stop(); clock.restore(); }
});

test("an agent at work beside a question put off is not read again at each of its words", async () => {
  const mac = questions();
  const observer = new PushObserver(mac.daemon, () => [silent()], () => false, sending([]), 30);
  try {
    await observer.start();
    mac.emit(question());
    await until(() => mac.deliveries.size === 1);
    mac.postpone("request:c");
    mac.comes([]);
    await Bun.sleep(50);
    const looks = () => mac.calls.filter(call => call === "inbox.phone").length;
    const before = looks();
    for (let i = 0; i < 100; i++) { mac.emit(event("assistant_text", { text: "word" })); await Bun.sleep(1); }
    await Bun.sleep(40);
    expect(looks() - before).toBeWithin(1, 8);
  } finally { observer.stop(); }
});

test("four conversations ring separately and the unanswered question survives the first answer", async () => {
  const chats = ["a", "b", "c", "d"].map(asking);
  chats[2]!.open_requests = ["first", "r"];
  const mac = questions(chats);
  const sends: PushMessage[] = [];
  const observer = new PushObserver(mac.daemon, () => [silent()], () => false, sending(sends));
  try {
    await observer.start();
    mac.emit(event("question", { request_id: "first" }));
    for (const chat of chats) mac.emit(question(chat.id));
    await until(() => mac.deliveries.size === 5);
    chats[2]!.open_requests = ["r"];
    mac.emit(event("request_resolved", { request_id: "first", outcome: "answered" }));
    await observer.powerChange(true);
    expect(sends.map(push => push.chat_id).sort()).toEqual(["a", "b", "c", "d"]);
    expect(mac.deliveries.size).toBe(0);
  } finally { observer.stop(); }
});

for (const answered of [false, true]) test("a later question rings again, previous question answered " + answered, async () => {
  const chat = asking();
  const mac = questions([chat]);
  mac.presence.at_mac = false;
  const clock = movingClock();
  const sends: PushMessage[] = [];
  const observer = new PushObserver(mac.daemon, () => [silent()], () => false, sending(sends));
  try {
    await observer.start();
    mac.emit(question());
    await until(() => sends.length === 1);
    clock.advance(answered ? 5_000 : 60_000);
    chat.open_requests = answered ? ["next"] : ["r", "next"];
    mac.emit(event("question", { request_id: "next" }));
    await until(() => sends.length === 2 || mac.deliveries.size === 1);
    clock.advance();
    await observer.powerChange(true);
    expect(sends).toHaveLength(2);
    expect(mac.deliveries.size).toBe(0);
  } finally { observer.stop(); clock.restore(); }
});

test("a legacy phone counts a reminder five seconds after completion as told", async () => {
  const mac = inbox({ workspaces: [{ id: "w" }], chats: [{ id: "c", workspace_id: "w" }] });
  const clock = movingClock();
  const sends: PushMessage[] = [];
  const observer = new PushObserver(mac.daemon, () => [device()], () => false, sending(sends));
  try {
    await observer.start();
    mac.emit(event("turn_ended", { outcome: "success" }));
    await until(() => sends.length === 1);
    clock.advance(5_000);
    mac.comes(["reminder:w:c"]);
    await until(() => mac.deliveries.size === 1);
    clock.advance();
    await observer.powerChange(true);
    expect(sends).toHaveLength(1);
    expect(mac.left()).toEqual([]);
  } finally { observer.stop(); clock.restore(); }
});

for (const lid of [false, true]) test("new activity brings a postponed question back before departure, lid " + lid, async () => {
  const chat = { ...asking(), last_activity_at: "2026-12-27T14:00:00Z" };
  const mac = questions([chat]);
  const sends: PushMessage[] = [];
  const observer = new PushObserver(mac.daemon, () => [silent()], () => false, sending(sends), lid ? 15_000 : 12);
  try {
    await observer.start();
    mac.emit(question());
    await until(() => mac.deliveries.size === 1);
    mac.postpone("request:c", chat.last_activity_at);
    mac.comes([]);
    await until(() => mac.calls.includes("workspace.wait"));
    await Bun.sleep(25);
    const reads = mac.calls.length;
    await Bun.sleep(40);
    expect(mac.calls).toHaveLength(reads);
    chat.last_activity_at = "2026-12-27T14:01:00Z";
    if (lid) await observer.powerChange(true); // Sleep can beat the activity event.
    else {
      mac.emit(event("assistant_text", { text: "new" }));
      await Bun.sleep(25);
      expect(sends).toEqual([]);
      mac.presence.at_mac = false;
      await Bun.sleep(80);
    }
    expect(sends.map(push => push.chat_id)).toEqual(["c"]);
  } finally { observer.stop(); }
});

for (const atMac of [true, false]) test("Later comes due once for an open question, at Mac " + atMac, async () => {
  const mac = questions();
  const sends: PushMessage[] = [];
  const clock = movingClock();
  const observer = new PushObserver(mac.daemon, () => [silent()], () => false, sending(sends), 10);
  try {
    await observer.start();
    mac.emit(question());
    await until(() => mac.deliveries.size === 1);
    mac.postpone("request:c");
    mac.comes([]);
    await until(() => mac.calls.includes("workspace.wait"));
    mac.presence.at_mac = atMac;
    mac.comes(["request:c"]);
    await until(() => [...mac.deliveries.values()].some(entry => entry.reminder));
    expect(sends.length).toBe(atMac ? 0 : 1);
    mac.presence.at_mac = false;
    await until(() => !mac.left().length);
    clock.advance();
    await observer.powerChange(true);
    expect(sends).toHaveLength(1);
    expect([...mac.deliveries.values()].flatMap(entry => entry.to_tell)).toEqual([]);
  } finally { observer.stop(); clock.restore(); }
});

test("two lost acknowledgements and three departures still mean one ring", async () => {
  const mac = questions();
  const clock = movingClock();
  const sends: PushMessage[] = [];
  const call = mac.daemon.call;
  let writes = 0;
  mac.daemon.call = async (method, params) => {
    if (method === "inbox.told" && ++writes <= 2) throw new Error("acknowledgement lost");
    return call(method, params);
  };
  const observer = new PushObserver(mac.daemon, () => [silent()], () => false, sending(sends));
  try {
    await observer.start();
    mac.emit(question());
    await until(() => mac.deliveries.size === 1);
    for (let i = 0; i < 3; i++) {
      clock.advance();
      await observer.powerChange(true);
      await observer.powerChange(false);
    }
    expect([sends.length, writes, mac.deliveries.size]).toEqual([1, 3, 0]);
  } finally { observer.stop(); clock.restore(); }
});
