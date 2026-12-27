// The Inbox (docs/adr/inbox.md): what waits for the user, every workspace together. The list, the
// item shown beside it to be answered on the spot, and the keys to go through them.

import { Check, Inbox } from "lucide-react";
import { type RefObject, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  canPutOff,
  filterOf,
  filtersOf,
  groupOf,
  INBOX_GROUPS,
  type InboxFilter,
  type InboxGroup,
  type InboxItem,
  shownItem,
  shownKey,
} from "@/lib/inbox";
import { labelOf, pressed } from "@/lib/shortcuts";
import { loadReviews, markMentionSeen, setUnread, useApp } from "@/state/app";
import { answerPermission, decideProposal, openItem, putOff, useInbox, useReadItems } from "@/state/inbox";
import { ShowSidebarButton } from "../ShowSidebarButton";
import { cx, EmptyState, Kbd } from "../ui";
import { InboxDetail } from "./InboxDetail";
import { InboxRow } from "./InboxRow";

const GROUPS: Record<InboxGroup, string> = { waiting: "Waiting for you", decide: "To decide", look: "To look at" };
const FILTERS: Record<InboxFilter, string> = { agents: "Agents", automations: "Automations", team: "Team" };
const STEPS: Record<string, number> = { j: 1, arrowdown: 1, k: -1, arrowup: -1 };

/** How long what a key answers is shown before the key does: one pressed as it appears answers nothing. */
const SETTLE_MS = 400;
/** How long the selection rests on an item before its conversation loads, for those passed by not to. */
const REST_MS = 120;
/** Narrower, the list stays alone and an item opens where it lives. */
const BESIDE_PX = 860;

/** Where a conversation is answered: its question, else its composer. */
const ANSWER = '[data-testid="question-prompt"], [data-testid="composer"]';

