// When something comes back to the Inbox (docs/adr/inbox.md): the moments offered, for Later on an
// item and for "Remind me…" on a workspace or a conversation.

import { AlarmClock, CalendarClock, CalendarDays, Clock, type LucideIcon, Sunrise } from "lucide-react";
import { workspaceName } from "@/lib/format";
import { type InboxItem, type LaterChoice, laterChoices } from "@/lib/inbox";
import { choiceText, momentText, usualChoice } from "@/lib/later";
import { cancelReminder, itemName, putOff, type Reminded, reminderToCome, remindOf } from "@/state/inbox";
import { ContextMenu, type MenuItem } from "./ContextMenu";
import { pickTime } from "./PickTime";

/** The last of the moments offered that the user took: the keyboard starts on it. */
const CHOICE_KEY = "chauffeur.laterChoice";

/** The choices that are a morning, whenever they are taken; the others count from the click. */
const MORNINGS: Partial<Record<LaterChoice, LucideIcon>> = { tomorrow: Sunrise, monday: CalendarDays };

/** The moments offered, each with its hour, then one of the user's own. */
function moments(name: string, onPick: (until: Date) => void): MenuItem[] {
  const now = new Date();
  const usual = usualChoice(localStorage.getItem(CHOICE_KEY), now);
  return [
    ...laterChoices(now).map((offered): MenuItem => {
      const Icon = MORNINGS[offered.choice] ?? Clock;
      return {
        label: choiceText(offered, now),
        icon: <Icon size={13} />,
        preselected: offered.choice === usual,
        onSelect: () => {
          localStorage.setItem(CHOICE_KEY, offered.choice);
          // The menu may have stayed open a while: half an hour counts from now, a morning is the one it says.
          const again = offered.choice in MORNINGS ? offered : laterChoices(new Date()).find(({ choice }) => choice === offered.choice);
          onPick((again ?? offered).at);
        },
      };
    }),
    "separator",
    { label: "Pick a time…", icon: <CalendarClock size={13} />, onSelect: () => pickTime(name, onPick) },
  ];
}

/** What Later opens on an item, by L or by its button. */
export function LaterMenu({ item, anchor, onClose }: { item: InboxItem; anchor: HTMLElement; onClose: () => void }) {
  const name = itemName(item);
  return <ContextMenu x={0} y={0} anchor={anchor} label={`When ${name} comes back`} items={moments(name, (until) => void putOff(item, until))} onClose={onClose} />;
}

/** In the menu of a workspace or of a conversation: to be reminded of it, or the reminder to come, which it cancels. */
export function reminderItem(about: Reminded): MenuItem {
  const icon = <AlarmClock size={13} />;
  const at = reminderToCome(about);
  if (at) return { label: `Reminder ${momentText(at, new Date())} · Cancel`, icon, onSelect: () => void cancelReminder(about) };
  return { label: "Remind me…", icon, hint: "Comes to the Inbox at that time, with a notification", submenu: moments(workspaceName(about.workspace), (until) => void remindOf(about, until)) };
}
