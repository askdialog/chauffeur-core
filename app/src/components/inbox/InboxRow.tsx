// A line of the Inbox: what waits, where, and the one thing to do about it.

import { AtSign, Check, ClipboardCheck, Clock, Lightbulb, MessageCircleQuestion, Repeat, ShieldQuestion, TriangleAlert, Unplug } from "lucide-react";
import { type ReactNode, useId } from "react";
import { relativeTime } from "@/lib/format";
import { canPutOff, type InboxItem, minutesText } from "@/lib/inbox";
import { excerpt } from "@/lib/mentions";
import { setUnread } from "@/state/app";
import { itemName, openItem, putOff, useAsksPermission, useItemText } from "@/state/inbox";
import { Badge, Button, cx, IconButton } from "../ui";

/** `onAnswer` goes to where the item's agent is answered. */
export function InboxRow({ item, selected, onPick, onAnswer }: { item: InboxItem; selected: boolean; onPick: () => void; onAnswer: () => void }) {
  const text = useItemText(item);
  const { icon, tone, action } = lookOf(item, useAsksPermission(item));
  const routine = "routine" in item && item.routine;
  const line = useId();
  // One stop for Tab in the whole list, the item selected; the arrows go from one to the next.
  const tabIndex = selected ? 0 : -1;
  return (
    <li
      data-inbox-item={item.key}
      className={cx("group relative flex items-center gap-3 border-b border-line px-3 py-2.5 last:border-b-0", selected ? "bg-accent/10" : "hover:bg-hover")}
    >
      {/* The whole row picks the item; its own buttons stay above. */}
      <button
        type="button"
        data-inbox-row
        tabIndex={tabIndex}
        onClick={onPick}
        aria-current={selected || undefined}
        aria-label={itemName(item)}
        aria-describedby={line}
        className="absolute inset-0 rounded-[inherit] focus-visible:-outline-offset-1"
      />
      <span className={cx("flex h-7 w-7 shrink-0 items-center justify-center rounded-md", tone)}>{icon}</span>
      <span className="min-w-0 flex-1">
        <span className="flex items-center gap-2">
          <span className="min-w-0 truncate text-[13px] font-medium text-fg">{itemName(item)}</span>
          {routine && (
            <Badge>
              <Repeat size={10} /> Automation
            </Badge>
          )}
          <span className="ml-auto shrink-0 text-[11.5px] text-muted">{relativeTime(item.at)}</span>
        </span>
        <span id={line} className="block truncate text-[12.5px] text-muted" data-testid="inbox-text">
          {lineOf(item, text)}
        </span>
      </span>
      {/* As wide whatever the action, so that the times line up. */}
      <span className="relative flex w-[124px] shrink-0 items-center justify-end gap-1">
        {canPutOff(item) && (
          <IconButton
            title="Later: back tomorrow morning, or as soon as something new happens (L)"
            tabIndex={tabIndex}
            onClick={() => void putOff(item)}
            className="opacity-0 group-hover:opacity-100 focus-visible:opacity-100"
          >
            <Clock size={13} />
          </IconButton>
        )}
        <Button
          size="sm"
          tabIndex={tabIndex}
          onClick={() => (item.kind === "finished" ? void setUnread(item.workspace.id, false) : item.kind === "request" ? onAnswer() : item.kind === "proposal" ? onPick() : openItem(item))}
          title={item.kind === "finished" ? "Out of the Inbox, without opening it (A)" : undefined}
        >
          {action}
        </Button>
      </span>
    </li>
  );
}

type Look = { icon: ReactNode; tone: string; action: string };

function lookOf(item: InboxItem, permission: boolean): Look {
  switch (item.kind) {
    case "request":
      return { icon: permission ? <ShieldQuestion size={15} /> : <MessageCircleQuestion size={15} />, tone: "bg-attention/12 text-attention", action: "Answer" };
    case "failed":
      return { icon: <TriangleAlert size={15} />, tone: "bg-danger/12 text-danger", action: "Open" };
    case "routine":
      return { icon: <Unplug size={15} />, tone: "bg-danger/12 text-danger", action: "Open" };
    case "proposal":
      return { icon: <Lightbulb size={15} />, tone: "bg-accent/12 text-accent", action: "Decide" };
    case "review":
      return { icon: <ClipboardCheck size={15} />, tone: "bg-accent/12 text-accent", action: "Decide" };
    case "finished":
      return { icon: <Check size={15} />, tone: "bg-success/12 text-success", action: "Mark as seen" };
    case "mention":
      return { icon: <AtSign size={15} />, tone: "bg-accent/12 text-accent", action: "Open" };
  }
}

/** What the item says in a line; `said` is what its conversation says, once known. */
function lineOf(item: InboxItem, said: string | null) {
  switch (item.kind) {
    case "request":
      return said ?? "Waits for your answer";
    case "failed":
      return item.error ? `Stopped: ${item.error}` : "Stopped by an error";
    case "routine":
      return item.routine.error;
    case "proposal":
      return item.proposal.what.title;
    case "review":
      return `${item.open} ${item.open === 1 ? "proposal" : "proposals"}, about ${minutesText(item.minutes)} a week to gain`;
    case "finished":
      return said ?? "Finished";
    case "mention":
      return `${excerpt(item.mention.text)} · ${item.mention.share_title}`;
  }
}