export function InboxPage() {
  const items = useInbox();
  useReadItems(items);
  // Read again as the page opens: it may have changed while the app was disconnected.
  useEffect(() => void loadReviews(), []);
  const [filter, setFilter] = useState<InboxFilter | null>(null);
  const filters = filtersOf(items);
  const active = filter && filters.includes(filter) ? filter : null;
  const shown = useMemo(() => (active ? items.filter((item) => filterOf(item) === active) : items), [items, active]);

  const page = useRef<HTMLElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const detail = useRef<HTMLDivElement>(null);
  const beside = useBeside(page);
  const rowOf = (item: InboxItem) => list.current?.querySelector<HTMLElement>(`[data-inbox-item="${CSS.escape(item.key)}"] > [data-inbox-row]`);

  const [last, setLast] = useState<InboxItem | null>(null);
  const place = useRef(0);
  const [inside, setInside] = useState(false);
  const item = shownItem(shown, last, place.current, inside);
  const key = item && shownKey(item);
  const rested = useRested(key, REST_MS);
  useEffect(() => {
    setLast(item);
  }, [item?.key, key]);
  useLayoutEffect(() => {
    if (item && shown.includes(item)) place.current = shown.indexOf(item);
    // Told by no event when what had the keyboard is gone, as a question once answered.
    setInside(!!detail.current?.contains(document.activeElement));
  });

  // The keyboard goes along the list with the selection, unless something else has it.
  const opened = useRef(false);
  useLayoutEffect(() => {
    const at = document.activeElement;
    if (item && (!opened.current || !at || at === document.body || list.current?.contains(at))) rowOf(item)?.focus({ preventScroll: true });
  }, [item?.key]);
  useEffect(() => {
    opened.current = true;
  }, []);

  const [replying, setReplying] = useState<string | null>(null);
  const pick = (next: InboxItem | undefined) => {
    if (!next) return;
    setLast(next);
    setReplying(null);
    rowOf(next)?.focus({ preventScroll: true });
    rowOf(next)?.scrollIntoView({ block: "nearest" });
  };
  /** Goes to where the item is answered: beside the list, else where it lives. */
  const reply = (one: InboxItem) => {
    if (!beside) return openItem(one);
    setLast(one);
    setReplying(one.key);
    if (one === item) detail.current?.querySelector<HTMLElement>(ANSWER)?.focus();
  };

  // What the A and D keys may answer: the one request of the conversation, once it shows it.
  const [asked, setAsked] = useState<string | null>(null);
  const permission = item?.kind === "request" && item.requests.length === 1 && item.requests[0] === asked ? asked : null;
  const since = useRef(0);
  const sent = useRef<string | null>(null);
  useLayoutEffect(() => {
    since.current = performance.now();
  }, [item?.key, key, permission]);
  const answer = async (yes: boolean) => {
    if (item?.kind === "request") {
      if (!permission || sent.current === permission) return;
      sent.current = permission;
      if (!(await answerPermission(item, permission, yes))) sent.current = null;
    } else if (item?.kind === "proposal") {
      // Read beside the list, never from its line alone.
      if (!beside || sent.current === item.key) return;
      sent.current = item.key;
      if (!(await decideProposal(item, yes))) sent.current = null;
    } else if (yes && (item?.kind === "finished" || item?.kind === "failed")) void setUnread(item.workspace.id, false);
    else if (yes && item?.kind === "mention") void markMentionSeen(item.mention.id);
  };

  const onKey = (event: KeyboardEvent): boolean => {
    const target = event.target as Element | null;
    const pressedKey = event.key.toLowerCase();
    if (STEPS[pressedKey]) {
      pick(shown[place.current + STEPS[pressedKey]]);
      return true;
    }
    if (!item) return false;
    if (pressedKey === "enter") {
      const control = target?.closest?.("button, a");
      if (control && !control.hasAttribute("data-inbox-row")) return false;
      openItem(item);
      return true;
    }
    if (pressedKey === "r" && answersIn(item)) {
      reply(item);
      return true;
    }
    // The others deal with the item: only from the list, whose selection says which.
    if (!["a", "d", "l"].includes(pressedKey) || event.repeat || !list.current?.contains(target)) return false;
    if (performance.now() - since.current < SETTLE_MS) return true;
    if (pressedKey === "l") void putOff(item);
    else void answer(pressedKey === "a");
    return true;
  };
  const keys = useRef(onKey);
  const back = useRef(() => {});
  useLayoutEffect(() => {
    keys.current = onKey;
    back.current = () => {
      (document.activeElement as HTMLElement | null)?.blur();
      if (item) rowOf(item)?.focus();
    };
  });
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target as Element | null;
      if (event.defaultPrevented || document.querySelector("[role=dialog], [role=menu], [data-popover]")) return;
      if (detail.current?.contains(target)) {
        if (!pressed(event, "inbox.show")) return;
        event.preventDefault();
        event.stopPropagation();
        back.current();
        return;
      }
      if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
      if (target?.closest?.("input, textarea, select, [contenteditable=''], [contenteditable='true']")) return;
      // Esc interrupts the agent of the conversation shown: only from within it.
      if (event.key === "Escape" ? detail.current : keys.current(event)) event.preventDefault();
    };
    // Before the conversation's own keys.
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, []);

  return (
    <section ref={page} className="flex min-h-0 flex-1 flex-col" data-testid="inbox-page">
      <header className="flex h-11 shrink-0 items-center gap-2 border-b border-line px-4" data-tauri-drag-region>
        <ShowSidebarButton className="-ml-1.5" />
        <Inbox size={14} className="shrink-0 text-muted" />
        <h1 className="text-[13px] font-medium" data-tauri-drag-region>
          Inbox
        </h1>
        {items.length > 0 && <span className="text-[12px] text-muted">{items.length}</span>}
        {filters.length > 0 && (
          <div className="ml-auto flex items-center gap-1" role="group" aria-label="Show">
            {[null, ...filters].map((value) => (
              <button
                key={value ?? "all"}
                type="button"
                onClick={() => setFilter(value)}
                aria-pressed={active === value}
                className={cx("h-6 rounded-md px-2 text-[12px]", active === value ? "bg-raised text-fg" : "text-muted hover:bg-hover hover:text-fg")}
              >
                {value ? FILTERS[value] : "All"}
              </button>
            ))}
          </div>
        )}
      </header>
      {item ? (
        <div className="flex min-h-0 flex-1">
          <div className="flex min-w-0 flex-1 flex-col">
            <div ref={list} className="min-h-0 flex-1 overflow-y-auto px-4 pb-4">
              {INBOX_GROUPS.map((group) => {
                const own = shown.filter((one) => groupOf(one) === group);
                return own.length === 0 ? null : (
                  <section key={group} aria-label={GROUPS[group]}>
                    <h2 className="flex items-baseline gap-1.5 pt-4 pb-2 text-[12px] font-medium text-muted">
                      {GROUPS[group]} <span className="font-normal">{own.length}</span>
                    </h2>
                    <ul className="overflow-hidden rounded-lg border border-line bg-panel">
                      {own.map((one) => (
                        <InboxRow key={one.key} item={one} selected={one === item} onPick={() => (beside ? pick(one) : openItem(one))} onAnswer={() => reply(one)} />
                      ))}
                    </ul>
                  </section>
                );
              })}
            </div>
            <KeyHints item={item} permission={permission !== null} proposal={beside && item.kind === "proposal"} inside={inside} />
          </div>
          {beside && (
            <div
              ref={detail}
              onFocusCapture={() => {
                setInside(true);
                // Once there: what comes after the answer does not take it, and the next item shows.
                setReplying(null);
              }}
              onBlurCapture={(event) => setInside(event.currentTarget.contains(event.relatedTarget))}
              className="flex w-[46%] max-w-[760px] min-w-[380px] shrink-0 flex-col border-l border-line"
            >
              <InboxDetail key={key} item={item} ready={rested === key} autoFocus={replying === item.key} onAsked={setAsked} />
            </div>
          )}
        </div>
      ) : (
        <NothingWaits />
      )}
    </section>
  );
}

