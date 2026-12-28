// Reminders (docs/adr/inbox.md) on this computer: tells the user of what comes back to the Inbox, as they
// were told of it the first time.

import type { ChatInfo } from "@chauffeur/protocol";
import { type CameBack, isToTell, tellEach } from "@/lib/comeBack";
import { type BannerCategory, bannerEnabled, type BannerTarget } from "@/lib/desktopNotifications";
import { conversationOf, type InboxItem, isBack, remindedOf } from "@/lib/inbox";
import { mentionText } from "@/lib/mentions";
import { macDesktop, notify, windowFocused } from "@/lib/native";
import { type AppState, chatBanner, client, loadChats, lookingAtChat, playNotificationSound, toast, useApp } from "./app";
import { ASKED, itemName, lineOf, openItem } from "./inbox";

let following = false;

/** Tells the user of each thing that comes back, once. Idempotent. */
export function followReminders() {
  if (following) return;
  following = true;
  const here = tellEach((method, params) => client.call(method, params), "desktop", tell);
  useApp.subscribe((s, before) => {
    if (s.inboxLater === before.inboxLater) return;
    readReminded(s);
    if (s.inboxLater.some((entry) => isToTell(entry, "desktop"))) here.look();
  });
}

/** Reads the conversations of what the user was reminded of: nothing else does in a workspace where nothing waits. */
function readReminded({ chats, inboxLater }: AppState) {
  const known = new Set(Object.values(chats).map((chat) => chat.workspace_id));
  const now = new Date();
  const reminded = inboxLater.flatMap((entry) => (isBack(entry, now) && remindedOf(entry.key)?.workspace) || []);
  for (const workspace of new Set(reminded)) if (!known.has(workspace)) void loadChats(workspace);
}

/** By the rules of any other banner; the app itself says it when the user is there and none shows. */
async function tell({ item, chat }: CameBack, take: () => Promise<boolean>) {
  // Taken before it is said: the app opened twice says it once.
  if (!(await take())) return;
  const category = categoryOf(item);
  const about = conversationOf(item)?.chat;
  const looking = !!about && lookingAtChat(about);
  if (windowFocused() && (!macDesktop || looking || !bannerEnabled(category))) {
    toast(`Reminder: ${itemName(item)}`, "info", looking ? undefined : { label: "Open", run: () => openItem(item) });
    return;
  }
  const banner = bannerEnabled(category) && (await bannerOf(item, chat));
  if (!banner) return;
  void notify(banner.title, banner.body, banner.target, category, banner.subtitle);
  ring();
}

/** Tomorrow at nine is the usual choice: several come at once, and ring once. */
const RING_MS = 2_000;
let rungAt = -RING_MS;
function ring() {
  if (performance.now() - rungAt < RING_MS) return;
  rungAt = performance.now();
  playNotificationSound().catch(() => {});
}

/** What the user turns on or off of the banners; a reminder they asked for goes with all of them. */
function categoryOf(item: InboxItem): BannerCategory | undefined {
  switch (item.kind) {
    case "request":
    case "blocked":
    case "login":
      return "needs_input";
    case "failed":
    case "routine":
    case "review_start":
    case "setup":
      return "failed";
    case "finished":
    case "proposal":
      return "finished";
    case "mention":
      return "comments";
    case "subject":
    case "reminder":
      return undefined;
  }
}

type Banner = { title: string; body: string; subtitle?: string; target?: BannerTarget };

/** What it said the first time: null for what the user is not told of. */
async function bannerOf(item: InboxItem, chat: ChatInfo | undefined): Promise<Banner | null> {
  if (item.kind === "mention") return { title: "Chauffeur", body: mentionText(item.mention), target: { mention: item.mention.id } };
  const title = itemName(item);
  const about = conversationOf(item);
  const target = about ? { workspace: about.workspace, chat: about.chat ?? undefined } : item.kind === "setup" ? { workspace: item.last.id } : undefined;
  if (!chat || item.kind === "blocked") return { title, body: lineOf(item, null), target };
  const said = await chatBanner(chat, item.kind === "request" ? "needs_input" : item.kind === "failed" ? "failed" : "finished", item.kind === "reminder" ? ASKED : undefined);
  return said && { title, ...said, target };
}
