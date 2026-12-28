// The Inbox (docs/adr/inbox.md): what waits for the user, every workspace together. The list, the
// item shown beside it to be answered on the spot, and the keys to go through them.

import { Check, ChevronDown, ChevronRight, Inbox } from "lucide-react";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { drafts } from "@/lib/drafts";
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
import { needsDraft } from "@/lib/reviewSubjects";
import { fromVimEditor } from "@/lib/keys";
import { labelOf, pressed } from "@/lib/shortcuts";
import { canLeaveInbox, leaveInbox, loadReviews, useApp } from "@/state/app";
import { answerPermission, decideProposal, itemName, markItemSeen, openItem, useInbox, useProposesRun, useReadItems } from "@/state/inbox";
import { useTransfers } from "@/state/transfers";
import { decideReview } from "@/state/reviews";
import { ReviewProposal } from "../ReviewProposal";
import { LaterMenu } from "../LaterMenu";
import { cx, EmptyState, Kbd, Modal } from "../ui";
import { useAtLeast } from "../useAtLeast";
import { InboxDetail } from "./InboxDetail";
import { InboxRow } from "./InboxRow";
import { SetupBrief } from "./SetupBrief";

const LATER_OPEN = "chauffeur.inboxLaterOpen";
const GROUPS: Record<InboxGroup, string> = { waiting: "Waiting for you", decide: "To decide", look: "To look at" };
const FILTERS: Record<InboxFilter, string> = { agents: "Agents", automations: "Automations", team: "Team" };
const STEPS: Record<string, number> = { j: 1, arrowdown: 1, k: -1, arrowup: -1 };

/** How long what a key answers is shown before the key does: one pressed as it appears answers nothing. Nor does an Esc this close to another step back. */
const SETTLE_MS = 400;
/** How long the selection rests on an item before its conversation loads, for those passed by not to. */
const REST_MS = 120;
/** Narrower, the list stays alone and an item opens where it lives. */
const BESIDE_PX = 860;

/** Where a conversation is answered: its question, else its composer. */
const ANSWER = '[data-testid="question-prompt"], [data-testid="composer"]';

