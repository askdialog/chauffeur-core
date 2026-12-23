import { expect,test } from "bun:test";
import { notificationPayload, fcmSender, type PushMessage } from "../src/fcm";
import { pushKind, PushObserver } from "../src/push-observer";
import { startRelay } from "../src/server";
import type { EventEnvelope, RemoteDevice, PushPreferences } from "@chauffeur/protocol";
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
