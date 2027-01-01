// Tells the user of what comes back to the Inbox, once on each of their screens (docs/adr/inbox.md). The
// daemon keeps when each came and where it is still to be told; whether it still waits is worked out here,
// by the Inbox's own rules, from what the daemon holds now. Shared by the app and the phone's host.

import { type ChatInfo, type ClientMethods, ErrorCode, type InboxLater, type InboxScreen } from "@chauffeur/protocol";
import { type InboxItem, inboxItems, type InboxSource } from "./inbox";

/** A call to the daemon. Its error carries the daemon's `code`. */
export type Ask = <M extends keyof ClientMethods>(method: M, params: ClientMethods[M][0]) => Promise<ClientMethods[M][1]>;

/** What the user is told of: an item, and its conversation when it has one. */
export type CameBack = { item: InboxItem; chat: ChatInfo | undefined };

/** Whether it came, and the user is still to be told of it on that screen. */
export const isToTell = (entry: InboxLater, on: InboxScreen): boolean => !!entry.to_tell?.includes(on);

/** How long before another try, when something could not be read, or told. */
const RETRY_MS = 30_000;

/**
 * Tells the user on one of their screens, each time it is asked to look. `tell` gets what still waits, and
 * `take`, which has the daemon keep that it is told there: false when it was already. What no longer waits is
 * taken without a word. When the daemon, or a machine it asks, does not answer, or when `tell` throws, it stays
 * to be told and is looked for again later. Each is on its own: one that is slow to read holds back no other.
 */
export function tellEach(ask: Ask, on: InboxScreen, tell: (back: CameBack, take: () => Promise<boolean>) => Promise<void>, retryMs = RETRY_MS) {
  /** Under way, or done: an answer that left the daemon before is no news. */
  const taken = new Set<string>();
  let retry: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;

  const lookLater = () => {
    clearTimeout(retry);
    if (!stopped) retry = setTimeout(look, retryMs);
  };

  function look() {
    lookNow().catch(lookLater);
  }

  async function lookNow() {
    const { later } = await ask("inbox.later", {});
    const due = later.flatMap((entry) => (entry.id && isToTell(entry, on) && !taken.has(entry.id) ? { ...entry, id: entry.id } : []));
    if (due.length === 0) return;
    for (const { id } of due) taken.add(id);
    const held = heldBy(ask, later);
    for (const { id, key } of due) {
      const take = async () => (await ask("inbox.told", { id, on })).first;
      const told = async () => {
        const back = await waiting(ask, id, key, await held);
        if (back) await tell(back, take);
        else await take();
      };
      told().catch(() => {
        taken.delete(id);
        lookLater();
      });
    }
  }

  return {
    look,
    stop() {
      stopped = true;
      clearTimeout(retry);
    },
  };
}

/** What the daemon holds of the Inbox, but the conversations. */
export async function heldBy(ask: Ask, inboxLater: InboxLater[]): Promise<InboxSource> {
  const [{ workspaces }, { routines }, reviews, { mentions }] = await Promise.all([
    ask("workspace.list", { include_archived: false }),
    ask("routine.list", {}),
    ask("reviews.info", {}),
    ask("mentions.list", {}),
  ]);
  return { workspaces: byId(workspaces), chats: {}, routines: byId(routines), reviews, mentions, inboxLater };
}

/** What a request that came is about, while it waits. Throws when that cannot be told for now. */
export async function waiting(ask: Ask, id: string, key: string, held: InboxSource): Promise<CameBack | null> {
  const workspace = await workspaceOf(ask, key);
  const ready = workspace !== null && held.workspaces[workspace]?.state === "ready";
  const listed = ready ? await ask("chat.list", { workspace, all: true }).catch(() => null) : { chats: [] };
  const chats = byId(listed?.chats ?? []);
  const item = inboxItems({ ...held, chats }, new Date()).find(({ reminder }) => reminder?.id === id);
  if (item) return { item, chat: "chat" in item && item.chat ? chats[item.chat] : undefined };
  // On a machine that does not answer, what this one holds of the workspace may not say that it waits.
  if (!listed) throw new Error("its conversations could not be read");
  return null;
}

/** The workspace whose conversations say whether an item waits, by its key; null when there is none, or no longer. */
async function workspaceOf(ask: Ask, key: string): Promise<string | null> {
  const [kind, id] = key.split(":");
  if (kind === "finished" || kind === "reminder") return id ?? null;
  if (!id || (kind !== "request" && kind !== "failed")) return null;
  // Named by its conversation, which may have been deleted.
  return ask("workspace.wait", { workspace: id, timeout_secs: 0 }).then(
    (found) => found.workspace.id,
    (error: { code?: number }) => {
      if (error.code === ErrorCode.NOT_FOUND) return null;
      throw error;
    },
  );
}

const byId = <T extends { id: string }>(all: T[]): Record<string, T> => Object.fromEntries(all.map((one) => [one.id, one]));
