import { expect,spyOn,test } from "bun:test";
import { notificationPayload, fcmSender, type PushMessage } from "../src/fcm";
import { pushKind, PushObserver } from "../src/push-observer";
import { startRelay } from "../src/server";
import { type InboxSource, inboxItems } from "../../app/src/lib/inbox";
import type { ChatInfo, EventEnvelope, InboxLater, RemoteDevice, PushPreferences, WorkspaceInfo } from "@chauffeur/protocol";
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
        case "inbox.told": {
          const entry = later.find(({ id }) => id === params.id);
          const first = !!entry?.to_tell?.includes(params.on);
          later = later.map((one) => (one === entry ? { ...one, to_tell: one.to_tell!.filter((screen) => screen !== params.on) } : one));
          return { first };
        }
        case "chat.list": return { chats: chatsOf(params.workspace) };
        case "workspace.wait": {
          const chat = chats.find((one) => one.id === params.workspace);
          return { workspace: { id: chat!.workspace_id }, chats: [chat], open_requests: [{ chat_id: chat!.id, request: { type: asks } }] };
        }
        case "workspace.get": return { title: `The ${params.workspace}` };
        default: return {};
      }
    },
  };
  return {
    daemon, calls,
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
  // While nothing came, only the list of what is put off is read.
  expect(mac.calls).toEqual(["events.subscribe", "inbox.later"]);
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
