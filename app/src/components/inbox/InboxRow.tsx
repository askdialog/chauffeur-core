// A line of the Inbox: what waits, where, and the one thing to do about it.

import {
  AlarmClock,
  AlarmClockOff,
  AtSign,
  Check,
  CircleAlert,
  CircleQuestionMark,
  ClipboardCheck,
  Clock,
  Contrast,
  Lightbulb,
  MessageCircleQuestion,
  Repeat,
  ShieldQuestion,
  TriangleAlert,
  Unplug,
  Undo2,
} from "lucide-react";
import { type ReactNode, useId, useState } from "react";
import { relativeTime } from "@/lib/format";
import { canPutOff, type InboxItem, runOf } from "@/lib/inbox";
import { momentText } from "@/lib/later";
import { runNow } from "@/state/automations";
import { bringBack, itemName, lineOf, markItemSeen, startReview, useAsksPermission, useItemText } from "@/state/inbox";
import { LogInButton } from "../automations/LoginExpired";
import { Badge, Button, cx, IconButton } from "../ui";

type Props = {
  item: InboxItem;
  until?: string;
  selected: boolean;
  onPick: () => void;
  onOpen: () => void;
  /** Goes to where the item's agent is answered. */
  onAnswer: () => void;
  /** Asks when it comes back. */
  onLater: () => void;
};

export function InboxRow({ item, until, selected, onPick, onOpen, onAnswer, onLater }: Props) {
  const text = useItemText(item);
  const { icon, tone, action } = lookOf(item, useAsksPermission(item));
  const automations = item.kind === "login" ? item.routines.length : "routine" in item && item.routine ? 1 : 0;
  const [busy, setBusy] = useState(false);
  const act = (): unknown => {
    if (seen) return markItemSeen(item);
    if (item.kind === "request") return onAnswer();
    if (item.kind === "proposal") return onPick();
    const starts = item.kind === "blocked" ? item.routine && runNow(item.routine) : item.kind === "review_start" && startReview();
    if (!starts) return onOpen();
    setBusy(true);
    return starts.finally(() => setBusy(false));
  };
  const seen = item.kind === "finished" || item.kind === "reminder";
  const line = useId();
  const time = useId();
  const reminder = item.kind === "reminder";
  // One stop for Tab in the whole list, the item selected; the arrows go from one to the next.
  const tabIndex = selected ? 0 : -1;
  return (
    <li
      data-inbox-item={item.key}
      // Its corners are the card's, inside its border: the outline on it would be cut there.
      className={cx(
        "group relative flex items-center gap-3 border-b border-line px-3 py-2.5 first:rounded-t-[7px] last:rounded-b-[7px] last:border-b-0",
        selected ? "bg-accent/10" : "hover:bg-hover",
      )}
    >
      {/* The whole row picks the item; its own buttons stay above. */}
      <button
        type="button"
        data-inbox-row
        tabIndex={tabIndex}
        onClick={onPick}
        aria-current={selected || undefined}
        aria-label={itemName(item)}
        aria-describedby={until ? `${line} ${time}` : line}
        className="absolute inset-0 rounded-[inherit] focus-visible:-outline-offset-1"
      />
      <span className={cx("flex h-7 w-7 shrink-0 items-center justify-center rounded-md", tone)}>{icon}</span>
      <span className="min-w-0 flex-1">
        <span className="flex items-center gap-2">
          <span className="min-w-0 truncate text-[13px] font-medium text-fg">{itemName(item)}</span>
          {automations > 0 && (
            <Badge>
              <Repeat size={10} /> {automations > 1 ? `${automations} automations` : "Automation"}
            </Badge>
          )}
          {item.reminder && item.kind !== "reminder" && (
            <Badge>
              <AlarmClock size={10} /> Reminder
            </Badge>
          )}
          <span id={time} className="ml-auto shrink-0 text-[11.5px] text-muted">{until ? momentText(new Date(until), new Date()) : relativeTime(item.at)}</span>
        </span>
        <span id={line} className="block truncate text-[12.5px] text-muted" data-testid="inbox-text">
          {lineOf(item, text)}
        </span>
      </span>
      {until ? (
        <span className="relative flex shrink-0 items-center gap-1 opacity-0 group-hover:opacity-100 group-focus-within:opacity-100">
          <IconButton title={`Change time for ${itemName(item)}`} tabIndex={tabIndex} aria-haspopup="menu" onClick={onLater}>
            <Clock size={13} />
          </IconButton>
          <IconButton title={`${reminder ? "Cancel reminder for" : "Bring back"} ${itemName(item)}`} tabIndex={tabIndex} onClick={() => void bringBack(item)}>
            {reminder ? <AlarmClockOff size={13} /> : <Undo2 size={13} />}
          </IconButton>
        </span>
      ) : (
        <span className="relative flex w-[124px] shrink-0 items-center justify-end gap-1">
          {canPutOff(item) && (
            <IconButton
              title="Later: back when you say, or as soon as something new happens (L)"
              tabIndex={tabIndex}
              aria-haspopup="menu"
              onClick={onLater}
              className="opacity-0 group-hover:opacity-100 focus-visible:opacity-100"
            >
              <Clock size={13} />
            </IconButton>
          )}
          {item.kind === "login" ? (
            // What it prints, the code its page may ask for, shows beside the list or where the item lives.
            <LogInButton login={item.login} workspace={item.routines[0]!.workspace_id} size="sm" tabIndex={tabIndex} onLogIn={onPick} />
          ) : (
            <Button size="sm" tabIndex={tabIndex} busy={busy} onClick={act} title={seen ? "Out of the Inbox, without opening it (A)" : undefined}>
              {action}
            </Button>
          )}
        </span>
      )}
    </li>
  );
}

type Look = { icon: ReactNode; tone: string; action: string };

function lookOf(item: InboxItem, permission: boolean): Look {
  switch (item.kind) {
    case "request":
      return { icon: permission ? <ShieldQuestion size={15} /> : <MessageCircleQuestion size={15} />, tone: "bg-attention/12 text-attention", action: "Answer" };
    case "failed":
    case "setup":
      return { icon: <TriangleAlert size={15} />, tone: "bg-danger/12 text-danger", action: "Open" };
    case "blocked":
      return { icon: <CircleAlert size={15} />, tone: "bg-danger/12 text-danger", action: "Run again" };
    case "routine":
      return { icon: <Unplug size={15} />, tone: "bg-danger/12 text-danger", action: "Open" };
    case "login":
      return { icon: <Unplug size={15} />, tone: "bg-danger/12 text-danger", action: "Log in" };
    case "review_start":
      return { icon: <Unplug size={15} />, tone: "bg-danger/12 text-danger", action: "Try again" };
    case "proposal":
      return { icon: <Lightbulb size={15} />, tone: "bg-accent/12 text-accent", action: "Decide" };
    case "review":
      return { icon: <ClipboardCheck size={15} />, tone: "bg-accent/12 text-accent", action: "Decide" };
    case "finished": {
      const action = "Mark as seen";
      const state = runOf(item)?.state;
      if (state === "partial") return { icon: <Contrast size={15} />, tone: "bg-attention/12 text-attention", action };
      if (state === "undeclared") return { icon: <CircleQuestionMark size={15} />, tone: "bg-raised text-muted", action };
      return { icon: <Check size={15} />, tone: "bg-success/12 text-success", action };
    }
    case "reminder":
      return { icon: <AlarmClock size={15} />, tone: "bg-accent/12 text-accent", action: "Mark as seen" };
    case "mention":
      return { icon: <AtSign size={15} />, tone: "bg-accent/12 text-accent", action: "Open" };
  }
}