export function InboxPage() {
  const { items, later: deferredItems } = useInbox();
  const [expanded, setExpanded] = useState(() => localStorage.getItem(LATER_OPEN) === "1");
  const toggle = () => {
    localStorage.setItem(LATER_OPEN, expanded ? "0" : "1");
    setExpanded(!expanded);
  };
  // Read again as the page opens: it may have changed while the app was disconnected.
  useEffect(() => void loadReviews(), []);
  const [filter, setFilter] = useState<InboxFilter | null>(null);
  const filters = filtersOf(items);
  const active = filter && filters.includes(filter) ? filter : null;
  const waiting = useMemo(() => (active ? items.filter((item) => filterOf(item) === active) : items), [items, active]);
  const upcoming = useMemo(() => (active ? deferredItems.filter(({ item }) => filterOf(item) === active) : deferredItems), [deferredItems, active]);
  const shown = useMemo(() => (expanded ? [...waiting, ...upcoming.map(({ item }) => item)] : waiting), [waiting, expanded, upcoming]);
  useReadItems(shown);

  const canLeave = useApp(canLeaveInbox);
  const page = useRef<HTMLElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const detail = useRef<HTMLDivElement>(null);
  const beside = useAtLeast(page, BESIDE_PX);
  const rowOf = (item: InboxItem) => list.current?.querySelector<HTMLElement>(`[data-inbox-item="${CSS.escape(item.key)}"] > [data-inbox-row]`);

  const [last, setLast] = useState<InboxItem | null>(null);
  const place = useRef(0);
  const [inside, setInside] = useState(false);
  const item = shownItem(shown, last, place.current, inside);
  const deferred = upcoming.some((one) => one.item === item);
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
  }, [item?.key, deferred]);
  useEffect(() => {
    opened.current = true;
  }, []);

  /** Without room beside the list, items that live only here open over it. */
  const [alone, setAlone] = useState<string | null>(null);
  const single = shown.find((one) => one.key === alone);
  useEffect(() => {
    if (beside || !single) setAlone(null);
  }, [beside, single]);
  const open = (one: InboxItem) => ((one.kind === "setup" || one.kind === "subject") && !beside ? setAlone(one.key) : openItem(one));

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
  }, [item?.key, key, permission, deferred]);
  const answer = async (yes: boolean) => {
    if (item?.kind === "request") {
      if (!permission || sent.current === permission) return;
      sent.current = permission;
      if (!(await answerPermission(item, permission, yes))) sent.current = null;
    } else if (item?.kind === "subject") {
      if (beside) await decideReview(item.subject, yes);
    } else if (item?.kind === "proposal") {
      // Read beside the list, never from its line alone.
      if (!beside || sent.current === item.key) return;
      sent.current = item.key;
      if (!(await decideProposal(item, yes))) sent.current = null;
    } else if (yes && item) markItemSeen(item);
  };
  // Later's menu, under what asked for it: the item's line, which the keyboard comes back to, or a button of the detail.
  const [later, setLater] = useState<{ item: InboxItem; under: HTMLElement } | null>(null);
  const askWhen = (one: InboxItem, under = rowOf(one)) => {
    if (under && canPutOff(one)) setLater({ item: one, under });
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
      if (deferred && beside) pick(item);
      else open(item);
      return true;
    }
    if (deferred && pressedKey !== "l") return false;
    if (list.current?.contains(target) && target?.closest?.("[data-inbox-item]") !== rowOf(item)?.parentElement) return false;
    if (pressedKey === "r" && answersIn(item)) {
      reply(item);
      return true;
    }
    // The others deal with the item: only from the list, whose selection says which.
    if (!["a", "d", "l"].includes(pressedKey) || event.repeat || !list.current?.contains(target)) return false;
    if (performance.now() - since.current < SETTLE_MS) return true;
    if (pressedKey === "l") askWhen(item);
    else void answer(pressedKey === "a");
    return true;
  };
  const keys = useRef(onKey);
  const back = useRef(() => {});
  const writing = useRef((): boolean => false);
  useLayoutEffect(() => {
    keys.current = onKey;
    back.current = () => {
      (document.activeElement as HTMLElement | null)?.blur();
      if (item) rowOf(item)?.focus();
    };
    writing.current = () => !!item && isWriting(item);
  });
  useEffect(() => {
    let lastEsc = -SETTLE_MS;
    /** Not when held, nor right after another Esc, which closed a menu, interrupted the agent or came back to the list. */
    const stepsBack = (event: KeyboardEvent) => {
      const since = event.timeStamp - lastEsc;
      lastEsc = event.timeStamp;
      return !event.repeat && !event.isComposing && since >= SETTLE_MS;
    };
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target as Element | null;
      const steps = event.key === "Escape" && stepsBack(event);
      if (event.defaultPrevented || document.querySelector("[role=dialog], [role=menu], [data-popover]")) return;
      if (detail.current?.contains(target)) {
        if (pressed(event, "inbox.show")) {
          event.preventDefault();
          event.stopPropagation();
          back.current();
        } else if (steps && !fromVimEditor(event)) {
          // The conversation's own Esc comes first: it interrupts the agent, or empties the composer when typed twice.
          setTimeout(() => {
            if (!event.defaultPrevented && !writing.current()) back.current();
          });
        }
        return;
      }
      if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
      if (target?.closest?.("input, textarea, select, [contenteditable=''], [contenteditable='true']")) return;
      // The sidebar's own way through its workspaces (`moveFocus`).
      if (event.key.startsWith("Arrow") && target?.closest?.("[data-arrow-keys]")) return;
      if (event.key === "Escape") {
        // The workspaces picked in the sidebar go first.
        if (useTransfers.getState().picked.length > 0 && !page.current?.contains(target)) return;
        // It interrupts the agent of the conversation shown: only from within it.
        if (detail.current) event.preventDefault();
        if (steps) leaveInbox();
      } else if (keys.current(event)) event.preventDefault();
    };
    // Before the conversation's own keys.
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, []);

  const row = (one: InboxItem, until?: string) => (
    <InboxRow
      key={one.key}
      item={one}
      until={until}
      selected={one === item}
      onPick={() => (beside ? pick(one) : open(one))}
      onOpen={() => open(one)}
      onAnswer={() => reply(one)}
      onLater={() => askWhen(one)}
    />
  );

  return (
    <section ref={page} className="flex min-h-0 flex-1 flex-col" data-testid="inbox-page">
      <header className="flex h-11 shrink-0 items-center gap-2 border-b border-line px-4" data-tauri-drag-region>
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
      {item || upcoming.length > 0 ? (
        <div className="flex min-h-0 flex-1">
          <div className="flex min-w-0 flex-1 flex-col">
            <div ref={list} className="min-h-0 flex-1 overflow-y-auto px-4 pb-4">
              {items.length === 0 && <div><NothingWaits /></div>}
              {INBOX_GROUPS.map((group) => {
                const own = waiting.filter((one) => groupOf(one) === group);
                return own.length === 0 ? null : (
                  <section key={group} aria-label={GROUPS[group]}>
                    <h2 className="flex items-baseline gap-1.5 pt-4 pb-2 text-[12px] font-medium text-muted">
                      {GROUPS[group]} <span className="font-normal">{own.length}</span>
                    </h2>
                    <ul className="overflow-hidden rounded-lg border border-line bg-panel">
                      {own.map((one) => row(one))}
                    </ul>
                  </section>
                );
              })}
              {upcoming.length > 0 && (
                <section aria-label="Later">
                  <h2 className="pt-4 pb-2">
                    <button type="button" aria-expanded={expanded} onClick={toggle} className="flex items-center gap-1.5 rounded text-[12px] font-medium text-muted hover:text-fg">
                      {expanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                      Later <span className="font-normal">{upcoming.length}</span>
                    </button>
                  </h2>
                  {expanded && (
                    <ul className="overflow-hidden rounded-lg border border-line bg-panel">
                      {upcoming.map(({ item, entry }) => row(item, entry.until))}
                    </ul>
                  )}
                </section>
              )}
            </div>
            {item && <KeyHints item={item} deferred={deferred} permission={permission !== null} proposal={beside && (item.kind === "proposal" || item.kind === "subject")} inside={inside} back={canLeave} />}
          </div>
          {beside && item && (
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
              <InboxDetail key={key} item={item} ready={rested === key} autoFocus={replying === item.key} onAsked={setAsked} onLater={(button) => askWhen(item, button)} />
            </div>
          )}
          {single?.kind === "subject" && !beside && (
            <Modal open onClose={() => setAlone(null)} title="Weekly review" width={560}>
              <ReviewProposal subject={single.subject} onLater={(button) => askWhen(single, button)} />
            </Modal>
          )}
          {later && <LaterMenu item={later.item} anchor={later.under} onClose={() => setLater(null)} />}
          {single?.kind === "setup" && !beside && (
            <Modal open onClose={() => setAlone(null)} title={itemName(single)} width={480}>
              <SetupBrief item={single} />
            </Modal>
          )}
        </div>
      ) : (
        <NothingWaits />
      )}
    </section>
  );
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

/** Whether something written in its conversation is not sent yet. */
function isWriting(item: InboxItem): boolean {
  const chat = item.kind === "proposal" ? item.proposal.chat_id : "workspace" in item ? item.chat : null;
  return !!chat && (drafts.text(chat) !== "" || drafts.files(chat).length > 0);
}

/** `permission` and `proposal`: whether a key may answer the one shown. `back`: whether something showed before the Inbox. */
function KeyHints({ item, deferred, permission, proposal, inside, back }: { item: InboxItem; deferred: boolean; permission: boolean; proposal: boolean; inside: boolean; back: boolean }) {
  const runs = useProposesRun(item);
  const hints: Array<[string[], string] | false> = inside
    ? [[[labelOf("inbox.show")], "Back to the list"]]
    : [
        [["J", "K"], "Move"],
        [["↵"], "Open"],
        !deferred && permission && [["A"], runs ? "Save and run" : "Allow once"],
        !deferred && permission && [["D"], runs ? "Not now" : "Deny"],
        !deferred && proposal && (item.kind !== "subject" || !needsDraft(item.subject)) && [["A"], "Accept"],
        !deferred && proposal && [["D"], "Decline"],
        !deferred && answersIn(item) && [["R"], "Reply"],
        !deferred && ["finished", "failed", "setup", "mention", "reminder"].includes(item.kind) && [["A"], "Mark as seen"],
        canPutOff(item) && [["L"], deferred ? "Change time" : "Later"],
        back && [["Esc"], "Back"],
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
