export type PushMessage = { provider?: "fcm" | "apns"; token: string; kind: "approval"|"completed"|"error"|"idle"|"session"|"review"; language: "fr"|"en"; workspace?: string; workspace_id?: string; chat_id?: string; mac?: string; mac_name?: string };
/**
 * A conversation's next notification replaces its previous one, never another conversation's, nor
 * another Mac's. The Mac's tag is in it for the phone too: it is all that Android tells of a
 * notification still shown. 63 characters at most, Apple taking 64.
 */
export const notificationThread = (message: PushMessage) => `chauffeur-${message.mac?`${message.mac}.`:""}${message.chat_id??message.workspace_id??message.kind}`;
export function notificationPayload(message: PushMessage) {
  const fr=message.language==="fr";
  // A fixed sentence per kind, never content: the review's subjects stay on the Mac.
  const body=message.kind==="review"?(fr?"Votre revue hebdomadaire est prête.":"Your weekly review is ready."):message.kind==="session"?(fr?"Une connexion est à renouveler.":"A login needs renewing."):message.kind==="approval"?(fr?"Une autorisation ou une réponse est nécessaire.":"An approval or answer is needed."):message.kind==="completed"?(fr?"Votre agent a terminé.":"Your agent has finished."):message.kind==="idle"?(fr?"Aucune activité depuis une heure sur une autre machine : voyez s'il faut ramener ou arrêter ce qui y tourne.":"No activity for an hour on another machine: see whether to bring back or stop what runs there."):(fr?"Votre agent a rencontré une erreur.":"Your agent encountered an error.");
  // The identifiers open what the notification is about; they mean nothing outside the paired Mac, nor its tag outside the phone.
  const data: {chauffeur:"update"} & Pick<PushMessage,"kind"|"workspace_id"|"chat_id"|"mac"> = {chauffeur:"update",kind:message.kind,workspace_id:message.workspace_id,chat_id:message.chat_id,mac:message.mac};
  const title=[message.mac_name,message.workspace].filter(Boolean).join(fr?"\u00a0: ":": ")||"Chauffeur";
  return {message:{token:message.token,notification:{title,body},data,android:{priority:message.kind==="approval"||message.kind==="session"?"high":"normal",ttl:"300s",collapse_key:notificationThread(message),notification:{channel_id:message.kind==="approval"||message.kind==="session"?"approvals":"activity",tag:notificationThread(message),default_sound:message.kind==="approval"||message.kind==="session"}}}};
}
export function fcmSender(project: string, send: typeof fetch = fetch) {
  if(!/^[a-z][a-z0-9-]{4,62}$/.test(project))throw Error("Invalid Firebase project");
  let cached: {token:string;expires:number}|undefined;
  return async (message: PushMessage): Promise<"ok"|"unregistered"> => {
    if(!cached || cached.expires<Date.now()) {
      const response=await send("http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token",{headers:{"Metadata-Flavor":"Google"},signal:AbortSignal.timeout(3000)});
      if(!response.ok)throw Error("FCM identity unavailable");
      const value=await response.json() as {access_token:string;expires_in:number};
      if(typeof value.access_token!=="string" || !Number.isFinite(value.expires_in))throw Error("FCM identity unavailable");
      cached={token:value.access_token,expires:Date.now()+Math.max(0,value.expires_in-60)*1000};
    }
    const response=await send(`https://fcm.googleapis.com/v1/projects/${project}/messages:send`,{method:"POST",headers:{Authorization:`Bearer ${cached.token}`,"Content-Type":"application/json"},body:JSON.stringify(notificationPayload(message)),signal:AbortSignal.timeout(5000)});
    if(response.ok)return "ok";
    if(response.status===401)cached=undefined;
    const error=await response.json().catch(()=>({})) as {error?:{details?:{errorCode?:string}[]}};
    if(error.error?.details?.some(d=>d.errorCode==="UNREGISTERED"))return "unregistered";
    throw Error("FCM delivery failed");
  };
}