/** Whether the page has room for an item beside the list. */
function useBeside(page: RefObject<HTMLElement | null>): boolean {
  const [beside, setBeside] = useState(false);
  useLayoutEffect(() => {
    const element = page.current!;
    const measure = () => setBeside(element.clientWidth >= BESIDE_PX);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [page]);
  return beside;
}

/** The value once it has not changed for a while. */
function useRested<T>(value: T, ms: number): T {
  const [rested, setRested] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setRested(value), ms);
    return () => clearTimeout(timer);
  }, [value, ms]);
  return rested;
}

/** Whether the item has a conversation to write in. */
const answersIn = (item: InboxItem): boolean => "workspace" in item || item.kind === "proposal";

/** `permission` and `proposal`: whether a key may answer the one shown. */
function KeyHints({ item, permission, proposal, inside }: { item: InboxItem; permission: boolean; proposal: boolean; inside: boolean }) {
  const hints: Array<[string[], string] | false> = inside
    ? [[[labelOf("inbox.show")], "Back to the list"]]
    : [
        [["J", "K"], "Move"],
        [["↵"], "Open"],
        permission && [["A"], "Allow once"],
        permission && [["D"], "Deny"],
        proposal && [["A"], "Accept"],
        proposal && [["D"], "Decline"],
        answersIn(item) && [["R"], "Reply"],
        ["finished", "failed", "mention"].includes(item.kind) && [["A"], "Mark as seen"],
        canPutOff(item) && [["L"], "Later"],
      ];
  return (
    <div className="flex h-9 shrink-0 items-center gap-4 overflow-hidden border-t border-line px-4 text-[11.5px] whitespace-nowrap text-muted" data-testid="inbox-keys">
      {hints.map(
        (hint) =>
          hint && (
            <span key={hint[1]} className="flex items-center gap-1">
              {hint[0].map((key) => (
                <Kbd key={key}>{key}</Kbd>
              ))}
              <span className="ml-0.5">{hint[1]}</span>
            </span>
          ),
      )}
    </div>
  );
}

/** The state to be in: nothing to do, and what will come here. */
function NothingWaits() {
  const loaded = useApp((s) => s.workspacesLoaded);
  const working = useApp((s) => Object.values(s.workspaces).filter((w) => w.state === "ready" && w.activity === "working").length);
  if (!loaded) return <EmptyState title="Loading…" />;
  return (
    <EmptyState icon={<Check size={20} />} title="Nothing waits for you">
      {working > 0 && <p className="mb-1">{working === 1 ? "1 workspace is at work." : `${working} workspaces are at work.`}</p>}
      What agents ask, what is yours to decide and what is finished will come here.
    </EmptyState>
  );
}
