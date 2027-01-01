// A live push leaves only an Inbox key, the request's id and the phones that missed it.
// Rebuild its row from the Mac at delivery time, without looking through unrelated chats.
import { ErrorCode, type EventEnvelope, type InboxPhone } from "@chauffeur/protocol";
import { onlySessionRequests } from "../../app/src/lib/attention";
import { awaitedLogins } from "../../app/src/lib/awaitedLogins";
import { type Ask, isToTell } from "../../app/src/lib/comeBack";
import { inboxItems, laterItems, type InboxSource, loginItemKey, routineErrorKey } from "../../app/src/lib/inbox";

type Waiting = Pick<InboxPhone, "key" | "request_id">;

export function waitingFor(event: EventEnvelope["event"]): Waiting | undefined {
  if (event.scope === "chat") {
    const ask = event.event;
    if (ask.type === "session_request" || ask.type === "permission_request" || ask.type === "question" || ask.type === "mcp_elicitation") {
      return { key: `request:${event.chat_id}`, request_id: ask.request_id };
    }
  }
  if (event.scope === "registry") {
    const change = event.event;
    if (change.type === "chat_upserted" && change.chat.routine_notification === "blocked") {
      return { key: `blocked:${change.chat.id}` };
    }
    if (change.type === "routine_upserted") {
      const { routine, routine_notification } = change;
      if (routine_notification === "blocked" && routine.last_run) return { key: `blocked:${routine.last_run.chat_id}` };
      if (routine_notification === "login") {
        // One run asks once, even when several of its (hashed) login keys still wait.
        const keys = awaitedLogins([routine]).map(({ key }) => loginItemKey(key));
        if (keys.length) return { key: keys.join(",") };
      }
      if (routine_notification === "failed" && routine.error) return { key: routineErrorKey(routine.id, routine.error) };
    }
  }
  // Even an unsuccessful end of turn is not a request.
  return undefined;
}

/** Re-read one item. A failed read is retried independently of the others. */
export async function waitingNow(ask: Ask, entry: InboxPhone, due: ReadonlySet<string>) {
  const source: InboxSource = { workspaces: {}, chats: {}, routines: {}, reviews: null, mentions: [], inboxLater: [] };
  let session = false;
  if (entry.key.startsWith("request:")) {
    const id = entry.key.slice("request:".length);
    const found = await ask("workspace.wait", { workspace: id, timeout_secs: 0 }).catch((error) => {
      if (error.code === ErrorCode.NOT_FOUND) return null;
      throw error;
    });
    if (!found) return null;
    source.workspaces[found.workspace.id] = found.workspace;
    for (const chat of found.chats) source.chats[chat.id] = chat;
    if (entry.request_id) {
      const open = found.open_requests.find(({ chat_id, request }) => chat_id === id && "request_id" in request && request.request_id === entry.request_id);
      if (!open) return null;
      session = open.request.type === "session_request";
    } else {
      session = onlySessionRequests(found.open_requests, id);
    }
  } else {
    const [{ workspaces }, { routines }] = await Promise.all([ask("workspace.list", { include_archived: false }), ask("routine.list", {})]);
    for (const workspace of workspaces) source.workspaces[workspace.id] = workspace;
    for (const routine of routines) source.routines[routine.id] = routine;
  }
  source.inboxLater = (await ask("inbox.later", {})).later;
  const keys = entry.key.startsWith("login:") ? entry.key.split(",") : [entry.key];
  const now = new Date();
  const item = inboxItems(source, now).find(row => keys.includes(row.key));
  if (!item) return laterItems(source, now).some(row => keys.includes(row.item.key)) ? "later" : null;
  // Keep the question until its reminder reaches the phone. Opening the chat can cancel the reminder.
  // An old reminder still marking the conversation must not swallow a new question.
  const reminder = item.reminder;
  if (reminder && (isToTell(reminder, "phone") || (reminder.id && due.has(reminder.id)))) return "later";
  if (reminder?.key === item.key) return null;
  return { item, session };
}
